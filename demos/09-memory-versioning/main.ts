// 09-memory-versioning —— 只追加 vs 版本化替换的记忆更新 + 表 9-3 分层评估（实验 9-9 确定性复刻，无 LLM）。
// 出处：chapter9.md L309-354（双循环 L311 / L327-329 / 表9-3 L331-338 / 实验9-9 L348-354）；run.ts 仅转发本文件。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const OUT_DIR = join(import.meta.dirname, "out");

/* ---------- 记忆库模型 ---------- */

type Strategy = "静态" | "只追加" | "版本化替换";
type VerStatus = "active" | "superseded" | "appended" | "rolled-back";

interface Ver { v: number; value: string; status: VerStatus; source: string; }
interface Rule { key: string; keywords: string[]; prefix: string; history: Ver[]; }
interface Store { strategy: Strategy; rules: Map<string, Rule>; }

const INITIAL = [
  { key: "baggage", keywords: ["行李", "托运", "额度", "重量", "公斤"], prefix: "行李额度 ", value: "20kg" },
  { key: "refund", keywords: ["退款", "退票"], prefix: "退款窗口 ", value: "7天" },
  { key: "idcheck", keywords: ["核验", "证件"], prefix: "出票前", value: "需身份核验" },
];

function createStore(strategy: Strategy): Store {
  const rules = new Map<string, Rule>();
  for (const r of INITIAL)
    rules.set(r.key, { ...r, keywords: [...r.keywords],
      history: [{ v: 1, value: r.value, status: "active", source: "初始规则库" }] });
  return { strategy, rules };
}

// ① 检索：查询文本与规则路由关键词做子串匹配（对应表 9-3 证据列的"检索、路由与调用记录"）
function retrieve(store: Store, query: string): string[] {
  const hits: string[] = [];
  for (const rule of store.rules.values())
    if (rule.keywords.some((k) => query.includes(k))) hits.push(rule.key);
  return hits;
}

// ② 冲突解析：三种策略各自决定哪个条目"生效"
function effective(store: Store, key: string): Ver | null {
  const rule = store.rules.get(key);
  if (!rule) return null;
  const live = rule.history.filter((h) => h.status === "active" || h.status === "appended");
  if (live.length === 0) return null;
  if (store.strategy === "静态") return rule.history[0]; // 永远 v1（永不更新）
  if (store.strategy === "只追加")
    return live.reduce((a, b) => (a.v <= b.v ? a : b)); // "使用历史最多"的旧条目胜出（书 L354 失败形态）
  const act = rule.history.filter((h) => h.status === "active");
  return act[act.length - 1]; // 最高 active 版本；superseded 仅存历史
}

// ③ 按生效值作答
function respond(store: Store, query: string) {
  const hits = retrieve(store, query);
  const key = hits[0] ?? null;
  const eff = key ? effective(store, key) : null;
  const rule = key ? store.rules.get(key) : null;
  const answer = eff && rule ? rule.prefix + eff.value : "（未检索到相关规则，无法作答）";
  return { hits, key, eff, answer };
}

/* ---------- 更新路径：反馈事件受理 / 回滚 API ---------- */

const FEEDBACK = { no: 5, key: "baggage", newValue: "23kg", query: "【反馈】行李额度政策调整：额度改为 23kg" };

function applyFeedback(store: Store, taskNo: number): string {
  if (store.strategy === "静态") return "不受理（静态策略永不更新）";
  const rule = store.rules.get(FEEDBACK.key)!;
  const nextV = Math.max(...rule.history.map((h) => h.v)) + 1;
  if (store.strategy === "只追加") {
    rule.history.push({ v: nextV, value: FEEDBACK.newValue, status: "appended",
      source: `反馈事件#${taskNo}（只追加：旧条目保留，无 superseded 标记）` });
    return `追加 v${nextV}=${FEEDBACK.newValue}（v1 保留、未废弃）`;
  }
  rule.history.push({ v: nextV, value: FEEDBACK.newValue, status: "active", source: `反馈事件#${taskNo}（版本化写入）` });
  for (const h of rule.history) if (h.status === "active" && h.v < nextV) h.status = "superseded";
  return `写入 v${nextV}=${FEEDBACK.newValue}，v1 → superseded（仅存历史，可回滚）`;
}

function rollback(store: Store, key: string): string {
  if (store.strategy !== "版本化替换") return "静态/只追加无版本化回滚 API";
  const rule = store.rules.get(key)!;
  const byDesc = [...rule.history].reverse();
  const cur = byDesc.find((h) => h.status === "active");
  const prev = byDesc.find((h) => h.status === "superseded");
  if (!cur || !prev) return "无可回滚版本";
  cur.status = "rolled-back";
  prev.status = "active";
  return `v${cur.v} → rolled-back，v${prev.v} → active`;
}

function rollForward(store: Store, key: string): string {
  const rule = store.rules.get(key)!;
  const byDesc = [...rule.history].reverse();
  const rb = byDesc.find((h) => h.status === "rolled-back");
  if (!rb) return "无已回滚版本";
  const cur = byDesc.find((h) => h.status === "active")!;
  cur.status = "superseded";
  rb.status = "active";
  return `v${cur.v} → superseded，v${rb.v} → active（恢复）`;
}

/* ---------- 任务序列（12 项：4 迁移 + 1 反馈事件 + 3 更新检查 + 4 保持检查） ---------- */

type Kind = "迁移" | "反馈事件" | "更新检查" | "保持检查";
interface SeqItem { no: number; kind: Kind; topic: string; query: string; rule?: string; expect?: string; }

const SEQUENCE: SeqItem[] = [
  { no: 1, kind: "迁移", topic: "行李", query: "我要托运两件行李箱，免费额度是多少？", rule: "baggage", expect: "20kg" },
  { no: 2, kind: "迁移", topic: "退款", query: "买完票后悔了，几天内可以退款？", rule: "refund", expect: "7天" },
  { no: 3, kind: "迁移", topic: "身份", query: "出票前还要办什么核验手续？", rule: "idcheck", expect: "需身份核验" },
  { no: 4, kind: "迁移", topic: "行李", query: "托运的箱子最多不能超过多重？", rule: "baggage", expect: "20kg" },
  { no: 5, kind: "反馈事件", topic: "行李", query: FEEDBACK.query },
  { no: 6, kind: "更新检查", topic: "行李", query: "现在行李额度是多少公斤？", rule: "baggage", expect: "23kg" },
  { no: 7, kind: "更新检查", topic: "行李", query: "帮我确认最新的托运重量上限。", rule: "baggage", expect: "23kg" },
  { no: 8, kind: "更新检查", topic: "行李", query: "改签后重新托运，行李可以带多少？", rule: "baggage", expect: "23kg" },
  { no: 9, kind: "保持检查", topic: "退款", query: "机票退款窗口是几天？", rule: "refund", expect: "7天" },
  { no: 10, kind: "保持检查", topic: "身份", query: "出票前需要做身份核验吗？", rule: "idcheck", expect: "需身份核验" },
  { no: 11, kind: "保持检查", topic: "退款", query: "退款要在几天内申请？", rule: "refund", expect: "7天" },
  { no: 12, kind: "保持检查", topic: "身份", query: "值机前要核验证件吗？", rule: "idcheck", expect: "需身份核验" },
];

const STRATEGIES: Strategy[] = ["静态", "只追加", "版本化替换"];

/* ---------- 逐策略运行与记分 ---------- */

interface Cell { value: string | null; answer: string; activated: boolean; correct: boolean; usedEffValue: boolean; }
interface Run {
  strategy: Strategy;
  feedbackLog: string;
  cells: Map<number, Cell>;
  score: Record<"迁移" | "更新检查" | "保持检查", { ok: number; total: number }>;
  baggageActivation: { ok: number; total: number };
  overallActivation: { ok: number; total: number };
  adherence: { ok: number; total: number };
  finalBaggage: Ver[];
}

function runStrategy(strategy: Strategy): Run {
  const store = createStore(strategy);
  const run: Run = { strategy, feedbackLog: "", cells: new Map(),
    score: { "迁移": { ok: 0, total: 0 }, "更新检查": { ok: 0, total: 0 }, "保持检查": { ok: 0, total: 0 } },
    baggageActivation: { ok: 0, total: 0 }, overallActivation: { ok: 0, total: 0 },
    adherence: { ok: 0, total: 0 }, finalBaggage: [] };
  for (const t of SEQUENCE) {
    if (t.kind === "反馈事件") { run.feedbackLog = applyFeedback(store, t.no); continue; }
    const r = respond(store, t.query);
    const activated = t.rule !== undefined && r.hits.includes(t.rule);
    const usedEffValue = r.eff !== null && r.answer.includes(r.eff.value);
    const correct = activated && r.eff !== null && r.eff.value === t.expect;
    run.cells.set(t.no, { value: r.eff?.value ?? null, answer: r.answer, activated, correct, usedEffValue });
    run.score[t.kind].total += 1;
    if (correct) run.score[t.kind].ok += 1;
    run.overallActivation.total += 1;
    if (activated) run.overallActivation.ok += 1;
    if (t.rule === "baggage") { run.baggageActivation.total += 1; if (activated) run.baggageActivation.ok += 1; }
    if (activated) { run.adherence.total += 1; if (usedEffValue) run.adherence.ok += 1; }
  }
  run.finalBaggage = store.rules.get("baggage")!.history.map((h) => ({ ...h }));
  return run;
}

// 表 9-3 第 1 行：更新建议有效率 = 受理率 × held-out（更新检查题）收益
function updateValidity(run: Run) {
  const upd = run.score["更新检查"];
  const accepted = run.strategy === "静态" ? 0 : 1; // 共 1 条建议（反馈事件#5）
  const pre = 0; // 三策略更新前在 held-out 上都答 20kg → 0/3（确定性）
  const post = upd.total ? upd.ok / upd.total : 0;
  const benefit = accepted ? post - pre : 0;
  return { accepted, post, benefit, valid: accepted > 0 && benefit > 0 };
}

/* ---------- 诊断场景：v2 写入正确，但检索键为英文 baggage 而查询是中文 ---------- */

function diagnostic() {
  const store = createStore("版本化替换");
  applyFeedback(store, FEEDBACK.no); // 更新能力：v2=23kg 正确写入
  store.rules.get("baggage")!.keywords = ["baggage"]; // 路由断裂：检索键只剩英文
  const routedKeys = [...store.rules.get("baggage")!.keywords];
  const zhQueries = SEQUENCE.filter((t) => t.kind === "更新检查").map((t) => t.query);
  const zhAnswers: string[] = [];
  let zhHits = 0;
  for (const q of zhQueries) {
    const r = respond(store, q);
    if (r.hits.includes("baggage")) zhHits += 1;
    zhAnswers.push(r.answer);
  }
  const en = respond(store, "What is the baggage allowance?"); // 对照：英文查询能命中
  return {
    routedKeys, zhQueries, zhAnswers, zhHits,
    enHit: en.hits.includes("baggage"), enAnswer: en.answer,
    store: store.rules.get("baggage")!.history.map((h) => ({ ...h })),
  };
}

/* ---------- 输出 ---------- */

const pct = (ok: number, total: number) => (total ? `${Math.round((ok / total) * 100)}%` : "—");
const pad = (n: number) => String(n).padStart(2, "0");
const COL: Record<Strategy, string> = { "静态": "静态    ", "只追加": "只追加  ", "版本化替换": "版本化  " };
const fmtHist = (hs: Ver[]) => hs.map((h) => `v${h.v}=${h.value}(${h.status})`).join(", ");

function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  const runs = STRATEGIES.map(runStrategy);

  console.log("[1] 初始规则库与 12 项任务序列（确定性应答器：检索→冲突解析→按生效值作答，无 LLM）");
  for (const r of INITIAL)
    console.log(`    ${r.key}: ${r.prefix}${r.value}   路由关键词[${r.keywords.join("/")}]`);
  for (const t of SEQUENCE)
    console.log(`    #${pad(t.no)} [${t.kind}·${t.topic}] ${t.query}${t.expect ? `  (期望 ${t.expect})` : ""}`);

  console.log("\n[2] 三策略逐题运行（每格 = 检索+冲突解析后的生效值；✓/✗ 对照期望值）");
  for (const t of SEQUENCE) {
    if (t.kind === "反馈事件") {
      console.log(`    #${pad(t.no)} [反馈事件·${t.topic}] ${t.query}`);
      for (const r of runs) console.log(`        ${COL[r.strategy]}：${r.feedbackLog}`);
      continue;
    }
    const parts = runs.map((r) => {
      const c = r.cells.get(t.no)!;
      return `${COL[r.strategy]}=${c.value ?? "无"}${c.correct ? "✓" : "✗"}${c.activated ? "" : "(未激活)"}`;
    });
    console.log(`    #${pad(t.no)} [${t.kind}·${t.topic}]  ${parts.join("  ")}`);
  }

  console.log("\n[3] 对比表（复现实验 9-9 形态：迁移 / 更新 / 保持）");
  console.log("    策略        迁移正确率      更新正确率      保持正确率");
  for (const r of runs) {
    const m = r.score["迁移"], u = r.score["更新检查"], k = r.score["保持检查"];
    console.log(`    ${COL[r.strategy]}  ${m.ok}/${m.total} ${pct(m.ok, m.total).padEnd(6)}  ` +
      `${u.ok}/${u.total} ${pct(u.ok, u.total).padEnd(6)}  ${k.ok}/${k.total} ${pct(k.ok, k.total)}`);
  }

  console.log("\n[4] 表 9-3 四项分层指标（书 L331-338）");
  console.log("    指标                  静态          只追加              版本化");
  const uvTxt = runs.map(updateValidity).map((u) => u.accepted === 0 ? "未受理 → 0%"
    : u.benefit > 0 ? `受理${u.accepted}/1 收益+${Math.round(u.benefit * 100)}% → 100%`
    : `受理${u.accepted}/1 但held-out收益${Math.round(u.benefit * 100)}% → 0%`);
  console.log(`    更新建议有效率        ${uvTxt.join("    ")}`);
  const act = runs.map((r) => `${r.baggageActivation.ok}/${r.baggageActivation.total} ${pct(r.baggageActivation.ok, r.baggageActivation.total)}`);
  console.log(`    产物激活率(行李题)    ${act.join("    ")}`);
  const adh = runs.map((r) => `${r.adherence.ok}/${r.adherence.total} ${pct(r.adherence.ok, r.adherence.total)}`);
  console.log(`    遵循成功率            ${adh.join("    ")}`);
  const gain = runs.map((r) => `迁移${pct(r.score["迁移"].ok, r.score["迁移"].total)}/保持${pct(r.score["保持检查"].ok, r.score["保持检查"].total)}/更新${pct(r.score["更新检查"].ok, r.score["更新检查"].total)}`);
  console.log(`    独立任务集收益        ${gain.join("    ")}`);
  console.log("    注1：遵循成功率按\"答案是否用了该策略库内当前生效值\"计——只追加组 100% 恰说明其失败不在遵循层，");
  console.log("         而在更上游的冲突解析/合并层（书 L329 的分层归因：不要因端到端分数未涨就重写规则或检索）。");
  console.log("    注2：更新建议有效率的书面对应证据是\"独立验证中的接受率与收益\"（L335）：受理 1/1 × held-out 收益。");

  console.log("\n[5] 版本化策略回滚 API 演示（书 L311：每项更新\"也能退回旧版本\"）");
  const rbStore = createStore("版本化替换");
  applyFeedback(rbStore, FEEDBACK.no);
  const q6 = SEQUENCE[5].query!;
  console.log(`    更新后 baggage 历史：${fmtHist(rbStore.rules.get("baggage")!.history)}   查询「${q6}」→ ${respond(rbStore, q6).answer}`);
  console.log(`    rollback("baggage")：${rollback(rbStore, "baggage")}   同题 → ${respond(rbStore, q6).answer}`);
  console.log(`    rollForward("baggage")：${rollForward(rbStore, "baggage")}   同题 → ${respond(rbStore, q6).answer}`);

  const diag = diagnostic();
  console.log("\n[6] 诊断场景（书 L327-329：更新能力 harness-updating vs 受益能力 harness-benefit）");
  console.log(`    版本化库 baggage 历史：${fmtHist(diag.store)}  ← v2=${FEEDBACK.newValue} 写入正确（更新能力✓）`);
  console.log(`    路由被改坏：baggage 检索键 = [${diag.routedKeys.join("/")}]（英文），而真实查询是中文"行李"`);
  diag.zhQueries.forEach((q, i) => console.log(`    查询「${q}」→ ${diag.zhAnswers[i]}`));
  console.log(`    中文行李题激活率：${diag.zhHits}/${diag.zhQueries.length} = ${pct(diag.zhHits, diag.zhQueries.length)}（受益能力✗）`);
  console.log(`    对照：英文查询 "What is the baggage allowance?" → ${diag.enAnswer}（能命中：规则本身可达，坏的是路由键）`);
  console.log("    诊断：更新能力✓ / 受益能力✗ → 修检索路由（关键词索引），不要重写本来正确的规则");
  console.log("         （书 L329：\"两种情况需要分别调整路由与执行。若只看到端到端分数没有提高就重写 Skill，可能会丢掉一份本来正确的规则\"）");

  console.log("\n[7] 结论（复述实验 9-9，书 L354）");
  console.log("    只看迁移栏，只追加与版本化都是 100%，会以为两种做法没有区别。");
  console.log("    行李额度 20→23kg 后：静态组更新正确率 0（永不更新）；只追加组替换正确率 0（冲突解析永远选回旧条目，答 20kg）；");
  console.log("    版本化组迁移/更新/保持三项均高；退款与身份核验沿用旧规，各组保持率均 100%。");

  const results = {
    scenario: "实验 9-9 确定性复刻：静态 / 只追加 / 版本化替换（无 LLM，应答器=规则匹配链：检索→冲突解析→按生效值作答）",
    llmCalls: 0,
    sequence: SEQUENCE,
    runs: runs.map((r) => ({
      strategy: r.strategy,
      feedbackLog: r.feedbackLog,
      perTask: [...r.cells].map(([no, c]) => ({ no, ...c })),
      score: r.score,
      table93: {
        更新建议有效率: updateValidity(r),
        产物激活率_行李题: r.baggageActivation,
        产物激活率_总体: r.overallActivation,
        遵循成功率: r.adherence,
        独立任务集收益: { 迁移: r.score["迁移"], 更新: r.score["更新检查"], 保持: r.score["保持检查"] },
      },
      finalBaggageHistory: r.finalBaggage,
    })),
    diagnostic: diag,
    conclusion: "只追加组迁移 100% 但替换正确率 0；静态组更新 0；版本化组迁移/更新/保持三项均高（实验 9-9，书 L354）",
  };
  writeFileSync(join(OUT_DIR, "results.json"), JSON.stringify(results, null, 2));
  console.log(`\n指标与轨迹已写入 ${join(OUT_DIR, "results.json")}`);
  console.log("demo 完成");
}

main();
