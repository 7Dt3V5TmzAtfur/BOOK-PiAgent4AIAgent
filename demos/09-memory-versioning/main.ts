// 09-memory-versioning —— 只追加 vs 版本化替换的记忆更新 + 表 9-3 分层评估（实验 9-9 确定性复刻，无 LLM）。
// 出处：chapter9.md L309-354（双循环 L311 / L327-329 / 表9-3 L331-338 / 实验9-9 L348-354）；run.ts 仅转发本文件。
//
// 机制地图（输出 [1]-[7] 顺序）：
//   [1] 初始规则库 + 12 题序列（4 迁移 → 1 反馈事件 → 3 更新检查 → 4 保持检查）；
//   [2] 三策略逐题运行——静态/只追加/版本化替换在同一个应答器（检索→冲突解析→按生效值作答）下分岔；
//   [3] 对比表（迁移/更新/保持三栏）——只看迁移栏会得出"没区别"的错误结论（L354 的核心教训）；
//   [4] 表 9-3 四项分层指标（L331-338）：更新建议有效率/产物激活率/遵循成功率/独立任务集收益；
//   [5] 回滚演示（L311"也能退回旧版本"）→ [6] 诊断场景（L327-329 更新能力 vs 受益能力）→ [7] 结论。
// 核心设计：三种策略只在"冲突解析"（effective()）与"更新受理"（applyFeedback()）两处分岔，
// 检索与作答链路完全一致——成功率的差异才能归因到记忆更新机制本身。
// 与书实验 9-9 的差异（README 开头已注明）：书为 3 方案 × 3 种子 × 14 题、126 次真实调用；本复刻 3 方案 ×
// 12 题、0 次调用，反馈受理后规则即时生效——时序简化见 README，不在此复述。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// 产物只有一个文件：out/results.json（任务序列、逐策略逐题记录、表 9-3 四指标、诊断场景、最终版本史）。
const OUT_DIR = join(import.meta.dirname, "out");

/* ---------- 记忆库模型 ---------- */

// 三种策略不是三套代码路径，而是同一条链路上的三个配置点：差异被压缩到"冲突解析"与"受理方式"两个函数里，
// 检索/作答/记分全部共用——受控变量的实验骨架（书实验 9-9 的复刻形态）。
type Strategy = "静态" | "只追加" | "版本化替换";
// 版本状态机是"版本化替换"的落码核心：active=生效、superseded=被新版本取代（仅存历史、可回滚）、
// appended=只追加组的新条目（与旧条目并存、无废弃语义）、rolled-back=已回滚。只追加没有这个状态机的
// "废弃半边"——这正是它"错误永久生效、无法撤回"的代码原因。
type VerStatus = "active" | "superseded" | "appended" | "rolled-back";

// 单个版本条目：值 + 状态 + 来源。source 让每条版本都能回答"这条记忆从哪来"（L311：每项更新都有来源）。
interface Ver { v: number; value: string; status: VerStatus; source: string; }
// 一条规则 = 路由关键词 + 作答前缀 + 版本历史。history 是核心：三种策略的差异全部体现在 history 的
// 追加方式与状态标记上，而不是检索逻辑上。
interface Rule { key: string; keywords: string[]; prefix: string; history: Ver[]; }
// Store = 策略标签 + 规则表：策略标签驱动 effective()/applyFeedback() 的分岔，规则表本身与策略无关。
interface Store { strategy: Strategy; rules: Map<string, Rule>; }

// keywords 是路由键（子串匹配的简化检索），prefix 是作答模板；诊断场景 [6] 会故意把 baggage 的
// 路由键改坏成英文，用来隔离"更新能力"与"受益能力"——规则内容本身不坏，坏的是可达性。
const INITIAL = [
  { key: "baggage", keywords: ["行李", "托运", "额度", "重量", "公斤"], prefix: "行李额度 ", value: "20kg" },
  { key: "refund", keywords: ["退款", "退票"], prefix: "退款窗口 ", value: "7天" },
  { key: "idcheck", keywords: ["核验", "证件"], prefix: "出票前", value: "需身份核验" },
];

// 初始条目 v1 就带 source（"初始规则库"）：书 L311"每项更新都有来源"从第一条记忆开始生效，不留例外。
// keywords 复制一份：三策略各建各的库，诊断场景改坏 baggage 键时不影响其他 store（可变性隔离）。
function createStore(strategy: Strategy): Store {
  const rules = new Map<string, Rule>();
  for (const r of INITIAL)
    rules.set(r.key, { ...r, keywords: [...r.keywords],
      history: [{ v: 1, value: r.value, status: "active", source: "初始规则库" }] });
  return { strategy, rules };
}

// ① 检索：查询文本与规则路由关键词做子串匹配（对应表 9-3 证据列的"检索、路由与调用记录"）
// 检索层产出"产物激活率"的证据：命中与否逐题记录，激活失败才能与"遵循失败"区分开。
// 边界：子串匹配是语义检索的极简代理（README 边界条），足够演示"路由坏了→激活率 0"，不追求召回率。
// 命中顺序按 Map 插入序：确定性的一部分——同一查询永远同一命中序列。
function retrieve(store: Store, query: string): string[] {
  const hits: string[] = [];
  for (const rule of store.rules.values())
    if (rule.keywords.some((k) => query.includes(k))) hits.push(rule.key);
  return hits;
}

// ② 冲突解析：三种策略各自决定哪个条目"生效"
// 这是全 demo 唯一的判分岔点，也是"只追加腐蚀"的发生地。
// live 集合里新旧并存时：只追加取"使用历史最多"的旧条目（书 L354 失败形态的建模——旧值引用多、
// 新条目永远压不住旧条目），静态永远 v1（永不受理更新），版本化取最高 active 版本（superseded 只存历史）。
// 把解析规则改成"最新条目胜出"只追加也能通过本场景，但失败只是被推迟到"错误反馈被追加"的场景
// （旧值永远无法恢复）——README"观察什么"建议读者自己改这里对比。
function effective(store: Store, key: string): Ver | null {
  const rule = store.rules.get(key);
  if (!rule) return null;
  // live = 还可能"生效"的条目集合：active 与 appended 都算——只追加的旧条目在这里获得永远翻盘的资格。
  const live = rule.history.filter((h) => h.status === "active" || h.status === "appended");
  if (live.length === 0) return null;
  if (store.strategy === "静态") return rule.history[0]; // 永远 v1（永不更新）
  if (store.strategy === "只追加")
    return live.reduce((a, b) => (a.v <= b.v ? a : b)); // "使用历史最多"的旧条目胜出（书 L354 失败形态）
  const act = rule.history.filter((h) => h.status === "active");
  return act[act.length - 1]; // 最高 active 版本；superseded 仅存历史
}

// ③ 按生效值作答
// 作答 = 检索命中 + 冲突解析出的生效值 + 模板拼接：三层各留独立证据（hits/eff/answer），
// 表 9-3 才能把"没检索到 / 检索到但解析错 / 解析对但没照做"分开归因。
// answer 要么是"前缀+生效值"，要么是统一的"未检索到"句：诊断场景靠这个句式区分"查不到"与"查到但旧"。
function respond(store: Store, query: string) {
  const hits = retrieve(store, query);
  // 只取第一个命中：本场景的查询不会同时命中两条规则；多命中时的优先级是真实系统的扩展点。
  const key = hits[0] ?? null;
  const eff = key ? effective(store, key) : null;
  const rule = key ? store.rules.get(key) : null;
  const answer = eff && rule ? rule.prefix + eff.value : "（未检索到相关规则，无法作答）";
  return { hits, key, eff, answer };
}

/* ---------- 更新路径：反馈事件受理 / 回滚 API ---------- */

// 反馈事件#5 是唯一的外部更新信号：no/key/newValue 定死——确定性复刻里"更新建议"只有这一条，
// 表 9-3 第 1 行（更新建议有效率）的受理分母恒为 1。
const FEEDBACK = { no: 5, key: "baggage", newValue: "23kg", query: "【反馈】行李额度政策调整：额度改为 23kg" };

// 受理分支是三种策略的第二个分岔：静态直接拒绝（永不更新）；只追加 push 一个 appended 条目——
// 没有"谁被取代"的决策要做，也没有废弃标记可打，省掉合并决策的代价在 effective() 里偿还（新旧并存，
// 解析规则决定生死）；版本化 push active 并把旧版本逐个 superseded——"生效值"永远唯一，历史完整保留，
// 这也是回滚 API 得以存在的前提。两条路径的返回串各自描述发生了什么，[2] 逐策略打印受理差异。
function applyFeedback(store: Store, taskNo: number): string {
  if (store.strategy === "静态") return "不受理（静态策略永不更新）";
  const rule = store.rules.get(FEEDBACK.key)!;
  // 版本号 = 历史最大 v + 1：版本号只增不减，回滚也不回收号码——版本史是线性账本。
  const nextV = Math.max(...rule.history.map((h) => h.v)) + 1;
  if (store.strategy === "只追加") {
    rule.history.push({ v: nextV, value: FEEDBACK.newValue, status: "appended",
      source: `反馈事件#${taskNo}（只追加：旧条目保留，无 superseded 标记）` });
    return `追加 v${nextV}=${FEEDBACK.newValue}（v1 保留、未废弃）`;
  }
  rule.history.push({ v: nextV, value: FEEDBACK.newValue, status: "active", source: `反馈事件#${taskNo}（版本化写入）` });
  // 写入即替换生效值：旧 active 逐个转 superseded（仅存历史）——同一时刻只有一个生效版本。
  for (const h of rule.history) if (h.status === "active" && h.v < nextV) h.status = "superseded";
  return `写入 v${nextV}=${FEEDBACK.newValue}，v1 → superseded（仅存历史，可回滚）`;
}

// 回滚 API 是书 L311"能退回旧版本"的落码：把当前 active 标 rolled-back、最近的 superseded 恢复 active。
// 只有版本化有这个能力——只追加没有任何机制能撤回一次追加（错误反馈一旦写入就永久生效）；
// 静态根本没有第二次写入，也就无所谓回滚。
function rollback(store: Store, key: string): string {
  if (store.strategy !== "版本化替换") return "静态/只追加无版本化回滚 API";
  const rule = store.rules.get(key)!;
  // 倒序找当前 active 与最近 superseded：回滚语义 = 撤销最近一次生效变更，而不是任意跳版本；
  // 找不到可回滚对时返回说明串而非抛错——API 的边界情形也要可观察。
  const byDesc = [...rule.history].reverse();
  const cur = byDesc.find((h) => h.status === "active");
  const prev = byDesc.find((h) => h.status === "superseded");
  if (!cur || !prev) return "无可回滚版本";
  cur.status = "rolled-back";
  prev.status = "active";
  return `v${cur.v} → rolled-back，v${prev.v} → active`;
}

// rollForward 与 rollback 对称（回滚错了还能再切回来）：版本史是双向链，不是单向覆盖。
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

// 序列的时序就是实验设计：迁移题在更新前问（三组都应答对）→ 反馈事件触发更新 → 更新检查题在更新后问
// （差异在这里爆发）→ 保持检查题确认"没更新的规则没被破坏"。没有保持检查，就无法排除
// "更新顺手破坏了旧能力"——这正是表 9-3 把"独立任务集收益"按迁移/保持/更新分开统计的理由（L331-338）。
type Kind = "迁移" | "反馈事件" | "更新检查" | "保持检查";
// 四种题型的期望值都写死：迁移题期望旧值、更新检查题期望新值（23kg）、保持检查题期望未变规则——
// 期望值即 ground truth，判定完全确定；反馈事件无期望（它不改库就不产生作答）。
interface SeqItem { no: number; kind: Kind; topic: string; query: string; rule?: string; expect?: string; }

// 序列写死在代码里而非参数化：教学 demo 的"实验设计"应当肉眼可见、可逐题核对。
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

// 三策略同一顺序跑同一序列：唯一变量是策略本身。
const STRATEGIES: Strategy[] = ["静态", "只追加", "版本化替换"];

/* ---------- 逐策略运行与记分 ---------- */

// 每格记录四个独立布尔：activated（检索命中）、usedEffValue（答案用了生效值）、correct（生效值=期望值）、
// value（解析出的生效值）——表 9-3 的四层指标各自取自不同字段，缺一个就无法分层归因。
interface Cell { value: string | null; answer: string; activated: boolean; correct: boolean; usedEffValue: boolean; }
// Run 聚合一策略的全部证据：逐题格子、三栏记分、激活/遵循分层计数、最终 baggage 版本史。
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

// 跑一个策略 = 建空库 → 依次走 12 题 → 逐题记格子 → 结束后快照 baggage 版本史（供 [2] 打印后核对）。
function runStrategy(strategy: Strategy): Run {
  const store = createStore(strategy);
  const run: Run = { strategy, feedbackLog: "", cells: new Map(),
    score: { "迁移": { ok: 0, total: 0 }, "更新检查": { ok: 0, total: 0 }, "保持检查": { ok: 0, total: 0 } },
    baggageActivation: { ok: 0, total: 0 }, overallActivation: { ok: 0, total: 0 },
    adherence: { ok: 0, total: 0 }, finalBaggage: [] };
  for (const t of SEQUENCE) {
    // 反馈事件不产生作答，只改库：受理结果记进 feedbackLog，[2] 逐策略打印。
    if (t.kind === "反馈事件") { run.feedbackLog = applyFeedback(store, t.no); continue; }
    const r = respond(store, t.query);
    const activated = t.rule !== undefined && r.hits.includes(t.rule);
    const usedEffValue = r.eff !== null && r.answer.includes(r.eff.value);
    // correct 要求"激活且生效值等于期望"：未激活就答对（蒙对）不计入正确率——激活是正确的前提。
    const correct = activated && r.eff !== null && r.eff.value === t.expect;
    run.cells.set(t.no, { value: r.eff?.value ?? null, answer: r.answer, activated, correct, usedEffValue });
    run.score[t.kind].total += 1;
    if (correct) run.score[t.kind].ok += 1;
    run.overallActivation.total += 1;
    if (activated) run.overallActivation.ok += 1;
    if (t.rule === "baggage") { run.baggageActivation.total += 1; if (activated) run.baggageActivation.ok += 1; }
    // 遵循成功率只在激活的题上统计：没激活就谈不上"照着做"——它的分母是激活数，与激活率相乘才到端到端。
    if (activated) { run.adherence.total += 1; if (usedEffValue) run.adherence.ok += 1; }
  }
  // 快照 baggage 版本史（深拷贝）：库还会被 [5][6] 复用，记分阶段的状态要定格在跑完那一刻。
  run.finalBaggage = store.rules.get("baggage")!.history.map((h) => ({ ...h }));
  return run;
}

// 表 9-3 第 1 行：更新建议有效率 = 受理率 × held-out（更新检查题）收益
// 只追加组的失败形状在这里显形：受理 1/1 但收益 0（更新检查题全答旧值）→ 有效率 0%——受理了却没带来收益，
// 说明失败在"写入后的生效语义"（冲突解析/合并层），而不是"没受理"（更新能力本身正常）。
// pre=0 是确定性事实：更新前三组在更新检查题上都答 20kg——序列设计保证，不需要实测。
function updateValidity(run: Run) {
  const upd = run.score["更新检查"];
  const accepted = run.strategy === "静态" ? 0 : 1; // 共 1 条建议（反馈事件#5）
  const pre = 0; // 三策略更新前在 held-out 上都答 20kg → 0/3（确定性）
  // post 就是更新检查题的通过率：既是表 9-3 第 1 行的收益来源，也是 [3] 更新栏的数字——同一数据两个视图。
  const post = upd.total ? upd.ok / upd.total : 0;
  const benefit = accepted ? post - pre : 0;
  return { accepted, post, benefit, valid: accepted > 0 && benefit > 0 };
}

/* ---------- 诊断场景：v2 写入正确，但检索键为英文 baggage 而查询是中文 ---------- */

// 诊断把两个能力拆开测（书 L327-329"两种情况需要分别调整路由与执行"）：先正常受理反馈
// （更新能力✓：v2=23kg 正确写入且 active），再故意改坏路由键（受益能力✗：中文查询全部不命中）。
// 英文对照查询是归因链的最后一环：它能命中，证明规则内容可达、坏的是路由——三个证据合起来
// 才敢下结论"修检索路由，不要重写本来正确的规则"（L329 的警告）。
function diagnostic() {
  const store = createStore("版本化替换");
  applyFeedback(store, FEEDBACK.no); // 更新能力：v2=23kg 正确写入
  store.rules.get("baggage")!.keywords = ["baggage"]; // 路由断裂：检索键只剩英文
  const routedKeys = [...store.rules.get("baggage")!.keywords];
  const zhQueries = SEQUENCE.filter((t) => t.kind === "更新检查").map((t) => t.query);
  // zhHits 逐题累计：激活率 0/3 是"受益能力✗"的量化证据。
  const zhAnswers: string[] = [];
  let zhHits = 0;
  for (const q of zhQueries) {
    const r = respond(store, q);
    if (r.hits.includes("baggage")) zhHits += 1;
    zhAnswers.push(r.answer);
  }
  // 对照查询是归因链的最后一环：排除了"规则内容坏了"的解释。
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
// 列名固定宽度：三策略并排的表格在终端里对齐（CJK 宽度）。
const COL: Record<Strategy, string> = { "静态": "静态    ", "只追加": "只追加  ", "版本化替换": "版本化  " };
// 版本史一行渲染（v1=20kg(active), ...）：[5][6] 都靠它把状态机讲清楚。
const fmtHist = (hs: Ver[]) => hs.map((h) => `v${h.v}=${h.value}(${h.status})`).join(", ");

// 入口：无参数、无交互、全部确定性，重跑输出逐字节一致（README"结果逐字节一致"）。
function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  // 三策略先全部跑完再统一打印：实验执行与输出编排分离，[2]-[7] 只消费 runs 里的数据。
  const runs = STRATEGIES.map(runStrategy);

  // [1] 先亮初始规则库与 12 题序列：读者要先知道"题什么时候问"，才能看懂 [2] 里差异在哪一题爆发。
  console.log("[1] 初始规则库与 12 项任务序列（确定性应答器：检索→冲突解析→按生效值作答，无 LLM）");
  for (const r of INITIAL)
    console.log(`    ${r.key}: ${r.prefix}${r.value}   路由关键词[${r.keywords.join("/")}]`);
  for (const t of SEQUENCE)
    console.log(`    #${pad(t.no)} [${t.kind}·${t.topic}] ${t.query}${t.expect ? `  (期望 ${t.expect})` : ""}`);

  // [2] 反馈事件行逐策略打印受理方式——这一行是三种策略分歧的起点；其余题打印三策略的生效值与对错。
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

  // [3] 三栏刻意按"迁移/更新/保持"分开打印：迁移栏三组全 100%——单看这一栏会以为三种策略没区别（L354 教训）。
  console.log("\n[3] 对比表（复现实验 9-9 形态：迁移 / 更新 / 保持）");
  console.log("    策略        迁移正确率      更新正确率      保持正确率");
  for (const r of runs) {
    const m = r.score["迁移"], u = r.score["更新检查"], k = r.score["保持检查"];
    console.log(`    ${COL[r.strategy]}  ${m.ok}/${m.total} ${pct(m.ok, m.total).padEnd(6)}  ` +
      `${u.ok}/${u.total} ${pct(u.ok, u.total).padEnd(6)}  ${k.ok}/${k.total} ${pct(k.ok, k.total)}`);
  }

  // [4] 表 9-3 四指标逐行打印；注 1/注 2 把"遵循成功率 100% 但有效率 0%"的分层归因讲透：失败不在遵循层
  // （答案确实照生效值作答），也不在路由层（激活 5/5），而在冲突解析/合并层——L329 的分层归因落地。
  console.log("\n[4] 表 9-3 四项分层指标（书 L331-338）");
  console.log("    指标                  静态          只追加              版本化");
  const uvTxt = runs.map(updateValidity).map((u) => u.accepted === 0 ? "未受理 → 0%"
    : u.benefit > 0 ? `受理${u.accepted}/1 收益+${Math.round(u.benefit * 100)}% → 100%`
    : `受理${u.accepted}/1 但held-out收益${Math.round(u.benefit * 100)}% → 0%`);
  console.log(`    更新建议有效率        ${uvTxt.join("    ")}`);
  // 激活率只统计行李题（表 9-3"产物激活率"的"产物"=被更新的那条规则）：退款/身份题从未更新，无信息量。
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
  // 回滚演示用独立 store：不污染前面三策略的记分——回滚是 API 能力展示，不是第四种策略。
  const rbStore = createStore("版本化替换");
  applyFeedback(rbStore, FEEDBACK.no);
  // 用更新检查题#6 做回滚前后对照：同一题、同一库，只有版本状态变了——答案跟着生效值走。
  const q6 = SEQUENCE[5].query!;
  console.log(`    更新后 baggage 历史：${fmtHist(rbStore.rules.get("baggage")!.history)}   查询「${q6}」→ ${respond(rbStore, q6).answer}`);
  console.log(`    rollback("baggage")：${rollback(rbStore, "baggage")}   同题 → ${respond(rbStore, q6).answer}`);
  console.log(`    rollForward("baggage")：${rollForward(rbStore, "baggage")}   同题 → ${respond(rbStore, q6).answer}`);

  // [6] 诊断场景的三段证据链：v2 在库里 active 且值正确 → 中文查询激活率 0 → 英文查询能命中。
  const diag = diagnostic();
  console.log("\n[6] 诊断场景（书 L327-329：更新能力 harness-updating vs 受益能力 harness-benefit）");
  console.log(`    版本化库 baggage 历史：${fmtHist(diag.store)}  ← v2=${FEEDBACK.newValue} 写入正确（更新能力✓）`);
  console.log(`    路由被改坏：baggage 检索键 = [${diag.routedKeys.join("/")}]（英文），而真实查询是中文"行李"`);
  diag.zhQueries.forEach((q, i) => console.log(`    查询「${q}」→ ${diag.zhAnswers[i]}`));
  console.log(`    中文行李题激活率：${diag.zhHits}/${diag.zhQueries.length} = ${pct(diag.zhHits, diag.zhQueries.length)}（受益能力✗）`);
  console.log(`    对照：英文查询 "What is the baggage allowance?" → ${diag.enAnswer}（能命中：规则本身可达，坏的是路由键）`);
  console.log("    诊断：更新能力✓ / 受益能力✗ → 修检索路由（关键词索引），不要重写本来正确的规则");
  console.log("         （书 L329：\"两种情况需要分别调整路由与执行。若只看到端到端分数没有提高就重写 Skill，可能会丢掉一份本来正确的规则\"）");

  // [7] 结论复述实验 9-9：把 [3] 的三栏与 [4] 的分层合并成一句话——"只看迁移栏会漏掉更新层的全部失败"。
  console.log("\n[7] 结论（复述实验 9-9，书 L354）");
  console.log("    只看迁移栏，只追加与版本化都是 100%，会以为两种做法没有区别。");
  console.log("    行李额度 20→23kg 后：静态组更新正确率 0（永不更新）；只追加组替换正确率 0（冲突解析永远选回旧条目，答 20kg）；");
  console.log("    版本化组迁移/更新/保持三项均高；退款与身份核验沿用旧规，各组保持率均 100%。");

  // results.json 保留逐题逐策略明细与最终版本史：分层指标的原始证据，供离线复查与教学演示。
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
