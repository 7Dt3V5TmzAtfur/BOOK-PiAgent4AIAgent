// 10-review-loop：提议者—审核者循环（外部证据、可定位反馈与完成证据检查）
// 对应 ai-agent-book/book/chapter10.md：§Loop 工程 L215-229、§提议者—审核者范式 L247-267。
// 纯 Node、无 LLM：executor 用 child_process 真实执行测试取得外部证据（L255）；
// proposer/reviewer/fixer 都是确定性函数——真系统中可换成 LLM 调用，循环控制面不变。
// 机制地图：[1] 夹具——受保护测试 + 固定两项验收清单，即发布标准（书 L267）；
//           [2] 完成度检查器——朴素脚本宣称"全部完成"被逐项取证拒绝（三类过早终止第一类，书 L219）；
//           [3] 五步循环——propose → execute（真实跑测试取外部证据）→ review（结构化意见）→ revise → 交付（书 L259-265）；
//           [4] 交付——通过则附证据清单，耗尽轮数则交付进度与未解决问题（书 L265）；全程 JSONL 事件日志（书 L195）。
// Pi 对照：pi/README.md:15-19——Pi 刻意不做 sub-agents/计划模式，本 demo 的 proposer→executor→reviewer
// 控制面正是"Pi 之上"需要按需自建的那一层（是否值得加，按书 L49/L82 判断：审核者必须带来新证据才划算）。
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
// 轮数上限是防死循环的兜底，不是质量保证：若验证器（测试）本身不可靠，加轮只会重复同类错误（书 L225 验证器瓶颈）。
const MAX_ROUNDS = 3;

// ---------- 事件日志：一行一个事件的 JSONL，按事件顺序追加（书 L195） ----------
// 为什么每步都留痕：循环的价值在于"每一步可复核"——宣称、取证、意见、修订各有事件行，事后能重放出整个决策链。
let eventCount = 0;
function logEvent(event: string, detail: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ seq: ++eventCount, ts: new Date().toISOString(), event, ...detail });
  appendFileSync(RUN_LOG, line + "\n");
}

// ---------- 验收清单：固定两项，即发布标准（书 L267 审核者读取受保护的测试与发布标准） ----------
// 清单先行、证据后到：完成宣称要逐项对照这里的两项，缺一项就退回工作项——"完成"由标准定义，不由提交者宣布。
const ACCEPTANCE = [
  "① node test/format.test.mjs 全部通过（exit code 0）",
  "② solution/report.md 存在且含 tested: pass",
];

// ---------- 受保护测试：harness 写入，proposer/fixer 不可修改，审核者读取它确定验收口径 ----------
// "受保护"是验证器瓶颈的前提（书 L225）：被测方不能改裁判。harness 持有测试源码并在交付时校验 sha256 未变；
// 若测试本身错了（比如期望值写错），循环会忠实地把答案修错或过早通过——轮数上限救不了坏验证器。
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
// 故意注入一个"只有真实执行才暴露"的 bug：它编译通过、逻辑自洽，写代码的人自评很难发现——
// 这正是书 L255 引 Huang 等人结论的场景：缺外部反馈的自我修订发现不了这类错误。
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

// 交付报告模板：第 1 轮它就带着 "tested: pass" 字样出现，但测试实际是 exit 1——
// 专门用来演示"文件存在、字符串匹配只能证明报告写了，证明不了测试过了"（宣称 ≠ 证据）。
const REPORT_SOURCE = [
  "# 交付报告：formatDate",
  "",
  "- 需求：formatDate(时间戳) 返回 YYYY-MM-DD（UTC）；空值返回 \"\"；支持千分位时间戳字符串。",
  "- tested: pass",
  "",
].join("\n");

// ---------- fixer：确定性"错误签名 -> 补丁"映射表（真系统中由 LLM proposer 按反馈修订替代） ----------
// 映射键是"错误签名"（从失败输出提取），不是错误编号——意见越可定位（书 L255），修订越确定；
// 签名未命中就返回 null，走等待/移交分支（书 L264），而不是硬修。
const FIX_TABLE = [
  {
    name: "月份未补零 -> String(...).padStart(2, '0')",
    signature: /2024-3-/, // 失败输出中出现 "2024-3-05" 这类未补零月份
    find: "const m = d.getUTCMonth() + 1; // BUG: 月份未补零",
    replaceWith: 'const m = String(d.getUTCMonth() + 1).padStart(2, "0"); // FIXED: 月份补零',
  },
];

function sha256(text: string): string {
  // 取前 16 位十六进制足够教学对比用：只为证明"源码没变"，不承担密码学强度。
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}
function lastLine(text: string): string {
  const lines = text.trim().split("\n");
  return lines[lines.length - 1] ?? "";
}
function indent(text: string): string {
  // 给子进程输出/文件内容加竖线前缀，让"谁说的话"和"主流程说的话"在控制台里一眼可分。
  return text.trimEnd().split("\n").map((l) => "      | " + l).join("\n");
}

// ---------- executor：spawn 真实进程跑受保护测试，捕获 exit code 与输出（外部证据） ----------
// executor 是整个范式的枢纽（书 L255 基本要求：审核者拿外部证据）：证据源是"真实执行的结果"，
// 独立于 proposer 的自我评估——书里"两个审校者拿同一份译稿"式的同源检查在这里被 spawnSync 顶掉了。
type ExecResult = { cmd: string; exitCode: number; stdout: string; stderr: string };
function runTest(round: number, verbose: boolean): ExecResult {
  const cmd = "node test/format.test.mjs";
  console.log(`      [executor] cwd=sandbox/ $ ${cmd}`);
  // spawnSync 起的是真进程：exit code 与 stdout 都是操作系统层面的事实，不是任何角色的自我报告。
  const r = spawnSync(process.execPath, ["test/format.test.mjs"], { cwd: SANDBOX, encoding: "utf8" });
  const res: ExecResult = { cmd, exitCode: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  // 原样转述 stdout/stderr：审核者看到的失败输出与任务失败现场逐字一致，意见的 where 才有据可依。
  if (verbose && res.stdout.trim()) console.log(indent(res.stdout));
  if (verbose && res.stderr.trim()) console.log(indent("stderr: " + res.stderr));
  console.log(`      [executor] exit code = ${res.exitCode}`);
  logEvent("execute", { round, cmd: res.cmd, exitCode: res.exitCode });
  return res;
}

// ---------- 完成度检查器：逐项核对证据，只认外部证据，不认宣称 ----------
// 防的是三类过早终止的第一类（书 L219）："部分完成后宣称全部完成"。
// 每一项都同时给结论（met）与证据原文（evidence）——拒绝必须可追溯，不能只给一个布尔值。
type ItemEvidence = { item: string; met: boolean; evidence: string };
function checkAcceptance(exec: ExecResult): ItemEvidence[] {
  const report = existsSync(REPORT_PATH) ? readFileSync(REPORT_PATH, "utf8") : "";
  // 两项取证的证据源不同：① 来自真实执行结果（exit code + 输出末行），② 来自文件内容（存在 + 关键串）——
  // 各自独立取证，任何一项都可能单独失败；第 1 轮正是 ①假②真 的组合，[2] 演示 ①假②缺。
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
// 结构化意见三字段各答一问：unmet=哪个要求未满足、where=问题在哪、how_to_verify=修复后怎样验证。
// reviewer 自己不写代码、不重跑逻辑，只消费 executor 的证据——角色分工保证意见基于独立证据（书 L49 的信息增量）。
type Opinion = { verdict: "pass" | "revise"; unmet: string | null; where: string | null; how_to_verify: string | null };
function review(items: ItemEvidence[], exec: ExecResult): Opinion {
  const protectedSrc = readFileSync(TEST_PATH, "utf8"); // L267：审核者读取受保护的测试
  // 审核者确定"验收口径"用的是测试源码而非 proposer 的转述：口径来自受保护文件，被测方无从篡改。
  logEvent("review_read_protected_test", { bytes: protectedSrc.length });
  const unmet = items.filter((i) => !i.met);
  if (unmet.length === 0) {
    // pass 是唯一出口条件：unmet 为空才给 pass——没有"差不多可以了"这类中间裁定。
    return { verdict: "pass", unmet: null, where: null, how_to_verify: null };
  }
  const got = exec.stdout.match(/got "(2024-\d{1,2}-\d{2})"/);
  const badDate = got ? got[1] : "未知输出";
  // where 字段的值直接取自失败输出里的实际错误值——意见的可定位程度由证据决定，不是由措辞决定。
  return {
    verdict: "revise",
    unmet: unmet.map((i) => i.item).join("；"),
    where: `solution/format.js：失败断言得 "${badDate}"（期望 "2024-03-05"），月份未补零`,
    how_to_verify: `修复月份补零后重跑 node test/format.test.mjs：exit code 应为 0，UTC 断言应得 "2024-03-05"`,
  };
}

// ---------- proposer 按反馈修订：查"错误签名 -> 补丁"映射表（五步循环第 4 步） ----------
// 返回 null 的两个去向：真系统里按书 L264 转入"需输入/授权"的等待或移交；demo 里交付进度与未解决问题（书 L265）。
function reviseFromFeedback(exec: ExecResult): string | null {
  const src = readFileSync(join(SOLUTION_DIR, "format.js"), "utf8");
  for (const fix of FIX_TABLE) {
    // 双条件命中才算匹配：失败输出里有签名（问题确实发生了）且源码里有旧代码（补丁能对得上位置）。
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
  // harness 先行：测试由 harness（本文件）落盘， proposer/fixer 只有 sandbox/solution 的写权限边界——谁写什么在这里划清。
  rmSync(SANDBOX, { recursive: true, force: true });
  mkdirSync(SOLUTION_DIR, { recursive: true });
  mkdirSync(join(SANDBOX, "test"), { recursive: true });
  writeFileSync(TEST_PATH, TEST_SOURCE);
  writeFileSync(join(SANDBOX, "package.json"), '{"type":"module"}\n');
  const testHash = sha256(TEST_SOURCE);
  // 记下测试源码哈希：交付时重算比对，证明"受保护"真的受保护（被测方全程没碰裁判）。
  logEvent("setup", { testSha256: testHash });
  console.log("[1] 准备 sandbox：受保护测试 test/format.test.mjs（proposer/fixer 不可改；审核者读取它确定验收口径，书 L267）");
  console.log(`    验收清单（固定两项）：${ACCEPTANCE[0]}；${ACCEPTANCE[1]}`);

  // [2] 过早终止演示（书 L219 第一类：部分完成后宣称全部完成）
  // 朴素脚本只做了 1/2 项就宣称 2/2：检查器不采信宣称、逐项独立取证——0/2 成立，宣称被拒，①② 列回工作项。
  console.log("\n[2] 过早终止演示：朴素脚本只写了 solution/format.js（第①项的工作），就宣布\"全部完成\"");
  writeFileSync(join(SOLUTION_DIR, "format.js"), V1_FORMAT);
  // 宣称与事实的差距当场记入日志（claimed:2 / actuallyDone:1）：过早终止不只被拒绝，还要留痕可查。
  logEvent("naive_claim_all_done", { wrote: ["solution/format.js"], claimed: 2, actuallyDone: 1 });
  console.log("    朴素宣称：全部完成 ✅（\"① formatDate 已实现，② 报告已交付\"）——未跑测试、未写 report.md");
  const exec0 = runTest(0, false); // 完成度检查器独立取证，不采信宣称
  const ev0 = checkAcceptance(exec0);
  for (const it of ev0) console.log(`    证据核对｜${it.met ? "有证据 ✅" : "无证据 ❌"}：${it.item} —— ${it.evidence}`);
  logEvent("reject_premature", { unmet: ev0.filter((i) => !i.met).map((i) => i.item) });
  console.log("    ❌ \"全部完成\"宣称被证据检查器拒绝（书 L219 第一类）：第②项无证据（report.md 不存在），");
  console.log("       ①的通过证据也不成立（exit code 1，代码带 bug）——把 ①② 列回工作项，进入正式审核循环。");

  // [3][4] 正式循环：五步 propose -> execute -> review -> 修订或等待 -> 交付（书 L259-265），上限 3 轮
  // 控制面（清单、取证、意见、轮数上限、日志）不随角色实现方式改变——真系统把三个角色换成 LLM 调用，这段循环一字不改。
  let exec = exec0;
  let opinion: Opinion | null = null;
  let passed = false;
  // 循环变量只保三样：最新一次执行证据（exec）、最新意见（opinion）、是否通过（passed）——没有别的隐藏状态。
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    console.log(`\n[${round + 2}] 第 ${round}/${MAX_ROUNDS} 轮（五步循环，书 L259-265）`);
    if (round === 1) {
      console.log("    step1 propose：proposer 交付第一版 solution/format.js + solution/report.md（宣称 tested: pass）");
      // propose 交付的是"产物 + 宣称"的组合：代码与报告一起出现——后续步骤的任务就是检验这个宣称。
      writeFileSync(join(SOLUTION_DIR, "format.js"), V1_FORMAT);
      writeFileSync(REPORT_PATH, REPORT_SOURCE);
      logEvent("propose", { round, artifacts: ["solution/format.js", "solution/report.md"] });
    } else {
      console.log("    step4 revise：proposer 按上轮反馈修订（fixer 查\"错误签名 -> 补丁\"映射表）");
      // 修订完全由上轮的结构化意见驱动：签名取自失败输出，补丁对准 where 指出的位置——不是重新猜一遍。
      const applied = reviseFromFeedback(exec);
      if (applied === null) {
        // 签名未命中 = 反馈超出了已知错误模式：硬修有风险，按书 L264 转"需输入/授权"的等待或移交分支。
        console.log("    无匹配补丁——按五步循环转入等待/移交（书 L264）；demo 场景到此为止，交付进度与未解决问题。");
        logEvent("no_patch_wait", { round });
        break;
      }
      console.log(`    签名 /2024-3-/ 命中失败输出 -> 应用补丁：${applied}`);
    }
    console.log(`    step2 execute：executor 真实运行受保护测试，取得外部证据（书 L255）`);
    exec = runTest(round, true);
    console.log("    step3 review：审核者对照验收清单与测试输出");
    // 意见是"证据的函数"：同一份证据换谁审结论都一致——可复现性是审核意见可信的前提。
    const items = checkAcceptance(exec);
    for (const it of items) console.log(`      证据｜${it.met ? "满足 ✅" : "未满足 ❌"}：${it.item} —— ${it.evidence}`);
    opinion = review(items, exec);
    // 意见原样进日志：JSON 里能逐字段看到 unmet/where/how_to_verify，事后可复核审核者的每一条判断。
    logEvent("review", { round, opinion });
    console.log("      结构化意见（书 L255：指出哪个要求未满足、位置、修复后怎样验证）：");
    console.log("      " + JSON.stringify(opinion));
    if (opinion.verdict === "pass") {
      passed = true;
      console.log(`    step5：全部验收项满足，达到发布条件。`);
      // 通过的依据同样是证据（两项 met），不是轮数用尽或审核者的乐观——verdict: pass 只在 0 项 unmet 时给出。
      break;
    }
    if (exec.exitCode !== 0) {
      // 宣称（report.md 的 tested: pass）与证据（exit code 1）冲突时的注记：说明为什么必须独立执行取证。
      console.log("      审核者注记：report.md 宣称 \"tested: pass\"，但真实测试 exit code = 1——");
      console.log("      宣称与证据不符，这正是审核必须依赖独立执行证据的原因（书 L225/L255）。");
    }
  }

  // [5] 交付：通过则交付"通过版本 + 证据清单"；耗尽则交付"进度与未解决问题"（书 L265）
  // 交付物永远带着证据：通过的版本不裸交付，失败的交付不宣称完成——两种结局都能被下游接续。
  console.log(`\n[5] 交付（step5，书 L265）`);
  const currentHash = sha256(readFileSync(TEST_PATH, "utf8"));
  console.log(`    受保护测试全程未被修改：sha256[:16] ${testHash} ${currentHash === testHash ? "==" : "!= (被篡改!)"} ${currentHash}`);
  if (passed) {
    const items = checkAcceptance(exec);
    // 交付前最后一遍证据核对：不信任循环过程中的中间状态，只认当下重新取证的结果。
    logEvent("deliver", { outcome: "pass", evidence: items.map((i) => i.evidence) });
    console.log("    交付：通过审核的版本 + 证据清单");
    for (const it of items) console.log(`      证据 ✅ ${it.item} —— ${it.evidence}`);
    console.log("    solution/report.md 内容：");
    console.log(indent(readFileSync(REPORT_PATH, "utf8")));
  } else {
    logEvent("deliver", { outcome: "budget_exhausted", unmet: opinion?.unmet });
    // 失败交付的纪律：交出"走到哪、卡在哪"，不交"完成"两个字——下游可以接续，但不能被误导。
    console.log("    预算耗尽（3 轮未过）：交付进度与未解决问题，不宣称完成。");
    console.log(`      未解决：${opinion?.unmet ?? "未知"}`);
  }
  const logLines = readFileSync(RUN_LOG, "utf8").trim().split("\n");
  // 末事件原样打印：deliver 事件自带 outcome 与证据数组——日志最后一行就是交付结论的凭据。
  console.log(`    run-log.jsonl：共 ${logLines.length} 个事件（一行一个事件，书 L195），末事件：${logLines[logLines.length - 1]}`);
  console.log("\ndemo 完成");
}

// 运行入口：无参数、非交互；sandbox 每次运行先清空重建，受保护测试与验收清单是仅有的两样"先于循环存在"的东西。
main();
