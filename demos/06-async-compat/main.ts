// 06-async-compat —— 同步接口兼容：任务句柄、切换点状态响应与五条规则
// 对齐 ai-agent-book/book/chapter6.md §不支持原生异步时的兼容方案 L286-334（铁律 L292、五条规则 L294-298、
//   联系人/天气走查 L300、任务状态与依赖检查 L302、任务句柄 L304-308、任务编号 L323）；对照 §模型原生异步 L343/L345/L349
// pi 对照：pi/packages/agent/src/agent.ts:379-390（运行中拒绝新 prompt → steer/followUp 队列）；
//   pi/packages/durable/README.md:336（每次工具调用=持久任务，意图先提交）、:5（先提交后展示、崩溃续跑）
// 默认运行不调 API（决策=固定脚本分支表）；--live 用 LLM chat 扮演每轮决策，失败回退脚本并标注 [script-fallback]
//
// 机制地图：[1] 场景与规则声明 → [2] 逐 tick（t0–t6）：deliverDue 到期投递延迟结果 → ARRIVALS 用户事件入队 →
// commitQueue 统一提交（切换点先 rule-4 整理再 rule-3 补状态响应）→ ROUNDS 决策（脚本/LLM）并发起工具调用 →
// [3]-[6] 任务表/草稿/轨迹配对/自检 → [7] 原生异步对照。兼容层的全部工作就是"把后台状态翻译成接口接受的消息序列"。

// 与 06-events 同款的本地网关常量：仅 --live 时由 chatLive 使用；默认路径不发任何请求。
const BASE_URL = "http://127.0.0.1:3065/v1";
const API_KEY = "123456789";
const MODEL = "sn-deepseek-v4-1-flash-1017";

// 任务表四态是权威状态机（chapter6.md:302）：轨迹里的状态响应只是快照，权威记录在任务管理器——
// waiting 不是第五种执行态，只是"依赖未满足、暂不产出"的标记（书文作 running/completed/cancelled/failed 等状态）。
type TaskStatus = "running" | "completed" | "cancelled" | "failed" | "waiting"; // 前 4 态 = chapter6.md:302；waiting 为依赖标记（书文作"…等状态"）
interface Task { taskId: string; kind: string; callId: string | null; status: TaskStatus; hist: string[]; }
interface TrajMsg { role: "user" | "assistant" | "tool" | "event"; text: string; callId?: string; taskId?: string; calls?: string[]; }
interface Ev { id: string; kind: string; steering?: boolean; source?: string; callId?: string; taskId?: string; text: string; }
interface Pend { callId: string; taskId: string; due: number; viaEvent: boolean; callOpen: boolean; payload: string; done?: boolean; }
interface RoundDef { label: string; input: string; script: string; calls?: [string, string][]; depTask?: string; live?: { user: string; need?: string[] }; }

// 四个全局容器对应兼容层的四个职责：traj=轨迹（接口侧可见的消息序列，配对关系在这里核对）、
// tasks=任务管理器（权威状态）、pendings=未回的延迟调用（due=到期 tick）、queue=事件队列（rule-5 周期结束统一提交）。
const traj: TrajMsg[] = [];
const tasks = new Map<string, Task>();
const pendings: Pend[] = [];
const queue: Ev[] = [];
// statusResponded 守卫铁律（chapter6.md:292）：状态响应只付一次、只付给真正的待完成调用——过早为每次调用填
// "仍在运行"会使轨迹充满未完成状态；processed 是 rule-5 的已处理集合（chapter6.md:298/321），
// ruleHits 统计五条规则各命中几次（[6] 自检输出）。
const statusResponded = new Set<string>(); // rule-3 guard：一条调用只补一次状态响应（chapter6.md:292）
const processed = new Map<string, number>(); // rule-5 已处理事件集合（chapter6.md:298/321）
const ruleHits: Record<string, number> = { "rule-1": 0, "rule-2": 0, "rule-3": 0, "rule-4": 0, "rule-5": 0 };
// 依赖图刻意只有一条边（邮件草稿依赖联系人结果）：足以演示"状态响应只说明执行进度、依赖检查决定能不能产出"
// （chapter6.md:302）——t3 回复了天气但草稿不发、t6 依赖满足才产出。
const DEPS: Record<string, string[]> = { "task-email": ["task-contacts"] }; // 发送回复/后续工具前检查（chapter6.md:302）
const depLog: string[] = [];
// usedReply 收集每轮最终回复（[4] 全文重印用）；unprocessed 是上一轮提交、等本轮决策消费的批次
// （rule-5 的跨轮接力：e3 在 t4 提交但无决策轮消费，与 t6 的 e4 合并为轮 3 的批次）。
const usedReply: Record<string, string> = {};
let tick = 0, callN = 0, taskEvN = 2, LIVE = false; // taskEvN：e1/e2 留给用户事件，延迟结果事件从 e3 起
let unprocessed: Ev[] = [];

// 任务生命周期打印全部收口在这两个函数：[rule-2] 行与 hist 状态机因此不会漂移；终态（cancelled/failed）禁止迁出，
// 非法迁移直接抛错而不是静默改写——状态机的约束写在代码里而不是约定里（chapter6.md:302）。
function newTask(taskId: string, kind: string, callId: string | null, status: TaskStatus): void {
  tasks.set(taskId, { taskId, kind, callId, status, hist: [`t${tick}:${status}`] });
  console.log(`[rule-2] t${tick} 任务表: ${taskId}(${kind}) → ${status}；执行期间任务管理器持续保存未完成状态（chapter6.md:295）`);
  ruleHits["rule-2"]++;
}
function setTask(taskId: string, status: TaskStatus): void {
  const t = tasks.get(taskId);
  if (!t) throw new Error(`unknown task ${taskId}`);
  if ((t.status === "cancelled" || t.status === "failed") && status !== t.status)
    throw new Error(`非法迁移 ${taskId}: ${t.status}→${status}（终态，chapter6.md:302）`);
  const prev = t.status;
  t.status = status;
  const h = `t${tick}:${status}`;
  if (t.hist[t.hist.length - 1] !== h) t.hist.push(h);
  if (prev !== status) { console.log(`[rule-2] t${tick} 任务表: ${taskId} ${prev}→${status}`); ruleHits["rule-2"]++; }
}
function addTraj(rule: string, msg: TrajMsg): number {
  traj.push(msg);
  const i = traj.length - 1;
  const meta = [msg.calls ? `calls=[${msg.calls.join(", ")}]` : "", msg.callId ? `call_id=${msg.callId}` : "", msg.taskId ? `task_id=${msg.taskId}` : ""].filter(Boolean).join(" ");
  console.log(`[${rule}] t${tick} trajectory[${i}] += ${msg.role}${meta ? ` (${meta})` : ""}: ${msg.text.length > 100 ? msg.text.slice(0, 100) + "…" : msg.text}`);
  ruleHits[rule]++;
  return i;
}

// ---------- 工具（固定数据，时序由 due 决定） ----------
// 三个工具刻意代表三种"完成时序"：search_contacts 慢（6 tick）且无句柄、start_report 启动即完整操作
// （立即返回真实句柄，挂起的是任务而非调用，chapter6.md:306/308）、get_weather 快（1 tick）——
// 切换点补不补状态响应的差异全由 callOpen/due 两个字段表达。
const CONTACT = { name: "李梅", title: "采购总监", company: "客户A贸易有限公司", email: "li.mei@customer-a.example", phone: "+86-138-0000-0000" };
const WEATHER = { city: "北京", date: "明天", condition: "晴", temp: "8~17℃", wind: "西北风3级" };

// query_task 是任务句柄机制的另一半：按任务编号即时读任务表（chapter6.md:308/323），让模型能区分
// "已启动"与"已完成"——启动、进度查询、结果事件由同一编号串联。
function execCall(callId: string, name: string, args: string): void {
  if (name === "search_contacts") { // 6 tick 后才返回真实结果（chapter6.md:288/300）
    newTask("task-contacts", "contact_search", callId, "running");
    pendings.push({ callId, taskId: "task-contacts", due: tick + 6, viaEvent: false, callOpen: true, payload: JSON.stringify(CONTACT) });
  } else if (name === "start_report") { // 启动即完整操作、立即返回真实句柄（chapter6.md:306/308）——调用本身已完成，挂起的是任务而非调用
    newTask("task-report", "sales_report", callId, "running");
    addTraj("rule-2", { role: "tool", callId, taskId: "task-report", text: `立即返回真实任务句柄: ${JSON.stringify({ task_id: "task-report", status: "running", note: "完成时通过单独事件返回结果" })}` });
    pendings.push({ callId, taskId: "task-report", due: tick + 4, viaEvent: true, callOpen: false, payload: "销售报告生成完成：42 页，含 6 张图表" });
  } else if (name === "get_weather") {
    newTask("task-weather", "get_weather", callId, "running");
    pendings.push({ callId, taskId: "task-weather", due: tick + 1, viaEvent: false, callOpen: true, payload: JSON.stringify(WEATHER) });
  } else if (name === "query_task") { // 按任务编号即时查询（chapter6.md:308/323）
    const t = tasks.get(args);
    addTraj("rule-2", { role: "tool", callId, taskId: args, text: `query_task 立即返回: {"task_id":"${args}","status":"${t ? t.status : "unknown"}"}` });
  }
}

// ---------- 兼容层：延迟结果投递 / 队列提交（rule-3/4/5）/ 依赖检查 ----------
// deliverDue 与 commitQueue 是兼容层的心脏：前者把到期结果按"原调用是否已有状态响应"分两条归还路径
// （事件形式入队 vs 真实结果直接补到调用，chapter6.md:300/295），后者固定 rule-4→rule-3→rule-5 的提交次序。
// 到期即投递，同一次"结果到达"因铁律走向两条路径：viaEvent 或已获状态响应 → 改走适配器事件入队
// （call_id/task_id 随事件携带，配对关系保持，chapter6.md:300）；否则真实结果直接补到原调用并标 completed（rule-2）。
function deliverDue(): void {
  for (const p of pendings) {
    if (p.done || p.due !== tick) continue;
    p.done = true;
    if (p.viaEvent || statusResponded.has(p.callId)) { // 原调用已获状态响应/句柄工具 → 结果按适配器事件形式进入，配对关系保持（chapter6.md:300）
      const ev: Ev = { id: `e${++taskEvN}`, kind: "task_result", source: p.taskId === "task-contacts" ? "contact-adapter" : "report-adapter", callId: p.callId, taskId: p.taskId, text: p.payload };
      queue.push(ev);
      console.log(`[rule-5] t${tick} 延迟结果到达 → 事件入队 ${ev.id}(source=${ev.source}, call_id=${ev.callId}, task_id=${ev.taskId}): ${ev.text}`);
      ruleHits["rule-5"]++;
    } else { // 未获状态响应的普通调用 → 真实结果直接补到原调用（rule-2，chapter6.md:295）
      addTraj("rule-2", { role: "tool", callId: p.callId, taskId: p.taskId, text: `延迟结果到达(真实结果): ${p.payload}` });
      setTask(p.taskId, "completed");
    }
  }
}
// 提交次序固定：切换时先 rule-4（取消未完成生成、半截参数不作为可执行调用）再 rule-3（只给待完成调用补状态），
// 最后批次逐条入轨迹（rule-5）——次序颠倒会让状态响应指向已被取消的任务。给 call-1 补过状态响应后，
// 它的真实结果必须改走事件路径（配对关系保持，chapter6.md:300），否则同一调用会出现两个直接结果。
function commitQueue(): void {
  if (queue.length === 0) return;
  const batch = queue.splice(0);
  const steering = batch.some((e) => e.steering === true);
  if (steering) { // 切换任务：先整理中断（rule-4）→ 补状态响应（rule-3）→ 随后追加用户事件（chapter6.md:296/297）
    console.log(`[rule-4] t${tick} 整理中断后的消息（chapter6.md:297）: 取消未完成生成 task-gen-t2；半截 tool_call draft_email args='{"to": "客' 不作为可执行调用（不写入轨迹）；保留已完成消息与工具状态后提交新请求`);
    setTask("task-gen-t2", "cancelled");
    ruleHits["rule-4"]++;
    const open = pendings.filter((p) => p.callOpen && !p.done && !statusResponded.has(p.callId)); // 句柄工具（callOpen=false）的调用已用真实结果完成，只补待完成调用（chapter6.md:292/296）
    console.log(`[rule-3] t${tick} 状态响应插入点（chapter6.md:296）: 待完成调用 [${open.map((p) => `${p.callId}(${p.taskId})`).join("; ") || "无"}] → 补一条且仅一条状态响应，随后追加用户事件`);
    ruleHits["rule-3"]++;
    for (const p of open) {
      statusResponded.add(p.callId);
      addTraj("rule-3", { role: "tool", callId: p.callId, taskId: p.taskId, text: `状态响应(非最终结果): {"type":"status_response","task_id":"${p.taskId}","status":"running","message":"任务仍在后台运行，结果尚未产生"}` });
    }
  }
  for (const e of batch) {
    addTraj("rule-5", e.kind === "user"
      ? { role: "user", text: `${e.id} 用户事件: "${e.text}"` }
      : { role: "event", text: `${e.id} ${e.kind}(source=${e.source}): ${e.text}`, callId: e.callId, taskId: e.taskId });
    if (e.kind === "task_result" && e.taskId) setTask(e.taskId, "completed"); // 结果归属：按同一 task_id 归并（chapter6.md:323/355）
  }
  console.log(`[rule-5] t${tick} 周期结束统一提交（chapter6.md:298）: 批次 [${batch.map((b) => b.id).join(", ")}] 共 ${batch.length} 条${steering ? "（含切换：先 rule-4/rule-3 再追加用户事件）" : ""}`);
  ruleHits["rule-5"]++;
  unprocessed.push(...batch); // 留待下一次决策轮逐项处理（chapter6.md:312-321）
}
// 依赖检查在"产出交付物"前执行：depLog 记录每次检查结果供 [6] 自检引用——依赖未满足时草稿不发送、
// 任务标 waiting，而不是用半成品交付（chapter6.md:302）。
function checkDeps(taskId: string): boolean {
  const deps = DEPS[taskId] ?? [];
  const unmet = deps.filter((d) => tasks.get(d)!.status !== "completed");
  const ok = unmet.length === 0;
  console.log(`[依赖检查 chapter6.md:302] t${tick} 发送回复前: ${taskId} 依赖 [${deps.join(", ") || "无"}] → ${ok ? "满足，允许产出" : `未满足（${unmet.map((u) => `${u}=${tasks.get(u)!.status}`).join(", ")}）`}`);
  depLog.push(`t${tick}:${ok ? "通过" : "未通过"}`);
  return ok;
}

// ---------- 决策层：固定脚本分支表；--live 时 LLM 扮演，失败回退 ----------
// ROUNDS 的 key 是决策轮所在 tick（0/2/3/6）；其余 tick 无决策轮，只打印后台任务状态——"决策轮"=一次 assistant
// 响应，rule-1 在这里落地；depTask 标记该轮要过依赖检查的交付物。
const REPLY_T3 = `明天北京晴，气温 8~17℃，西北风 3 级，适合安排外出。进度同步：给合作方的邮件还在等联系人查询结果（task-contacts 后台运行中），依赖检查未满足，邮件草稿暂不产出——联系人结果一到我就继续。`;
const REPLY_T6 = `两个后台事件逐项确认：① 销售报告已完成（task-report，t4 结果事件按同一 task_id 归并）；② 联系人查询已完成（call-1/task-contacts，t6 以事件形式归并，调用与结果的配对关系保持）。依赖检查通过，邮件草稿如下：
──────── 邮件草稿（未自动发送）────────
收件人: li.mei@customer-a.example（客户A · 李梅 · 采购总监）
主题: 合作推进计划与下周会议安排
正文: 李梅总监您好：感谢前期的沟通，现将双方合作事项的推进计划整理成文，请审阅。如有需要调整之处欢迎回复批注；若方便，我们可以在下周安排一次简短会议当面交流。
──────── 草稿结束 ────────`;
const LIVE_SYS = `你是同步消息接口下的 Agent 决策模型。直接输出一个 JSON 对象，不要解释、不要 markdown：{"actions":["工具名",...],"reply":"给用户的说明"}。actions 只能从候选动作里选。`;
// 每轮 script 是默认决策文本（t6 含邮件草稿全文）；live.user 是 --live 模式下发给 LLM 的等价提问；
// need 列出该轮必须选中的候选动作——两种模式共享同一条时间线，对比的只是"决策者是谁"。
const ROUNDS: Record<number, RoundDef> = {
  0: {
    label: "轮1", input: `user e1「起草给合作方的邮件」；任务表: (空)`,
    script: `用户要起草给合作方的邮件——先查联系人（6 个时间片后返回），同时把销售报告放到后台（启动即完整操作，立即返回任务句柄），等联系人结果到达再继续起草。`,
    calls: [["search_contacts", "客户A"], ["start_report", "sales_report, 4 ticks"]],
    live: { user: `用户明确要求"给合作方"起草邮件，需要收件人邮箱，必须先查联系人；运行约定同时把销售报告转入后台。候选动作：search_contacts、start_report、reply_only。本轮选哪些动作？`, need: ["search_contacts", "start_report"] },
  },
  2: {
    label: "轮2", input: `tool call-1 状态响应(任务仍在后台运行) + user e2「等一下，先查明天的天气」；任务表: task-contacts=running, task-report=running, task-gen-t2=cancelled`,
    script: `联系人还没到；按用户要求切换优先级：先查明天天气（1 个时间片返回），并按任务编号即时查询后台报告进度。`,
    calls: [["get_weather", "北京"], ["query_task", "task-report"]],
    live: { user: `用户刚插入新要求「等一下，先查明天的天气」（联系人查询 call-1 已获状态响应，仍在后台运行）；后台报告可按 task_id 即时查询。候选动作：get_weather、query_task、reply_only。本轮选哪些动作？`, need: ["get_weather", "query_task"] },
  },
  3: {
    label: "轮2·续", input: `tool call-3 实际结果(天气)；任务表: task-contacts=running, task-report=running, task-weather=completed, task-email=waiting`,
    script: REPLY_T3, depTask: "task-email",
    live: { user: `get_weather 真实结果已到达：明天北京晴 8~17℃ 西北风3级；task-contacts 仍 running（邮件草稿依赖它）。生成对用户的回复（reply 字段）：先报天气，再说明草稿因依赖未满足而暂停。` },
  },
  6: {
    label: "轮3", input: `event e3(task-report 完成) + event e4(call-1/task-contacts 联系人结果)；任务表: 后台任务全部 completed, task-email=waiting`,
    script: REPLY_T6, depTask: "task-email",
    live: { user: `本批事件：① task-report 销售报告完成（t4 归并）；② call-1/task-contacts 联系人结果：李梅/li.mei@customer-a.example。依赖检查已通过。在 reply 字段逐项确认两事件并输出邮件草稿（收件人用联系人邮箱，注明未自动发送）。` },
  },
};
// LLM 输出解析宽松（容 markdown 包裹/前后杂讯）：解析失败返回 null，由 decide 回退脚本——
// 演示的确定性优先于模型的自由度，与 06-events 的 rule-fallback 同构。
function parseLooseJson(s: string): { actions?: unknown; reply?: unknown } | null {
  try { return JSON.parse(s); } catch { /* 继续尝试提取 */ }
  const m = s.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}
// chatLive 独立捕获一切网络/超时/解析异常并返回 null：--live 只是演示模式的可选增强，
// 任何失败都不能让 demo 崩溃——失败语义统一为"回退脚本分支"。
async function chatLive(user: string): Promise<string | null> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    const res = await fetch(`${BASE_URL}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY}` },
      body: JSON.stringify({ model: MODEL, stream: false, messages: [{ role: "system", content: LIVE_SYS }, { role: "user", content: user }] }),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const data = (await res.json()) as { choices?: { message?: { content?: string | null } }[] };
    const c = data.choices?.[0]?.message?.content;
    return typeof c === "string" && c.trim() ? c.trim() : null;
  } catch { return null; }
}
// need 白名单校验防"越界动作"：模型没选必需动作（或输出不可解析）就整轮回退脚本分支并标注
// [decision:script-fallback]——同一时间线在 --live 与脚本模式下机制行为完全一致，只有措辞不同。
async function decide(rd: RoundDef): Promise<{ tag: string; text: string }> {
  if (!LIVE || !rd.live) return { tag: "[decision:script]", text: rd.script };
  const raw = await chatLive(rd.live.user);
  const parsed = raw ? parseLooseJson(raw) : null;
  const actions = Array.isArray(parsed?.actions) ? (parsed.actions as unknown[]).filter((a): a is string => typeof a === "string") : [];
  const reply = typeof parsed?.reply === "string" ? parsed.reply.trim() : "";
  const need = rd.live.need;
  const ok = need ? need.every((n) => actions.includes(n)) : reply.length > 0;
  if (!ok) return { tag: "[decision:script-fallback]", text: rd.script };
  if (need) {
    const extra = actions.filter((a) => !need.includes(a));
    if (extra.length) console.log(`  （候选外动作已忽略: ${extra.join(", ")}）`);
  }
  return { tag: "[decision:live-llm]", text: reply || rd.script };
}
// 每轮次序：打印输入摘要 → 决策（脚本/LLM）→ 登记已处理集合 → 依赖检查 → rule-1 写轨迹/发起调用。
// calls 与文本一起原子入轨迹（完整调用原样保留调用标识，chapter6.md:294）——半截调用只在 rule-4 的
// 中断整理场景出现，且不写入轨迹。
async function runRound(rd: RoundDef): Promise<void> {
  console.log(`  ${rd.label} 决策所用输入摘要: ${rd.input}`);
  const { tag, text } = await decide(rd);
  console.log(`  ${tag} ${rd.label}: ${text.split("\n")[0]}`);
  usedReply[rd.label] = text;
  for (const e of unprocessed) processed.set(e.id, tick); // 记录已处理集合（chapter6.md:298/321）
  if (unprocessed.length) console.log(`  [rule-5] 已处理事件集合 += {${unprocessed.map((e) => `${e.id}@t${tick}`).join(", ")}}`);
  unprocessed = [];
  if (rd.depTask) {
    if (checkDeps(rd.depTask)) { setTask(rd.depTask, "completed"); console.log(`  → 依赖满足: ${rd.depTask} waiting→completed，产出交付物（全文见 [4]）`); }
    else console.log(`  → 依赖未满足: 邮件草稿不发送，任务表标记 ${rd.depTask}=waiting（chapter6.md:302）`);
  }
  if (rd.calls) {
    const cs = rd.calls;
    const ids = cs.map(() => `call-${++callN}`);
    addTraj("rule-1", { role: "assistant", text, calls: ids.map((id, i) => `${id} ${cs[i][0]}(${cs[i][1]})`) }); // 完整调用写入轨迹、保留调用标识（chapter6.md:294）
    cs.forEach(([n, a], i) => execCall(ids[i], n, a));
  } else {
    addTraj("rule-1", { role: "assistant", text }); // API 已完成的 assistant 消息写入轨迹（chapter6.md:294）
  }
}

// ---------- 逐 tick 主循环 ----------
// e2 带 steering 标记：它到达时主生成正在跑（task-gen-t2），commitQueue 据此触发切换整理——
// 这是 rule-3/rule-4 唯一的触发点；不带标记的常规事件只排队不切换。
const ARRIVALS: Record<number, { id: string; text: string; steering?: boolean }[]> = {
  0: [{ id: "e1", text: "起草给合作方的邮件" }],
  2: [{ id: "e2", text: "等一下，先查明天的天气", steering: true }],
};
// 主循环逐 tick 固定步序：到期投递 → 事件入队 → 统一提交 → 建/查任务 → 决策轮（若有）。
// tick 0/2 是用户事件注入点，t2 还额外模拟一次将被 e2 打断的未完成生成（rule-4 的处理对象）。
async function main(): Promise<void> {
  LIVE = process.argv.includes("--live");
  console.log(`[1] 场景：模型接口为同步消息格式，要求每个工具调用先配齐结果（chapter6.md:288）；接口允许状态响应类结果载荷（chapter6.md:296 的前提）。`);
  console.log(`    铁律（chapter6.md:292）：尽量保留正常调用与真实结果的配对，只在中途切换任务时补入状态响应——过早为每次调用填"仍在运行"会使轨迹充满未完成状态。`);
  console.log(`    兼容层五条规则（chapter6.md:294-298）：[rule-1] 记录完整调用 / [rule-2] 记录真实完成 / [rule-3] 切换时报告状态 / [rule-4] 整理中断后的消息 / [rule-5] 批量接收常规事件。`);
  console.log(`    运行模式: ${LIVE ? "--live：LLM 扮演每轮决策（不可达/越界 → 回退脚本分支并标注 [script-fallback]）" : "默认：决策=固定脚本分支表，不调 API"}\n`);
  console.log(`[2] 逐 tick 运行（t0–t6）`);
  for (tick = 0; tick <= 6; tick++) {
    console.log(`\n--- t${tick} ---`);
    if (tick === 2) { // 模拟：等待联系人期间 Harness 提交续写请求，模型开始生成（将被 e2 打断，成为 rule-4 的处理对象）
      newTask("task-gen-t2", "generation", null, "running");
      console.log(`(背景) 等待联系人期间，Harness 提交续写请求，模型开始生成——模拟的未完成生成 task-gen-t2`);
    }
    deliverDue();
    for (const a of ARRIVALS[tick] ?? []) {
      queue.push({ id: a.id, kind: "user", steering: a.steering, text: a.text });
      console.log(`[rule-5] t${tick} 常规事件入队 ${a.id}(user${a.steering ? "，steering/切换任务" : ""}): "${a.text}" → 当前周期结束统一提交（chapter6.md:298）`);
      ruleHits["rule-5"]++;
    }
    commitQueue();
    if (tick === 0) newTask("task-email", "draft_email", null, "waiting"); // 邮件起草任务：依赖联系人结果，创建即 waiting（chapter6.md:302 依赖检查；waiting 为依赖标记）
    const rd = ROUNDS[tick];
    if (rd) await runRound(rd);
    else {
      const run = [...tasks.values()].filter((t) => t.status === "running")
        .map((t) => `${t.taskId}(预计 t${pendings.find((p) => p.taskId === t.taskId)?.due ?? "?"} 返回)`);
      console.log(`(无决策轮：无事件、无轨迹追加；后台运行中: ${run.join(", ") || "无"})`);
    }
  }
  // 收尾四张表把结论落成可核对行：任务表（状态机+历史）、草稿全文、轨迹配对索引（#1 调用 / #3 状态响应 /
  // #10 事件归并三点可见）、自检清单——教学结论全部可以从这些行直接读出。
  console.log(`\n[3] 最终任务表（chapter6.md:302 状态机 running/completed/cancelled/failed；waiting 为规格场景的依赖标记）`);
  for (const t of tasks.values())
    console.log(`  ${t.taskId.padEnd(14)} kind=${t.kind.padEnd(15)} call_id=${(t.callId ?? "-").padEnd(7)} status=${t.status.padEnd(10)} 历史: ${t.hist.join(" → ")}`);
  console.log(`\n[4] 最终回复与邮件草稿`);
  for (const k of ["轮2·续", "轮3"]) for (const l of (usedReply[k] ?? "").split("\n")) console.log(`  ${l}`);
  console.log(`\n[5] 轨迹配对索引（调用↔结果配对保持，chapter6.md:300）`);
  traj.forEach((m, i) => console.log(`  #${i} ${m.role.padEnd(9)}${m.calls ? ` calls=[${m.calls.join(" ")}]` : ""}${m.callId ? ` call_id=${m.callId}` : ""}${m.taskId ? ` task_id=${m.taskId}` : ""} ${m.text.slice(0, 70)}`));
  console.log(`\n[6] 自检清单（对应规格 observable）`);
  const e4 = traj.find((m) => m.role === "event" && m.callId === "call-1");
  const e3 = traj.find((m) => m.role === "event" && m.taskId === "task-report");
  const iWx = traj.findIndex((m) => m.role === "tool" && m.callId === "call-3");
  const iCt = traj.findIndex((m) => m.role === "event" && m.callId === "call-1");
  const te = tasks.get("task-email")!;
  const qt = traj.find((m) => m.role === "tool" && m.text.includes("query_task"));
  const chk = (name: string, ok: boolean) => console.log(`  ${ok ? "✓" : "✗"} ${name}`);
  chk(`search_contacts 完整调用原样保留（rule-1），t6 补入真实结果——调用与结果配对保持`, traj.some((m) => m.calls?.some((c) => c.startsWith("call-1 search_contacts"))) && !!e4);
  chk(`切换点状态响应恰 1 条（statusResponded.size=${statusResponded.size}），没有为未完成调用反复填状态`, statusResponded.size === 1);
  chk(`天气回复（t3）先于联系人结果（t6）发出`, iWx >= 0 && iCt > iWx);
  chk(`联系人结果到达行携带 call_id+task_id（e4）`, !!e4 && e4.callId === "call-1" && e4.taskId === "task-contacts");
  chk(`task-email waiting→completed，发回复前依赖检查：${depLog.join("、")}`, te.status === "completed" && te.hist.includes("t0:waiting"));
  chk(`start_report 立即返回句柄、query_task(t2)=running、结果事件按同一 task_id 归并（e3）`, !!e3 && e3.taskId === "task-report" && !!qt && qt.text.includes('"status":"running"'));
  console.log(`  规则命中: ${JSON.stringify(ruleHits)}；已处理事件集合: ${[...processed].map(([k, v]) => `${k}@t${v}`).join(", ")}`);
  console.log(`\n[7] 对照（chapter6.md:343/345/349）：若接口支持原生异步（async:true + 回合中途引导），call-1 将挂起在接口侧、结果按原 call_id 归还，t2 无需补状态响应（[rule-3] 消失），用户"先查天气"经同一连接引导进入后续决策——同步兼容层只服务于现有模型与旧接口，模型升级后可逐步移除仅用于补齐消息配对的兼容逻辑。`);
  console.log(`\ndemo 完成`);
}
main().catch((e) => { console.error("demo 失败:", e); process.exit(1); });
