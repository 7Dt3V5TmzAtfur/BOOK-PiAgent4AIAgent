// 06-recovery —— 三种进度分离与三类崩溃故障（机制本体：单文件 TypeScript，仅 Node 内置模块；全程确定性，不调用 LLM）。
// 对应 ai-agent-book/book/chapter6.md：§接入层·确认时机与进度分离 L184/L188-196（先写日志后确认；三种进度表；outbox
// 发送前记发送意图+幂等键、收到渠道回执再标记完成；重放只影响分派进度 L196）；§从邮件事件建立基本循环 L257-284
// （回执铁律 L259；三类故障 L275-277；验收标准 L279；本地文件模拟 SQS/邮箱 L281）；§可靠处理异步任务 L355（延迟
// tool.result 携带原 call_id 归属任务）。崩溃 = 进程内 CrashError；重启 = 重新加载状态文件 + 从日志重放。运行：node main.ts
//
// 机制地图：[1] 初始化 6 个状态文件 → [2] F1 重复投递（去重键挡下、仍 2xx，此段无崩溃）→ [3] F2 确认前崩溃
// （可见性超时重读、去重键挡下后这一刻才删消息=确认来源）→ [4]-[6] F3 回执前崩溃与重启核实（email 查记录 /
// app 幂等键 / sms 待人工）→ [7] 结果归属（call_id 跨崩溃映射）→ [8] 三种进度最终快照 → [9] 重放只重建分派进度
// （文件 hash 对比）。三个故障各配一行 chapter6.md:279 的验收行。
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

// ---------- 类型（三种进度各一份状态文件，chapter6.md:190-194） ----------
// 六个状态文件各有归属：log=接入日志（只增不改，重放的唯一输入）、queue=来源进度（适配器维护）、
// dispatch=分派进度（路由维护）、tasks=任务状态+outbox（运行时维护）、sent/chan=渠道侧模拟件——
// 三种进度分离（chapter6.md:190-194）落成三个文件，任何一种进度丢失/损坏都不会牵连另外两种。
interface Source { type: string; sender: string; verified: boolean }
interface Envelope { id: string; source: Source; dedupe_key: string; thread: string; kind: string; correlation: string[]; content: string; reply: Record<string, string> | null; occurred_at: string }
// LogRec 的 event/note 双轨：event 记信封（重放的输入），note 记去重挡下/回执核实等运行时判定（审计流水）；
// QMsg/Queue 把 SQS 语义字段化（status/visible_at/handle=可见性超时三要素）；OutboxE.receipt_status 走
// pending → sent_awaiting_receipt → confirmed|needs_human，这条状态线就是"发出但无回执"的可恢复窗口；
// SentRec/Channel 是渠道侧模拟件（email 已发送记录可查 / app 幂等键表可挡 / sms 只有计数）。
interface LogRec { seq: number; kind: "event" | "note"; at: number; envelope?: Envelope; note?: string; [k: string]: unknown }
interface QMsg { message_id: string; group: string; body: string; status: string; visible_at: number; deliver_count: number; handle: string | null }
interface Queue { visibility_timeout_ms: number; messages: QMsg[] }
interface Dispatch { dispatched: Record<string, { task_id: string; at: number }> }
interface PendingCall { call_id: string; tool: string; args: string }
interface Task { id: string; thread: string; correlation: string[]; status: string; notes: string[]; pending_calls: PendingCall[] }
interface OutboxE { outbox_id: string; task_id: string; channel: string; target: string; intent: string; idem_key: string; receipt_status: string; sent_ref: string | null; receipt: string | null }
interface Tasks { tasks: Record<string, Task>; outbox: OutboxE[] }
interface Channel { app_idem: Record<string, string>; sms_sent_count: number }
interface SentRec { message_id: string; idem_key: string; to: string; subject: string; sent_at: string }
// 崩溃以进程内异常注入（chapter6.md:281 由父进程在指定位置终止子进程的等价物）：crash() 只在 F2/F3 的两个
// 确定性崩溃点被调用，异常被 main 捕获打印后继续走"重启"路径——演示可控、可复现，不依赖真子进程。
class CrashError extends Error {}
const crash = (point: string): never => { throw new CrashError(point); };

// ---------- 定位与状态文件（本地文件模拟 SQS/邮箱，chapter6.md:281） ----------
const DEMO_DIR = import.meta.dirname;
const STATE = join(DEMO_DIR, "sandbox", "state");
const F = { log: join(STATE, "ingress_log.jsonl"), queue: join(STATE, "queue_state.json"), dispatch: join(STATE, "dispatch_state.json"), tasks: join(STATE, "task_state.json"), sent: join(STATE, "sent_log.jsonl"), chan: join(STATE, "channel_state.json") };
// ---------- 逻辑时钟（iso 输出固定时区 +08:00，无真实等待） ----------
// now 只被 tick() 推进：可见性超时、崩溃后等待都用逻辑毫秒——输出确定且无需真实等待；iso() 把 now 映射为
// 固定时区时间戳，occurred_at 单调递增，迟到判定（比较 occurred_at）才有意义。
let now = 0;
const tick = (ms: number): void => { now += ms; };
const iso = (): string => {
  const t = Date.UTC(2026, 10, 23, 6, 0, 0) + now; // 2026-11-23 14:00:00+08:00 起步
  const ms = t % 1000, p = (n: number, w = 2): string => String(n).padStart(w, "0");
  return `${new Date(t + 8 * 3600e3).toISOString().slice(0, 19)}${ms ? `.${p(ms * 1000, 6)}` : ""}+08:00`; // 加 +08h 后取 UTC 串
};
// ---------- 文件层 ----------
// 读写原语只有整体读、整体写与追加三种：没有"原地改写 JSONL 中间某行"的操作——「只增不改」
// （chapter6.md:186）在文件层就成立；digest 供 [9] 用 hash 证明重放不触碰另外两种进度。
const readJson = <T>(path: string, fallback: T): T => existsSync(path) ? (JSON.parse(readFileSync(path, "utf-8")) as T) : fallback;
const writeJson = (path: string, value: unknown): void => writeFileSync(path, JSON.stringify(value, null, 1) + "\n", "utf-8");
const appendLine = (path: string, rec: unknown): void => appendFileSync(path, JSON.stringify(rec) + "\n", "utf-8");
const readLines = <T>(path: string): T[] => existsSync(path) ? readFileSync(path, "utf-8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as T) : [];
const digest = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex").slice(0, 10);
// ---------- 接入日志（只增不改）与去重（chapter6.md:184/186） ----------
// ingest 是唯一的写事件入口：同 dedupe_key 已存在则不写——「每个事件至少进日志一次」（chapter6.md:184）由
// 先写后确认的次序保证，"至多进一次"由去重键保证；note() 与事件同住一条日志但 kind 不同，
// 重放只认 event，判定流水（dedupe_blocked/reread_blocked 等）不参与重建。
const logRecords = (): LogRec[] => readLines<LogRec>(F.log);
const logEvents = (): LogRec[] => logRecords().filter((r) => r.kind === "event");
const logSeq = (): number => logRecords().length + 1;
const envCount = (dedupeKey: string): number => logEvents().filter((r) => r.envelope?.dedupe_key === dedupeKey).length;
const notesNamed = (name: string): LogRec[] => logRecords().filter((r) => r.note === name);
const note = (rec: Record<string, unknown>): void => appendLine(F.log, { seq: logSeq(), kind: "note", at: now, ...rec });
/** 适配器写接入日志；同 dedupe_key 已存在则不写——重投的那一次由去重键挡掉（chapter6.md:184）。 */
function ingest(env: Envelope): boolean {
  if (envCount(env.dedupe_key)) return false;
  appendLine(F.log, { seq: logSeq(), kind: "event", at: now, envelope: env });
  return true;
}
// ---------- 来源进度：SQS 模拟，可见性超时/接收句柄/消息组顺序（chapter6.md:281） ----------
// sqsReceive 换新句柄并起算可见性超时：F2 的「确认前崩溃 → 超时重读 → 第 2 次投递」全靠这三行语义；
// sqsDelete 才是确认来源（chapter6.md:184）——不删，超时后就可能被再取一次，重复面由去重键吸收。
const loadQueue = (): Queue => readJson(F.queue, { visibility_timeout_ms: 30000, messages: [] });
const saveQueue = (q: Queue): void => writeJson(F.queue, q);
const sqsDelete = (q: Queue, m: QMsg): void => { m.status = "deleted"; m.handle = null; saveQueue(q); };
/** 读取：可见且未删除的消息转为在途，换新接收句柄，起算可见性超时。 */
function sqsReceive(q: Queue): QMsg[] {
  const got: QMsg[] = q.messages.filter((m) => m.status !== "deleted" && now >= m.visible_at);
  for (const m of got) { m.deliver_count += 1; m.handle = `rh#${m.message_id}#${m.deliver_count}`; m.status = "inflight"; m.visible_at = now + q.visibility_timeout_ms; }
  saveQueue(q);
  return got;
}
// ---------- 分派进度（路由维护）与任务状态（运行时维护），chapter6.md:193-194 ----------
// routeEvent 把同一事件只分派给一个任务（分派进度=事件→任务映射，可完全由日志重建）；replay 只重建这个映射、
// 不触碰来源进度与任务状态——「重放只影响分派进度」（chapter6.md:196），[9] 用文件 hash 验证这一承诺。
const loadDispatch = (): Dispatch => readJson(F.dispatch, { dispatched: {} });
const saveDispatch = (d: Dispatch): void => writeJson(F.dispatch, d);
const loadTasks = (): Tasks => readJson(F.tasks, { tasks: {}, outbox: [] });
const saveTasks = (t: Tasks): void => writeJson(F.tasks, t);
// loadQdt 一次取回三种进度：main 各阶段的解构 [q, disp, ts] 把三种进度分开持握——分派进度可随时清掉重放，
// 任务状态与来源进度绝不被顺手改写（三种进度的维护者边界落到类型上）。
const loadQdt = (): [Queue, Dispatch, Tasks] => [loadQueue(), loadDispatch(), loadTasks()];
const logAt = (eventId: string): number => logEvents().find((r) => r.envelope?.id === eventId)?.at ?? now;
/** 路由：分派进度 = 日志中的事件已交给哪些任务；同一事件只分派一次。 */
function routeEvent(env: Envelope, disp: Dispatch, ts: Tasks): string {
  const hit = disp.dispatched[env.id]; if (hit) return hit.task_id;
  const exist = Object.values(ts.tasks).find((t) => t.thread === env.thread);
  const tid = exist ? exist.id : `T-${Object.keys(ts.tasks).length + 1}`;
  if (!exist) ts.tasks[tid] = { id: tid, thread: env.thread, correlation: env.correlation, status: "running", notes: [], pending_calls: [] };
  disp.dispatched[env.id] = { task_id: tid, at: logAt(env.id) };
  return tid;
}
/** 重放：只重建分派进度（chapter6.md:196），来源进度与任务状态不动；已入日志未分派的列为待分派。 */
// 重放输入只有日志里的 event 记录：任务存在则补映射，不存在则列为待分派（F2 里 evt_q1 就是靠这个被
// 运行时补分派的）——"从日志能重建什么"决定"敢清什么"，这是三种进度分离的全部收益。
function replay(disp: Dispatch, ts: Tasks): [number, string[]] {
  disp.dispatched = {};
  const pending: string[] = [];
  for (const r of logEvents()) {
    const t = Object.values(ts.tasks).find((x) => x.thread === r.envelope!.thread);
    if (t) disp.dispatched[r.envelope!.id] = { task_id: t.id, at: r.at };
    else pending.push(r.envelope!.id);
  }
  saveDispatch(disp);
  return [Object.keys(disp.dispatched).length, pending];
}
/** 同进程“重启” = 重新加载全部状态文件 + 从接入日志重放（规格指定，不依赖真实子进程）。 */
function restart(label: string): [Queue, Dispatch, Tasks] {
  const [q, disp, ts] = loadQdt();
  const [rebuilt, pending] = replay(disp, ts);
  console.log(`  ↻ 重启(${label})：重新加载 6 个状态文件；从接入日志重放 → 分派进度重建 ${rebuilt} 条${pending.length ? `，另有 ${pending.length} 条已入日志但未分派：${pending.join(",")} → 运行时补分派` : "，待分派 0 条"}`);
  console.log("    （重放只影响分派进度，chapter6.md:196；来源进度与任务状态未被重放改动）");
  return [q, disp, ts];
}
// ---------- 运行时：outbox 规矩（chapter6.md:196/259）与确定性任务处理 ----------
// channelSend 按渠道能力分三路：email 写可查的已发送记录、app_chat 记幂等键表、sms 两样都没有——
// 渠道恢复能力递减（chapter6.md:277/281）是 F3 三种结局的数据基础；发出后、回执记录前的空窗即崩溃窗口。
/** 真正发出；发出后、渠道回执记录前是崩溃窗口（chapter6.md:277）。 */
function channelSend(e: OutboxE): void {
  e.receipt_status = "sent_awaiting_receipt";
  if (e.channel === "email") {
    e.sent_ref = `smtp-${String(readLines<SentRec>(F.sent).length + 1).padStart(4, "0")}`;
    appendLine(F.sent, { message_id: e.sent_ref, idem_key: e.idem_key, to: e.target, subject: e.intent, sent_at: iso() });
  } else if (e.channel === "app_chat") { // App：渠道记幂等键表
    const c = readJson<Channel>(F.chan, { app_idem: {}, sms_sent_count: 0 }); c.app_idem[e.idem_key] = e.sent_ref = `app_msg_${Object.keys(c.app_idem).length + 1}`; writeJson(F.chan, c);
  } else { // sms：无幂等键、无已发送记录可查（chapter6.md:281）
    const c = readJson<Channel>(F.chan, { app_idem: {}, sms_sent_count: 0 }); c.sms_sent_count += 1; e.sent_ref = null; writeJson(F.chan, c);
  }
}
/** outbox：发送前先记发送意图+幂等键，发出后等渠道回执再标记完成（chapter6.md:196）。 */
// 三步次序不可换：意图+幂等键先落盘（pending）→ 才允许真发送（sent_awaiting_receipt）→ 回执来了才 confirmed。
// 中间任何一步崩溃，重启都能凭已落盘的意图核实（chapter6.md:259 回执铁律——先核实实际状态，再决定是否重发）。
function reply(ts: Tasks, tid: string, channel: string, target: string, intent: string, idemKey: string): void {
  const e: OutboxE = { outbox_id: `ob-${ts.outbox.length + 1}`, task_id: tid, channel, target, intent, idem_key: idemKey, receipt_status: "pending", sent_ref: null, receipt: null };
  ts.outbox.push(e); ts.tasks[tid]!.status = "awaiting_receipt";
  channelSend(e);
  saveTasks(ts);
}
/** 运行时处理（确定性脚本代替模型决策；本 demo 无 LLM）。 */
// 五种事件五种命运：状态型只记轨迹（chapter6.md:173 无回复路径）；e/a/s 三条走 reply() 的 outbox 规矩；
// evt_c1 发起延迟工具调用并把 call_id 登记进任务状态——登记先于等待落盘，崩溃后结果才能归属（chapter6.md:355）。
function processTask(tid: string, env: Envelope, disp: Dispatch, ts: Tasks): void {
  const t = ts.tasks[tid]!;
  switch (env.id) {
    case "evt_w1": t.notes.push("支付回调：退款成功（状态型事件，仅记轨迹；无回复路径，chapter6.md:173）"); t.status = "done"; break;
    case "evt_q1": t.notes.push("SQS 事件：订单已退款（状态型事件，记轨迹）"); t.status = "done"; break;
    case "evt_e1": reply(ts, tid, "email", "customer@example.com", "退款进度：order:12345 已完成（邮件通知）", "refund:order:12345:notify:email:v1"); break;
    case "evt_a1": reply(ts, tid, "app_chat", "app:conv:88", "退款进度：order:12345 已完成（App 对话通知）", "refund:order:12345:notify:app:v1"); break;
    case "evt_s1": reply(ts, tid, "sms", "+86138****0000", "退款进度：order:12345 已完成（短信通知）", "refund:order:12345:notify:sms:v1"); break;
    case "evt_c1": t.pending_calls.push({ call_id: "call_77", tool: "query_refund_status", args: "order:12345" }); t.status = "waiting_tool"; t.notes.push("发起延迟工具调用 query_refund_status(call_77)，等结果到达再决策"); break;
  }
  saveTasks(ts); saveDispatch(disp);
}
/** 重启后核对回执：先核实渠道实际状态，再决定是否重发（chapter6.md:259/277）。 */
// 核实优先于重发：能查记录就查（email）、有幂等键就让渠道挡（app_chat）、两样都没有宁可待人工也不盲发（sms）。
// 已确认（confirmed）的 outbox 项直接跳过——不重发已确认的回复，这正是"回执核实"与"盲目重发"的分界线。
function reconcile(ts: Tasks): void {
  for (const e of ts.outbox) {
    if (e.receipt_status !== "sent_awaiting_receipt") continue;
    const t = ts.tasks[e.task_id]!;
    if (e.channel === "email") {
      const hit = readLines<SentRec>(F.sent).find((s) => s.idem_key === e.idem_key);
      if (hit) e.receipt = `查已发送记录 sent_log 核实：${hit.message_id} 已发出 → 不重发`;
      else { channelSend(e); e.receipt = "已发送记录中查无此信 → 核实确未发出，补发并记录"; }
      e.receipt_status = "confirmed"; t.status = "done";
      t.notes.push("重启后查 sent_log 核实回执，未重发（chapter6.md:259/277）");
      note({ note: "receipt_verified", outbox_id: e.outbox_id, channel: "email", action: e.receipt });
    } else if (e.channel === "app_chat") {
      const orig = readJson<Channel>(F.chan, { app_idem: {}, sms_sent_count: 0 }).app_idem[e.idem_key];
      if (orig) e.receipt = `携幂等键 ${e.idem_key} 重发尝试 → 渠道幂等键命中原消息 ${orig} → 未产生新发送`;
      else { channelSend(e); e.receipt = "渠道无此幂等键 → 核实确未发出，重发成功"; }
      e.receipt_status = "confirmed"; t.status = "done";
      t.notes.push("重启后携幂等键重发尝试，被渠道幂等键挡住（chapter6.md:277）");
      note({ note: "receipt_verified", outbox_id: e.outbox_id, channel: "app_chat", action: e.receipt });
    } else { // sms：两样都没有 → 宁可待人工也不盲目重发
      e.receipt_status = "needs_human"; t.status = "needs_human";
      e.receipt = "短信渠道：无幂等键、无法查询已发送 → 无法核实是否已发出，标待人工确认（不盲目重发）";
      t.notes.push("回复标待人工确认：sms 渠道无幂等键、无可查的已发送记录（chapter6.md:277）");
      note({ note: "needs_human_flagged", outbox_id: e.outbox_id, channel: "sms", action: e.receipt });
    }
  }
  saveTasks(ts);
}
/** 结果归属：延迟 tool.result 携带原 call_id → 映射到对应任务，数据到达后继续决策（chapter6.md:355）。 */
function deliverToolResult(ts: Tasks, callId: string, result: string): string | null {
  for (const t of Object.values(ts.tasks)) {
    if (!t.pending_calls.some((c) => c.call_id === callId)) continue;
    t.pending_calls = t.pending_calls.filter((c) => c.call_id !== callId);
    t.status = "done"; t.notes.push(`tool.result(${callId})=${result} → 数据到达，决策继续：退款状态 completed，对账通过，任务完成`);
    saveTasks(ts);
    return t.id;
  }
  return null;
}
/** 三种进度快照（chapter6.md:190-194），各一行、注明维护者。 */
// 快照是教学进度条：崩溃前后各打一次——哪种进度被哪种故障改动（来源进度见句柄更换、分派进度见重放、
// 任务状态见 needs_human）一目了然。
function snapshot(q: Queue, disp: Dispatch, ts: Tasks, title: string): void {
  const msgs = q.messages.map((m) => `${m.message_id}:${m.status}(投递${m.deliver_count}次)`).join(" ") || "空";
  const inflight = q.messages.filter((m) => m.status === "inflight").map((m) => m.handle).join(",") || "无";
  const [confirmed, human] = ["confirmed", "needs_human"].map((s) => ts.outbox.filter((e) => e.receipt_status === s).length);
  console.log(`  [快照·${title}] 来源进度(适配器维护): SQS 消息 ${msgs}；在途句柄 ${inflight}`);
  console.log(`  [快照·${title}] 分派进度(路由维护): ${Object.keys(disp.dispatched).length} 条事件已分派`);
  console.log(`  [快照·${title}] 任务状态(运行时维护): ${Object.keys(ts.tasks).length} 个任务, outbox ${ts.outbox.length} 条（回执已确认 ${confirmed} / 待人工 ${human}）`);
}

// 主流程按 F1→F2→F3→归属→快照→重放推进；每次运行先清空 6 个状态文件（可反复重跑）；三个故障各配一行
// chapter6.md:279 要求的验收行，✓/✗ 由真实落盘状态计算而非硬编码。
function main(): void {
  mkdirSync(STATE, { recursive: true });
  for (const p of Object.values(F)) if (existsSync(p)) rmSync(p);
  console.log("[1] 初始化本地文件模拟（chapter6.md:281）：ingress_log.jsonl(只增不改) + queue_state.json(SQS：可见性超时/接收句柄/消息组顺序) "
    + "+ dispatch_state.json(分派进度) + task_state.json(任务表+outbox) + sent_log.jsonl(邮件已发送记录) + channel_state.json(App 幂等键/短信计数)；逻辑时钟推进、无随机、无 API；崩溃=进程内 CrashError，重启=重载文件+从日志重放");
  // 逻辑时钟起步：各故障段之间 tick(10) 推进，occurred_at 随之单调递增（迟到判定依赖这个单调性）。
  tick(1000);
  // ---------- F1 重复投递（chapter6.md:275） ----------
  console.log("\n[2] F1 重复投递（chapter6.md:275）：webhook 端点以同一投递 ID 收到两次请求（此故障无崩溃点，F2/F3 才注入 CrashError）");
  snapshot(...loadQdt(), "F1 前");
  // F1 不注入崩溃：去重发生在接入层，第 2 次投递被挡后运行时根本看不到重复——对照 F2 的"重复进日志、运行时兜底"。
  const delivery = "whv_9f2c", key1 = "webhook:delivery:whv_9f2c";
  const webhookEnv = (content: string): Envelope => ({ id: "evt_w1", source: { type: "webhook", sender: "pay-service", verified: true }, dedupe_key: key1, thread: "pay:order:12345", kind: "state", correlation: ["order:12345"], content, reply: null, occurred_at: iso() });
  tick(10);
  ingest(webhookEnv("支付回调：退款成功（第 1 次投递）"));
  console.log("  第 1 次投递 delivery=whv_9f2c → 去重键未命中 → 写入日志事件 evt_w1 → 返回 2xx（先写日志后确认，chapter6.md:184）");
  tick(10);
  if (!ingest(webhookEnv("支付回调：退款成功（第 2 次投递，同一投递 ID）"))) note({ note: "dedupe_blocked", delivery_id: delivery, attempt: 2, dedupe_key: key1, detail: "重复投递被去重键挡下；仍返回 2xx，避免对端无限重试" });
  console.log("  第 2 次投递 delivery=whv_9f2c → 去重键命中 → 不写事件、记录 dedupe_blocked → 仍返回 2xx");
  const envW1 = webhookEnv("支付回调：退款成功");
  const [, disp2, ts2] = loadQdt();
  processTask(routeEvent(envW1, disp2, ts2), envW1, disp2, ts2);
  const n1 = envCount(key1);
  console.log(`  [F1 验收·chapter6.md:279] 哪次投递被去重：第 2 次投递 ${delivery} 被去重键 ${key1} 挡下；日志中该投递的事件数=${n1}（应为 1）→ ${n1 === 1 && notesNamed("dedupe_blocked").length === 1 ? "✓" : "✗"}`);
  // ---------- F2 确认前崩溃（chapter6.md:276） ----------
  console.log("\n[3] F2 确认前崩溃（chapter6.md:276）：适配器写入日志后、删除 SQS 消息前被终止");
  const [q3, disp3, ts3] = loadQdt();
  // m_1 先入队再被读取：deliver_count/handle 的变化就是来源进度的可见形态（快照行打印投递次数）；
  // "消息组 g-order-12345"字段化 chapter6.md:281 要求保留的 SQS 语义。
  q3.messages.push({ message_id: "m_1", group: "g-order-12345", body: "订单已退款 order:12345", status: "available", visible_at: 0, deliver_count: 0, handle: null });
  saveQueue(q3);
  snapshot(q3, disp3, ts3, "F2 崩溃前");
  tick(10);
  const m1 = sqsReceive(q3)[0]!;
  console.log(`  SQS 读取：message_id=m_1（消息组 ${m1.group}）句柄 ${m1.handle} 第 ${m1.deliver_count} 次投递；可见性超时 ${q3.visibility_timeout_ms}ms（模拟队列保留可见性超时/接收句柄/消息组顺序，chapter6.md:281）`);
  const envQ1: Envelope = { id: "evt_q1", source: { type: "sqs", sender: "queue:sqs-demo.fifo", verified: true }, dedupe_key: "sqs:msg:m_1", thread: "queue:order:12345", kind: "state", correlation: ["order:12345"], content: "订单已退款", reply: null, occurred_at: iso() };
  // 第 1 次投递只写日志、不删消息——崩溃点正好落在「已写日志、未确认来源」的窗口（chapter6.md:276）：
  // 这是先写日志后确认（chapter6.md:184）换来的安全位置，重复面被去重键吸收，不会重复处理。
  ingest(envQ1);
  console.log("  适配器：去重键 sqs:msg:m_1 未命中 → 写入日志事件 evt_q1");
  try { crash("F2 crashpoint：接入日志已写(evt_q1)、SQS 消息 m_1 未删除（来源未确认）——进程终止"); }
  catch (err) { console.log(`  !! CrashError： ${(err as Error).message}`); }
  // 等待时长=可见性超时+1s：保证重启后 m_1 一定重新可见——"超时内未删除就会被再取一次"（chapter6.md:184）
  // 是 SQS 侧对"未确认"的处罚，也是 F2 重复面的来源。
  const wait = q3.visibility_timeout_ms + 1000;
  tick(wait);
  console.log(`  逻辑时钟推进 ${wait}ms → 可见性超时已过，m_1 重新可见（超时内未删除会被再取一次，chapter6.md:184）`);
  const [q3b, disp3b, ts3b] = restart("F2");
  const m1b = sqsReceive(q3b)[0]!;
  console.log(`  SQS 再次读取：m_1 第 ${m1b.deliver_count} 次投递，新接收句柄 ${m1b.handle}（旧句柄 ${m1.handle} 已随崩溃失效）`);
  if (!ingest(envQ1)) note({ note: "reread_blocked", message_id: "m_1", attempt: m1b.deliver_count, dedupe_key: "sqs:msg:m_1", detail: "确认前崩溃导致重新读取；去重键挡下，不重复写事件" });
  console.log("  适配器：去重键 sqs:msg:m_1 命中（evt_q1 已在日志）→ 记录 reread_blocked → 删除消息（这一刻才确认来源）");
  sqsDelete(q3b, m1b);
  processTask(routeEvent(envQ1, disp3b, ts3b), envQ1, disp3b, ts3b);
  const n2 = envCount("sqs:msg:m_1");
  console.log(`  [F2 验收·chapter6.md:279] 哪条消息被重新读取：m_1 因确认前崩溃重新可见被再次读取（第 2 次、句柄更换），去重键挡下 → 日志中该消息的事件数=${n2}（应为 1）→ ${n2 === 1 && notesNamed("reread_blocked").length === 1 && m1b.status === "deleted" && m1b.deliver_count === 2 ? "✓" : "✗"}`);
  // ---------- F3 场景准备（chapter6.md:281） ----------
  console.log("\n[4] F3 场景准备（chapter6.md:281）：三个回复任务各占一个渠道（email 查已发送记录 / app_chat 幂等键 / sms 两样都没有）"
    + "+ 一个等待延迟工具结果的任务");
  const [q4, disp4, ts4] = loadQdt();
  const spec: Array<[string, Source, string, string, string, Record<string, string> | null]> = [
    ["evt_e1", { type: "email", sender: "customer@example.com", verified: true }, "email:msg:e-1029", "email:conv:42", "邮件：我的退款到哪一步了？", { via: "email", target: "customer@example.com" }],
    ["evt_a1", { type: "app_chat", sender: "user:u_5521", verified: true }, "app:msg:msg_1029", "app:conv:88", "App 消息：退款什么时候到账？", { via: "app_chat", target: "app:conv:88" }],
    ["evt_s1", { type: "sms", sender: "+86138****0000", verified: true }, "sms:msg:s-77", "sms:conv:+86138****0000", "短信：退款进度查询", { via: "sms", target: "+86138****0000" }],
    ["evt_c1", { type: "webhook", sender: "audit-service", verified: true }, "webhook:delivery:whv_77aa", "audit:order:12345", "对账请求：核对 order:12345 最终退款状态", null],
  ];
  // 四个事件对应四种延迟形态：email/app/sms 三条回复任务（渠道能力递减）+ 一条对账任务（等延迟工具结果）——
  // 同一轮崩溃之后各自的恢复路径互不相同。
  for (const [eid, src, key, thread, content, rep] of spec) {
    const env: Envelope = { id: eid, source: src, dedupe_key: key, thread, kind: "message", correlation: ["order:12345"], content, reply: rep, occurred_at: iso() };
    ingest(env);
    processTask(routeEvent(env, disp4, ts4), env, disp4, ts4);
    tick(10);
  }
  snapshot(q4, disp4, ts4, "F3 崩溃前");
  // 崩溃前打印 outbox 快照：三条都已 sent_awaiting_receipt、渠道侧各有各的记录形态——这就是崩溃窗口里
  // "已发出、未确认"的落盘证据（回执未记录，但发送意图+幂等键+发送引用都已落盘）。
  const ob = (id: string): OutboxE => ts4.outbox.find((e) => e.outbox_id === id)!;
  console.log(`  此刻 outbox：ob-1[email]=${ob("ob-1").receipt_status}(sent_ref=${ob("ob-1").sent_ref}) / ob-2[app_chat]=${ob("ob-2").receipt_status}(sent_ref=${ob("ob-2").sent_ref}) / ob-3[sms]=${ob("ob-3").receipt_status}(渠道不记) ；短信已发计数=${readJson<Channel>(F.chan, { app_idem: {}, sms_sent_count: 0 }).sms_sent_count}`);
  // ---------- F3 回执前崩溃（chapter6.md:277） ----------
  console.log("\n[5] F3 回执前崩溃（chapter6.md:277）：运行时发出回复后、记录回执前被终止 → 重启重放");
  try { crash(`F3 crashpoint：三条回复已发出（email=${ob("ob-1").sent_ref} / app_chat=${ob("ob-2").sent_ref} / sms 第 1 条）、渠道回执未记录——进程终止`); }
  catch (err) { console.log(`  !! CrashError： ${(err as Error).message}`); }
  // F3 的重启只取任务状态（ts5）：三种进度里只有任务状态装着 outbox 与 pending_calls，回执核实不碰另外两种。
  tick(5000);
  const [, , ts5] = restart("F3");
  console.log("\n[6] F3 恢复：对 sent_awaiting_receipt 的 outbox 逐条核实——先核实渠道实际状态，再决定是否重发（chapter6.md:259）");
  reconcile(ts5);
  for (const e of ts5.outbox) console.log(`  outbox ${e.outbox_id} [${e.channel}] → ${e.receipt_status}；${e.receipt}`);
  // 验收条件逐项对应三种渠道的恢复能力：email 查到已发送即不重发（sent_log 同幂等键 1 封）、
  // app 渠道幂等表未新增、sms 计数未增长——"未重发"是结论而不是断言，全部由渠道侧落盘数据推出。
  const sent = readLines<SentRec>(F.sent);
  const chan = readJson<Channel>(F.chan, { app_idem: {}, sms_sent_count: 0 });
  const email = ts5.outbox.find((e) => e.channel === "email")!;
  const app = ts5.outbox.find((e) => e.channel === "app_chat")!;
  const sms = ts5.outbox.find((e) => e.channel === "sms")!;
  const f3 = email.receipt_status === "confirmed" && sent.filter((s) => s.idem_key === email.idem_key).length === 1
    && app.receipt_status === "confirmed" && Object.keys(chan.app_idem).length === 1 && app.sent_ref === chan.app_idem[app.idem_key]
    && sms.receipt_status === "needs_human" && chan.sms_sent_count === 1;
  console.log(`  [F3 验收·chapter6.md:279] 哪封回复经过核实后没有重发或标待人工确认：email 查 sent_log 核实后不重发（sent_log 中该信仍 1 封）✓；`
    + `app_chat 幂等键挡住（渠道幂等表未新增、原消息 ${app.sent_ref} 未变）✓；sms 两样都没有 → 标待人工确认，`
    + `渠道侧已发送计数仍=${chan.sms_sent_count} 证明未重发 → ${f3 ? "✓" : "✗"}`);
  // 崩溃前登记的 pending_calls 已随任务状态落盘：重放不改动任务状态，所以 call_77 的归属映射跨崩溃存活
  // （chapter6.md:355——数据到达后继续决策，而不是重新发起调用）。
  console.log("\n[7] 结果归属（chapter6.md:355）：延迟 tool.result 携带原 call_id → 映射到对应任务，数据到达后继续决策");
  const tid77 = deliverToolResult(ts5, "call_77", "refund_status=completed");
  const t4 = tid77 ? ts5.tasks[tid77] : undefined;
  console.log(`  延迟结果 tool.result{call_id: call_77, refund_status: completed} → 按任务状态里崩溃前已落盘的调用登记归属到 ${tid77}`
    + `（重放不改动任务状态，故映射不丢）→ 决策继续：对账通过，任务完成 → ${tid77 !== null && t4 !== undefined && t4.pending_calls.length === 0 && t4.status === "done" ? "✓" : "✗"}`);
  console.log("\n[8] 三种进度最终快照（chapter6.md:190-194）");
  const [q8, disp8, ts8] = loadQdt();
  snapshot(q8, disp8, ts8, "最终");
  for (const t of Object.values(ts8.tasks).sort((a, b) => (a.id < b.id ? -1 : 1))) console.log(`    ${t.id} [${t.thread}] ${t.status} | ${t.notes.join("；")}`);
  // 重放演示的对照设计：先记两个"不许变"的文件 hash 与分派进度原文，清空 → 重放 → 逐项比对——
  // 分派进度可完全由日志重建，所以敢于清掉重放（chapter6.md:190-196）；这就是"分离"买来的恢复自由。
  console.log("\n[9] 重放演示（chapter6.md:196）：清空分派进度（模拟其丢失）→ 从日志重放 → 只影响分派进度");
  const hq = digest(F.queue), ht = digest(F.tasks);
  const before = readFileSync(F.dispatch, "utf-8");
  const d9 = loadDispatch(); d9.dispatched = {}; saveDispatch(d9);
  const [, disp9, ts9] = loadQdt();
  const [rebuilt, pending] = replay(disp9, ts9);
  console.log(`  重放前 hash(queue_state.json)=${hq} hash(task_state.json)=${ht}`);
  console.log(`  重放后 hash(queue_state.json)=${digest(F.queue)} hash(task_state.json)=${digest(F.tasks)} → 来源进度与任务状态字节不变 ${digest(F.queue) === hq && digest(F.tasks) === ht ? "✓" : "✗"}；`
    + `分派进度重建 ${rebuilt} 条、待分派 ${pending.length} 条，与重放前内容一致 ${readFileSync(F.dispatch, "utf-8") === before ? "✓" : "✗"}`);
  console.log("\ndemo 完成");
}

main();
