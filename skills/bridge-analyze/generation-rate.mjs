#!/usr/bin/env node
/**
 * 生成率统计（口径见 SKILL.md「生成率口径」）。
 *
 *   分母 = 登记能力中，输入材料里有实现的部分（implementation !== "none"）
 *   分子 = 其中可调用的部分（status !== "broken"）
 *   另报 verified 数：真机验证通过的能力。
 *
 * 能力上标记 "implementation": "none" 表示这份材料里没有实现（stub、空的点击回调、
 * 恒定返回、占位页）——没有可暴露的功能，所以不计入分母；它们仍然登记在契约里。
 *
 * 用法：node generation-rate.mjs <analysis.json> [<analysis.json> ...] [--json]
 */
import { readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

const argv = process.argv.slice(2);
const json = argv.includes("--json");
const files = argv.filter((a) => !a.startsWith("--"));
if (!files.length) { console.error("用法: node generation-rate.mjs <analysis.json> [<analysis.json> ...] [--json]"); process.exit(1); }

const pct = (num, den) => (den ? `${Math.round((num / den) * 1000) / 10}%` : "-");
const rows = [];
const problems = [];
const pending = [];

for (const file of files) {
  let analysis;
  try { analysis = JSON.parse(readFileSync(file, "utf8")); }
  catch (e) { console.error(`读不了 ${file}: ${e.message}`); process.exit(1); }
  const caps = Array.isArray(analysis.capabilities) ? analysis.capabilities : [];
  // 先转成绝对路径再取目录名：传相对路径时 dirname 是 "."，标签就没有意义了
  const label = `${basename(dirname(resolve(file)))} (${analysis.app?.name ?? "?"})`;
  const none = caps.filter((c) => c.implementation === "none");
  for (const c of caps) {
    if (c.implementation === "none" && c.status !== "broken") problems.push(`${label}: ${c.id} 标了 implementation:"none" 却不是 broken`);
    if (c.status === "broken" && c.implementation !== "none") pending.push({ app: label, id: c.publicAction ?? c.id, note: c.deliverNote ?? "" });
  }
  const implemented = caps.length - none.length;
  const callable = caps.filter((c) => c.status !== "broken").length;
  rows.push({ app: label, registered: caps.length, noImplementation: none.length, implemented, callable,
    verified: caps.filter((c) => c.status === "verified").length, rate: implemented ? Math.round((callable / implemented) * 1000) / 10 : null });
}
const total = rows.reduce((t, r) => ({
  registered: t.registered + r.registered, noImplementation: t.noImplementation + r.noImplementation,
  implemented: t.implemented + r.implemented, callable: t.callable + r.callable, verified: t.verified + r.verified,
}), { registered: 0, noImplementation: 0, implemented: 0, callable: 0, verified: 0 });
total.rate = total.implemented ? Math.round((total.callable / total.implemented) * 1000) / 10 : null;

if (json) {
  console.log(JSON.stringify({ rows, total, pending, problems }, null, 1));
} else {
  const head = ["应用", "登记", "空实现", "有实现", "可调用", "已验证", "生成率"];
  const line = (r) => [r.app, r.registered, r.noImplementation, r.implemented, r.callable, r.verified, pct(r.callable, r.implemented)];
  const width = head.map((_, i) => Math.max(6, ...[head, ...rows.map(line), ["合计", "", "", "", "", "", ""]].map((c) => String(c[i] ?? "").length)));
  const show = (c) => c.map((v, i) => String(v).padEnd(width[i])).join("  ").trimEnd();
  console.log(show(head));
  for (const r of rows) console.log(show(line(r)));
  console.log(show(["合计", total.registered, total.noImplementation, total.implemented, total.callable, total.verified, pct(total.callable, total.implemented)]));
  if (pending.length) {
    console.log("\n有实现但尚未生成（计入分母，不计入分子）：");
    for (const p of pending) console.log(`  - ${p.app} / ${p.id}${p.note ? " — " + p.note.slice(0, 60) : ""}`);
  }
  for (const p of problems) console.log(`  ! ${p}`);
}
if (problems.length) process.exitCode = 1;
