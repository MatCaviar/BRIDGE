#!/usr/bin/env node
/**
 * 从设了 HTTP transport 的契约生成车端执行器注册表。
 *
 * 契约设了 transport 之后，套件自带的 e2e/analysis-to-registry.mjs 会输出空表（它认为 HTTP 集成不部署执行器）。
 * 走 host-adapter 时，带 mechanism 的能力仍然由车端执行器执行，所以这里把 transport 和
 * 界面驱动（ui）/ 组合（composite）能力摘掉，再交给套件的生成器——投影逻辑只有一份。
 *
 * 用法：node make-registry.mjs <analysis.json> <registry.json>
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const [input, output] = process.argv.slice(2);
if (!input || !output) { console.error("用法: node make-registry.mjs <analysis.json> <registry.json>"); process.exit(1); }

const analysis = JSON.parse(readFileSync(resolve(input), "utf8"));
const executorOnly = {
  ...analysis,
  transport: undefined,
  capabilities: analysis.capabilities.filter((c) => !c.ui && !c.composite),
};
const dir = mkdtempSync(join(tmpdir(), "bridge-registry-"));
try {
  const staged = join(dir, "analysis.json");
  writeFileSync(staged, JSON.stringify(executorOnly), "utf8");
  const out = execFileSync(process.execPath, [join(HERE, "..", "e2e", "analysis-to-registry.mjs"), staged, resolve(output)], { encoding: "utf8" });
  process.stdout.write(out.replace(staged.replace(/\\/g, "/"), resolve(input).replace(/\\/g, "/")));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
