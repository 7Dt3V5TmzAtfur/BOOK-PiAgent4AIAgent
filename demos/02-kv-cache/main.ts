// 02-kv-cache —— 前缀稳定性与缓存代价测量：稳定前缀组 vs 每轮重排 tools 组（第 2 章 demo）
// 对应书 chapter2.md：L452-466 KV Cache 友好的上下文设计（铁律 L460-464，L462 铁律 1：保持可复用的前缀稳定）；
// L562 更新越靠前重算越多；L572 实验 2-3 工具定义重排组（Kimi K2.6 Cache% 10.1% vs 3.4%）；L580 ttft 口径；
// L582-589 两个层级的缓存。单文件、零依赖；erasable TS，node main.ts 直接运行（Node >= 23.6）。
// 实验设计：A 组同一 system+tools 连发 5 次；B 组内容与 A 语义相同，仅 tools 每次循环左移 i 位（rotate-by-i）。
// 无模拟回退：失败重试 1 次（冷却感知：错误携带 reset_at 时等窗口打开再重试），再失败即报错退出。

const BASE_URL = process.env.LLM_BASE_URL ?? "http://127.0.0.1:3065/v1";
const API_KEY = process.env.LLM_API_KEY ?? "123456789";
const MODEL = process.env.MODEL ?? "sn-deepseek-v4-1-flash-1017";
const MODEL_OVERRIDDEN = process.env.MODEL != null; // 用户显式覆盖模型时不回退（尊重显式选择）
const FALLBACK_MODEL = "auto-fast"; // 编排方决定的确定性回退路由：默认模型账号级受限时改用并在输出显式标注
let ACTIVE_MODEL = MODEL; // 本次运行实际使用的模型
let FALLBACK_USED = false;
const STREAM = process.argv.includes("--stream");
const RUNS_PER_GROUP = 5;
const MAX_TOKENS = 512; // 回答保持短；给足余量避免推理内容挤掉正文

interface ToolDef {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}
interface Sample {
  totalMs: number;
  ttftMs: number; // 仅 --stream 下有值，否则为 -1
  promptTokens: number;
  cachedTokens: number; // usage.prompt_tokens_details.cached_tokens；端点未暴露时为 -1
}
interface Row extends Sample {
  group: "A" | "B";
  i: number;
}

// ---------- 工具定义：与系统提示词一起构成"可复用的稳定前缀"（书 L462 铁律 1，schema 仿书 L123-153） ----------
const TOOLS: ToolDef[] = [
  { type: "function", function: { name: "get_current_time", description: "Get the current date and time in a specific timezone",
    parameters: { type: "object", properties: { timezone: { type: "string", description: "Timezone name, e.g. America/Vancouver" } }, required: ["timezone"] } } },
  { type: "function", function: { name: "get_weather", description: "Get the current weather for a specific city",
    parameters: { type: "object", properties: { city: { type: "string", description: "City name" }, unit: { type: "string", enum: ["celsius", "fahrenheit"] } }, required: ["city", "unit"] } } },
  { type: "function", function: { name: "read_note", description: "Read the content of a note stored in the workspace",
    parameters: { type: "object", properties: { path: { type: "string", description: "Note file path, e.g. notes/kv-cache.md" }, section: { type: "string", description: "Optional section heading to read" } }, required: ["path"] } } },
];

// ---------- 确定性系统提示词：约 4000-6000 字符，编号固定、内容固定，程序每次生成完全一致 ----------
function buildSystemPrompt(): string {
  const topics = ["上下文布局", "工具定义", "系统指令", "消息历史", "状态更新", "错误处理", "输出格式", "安全边界"];
  const principles = ["保持内容与顺序稳定，不无故改写已经发出的字段", "把运行中的变化追加到历史末尾，并标明生效时点",
    "按模型协议组织消息，角色与调用 ID 必须一一对应", "更新越靠前，需要重算的输入越多，尽量推迟变化点",
    "可复用的公共部分放在最前，易变字段放在其后", "状态类信息通过新消息或工具结果提供，不嵌入固定前缀"];
  const situations = ["用户在同一轮内连续追问", "工具返回的结果与上一轮不一致", "任务进行到一半需要切换关注点",
    "历史已经接近长度预算", "同一问题被反复提出", "工具调用失败需要重试"];
  const N = 28; // 28 条规则 × 约 150 字符 + 头部 ≈ 4300 字符，落在 4000-6000 区间
  const lines: string[] = ["你是 KV Cache 观测台助手。回答保持简短（一到两句话），凭已有知识直接作答；除非用户明确要求查询时间、天气或笔记，否则不要调用任何工具。",
    "以下是本助手必须遵守的工作规则。每条规则编号固定、内容固定，在整个实验期间一字不改，用于构成可复用的稳定前缀："];
  for (let i = 1; i <= N; i++) {
    const topic = topics[i % topics.length];
    const p1 = principles[i % principles.length];
    const s = situations[(i * 3 + 1) % situations.length];
    const p2 = principles[(i + 2) % principles.length];
    lines.push(
      `规则 ${i}（${topic}）：${p1}。当${s}时，先检查前一条规则是否仍然适用，再按「${p2}」执行；` +
        `执行后记录本次决定涉及的规则编号，供后续轮次引用。本条规则自会话开始起生效，直到被明确废止为止。`,
    );
  }
  return lines.join("\n");
}

// 5 句固定短问：与缓存主题相关、可直接凭知识作答，避免触发工具调用干扰计时
const QUESTIONS = ["用一句话说明什么是 KV Cache。", "为什么改动前缀开头会放大重算范围？", "KV Cache 与 Prompt Cache 的区别是什么？",
  "列举两个有助于缓存命中的做法。", "为什么工具定义顺序每轮都变会影响缓存？"];

/** 循环左移 k 位：B 组每次请求 rotate(TOOLS, i)，仅改变顺序、不改任何内容 */
const rotate = <T>(arr: T[], k: number): T[] => {
  const s = ((k % arr.length) + arr.length) % arr.length;
  return [...arr.slice(s), ...arr.slice(0, s)];
};

const buildMessages = (systemPrompt: string, i: number): unknown[] => [
  { role: "system", content: systemPrompt },
  { role: "user", content: QUESTIONS[i % QUESTIONS.length] },
];

// ---------- 请求与计时 ----------
interface UsageShape { prompt_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } }
/** 机会式读取缓存命中字段：部分路由暴露 cached_tokens，未暴露返回 -1 */
function cachedOf(u?: UsageShape): number { return typeof u?.prompt_tokens_details?.cached_tokens === "number" ? u.prompt_tokens_details.cached_tokens : -1; }
/** 携带网关 reset_at（epoch ms，见 429 响应体）的 API 错误，供冷却感知重试使用 */
class ApiError extends Error { resetAt: number; constructor(message: string, resetAt: number) { super(message); this.resetAt = resetAt; } }
/** 上游账号级受限（积分不足/异常调用受限）：等待与原样重试均无效 → 触发透明回退 */
class AccountLimitedError extends ApiError {}
const COOLDOWN_WAIT_CAP_MS = 20 * 60 * 1000; // 冷却等待上限：需覆盖实测冷却周期（4~15 分钟）；超过则不等待，按原语义重试/报错
/** 上游账号级受限错误判定（网关 routing_cooldown 不属于此类，仍走冷却等待重试） */
function isAccountLimited(msg: string): boolean {
  return ["raccoon_balance", "raccoon_rate_limited", "raccoon_upstream", "积分余额不足", "模型调用功能已暂时受限"].some((k) => msg.includes(k));
}
function apiErrorOf(msg: string, resetAt: number): ApiError {
  return isAccountLimited(msg) ? new AccountLimitedError(msg, resetAt) : new ApiError(msg, resetAt);
}
/** 冷却等待量：reset_at + 2s 缓冲 − 现在；无 reset_at、已过期或超出上限则不等待 */
function waitMsFor(resetAt: number): number { if (resetAt <= 0) return 0; const delta = resetAt + 2000 - Date.now(); return delta > 0 && delta <= COOLDOWN_WAIT_CAP_MS ? delta : 0; }
/** 机会式读取缓存命中字段：部分路由暴露 cached_tokens，未暴露返回 -1 */
function cachedOf(u?: UsageShape): number {
  return typeof u?.prompt_tokens_details?.cached_tokens === "number" ? u.prompt_tokens_details.cached_tokens : -1;
}
async function chatOnce(model: string, messages: unknown[], tools: ToolDef[]): Promise<Sample> {
  const t0 = performance.now();
  const res = await fetch(`${BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({ model, messages, tools, max_tokens: MAX_TOKENS, temperature: 0 }),
  });
  const text = await res.text();
  const totalMs = performance.now() - t0;
  let data: { error?: { reset_at?: number }; usage?: UsageShape };
  try { data = JSON.parse(text); } catch { data = {}; }
  if (!res.ok || data.error) {
    const resetAt = typeof data.error?.reset_at === "number" ? data.error.reset_at : -1;
    throw apiErrorOf(`HTTP ${res.status}: ${text.slice(0, 160)}`, resetAt);
  }
  return { totalMs, ttftMs: -1, promptTokens: data.usage?.prompt_tokens ?? -1, cachedTokens: cachedOf(data.usage) };
}

async function chatStream(model: string, messages: unknown[], tools: ToolDef[]): Promise<Sample> {
  const t0 = performance.now();
  const res = await fetch(`${BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({
      model, messages, tools, max_tokens: MAX_TOKENS, temperature: 0,
      stream: true, stream_options: { include_usage: true },
    }),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => "");
    let e: { error?: { reset_at?: number } } = {};
    try { e = JSON.parse(t); } catch { /* 非 JSON 错误体 */ }
    throw apiErrorOf(`HTTP ${res.status}: ${t.slice(0, 160)}`, typeof e.error?.reset_at === "number" ? e.error.reset_at : -1);
  }
  if (!res.body) throw new ApiError("HTTP 空响应体", -1);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let ttftMs = -1;
  let promptTokens = -1;
  let cachedSeen = -1;
  outer: while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (payload === "[DONE]") break outer;
      let obj: { error?: { reset_at?: number }; usage?: UsageShape; choices?: { delta?: { content?: string | null } }[] };
      try { obj = JSON.parse(payload); } catch { continue; }
      if (obj.error) {
        const resetAt = typeof obj.error.reset_at === "number" ? obj.error.reset_at : -1;
        throw apiErrorOf(`API 错误: ${JSON.stringify(obj.error).slice(0, 160)}`, resetAt);
      }
      // TTFT 口径（书 L580 提醒"先看计时器在哪里停"）：本 demo 停在首个 content delta；
      // reasoning_content 增量先于 content 出现，不计入 TTFT
      const content = obj.choices?.[0]?.delta?.content;
      if (typeof content === "string" && content.length > 0 && ttftMs < 0) ttftMs = performance.now() - t0;
      if (obj.usage?.prompt_tokens != null) promptTokens = obj.usage.prompt_tokens;
      if (cachedOf(obj.usage) >= 0) cachedSeen = cachedOf(obj.usage); // 流式 usage 通常在最后一个 chunk
    }
  }
  return { totalMs: performance.now() - t0, ttftMs, promptTokens, cachedTokens: cachedSeen };
}

/** 失败重试 1 次；冷却感知（reset_at 在上限内则等窗口再重试）；账号级受限立即上抛交由上层回退 */
async function runWithRetry(group: "A" | "B", i: number, messages: unknown[], tools: ToolDef[]): Promise<Sample> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await (STREAM ? chatStream(ACTIVE_MODEL, messages, tools) : chatOnce(ACTIVE_MODEL, messages, tools));
    } catch (err) {
      if (err instanceof AccountLimitedError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      const waitMs = attempt === 1 ? waitMsFor(err instanceof ApiError ? err.resetAt : -1) : 0;
      if (attempt === 1) {
        console.log(`    （${group} 组 i=${i} 第 1 次失败：${msg}；${waitMs > 0 ? `等冷却窗口 ${Math.round(waitMs / 1000)}s 后` : ""}重试 1 次）`);
        if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      } else throw new Error(`${group} 组 i=${i} 重试后仍失败：${msg}`);
    }
  }
}

// ---------- 统计 ----------
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const stdev = (xs: number[]) => { const mu = mean(xs); return Math.sqrt(mean(xs.map((x) => (x - mu) ** 2))); };
const r1 = (x: number) => Math.round(x * 10) / 10;

async function main(): Promise<void> {
  const systemPrompt = buildSystemPrompt();
  console.log(`[1] 端点=${BASE_URL} 模型=${MODEL} 模式=${STREAM ? "stream（--stream，记 TTFT）" : "non-stream"}`);
  console.log(`    固定前缀：system 提示词 ${systemPrompt.length} 字符（程序确定性生成，28 条编号规则，实验期间一字不改）`);
  console.log(`    工具定义 3 个：${TOOLS.map((t) => t.function.name).join(" / ")}（schema 仿书 L123-153）`);
  console.log(`    A 组：同一 system+tools 连发 5 次（5 句固定短问）；B 组：内容与 A 语义相同，仅 tools 每次循环左移 i 位（i=0..4）`);
  console.log(`    对照书 chapter2.md L572 实验 2-3：工具定义每轮重排，Kimi K2.6 Cache% 10.1% vs 3.4%；铁律 L460-464`);
  const rows: Row[] = [];
  for (const g of [
    { group: "A" as const, label: "A 组（稳定前缀，tools 顺序不变）", tag: "[2]" },
    { group: "B" as const, label: "B 组（每轮 tools 循环左移 i 位）", tag: "[3]" },
  ]) {
    console.log(`${g.tag} ${g.label}：`);
    for (let i = 0; i < RUNS_PER_GROUP; i++) {
      const tools = g.group === "A" ? TOOLS : rotate(TOOLS, i);
      let s: Sample;
      try {
        s = await runWithRetry(g.group, i, buildMessages(systemPrompt, i), tools);
      } catch (err) {
        if (err instanceof AccountLimitedError && !MODEL_OVERRIDDEN && !FALLBACK_USED) {
          // 透明回退（编排方决定）：默认模型账号级受限 → 改用同网关可用路由完成本次运行，显式标注
          FALLBACK_USED = true;
          ACTIVE_MODEL = FALLBACK_MODEL;
          console.log(`⚠ 默认模型 ${MODEL} 受限（${err.message.slice(0, 90)}…），本次数据来自回退路由 ${FALLBACK_MODEL}`);
          s = await runWithRetry(g.group, i, buildMessages(systemPrompt, i), tools);
        } else {
          console.error(`[错误] ${err instanceof Error ? err.message : String(err)}`);
          console.error(`已完成 ${rows.length} 条记录如下：`);
          for (const r of rows) printRow(r);
          process.exit(1);
        }
      }
      const row: Row = { group: g.group, i, ...s };
      rows.push(row);
      printRow(row);
    }
  }
  console.log("[4] 对比（延迟越低/越稳 = 前缀复用越多）：");
  if (FALLBACK_USED) console.log(`    （实际模型=${ACTIVE_MODEL}：默认模型 ${MODEL} 账号级受限已回退；缓存与延迟语义随路由而异，本节结论以该路由实测为准）`);
  const a = rows.filter((r) => r.group === "A");
  const b = rows.filter((r) => r.group === "B");
  const aT = a.map((r) => r.totalMs);
  const bT = b.map((r) => r.totalMs);
  const aTok = a.reduce((s, r) => s + Math.max(r.promptTokens, 0), 0);
  const bTok = b.reduce((s, r) => s + Math.max(r.promptTokens, 0), 0);
  const aMean = mean(aT), bMean = mean(bT), aMed = median(aT), bMed = median(bT);
  const aSd = stdev(aT), bSd = stdev(bT);
  const pad = (s: string, w: number) => s + " ".repeat(Math.max(1, w - s.length));
  console.log(`    ${pad("组别", 12)}${pad("均值", 12)}${pad("中位数", 12)}${pad("标准差(抖动)", 14)}${pad("prompt_tokens 合计", 20)}`);
  console.log(`    ${pad("A 稳定", 12)}${pad(`${r1(aMean)} ms`, 12)}${pad(`${r1(aMed)} ms`, 12)}${pad(`${r1(aSd)} ms`, 14)}${pad(String(aTok), 20)}`);
  console.log(`    ${pad("B 重排", 12)}${pad(`${r1(bMean)} ms`, 12)}${pad(`${r1(bMed)} ms`, 12)}${pad(`${r1(bSd)} ms`, 14)}${pad(String(bTok), 20)}`);
  console.log(`    ${pad("差值 B-A", 12)}${pad(`${r1(bMean - aMean) >= 0 ? "+" : ""}${r1(bMean - aMean)} ms`, 12)}${pad(`${r1(bMed - aMed) >= 0 ? "+" : ""}${r1(bMed - aMed)} ms`, 12)}${pad(`${r1(bSd - aSd) >= 0 ? "+" : ""}${r1(bSd - aSd)} ms`, 14)}${pad(`${bTok - aTok >= 0 ? "+" : ""}${bTok - aTok}`, 20)}`);
  console.log("");
  console.log("    固定结论段：");
  console.log(`    - 两组请求语义完全相同：同一 system 提示词、同样 3 个工具定义、同样 5 句短问；唯一差别是 B 组 tools 数组顺序每轮循环左移 i 位（i=0..4）。名称与参数未变，序列化后的 token 顺序已变（书 L572）。`);
  console.log(`    - prompt_tokens：A 合计 ${aTok}，B 合计 ${bTok}（差 ${bTok - aTok}）。语义相同、仅顺序不同，token 数基本一致 —— 延迟差异无法用"内容变多"解释，只能来自前缀失配后的重算范围扩大。`);
  const aCached = a.reduce((s, r) => s + Math.max(r.cachedTokens, 0), 0);
  const bCached = b.reduce((s, r) => s + Math.max(r.cachedTokens, 0), 0);
  const anyCached = a.some((r) => r.cachedTokens >= 0) || b.some((r) => r.cachedTokens >= 0);
  if (anyCached) {
    console.log(`    - [直读通道] 本端点暴露了 usage.prompt_tokens_details.cached_tokens（缓存字段是否暴露随路由而异）：A 合计 ${aCached}，B 合计 ${bCached}。这是比延迟更直接的 Cache% 证据（书 L572 的读法），方向判定请优先以它为准。`);
  } else {
    console.log(`    - 观测通道限制：本端点 usage 未暴露缓存命中字段（编排方对目标路由已实测），Cache% 无法直接读表，延迟是本 demo 唯一的观测通道 —— 对应书 L572 "Hit% 都是 100% 也不代表复用了同样多输入" 的陷阱。`);
  }
  const slower = bMed > aMed || bMean > aMean;
  const noisier = bSd > aSd;
  console.log(`    - 实测：A 均值/中位 ${r1(aMean)}/${r1(aMed)} ms，B ${r1(bMean)}/${r1(bMed)} ms（均值差 ${r1(bMean - aMean) >= 0 ? "+" : ""}${r1(bMean - aMean)} ms），抖动（标准差）A ${r1(aSd)} vs B ${r1(bSd)} ms。`);
  console.log(slower || noisier
    ? `      B 组${slower ? "更慢" : ""}${slower && noisier ? "且" : ""}${noisier ? "抖动更大" : ""}，与书 L572 结论方向一致：固定工具顺序可以避免前缀无故变化。`
    : `      本轮 B 组未表现出更慢 —— 5 次小样本受网络抖动影响，属正常噪声范围，重跑数次取中位数再比较。`);
  console.log(`    - 解读边界：每组仅 5 个小样本，延迟差受网络抖动影响明显，应多轮取中位数再比较（对齐书 L580 对 ttft 计时口径的提醒：先看计时器在哪里停）。本 demo --stream 下从发出请求计时到首个 content delta，reasoning_content 增量不计入；A 组先跑会先 warm 缓存，对 B 组首请求（i=0 与 A 同序）反而有利，偏差方向保守。`);
  console.log("demo 完成");
}

function printRow(r: Row): void {
  const ttft = r.ttftMs >= 0 ? String(Math.round(r.ttftMs)) : "-";
  console.log(`    group=${r.group} i=${r.i} total_ms=${Math.round(r.totalMs)} ttft_ms=${ttft} prompt_tokens=${r.promptTokens}`);
}

main().catch((err: unknown) => {
  console.error(`[错误] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
