// 07-paired-stats —— 配对比较 demo（chapter7.md §评估结果的统计显著性 L647-685）
// 纯计算、确定性、无 LLM 调用（needsLLM=false）。按 agent-lab 约定保留服务常量（本 demo 未使用）：
// 机制地图：[1] 配对计算（键集合守卫 + gains/losses + 净差）→ [2] 四格表 →
//   [3] SE 与正态/Wilson 置信区间 + 同为 70→73 的两种世界 → [4] flaky 标记 → [5] 多重比较提示 → [6] stats-report.json。
// 为什么"配对"是主语：两个配置在同一批 (任务,种子) 键上各跑一遍，逐键差值把"任务难度"
// 从方差里减掉——这是 McNemar 四格与一切后续统计的前提（L647-685）。
const BASE_URL = "http://127.0.0.1:3065/v1";
const API_KEY = "123456789";
const MODEL = "sn-deepseek-v4-1-flash-1017";
// 按 agent-lab 约定保留服务常量但显式 void 掉：本 demo 不发任何网络请求（needsLLM=false），
// 保留常量只是让所有 demo 的文件头形态一致。
void BASE_URL; void API_KEY; void MODEL;

import { writeFileSync } from "node:fs";
import { join } from "node:path";

// 结果只有 0/1 两态：demo 面向"通过/失败"这类二元指标；Pi 的 summarizeMetric（report.ts:284-305）
// 经 select 函数支持任意连续指标（token、成本、时延），配对差值的骨架不变。
type Bit = 0 | 1;

// ---------- 配对计算核心：移植书 L667-681 的 Python ----------
// 配对比较的全部产出装进一个结构：gains/losses 是"哪些键翻转了"，cells 是四格计数，
// netDelta/rateA/rateB 是三层数字——同一份数据的三种视角，"总分 vs 逐题差值"的对照靠它们。
interface PairedComparison {
  n: number;
  gains: string[]; // 由败转胜的任务（diff=+1）
  losses: string[]; // 由胜转败的任务（diff=-1）
  netDelta: number; // sum(changes)/n，书 L680 打印的 +25%
  rateA: number;
  rateB: number;
  cells: { bothPass: string[]; onlyA: string[]; onlyB: string[]; bothFail: string[] };
}

// 键是 "任务|种子" 复合字符串（书里用 (task, seed) 元组）：统计单位是"键"而非"任务"——
// 同一任务的多种子是相关样本（L661 的聚类警告），taskOf 只做展示分组，不做合并统计。
function taskOf(key: string): string {
  return key.split("|")[0] ?? key; // 键格式 "任务|种子"，对应书的 (task, seed) 元组
}

// 配对计算核心，移植书 L665-681 的 Python：一次遍历同时产出 gains/losses、四格与三个率。
// diff=+1（由败转胜）进 gains、-1（由胜转退）进 losses；both-pass/both-fail 两个一致格
// 不进 gains/losses——差异只可能来自翻转键。键集合不一致直接抛错（L673-674）：数据对不齐
// 就拒绝计算、绝不静默对齐，与 Pi report.ts:250-282 resolvePair 剔除残缺配对是同一原则。
function pairedCompare(a: Record<string, Bit>, b: Record<string, Bit>): PairedComparison {
  // 对齐书 L673-674：键集合（任务+种子）不一致直接抛错，绝不静默对齐
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  const sameKeys = ka.length === kb.length && new Set([...ka, ...kb]).size === ka.length;
  if (!sameKeys) {
    throw new Error("ValueError: 两个配置需要覆盖相同的任务和种子");
  }
  const gains: string[] = [];
  const losses: string[] = [];
  const cells = { bothPass: [] as string[], onlyA: [] as string[], onlyB: [] as string[], bothFail: [] as string[] };
  let sumChanges = 0;
  let passA = 0;
  let passB = 0;
  for (const key of ka) { // 对象键保持插入序，与书 Python dict 的遍历序一致
    const diff = b[key] - a[key];
    sumChanges += diff;
    passA += a[key];
    passB += b[key];
    if (a[key] === 1 && b[key] === 1) cells.bothPass.push(taskOf(key));
    else if (a[key] === 1 && b[key] === 0) cells.onlyA.push(taskOf(key));
    else if (a[key] === 0 && b[key] === 1) cells.onlyB.push(taskOf(key));
    else cells.bothFail.push(taskOf(key));
    if (diff === 1) gains.push(taskOf(key));
    else if (diff === -1) losses.push(taskOf(key));
  }
  const n = ka.length;
  return { n, gains, losses, netDelta: sumChanges / n, rateA: passA / n, rateB: passB / n, cells };
}

// ---------- 第3部分：SE、正态近似 CI 与 Wilson CI（书 L651-657） ----------
// SE 与 CI 量化"单组成功率"的波动（L653-657），与配对差值互补：前者回答"70% 这一行有多稳"，
// 后者回答"配置 B 比 A 好多少"。正态近似公式简单但靠大样本与温和的 p̂ 撑腰；Wilson 多两行公式
// 换来边界安全（p̂→0/1 或 n 小时仍守住 [0,1]）——L657 原话建议小样本/极端 p 用 Wilson。
const Z95 = 1.96;
function normalCI(passes: number, n: number): { se: number; low: number; high: number } {
  const p = passes / n;
  const se = Math.sqrt((p * (1 - p)) / n); // 书 L653-655：SE(p̂)≈sqrt(p̂(1-p̂)/n)
  const half = Z95 * se;
  return { se, low: p - half, high: p + half };
}
// Wilson 把 z²/n 并进分母当"伪样本量"、中心点向 0.5 收缩——这就是它小样本稳健的全部秘密。
function wilsonCI(passes: number, n: number, z = Z95): [number, number] {
  const p = passes / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (z / denom) * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  return [center - half, center + half];
}

// 三个格式化函数区分口径：pp 用于区间宽度（百分点差），% 用于率本身，
// netDelta 用带符号 %（+25%）对应书 L680 的打印格式。
const pp = (x: number): string => `${(x * 100).toFixed(2)}pp`;
const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;
const pctSigned = (x: number): string => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(0)}%`;

// ---------- 第3部分：100 题的两种 70→73（书 L659） ----------
// 100 题共享同一基准 A（前 70 题 1、后 30 题 0），B1/B2 通过按题号翻转构造——配对设计的关键：
// 两种 70→73 在"总分"列完全一样，只有逐题差值能暴露 B2 的 20 道退步（L659 的"大换血"情形）。
function makeQuestions(failToPass: number[], passToFail: number[]): Record<string, Bit> {
  // 键 "题i|7"：A 基准为前 70 题 1、后 30 题 0；flip 参数按题号翻转
  const q: Record<string, Bit> = {};
  for (let i = 1; i <= 100; i++) q[`题${i}|7`] = i <= 70 ? 1 : 0;
  for (const i of failToPass) q[`题${i}|7`] = 1;
  for (const i of passToFail) q[`题${i}|7`] = 0;
  return q;
}
// 题71-题93 这类连续段折叠成区间标签，让 B2 的 +23/-20 在一行里可读。
function rangeLabel(from: number, to: number): string {
  return from === to ? `题${from}` : `题${from}-题${to}`;
}

console.log("[1] 第1部分 配对计算（移植书 L667-681 的 Python）");
// 第 1 部分用 4 键小例演示配对计算：先演示键集合守卫（缺键应抛错），再跑真比较——
// "换地址"由胜转退是这组数据的核心剧情（L683：仅看总分会漏掉回归）。
const A4: Record<string, Bit> = { "查订单|7": 1, "换地址|7": 1, "查配送|7": 0, "改时段|7": 0 };
const B4: Record<string, Bit> = { "查订单|7": 1, "换地址|7": 0, "查配送|7": 1, "改时段|7": 1 };
console.log(`  a = ${JSON.stringify(A4)}`);
console.log(`  b = ${JSON.stringify(B4)}`);
// 先演示键集合守卫（书 L673-674）：去掉一个键再比较，应抛错
// 守卫的演示方式：故意构造少一个键的 b 再捕获异常——若守卫失效会打印"[异常] 缺键比较未抛错"。
// 守卫比较的是键集合（长度相等且去重后不变），不是值的相等：两个配置对同一键可以有不同结果。
try {
  const bMissing = { "查订单|7": 1, "换地址|7": 0, "改时段|7": 1 } as Record<string, Bit>;
  pairedCompare(A4, bMissing);
  console.log("  [异常] 缺键比较未抛错——守卫失效");
} catch (err) {
  console.log(`  键集合守卫：捕获 ${err instanceof Error ? err.message : err}（对齐 L673-674）`);
}
// 真比较的 4 键里藏着剧情：A 胜 2（查订单/换地址）、B 胜 3（查订单/查配送/改时段）——
// 净差 +25% 的分子是 (2 胜 - 1 败)，不是"新通过 2 题"。
const cmp4 = pairedCompare(A4, B4); // 真比较：键集合一致
console.log(`  gains = ${JSON.stringify(cmp4.gains)}  losses = ${JSON.stringify(cmp4.losses)}（对应书 L679 print(gains, losses)）`);
console.log(`  净差 = ${pctSigned(cmp4.netDelta)}（${cmp4.gains.length} 胜 - ${cmp4.losses.length} 败，/ ${cmp4.n} 键，对应书 L680）`);
console.log(`  总体成功率：A = ${pct(cmp4.rateA)} → B = ${pct(cmp4.rateB)}`);
console.log('  仅看总分会漏掉"换地址"的回归（书 L683）');

console.log("[2] 第2部分 四格表（配对分析，书 L659）");
// 四格表是同一遍历的另一种切片：两格一致（both-pass/both-fail）对差异零贡献，
// McNemar 检验只需要中间两个 discordant 格——配对设计把 n 个独立样本收敛成"翻转数"，
// 一致格的样本量再大也不进检验统计量（L659）。
const c = cmp4.cells;
console.log(`  both-pass = ${c.bothPass.length} ${JSON.stringify(c.bothPass)}`);
console.log(`  only-A    = ${c.onlyA.length} ${JSON.stringify(c.onlyA)}`);
console.log(`  only-B    = ${c.onlyB.length} ${JSON.stringify(c.onlyB)}`);
console.log(`  both-fail = ${c.bothFail.length} ${JSON.stringify(c.bothFail)}`);
console.log("  差异集中在中间两格（只有A / 只有B）；一致格不贡献差异，McNemar 只看不一致对（L659）");

console.log("[3] 第3部分 SE 与置信区间（书 L651-657）+ 两种 70→73（L659）");
// 先算单组 70/100 的 SE 与两套 CI（对齐书 L657 的 ±9pp 数例），再构造 B1/B2 两种"同为 73%"——
// 前者是"这一行稳不稳"，后者是"同样的升分可以有完全不同的退步面"，两件事别混。
const n3 = 100;
// 两套 CI 对同一组 (70, 100) 各算一遍：读者可直接对比正态的 ±8.98pp 与 Wilson 的 [60.4, 78.1]。
const nc = normalCI(70, n3);
const wc = wilsonCI(70, n3);
console.log(`  p̂ = 70/${n3}，SE = sqrt(p̂(1-p̂)/n) = ${(nc.se * 100).toFixed(2)}pp（书 L653-655）`);
console.log(`  正态近似 95%CI ≈ 70% ± ${(Z95 * nc.se * 100).toFixed(2)}pp = [${pct(nc.low)}, ${pct(nc.high)}] ≈ 书 L657 的 70%±9pp`);
console.log(`  Wilson 95%CI（z=1.96，小样本/极端 p 更稳）= [${pct(wc[0])}, ${pct(wc[1])}]`);
// A100 是零翻转的基准（前 70 过、后 30 败），B1/B2 都在它之上翻转题号——保证键集合天然一致。
const A100 = makeQuestions([], []);
// B1 保底型（+3/-0）与 B2 大换血（+23/-20）：净差同为 +3pp，但 B2 的 20 道退步题
// 需要逐题排查——总分是业务汇报语言，逐题差值才是工程排查语言（L659 末句）。
const B1 = makeQuestions([71, 72, 73], []); // +3/-0：新增题 71-73 由败转胜
const B2 = makeQuestions(
  Array.from({ length: 23 }, (_, k) => 71 + k), // 题71-题93 由败转胜：+23
  Array.from({ length: 20 }, (_, k) => 51 + k), // 题51-题70 由胜转败：-20
);
// 同一基准 A100 对两个 B 分别配对：cmpB1 与 cmpB2 的 netDelta 完全相同，gains/losses 完全不同——
// "总分相同、退步面不同"由此有了数字实感（stats-report.json 的 part3_two73 两行并排看）。
const cmpB1 = pairedCompare(A100, B1);
const cmpB2 = pairedCompare(A100, B2);
console.log(`  两种 70→73（同为 73%，书 L659）：`);
console.log(`    B1 保底型：gains = ${cmpB1.gains.length}（${rangeLabel(71, 73)}），losses = ${cmpB1.losses.length}；成功率 ${pct(cmpB1.rateA)}→${pct(cmpB1.rateB)}`);
console.log(`    B2 大换血：gains = ${cmpB2.gains.length}（${rangeLabel(71, 93)}），losses = ${cmpB2.losses.length}（${rangeLabel(51, 70)}）；成功率 ${pct(cmpB2.rateA)}→${pct(cmpB2.rateB)}`);
console.log("  总升分相同（70%→73%），退步面完全不同：B2 的 20 道退步题需要逐题排查（L659）");

console.log("[4] 第4部分 flaky 标记（与 pi report.ts:345-356 comparisonFlags 同构）");
// flaky 判据：同一 caseId 在多次 run 上的"结果集合"大小 >1——与 pi report.ts:337-358 的
// comparisonFlags 同构（Pi 按 [caseId, variant] 建键、结果字符串化入 Set、some(size>1) 即 flag）。
// 判定发生在 caseId 层而非 run 层：单次 run 各自看都"正常"，聚合才暴露波动；这是 L661
// "重复运行"的直接产物——不重跑就永远看不到 flaky。
const runObservations: Array<{ caseId: string; runNumber: number; result: Bit }> = [
  { caseId: "c1", runNumber: 1, result: 1 },
  { caseId: "c1", runNumber: 2, result: 1 },
  { caseId: "c2", runNumber: 1, result: 0 },
  { caseId: "c2", runNumber: 2, result: 0 },
  { caseId: "c3", runNumber: 1, result: 1 },
  { caseId: "c3", runNumber: 2, result: 0 },
];
// 用 Set 而不是数组：去重即"出现过哪些结果"，size 就是判据本身；
// 结果字符串化后入集合，与 pi report.ts:349 的 String(score >= 1) 同一处理。
const outcomes = new Map<string, Set<string>>(); // caseId → 结果集合（pi 用 Set<string> 同构）
for (const obs of runObservations) {
  const set = outcomes.get(obs.caseId) ?? new Set<string>();
  set.add(String(obs.result)); // 与 pi report.ts:349 一致：结果字符串化后入集合
  outcomes.set(obs.caseId, set);
}
// 逐 caseId 打印结果集合：c3 的两次 run 单独看都"正常"，只有集合大小 {0,1}=2 把波动暴露出来。
for (const [caseId, set] of outcomes) {
  const results = [...set].sort().join(",");
  const flag = set.size > 1 ? "  ← flaky：同一 caseId 两次 run 结果集合大小>1" : "  稳定";
  console.log(`  ${caseId}: 集合={${results}}${flag}`);
}
// 聚合判据一行：size>1 即 flaky——"同一 caseId 的结果集合不止一种"就是不稳定本身。
const flakyCases = [...outcomes.entries()].filter(([, s]) => s.size > 1).map(([k]) => k);
console.log(`  flaky = ${JSON.stringify(flakyCases)}（c3 被 flag；重复运行与任务层聚类见书 L661）`);

// 多重比较（L685）只给提示不做计算：demo 一口气算了 4 组对照，本身已超出"预先指定一个主指标"的纪律，
// 这里把三道防线写出来——事后从几十组对比里挑最好看的，几乎必然挑到噪声。
console.log("[5] 多重比较提示（书 L685）");
console.log("  - 预先指定主要指标与比较对象，不要事后从几十组对比里挑最好看的");
console.log("  - 同时筛选许多模型/提示/参数时，调整显著性阈值（如 Bonferroni 式收紧）");
console.log("  - 用另一批未参与筛选的题目复测胜出配置，再谈上线");
console.log("  - 最终决策同时考虑差异大小、统计不确定性与业务价值（L685 末句）");

console.log("[6] 写 stats-report.json");
// 四部分的数字结果原样入 stats-report.json：gains/losses、四格计数、两套 CI、
// B1/B2 的翻转明细与 perCaseSets——报告里"同分不同质"的对照是 part3_two73 两行。
const report = {
  demo: "07-paired-stats",
  source: "ai-agent-book/book/chapter7.md L647-685",
  part1_paired: {
    keys: cmp4.n,
    gains: cmp4.gains,
    losses: cmp4.losses,
    netDelta: cmp4.netDelta,
    netDeltaPct: pctSigned(cmp4.netDelta),
    rateA: cmp4.rateA,
    rateB: cmp4.rateB,
    keyMismatchGuard: "ValueError: 两个配置需要覆盖相同的任务和种子",
  },
  part2_fourCells: {
    bothPass: c.bothPass.length,
    onlyA: c.onlyA.length,
    onlyB: c.onlyB.length,
    bothFail: c.bothFail.length,
    onlyAtasks: c.onlyA,
    onlyBtasks: c.onlyB,
  },
  part3_seCi: {
    n: n3,
    passes: 70,
    pHat: 70 / n3,
    se: Number(nc.se.toFixed(6)),
    sePp: pp(nc.se),
    z: Z95,
    normalCI95: [Number(nc.low.toFixed(4)), Number(nc.high.toFixed(4))],
    normalCI95Pct: [pct(nc.low), pct(nc.high)],
    wilsonCI95: [Number(wc[0].toFixed(4)), Number(wc[1].toFixed(4))],
    wilsonCI95Pct: [pct(wc[0]), pct(wc[1])],
  },
  part3_two73: {
    B1: { rateA: cmpB1.rateA, rateB: cmpB1.rateB, gains: cmpB1.gains.length, losses: cmpB1.losses.length, gainKeys: rangeLabel(71, 73) },
    B2: { rateA: cmpB2.rateA, rateB: cmpB2.rateB, gains: cmpB2.gains.length, losses: cmpB2.losses.length, gainKeys: rangeLabel(71, 93), lossKeys: rangeLabel(51, 70) },
  },
  part4_flaky: {
    observations: runObservations,
    perCaseSets: Object.fromEntries([...outcomes].map(([k, s]) => [k, [...s].sort().map(Number)])),
    flakyCases,
  },
};
const outPath = join(import.meta.dirname, "stats-report.json");
writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n");
console.log(`  已写入 ${outPath}`);
console.log("demo 完成");
