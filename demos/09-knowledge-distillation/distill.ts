// 09-knowledge-distillation —— 经验沉淀为知识（第 9 章 §将经验沉淀为知识）
// 全程确定性：无网络、无 LLM。轨迹、分析模板、规则执行器、ground truth 全部内置，可离线重复运行。
// 书对应：ai-agent-book/book/chapter9.md L84 / L88 / L90 / L94-100 / L104。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const OUT = join(import.meta.dirname, "out");
const NOW = "2026-11-28"; // 固定时间戳：保证重复运行输出逐字一致

// ---------- 内置查询用例（distill=提炼集 / heldout=未参与提炼的检验集） ----------

type QueryType = "retryable-timeout" | "permanent-timeout" | "ok";
interface QueryCase {
  id: string; query: string; queryType: QueryType; groundTruth: string; toolBValue: string;
  toolBFresh: boolean; split: "distill" | "heldout"; // B 对 retryable 类查询返回过期子集（判错），其余返回正确值
}

const CASES: QueryCase[] = [
  { id: "T1", query: "查询 SKU-2088 今日成交价", queryType: "permanent-timeout", groundTruth: "¥129.00", toolBValue: "¥129.00", toolBFresh: true, split: "distill" },
  { id: "T2", query: "查询 SKU-1042 今日成交价", queryType: "retryable-timeout", groundTruth: "¥86.50", toolBValue: "¥86.00(过期子集)", toolBFresh: false, split: "distill" },
  { id: "H1", query: "查询 SKU-3001 今日成交价", queryType: "retryable-timeout", groundTruth: "¥45.90", toolBValue: "¥42.30(过期子集)", toolBFresh: false, split: "heldout" },
  { id: "H2", query: "查询 SKU-3002 今日成交价", queryType: "retryable-timeout", groundTruth: "¥199.00", toolBValue: "¥188.00(过期子集)", toolBFresh: false, split: "heldout" },
  { id: "H3", query: "查询 SKU-3003 今日成交价", queryType: "retryable-timeout", groundTruth: "¥7.20", toolBValue: "¥6.90(过期子集)", toolBFresh: false, split: "heldout" },
  { id: "H4", query: "查询 SKU-3004 今日成交价", queryType: "permanent-timeout", groundTruth: "¥312.00", toolBValue: "¥312.00", toolBFresh: true, split: "heldout" },
  { id: "H5", query: "查询 SKU-3005 今日成交价", queryType: "permanent-timeout", groundTruth: "¥58.00", toolBValue: "¥58.00", toolBFresh: true, split: "heldout" },
  { id: "H6", query: "查询 SKU-3006 今日成交价", queryType: "ok", groundTruth: "¥233.00", toolBValue: "¥233.00", toolBFresh: true, split: "heldout" },
];

// step1 冻结工具版本清单（书 L96「固定任务和工具版本」）
const FROZEN_VERSIONS = [
  { tool: "quotes-latest（A）", version: "1.0", note: "主工具：实时价；retryable 类首次调用超时、重试可成功，permanent 类恒超时" },
  { tool: "quotes-archive（B）", version: "2.0", note: "备用工具：归档价；对 retryable 类查询返回过期子集（判错），其余查询返回正确值" },
];

// ---------- 模拟器（纯函数） ----------
// 执行策略 switch=超时立即换 B（T1 的实际做法 / v1 规则）；retry-then-switch=先重试 A，仍超时才换 B（v2 规则）

interface ToolStep { seq: number; call: string; outcome: "timeout" | "ok"; value?: string }

function callA(c: QueryCase, nth: number): { timeout: boolean; value?: string } {
  if (c.queryType === "ok") return { timeout: false, value: c.groundTruth };
  if (c.queryType === "permanent-timeout") return { timeout: true };
  return nth >= 2 ? { timeout: false, value: c.groundTruth } : { timeout: true }; // retryable：首次超时，重试成功
}
const callB = (c: QueryCase) => ({ value: c.toolBValue, fresh: c.toolBFresh });
type Policy = "switch" | "retry-then-switch";

function runPolicy(c: QueryCase, policy: Policy): { steps: ToolStep[]; finalValue: string; fresh: boolean } {
  const steps: ToolStep[] = [];
  let seq = 0, nthA = 0, fresh = true, finalValue = "";
  const pushA = () => {
    const r = callA(c, ++nthA);
    steps.push({ seq: ++seq, call: `A#${nthA}`, outcome: r.timeout ? "timeout" : "ok", value: r.value }); return r;
  };
  const pushB = () => {
    const r = callB(c);
    fresh = r.fresh; finalValue = r.value; steps.push({ seq: ++seq, call: "B", outcome: "ok", value: r.value });
  };
  const r1 = pushA();
  if (!r1.timeout) { finalValue = r1.value!; }
  else if (policy === "switch") { pushB(); }
  else { const r2 = pushA(); if (!r2.timeout) { finalValue = r2.value!; } else { pushB(); } }
  return { steps, finalValue, fresh };
}

const renderSteps = (steps: ToolStep[]) =>
  steps.map((s) => (s.outcome === "timeout" ? `${s.call}超时` : `${s.call}→${s.value}`)).join("→");

// ---------- 提炼集原始轨迹（step1） ----------
// T1：查询超时→换 tool B→成功（支持"超时就换"）；T2：查询超时→重试 tool A→成功（反驳"超时就换"）

interface RawRun {
  trajectoryId: string; caseId: string; query: string; queryType: QueryType; strategy: string; steps: ToolStep[];
  callCount: number; finalValue: string; fresh: boolean; envResult: "success" | "failure"; groundTruth: string;
}

function toRawRun(c: QueryCase, policy: Policy, strategy: string): RawRun {
  const r = runPolicy(c, policy);
  const success = r.finalValue === c.groundTruth && r.fresh;
  return { trajectoryId: c.id, caseId: c.id, query: c.query, queryType: c.queryType, strategy,
    steps: r.steps, callCount: r.steps.length, finalValue: r.finalValue, fresh: r.fresh,
    envResult: success ? "success" : "failure", groundTruth: c.groundTruth };
}

const DISTILL_RUNS: RawRun[] = [
  toRawRun(CASES[0], "switch", "超时→改用备用工具 B"),
  toRawRun(CASES[1], "retry-then-switch", "超时→重试原工具 A（重试即成功，未换工具）"),
];

// ---------- step2 单次运行分析（书 L97：任务类型/所需能力/实际策略/错误/例外） ----------

interface RunAnalysis {
  trajectory: string; taskFamily: string; taskType: string; requiredAbilities: string[]; actualStrategy: string;
  errors: string[]; exceptions: string[]; draftHypothesis: string;
}

function analyze(run: RawRun, policy: Policy): RunAnalysis {
  const timeouts = run.steps.filter((s) => s.outcome === "timeout").length;
  return {
    trajectory: run.trajectoryId, taskFamily: "price-query", taskType: "price-query（价格查询，单步工具调用）",
    requiredAbilities: ["价格数据获取", policy === "switch" ? "工具容错切换" : "超时重试判断"],
    actualStrategy: run.strategy, errors: [`${timeouts} 次 tool A(A@1.0) 调用超时`],
    exceptions: policy === "switch"
      ? ["本查询(permanent-timeout 类)下 tool B 返回值与标准答案一致——B 的过期子集缺陷在此查询上未暴露"]
      : ["同一查询重试 A 即成功；若此刻改换 B 将拿到过期子集数据(与内置标准答案不符)"],
    draftHypothesis: policy === "switch" ? "查询超时→改用备用工具 B（草案）" : "查询超时→先重试原工具 A（草案）",
  };
}

// ---------- step3 按任务族聚合：支持/反驳对照（书 L98；书 L90 之问） ----------

const TASK_FAMILY = "price-query";
const CANDIDATE_RULE = "查询超时 → 改用备用工具 B";
const SUPPORT = [{ trajectory: "T1", why: "A 恒超时(permanent-timeout)→换 B 成功且数据正确" }];
const REFUTE = [{ trajectory: "T2", why: "A 首次超时但重试即成功——该查询不需要换工具；且 B 对该类查询返回过期子集" }];

// ---------- step4 知识条目初稿（书 L88 六字段） ----------

interface Entry {
  id: string; status: string; "适用场景": string; "推荐策略": string; "禁止做法": string;
  "例外": string; "来源": string; "最近验证时间": string;
}

const V1: Entry = {
  id: "price-query/timeout-fallback/v1", status: "初稿（仅凭支持证据 T1）",
  "适用场景": "price-query 任务族：价格查询调用超时", "推荐策略": "查询超时即改用备用工具 B",
  "禁止做法": "超时后重试原工具 A（视重试为浪费调用）",
  "例外": "未记录——提炼集仅 1 条支持轨迹，未观察到例外",
  "来源": "轨迹 T1（单条支持性证据）", "最近验证时间": "未验证（待 held-out 检验）",
};
const V2: Entry = {
  id: "price-query/timeout-fallback/v2", status: "初稿（纳入支持 T1 + 反驳 T2）",
  "适用场景": "price-query 任务族：价格查询调用超时",
  "推荐策略": "查询超时先重试原工具 A 一次；重试仍超时才改用备用工具 B",
  "禁止做法": "首次超时立即换 B——retryable-timeout 类查询会拿到 B 的过期子集数据",
  "例外": "重试一次仍超时（工具 A 永久不可用）→ 换 B；换用 B 后应核对数据新鲜度",
  "来源": "轨迹 T1（支持：超时换 B 成功）＋ 轨迹 T2（反驳：重试即成功，超时不必然换工具）", "最近验证时间": "未验证（待 held-out 检验）",
};

// ---------- step5 规则执行器在 held-out 上回放（书 L100） ----------

type RuleId = "v1" | "v2";
interface ReplayRun extends RawRun { rule: RuleId; correct: boolean }

function executeRule(rule: RuleId, c: QueryCase): ReplayRun {
  const policy: Policy = rule === "v1" ? "switch" : "retry-then-switch";
  const r = runPolicy(c, policy);
  const correct = r.finalValue === c.groundTruth && r.fresh;
  return { trajectoryId: `replay:${rule}:${c.id}`, caseId: c.id, query: c.query, queryType: c.queryType,
    strategy: rule === "v1" ? "超时→立即换 B（v1）" : "超时→重试 A，仍超时→换 B（v2）",
    steps: r.steps, callCount: r.steps.length, finalValue: r.finalValue, fresh: r.fresh,
    envResult: correct ? "success" : "failure", groundTruth: c.groundTruth, rule, correct };
}

interface TypeStat { total: number; correct: number; calls: number }
interface Summary {
  rule: RuleId; total: number; correct: number; accuracyPct: string; calls: number; avgCalls: string;
  retryable: TypeStat; permanent: TypeStat; ok: TypeStat; }

function summarize(runs: ReplayRun[]): Summary {
  const byType = (qt: QueryType): TypeStat => {
    const rs = runs.filter((r) => r.queryType === qt);
    return { total: rs.length, correct: rs.filter((r) => r.correct).length, calls: rs.reduce((s, r) => s + r.callCount, 0) };
  };
  const total = runs.length, correct = runs.filter((r) => r.correct).length;
  const calls = runs.reduce((s, r) => s + r.callCount, 0);
  return { rule: runs[0].rule, total, correct, accuracyPct: ((100 * correct) / total).toFixed(1), calls,
    avgCalls: (calls / total).toFixed(2),
    retryable: byType("retryable-timeout"), permanent: byType("permanent-timeout"), ok: byType("ok") };
}

const HELDOUT = CASES.filter((c) => c.split === "heldout");
const v1Runs = HELDOUT.map((c) => executeRule("v1", c)), v2Runs = HELDOUT.map((c) => executeRule("v2", c));
const S1 = summarize(v1Runs), S2 = summarize(v2Runs);

// ---------- 输出 ----------

const lines: string[] = []; const say = (s = "") => lines.push(s);
const v1ByCase = new Map(v1Runs.map((r) => [r.caseId, r])), v2ByCase = new Map(v2Runs.map((r) => [r.caseId, r]));

say(`[1] 原始轨迹保存 + 冻结工具版本清单（书 L96：保存原始轨迹与环境结果，固定任务和工具版本）`);
say(`    冻结版本：${FROZEN_VERSIONS.map((v) => `${v.tool}@${v.version}`).join(" / ")}`);
for (const r of DISTILL_RUNS) {
  say(`    ${r.trajectoryId}  ${r.query}  [${r.queryType}]`);
  say(`      步骤: ${renderSteps(r.steps)}  →  环境结果: ${r.envResult}（标准答案 ${r.groundTruth}，${r.callCount} 次调用）`);
}
say(`    → 写入 out/01-trajectories.json（含版本清单，原始轨迹按版本冻结保存）`);
say();
say(`[2] 单次运行分析（模板生成，书 L97：任务类型/所需能力/实际策略/错误/例外）`);
for (const a of DISTILL_RUNS.map((r) => analyze(r, r.trajectoryId === "T1" ? "switch" : "retry-then-switch"))) {
  say(`    ${a.trajectory}（任务族 ${a.taskFamily}）  任务类型: ${a.taskType}`);
  say(`      所需能力: ${a.requiredAbilities.join("、")}  实际策略: ${a.actualStrategy}`);
  say(`      错误: ${a.errors.join("；")}  例外: ${a.exceptions.join("；")}`);
  say(`      经验草案: ${a.draftHypothesis}`);
}
say(`    → 写入 out/02-run-analyses.json`);
say();
say(`[3] 按任务族 ${TASK_FAMILY} 聚合 → 候选规则支持/反驳对照表（书 L98：列出支持与反驳它的轨迹）`);
say(`    候选规则:「${CANDIDATE_RULE}」`);
say(`      支持: ${SUPPORT.map((x) => `${x.trajectory}（${x.why}）`).join("；")}`);
say(`      反驳: ${REFUTE.map((x) => `${x.trajectory}（${x.why}）`).join("；")}`);
say(`    → 书 L90 之问:「超时就换工具」还站得住吗？——只看 T1 站得住；面对 T2 站不住，需要加限定条件（重试一次仍超时才换）`);
say(`      → 两条记录拟出的建议比单条记录更有针对性`);
say(`    → 写入 out/03-support-refute.json`);
say();
say(`[4] 两条知识条目初稿（书 L88 六字段：适用场景/推荐策略/禁止做法/例外/来源/最近验证时间）`);
for (const [tag, e] of [["v1", V1], ["v2", V2]] as const) {
  say(`    ${tag}（${e.status}）`);
  for (const k of ["适用场景", "推荐策略", "禁止做法", "例外", "来源", "最近验证时间"] as const) say(`      ${k}: ${e[k]}`);
}
say(`    → 写入 out/04-entries-draft.json`);
say();
say(`[5] held-out 回放对比（书 L100：在未参与提炼的新任务上测试）`);
say(`    held-out 6 条（未参与提炼）：retryable-timeout×3 / permanent-timeout×2 / ok×1`);
say(`    A=quotes-latest@1.0  B=quotes-archive@2.0  ✓对=与内置标准答案一致  ✗错=不一致`);
for (const c of HELDOUT) {
  const f = (r: ReplayRun) => `${renderSteps(r.steps)} ${r.correct ? "✓对" : "✗错"} [${r.callCount}次]`;
  say(`    ${c.id.padEnd(4)} ${c.queryType.padEnd(19)} v1: ${f(v1ByCase.get(c.id)!)}  |  v2: ${f(v2ByCase.get(c.id)!)}`);
}
say(`    汇总: v1 正确率 ${S1.correct}/${S1.total} = ${S1.accuracyPct}%，平均调用 ${S1.avgCalls} 次/查询`);
say(`          v2 正确率 ${S2.correct}/${S2.total} = ${S2.accuracyPct}%，平均调用 ${S2.avgCalls} 次/查询`);
say(`    分型: v1  retryable ${S1.retryable.correct}/${S1.retryable.total} 对 | permanent ${S1.permanent.correct}/${S1.permanent.total} 对 | ok ${S1.ok.correct}/${S1.ok.total} 对`);
say(`          v2  retryable ${S2.retryable.correct}/${S2.retryable.total} 对 | permanent ${S2.permanent.correct}/${S2.permanent.total} 对 | ok ${S2.ok.correct}/${S2.ok.total} 对`);
say(`    权衡: v2 在 2 条 permanent-timeout 上各比 v1 多 1 次调用（重试开销 2→3 次），换回 retryable-timeout 3 条全对`);
say(`          （v1 全错：过早换 B 拿到过期子集数据）——v2 用确定性可计量的重试开销，换掉了一类系统性错误。`);
say(`    → 结论（书 L90）：两条记录拟出的建议比单条记录更有针对性；v2 条目的「例外」字段记录了重试条件`);
say(`      （重试一次仍超时→换 B），规则形状由正反例聚合改变。`);
say(`    → 写入 out/05-heldout-replay.json`);
say();

// step6 v2 通过 held-out 验证 → 转正（书 L88 正式文档 / L104 四类材料）
const promoted: Entry = { ...V2, status: `已转正（${NOW}，held-out ${S2.correct}/${S2.total} 通过）`,
  "最近验证时间": `${NOW}（held-out 6 条回放：v2 ${S2.correct}/${S2.total} 对，v1 ${S1.correct}/${S1.total} 对）`,
  "来源": "轨迹 T1（支持）＋ 轨迹 T2（反驳）＋ held-out H1–H6 回放验证" };

const formalDoc = `# 正式经验文档：price-query 超时策略

- 状态: ${promoted.status}
- 适用场景: ${promoted["适用场景"]}
- 推荐策略: ${promoted["推荐策略"]}
- 禁止做法: ${promoted["禁止做法"]}
- 例外: ${promoted["例外"]}
- 来源: ${promoted["来源"]}
- 最近验证时间: ${promoted["最近验证时间"]}

## 入库依据（书 L104：四类材料共同决定一条经验是否进入正式知识库）

1. 反思草案：单次运行分析提出「先重试再换」假设（out/02-run-analyses.json）
2. 环境结果：T1/T2 轨迹成败由内置 ground truth 判定（out/01-trajectories.json）
3. 跨轨迹对照：支持 [T1] / 反驳 [T2] 界定适用条件（out/03-support-refute.json）
4. 新任务检验：held-out 6 条回放，v2 ${S2.correct}/${S2.total} 正确（out/05-heldout-replay.json）
## 验证对比
- v1（仅凭支持证据）: 正确率 ${S1.correct}/${S1.total}（${S1.accuracyPct}%），retryable-timeout ${S1.retryable.correct}/${S1.retryable.total}（过早换 B 拿过期子集），平均 ${S1.avgCalls} 次调用/查询
- v2（纳入反驳证据）: 正确率 ${S2.correct}/${S2.total}（${S2.accuracyPct}%），代价是 permanent-timeout 各多 1 次重试调用，平均 ${S2.avgCalls} 次调用/查询
`;
say(`[6] v2 通过 held-out 验证 → 转正为正式经验文档（书 L88 三层材料之顶层 / L104 四类材料齐备）`);
say(`    四类材料: 反思草案([2]) + 环境结果([1]成败判定) + 跨轨迹对照([3]) + 新任务检验([5])`);
say(`    正式文档: ${promoted.id}  状态=${promoted.status}`);
say(`    → 写入 out/06-formal-experience.md`);
say();

mkdirSync(OUT, { recursive: true });
const dump = (name: string, data: unknown) => writeFileSync(join(OUT, name), data as string);
dump("01-trajectories.json", JSON.stringify({ frozenAt: NOW, frozenToolVersions: FROZEN_VERSIONS, trajectories: DISTILL_RUNS }, null, 2));
dump("02-run-analyses.json", JSON.stringify(DISTILL_RUNS.map((r) => analyze(r, r.trajectoryId === "T1" ? "switch" : "retry-then-switch")), null, 2));
dump("03-support-refute.json", JSON.stringify({ taskFamily: TASK_FAMILY, candidateRule: CANDIDATE_RULE, support: SUPPORT, refute: REFUTE, bookQuestion: "超时就换工具还站得住吗？（chapter9.md L90）" }, null, 2));
dump("04-entries-draft.json", JSON.stringify({ v1: V1, v2: V2 }, null, 2));
dump("05-heldout-replay.json", JSON.stringify({ heldOut: { retryableTimeout: 3, permanentTimeout: 2, ok: 1 },
  perQuery: HELDOUT.map((c) => ({ case: c.id, queryType: c.queryType, v1: v1ByCase.get(c.id), v2: v2ByCase.get(c.id) })),
  v1: S1, v2: S2,
  tradeOff: "v2 在 2 条 permanent-timeout 上各多 1 次重试调用，换回 retryable-timeout 3 条全对（v1 全错：过早换 B 拿过期子集）" }, null, 2));
dump("06-formal-experience.md", formalDoc);

// ---------- 自查（规格 observable 逐条） ----------

const checks: [string, boolean][] = [
  ["支持/反驳表：同一候选规则被 T1 支持又被 T2 反驳", SUPPORT[0].trajectory === "T1" && REFUTE[0].trajectory === "T2"],
  ["v1 在 3 条 retryable-timeout 全错，且失败值均为 B 的过期子集（fresh=false）",
    S1.retryable.total === 3 && S1.retryable.correct === 0
      && v1Runs.filter((r) => r.queryType === "retryable-timeout").every((r) => !r.fresh && !r.correct)],
  ["v2 在 3 条 retryable-timeout 全对（先重试 A，重试即成功）", S2.retryable.total === 3 && S2.retryable.correct === 3],
  ["v2 在 2 条 permanent-timeout 上各比 v1 多 1 次调用（2→3），结果仍全对",
    S2.permanent.calls === S1.permanent.calls + 2 && S2.permanent.correct === 2],
  ["v2 条目「例外」字段记录了重试条件", V2["例外"].includes("重试")],
  ["正式经验文档含六字段且状态=已转正",
    ["适用场景", "推荐策略", "禁止做法", "例外", "来源", "最近验证时间"].every((k) => formalDoc.includes(k)) && formalDoc.includes("已转正")],
];

say(`[7] 自查（规格 observable 逐条）`);
let failed = 0;
for (const [name, ok] of checks) {
  say(`    ${ok ? "PASS" : "FAIL"} ${name}`);
  if (!ok) failed++;
}
if (failed > 0) { console.error(`自查 ${failed} 项失败`); process.exit(1); }
for (const l of lines) console.log(l);
console.log("demo 完成");
