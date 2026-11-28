// 02-compactor —— 上下文压缩器：阈值触发、cut point 不落在 toolResult、投影不改原文
// 机制出处：book/chapter2.md L999-1007、L1030-1038（L1036 成批压缩/工具对成对）、L1058（策略六阈值）、L1072-1080。
// 工业对照：pi/packages/coding-agent/src/core/compaction/compaction.ts 与 core/session-manager.ts（见 README）。
const BASE_URL = "http://127.0.0.1:3065/v1";
const API_KEY = "123456789";
const MODEL = "sn-deepseek-v4-1-flash-1017";

const CONTEXT_WINDOW = 2048;
const RESERVE_TOKENS = 512; // 触发阈值 = 2048 - 512 = 1536（书 L1058 策略六按预算 80% 触发，此处为 75% + reserve）
const KEEP_RECENT_TOKENS = RESERVE_TOKENS; // compact 时保留最近轮次的 token 预算（对应 Pi findCutPoint 的 keepRecentTokens）
const IMAGE_CHARS = 4800; // image 块折算字符数（对齐 Pi compaction.ts:276 ESTIMATED_IMAGE_CHARS）
const SUMMARY_MAX_CHARS = 300;
const ROUNDS = 12;
const TOOL_RESULT_CHARS = 800;
const TIMEOUT_MS = 60000;

type Block = { type: "text"; text: string } | { type: "image" };
type ToolCall = { id: string; name: string; arguments: Record<string, unknown> };
type Msg =
  | { role: "user"; content: string | Block[] }
  | { role: "assistant"; content: string; toolCalls: ToolCall[] }
  | { role: "toolResult"; toolCallId: string; content: string };

type Compaction = { summary: string; firstKept: number; fallback: boolean };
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
function estimateTokens(msgs: Msg[]): number {
  let chars = 0;
  for (const m of msgs) chars += msgChars(m);
  return Math.ceil(chars / 4);
}

// (2) shouldCompact：tokens > contextWindow - reserveTokens（对齐 Pi compaction.ts:267-270）
function shouldCompact(tokens: number, contextWindow: number, reserveTokens: number): boolean {
  return tokens > contextWindow - reserveTokens;
}

// cut point 候选 = 轮次起点：user 恒可切；assistant 仅当是数组首条；toolResult 永不可切
// （对齐 Pi isCutPointMessage，compaction.ts:353-366：toolResult → false）
function isTurnStart(msgs: Msg[], i: number): boolean {
  const m = msgs[i];
  if (m.role === "toolResult") return false;
  if (m.role === "user") return true;
  return i === 0;
}

// (3a) 从后往前按整轮累积 tokens，达到 keepRecentTokens 即在该轮起点切。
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
function pairsIntact(kept: Msg[]): boolean {
  const open = new Set<string>();
  for (const m of kept) {
    if (m.role === "assistant") for (const c of m.toolCalls) open.add(c.id);
    if (m.role === "toolResult" && !open.has(m.toolCallId)) return false;
  }
  return true;
}

function textOf(m: Msg): string {
  if (m.role === "user") {
    return typeof m.content === "string" ? m.content : m.content.map((b) => (b.type === "image" ? "[image]" : b.text)).join("");
  }
  if (m.role === "assistant") return `${m.content} ${JSON.stringify(m.toolCalls)}`;
  return m.content;
}

// 回退摘要：待压缩段每条消息截前 80 字符拼接
function truncationSummary(segment: Msg[]): string {
  return segment.map((m) => textOf(m).slice(0, 80)).join(" ⏐ ");
}

// LLM 摘要；任何失败（网络/非 200/空内容）返回 null，调用方走确定性回退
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
async function compact(msgs: Msg[], forceFallback: boolean) {
  const cut = findCutPoint(msgs, KEEP_RECENT_TOKENS);
  if (cut < 1) throw new Error("找不到合法 cut point（待压缩段为空）");
  const segment = msgs.slice(0, cut);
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
function buildProjection(transcript: Msg[], c: Compaction | null): Msg[] {
  if (!c) return transcript.slice();
  return [
    { role: "user", content: `<context_summary>\n${c.summary}\n</context_summary>` },
    ...transcript.slice(c.firstKept),
  ];
}

// ---------------- 夹具：12 轮固定对话，埋 3 条关键事实 ----------------
const KEY_FACTS = [
  "API 限流=60 req/min", // round 1 toolResult
  "用户要求只统计 paid 订单", // round 2 user
  "第 4 轮调用 500 失败后重试成功", // round 4 toolResult
];
const USER_Q = [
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
  console.log(`[3] 主循环: 逐轮追加 → estimate → tokens > ${threshold} 时 compact（成批压缩 cut 之前整段，保留最近 ≤${KEEP_RECENT_TOKENS} tokens 的轮次）`);
  for (let round = 1; round <= ROUNDS; round++) {
    transcript.push(...rounds[round - 1]);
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
    const cutOrig = hadSummary ? offsetBefore + r.firstKeptIndex - 1 : r.firstKeptIndex;
    compaction = { summary: r.summary, firstKept: cutOrig, fallback: r.fallback };
    const afterProj = buildProjection(transcript, compaction);
    const after = estimateTokens(afterProj);
    events.push({ round, before, after, summaryChars: r.summary.length, segmentMsgs: r.segmentMsgs, cutProj: r.firstKeptIndex, cutOrig, fallback: r.fallback });
    console.log(`        cut=${r.firstKeptIndex}(投影)/${cutOrig}(原始) 压缩段=${r.segmentMsgs}条 summary=${r.summary.length}字符${r.fallback ? " [fallback: truncation summary]" : ""} 投影 ${before}→${after} tokens（summary+保留${afterProj.length - 1}条）`);
  }

  const finalProj = buildProjection(transcript, compaction!);
  const finalTokens = estimateTokens(finalProj);
  const finalKept = finalProj.length - 1;
  const keptRounds = `${Math.floor(compaction!.firstKept / 3) + 1}-${ROUNDS}`;

  console.log(`\n[4] 触发点与前后 token 对比（阈值 ${threshold}）`);
  console.log("    触发轮 | 压缩前tokens | 压缩段 | summary字符 | cut(投影/原始) | 投影后tokens | 保留");
  for (const e of events) {
    console.log(`    r${String(e.round).padStart(2, " ")}    | ${String(e.before).padEnd(12)} | ${String(e.segmentMsgs + "条").padEnd(6)} | ${String(e.summaryChars + (e.fallback ? "(fallback)" : "")).padEnd(11)} | ${String(`${e.cutProj}/${e.cutOrig}`).padEnd(14)} | ${String(e.after).padEnd(12)} | ${e.after - e.before < 0 ? `${e.before - e.after} tokens` : `${e.after - e.before} tokens`}`);
  }

  console.log(`\n[5] 投影结构: [<context_summary> ${compaction!.summary.length} 字符] + transcript.slice(${compaction!.firstKept}) = ${finalKept} 条保留消息（round ${keptRounds}），投影 tokens=${finalTokens}`);
  const roleCount: Record<string, number> = {};
  for (const m of finalProj.slice(1)) roleCount[m.role] = (roleCount[m.role] ?? 0) + 1;
  console.log(`    保留消息构成: ${Object.entries(roleCount).map(([k, v]) => `${k}×${v}`).join(" + ")}；成对校验 pairsIntact=${pairsIntact(finalProj.slice(1))}`);
  const projVisible = KEY_FACTS.filter((f) => finalProj.some((m) => textOf(m).includes(f))).length;
  console.log(`    关键事实在投影中直接可见 ${projVisible}/3（其余只以摘要形式存在——这正是要压缩的）`);

  console.log("\n[6] 原文保留验证: 压缩是投影不是删除");
  let intact = 0;
  for (let i = 0; i < transcript.length; i++) {
    const a = transcript[i];
    const b = flat[i];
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

main();
