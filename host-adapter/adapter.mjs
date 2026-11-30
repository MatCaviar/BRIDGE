#!/usr/bin/env node
/**
 * host-adapter — 宿主侧 HTTP 适配器模板（零依赖）。
 *
 * 一个契约只有一个工具，但工具里的能力可以走三种执行方式，由本适配器统一分发：
 *   - 执行器：能力带 mechanism（aidl / intent / execmd / media）→ 透传给车端通用执行器（经套件 CLI 的 invoke）
 *   - 界面驱动：能力带 ui（启动应用 + 按文字点击）→ 在宿主侧经 adb 执行
 *   - 组合动作：能力带 composite → 调用项目自己的 custom.mjs，在里面用 ctx.invoke / ctx.ui 串起多步
 *
 * CLI 的 HTTP transport 只认一个入口，所以契约一旦设了 transport，所有调用都先进这里，再由它分发。
 * 车端执行器的注册表要用 make-registry.mjs 生成（套件自带的生成器遇到 transport 会输出空表）。
 *
 * 用法：
 *   node adapter.mjs --analysis <产物>/analysis.json --device <serial> [--user 10] [--port 8765]
 *                    [--adb <adb 路径>] [--suite-root <套件根>] [--custom <custom.mjs>]
 * 报文：POST /call  {name, arguments} → {code, message, data, extras}；GET /health
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ok = (message, data = {}) => ({ code: 0, message, data, extras: {} });
const fail = (code, message, data = {}) => ({ code, message, data, extras: {} });

/** 与套件 CLI 同一套 adb 解析顺序：BRIDGE_ADB → 套件自带 → PATH。不要与其它版本的 adb 混用。 */
export function resolveAdbBinary(env = process.env, platform = process.platform) {
  if (env.BRIDGE_ADB?.trim()) return env.BRIDGE_ADB.trim();
  const bundled = resolve(HERE, "..", "tools", "adb", platform === "win32" ? "adb.exe" : "adb");
  if (existsSync(bundled)) return bundled;
  return platform === "win32" ? "adb.exe" : "adb";
}

/** adb 输出按 UTF-8 解码；解不开（被转成了控制台代码页）时退回 GBK。 */
export function decodeText(buf) {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(buf); }
  catch { return new TextDecoder("gbk").decode(buf); }
}

function run(cmd, args, { timeout = 40000 } = {}) {
  return new Promise((resolveRun) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const out = [];
    const err = [];
    const timer = setTimeout(() => child.kill(), timeout);
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("error", (e) => { clearTimeout(timer); resolveRun({ code: -1, stdout: Buffer.concat(out), stderr: Buffer.from(String(e.message)) }); });
    child.on("close", (code) => { clearTimeout(timer); resolveRun({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err) }); });
  });
}

/** 真实 adb 封装。shell() 返回命令的完整输出（stdout + stderr），命令失败时抛错。 */
export function createAdb({ serial, adb = resolveAdbBinary(), user = 0 }) {
  const raw = async (args) => {
    const r = await run(adb, ["-s", serial, ...args]);
    return { ...r, text: decodeText(r.stdout) + decodeText(r.stderr) };
  };
  const shell = async (cmd) => {
    const r = await raw(["shell", cmd]);
    if (r.code !== 0) throw new Error((r.text || `adb shell exited ${r.code}`).trim().slice(0, 200));
    return r.text;
  };
  return {
    serial,
    async startActivity({ pkg, cls }) {
      const cmd = `am start --user ${user} -n ${cls ? `${pkg}/${cls}` : pkg}`;
      try { return { root: false, out: await shell(cmd) }; }
      catch { return { root: true, out: await shell(`su 0 sh -c '${cmd}'`) }; } // shell 用户没有跨用户启动权限时退回 root
    },
    async tap(x, y, display = 0) { return shell(`input -d ${display} tap ${x} ${y}`); },
    async dump() {
      const remote = `/data/local/tmp/bridge-ui-${process.pid}.xml`;
      let last = "";
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          await shell(`rm -f ${remote}`);
          const out = await shell(`uiautomator dump ${remote}`);
          if (/ERROR/i.test(out) && !/dumped/i.test(out)) throw new Error(out.slice(0, 120));
          const xml = await shell(`cat ${remote}`);
          await shell(`rm -f ${remote}`).catch(() => {});
          if (xml.includes("<node")) return xml;
          throw new Error("dump 里没有 <node>");
        } catch (e) { last = e.message; }
        await sleep(1200); // 应用刚启动时界面还没稳定下来，dump 会失败，重试几次
      }
      throw new Error(`UI_DUMP_FAILED: ${last}`);
    },
    /** 主屏上持有焦点的窗口属于哪个包，用来判断界面是不是被别的窗口挡住了。 */
    async focusedPackage() {
      return parseFocusedPackage(await shell("dumpsys window displays").catch(() => ""));
    },
    /** 失败时留证：整块物理屏的截图。系统弹窗（隐私授权、权限申请）不会出现在界面树里，只有截图能说明原因。 */
    async screenshot() {
      const main = (await shell("dumpsys SurfaceFlinger --display-id").catch(() => "")).match(/Display (\d+) \(HWC display 0\)/)?.[1] ?? "";
      const remote = `/data/local/tmp/bridge-ui-failed-${process.pid}.png`;
      const file = join(tmpdir(), `bridge-ui-failed-${Date.now()}.png`);
      await shell(`screencap -p ${main ? "-d " + main + " " : ""}${remote}`);
      await raw(["pull", remote, file]);
      await shell(`rm -f ${remote}`).catch(() => {});
      return file;
    },
  };
}

/** 解析 uiautomator dump，取带文字或 content-desc 的节点及其中心坐标。 */
export function parseUiDump(xml) {
  const rows = [];
  const unescapeXml = (s) => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
  for (const [, tag] of xml.matchAll(/<node\b([^>]*)>/g)) {
    const attr = (k) => new RegExp(`\\b${k}="([^"]*)"`).exec(tag)?.[1];
    const b = attr("bounds")?.match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/);
    if (!b) continue;
    const text = unescapeXml(attr("text") ?? "");
    const desc = unescapeXml(attr("content-desc") ?? "");
    rows.push({ text, desc, label: text || desc, clickable: attr("clickable") === "true", x: Math.round((+b[1] + +b[3]) / 2), y: Math.round((+b[2] + +b[4]) / 2) });
  }
  return rows;
}

/** 主屏（display 0）上持有焦点的窗口属于哪个包；读不到时返回 null。 */
export function parseFocusedPackage(dump) {
  const block = /Display: mDisplayId=0\b[\s\S]*?(?=\n\s*Display: mDisplayId=|$)/.exec(dump) ?? "";
  return /mCurrentFocus=Window\{[^}]*\su\d+ ([A-Za-z0-9_.]+)\//.exec(block)?.[1] ?? null;
}

/** 先精确匹配文字，再精确匹配 content-desc，最后退回包含匹配。 */
export function findNode(rows, text) {
  const want = String(text);
  return rows.find((r) => r.text === want) ?? rows.find((r) => r.desc === want)
    ?? rows.find((r) => r.label && r.label.includes(want)) ?? null;
}

/** 执行一段界面步骤：可选启动 → 逐步点击 → 可选校验目标页文字。 */
export async function runUi(adb, spec = {}, args = {}) {
  const done = [];
  if (spec.launch) {
    const r = await adb.startActivity(spec.launch);
    done.push({ launch: `${spec.launch.pkg}${spec.launch.cls ? "/" + spec.launch.cls : ""}${r.root ? " (root)" : ""}` });
    await sleep(spec.launch.waitMs ?? 2500);
  }
  for (const step of spec.steps ?? []) {
    if (step.waitMs) { await sleep(step.waitMs); done.push({ wait: step.waitMs }); continue; }
    if (!step.tap) continue;
    const want = String(step.tap).replace(/\$\{(\w+)\}/g, (_, k) => args[k] ?? "");
    // 点击前先确认焦点在目标应用上。弹窗可能不出现在界面树里，按坐标盲点会点到弹窗的按钮上（比如「前往授权」）。
    const owner = spec.launch?.pkg ?? spec.package;
    if (owner) {
      const focus = await adb.focusedPackage?.();
      if (focus && focus !== owner) return fail("UI_BLOCKED", `焦点在 ${focus} 上而不是 ${owner}，界面可能被别的窗口挡住；为避免误点，没有点击`, { step: "tap", want, focus, done, screenshot: await adb.screenshot?.().catch(() => undefined) });
    }
    const rows = parseUiDump(await adb.dump());
    const hit = findNode(rows, want);
    if (!hit) return fail("UI_STEP_FAILED", `界面上没有找到「${want}」`, { step: "tap", want, visible: rows.map((r) => r.label).filter(Boolean).slice(0, 40), done, screenshot: await adb.screenshot?.().catch(() => undefined) });
    await adb.tap(hit.x, hit.y, step.display ?? spec.display ?? 0);
    done.push({ tap: hit.label, at: [hit.x, hit.y] });
    await sleep(step.waitMs ?? 1500);
  }
  if (spec.expect) {
    // 返回成功不等于页面真的打开了：再导出一次界面，确认目标页的文字在
    const rows = parseUiDump(await adb.dump());
    if (!findNode(rows, spec.expect)) return fail("UI_VERIFY_FAILED", `操作后界面上没有出现「${spec.expect}」`, { want: spec.expect, visible: rows.map((r) => r.label).filter(Boolean).slice(0, 40), done, screenshot: await adb.screenshot?.().catch(() => undefined) });
    done.push({ expect: spec.expect });
  }
  return ok("ui steps done", { steps: done });
}

/** 经套件 CLI 调用车端执行器。失败也返回信封，不抛错。 */
export function cliInvoke({ suiteRoot, device, user = 0 }) {
  const cli = join(suiteRoot, "cli", "bin", "mcp-pipeline.js");
  return async (op, args) => {
    const r = await run(process.execPath, [cli, "invoke", "--op", op, "--args", JSON.stringify(args), "--device", device, "--user", String(user), "--json"], { timeout: 60000 });
    const line = decodeText(r.stdout).trim().split("\n").pop() ?? "";
    let result;
    try { result = JSON.parse(line); } catch { return fail("ADAPTER_ERROR", `执行器返回无法解析：${decodeText(r.stderr).slice(0, 120) || line.slice(0, 120)}`); }
    return result.ok ? Object.assign(ok("success"), result.data) : fail("BRIDGE_ERROR", result.error ?? "EXECUTOR_ERROR");
  };
}

/** 按能力类型分发。adb / invoke / custom 都从外部注入，便于不连车机测试。 */
export function createAdapter({ analysis, adb, invoke, custom = {} }) {
  const contract = analysis.toolContract ?? {};
  const actionField = contract.actionField ?? "action";
  const operationOf = (c) => c.dispatch?.operation ?? c.publicAction ?? c.id;
  const caps = new Map((analysis.capabilities ?? []).map((c) => [operationOf(c), c]));
  return {
    async handle(request) {
      if (!request || typeof request !== "object") return fail("ADAPTER_ERROR", "BAD_REQUEST");
      if (request.name !== contract.name) return fail("ADAPTER_ERROR", `UNKNOWN_TOOL: ${request.name}`);
      const args = request.arguments ?? {};
      const cap = caps.get(args[actionField]);
      if (!cap || cap.status === "broken") return fail("CAPABILITY_UNAVAILABLE", `动作不可用：${args[actionField]}`);
      if (cap.ui) return runUi(adb, cap.ui, args);
      if (cap.composite) {
        const fn = custom[cap.composite];
        if (typeof fn !== "function") return fail("ADAPTER_ERROR", `custom.mjs 里没有 ${cap.composite}`);
        return fn({ args, invoke: (op, a) => invoke(op, a), ui: (spec) => runUi(adb, spec, args) });
      }
      // 透传给执行器：动作字段是路由用的，不能混进发给应用的参数里
      const { [actionField]: _action, ...rest } = args;
      return invoke(operationOf(cap), rest);
    },
  };
}

async function main(argv) {
  const arg = (n, f) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] ? argv[i + 1] : f; };
  const analysisPath = resolve(arg("--analysis", ""));
  if (!analysisPath) throw new Error("需要 --analysis <analysis.json>");
  const analysis = JSON.parse(readFileSync(analysisPath, "utf8"));
  const transport = analysis.transport;
  if (transport?.type !== "http") throw new Error("契约里没有 HTTP transport：只有设了 transport 的契约才需要本适配器");
  const device = arg("--device", process.env.BRIDGE_DEVICE ?? "");
  const user = Number(arg("--user", process.env.BRIDGE_USER ?? "0"));
  const suiteRoot = resolve(arg("--suite-root", join(HERE, "..")));
  const customPath = arg("--custom", join(dirname(analysisPath), "adapter", "custom.mjs"));
  const custom = existsSync(customPath) ? await import(pathToFileURL(customPath).href) : {};
  const adb = createAdb({ serial: device, adb: arg("--adb", resolveAdbBinary()), user });
  const adapter = createAdapter({ analysis, adb, invoke: cliInvoke({ suiteRoot, device, user }), custom });
  const port = Number(arg("--port", "8765"));
  const server = createServer(async (req, res) => {
    const send = (status, body) => { res.writeHead(status, { "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify(body)); };
    try {
      if (req.method === "GET" && req.url === "/health") return send(200, { ok: true, name: "bridge-host-adapter", tool: analysis.toolContract?.name, device, user, port: server.address().port });
      if (req.method !== "POST" || req.url !== "/call") return send(404, fail("BAD_REQUEST", "only POST /call is supported"));
      const chunks = [];
      for await (const c of req) chunks.push(c);
      send(200, await adapter.handle(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
    } catch (e) {
      send(200, fail("ADAPTER_ERROR", String(e.message).slice(0, 200)));
    }
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`host-adapter 已监听 127.0.0.1:${server.address().port} ｜ 工具 ${analysis.toolContract?.name} ｜ 设备 ${device || "(未指定)"} ｜ 用户 ${user}`);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exitCode = 1; });
}
