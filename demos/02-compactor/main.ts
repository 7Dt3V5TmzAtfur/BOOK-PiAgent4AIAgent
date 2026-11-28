// 02-compactor —— 上下文压缩器：阈值触发、cut point 不落在 toolResult、投影不改原文
// 机制出处：book/chapter2.md L999-1007、L1030-1038（L1036 成批压缩/工具对成对）、L1058（策略六阈值）、L1072-1080。
// 工业对照：pi/packages/coding-agent/src/core/compaction/compaction.ts 与 core/session-manager.ts（见 README）。
//
// 机制地图（按输出阶段 [1]-[6]）：
// [1] 机制自检：阈值 = contextWindow - reserveTokens，且 shouldCompact 是严格大于；
// [2] 夹具：12 轮 × (user + tool_calls + 长 toolResult)，埋 3 条关键事实供投影/原文验证；
// [3] 主循环：逐轮追加 → 估算投影 tokens → 超阈值才 compact（成批压缩 cut 之前整段，L1036）；
// [4] 触发点对比表；[5] 投影结构（摘要 + 保留段，成对校验）；[6] 原文保留验证（压缩是投影不是删除）。
// 三个不变式贯穿全程：① 触发在两次模型调用之间（不是请求中途）；② cut 永不落在 toolResult 上（L1036）；
// ③ 原始 transcript 只读，压缩只生成"投影"（slice 复用原对象）。
const BASE_URL = "http://127.0.0.1:3065/v1";
const API_KEY = "123456789";
const MODEL = "sn-deepseek-v4-1-flash-1017";

const CONTEXT_WINDOW = 2048;
const RESERVE_TOKENS = 512; // 触发阈值 = 2048 - 512 = 1536（书 L1058 策略六按预算 80% 触发，此处为 75% + reserve）
// reserve 的作用：阈值以下的空间是给"压缩后的后续输入 + 模型输出"留的余量 —— 若贴着窗口触发，
// 一轮生成就会顶破上下文；书 L1058 的 80% 阈值与本 demo 的 75% 各自可调，机制相同。
const KEEP_RECENT_TOKENS = RESERVE_TOKENS; // compact 时保留最近轮次的 token 预算（对应 Pi findCutPoint 的 keepRecentTokens）
// KEEP_RECENT_TOKENS 是"压缩频率"旋钮：调大 → 保留多、两次触发间隔短（churn）；调到接近阈值 → 每轮都压，
// 恰好复现书 L1036 要避免的反面（每轮改写同一段前缀，KV 缓存反复失效）。
const IMAGE_CHARS = 4800; // image 块折算字符数（对齐 Pi compaction.ts:276 ESTIMATED_IMAGE_CHARS）
const SUMMARY_MAX_CHARS = 300;
const ROUNDS = 12;
// 每条 toolResult 的固定长度：让 tokens 快速越阈，12 轮内保证触发 ≥1 次（可复现）
const TOOL_RESULT_CHARS = 800;
const TIMEOUT_MS = 60000;

type Block = { type: "text"; text: string } | { type: "image" };
type ToolCall = { id: string; name: string; arguments: Record<string, unknown> };
// 内部消息协议刻意与 provider 无关：toolCallId 把 assistant 的调用与结果关联（书 L769 结构化角色、
// L1036"工具调用与返回值应成对"）—— 成对约束正是 cut point 安全性的根源，见 isTurnStart/findCutPoint。
type Msg =
  | { role: "user"; content: string | Block[] }
  | { role: "assistant"; content: string; toolCalls: ToolCall[] }
  | { role: "toolResult"; toolCallId: string; content: string };

// Compaction 只存 { summary, firstKept, fallback }，不存被压缩的消息：firstKept 指向"原始数组"下标，
// 原文永不删除（投影不是删除，见 buildProjection 与 [6] 验证）；fallback 标记摘要来自截断回退而非 LLM。
type Compaction = { summary: string; firstKept: number; fallback: boolean };
// Event 记录一次触发点的前后状态（压缩前 tokens/压缩段条数/cut 投影与原始双下标/是否回退），
// 供 [4] 对比表按触发轮次逐行回放 —— 触发轮次、间隔轮数都是 README 指定的观察量。
type Event = {
  round: number; before: number; after: number; summaryChars: number; segmentMsgs: number; cutProj: number; cutOrig: number; fallback: boolean;
};

// ---------------- Compactor 纯函数集 ----------------
function msgChars(m: Msg): number {
  if (m.role === "user") {
    if (typeof m.content === "string") return m.content.length;
    return m.content.reduce((n, b) => n + (b.type === "image" ? IMAGE_CHARS : b.text.length), 0);
  }
  if (m.role === "assistant") {
    let n = m.content.length;
    for (const c of m.toolCalls) n += c.name.length + JSON.stringify(c.arguments).length;
    return n;
  }
  return m.content.length; // toolResult
}

// (1) estimateTokens：各消息 content 字符数求和（image 按 4800 字符折算）后 ceil(chars/4)
// 与 Pi 的差异（compaction.ts:294-311）：Pi 每条消息各自 ceil 再相加（逐条取整略偏保守，上界差 ≈ 0.75×消息数），
// 本 demo 总和取整一次 —— 两种口径都不准（chars/4 是启发式），解读时按书 L1064 区分"单次输入/累计 token/字符压缩率"。
function estimateTokens(msgs: Msg[]): number {
  let chars = 0;
  for (const m of msgs) chars += msgChars(m);
  return Math.ceil(chars / 4);
}

// (2) shouldCompact：tokens > contextWindow - reserveTokens（对齐 Pi compaction.ts:267-270）
// 严格大于（不是 >=）：等于阈值时仍有 reserve 兜底，不必压 —— README 实测 shouldCompact(1536)=false、(1537)=true。
// 压缩发生在两次模型调用之间（下一轮请求组装前），不是请求中途 —— 这是"阈值触发"的时机边界（书 L1032）。
function shouldCompact(tokens: number, contextWindow: number, reserveTokens: number): boolean {
  return tokens > contextWindow - reserveTokens;
}

// cut point 候选 = 轮次起点：user 恒可切；assistant 仅当是数组首条；toolResult 永不可切
// （对齐 Pi isCutPointMessage，compaction.ts:353-366：toolResult → false）
// 为什么绝不能切在 toolResult 上：发给真实 API 时 tool 消息必须紧跟其 tool_calls，拆散即报错 ——
// L1036"保留最近几轮时应检查工具调用与返回值是否成对"防的就是这个事故。Pi 还支持切在 assistant 上
// 形成 split turn（compaction.ts:438-444、493-501），本 demo 为讲清"轮次起点"概念而放弃这一灵活性。
function isTurnStart(msgs: Msg[], i: number): boolean {
  const m = msgs[i];
  if (m.role === "toolResult") return false;
  if (m.role === "user") return true;
  return i === 0;
}

// (3a) 从后往前按整轮累积 tokens，达到 keepRecentTokens 即在该轮起点切。
// 为什么从最新往回累积：要压缩的是最旧的历史，先圈出"必须保留的最近部分"，剩下的才可压 ——
// 与 Pi findCutPoint 的从后往前走法同思路（compaction.ts:448-503），demo 按整轮累积，天然保证 tool 对成对。
// 整轮保留 ⇒ toolResult 与其 assistant tool_calls 天然成对，cut point 永不落在 toolResult 上
// （对齐 Pi findCutPoint 的从后往前累积走法，compaction.ts:448-503；demo 进一步限定只切轮次起点）
function findCutPoint(msgs: Msg[], keepRecentTokens: number): number {
  const starts: number[] = [];
  for (let i = 0; i < msgs.length; i++) if (isTurnStart(msgs, i)) starts.push(i);
  let acc = 0;
  for (let k = starts.length - 1; k >= 0; k--) {
    const end = k + 1 < starts.length ? starts[k + 1] : msgs.length;
    acc += estimateTokens(msgs.slice(starts[k], end));
    if (acc >= keepRecentTokens && k > 0) return starts[k]; // k>0 保证待压缩段非空
  }
  return starts.length > 1 ? starts[1] : -1; // 防御：整段不足预算/只有一轮时不切
}

// (3b) 成对校验：kept 里每个 toolResult 都能在它之前找到同 id 的 assistant tool_calls
// findCutPoint 的整轮累积已从结构上保证成对，这里再做一次显式断言 —— 防御性校验：
// 一旦将来有人改切点算法，错误会在压缩当场暴露，而不是等到发给真实 API 才炸（对齐书 L1036 的检查要求）。
function pairsIntact(kept: Msg[]): boolean {
  const open = new Set<string>();
  for (const m of kept) {
    if (m.role === "assistant") for (const c of m.toolCalls) open.add(c.id);
    if (m.role === "toolResult" && !open.has(m.toolCallId)) return false;
  }
  return true;
}

// textOf 把消息拍平成字符串：摘要模型输入与"关键事实检索"都要线性文本 ——
// assistant 的 toolCalls 也序列化进去，保证"调用 500 失败后重试成功"这类藏在调用参数里的事实可检索。
function textOf(m: Msg): string {
  if (m.role === "user") {
    return typeof m.content === "string" ? m.content : m.content.map((b) => (b.type === "image" ? "[image]" : b.text)).join("");
  }
  if (m.role === "assistant") return `${m.content} ${JSON.stringify(m.toolCalls)}`;
  return m.content;
}

// 回退摘要：待压缩段每条消息截前 80 字符拼接
// 回退摘要只是确定性占位（前 80 字符未必截到事实），LLM 摘要要求"保留关键决定/约束/失败原因/来源"
// （书 L1003：摘要应保留事实之间的关系、来源和未解决的问题）—— 两条路径的质量差本身就是观察点（README）。
// 摘要越长越挤占投影预算：压缩收益变小、触发更频繁 —— 见 README"摘要质量的副作用"。
function truncationSummary(segment: Msg[]): string {
  return segment.map((m) => textOf(m).slice(0, 80)).join(" ⏐ ");
}

// LLM 摘要；任何失败（网络/非 200/空内容）返回 null，调用方走确定性回退
// 失败返回 null 而非抛错：对压缩器来说"摘要质量降级"不应中断会话 —— 回退是正常路径之一（书 L1078 要求
// 生产压缩连续失败时熔断，本 demo 摘要是单次调用，无重试/熔断，见 README 边界）。
// 温度 0.3：摘要允许轻微改写（不是逐字复述），但要防模型自由发挥。
async function summarize(segment: Msg[]): Promise<string | null> {
  const prompt = [
    "你是上下文压缩器。下面是一段 Agent 对话历史的 JSON，请压缩成一份交接摘要，供下一个模型接着未完成的问题继续工作。",
    "要求：1) 保留关键决定、约束、失败原因、来源（信息来自哪一轮/哪个工具调用）；",
    `2) 摘要不超过 ${SUMMARY_MAX_CHARS} 字；3) 直接输出摘要正文，不要任何解释或前后缀。`,
    "",
    "待压缩对话 JSON：",
    JSON.stringify(segment),
  ].join("\n");
  try {
    // 超时保护：摘要卡死不能挂住整个主循环（60s 后 abort，走 null → 回退摘要）。
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    const res = await fetch(`${BASE_URL}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY}` },
      body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: prompt }], temperature: 0.3 }),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const text = data.choices?.[0]?.message?.content?.trim();
    return text ? text : null;
  } catch {
    return null;
  }
}

// (3) compact：找 cut point → 前段 JSON.stringify 进摘要提示 → 调 LLM → { summary, firstKeptIndex }
// 待压缩段整体交给摘要模型（Pi 的摘要提示是结构化 checkpoint，compaction.ts:509 起固定 Goal/Constraints/Progress，
// demo 用自由中文摘要 ≤300 字）—— L1091：语义压缩应优先用理解能力接近主模型的模型。
async function compact(msgs: Msg[], forceFallback: boolean) {
  const cut = findCutPoint(msgs, KEEP_RECENT_TOKENS);
  // 压缩空段无意义（没有旧内容可摘要），直接报配置错误
  if (cut < 1) throw new Error("找不到合法 cut point（待压缩段为空）");
  const segment = msgs.slice(0, cut);
  // fail fast：成对校验放在摘要调用之前，坏切点当场暴露，不浪费一次 LLM 调用
  if (!pairsIntact(msgs.slice(cut))) throw new Error("cut point 拆散了 tool_calls/toolResult 对");
  const llm = forceFallback ? null : await summarize(segment);
  return {
    summary: llm ?? truncationSummary(segment),
    fallback: llm === null,
    firstKeptIndex: cut,
    segmentMsgs: segment.length,
  };
}

// (4) buildProjection：[<context_summary> user 消息] + transcript.slice(firstKept)
// 投影只读原始数组（slice 生成新数组、复用原消息对象），永不修改删除
// —— 对应 Pi session-manager.ts:467-476 的 buildContextEntries：最新 compaction entry + firstKeptEntryId 起的保留条目，
// <context_summary> 标记让模型知道"这段是整理过的背景"：书 L1058 用 [COMPRESSED] 标记防重复摘要，
// 本 demo 成批压缩 + 投影隔离，被压缩段已整体离开上下文，以另一种形式达成同一目的。
// 回查代价（书 L997：删去的材料后面要用要花多大代价找回来）由 [6] 的"关键事实 3/3 可达"显式展示。
function buildProjection(transcript: Msg[], c: Compaction | null): Msg[] {
  if (!c) return transcript.slice();
  return [
    { role: "user", content: `<context_summary>\n${c.summary}\n</context_summary>` },
    ...transcript.slice(c.firstKept),
  ];
}

// ---------------- 夹具：12 轮固定对话，埋 3 条关键事实 ----------------
// 关键事实分布在第 1/2/4 轮（必然被压缩进摘要段）：它们用于量化"投影中直接可见 0/3 vs 原文可达 3/3"，
// 让"压缩是投影不是删除"从口号变成可验证的断言；事实内容对齐书 L1003 摘要应保留的"约束/来源/失败原因"。
const KEY_FACTS = [
  "API 限流=60 req/min", // round 1 toolResult
  "用户要求只统计 paid 订单", // round 2 user
  "第 4 轮调用 500 失败后重试成功", // round 4 toolResult
];
const USER_Q = [
  // 12 轮任务链式推进（拉数→聚合→核对→汇总），模拟真实分析会话；第 0 项为空（占位，轮次从 1 计）。
  // 关键约束埋在 round 2 的 user 消息里（"只统计 paid 订单"）—— 事实不只藏在工具结果里。
  "",
  "拉取 10 月订单原始数据，看看 API 调用限制是多少",
  "用户要求只统计 paid 订单，先拉 10 月前两周数据",
  "按天聚合 paid 订单的 GMV 出日报",
  "拉 10-11 到 10-13 三天明细核对日报数字",
  "把退款单排除后重新算一遍日报",
  "检查各渠道 paid 订单占比",
  "对比 10 月上旬与下旬的日均 GMV",
  "拉新客复购率，先看用户表 schema",
  "把日报按周汇总成周报",
  "核对周报汇总数与逐日明细是否一致",
  "给周报补一页异常订单说明",
  "输出最终结论与遗留问题",
];
const TOOLS = ["fetch_orders", "query_db", "aggregate_gmv"];

// toolResult 填充到固定 800 字符：tokens 增长速率可预测，12 轮内触发次数/位置可复现（README 要求的校准前提）。
function makeToolResult(n: number): string {
  const fact = n === 1 ? "API 限流=60 req/min" : n === 4 ? "第 4 轮调用 500 失败后重试成功" : "";
  const head = `【round${n} 返回】${fact ? fact + "；" : ""}`;
  let s = head;
  let k = 0;
  while (s.length < TOOL_RESULT_CHARS - 8) {
    k++;
    s += ` | order#${1000 + k}: amount=${(k * 13.7).toFixed(2)}, status=paid, channel=web, ts=10:0${k % 10}`;
  }
  while (s.length < TOOL_RESULT_CHARS) s += "·";
  return s.slice(0, TOOL_RESULT_CHARS);
}

// 每轮固定 3 条消息（user + assistant tool_calls + toolResult）：轮次与数组下标可换算（firstKept/3+1），
// 工具按轮次循环取用 —— 夹具规律性使"保留段构成 user×4+assistant×4+toolResult×4"这类断言可精确校验。
function makeRound(n: number): Msg[] {
  const tool = TOOLS[n % 3];
  return [
    { role: "user", content: USER_Q[n] },
    {
      role: "assistant",
      content: `调用 ${tool}`,
      toolCalls: [{ id: `call_${n}`, name: tool, arguments: { month: "10", round: n } }],
    },
    { role: "toolResult", toolCallId: `call_${n}`, content: makeToolResult(n) },
  ];
}

// ---------------- 主流程 ----------------
async function main() {
  // [1] 机制自检：把阈值公式、image 折算、严格大于三个"契约"先钉在输出上，后面 [3]-[6] 的数字才有判读基准。
  const forceFallback = process.argv.includes("--fallback");
  const threshold = CONTEXT_WINDOW - RESERVE_TOKENS;
  const imgTok = estimateTokens([{ role: "user", content: [{ type: "image" }] }]);
  console.log(`[1] 机制自检: 触发阈值 = contextWindow ${CONTEXT_WINDOW} - reserveTokens ${RESERVE_TOKENS} = ${threshold} tokens`);
  console.log(`    estimateTokens([image])=${imgTok}（4800/4） shouldCompact(${threshold})=${shouldCompact(threshold, CONTEXT_WINDOW, RESERVE_TOKENS)} shouldCompact(${threshold + 1})=${shouldCompact(threshold + 1, CONTEXT_WINDOW, RESERVE_TOKENS)}${forceFallback ? "（--fallback：强制走截断摘要回退）" : ""}`);

  const rounds: Msg[][] = [];
  for (let n = 1; n <= ROUNDS; n++) rounds.push(makeRound(n));
  const flat = rounds.flat();
  console.log(`[2] 夹具: ${ROUNDS} 轮 × (user + assistant tool_calls + ${TOOL_RESULT_CHARS} 字符 toolResult) = ${flat.length} 条, 全量 estimateTokens=${estimateTokens(flat)}（≈${(estimateTokens(flat) / ROUNDS).toFixed(0)}/轮）, 埋点关键事实 ${KEY_FACTS.length} 条`);

  const transcript: Msg[] = [];
  let compaction: Compaction | null = null;
  const events: Event[] = [];
  let llmCalls = 0;
  // 压缩只在"轮与轮之间"检查一次（不是每条消息后）：对齐书 L1032 压缩发生在两次模型调用之间的时机边界。
  console.log(`[3] 主循环: 逐轮追加 → estimate → tokens > ${threshold} 时 compact（成批压缩 cut 之前整段，保留最近 ≤${KEEP_RECENT_TOKENS} tokens 的轮次）`);
  for (let round = 1; round <= ROUNDS; round++) {
    // 原始历史只增不减（append-only）—— 一切压缩都发生在投影层
    transcript.push(...rounds[round - 1]);
    // 每轮请求真正发送的是投影，不是原始数组
    const proj = buildProjection(transcript, compaction);
    const tokens = estimateTokens(proj);
    const over = shouldCompact(tokens, CONTEXT_WINDOW, RESERVE_TOKENS);
    console.log(`    round ${String(round).padStart(2, " ")}: 原始=${transcript.length}条 投影tokens=${tokens}${over ? ` > ${threshold} ⚡触发` : ""}`);
    if (!over) continue;
    const before = tokens;
    const offsetBefore = compaction ? compaction.firstKept : 0;
    const hadSummary = compaction !== null;
    let r;
    try {
      r = await compact(proj, forceFallback);
    } catch (e) {
      console.error(`[错误] compact 失败: ${(e as Error).message}`);
      process.exit(1);
    }
    if (!r.fallback) llmCalls++;
    // 投影下标 → 原始数组下标：proj = [summary?] + transcript.slice(offset) ⇒ orig = offset + projIdx - 1
    // compaction.firstKept 始终存"原始下标"：二次压缩时旧摘要被换新摘要、位置不漂移；
    // cutOrig 同时就是本次保留段的起点 —— 旧摘要段整体被并入新摘要（成批压缩，L1036）。
    const cutOrig = hadSummary ? offsetBefore + r.firstKeptIndex - 1 : r.firstKeptIndex;
    compaction = { summary: r.summary, firstKept: cutOrig, fallback: r.fallback };
    const afterProj = buildProjection(transcript, compaction);
    const after = estimateTokens(afterProj);
    events.push({ round, before, after, summaryChars: r.summary.length, segmentMsgs: r.segmentMsgs, cutProj: r.firstKeptIndex, cutOrig, fallback: r.fallback });
    console.log(`        cut=${r.firstKeptIndex}(投影)/${cutOrig}(原始) 压缩段=${r.segmentMsgs}条 summary=${r.summary.length}字符${r.fallback ? " [fallback: truncation summary]" : ""} 投影 ${before}→${after} tokens（summary+保留${afterProj.length - 1}条）`);
  }

  const finalProj = buildProjection(transcript, compaction!);
  const finalTokens = estimateTokens(finalProj);
  // finalKept 减去首条 <context_summary>；keptRounds 用"3 条/轮"的下标换算保留起点轮次
  const finalKept = finalProj.length - 1;
  const keptRounds = `${Math.floor(compaction!.firstKept / 3) + 1}-${ROUNDS}`;

  console.log(`\n[4] 触发点与前后 token 对比（阈值 ${threshold}）`);
  console.log("    触发轮 | 压缩前tokens | 压缩段 | summary字符 | cut(投影/原始) | 投影后tokens | 保留");
  for (const e of events) {
    console.log(`    r${String(e.round).padStart(2, " ")}    | ${String(e.before).padEnd(12)} | ${String(e.segmentMsgs + "条").padEnd(6)} | ${String(e.summaryChars + (e.fallback ? "(fallback)" : "")).padEnd(11)} | ${String(`${e.cutProj}/${e.cutOrig}`).padEnd(14)} | ${String(e.after).padEnd(12)} | ${e.after - e.before < 0 ? `${e.before - e.after} tokens` : `${e.after - e.before} tokens`}`);
  }

  // [5] 投影结构验证：保留段的角色构成 + pairsIntact（成对约束成立）+ 关键事实可见度 ——
  // "直接可见 0/3"不等于丢失：它们以摘要形式存在，原文 3/3 可达（[6]），这正是投影与删除的差别。
  console.log(`\n[5] 投影结构: [<context_summary> ${compaction!.summary.length} 字符] + transcript.slice(${compaction!.firstKept}) = ${finalKept} 条保留消息（round ${keptRounds}），投影 tokens=${finalTokens}`);
  const roleCount: Record<string, number> = {};
  for (const m of finalProj.slice(1)) roleCount[m.role] = (roleCount[m.role] ?? 0) + 1;
  console.log(`    保留消息构成: ${Object.entries(roleCount).map(([k, v]) => `${k}×${v}`).join(" + ")}；成对校验 pairsIntact=${pairsIntact(finalProj.slice(1))}`);
  const projVisible = KEY_FACTS.filter((f) => finalProj.some((m) => textOf(m).includes(f))).length;
  console.log(`    关键事实在投影中直接可见 ${projVisible}/3（其余只以摘要形式存在——这正是要压缩的）`);

  // [6] 逐条核对原始数组未被改写（对象同一性或内容相等）、关键事实仍可检索 ——
  // "压缩是投影不是删除"的最终断言；对应 Pi session 文件保留全部条目、投影只是读取视角（session-manager.ts:467-476）。
  console.log("\n[6] 原文保留验证: 压缩是投影不是删除");
  let intact = 0;
  for (let i = 0; i < transcript.length; i++) {
    const a = transcript[i];
    const b = flat[i];
    // 对象同一性优先、其次内容相等：验证"没有改写原文"，而不只是"内容碰巧一样"
    if (a === b || (a.role === b.role && textOf(a) === textOf(b))) intact++;
  }
  let reachable = 0;
  for (const f of KEY_FACTS) {
    const idx = transcript.findIndex((m) => textOf(m).includes(f));
    if (idx >= 0) {
      reachable++;
      console.log(`    ✔ "${f}" 仍在原始数组第 ${idx} 条（round ${Math.floor(idx / 3) + 1}, role=${transcript[idx].role}）`);
    } else {
      console.log(`    ✘ "${f}" 在原始数组中丢失！`);
    }
  }
  console.log(`    original messages intact: ${intact}/${transcript.length}, key facts reachable: ${reachable}/3`);

  // 退出校验（护栏）：夹具文本太短会导致"12 轮零触发"，投影降不下去说明夹具/参数失衡 ——
  // 两种都是"配置错误"而非机制失败，报给构建者校准而不是硬撑成功（README"后做什么"）。
  const problems: string[] = [];
  if (events.length < 1) problems.push("12 轮内一次压缩都没触发：生成文本太短，请加大 TOOL_RESULT_CHARS 或调小 CONTEXT_WINDOW");
  if (finalTokens >= threshold) problems.push(`投影后 tokens=${finalTokens} 未低于阈值 ${threshold}：请重新校准夹具长度`);
  if (problems.length > 0) {
    console.error(`\n配置错误: ${problems.join("；")}`);
    process.exit(1);
  }
  const usedFallback = events.some((e) => e.fallback);
  console.log(`\n    LLM 摘要调用 ${llmCalls} 次${usedFallback ? "；注：LLM 不可用/失败的部分走了确定性回退（截断拼接），已标注 [fallback: truncation summary]" : ""}`);
  console.log("demo 完成");
}

// 无顶层 catch：compact/summarize 内部已把失败收敛为回退或 process.exit(1)，main 本身无未处理 rejection 路径
main();
