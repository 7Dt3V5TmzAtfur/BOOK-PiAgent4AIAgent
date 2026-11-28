// 02-state-bar —— 状态栏两种更新策略的代价：每轮替换 vs 持久追加（第 2 章 demo）
//
// 对应书 ai-agent-book/book/chapter2.md：
//   L888       反复使用的统计应优先由代码增量维护（状态栏存在的理由）
//   L918-926   状态栏三类信息：任务规划 TODO / 事件侧信道(时间) / 环境状态观测(计数)
//   L930       Harness 在消息末尾追加一条 user 角色消息传递状态摘要
//   L948-953   消息列表样例：Tool call summary / Current time / TODO
//   L959       追加后前面的 token 序列保持不变，仍满足前缀复用的基本条件
//   L965       每轮替换：移除上一条状态，末尾放最新状态（其后消息失去原有前缀匹配）
//   L967       持久追加：旧状态保留，末尾追加带时间戳的新状态
//   L969       权衡句：状态短且后面缓存大量工具结果 → 追加省；状态长且更新频繁 → 替换省
//   L971-973   成本模型：C_replace=(N-1)(1-α)R，C_append=αSN(N-1)/2，分界 αSN/2<(1-α)R
//
// 单文件、零依赖；erasable TS，node main.ts 直接运行（Node >= 23.6）。
// 模式：默认 LLM（每轮 1 次 chat，共 12 次，失败重试 1 次；连败自动回退 dry-run 并注明）；
//       --dry-run 用固定假 assistant 回复驱动同一循环，上下文增长部分完全确定性。
//
// 机制地图（按输出阶段 [1]-[7]）：
// [1] 场景：固定 6 轮工具脚本 + 每轮 1 条 <agent_status> 状态消息（Harness 以 user 角色追加在末尾，书 L930）；
// [2][3] 两种策略各跑 6 轮：A 每轮替换（只留 1 条状态，书 L965）、B 持久追加（旧状态全留，书 L967）；
// [4] 逐轮对照表（tokens/条数/延迟/前缀命中——前缀命中=与上一轮请求的最长公共消息前缀）；
// [5] 最终上下文体量对比（A 只留 1 条 vs B 累积 6 条 —— 确定性、可直接观察的量）；
// [6] 成本模型（书 L971-973 公式）：C_replace=(N-1)(1-α)R vs C_append=αSN(N-1)/2，分界 αSN/2<(1-α)R；
// [7] 结论：两种策略没有绝对优劣，取决于"状态后面有多少已缓存内容"（R，书 L969/L973）。
// 两种策略的缓存代价差异：替换把旧状态之后的已缓存后缀整体作废（每轮重算 R）；追加保前缀不变，
// 但旧状态以缓存价 α 逐轮重复读取 —— 一个付"重算"的钱，一个付"重复读"的钱。

const BASE_URL = "http://127.0.0.1:3065/v1";
const API_KEY = "123456789";
const MODEL = "sn-deepseek-v4-1-flash-1017";

const ROUNDS = 6;
const ALPHA = 0.1; // 书 L971：缓存输入单价 = 普通输入价 × α
// α 只是成本模型的参数（本 demo 无计费通道，无法实测缓存价）；书 L586-589 给出"读取价约为普通输入 1/10"的背景。

interface ToolCall { id: string; type?: string; function: { name: string; arguments: string } }
interface Msg { role: string; content?: string | null; tool_calls?: ToolCall[]; tool_call_id?: string }
interface ToolDef { type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } }
interface Rec { round: number; tok: number; msgs: number; prefixTok: number; ms: number }

// ---------- 固定 6 轮脚本（规格指定）与本地确定性工具：不访问真实服务、不触文件系统 ----------
// 为什么必须脚本化：两策略要对比的是"同一会话在两种状态维护方式下的上下文代价"，
// 模型行为稍有不一致（轮数、调用顺序、正文长短）就会污染对比 —— 脚本把会话内容钉死，
// 让"策略差异"成为唯一变量。工具结果固定 JSON，同样为了可复现（execute 是纯函数，README 安全边界）。
const SCRIPT = [
  { tool: "phone_call", args: { to: "Xfinity", purpose: "cancel plan" }, fake: "I'll call Xfinity now to request cancellation." },
  { tool: "search", args: { query: "Xfinity cancel plan page" }, fake: "Let me look up the official plan-management page." },
  { tool: "phone_call", args: { to: "Xfinity", purpose: "cancel plan follow-up" }, fake: "I reached an agent, but the cancellation was refused." },
  { tool: "todo_update", args: { id: 1, state: "in_progress", note: "second call connected but no deal" }, fake: "I've recorded the progress on the TODO list." },
  { tool: "phone_call", args: { to: "Xfinity", purpose: "negotiate final offer" }, fake: "The agent offered to keep the plan at $59/month." },
  { tool: "email_draft", args: { subject: "Cancellation confirmation request", body: "Please confirm cancellation of my plan." }, fake: "I've drafted the cancellation confirmation email." },
];
const FIXED_RESULTS: Record<string, unknown>[] = [
  { status: "no_answer", wait_minutes: 45, detail: "On hold 45 minutes, call not answered." },
  { status: "ok", url: "https://www.xfinity.com/plan", detail: "Found the plan-management page; online cancellation requires a phone call." },
  { status: "connected_no_deal", detail: "Connected; agent refused to cancel and pushed a retention offer." },
  { status: "ok", todo: [{ id: 1, text: "Cancel plan", state: "in_progress" }], detail: "TODO updated: second call failed to close." },
  { status: "connected_offer", offer_usd_month: 59, detail: "Agent offered to keep the plan at $59/month; awaiting user confirmation." },
  { status: "ok", draft_id: "eml-001", detail: "Cancellation confirmation email drafted and queued." },
];
const TOOLS: ToolDef[] = [
  { type: "function", function: { name: "phone_call", description: "Call Xfinity customer service (simulated, fixed result)", parameters: { type: "object", properties: { to: { type: "string" }, purpose: { type: "string" } }, required: ["to", "purpose"] } } },
  { type: "function", function: { name: "search", description: "Search the web (simulated, fixed result)", parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } } },
  { type: "function", function: { name: "todo_update", description: "Update the TODO list (simulated, fixed result)", parameters: { type: "object", properties: { id: { type: "number" }, state: { type: "string" }, note: { type: "string" } }, required: ["id", "state"] } } },
  { type: "function", function: { name: "email_draft", description: "Draft an email (simulated, fixed result)", parameters: { type: "object", properties: { subject: { type: "string" }, body: { type: "string" } }, required: ["subject", "body"] } } },
];

const SYS = `You are a customer-service assistant helping the user cancel their Xfinity plan.
This is a fixed 6-round scripted simulation. Follow the script EXACTLY:
  Round 1: call phone_call (first cancellation attempt)
  Round 2: call search (find the plan-management page)
  Round 3: call phone_call (second attempt, follow-up)
  Round 4: call todo_update (record progress)
  Round 5: call phone_call (negotiate the final offer)
  Round 6: call email_draft (confirmation email)
Each round: output ONE short progress sentence for the user, then call exactly the tool listed for the current round. Never call any other tool.
The <agent_status> message at the end of the conversation is runtime-maintained context state, not a user request: use it as a reminder of call counts, time and TODO, and do not reply to it directly.`;
// 系统提示里显式声明 <agent_status> 的身份（"运行时维护的上下文状态，不是用户请求"）：
// 状态栏由 Harness 用代码增量维护、以 user 消息承载（书 L930、L888"反复使用的统计应优先由代码增量维护"），
// 不声明清楚模型会把它当追问来回复，污染对比。
const USER_TASK = "Help me cancel my Xfinity plan"; // 书 L941 同款委托

// 状态消息：字段对齐书 L948-953 与三类信息（L918-926）；时间戳固定（基准 +5min×轮次）
// 三个字段各占一类：Tool call summary=环境状态观测（phone_call 计数 1→1→2→2→3→3，由 Harness 计数而非遍历历史）、
// Current time=事件侧信道（固定基准每轮 +5min，避免真实时钟破坏确定性）、TODO=任务规划（第 6 轮 in_progress→done）。
// 这正是书 L888 的主张落地：三个统计都由代码增量维护，模型读字段即可，不必从历史重算。
function statusContent(round: number, phoneCalls: number): string {
  const total = 10 * 60 + 30 + round * 5; // 基准 2025-09-14 10:30:45（书 L951）
  const hh = String(Math.floor(total / 60)).padStart(2, "0");
  const mm = String(total % 60).padStart(2, "0");
  const todo = round >= ROUNDS ? "done" : "in_progress";
  return `<agent_status>\nCurrent State:\n- Tool call summary: phone_call invoked ${phoneCalls} times\n- Current time: 2025-09-14 ${hh}:${mm}:45\n- TODO: [1] Cancel plan (${todo})\n</agent_status>`;
}

// 发送前估算 tokens：chars/4（只计角色名、正文与 tool_calls 序列化长度，粗略估计）
// 这是估算列不是实测缓存字段：无缓存命中字段的端点上，"上下文体量"是唯一确定可比的量（README 边界）。
function estTokens(msgs: Msg[]): number {
  let chars = 0;
  for (const m of msgs) {
    chars += (m.role?.length ?? 0) + (typeof m.content === "string" ? m.content.length : 0);
    if (m.tool_calls) chars += JSON.stringify(m.tool_calls).length;
  }
  return Math.ceil(chars / 4);
}
const mkCall = (id: string, name: string, args: unknown): ToolCall => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });

// 本地确定性工具：execute(name,args) 返回固定 JSON（按轮次固定，与参数无关；纯函数无副作用）
function execute(round: number, _name: string, _args: unknown): string {
  return JSON.stringify(FIXED_RESULTS[round - 1]);
}

const fakeReply = (id: string, k: number): Msg => ({ role: "assistant", content: SCRIPT[k - 1].fake, tool_calls: [mkCall(id, SCRIPT[k - 1].tool, SCRIPT[k - 1].args)] });
// fakeReply 的正文固定：dry-run/回退下两策略逐轮内容逐字节一致，[4][5] 的数字才完全确定可复现（README）。

async function chatOnce(msgs: Msg[]): Promise<Msg> {
  const res = await fetch(`${BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({ model: MODEL, messages: msgs, tools: TOOLS, temperature: 0.2 }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 160)}`);
  const data = (await res.json()) as { choices?: { message?: { role?: string; content?: string | null; tool_calls?: ToolCall[] } }[] };
  const m = data.choices?.[0]?.message;
  if (!m) throw new Error("响应缺少 choices[0].message");
  // reasoning_content 不回写进上下文（对话历史只保留 role/content/tool_calls）
  // 推理增量是 provider 侧的临时输出，回传协议各家不同（书 L507-544）：回写会污染历史前缀、且未必能重放。
  return { role: m.role ?? "assistant", content: m.content ?? "", ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}) };
}

// 跑一个策略的完整 6 轮。策略 A：上下文只保留一份最新状态（书 L965）；策略 B：旧状态全保留（书 L967）
// 数据结构即策略本体：A 用"不含状态的历史 base + 单独保存的 lastStatus"，发送时临时拼最新一条；
// B 直接把状态追加进 bMsgs。第 1-2 轮两份请求完全一致（只有一条状态、没有取舍），分叉点在第 3 轮 ——
// 这是 README 指定的观察点："旧状态是否保留"第一次产生可见差异。
async function runStrategy(strategy: "A" | "B", dryRun: boolean): Promise<{ recs: Rec[]; final: Msg[]; statuses: Msg[]; fellBack: boolean }> {
  const seed: Msg[] = [{ role: "system", content: SYS }, { role: "user", content: USER_TASK }];
  const base = [...seed]; // 策略 A 的持久历史（不含状态）
  const bMsgs = [...seed]; // 策略 B 的持久历史（含全部状态）
  let lastStatus: Msg | null = null;
  let prevReq: Msg[] | null = null;
  let phoneCalls = 0;
  let fellBack = false;
  let useDry = dryRun;
  const recs: Rec[] = [];
  const statuses: Msg[] = [];
  for (let k = 1; k <= ROUNDS; k++) {
    const step = SCRIPT[k - 1];
    // 组装本轮请求：A = 历史轮次 + 最新一条状态；B = 历史（旧状态原位保留）
    // 注意 A 的"替换"只发生在请求视角：base 历史本体从未被改写（append-only），
    // 上一条状态发送完即弃、下一轮被新状态顶替 —— 代价是旧状态之后已缓存的消息失去前缀匹配（书 L965）。
    const req = strategy === "A" ? (lastStatus ? [...base, lastStatus] : [...base]) : [...bMsgs];
    const tok = estTokens(req);
    const n = req.length;
    let common = 0;
    // 前缀命中 = 与上一轮请求的最长公共消息前缀（逐消息 JSON 全等，字节级差异即失配）：
    // 这是缓存机制的保守估算列，不是真实缓存命中字段（本 demo 无缓存字段可读，README 边界）。
    // B 组该列恒等于上一轮全部（前缀不变，书 L959）；A 组从第 3 轮起被移除旧状态的位置截断（书 L965）。
    if (prevReq) while (common < prevReq.length && common < req.length && JSON.stringify(prevReq[common]) === JSON.stringify(req[common])) common++;
    const prefixTok = prevReq ? estTokens(req.slice(0, common)) : 0;
    prevReq = req;
    // 每轮 1 次 chat，失败重试 1 次；再失败则回退固定假回复并自本轮起切换为确定性循环
    let reply: Msg;
    let ms: number;
    const t0 = Date.now();
    if (dryRun || useDry) {
      reply = fakeReply(`call_${strategy}_${k}`, k);
    } else {
      try {
        reply = await chatOnce(req);
      } catch (e1) {
        try {
          reply = await chatOnce(req);
        } catch {
          fellBack = true;
          useDry = true;
          console.log(`  [fallback] 第 ${k} 轮 LLM 两次失败（${(e1 as Error).message.slice(0, 80)}），自本轮起改用固定假回复继续`);
          reply = fakeReply(`call_${strategy}_${k}`, k);
        }
      }
    }
    ms = Date.now() - t0;
    // 固定脚本归一化：模型若未按脚本发出指定工具调用（或发出并行多余调用），Harness 强制脚本调用，保证 6 轮序列确定性
    // 为什么 Harness 有权改写模型输出：脚本化对比的前提是"两策略走同一会话"，模型跑偏破坏的不是质量而是可比性；
    // 这也是 Harness 职责的体现——流程状态由运行系统管理，不完全托付给模型。
    if (reply.tool_calls && reply.tool_calls.length > 1) reply = { ...reply, tool_calls: [reply.tool_calls[0]] };
    const emitted = reply.tool_calls?.[0]?.function?.name;
    if (emitted !== step.tool) {
      if (!dryRun && !fellBack) console.log(`  [warn] 第 ${k} 轮模型未按脚本调用（got ${emitted ?? "无"}），Harness 强制脚本调用 ${step.tool}`);
      reply = { role: "assistant", content: reply.content || step.fake, tool_calls: [mkCall(`call_${strategy}_${k}`, step.tool, step.args)] };
    }
    const toolMsg: Msg = { role: "tool", tool_call_id: reply.tool_calls![0].id, content: execute(k, step.tool, step.args) };
    if (strategy === "A") base.push(reply, toolMsg);
    else bMsgs.push(reply, toolMsg);
    if (step.tool === "phone_call") phoneCalls++;
    const status: Msg = { role: "user", content: statusContent(k, phoneCalls) };
    statuses.push(status);
    // 两条注入语句就是两种策略的全部实现差异（各一行）：
    if (strategy === "A") lastStatus = status; // A：上一条状态被此条取代（旧状态即被"移除"）
    else bMsgs.push(status); // B：新状态追加到末尾，旧状态保留
    // B 的行为对应书 L922"事件元数据随事件追加后通常保持稳定"——工业实现 pi messages.ts:171-177 的
    // convertToLlm 同样把自定义消息转 user 消息追加、不合并不移除旧条目（持久追加一侧）。
    recs.push({ round: k, tok, msgs: n, prefixTok, ms });
    console.log(`  第${k}轮 [${strategy}] 发送 ${n} 条 / ~${tok} tok / 前缀命中 ~${prefixTok} tok / ${ms}ms`);
  }
  const final = strategy === "A" ? [...base, lastStatus!] : bMsgs;
  return { recs, final, statuses, fellBack };
}

const pad = (v: string | number, w: number) => String(v).padStart(w);

async function main() {
  const argv = process.argv.slice(2);
  const dryRunFlag = argv.includes("--dry-run");
  let suffixTokens = 400; // 成本模型 R：参数化输入而非实测（README 说明）
  // R 的含义："每次替换时旧状态之后需要重新计算的已缓存后缀"（书 L965/L971）。
  // 默认 400 代表书中一般情形（状态后面还缓存着大量工具结果/追问）；本 demo 的消息布局里状态恒在请求末尾、
  // 其后无已缓存消息，实测 R≈0 —— 所以 R 必须作为参数暴露，而不是伪装成测量值。
  const si = argv.indexOf("--suffix-tokens");
  if (si >= 0 && argv[si + 1]) suffixTokens = Number(argv[si + 1]);
  const eq = argv.find((a) => a.startsWith("--suffix-tokens="));
  if (eq) suffixTokens = Number(eq.split("=")[1]);
  if (!Number.isFinite(suffixTokens) || suffixTokens < 0) {
    console.error("[error] --suffix-tokens 需为非负数字");
    process.exit(2);
  }

  console.log(`[1] 场景：固定 6 轮假任务"取消 Xfinity 套餐"（本地确定性工具，固定 JSON，不访问真实服务）`);
  console.log(`    工具脚本：${SCRIPT.map((s, i) => `r${i + 1}:${s.tool}`).join(" → ")}`);
  console.log(`    状态消息每轮注入 1 条（<agent_status> user 消息，字段对齐书 L948-953）`);
  console.log(`    模式：${dryRunFlag ? "[dry-run] 固定假 assistant 回复，无 LLM，完全确定性" : `LLM（${MODEL} @ ${BASE_URL}，每轮 1 次 chat，共 ${ROUNDS * 2} 次，失败重试 1 次）`}`);

  console.log(`[2] 策略 A（每轮替换，书 L965：移除上一条状态、新状态放末尾）`);
  const a = await runStrategy("A", dryRunFlag);
  console.log(`[3] 策略 B（持久追加，书 L967：旧状态保留、新状态带时间戳追加末尾）`);
  const b = await runStrategy("B", dryRunFlag);

  // [4] 对照表的读法：第 1-2 轮两策略完全一致（没有取舍）；从第 3 轮起 B 的 tokens/条数反超 A ——
  // "前缀命中"列才是缓存机制的直接代理：A 被旧状态截断、B 恒等于上一轮全部（书 L959/L965）。
  console.log(`[4] 逐轮两策略对照表（发送前估算 tokens=chars/4；消息条数；延迟 ms；前缀命中=与上一轮请求的最长公共消息前缀）`);
  console.log(`  ${pad("轮次", 4)} | ${pad("A tok", 7)} ${pad("A条数", 6)} ${pad("A前缀", 7)} ${pad("A ms", 8)} | ${pad("B tok", 7)} ${pad("B条数", 6)} ${pad("B前缀", 7)} ${pad("B ms", 8)}`);
  for (let i = 0; i < ROUNDS; i++) {
    const x = a.recs[i], y = b.recs[i];
    console.log(`  ${pad(x.round, 4)} | ${pad(x.tok, 7)} ${pad(x.msgs, 6)} ${pad(i ? x.prefixTok : "-", 7)} ${pad(x.ms, 8)} | ${pad(y.tok, 7)} ${pad(y.msgs, 6)} ${pad(i ? y.prefixTok : "-", 7)} ${pad(y.ms, 8)}`);
  }
  const aMs = a.recs.reduce((n, r) => n + r.ms, 0), bMs = b.recs.reduce((n, r) => n + r.ms, 0);
  console.log(`  ${pad("合计", 4)} | ${pad("", 7)} ${pad("", 6)} ${pad("", 7)} ${pad(aMs, 8)} | ${pad("", 7)} ${pad("", 6)} ${pad("", 7)} ${pad(bMs, 8)}`);

  // [5] 最终体量差是确定的、可直接观察的（6 条状态全累积 vs 只留 1 条）；缓存代价则要靠 [6] 的公式估算 ——
  // 体量与缓存代价是两个独立维度：B 体量大但前缀稳，A 体量小但每轮作废一段缓存。
  console.log(`[5] 最终上下文 tokens 对比（6 轮结束、含末条状态后的完整消息列表）`);
  const aTok = estTokens(a.final), bTok = estTokens(b.final);
  // S = 单条状态平均 tokens（实测于本次运行的状态消息），是成本模型里"追加侧重复读取"的单元
  const S = Math.round(a.statuses.reduce((n, s) => n + estTokens([s]), 0) / a.statuses.length);
  console.log(`  策略 A（每轮替换）：${a.final.length} 条消息 / ~${aTok} tok（保留 1 条状态）`);
  console.log(`  策略 B（持久追加）：${b.final.length} 条消息 / ~${bTok} tok（累积 ${b.statuses.length} 条状态）`);
  console.log(`  差值 ~${bTok - aTok} tok ≈ ${b.statuses.length - 1} 条旧状态 × ~${S} tok/条 —— 印证书 L959：追加使前缀保持不变、旧状态逐条累积`);

  // [6] 书 L971-973 的成本模型逐项落地：C_replace 的 (N-1) 是"第 2 轮起每轮替换各作废一次缓存"，
  // (1-α)R 是重算部分按普通输入价计；C_append 的 αSN(N-1)/2 是旧状态被后续轮次按缓存价 α 重复读取的累计。
  // 两个公式比较的是"同一事件（状态更新）在两种策略下的缓存代价"，与 [5] 的体量差互补。
  console.log(`[6] 成本模型（书 L971-973 公式，token 当量=按普通输入单价折算）`);
  const N = ROUNDS, R = suffixTokens;
  const cRep = (N - 1) * (1 - ALPHA) * R;
  const cApp = (ALPHA * S * N * (N - 1)) / 2;
  console.log(`  S（单条状态平均估算 tokens，实测于本次运行的状态消息）= ${S}`);
  console.log(`  R（每次替换时旧状态之后需重算的已缓存后缀；--suffix-tokens 参数化输入，非实测）= ${R}`);
  console.log(`  N = ${N}，α = ${ALPHA}（缓存读价 = 普通输入价 × α）`);
  console.log(`  C_replace = (N-1)(1-α)R = (${N - 1})×${1 - ALPHA}×${R} = ${cRep}`);
  console.log(`  C_append  = αSN(N-1)/2 = ${ALPHA}×${S}×${N}×${N - 1}/2 = ${cApp}`);
  // 分界判断即书 L969 权衡句的公式化：状态短且后面缓存大量工具结果 → αSN/2 < (1-α)R，追加省；
  // 状态长且更新频繁、或状态恰在缓存末尾（R=0，书 L973）→ 替换省。结论随 R 反转，没有绝对优劣。
  const appendWins = ALPHA * S * N / 2 < (1 - ALPHA) * R;
  console.log(`  分界判断：追加更省 ⇔ αSN/2 < (1-α)R，即 ${ALPHA}×${S}×${N}/2 = ${(ALPHA * S * N / 2).toFixed(1)} ${appendWins ? "<" : ">="} (1-α)R = ${(1 - ALPHA) * R} → ${appendWins ? "持久追加更省" : "每轮替换更省"}`);
  // R=0 对照刻意保留：它就是本 demo 自己的消息布局（状态恒在请求末尾）—— 用同一份代码演示"结论反转"，
  // 说明成本模型是决策辅助而不是贴标签；书的两个极端（L969 / L973）在本 demo 里都能按参数复现。
  const cRep0 = 0, appendWins0 = ALPHA * S * N / 2 < (1 - ALPHA) * 0;
  console.log(`  对照（书 L973）：若状态恰在缓存末尾（R=0，--suffix-tokens 0），C_replace=${cRep0} ${appendWins0 ? ">" : "<"} C_append=${cApp} → ${appendWins0 ? "持久追加更省" : "每轮替换更省"}——结论随"状态后面有多少已缓存内容"反转`);

  // [7] 收束：把"体量差"（[5]，确定）与"缓存代价差"（[6]，随 R 反转）分开陈述 ——
  // 无缓存命中字段的端点上，延迟是噪声通道（README），体量与参数化公式才是本 demo 的可靠输出。
  console.log(`[7] 结论：同一 6 轮会话，持久追加的最终上下文比每轮替换多 ~${bTok - aTok} tok（6 条状态全累积 vs 只留 1 份）；默认参数（R=${R}）下成本模型判 ${appendWins ? "追加更省" : "替换更省"}（C_append=${cApp} vs C_replace=${cRep}），且该判断随 R 反转——呼应书 L969 权衡句：无缓存命中字段时只能比较上下文体量与延迟`);
  if (a.fellBack || b.fellBack || dryRunFlag) console.log(`[note] 本次运行${dryRunFlag ? "为 --dry-run 模式" : "在 LLM 不可达处走了固定假回复回退"}：上下文增长数字完全确定性，延迟不代表真实服务`);
  console.log("demo 完成");
}

main().catch((e) => {
  console.error(`[error] ${(e as Error).message}`);
  process.exit(1);
});
