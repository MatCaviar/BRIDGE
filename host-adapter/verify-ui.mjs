#!/usr/bin/env node
/**
 * 界面驱动能力的实测：逐个调用契约里带 ui 的能力，每步留证（应答 JSON + 主屏截图），结束后回到桌面。
 * 需要适配器已经在跑（adapter.mjs），并且车机 adb 可达。
 *
 * 用法：node verify-ui.mjs --analysis <analysis.json> --device <serial> [--url http://127.0.0.1:8765/call]
 *                        [--out <证据目录>] [--only <capability id>] [--no-home]
 */
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAdbBinary } from "./adapter.mjs";

const argv = process.argv.slice(2);
const arg = (n, f) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : f; };
const analysisPath = resolve(arg("--analysis", ""));
const device = arg("--device", "");
if (!analysisPath || !device) { console.error("用法: node verify-ui.mjs --analysis <analysis.json> --device <serial> [--url ...] [--out ...] [--only <id>] [--no-home]"); process.exit(1); }

const analysis = JSON.parse(readFileSync(analysisPath, "utf8"));
const url = arg("--url", analysis.transport?.url ?? "http://127.0.0.1:8765/call");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const OUT = resolve(arg("--out", join(dirname(analysisPath), "evidence", stamp)));
const only = arg("--only", "");
mkdirSync(OUT, { recursive: true });

const ADB = resolveAdbBinary();
const adb = (...args) => new Promise((ok, fail) => execFile(ADB, ["-s", device, ...args], { timeout: 40000, maxBuffer: 64 << 20 }, (err, stdout, stderr) => err ? fail(new Error(`${stdout}${stderr}`.trim().slice(0, 200))) : ok(`${stdout}${stderr}`)));

let mainDisplay = "";
async function screenshot(label) {
  if (!mainDisplay) mainDisplay = (await adb("shell", "dumpsys SurfaceFlinger --display-id").catch(() => "")).match(/Display (\d+) \(HWC display 0\)/)?.[1] ?? "";
  const remote = "/data/local/tmp/bridge-ui-shot.png";
  const file = join(OUT, `${label}.png`);
  try {
    // 老版 adb 的 exec-out 会破坏二进制：设备端落文件再拉取
    await adb("shell", `screencap -p ${mainDisplay ? "-d " + mainDisplay + " " : ""}${remote}`);
    await adb("pull", remote, file);
    await adb("shell", `rm -f ${remote}`);
    return file;
  } catch (e) {
    return `screenshot failed: ${e.message.slice(0, 80)}`;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const actionField = analysis.toolContract?.actionField ?? "action";
const caps = (analysis.capabilities ?? []).filter((c) => c.ui && c.status !== "broken" && (!only || c.id === only));
const results = [];
console.log(`界面驱动实测 ｜ ${analysis.app?.name} ｜ 设备 ${device} ｜ ${caps.length} 项 ｜ 证据 ${OUT}`);

for (const [i, cap] of caps.entries()) {
  const operation = cap.dispatch?.operation ?? cap.publicAction ?? cap.id;
  const startedAt = Date.now();
  let body;
  try {
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: analysis.toolContract.name, arguments: { [actionField]: operation } }), signal: AbortSignal.timeout(60000) });
    body = await res.json();
  } catch (e) {
    body = { code: "UNREACHABLE", message: String(e.message).slice(0, 120) };
  }
  await sleep(800);
  const shot = await screenshot(`${String(i + 1).padStart(2, "0")}-${cap.id}`);
  const pass = body.code === 0;
  const entry = { id: cap.id, operation, pass, ms: Date.now() - startedAt, response: body, screenshot: shot };
  results.push(entry);
  console.log(`  ${pass ? "PASS" : "FAIL"}  ${cap.id} — code=${body.code} ${String(body.message ?? "").slice(0, 50)} (${entry.ms}ms)`);
  if (!pass && body.data?.visible) console.log(`        当时可见: ${body.data.visible.join(" | ").slice(0, 200)}`);
}

if (!argv.includes("--no-home")) {
  await adb("shell", "input -d 0 keyevent KEYCODE_HOME").catch(() => {});
  await sleep(1500);
  const shot = await screenshot("99-back-home");
  console.log(`  已回到桌面（${shot}）`);
}
writeFileSync(join(OUT, "results.json"), JSON.stringify({ device, url, at: new Date().toISOString(), results }, null, 1), "utf8");
const failed = results.filter((r) => !r.pass).length;
console.log(`通过 ${results.length - failed} ｜ 失败 ${failed}`);
if (failed) process.exitCode = 1;
