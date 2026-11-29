// 09-knowledge-distillation —— 经验沉淀为知识（第 9 章 §将经验沉淀为知识）
// 单文件：机制本体即本文件，`node main.ts` 直接运行（零依赖，仅 node:fs/node:path）。
// 全程确定性：无网络、无 LLM。轨迹、分析模板、规则执行器、ground truth 全部内置，可离线重复运行。
// 书对应：ai-agent-book/book/chapter9.md L84 / L88 / L90 / L94-100 / L104。
//
// 机制地图（五步流程 + 转正 + 自查，与输出 [1]-[7] 一一对应）：
//   [1] 保存原始轨迹并冻结工具版本（L96）→ [2] 单次运行分析五要素（L97）→ [3] 支持/反驳对照表（L98、L90 之问）
//   → [4] 六字段条目初稿 v1/v2（L88、L99）→ [5] held-out 回放对比 v1 vs v2（L100）→ [6] 转正（L104 四类材料齐备）→ [7] 自查。
// 为什么 held-out 不可省：只用提炼集自查，规则最多"记住"T1/T2；只有在未参与提炼的新任务上回放，
// 才能证明规则是"归纳出的经验"而非"对样本的复述"——v1/v2 的差异只有在这里才变成可计量的正确率差。
// 全程确定性（无网络无 LLM）：模拟器/ground truth 内置，验证的是"提炼流程的形状"，重跑输出逐字一致。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// 产物收敛在 demo 目录 out/ 内（6 个文件，与五步一一对应）；时间戳固定保证逐字可复现。
const OUT = join(import.meta.dirname, "out");
const NOW = "2026-11-28"; // 固定时间戳：保证重复运行输出逐字一致

// ---------- 内置查询用例（distill=提炼集 / heldout=未参与提炼的检验集） ----------

// 查询类型是本场景的"故障物理学"：retryable（A 首次超时、重试即成）、permanent（A 恒超时）、ok（一次成功）。
type QueryType = "retryable-timeout" | "permanent-timeout" | "ok";
// 单条用例 = 查询文本 + 类型 + 内置标准答案 + B 工具的返回值与新鲜度：ground truth 写死在用例里，
// 环境结果的判定不依赖任何外部服务——确定性复刻的证据基座。
interface QueryCase {
  id: string; query: string; queryType: QueryType; groundTruth: string; toolBValue: string;
  toolBFresh: boolean; split: "distill" | "heldout"; // B 对 retryable 类查询返回过期子集（判错），其余返回正确值
}

// toolB 对 retryable 类返回"过期子集"（fresh=false 判错）是刻意的场景设定：B 的缺陷只在特定查询类型暴露，
// 这让 T1/T2 的支持/反驳有具体形状，也让 held-out 上 v1 的失败可解释——是系统性错误，不是随机错。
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
// 为什么冻结：超时行为是 A@1.0 的属性、过期子集是 B@2.0 的属性——版本一变，T1/T2 与规则的前提就失效。
// 经验必须连同"它从哪个版本的世界上归纳出来"一起保存：这是"原始轨迹按版本冻结"的落码（L96）。
const FROZEN_VERSIONS = [
  { tool: "quotes-latest（A）", version: "1.0", note: "主工具：实时价；retryable 类首次调用超时、重试可成功，permanent 类恒超时" },
  { tool: "quotes-archive（B）", version: "2.0", note: "备用工具：归档价；对 retryable 类查询返回过期子集（判错），其余查询返回正确值" },
];

// ---------- 模拟器（纯函数） ----------
// 执行策略 switch=超时立即换 B（T1 的实际做法 / v1 规则）；retry-then-switch=先重试 A，仍超时才换 B（v2 规则）
// 纯函数 + 无随机是"重跑逐字一致"的前提；策略被显式参数化，v1/v2 才能作为同一模拟器上的两种策略被公平对比。

// 轨迹的最小单位：一次工具调用一步，带序号、调用名、结果与值——callCount、renderSteps、落盘都吃它。
interface ToolStep { seq: number; call: string; outcome: "timeout" | "ok"; value?: string }

// A 的超时行为按查询类型写死：retryable 首次超时、重试成功；permanent 恒超时——故障深度 ≤1 ≤ 重试上限，
// 保证"先重试再换"策略在 retryable 上必然收益（第 5 步的 trade-off 才可计量）。
function callA(c: QueryCase, nth: number): { timeout: boolean; value?: string } {
  if (c.queryType === "ok") return { timeout: false, value: c.groundTruth };
  if (c.queryType === "permanent-timeout") return { timeout: true };
  return nth >= 2 ? { timeout: false, value: c.groundTruth } : { timeout: true }; // retryable：首次超时，重试成功
}
// B 的返回值与新鲜度直接取自用例定义：工具行为是场景设定的一部分，不是模拟出来的。
const callB = (c: QueryCase) => ({ value: c.toolBValue, fresh: c.toolBFresh });
// 策略即"经验的候选形态"：把经验条目压成一个可执行的分岔选择，才能在模拟器上量化对比。
type Policy = "switch" | "retry-then-switch";

// 策略执行器：按 policy 决定超时后"立即换 B"还是"先重试一次 A"。fresh 记录最终数据是否新鲜——
// 判"对"不只看值相等还要看新鲜度：这正是"B 返回过期子集也算错"的规格落点（README 边界条：
// 真实归档工具更糟时，需要数据新鲜度校验进 Harness）。
function runPolicy(c: QueryCase, policy: Policy): { steps: ToolStep[]; finalValue: string; fresh: boolean } {
  const steps: ToolStep[] = [];
  let seq = 0, nthA = 0, fresh = true, finalValue = "";
  // pushA/pushB 统一记步与序号：steps 是轨迹的原子单位，renderSteps 与 callCount 都消费它。
  const pushA = () => {
    const r = callA(c, ++nthA);
    steps.push({ seq: ++seq, call: `A#${nthA}`, outcome: r.timeout ? "timeout" : "ok", value: r.value }); return r;
  };
  const pushB = () => {
    const r = callB(c);
    fresh = r.fresh; finalValue = r.value; steps.push({ seq: ++seq, call: "B", outcome: "ok", value: r.value });
  };
  // 策略分岔只在"首次超时"之后：ok 直接成功；switch 立即换 B；retry-then-switch 先重试、仍超时才换 B。
  const r1 = pushA();
  if (!r1.timeout) { finalValue = r1.value!; }
  else if (policy === "switch") { pushB(); }
  else { const r2 = pushA(); if (!r2.timeout) { finalValue = r2.value!; } else { pushB(); } }
  return { steps, finalValue, fresh };
}

// 步骤渲染成"A#1超时→B→¥129.00"这样的可读链路：轨迹要能被人逐段核对，不只是给机器算分。
const renderSteps = (steps: ToolStep[]) =>
  steps.map((s) => (s.outcome === "timeout" ? `${s.call}超时` : `${s.call}→${s.value}`)).join("→");

// ---------- 提炼集原始轨迹（step1） ----------
// T1：查询超时→换 tool B→成功（支持"超时就换"）；T2：查询超时→重试 tool A→成功（反驳"超时就换"）

// 轨迹结构含环境结果（envResult 由内置 ground truth 判定）——"环境结果"是与模型自述不同的证据层
// （书：保存原始轨迹与环境结果），提炼材料里两者都要有。
interface RawRun {
  trajectoryId: string; caseId: string; query: string; queryType: QueryType; strategy: string; steps: ToolStep[];
  callCount: number; finalValue: string; fresh: boolean; envResult: "success" | "failure"; groundTruth: string;
}

// 用例+策略 → 原始轨迹：success = 最终值等于标准答案且数据新鲜——环境结果不依赖模型自述。
function toRawRun(c: QueryCase, policy: Policy, strategy: string): RawRun {
  const r = runPolicy(c, policy);
  const success = r.finalValue === c.groundTruth && r.fresh;
  return { trajectoryId: c.id, caseId: c.id, query: c.query, queryType: c.queryType, strategy,
    steps: r.steps, callCount: r.steps.length, finalValue: r.finalValue, fresh: r.fresh,
    envResult: success ? "success" : "failure", groundTruth: c.groundTruth };
}

// T1 真实走过 switch 策略、T2 真实走过 retry-then-switch：两条轨迹各自"发生过"，聚合层才有支持与反驳可言。
const DISTILL_RUNS: RawRun[] = [
  toRawRun(CASES[0], "switch", "超时→改用备用工具 B"),
  toRawRun(CASES[1], "retry-then-switch", "超时→重试原工具 A（重试即成功，未换工具）"),
];

// ---------- step2 单次运行分析（书 L97：任务类型/所需能力/实际策略/错误/例外） ----------

// 五要素里最关键的是"例外"：T1 的例外是"B 在此查询上恰好没暴露缺陷"，T2 的例外是"重试即成功、换 B 反而错"——
// 例外是后面反驳证据的雏形：单次分析阶段就要把它记下来，不能等聚合时再脑补。
interface RunAnalysis {
  trajectory: string; taskFamily: string; taskType: string; requiredAbilities: string[]; actualStrategy: string;
  errors: string[]; exceptions: string[]; draftHypothesis: string;
}

// 分析是模板生成（非 LLM）：同样的输入永远同样的五要素——单次分析的确定性是"聚合层可比"的前提。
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

// 聚合层的动作只有一个：把同一条候选规则的支持与反驳轨迹并排放。规则形状的修改（加"重试一次仍超时"限定）
// 由证据驱动，不由偏好驱动——这正是 L90"两条记录拟出的建议比单条记录更有针对性"的机制化。
const TASK_FAMILY = "price-query";
// 候选规则用一句话陈述（而非结构化对象）：聚合阶段的规则还是"假设"，结构化留给第 4 步的六字段条目。
const CANDIDATE_RULE = "查询超时 → 改用备用工具 B";
// SUPPORT/REFUTE 用"轨迹号+为什么"的最小结构：聚合层只关心"哪条轨迹、支持还是反驳、理由是什么"——
// 证据要可溯源（指向 T1/T2），不是把轨迹全文抄一遍。
const SUPPORT = [{ trajectory: "T1", why: "A 恒超时(permanent-timeout)→换 B 成功且数据正确" }];
const REFUTE = [{ trajectory: "T2", why: "A 首次超时但重试即成功——该查询不需要换工具；且 B 对该类查询返回过期子集" }];

// ---------- step4 知识条目初稿（书 L88 六字段） ----------

// 六字段是"正式经验文档"的最小契约，每个字段各有独立职责：适用场景=路由、推荐策略=可执行主体、
// 禁止做法=副作用防线、例外=边界、来源=可追溯、最近验证时间=时效。知识要入库，先得是可发现、
// 可校验的固定形态（Pi 对照见 README：pi/packages/coding-agent/src/core/package-manager.ts:280-288）。
interface Entry {
  id: string; status: string; "适用场景": string; "推荐策略": string; "禁止做法": string;
  "例外": string; "来源": string; "最近验证时间": string;
}

// v1 只凭支持证据 T1 起草："例外"空着（未观察到例外）、"最近验证时间"未验证——初稿诚实记录证据边界，
// 为第 5 步 held-out 检验留出"待验证"状态：格式相同、内容尚浅。
const V1: Entry = {
  id: "price-query/timeout-fallback/v1", status: "初稿（仅凭支持证据 T1）",
  "适用场景": "price-query 任务族：价格查询调用超时", "推荐策略": "查询超时即改用备用工具 B",
  "禁止做法": "超时后重试原工具 A（视重试为浪费调用）",
  "例外": "未记录——提炼集仅 1 条支持轨迹，未观察到例外",
  "来源": "轨迹 T1（单条支持性证据）", "最近验证时间": "未验证（待 held-out 检验）",
};
// v2 纳入反驳证据 T2：推荐策略加了"先重试一次"限定，禁止做法写明"首次超时立即换 B"的风险，
// 例外字段记录"重试仍超时→换 B、换 B 后核对新鲜度"——反驳证据的落点全在字段内容里（书 L88：
// "分析和知识则随新增证据修订"的具体形状：格式从未变，变的是内容）。
const V2: Entry = {
  id: "price-query/timeout-fallback/v2", status: "初稿（纳入支持 T1 + 反驳 T2）",
  "适用场景": "price-query 任务族：价格查询调用超时",
  "推荐策略": "查询超时先重试原工具 A 一次；重试仍超时才改用备用工具 B",
  "禁止做法": "首次超时立即换 B——retryable-timeout 类查询会拿到 B 的过期子集数据",
  "例外": "重试一次仍超时（工具 A 永久不可用）→ 换 B；换用 B 后应核对数据新鲜度",
  "来源": "轨迹 T1（支持：超时换 B 成功）＋ 轨迹 T2（反驳：重试即成功，超时不必然换工具）", "最近验证时间": "未验证（待 held-out 检验）",
};

// ---------- step5 规则执行器在 held-out 上回放（书 L100） ----------

// 规则执行器把"推荐策略"变成可执行行为：v1→switch、v2→retry-then-switch，同一模拟器上回放——
// 经验条目不是文档装饰，而是可测的策略；"写下来的经验必须可执行、可检验"。
type RuleId = "v1" | "v2";
// 回放运行 = 原始轨迹结构 + 规则版本 + 对错判定：同一结构让提炼集与检验集的结果可互相对照。
interface ReplayRun extends RawRun { rule: RuleId; correct: boolean }

// executeRule 是"条目→行为"的翻译器：v1/v2 条目的推荐策略字段在这里映射成模拟器策略——
// 翻译写死后，条目就不再是散文而是可执行规格。
function executeRule(rule: RuleId, c: QueryCase): ReplayRun {
  const policy: Policy = rule === "v1" ? "switch" : "retry-then-switch";
  const r = runPolicy(c, policy);
  const correct = r.finalValue === c.groundTruth && r.fresh;
  return { trajectoryId: `replay:${rule}:${c.id}`, caseId: c.id, query: c.query, queryType: c.queryType,
    strategy: rule === "v1" ? "超时→立即换 B（v1）" : "超时→重试 A，仍超时→换 B（v2）",
    steps: r.steps, callCount: r.steps.length, finalValue: r.finalValue, fresh: r.fresh,
    envResult: correct ? "success" : "failure", groundTruth: c.groundTruth, rule, correct };
}

// 分型统计的格子：total/correct/calls 三元组——正确率与调用开销并排，才有"权衡"可言。
interface TypeStat { total: number; correct: number; calls: number }
interface Summary {
  rule: RuleId; total: number; correct: number; accuracyPct: string; calls: number; avgCalls: string;
  retryable: TypeStat; permanent: TypeStat; ok: TypeStat; }

// 汇总按查询类型分型统计：v1 的错集中在 retryable（过早换 B 拿过期子集）——分型才看得出"系统性错误"
// 与"随机错误"的区别，一个总正确率数字看不出错在哪里。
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

// held-out 集 = 未参与提炼的 6 条：检验的是"迁移"（新实例上规则是否成立），不是对提炼材料的记忆。
const HELDOUT = CASES.filter((c) => c.split === "heldout");
const v1Runs = HELDOUT.map((c) => executeRule("v1", c)), v2Runs = HELDOUT.map((c) => executeRule("v2", c));
// 两份汇总一次性算好：[5] 的对照表、[6] 的转正依据、[7] 的自查断言都引用同一组数字——单一事实来源。
const S1 = summarize(v1Runs), S2 = summarize(v2Runs);

// ---------- 输出 ----------

// 输出全部先攒进 lines、自查（[7]）通过后才统一打印：自查失败 exit 1，不会打印半份"成功叙事"。
const lines: string[] = []; const say = (s = "") => lines.push(s);
// 按 caseId 建索引，输出时把 v1/v2 同一用例并排打印——"对照"是本 demo 的基本呈现方式。
const v1ByCase = new Map(v1Runs.map((r) => [r.caseId, r])), v2ByCase = new Map(v2Runs.map((r) => [r.caseId, r]));

// [1] 先打印冻结版本再逐条轨迹：读轨迹前先知道"这是哪个版本工具上发生的"，可比性才有前提。
say(`[1] 原始轨迹保存 + 冻结工具版本清单（书 L96：保存原始轨迹与环境结果，固定任务和工具版本）`);
say(`    冻结版本：${FROZEN_VERSIONS.map((v) => `${v.tool}@${v.version}`).join(" / ")}`);
for (const r of DISTILL_RUNS) {
  say(`    ${r.trajectoryId}  ${r.query}  [${r.queryType}]`);
  say(`      步骤: ${renderSteps(r.steps)}  →  环境结果: ${r.envResult}（标准答案 ${r.groundTruth}，${r.callCount} 次调用）`);
}
say(`    → 写入 out/01-trajectories.json（含版本清单，原始轨迹按版本冻结保存）`);
say();
// [2] 单次分析逐条打印五要素：两条"例外"的内容（B 未暴露缺陷 / 重试即成功）就是后面反驳证据的来源。
say(`[2] 单次运行分析（模板生成，书 L97：任务类型/所需能力/实际策略/错误/例外）`);
for (const a of DISTILL_RUNS.map((r) => analyze(r, r.trajectoryId === "T1" ? "switch" : "retry-then-switch"))) {
  say(`    ${a.trajectory}（任务族 ${a.taskFamily}）  任务类型: ${a.taskType}`);
  say(`      所需能力: ${a.requiredAbilities.join("、")}  实际策略: ${a.actualStrategy}`);
  say(`      错误: ${a.errors.join("；")}  例外: ${a.exceptions.join("；")}`);
  say(`      经验草案: ${a.draftHypothesis}`);
}
say(`    → 写入 out/02-run-analyses.json`);
say();
// [3] 支持与反驳各打印一行"轨迹号（为什么）"，然后复述书 L90 之问——对照表是给人看的分岔点，
// 机器可读版本落在 out/03-support-refute.json。
say(`[3] 按任务族 ${TASK_FAMILY} 聚合 → 候选规则支持/反驳对照表（书 L98：列出支持与反驳它的轨迹）`);
say(`    候选规则:「${CANDIDATE_RULE}」`);
say(`      支持: ${SUPPORT.map((x) => `${x.trajectory}（${x.why}）`).join("；")}`);
say(`      反驳: ${REFUTE.map((x) => `${x.trajectory}（${x.why}）`).join("；")}`);
say(`    → 书 L90 之问:「超时就换工具」还站得住吗？——只看 T1 站得住；面对 T2 站不住，需要加限定条件（重试一次仍超时才换）`);
say(`      → 两条记录拟出的建议比单条记录更有针对性`);
say(`    → 写入 out/03-support-refute.json`);
say();
// [4] v1/v2 六字段全文打印后对照：字段格式相同、内容不同——反驳证据改写的是内容（尤其"例外"），格式从未变。
say(`[4] 两条知识条目初稿（书 L88 六字段：适用场景/推荐策略/禁止做法/例外/来源/最近验证时间）`);
for (const [tag, e] of [["v1", V1], ["v2", V2]] as const) {
  say(`    ${tag}（${e.status}）`);
  for (const k of ["适用场景", "推荐策略", "禁止做法", "例外", "来源", "最近验证时间"] as const) say(`      ${k}: ${e[k]}`);
}
say(`    → 写入 out/04-entries-draft.json`);
say();
// [5] 逐查询并排 12 行（v1|v2）：权衡要落到每一题——平均数会掩盖"错集中在哪一类"（分型行就是补这个）。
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
// 转正不是"初稿改改"：状态、最近验证时间、来源三处字段都要升级为已验证形态——来源里必须写上 held-out
// 回放结果，保持"每项更新有来源、有结果"（可追溯性的最小实现）；v1/v2 初稿保持原样存档，历史不可篡改。
const promoted: Entry = { ...V2, status: `已转正（${NOW}，held-out ${S2.correct}/${S2.total} 通过）`,
  "最近验证时间": `${NOW}（held-out 6 条回放：v2 ${S2.correct}/${S2.total} 对，v1 ${S1.correct}/${S1.total} 对）`,
  "来源": "轨迹 T1（支持）＋ 轨迹 T2（反驳）＋ held-out H1–H6 回放验证" };

// 正式经验文档 = 三层材料的顶层（原始轨迹 / 单次分析 / 正式文档）：入库依据一节把 L104 四类材料
// 逐一落到 out/ 的具体文件——缺任何一类材料都不该转正。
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
// [6] 宣布转正：四类材料（草案/环境结果/跨轨迹对照/新任务检验）在 [2][1][3][5] 各有落点——打印时逐项点名，
// 让"为什么可以转正"有逐条依据。
say(`[6] v2 通过 held-out 验证 → 转正为正式经验文档（书 L88 三层材料之顶层 / L104 四类材料齐备）`);
say(`    四类材料: 反思草案([2]) + 环境结果([1]成败判定) + 跨轨迹对照([3]) + 新任务检验([5])`);
say(`    正式文档: ${promoted.id}  状态=${promoted.status}`);
say(`    → 写入 out/06-formal-experience.md`);
say();

// 六个产物文件与五步流程一一对应（01 轨迹/02 分析/03 对照/04 条目/05 回放/06 正式文档）：产物即证据链，
// 供人复查"这条经验是怎么来的"。
mkdirSync(OUT, { recursive: true });
// dump 统一落盘出口：文件名编号即步骤编号，产物顺序与流程顺序一致。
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

// 确定性 demo 的验收方式是断言而非目测：6 项自查对应规格 observable（支持/反驳形状、v1 系统性失败、
// v2 全对、重试开销计量、例外字段、六字段转正）——任一 FAIL 即非 0 退出，输出一行都不落屏。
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

// [7] 自查逐项打印：这是规格 observable 的验收现场，断言引用的 S1/S2 与 [5] 输出同源。
say(`[7] 自查（规格 observable 逐条）`);
let failed = 0;
for (const [name, ok] of checks) {
  say(`    ${ok ? "PASS" : "FAIL"} ${name}`);
  if (!ok) failed++;
}
if (failed > 0) { console.error(`自查 ${failed} 项失败`); process.exit(1); }
// 自查全过才落屏：[1]-[6] 的输出作为整体一次性呈现（见 lines 缓冲处的说明）。
for (const l of lines) console.log(l);
console.log("demo 完成");
