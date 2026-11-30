// 自测：node --test host-adapter/adapter.test.mjs   （零依赖，不需要车机）
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAdapter, decodeText, findNode, parseFocusedPackage, parseUiDump, runUi } from "./adapter.mjs";

const node = (text, x1, y1, x2, y2, desc = "") =>
  `<node index="0" text="${text}" resource-id="" class="android.widget.TextView" package="com.x" content-desc="${desc}" checkable="false" checked="false" clickable="true" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[${x1},${y1}][${x2},${y2}]" />`;
const xml = (...nodes) => `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>\r\n<hierarchy rotation="0">${nodes.join("")}</hierarchy>\r\n`;

/** 假的 adb：dump() 依次返回 screens 里的界面，并记下所有调用。 */
function fakeAdb(screens) {
  const calls = [];
  let i = 0;
  return {
    calls,
    async startActivity(l) { calls.push(["start", `${l.pkg}/${l.cls}`]); return { root: false }; },
    async tap(x, y, d) { calls.push(["tap", x, y, d]); },
    async dump() { calls.push(["dump"]); return screens[Math.min(i++, screens.length - 1)]; },
  };
}

const MENU = xml(node("调音台", 0, 100, 200, 180), node("无麦K歌", 0, 200, 200, 280), node("自定义解闭锁", 0, 300, 200, 380));
const KARAOKE = xml(node("无麦K歌", 0, 200, 200, 280), node("K歌音效", 300, 100, 500, 160));

test("parseUiDump：取中心坐标，还原转义字符", () => {
  const rows = parseUiDump(xml(node("A &amp; B", 10, 20, 30, 60, "说明")));
  assert.deepEqual(rows, [{ text: "A & B", desc: "说明", label: "A & B", clickable: true, x: 20, y: 40 }]);
});

test("findNode：精确文字 → 精确 content-desc → 包含匹配", () => {
  const rows = [{ text: "音效库", desc: "", label: "音效库" }, { text: "", desc: "车外互动", label: "车外互动" }, { text: "授权开启车外灯效 >", desc: "", label: "授权开启车外灯效 >" }];
  assert.equal(findNode(rows, "音效库").label, "音效库");
  assert.equal(findNode(rows, "车外互动").desc, "车外互动");
  assert.equal(findNode(rows, "车外灯效").text, "授权开启车外灯效 >");
  assert.equal(findNode(rows, "不存在"), null);
});

test("runUi：启动 → 点击 → 校验目标页文字", async () => {
  const adb = fakeAdb([MENU, KARAOKE]);
  const r = await runUi(adb, { launch: { pkg: "com.x", cls: "com.x.Main", waitMs: 0 }, steps: [{ tap: "无麦K歌", waitMs: 0 }], expect: "K歌音效" });
  assert.equal(r.code, 0);
  assert.deepEqual(r.data.steps, [{ launch: "com.x/com.x.Main" }, { tap: "无麦K歌", at: [100, 240] }, { expect: "K歌音效" }]);
  assert.deepEqual(adb.calls, [["start", "com.x/com.x.Main"], ["dump"], ["tap", 100, 240, 0], ["dump"]]);
});

test("runUi：界面上没有要点的文字 → UI_STEP_FAILED，并列出当前可见文字", async () => {
  const r = await runUi(fakeAdb([MENU]), { steps: [{ tap: "不存在的入口" }] });
  assert.equal(r.code, "UI_STEP_FAILED");
  assert.equal(r.data.want, "不存在的入口");
  assert.deepEqual(r.data.visible, ["调音台", "无麦K歌", "自定义解闭锁"]);
});

test("runUi：点完了但目标页没出现 → UI_VERIFY_FAILED（返回成功不等于生效），并留一张截图", async () => {
  const adb = Object.assign(fakeAdb([MENU, MENU]), { screenshot: async () => "failed.png" });
  const r = await runUi(adb, { steps: [{ tap: "无麦K歌", waitMs: 0 }], expect: "K歌音效" });
  assert.equal(r.code, "UI_VERIFY_FAILED");
  assert.equal(r.data.screenshot, "failed.png"); // 系统弹窗不在界面树里，只有截图能说明为什么
  assert.deepEqual(adb.calls.filter((c) => c[0] === "tap"), [["tap", 100, 240, 0]]);
});

const WINDOW_DUMP = [
  " Display: mDisplayId=11 (organized)",
  " mCurrentFocus=Window{abc u0 com.banma.mr.uras.cluster/com.banma.mr.uras.cluster.TuanjieRenderServiceActivity}",
  " Display: mDisplayId=0 (organized)",
  " mCurrentFocus=Window{cc6da96 u10 com.immotors.imaudio/com.immotors.imaudio.ui.MainActivity}",
  " mFocusedApp=ActivityRecord{1 u10 com.immotors.imaudio/.ui.MainActivity t1}",
  " Display: mDisplayId=2 (organized)",
  " mCurrentFocus=Window{9 u10 com.android.systemui/com.android.systemui.some.Dialog}",
].join("\n");

test("parseFocusedPackage：取主屏（display 0）的焦点窗口所属的包，不看别的屏", () => {
  assert.equal(parseFocusedPackage(WINDOW_DUMP), "com.immotors.imaudio");
  assert.equal(parseFocusedPackage(" Display: mDisplayId=1\n mCurrentFocus=Window{a u10 com.x/y}"), null);
});

test("runUi：焦点不在目标应用上（界面被别的窗口挡住）→ UI_BLOCKED，不点击", async () => {
  const adb = Object.assign(fakeAdb([MENU]), { focusedPackage: async () => "com.android.systemui", screenshot: async () => "blocked.png" });
  const r = await runUi(adb, { launch: { pkg: "com.x", cls: "com.x.Main", waitMs: 0 }, steps: [{ tap: "无麦K歌" }] });
  assert.equal(r.code, "UI_BLOCKED");
  assert.equal(r.data.screenshot, "blocked.png");
  assert.equal(adb.calls.filter((c) => c[0] === "tap").length, 0); // 盲点会点到弹窗的按钮上
});

const analysis = {
  app: { name: "demo" },
  toolContract: { mode: "channel", name: "demo_channelCall" },
  capabilities: [
    { id: "set_level", publicAction: "adjust_level", dispatch: { operation: "demo.set_level" }, status: "probe" },
    { id: "open_page", dispatch: { operation: "demo.open_page" }, status: "probe", ui: { launch: { pkg: "com.x", cls: "com.x.Main", waitMs: 0 }, steps: [{ tap: "设置", waitMs: 0 }] } },
    { id: "apply_preset", status: "probe", composite: "applyPreset" },
    { id: "broken_one", dispatch: { operation: "demo.broken_one" }, status: "broken" },
  ],
};
const envelope = (code) => ({ code, message: "x", data: { code }, extras: {} });

test("createAdapter：按操作 id 分发；透传时剥掉路由用的 action 字段", async () => {
  const seen = [];
  const a = createAdapter({ analysis, adb: fakeAdb([MENU]), invoke: async (op, args) => { seen.push([op, args]); return envelope(0); } });
  assert.deepEqual(await a.handle({ name: "demo_channelCall", arguments: { action: "demo.set_level", level: 35, extras: { queryId: "q" } } }), envelope(0));
  assert.deepEqual(seen, [["demo.set_level", { level: 35, extras: { queryId: "q" } }]]);
});

test("createAdapter：未知动作、broken 能力、错误的工具名", async () => {
  const a = createAdapter({ analysis, adb: fakeAdb([MENU]), invoke: async () => envelope(0) });
  assert.equal((await a.handle({ name: "demo_channelCall", arguments: { action: "nope" } })).code, "CAPABILITY_UNAVAILABLE");
  assert.equal((await a.handle({ name: "demo_channelCall", arguments: { action: "demo.broken_one" } })).code, "CAPABILITY_UNAVAILABLE");
  assert.equal((await a.handle({ name: "other_tool", arguments: {} })).code, "ADAPTER_ERROR");
});

test("createAdapter：界面驱动能力走 adb；点击支持引用入参", async () => {
  const adb = fakeAdb([xml(node("设置", 0, 0, 100, 100)), xml(node("设置", 0, 0, 100, 100))]);
  const a = createAdapter({ analysis, adb, invoke: async () => { throw new Error("不应调用执行器"); } });
  const r = await a.handle({ name: "demo_channelCall", arguments: { action: "demo.open_page", target: "设置" } });
  assert.equal(r.code, 0);
  assert.deepEqual(adb.calls.filter((c) => c[0] === "tap"), [["tap", 50, 50, 0]]);
  const b = await runUi(adb, { steps: [{ tap: "${target}", waitMs: 0 }] }, { target: "设置" });
  assert.equal(b.code, 0);
});

test("createAdapter：组合能力调用 custom.mjs 里的函数，并给它 invoke / ui", async () => {
  const seen = [];
  const custom = {
    applyPreset: async (ctx) => {
      const lib = await ctx.invoke("demo.query", {});
      await ctx.ui({ steps: [{ tap: "设置", waitMs: 0 }] });
      return ctx.invoke("demo.set", { from: lib.data.code });
    },
  };
  const adb = fakeAdb([xml(node("设置", 0, 0, 100, 100)), xml(node("设置", 0, 0, 100, 100)), xml(node("设置", 0, 0, 100, 100))]);
  const a = createAdapter({ analysis, adb, custom, invoke: async (op, args) => { seen.push([op, args]); return envelope(op === "demo.query" ? "lib" : 0); } });
  const r = await a.handle({ name: "demo_channelCall", arguments: { action: "apply_preset" } });
  assert.equal(r.code, 0);
  assert.deepEqual(seen, [["demo.query", {}], ["demo.set", { from: "lib" }]]);
  const missing = createAdapter({ analysis, adb, invoke: async () => envelope(0) });
  assert.equal((await missing.handle({ name: "demo_channelCall", arguments: { action: "apply_preset" } })).code, "ADAPTER_ERROR");
});

test("decodeText：UTF-8 优先，解不开时按 GBK", () => {
  assert.equal(decodeText(Buffer.from("无麦K歌", "utf8")), "无麦K歌");
  assert.equal(decodeText(Buffer.from([0xce, 0xde, 0xc2, 0xf3])), "无麦"); // 「无麦」的 GBK 编码
});

test("主程序：作为命令行启动后能响应 /health 和 /call，并加载项目里的 custom.mjs", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-adapter-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "adapter"));
  writeFileSync(join(dir, "adapter", "custom.mjs"), "export const hello = async (ctx) => ({ code: 0, message: `hi ${ctx.args.name}`, data: {}, extras: {} });\n");
  writeFileSync(join(dir, "analysis.json"), JSON.stringify({
    app: { name: "demo" }, transport: { type: "http", url: "http://127.0.0.1:1/call" },
    toolContract: { mode: "channel", name: "demo_channelCall" },
    capabilities: [{ id: "say_hello", status: "probe", composite: "hello" }],
  }));
  const child = spawn(process.execPath, [fileURLToPath(new URL("./adapter.mjs", import.meta.url)), "--analysis", join(dir, "analysis.json"), "--port", "0", "--device", "no-device"], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => child.kill());
  const base = await new Promise((ok, fail) => {
    let out = "";
    const timer = setTimeout(() => fail(new Error(`启动超时：${out}`)), 8000);
    const onData = (d) => { out += d; const m = /127\.0\.0\.1:(\d+)/.exec(out); if (m) { clearTimeout(timer); ok(`http://127.0.0.1:${m[1]}`); } };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
  });
  assert.equal((await (await fetch(`${base}/health`)).json()).tool, "demo_channelCall");
  const call = (name, args) => fetch(`${base}/call`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, arguments: args }) }).then((r) => r.json());
  assert.equal((await call("demo_channelCall", { action: "nope" })).code, "CAPABILITY_UNAVAILABLE");
  assert.deepEqual(await call("demo_channelCall", { action: "say_hello", name: "mcp" }), { code: 0, message: "hi mcp", data: {}, extras: {} });
});
