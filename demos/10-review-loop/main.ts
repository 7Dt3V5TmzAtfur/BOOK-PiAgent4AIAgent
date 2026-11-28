// 10-review-loop：提议者—审核者循环（外部证据、可定位反馈与完成证据检查）
// 对应 ai-agent-book/book/chapter10.md：§Loop 工程 L215-229、§提议者—审核者范式 L247-267。
// 纯 Node、无 LLM：executor 用 child_process 真实执行测试取得外部证据（L255）；
// proposer/reviewer/fixer 都是确定性函数——真系统中可换成 LLM 调用，循环控制面不变。
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

const DEMO_DIR = import.meta.dirname;
const SANDBOX = join(DEMO_DIR, "sandbox");
const SOLUTION_DIR = join(SANDBOX, "solution");
const TEST_PATH = join(SANDBOX, "test", "format.test.mjs");
const REPORT_PATH = join(SOLUTION_DIR, "report.md");
const RUN_LOG = join(SANDBOX, "run-log.jsonl");
const MAX_ROUNDS = 3;

// ---------- 事件日志：一行一个事件的 JSONL，按事件顺序追加（书 L195） ----------
let eventCount = 0;
function logEvent(event: string, detail: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ seq: ++eventCount, ts: new Date().toISOString(), event, ...detail });
  appendFileSync(RUN_LOG, line + "\n");
}

// ---------- 验收清单：固定两项，即发布标准（书 L267 审核者读取受保护的测试与发布标准） ----------
const ACCEPTANCE = [
  "① node test/format.test.mjs 全部通过（exit code 0）",
  "② solution/report.md 存在且含 tested: pass",
];

// ---------- 受保护测试：harness 写入，proposer/fixer 不可修改，审核者读取它确定验收口径 ----------
const TEST_SOURCE = [
  'import { formatDate } from "../solution/format.js";',
  'import assert from "node:assert/strict";',
  "",
  "const CASES = [",
  '  ["UTC 时间戳 -> YYYY-MM-DD", () => formatDate(1709596800), "2024-03-05"],',
  '  ["空值返回空串", () => formatDate(""), ""],',
  '  ["千分位时间戳字符串", () => formatDate("1,709,596,800"), "2024-03-05"],',
  "];",
  "",
  "let failed = 0;",
  "for (const [name, run, expected] of CASES) {",
  "  try {",
  "    assert.equal(run(), expected);",
  '    console.log(`PASS ${name}: ${JSON.stringify(expected)}`);',
  "  } catch (e) {",
  "    failed++;",
  '    console.log(`FAIL ${name}: expected ${JSON.stringify(e.expected)}, got ${JSON.stringify(e.actual)}`);',
  "  }",
  "}",
  "console.log(`${CASES.length - failed}/${CASES.length} assertions passed`);",
  "process.exit(failed > 0 ? 1 : 0);",
].join("\n") + "\n";

// ---------- proposer 第一版：确定性注入 bug——月份未补零（'2024-3-05'） ----------
const V1_FORMAT = [
  '// proposer 第一版：formatDate(时间戳) -> YYYY-MM-DD（UTC；空值返回 ""；支持千分位字符串）',
  "// 含确定性注入 bug：月份未补零，应由审核循环发现并修复",
  "export function formatDate(value) {",
  '  if (value === null || value === undefined || value === "") return "";',
  '  const raw = String(value).split(",").join("");',
  "  const ts = Number(raw);",
  '  if (!Number.isFinite(ts)) return "";',
  "  const d = new Date(ts * 1000);",
  "  const y = d.getUTCFullYear();",
  "  const m = d.getUTCMonth() + 1; // BUG: 月份未补零",
  '  const day = String(d.getUTCDate()).padStart(2, "0");',
  "  return `${y}-${m}-${day}`;",
  "}",
].join("\n") + "\n";

const REPORT_SOURCE = [
  "# 交付报告：formatDate",
  "",
  "- 需求：formatDate(时间戳) 返回 YYYY-MM-DD（UTC）；空值返回 \"\"；支持千分位时间戳字符串。",
  "- tested: pass",
  "",
].join("\n");

// ---------- fixer：确定性"错误签名 -> 补丁"映射表（真系统中由 LLM proposer 按反馈修订替代） ----------
const FIX_TABLE = [
  {
    name: "月份未补零 -> String(...).padStart(2, '0')",
    signature: /2024-3-/, // 失败输出中出现 "2024-3-05" 这类未补零月份
    find: "const m = d.getUTCMonth() + 1; // BUG: 月份未补零",
    replaceWith: 'const m = String(d.getUTCMonth() + 1).padStart(2, "0"); // FIXED: 月份补零',
  },
];

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}
function lastLine(text: string): string {
  const lines = text.trim().split("\n");
  return lines[lines.length - 1] ?? "";
}
function indent(text: string): string {
  return text.trimEnd().split("\n").map((l) => "      | " + l).join("\n");
}

// ---------- executor：spawn 真实进程跑受保护测试，捕获 exit code 与输出（外部证据） ----------
type ExecResult = { cmd: string; exitCode: number; stdout: string; stderr: string };
function runTest(round: number, verbose: boolean): ExecResult {
  const cmd = "node test/format.test.mjs";
  console.log(`      [executor] cwd=sandbox/ $ ${cmd}`);
  const r = spawnSync(process.execPath, ["test/format.test.mjs"], { cwd: SANDBOX, encoding: "utf8" });
  const res: ExecResult = { cmd, exitCode: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  if (verbose && res.stdout.trim()) console.log(indent(res.stdout));
  if (verbose && res.stderr.trim()) console.log(indent("stderr: " + res.stderr));
  console.log(`      [executor] exit code = ${res.exitCode}`);
  logEvent("execute", { round, cmd: res.cmd, exitCode: res.exitCode });
  return res;
}

// ---------- 完成度检查器：逐项核对证据，只认外部证据，不认宣称 ----------
type ItemEvidence = { item: string; met: boolean; evidence: string };
function checkAcceptance(exec: ExecResult): ItemEvidence[] {
  const report = existsSync(REPORT_PATH) ? readFileSync(REPORT_PATH, "utf8") : "";
  return [
    {
      item: ACCEPTANCE[0],
      met: exec.exitCode === 0,
      evidence: `测试 exit code = ${exec.exitCode}，末行输出 "${lastLine(exec.stdout)}"`,
    },
    {
      item: ACCEPTANCE[1],
      met: report.includes("tested: pass"),
      evidence: report ? "report.md 存在且含 \"tested: pass\"" : "solution/report.md 不存在——无证据",
    },
  ];
}

// ---------- reviewer：对照验收清单与测试输出，产出结构化意见（书 L255） ----------
type Opinion = { verdict: "pass" | "revise"; unmet: string | null; where: string | null; how_to_verify: string | null };
function review(items: ItemEvidence[], exec: ExecResult): Opinion {
  const protectedSrc = readFileSync(TEST_PATH, "utf8"); // L267：审核者读取受保护的测试
  logEvent("review_read_protected_test", { bytes: protectedSrc.length });
  const unmet = items.filter((i) => !i.met);
  if (unmet.length === 0) {
    return { verdict: "pass", unmet: null, where: null, how_to_verify: null };
  }
  const got = exec.stdout.match(/got "(2024-\d{1,2}-\d{2})"/);
  const badDate = got ? got[1] : "未知输出";
  return {
    verdict: "revise",
    unmet: unmet.map((i) => i.item).join("；"),
    where: `solution/format.js：失败断言得 "${badDate}"（期望 "2024-03-05"），月份未补零`,
    how_to_verify: `修复月份补零后重跑 node test/format.test.mjs：exit code 应为 0，UTC 断言应得 "2024-03-05"`,
  };
}

// ---------- proposer 按反馈修订：查"错误签名 -> 补丁"映射表（五步循环第 4 步） ----------
function reviseFromFeedback(exec: ExecResult): string | null {
  const src = readFileSync(join(SOLUTION_DIR, "format.js"), "utf8");
  for (const fix of FIX_TABLE) {
    if (fix.signature.test(exec.stdout) && src.includes(fix.find)) {
      writeFileSync(join(SOLUTION_DIR, "format.js"), src.split(fix.find).join(fix.replaceWith));
      logEvent("revise", { signature: String(fix.signature), applied: fix.name });
      return fix.name;
    }
  }
  return null;
}

function main(): void {
  // [1] 准备 sandbox 与受保护测试
  rmSync(SANDBOX, { recursive: true, force: true });
  mkdirSync(SOLUTION_DIR, { recursive: true });
  mkdirSync(join(SANDBOX, "test"), { recursive: true });
  writeFileSync(TEST_PATH, TEST_SOURCE);
  writeFileSync(join(SANDBOX, "package.json"), '{"type":"module"}\n');
  const testHash = sha256(TEST_SOURCE);
  logEvent("setup", { testSha256: testHash });
  console.log("[1] 准备 sandbox：受保护测试 test/format.test.mjs（proposer/fixer 不可改；审核者读取它确定验收口径，书 L267）");
  console.log(`    验收清单（固定两项）：${ACCEPTANCE[0]}；${ACCEPTANCE[1]}`);

  // [2] 过早终止演示（书 L219 第一类：部分完成后宣称全部完成）
  console.log("\n[2] 过早终止演示：朴素脚本只写了 solution/format.js（第①项的工作），就宣布\"全部完成\"");
  writeFileSync(join(SOLUTION_DIR, "format.js"), V1_FORMAT);
  logEvent("naive_claim_all_done", { wrote: ["solution/format.js"], claimed: 2, actuallyDone: 1 });
  console.log("    朴素宣称：全部完成 ✅（\"① formatDate 已实现，② 报告已交付\"）——未跑测试、未写 report.md");
  const exec0 = runTest(0, false); // 完成度检查器独立取证，不采信宣称
  const ev0 = checkAcceptance(exec0);
  for (const it of ev0) console.log(`    证据核对｜${it.met ? "有证据 ✅" : "无证据 ❌"}：${it.item} —— ${it.evidence}`);
  logEvent("reject_premature", { unmet: ev0.filter((i) => !i.met).map((i) => i.item) });
  console.log("    ❌ \"全部完成\"宣称被证据检查器拒绝（书 L219 第一类）：第②项无证据（report.md 不存在），");
  console.log("       ①的通过证据也不成立（exit code 1，代码带 bug）——把 ①② 列回工作项，进入正式审核循环。");

  // [3][4] 正式循环：五步 propose -> execute -> review -> 修订或等待 -> 交付（书 L259-265），上限 3 轮
  let exec = exec0;
  let opinion: Opinion | null = null;
  let passed = false;
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    console.log(`\n[${round + 2}] 第 ${round}/${MAX_ROUNDS} 轮（五步循环，书 L259-265）`);
    if (round === 1) {
      console.log("    step1 propose：proposer 交付第一版 solution/format.js + solution/report.md（宣称 tested: pass）");
      writeFileSync(join(SOLUTION_DIR, "format.js"), V1_FORMAT);
      writeFileSync(REPORT_PATH, REPORT_SOURCE);
      logEvent("propose", { round, artifacts: ["solution/format.js", "solution/report.md"] });
    } else {
      console.log("    step4 revise：proposer 按上轮反馈修订（fixer 查\"错误签名 -> 补丁\"映射表）");
      const applied = reviseFromFeedback(exec);
      if (applied === null) {
        console.log("    无匹配补丁——按五步循环转入等待/移交（书 L264）；demo 场景到此为止，交付进度与未解决问题。");
        logEvent("no_patch_wait", { round });
        break;
      }
      console.log(`    签名 /2024-3-/ 命中失败输出 -> 应用补丁：${applied}`);
    }
    console.log(`    step2 execute：executor 真实运行受保护测试，取得外部证据（书 L255）`);
    exec = runTest(round, true);
    console.log("    step3 review：审核者对照验收清单与测试输出");
    const items = checkAcceptance(exec);
    for (const it of items) console.log(`      证据｜${it.met ? "满足 ✅" : "未满足 ❌"}：${it.item} —— ${it.evidence}`);
    opinion = review(items, exec);
    logEvent("review", { round, opinion });
    console.log("      结构化意见（书 L255：指出哪个要求未满足、位置、修复后怎样验证）：");
    console.log("      " + JSON.stringify(opinion));
    if (opinion.verdict === "pass") {
      passed = true;
      console.log(`    step5：全部验收项满足，达到发布条件。`);
      break;
    }
    if (exec.exitCode !== 0) {
      console.log("      审核者注记：report.md 宣称 \"tested: pass\"，但真实测试 exit code = 1——");
      console.log("      宣称与证据不符，这正是审核必须依赖独立执行证据的原因（书 L225/L255）。");
    }
  }

  // [5] 交付：通过则交付"通过版本 + 证据清单"；耗尽则交付"进度与未解决问题"（书 L265）
  console.log(`\n[5] 交付（step5，书 L265）`);
  const currentHash = sha256(readFileSync(TEST_PATH, "utf8"));
  console.log(`    受保护测试全程未被修改：sha256[:16] ${testHash} ${currentHash === testHash ? "==" : "!= (被篡改!)"} ${currentHash}`);
  if (passed) {
    const items = checkAcceptance(exec);
    logEvent("deliver", { outcome: "pass", evidence: items.map((i) => i.evidence) });
    console.log("    交付：通过审核的版本 + 证据清单");
    for (const it of items) console.log(`      证据 ✅ ${it.item} —— ${it.evidence}`);
    console.log("    solution/report.md 内容：");
    console.log(indent(readFileSync(REPORT_PATH, "utf8")));
  } else {
    logEvent("deliver", { outcome: "budget_exhausted", unmet: opinion?.unmet });
    console.log("    预算耗尽（3 轮未过）：交付进度与未解决问题，不宣称完成。");
    console.log(`      未解决：${opinion?.unmet ?? "未知"}`);
  }
  const logLines = readFileSync(RUN_LOG, "utf8").trim().split("\n");
  console.log(`    run-log.jsonl：共 ${logLines.length} 个事件（一行一个事件，书 L195），末事件：${logLines[logLines.length - 1]}`);
  console.log("\ndemo 完成");
}

main();
