/**
 * 04-idempotency —— 执行工具的幂等键、状态查询与取消语义
 * 对照：chapter4.md L429-441（L431 原子登记 / L433 Stripe 两约定 / L435 先查询 / L437 结果待确认 / L439 取消三态）、L333 提交后连接中断先查询
 * 运行：node main.ts（纯内存、零依赖、确定性；无 LLM 参与）
 */
// 机制地图：[1] 模拟时钟与确定性哈希 → [2] 故障注入网络（服务端先生效、回执在途丢失）
// → [3] OrderServer（幂等键原子登记 / 同键去重 / 异参拒绝 / 过期清扫 / 按业务编号查询）
// → [4] Client（timeout → 先查询目标状态 → 确认不重发或同键重发）→ [5] TaskBoard 取消三态
// → [6] 四幕剧本逐项断言 + 订单台账与登记表时间线。

// Stripe 约定键保留至少 24h（L433）：保留期内同键重提会被去重或拒绝；过期清除后保护消失——
// KEY_TTL_MS 就是第三幕「重复下单」的开关，也是幂等键保护「有保质期」这一边界的具体化。
const KEY_TTL_MS = 24 * 60 * 60 * 1000; // Stripe：键保存至少 24 小时后可清除（chapter4.md L433）

// ---------- 确定性模拟时钟（不用 Date.now / Math.random，保证重跑输出一致） ----------
class SimClock {
  private ms: number = Date.parse("2026-03-01T09:00:00Z");
  now(): number { return this.ms; }
  advanceHours(h: number): number { this.ms += h * 60 * 60 * 1000; return this.ms; }
}
// 为什么不用 Date.now：剧本要演练「+25h 键过期」这类边界，真实时钟既慢又不可复现；
// 时间只由 advanceHours 推进，输出才能逐字节一致（README「重跑输出逐字节一致」）。
// stamp 统一输出格式（去掉毫秒 .000Z）：时间戳要进时间线与台账，格式稳定才可逐字重放。
function stamp(ms: number): string {
  return new Date(ms).toISOString().replace(".000Z", "Z");
}

// ---------- 参数哈希：键序无关的确定性 FNV-1a ----------
function fnv1a(s: string): string {
  let h = 0x811c9dc5 | 0;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, "0");
}
// paramsHash 对「键排序后的 JSON」计算：同一组参数换键序（不同客户端的序列化习惯）必须得到同一哈希，
// 否则同键异参判定会误伤——哈希只对参数内容敏感，不对参数书写方式敏感（Stripe 参数一致性约定，L433 的实现基础）。
function paramsHash(p: OrderParams): string {
  return "ph_" + fnv1a(JSON.stringify(p, Object.keys(p).sort()));
}

// ---------- 类型 ----------
// Order.state 只列业务真实阶段（CREATED/PAID/SHIPPED）；KeyRecord 是幂等键登记表的一行：
// key → {参数哈希, 订单号, 登记时间, 命中过的请求列表}——去重、异参拒绝、过期清扫全靠这一行。
interface OrderParams { item: string; qty: number; address: string; }
type OrderState = "CREATED" | "PAID" | "SHIPPED";
interface Order { orderId: string; businessId: string; params: OrderParams; paramsHash: string; state: OrderState; createdAt: number; firstKey: string; createdByCall: string; }
interface KeyRecord { key: string; paramsHash: string; orderId: string; registeredAt: number; requests: string[]; }
interface TimelineEvent { t: number; key: string; event: string; detail: string; }
// ServerReply 的 error 字段给调用方读、note 字段给人读：两种读者分开放，语义不混。
type ServerReply =
  | { ok: true; deduped: boolean; orderId: string; businessId: string; state: OrderState; callId: string; note: string }
  | { ok: false; error: string; callId: string; note: string };
type ClientView = ServerReply | { timeout: true; callId: string };
// ClientView 把「回执没到」建模成显式状态而不是异常：timeout 在类型上就区别于任何服务端答复——
// 客户端凭「未收到回执」推不出服务端状态（L333），这正是后续「先查询再决定」分岔的入口。

// ---------- 网络层：故障注入（服务端已生效、回执在途中丢失） ----------
class FaultyNetwork {
  private armedReceiptLoss = 0;
  readonly lostReceipts: string[] = [];
  armReceiptLoss(): void { this.armedReceiptLoss++; }
  /** 请求先送达服务端并生效（op 执行完毕），再决定回执是否送达客户端。 */
  send(callId: string, op: () => ServerReply): ClientView {
    const reply = op();
    if (this.armedReceiptLoss > 0) { this.armedReceiptLoss--; this.lostReceipts.push(callId); return { timeout: true, callId }; }
    return reply;
  }
}
// 故障模型刻意选「服务端先生效、再丢回执」：这是幂等问题的难点所在——超时后客户端无法凭本地信息
// 区分「没执行」与「执行了没收到」，只能查询（README：要观察 never 路径需把故障模型改成「请求未达」）。

// ---------- OrderServer：幂等键原子登记 + 订单 + 按业务编号查询 ----------
class OrderServer {
  readonly orders = new Map<string, Order>();
  readonly keys = new Map<string, KeyRecord>(); // 幂等键登记表：key → {paramsHash, orderId, state...}
  readonly timeline: TimelineEvent[] = [];
  private byBusinessId = new Map<string, string>();
  private orderSeq = 0;
  private clock: SimClock;
  constructor(clock: SimClock) { this.clock = clock; }

  // 时间线是登记表的审计日志：事件带时间戳与调用 ID，第 [7] 段整段打印供回放。
  private log(key: string, event: string, detail: string): void {
    this.timeline.push({ t: this.clock.now(), key, event, detail });
  }
  /** 过期键清扫（惰性，随下次请求触发）：保留 ≥24h 的键清除，此后同键重提视为新请求（L433）。 */
  private sweep(now: number): void {
    for (const rec of [...this.keys.values()]) {
      if (now - rec.registeredAt >= KEY_TTL_MS) {
        this.keys.delete(rec.key);
        this.log(rec.key, "EXPIRED_CLEARED", `键保留 ${((now - rec.registeredAt) / 3600000).toFixed(0)}h ≥ 24h，清除；此后同键重提将被当成新请求`);
      }
    }
  }
  /**
   * 原子登记并去重（L431）。内存单线程下本同步方法体即原子区；
   * 真实系统用唯一约束/事务实现同等原子性，以兜住并发请求（L435）。
   */
  submit(key: string, params: OrderParams, businessId: string, callId: string): ServerReply {
    const now = this.clock.now();
    // 惰性清扫先行：过期键的清除靠「下一次请求」顺路触发，没有后台定时器——
    // 这正是第三幕里 EXPIRED_CLEARED 与重新 REGISTERED 发生在同一时刻的原因。
    this.sweep(now);
    const hash = paramsHash(params);
    const rec = this.keys.get(key);
    // 登记表三查即幂等键的语义边界：同键异参 → 拒绝（Stripe 参数一致性，L433）；
    // 同键同参 → 去重复用原单（L431）；无键 → 登记+建单。判定顺序有讲究：
    // 参数一致性先于去重，防止拿错参数的请求「搭便车」取回原单。
    if (rec) {
      rec.requests.push(callId);
      if (rec.paramsHash !== hash) {
        this.log(key, "REJECTED_PARAMS", `${callId} 参数哈希 ${hash} ≠ 登记值 ${rec.paramsHash} → 拒绝（Stripe：同键异参报错，L433）`);
        return { ok: false, callId, error: "idempotency key was used with different parameters", note: `键 ${key} 已绑定参数 ${rec.paramsHash}（订单 ${rec.orderId}），与本次 ${hash} 不一致` };
      }
      const o = this.orders.get(rec.orderId);
      if (!o) return { ok: false, callId, error: "registered order missing", note: "登记表指向的订单不存在（demo 不应出现）" };
      this.log(key, "REPLAY_DEDUPED", `${callId} 同键同参 → 复用 ${o.orderId}，不建新单（该键第 ${rec.requests.length} 次请求）`);
      return { ok: true, deduped: true, orderId: o.orderId, businessId: o.businessId, state: o.state, callId, note: "命中登记表，返回原单" };
    }
    // 登记表无此键：登记 + 建单。业务编号已被占用时商家另发新号——重复单由此获得自己的编号。
    const n = ++this.orderSeq;
    const taken = this.byBusinessId.get(businessId);
    const biz = taken ? `BIZ-${1000 + n}` : businessId;
    const order: Order = { orderId: `ORD-${7000 + n}`, businessId: biz, params, paramsHash: hash, state: "CREATED", createdAt: now, firstKey: key, createdByCall: callId };
    this.orders.set(order.orderId, order);
    this.byBusinessId.set(order.businessId, order.orderId);
    this.keys.set(key, { key, paramsHash: hash, orderId: order.orderId, registeredAt: now, requests: [callId] });
    this.log(key, "REGISTERED", `${callId} 原子登记 key→{params:${hash}, order:${order.orderId}} 并建单${taken ? `（传入业务编号 ${businessId} 已被 ${taken} 占用，另发 ${biz}）` : ""}`);
    return { ok: true, deduped: false, orderId: order.orderId, businessId: biz, state: order.state, callId, note: "新键登记并建单" };
  }
  /** 按业务编号查询订单当前状态（L435：重试前先查询目标状态）。 */
  query(businessId: string): Order | null {
    const id = this.byBusinessId.get(businessId);
    return id ? (this.orders.get(id) ?? null) : null;
  }
  /** 推进订单状态（演示台账用）。 */
  transition(orderId: string, to: OrderState): void {
    const o = this.orders.get(orderId);
    if (o) { o.state = to; this.log(o.firstKey, "ORDER_STATE", `${orderId} → ${to}`); }
  }
}

// ---------- Client：timeout → 先查询目标状态，再决定是否重发（L333/L435/L437） ----------
// Submission.outcome 是五态判定的词汇表：delivered / confirmed-after-timeout / resent-after-timeout /
// rejected / mismatch-after-timeout——每一幕的「判定」行都归结为这五个词之一，避免用散文描述结果。
interface Submission {
  key: string; businessId: string; callIds: string[]; deduped: boolean; resent: boolean; order: Order | null; error: string | null; trace: string[];
  outcome: "delivered" | "confirmed-after-timeout" | "resent-after-timeout" | "rejected" | "mismatch-after-timeout";
}
class Client {
  readonly pending = new Map<string, { key: string; businessId: string; callId: string; since: number; state: string }>();
  // "safe" 不是客户端单方面宣称的安全：前提是服务端有幂等键去重兜底（L435）——两者配合才允许重发；
  // 改成 "never" 走保守路径（本 demo 默认剧本中不可达，原因见 README「观察什么」首条的故障模型说明）。
  readonly replayPolicy: "never" | "safe" = "safe";
  private callSeq = 0;
  private server: OrderServer; private net: FaultyNetwork; private clock: SimClock;
  constructor(server: OrderServer, net: FaultyNetwork, clock: SimClock) { this.server = server; this.net = net; this.clock = clock; }

  submitOrder(key: string, params: OrderParams, businessId: string): Submission {
    // trace 是本笔提交的逐步轨迹：第一幕打印的「· submit(...)」「· query(...)」行都来自这里——
    // 过程记录与判定结论分开，客户端侧也能逐步复盘。
    const trace: string[] = [];
    const callIds: string[] = [];
    const callId = `CALL-${++this.callSeq}`;
    callIds.push(callId);
    trace.push(`submit(key=${key}, businessId=${businessId})，请求标识 ${callId}`);
    // 每次网络请求有独立调用 ID（L431）：时间线里 CALL-1 超时、CALL-2 去重、CALL-3 被拒、CALL-4 重发回执……
    // 逐条可追查是「可审计」的最小形态——哪一次丢了回执、哪一次建的单，都能按 ID 对账。
    const view = this.net.send(callId, () => this.server.submit(key, params, businessId, callId));

    // 分岔一：直接收到回执——正常路径；pending 表的登记与删除发生在同一同步方法体内（README 已说明该观察边界）。
    if (!("timeout" in view)) { // 直接收到回执
      this.pending.delete(key);
      if (!view.ok) { trace.push(`收到拒绝：${view.error}（${view.note}）`);
        return { key, businessId, callIds, outcome: "rejected", deduped: false, resent: false, order: null, error: view.error, trace }; }
      trace.push(`收到回执：${view.deduped ? "deduped:true（命中登记表，复用原单）" : "新建"} ${view.orderId}/${view.businessId} 状态=${view.state}`);
      return { key, businessId, callIds, outcome: "delivered", deduped: view.deduped, resent: false, order: this.server.query(view.businessId), error: null, trace };
    }

    // timeout：凭“未收到回执”推不出服务端是否已写入（L333）→ 记为「结果待确认」并保存请求标识（L437）
    trace.push(`timeout（回执丢失）：无法推断服务端是否已写入 → 记为「结果待确认」，保存请求标识 ${callId}`);
    this.pending.set(key, { key, businessId, callId, since: this.clock.now(), state: "结果待确认" });
    // 重试策略：先查询目标状态（L435）
    const found = this.server.query(businessId);
    // 分岔二：查询命中且登记键与本请求一致 → 确认成立、不重发。「回执丢失 ≠ 失败」的正面解法：
    // 目标状态（订单已建、键与本请求关联）比任何本地猜测都可靠（L333「先查询当前状态再决定是否重试」）。
    if (found && found.firstKey === key) {
      this.pending.delete(key);
      trace.push(`query(${businessId}) 命中订单 ${found.orderId}（幂等键=${found.firstKey}，与本请求关联）→ 确认成立；已确认，未重发：服务端已建单，无需第二次请求`);
      return { key, businessId, callIds, outcome: "confirmed-after-timeout", deduped: false, resent: false, order: found, error: null, trace };
    }
    // 分岔三：命中但登记键不匹配 → 业务编号已被别的请求绑定，本键的同键重发已无意义，转人工。
    if (found) {
      trace.push(`query(${businessId}) 命中 ${found.orderId}，但绑定键=${found.firstKey} ≠ ${key} → 不重发，转人工核对`);
      return { key, businessId, callIds, outcome: "mismatch-after-timeout", deduped: false, resent: false, order: found, error: "business id bound to another key", trace };
    }
    // 分岔四（查询未命中才到达）：never 策略宁可保持「结果待确认」也不重发；safe 策略才走分岔五。
    if (this.replayPolicy !== "safe") { trace.push("replayPolicy=never：不重发，保持「结果待确认」，继续查询/转人工");
      return { key, businessId, callIds, outcome: "resent-after-timeout", deduped: false, resent: false, order: null, error: "policy forbids resend", trace }; }
    // 查不到 → 带同键同参重发；幂等键保证服务端最多建一单（L431）
    const callId2 = `CALL-${++this.callSeq}`;
    callIds.push(callId2);
    trace.push(`query(${businessId}) 未命中 → 带同键同参重发（请求标识 ${callId2}）`);
    const v2 = this.net.send(callId2, () => this.server.submit(key, params, businessId, callId2));
    this.pending.delete(key);
    if ("timeout" in v2) { trace.push(`再次 timeout（${callId2}）→ 保持「结果待确认」，继续查询/转人工`);
      return { key, businessId, callIds, outcome: "resent-after-timeout", deduped: false, resent: true, order: null, error: "timeout again", trace }; }
    // 重发也可能被拒（例如键已被异参占用）：拒绝同样是「收到了回执」，如实转交即可。
    if (!v2.ok) {
      trace.push(`重发被拒：${v2.error}（${v2.note}）`);
      return { key, businessId, callIds, outcome: "rejected", deduped: false, resent: true, order: null, error: v2.error, trace };
    }
    trace.push(`重发回执：${v2.deduped ? "deduped:true（复用原单）" : "新建"} ${v2.orderId}/${v2.businessId} 状态=${v2.state}`);
    return { key, businessId, callIds, outcome: "resent-after-timeout", deduped: v2.deduped, resent: true, order: this.server.query(v2.businessId), error: null, trace };
  }
}

// ---------- TaskBoard：取消三态（L439：停止等待 / 已经终止 / 外部操作已完成） ----------
// 取消三态的判定依据是「任务此刻在哪个阶段」，而不是取消请求本身（L439）：
// queued → 停止等待；running → 已经终止；external-done → 外部操作已完成（只能核对/补偿）。
// cancel 的返回是三元组：判定（state）+ 已做动作（action）+ 后续（next）——让主 Agent 能直接接住下一步。
type TaskPhase = "queued" | "running" | "external-done" | "removed" | "terminated";
interface Task { taskId: string; name: string; phase: TaskPhase; note: string; }
interface CancelVerdict { taskId: string; state: "停止等待" | "已经终止" | "外部操作已完成"; action: string; next: string; }
class TaskBoard {
  readonly tasks = new Map<string, Task>();
  private queue: string[] = [];
  addQueued(taskId: string, name: string): void { this.tasks.set(taskId, { taskId, name, phase: "queued", note: "在队列中等待" }); this.queue.push(taskId); }
  addRunning(taskId: string, name: string, note: string): void { this.tasks.set(taskId, { taskId, name, phase: "running", note }); }
  markExternalDone(taskId: string, name: string, note: string): void { this.tasks.set(taskId, { taskId, name, phase: "external-done", note }); }
  // cancel 不抛错、不假装成功：三种阶段各返回一行「判定+动作+后续」，未登记的任务返回 null。
  cancel(taskId: string): CancelVerdict | null {
    const t = this.tasks.get(taskId);
    if (!t) return null;
    if (t.phase === "queued") {
      this.queue = this.queue.filter((id) => id !== taskId);
      t.phase = "removed";
      return { taskId, state: "停止等待", action: "已从队列移除", next: "任务尚未开始，无外部效果，无需补偿" };
    }
    if (t.phase === "running") {
      t.phase = "terminated";
      return { taskId, state: "已经终止", action: "已终止并回收（终止进程、回收内存与句柄）", next: "本地副作用已止，半成品作废" };
    }
    // external-done：外部系统已接收请求 → 查询它是否支持取消、撤销或补偿（L439）
    return { taskId, state: "外部操作已完成", action: "外部操作已完成，需核对/补偿", next: "查询物流商是否支持撤销或补偿，人工对账" };
  }
}

// ---------- 输出辅助 ----------
const HR = "─".repeat(74);
function p(s = ""): void { console.log(s); }
// judge 是每幕的断言行：✅/❌ + 判定文本——期望结果写死在断言里，跑偏会被看见。
function judge(ok: boolean, text: string): void { p(`    判定 ${ok ? "✅" : "❌"} ${text}`); }
function traceLines(sub: Submission): void { for (const line of sub.trace) p(`      · ${line}`); }

// ---------- 剧本：四幕 ----------
function main(): void {
  const clock = new SimClock();
  const net = new FaultyNetwork();
  const server = new OrderServer(clock);
  const client = new Client(server, net, clock);
  const board = new TaskBoard();

  p("04-idempotency —— 执行工具的幂等键、状态查询与取消语义（纯内存演示，无 LLM）");
  p(`对照：chapter4.md L429-441（L431 原子登记 / L433 Stripe 两约定 / L435 先查询 / L437 结果待确认 / L439 取消三态）、L333`);
  p(HR);
  p("[1] 场景准备");
  p(`    模拟时钟起点 ${stamp(clock.now())}；幂等键保留期 24h；客户端恢复策略 replayPolicy="safe"（重发仅在同键同参且有服务端去重兜底时安全）`);
  p("    故障注入：网络层吞掉下一次 submit 的回执（服务端已生效，客户端 timeout）");
  // 故障注入点：只吞「下一次」submit 的回执——精确命中第一幕，不干扰后面三幕。
  net.armReceiptLoss();

  // paramsA2 只改地址：第二幕用它演示「同键异参被拒」——参数一致性的粒度是全部参数，改任何一个字段都算异参。
  const paramsA: OrderParams = { item: "机械键盘（订单A）", qty: 1, address: "北京市朝阳区建国路 88 号" };
  const paramsA2: OrderParams = { item: "机械键盘（订单A）", qty: 1, address: "上海市浦东新区世纪大道 66 号" };

  p(HR);
  // 第一幕要证的命题：回执丢失后不盲目重发，先按业务编号查询即可确认「已写入」——
  // 网络请求 1 次、重发=false、订单总数=1；「timeout ≠ 失败」，先记「结果待确认」（L333/L437）。
  p("[2] 第一幕：回执丢失 → 先查询再决定（不盲目重发）");
  p("    client.submitOrder(key=K1, businessId=BIZ-1001, 订单A/原地址)");
  const r1 = client.submitOrder("K1", paramsA, "BIZ-1001");
  traceLines(r1);
  p(`    客户端 pending 表：${client.pending.size === 0 ? "空（「结果待确认」项已闭环）" : [...client.pending.values()].map((x) => `${x.key}:${x.state}`).join("；")}`);
  judge(r1.outcome === "confirmed-after-timeout" && !r1.resent && server.orders.size === 1,
    `已确认，未重发（网络请求 ${r1.callIds.length} 次，重发=${r1.resent}）｜订单总数=${server.orders.size}`);

  p(HR);
  // 第二幕两次提交共用键 K1：同参 → 去重复用（订单总数不变）；异参 → 拒绝（Stripe 参数一致性，L433）。
  p("[3] 第二幕：同键重发——同参数去重、异参数拒绝（Stripe 约定之一：参数一致性，L433）");
  p("    client.submitOrder(key=K1, 同参数, businessId=BIZ-1001)");
  const r2 = client.submitOrder("K1", paramsA, "BIZ-1001");
  traceLines(r2);
  judge(r2.deduped && server.orders.size === 1, `同键同参 → deduped:${r2.deduped}，复用 ${r2.order?.orderId}｜订单总数仍=${server.orders.size}`);
  p("    client.submitOrder(key=K1, 改地址（收件人搬家）, businessId=BIZ-1001)");
  const r3 = client.submitOrder("K1", paramsA2, "BIZ-1001");
  traceLines(r3);
  judge(r3.outcome === "rejected" && r3.error === "idempotency key was used with different parameters" && server.orders.size === 1,
    `同键异参 → 被拒："${r3.error}"｜订单总数仍=${server.orders.size}`);

  p(HR);
  // 第三幕与第一幕互为对照：同一客户端、同一键，唯一差别是登记表里键还在不在——
  // 键被惰性清扫（25h ≥ 24h 保留期）后，服务端不再报错，重复单只能靠事后凭业务编号核对显形（L433）。
  p("[4] 第三幕：键过期——+25h 后旧键重提被视为新请求（Stripe 约定之二：保留期限，L433）");
  clock.advanceHours(25);
  p(`    时钟 +25h → ${stamp(clock.now())}；K1 登记于 ${stamp(server.keys.get("K1")?.registeredAt ?? 0)}，已超保留期，随下一次请求清除`);
  p("    隔天恢复任务的助手，未先凭业务编号核对，直接用旧键 K1 重提订单A/原参数：");
  const r4 = client.submitOrder("K1", paramsA, "BIZ-1001");
  traceLines(r4);
  const original = server.query("BIZ-1001");
  p(`    核对原业务编号：query(BIZ-1001) → ${original ? `${original.orderId}（原单仍在，未变）` : "无"}；新单 ${r4.order?.orderId}/${r4.order?.businessId} 与之并存 = 重复下单`);
  judge(server.orders.size === 2 && r4.order?.orderId === "ORD-7002" && !r4.deduped,
    `键过期后同键重提被当成新请求，订单总数=${server.orders.size}｜告警：旧键清除后重提视为新请求：应先凭业务编号核对`);

  p(HR);
  // 第四幕的三行取消结果对应三种任务阶段：队列中 / 本地进程运行中 / 外部效果已发生——
  // 同一个 cancel 调用，答案由「世界此刻的状态」给出，取消语义无法脱离阶段单独定义（L439）。
  p("[5] 第四幕：取消三态（按任务所处阶段判定，而非取消请求本身，L439）");
  clock.advanceHours(2);
  // 先推进订单状态再取消：让第四幕三种阶段（队列中/本地运行/外部已完成）在订单台账上都有据可查。
  server.transition("ORD-7001", "PAID");
  server.transition("ORD-7002", "SHIPPED");
  p(`    时钟 +2h → ${stamp(clock.now())}；ORD-7001 已支付，ORD-7002 已发货`);
  board.addQueued("T1", "为 BIZ-1001 补开发票");
  board.addRunning("T2", "本地对账脚本（进程运行中）", "CPU 12%、内存 380MB");
  board.markExternalDone("T3", "向物流商下发 ORD-7002 取件指令", "物流商已接单并安排取件");
  // 三个任务在三个阶段同时在场：T1 队列中、T2 本地运行中、T3 外部已接单——同一个 cancel 各得各的答案。
  const cancels = [board.cancel("T1"), board.cancel("T2"), board.cancel("T3")];
  for (const c of cancels) {
    if (!c) continue;
    const name = board.tasks.get(c.taskId)?.name ?? "";
    p(`    cancel(${c.taskId}「${name}」) → 「${c.state}」：${c.action}；后续：${c.next}`);
  }
  judge(cancels[0]?.state === "停止等待" && cancels[1]?.state === "已经终止" && cancels[2]?.state === "外部操作已完成",
    "取消三态各一行：停止等待（已从队列移除）/ 已经终止（已终止并回收）/ 外部操作已完成（需核对/补偿）");

  p(HR);
  p("[6] 订单台账（OrderServer.orders）");
  // 台账按订单号排序打印：两条订单并存是第三幕「重复下单」的物证——ORD-7001 原单未变，ORD-7002 是新单。
  for (const o of [...server.orders.values()].sort((a, b) => a.orderId.localeCompare(b.orderId))) {
    p(`    ${o.orderId}｜${o.businessId}｜${o.state}｜创建键=${o.firstKey}｜${stamp(o.createdAt)}｜${o.params.item} @ ${o.params.address}`);
  }
  p(`    订单总数=${server.orders.size}：ORD-7001 由 K1 首建；ORD-7002 为键过期后同键重提产生的重复单`);

  p(HR);
  // 登记表时间线是全部四幕的审计底稿：REGISTERED / REPLAY_DEDUPED / REJECTED_PARAMS / EXPIRED_CLEARED /
  // ORDER_STATE 各事件带时间戳与调用 ID——幂等机制的每一步都可回放核对（L431 的调用 ID 追查）。
  p("[7] 幂等键登记表时间线（含每次网络请求的调用 ID——追查哪一次超时、哪一次收到回执，L431）");
  for (const e of server.timeline) p(`    ${stamp(e.t)}  [${e.key}]  ${e.event}  ${e.detail}`);
  p(`    网络层丢回执记录：${net.lostReceipts.join("、") || "无"}`);
  // 现状三项各归其位：登记表只剩 K2（K1 已过期清除）、pending 空（全部闭环）、丢回执记录 CALL-1。
  p(`    登记表现状：${[...server.keys.values()].map((r) => `${r.key}→${r.orderId}（登记于 ${stamp(r.registeredAt)}，${r.requests.length} 次请求）`).join("；") || "空"}`);
  p(`    客户端 pending（结果待确认）：${client.pending.size === 0 ? "空——全部闭环" : [...client.pending.values()].map((x) => `${x.key}:${x.state}`).join("；")}`);
  p();
  p("demo 完成");
}
main();
