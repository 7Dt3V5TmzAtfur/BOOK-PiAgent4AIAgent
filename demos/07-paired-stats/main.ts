// 07-paired-stats —— 配对比较 demo（chapter7.md §评估结果的统计显著性 L647-685）
// 纯计算、确定性、无 LLM 调用（needsLLM=false）。按 agent-lab 约定保留服务常量（本 demo 未使用）：
const BASE_URL = "http://127.0.0.1:3065/v1";
const API_KEY = "123456789";
const MODEL = "sn-deepseek-v4-1-flash-1017";
void BASE_URL; void API_KEY; void MODEL;

import { writeFileSync } from "node:fs";
import { join } from "node:path";

type Bit = 0 | 1;

// ---------- 配对计算核心：移植书 L667-681 的 Python ----------
interface PairedComparison {
  n: number;
  gains: string[]; // 由败转胜的任务（diff=+1）
  losses: string[]; // 由胜转败的任务（diff=-1）
  netDelta: number; // sum(changes)/n，书 L680 打印的 +25%
  rateA: number;
  rateB: number;
  cells: { bothPass: string[]; onlyA: string[]; onlyB: string[]; bothFail: string[] };
}

function taskOf(key: string): string {
  return key.split("|")[0] ?? key; // 键格式 "任务|种子"，对应书的 (task, seed) 元组
}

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
const Z95 = 1.96;
function normalCI(passes: number, n: number): { se: number; low: number; high: number } {
  const p = passes / n;
  const se = Math.sqrt((p * (1 - p)) / n); // 书 L653-655：SE(p̂)≈sqrt(p̂(1-p̂)/n)
  const half = Z95 * se;
  return { se, low: p - half, high: p + half };
}
function wilsonCI(passes: number, n: number, z = Z95): [number, number] {
  const p = passes / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (z / denom) * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  return [center - half, center + half];
}

const pp = (x: number): string => `${(x * 100).toFixed(2)}pp`;
const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;
const pctSigned = (x: number): string => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(0)}%`;

// ---------- 第3部分：100 题的两种 70→73（书 L659） ----------
function makeQuestions(failToPass: number[], passToFail: number[]): Record<string, Bit> {
  // 键 "题i|7"：A 基准为前 70 题 1、后 30 题 0；flip 参数按题号翻转
  const q: Record<string, Bit> = {};
  for (let i = 1; i <= 100; i++) q[`题${i}|7`] = i <= 70 ? 1 : 0;
  for (const i of failToPass) q[`题${i}|7`] = 1;
  for (const i of passToFail) q[`题${i}|7`] = 0;
  return q;
}
function rangeLabel(from: number, to: number): string {
  return from === to ? `题${from}` : `题${from}-题${to}`;
}

console.log("[1] 第1部分 配对计算（移植书 L667-681 的 Python）");
const A4: Record<string, Bit> = { "查订单|7": 1, "换地址|7": 1, "查配送|7": 0, "改时段|7": 0 };
const B4: Record<string, Bit> = { "查订单|7": 1, "换地址|7": 0, "查配送|7": 1, "改时段|7": 1 };
console.log(`  a = ${JSON.stringify(A4)}`);
console.log(`  b = ${JSON.stringify(B4)}`);
// 先演示键集合守卫（书 L673-674）：去掉一个键再比较，应抛错
try {
  const bMissing = { "查订单|7": 1, "换地址|7": 0, "改时段|7": 1 } as Record<string, Bit>;
  pairedCompare(A4, bMissing);
  console.log("  [异常] 缺键比较未抛错——守卫失效");
} catch (err) {
  console.log(`  键集合守卫：捕获 ${err instanceof Error ? err.message : err}（对齐 L673-674）`);
}
const cmp4 = pairedCompare(A4, B4); // 真比较：键集合一致
console.log(`  gains = ${JSON.stringify(cmp4.gains)}  losses = ${JSON.stringify(cmp4.losses)}（对应书 L679 print(gains, losses)）`);
console.log(`  净差 = ${pctSigned(cmp4.netDelta)}（${cmp4.gains.length} 胜 - ${cmp4.losses.length} 败，/ ${cmp4.n} 键，对应书 L680）`);
console.log(`  总体成功率：A = ${pct(cmp4.rateA)} → B = ${pct(cmp4.rateB)}`);
console.log('  仅看总分会漏掉"换地址"的回归（书 L683）');

console.log("[2] 第2部分 四格表（配对分析，书 L659）");
const c = cmp4.cells;
console.log(`  both-pass = ${c.bothPass.length} ${JSON.stringify(c.bothPass)}`);
console.log(`  only-A    = ${c.onlyA.length} ${JSON.stringify(c.onlyA)}`);
console.log(`  only-B    = ${c.onlyB.length} ${JSON.stringify(c.onlyB)}`);
console.log(`  both-fail = ${c.bothFail.length} ${JSON.stringify(c.bothFail)}`);
console.log("  差异集中在中间两格（只有A / 只有B）；一致格不贡献差异，McNemar 只看不一致对（L659）");

console.log("[3] 第3部分 SE 与置信区间（书 L651-657）+ 两种 70→73（L659）");
const n3 = 100;
const nc = normalCI(70, n3);
const wc = wilsonCI(70, n3);
console.log(`  p̂ = 70/${n3}，SE = sqrt(p̂(1-p̂)/n) = ${(nc.se * 100).toFixed(2)}pp（书 L653-655）`);
console.log(`  正态近似 95%CI ≈ 70% ± ${(Z95 * nc.se * 100).toFixed(2)}pp = [${pct(nc.low)}, ${pct(nc.high)}] ≈ 书 L657 的 70%±9pp`);
console.log(`  Wilson 95%CI（z=1.96，小样本/极端 p 更稳）= [${pct(wc[0])}, ${pct(wc[1])}]`);
const A100 = makeQuestions([], []);
const B1 = makeQuestions([71, 72, 73], []); // +3/-0：新增题 71-73 由败转胜
const B2 = makeQuestions(
  Array.from({ length: 23 }, (_, k) => 71 + k), // 题71-题93 由败转胜：+23
  Array.from({ length: 20 }, (_, k) => 51 + k), // 题51-题70 由胜转败：-20
);
const cmpB1 = pairedCompare(A100, B1);
const cmpB2 = pairedCompare(A100, B2);
console.log(`  两种 70→73（同为 73%，书 L659）：`);
console.log(`    B1 保底型：gains = ${cmpB1.gains.length}（${rangeLabel(71, 73)}），losses = ${cmpB1.losses.length}；成功率 ${pct(cmpB1.rateA)}→${pct(cmpB1.rateB)}`);
console.log(`    B2 大换血：gains = ${cmpB2.gains.length}（${rangeLabel(71, 93)}），losses = ${cmpB2.losses.length}（${rangeLabel(51, 70)}）；成功率 ${pct(cmpB2.rateA)}→${pct(cmpB2.rateB)}`);
console.log("  总升分相同（70%→73%），退步面完全不同：B2 的 20 道退步题需要逐题排查（L659）");

console.log("[4] 第4部分 flaky 标记（与 pi report.ts:345-356 comparisonFlags 同构）");
const runObservations: Array<{ caseId: string; runNumber: number; result: Bit }> = [
  { caseId: "c1", runNumber: 1, result: 1 },
  { caseId: "c1", runNumber: 2, result: 1 },
  { caseId: "c2", runNumber: 1, result: 0 },
  { caseId: "c2", runNumber: 2, result: 0 },
  { caseId: "c3", runNumber: 1, result: 1 },
  { caseId: "c3", runNumber: 2, result: 0 },
];
const outcomes = new Map<string, Set<string>>(); // caseId → 结果集合（pi 用 Set<string> 同构）
for (const obs of runObservations) {
  const set = outcomes.get(obs.caseId) ?? new Set<string>();
  set.add(String(obs.result)); // 与 pi report.ts:349 一致：结果字符串化后入集合
  outcomes.set(obs.caseId, set);
}
for (const [caseId, set] of outcomes) {
  const results = [...set].sort().join(",");
  const flag = set.size > 1 ? "  ← flaky：同一 caseId 两次 run 结果集合大小>1" : "  稳定";
  console.log(`  ${caseId}: 集合={${results}}${flag}`);
}
const flakyCases = [...outcomes.entries()].filter(([, s]) => s.size > 1).map(([k]) => k);
console.log(`  flaky = ${JSON.stringify(flakyCases)}（c3 被 flag；重复运行与任务层聚类见书 L661）`);

console.log("[5] 多重比较提示（书 L685）");
console.log("  - 预先指定主要指标与比较对象，不要事后从几十组对比里挑最好看的");
console.log("  - 同时筛选许多模型/提示/参数时，调整显著性阈值（如 Bonferroni 式收紧）");
console.log("  - 用另一批未参与筛选的题目复测胜出配置，再谈上线");
console.log("  - 最终决策同时考虑差异大小、统计不确定性与业务价值（L685 末句）");

console.log("[6] 写 stats-report.json");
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
