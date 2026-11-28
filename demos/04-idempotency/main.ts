/**
 * 04-idempotency —— 执行工具的幂等键、状态查询与取消语义
 * 对照：chapter4.md L429-441（L431 原子登记 / L433 Stripe 两约定 / L435 先查询 / L437 结果待确认 / L439 取消三态）、L333 提交后连接中断先查询
 * 运行：node main.ts（纯内存、零依赖、确定性；无 LLM 参与）
 */

const KEY_TTL_MS = 24 * 60 * 60 * 1000; // Stripe：键保存至少 24 小时后可清除（chapter4.md L433）

// ---------- 确定性模拟时钟（不用 Date.now / Math.random，保证重跑输出一致） ----------
class SimClock {
  private ms: number = Date.parse("2026-03-01T09:00:00Z");
  now(): number { return this.ms; }
  advanceHours(h: number): number { this.ms += h * 60 * 60 * 1000; return this.ms; }
}
function stamp(ms: number): string {
  return new Date(ms).toISOString().replace(".000Z", "Z");
}

// ---------- 参数哈希：键序无关的确定性 FNV-1a ----------
function fnv1a(s: string): string {
  let h = 0x811c9dc5 | 0;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, "0");
}
function paramsHash(p: OrderParams): string {
  return "ph_" + fnv1a(JSON.stringify(p, Object.keys(p).sort()));
}

// ---------- 类型 ----------
interface OrderParams { item: string; qty: number; address: string; }
type OrderState = "CREATED" | "PAID" | "SHIPPED";
interface Order { orderId: string; businessId: string; params: OrderParams; paramsHash: string; state: OrderState; createdAt: number; firstKey: string; createdByCall: string; }
interface KeyRecord { key: string; paramsHash: string; orderId: string; registeredAt: number; requests: string[]; }
interface TimelineEvent { t: number; key: string; event: string; detail: string; }
type ServerReply =
  | { ok: true; deduped: boolean; orderId: string; businessId: string; state: OrderState; callId: string; note: string }
  | { ok: false; error: string; callId: string; note: string };
type ClientView = ServerReply | { timeout: true; callId: string };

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

// ---------- OrderServer：幂等键原子登记 + 订单 + 按业务编号查询 ----------
class OrderServer {
  readonly orders = new Map<string, Order>();
  readonly keys = new Map<string, KeyRecord>(); // 幂等键登记表：key → {paramsHash, orderId, state...}
  readonly timeline: TimelineEvent[] = [];
  private byBusinessId = new Map<string, string>();
  private orderSeq = 0;
  private clock: SimClock;
  constructor(clock: SimClock) { this.clock = clock; }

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
    this.sweep(now);
    const hash = paramsHash(params);
    const rec = this.keys.get(key);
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
interface Submission {
  key: string; businessId: string; callIds: string[]; deduped: boolean; resent: boolean; order: Order | null; error: string | null; trace: string[];
  outcome: "delivered" | "confirmed-after-timeout" | "resent-after-timeout" | "rejected" | "mismatch-after-timeout";
}
class Client {
  readonly pending = new Map<string, { key: string; businessId: string; callId: string; since: number; state: string }>();
  readonly replayPolicy: "never" | "safe" = "safe";
  private callSeq = 0;
  private server: OrderServer; private net: FaultyNetwork; private clock: SimClock;
  constructor(server: OrderServer, net: FaultyNetwork, clock: SimClock) { this.server = server; this.net = net; this.clock = clock; }

  submitOrder(key: string, params: OrderParams, businessId: string): Submission {
    const trace: string[] = [];
    const callIds: string[] = [];
    const callId = `CALL-${++this.callSeq}`;
    callIds.push(callId);
    trace.push(`submit(key=${key}, businessId=${businessId})，请求标识 ${callId}`);
    const view = this.net.send(callId, () => this.server.submit(key, params, businessId, callId));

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
    if (found && found.firstKey === key) {
      this.pending.delete(key);
      trace.push(`query(${businessId}) 命中订单 ${found.orderId}（幂等键=${found.firstKey}，与本请求关联）→ 确认成立；已确认，未重发：服务端已建单，无需第二次请求`);
      return { key, businessId, callIds, outcome: "confirmed-after-timeout", deduped: false, resent: false, order: found, error: null, trace };
    }
    if (found) {
      trace.push(`query(${businessId}) 命中 ${found.orderId}，但绑定键=${found.firstKey} ≠ ${key} → 不重发，转人工核对`);
      return { key, businessId, callIds, outcome: "mismatch-after-timeout", deduped: false, resent: false, order: found, error: "business id bound to another key", trace };
    }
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
    if (!v2.ok) {
      trace.push(`重发被拒：${v2.error}（${v2.note}）`);
      return { key, businessId, callIds, outcome: "rejected", deduped: false, resent: true, order: null, error: v2.error, trace };
    }
    trace.push(`重发回执：${v2.deduped ? "deduped:true（复用原单）" : "新建"} ${v2.orderId}/${v2.businessId} 状态=${v2.state}`);
    return { key, businessId, callIds, outcome: "resent-after-timeout", deduped: v2.deduped, resent: true, order: this.server.query(v2.businessId), error: null, trace };
  }
}

// ---------- TaskBoard：取消三态（L439：停止等待 / 已经终止 / 外部操作已完成） ----------
type TaskPhase = "queued" | "running" | "external-done" | "removed" | "terminated";
interface Task { taskId: string; name: string; phase: TaskPhase; note: string; }
interface CancelVerdict { taskId: string; state: "停止等待" | "已经终止" | "外部操作已完成"; action: string; next: string; }
class TaskBoard {
  readonly tasks = new Map<string, Task>();
  private queue: string[] = [];
  addQueued(taskId: string, name: string): void { this.tasks.set(taskId, { taskId, name, phase: "queued", note: "在队列中等待" }); this.queue.push(taskId); }
  addRunning(taskId: string, name: string, note: string): void { this.tasks.set(taskId, { taskId, name, phase: "running", note }); }
  markExternalDone(taskId: string, name: string, note: string): void { this.tasks.set(taskId, { taskId, name, phase: "external-done", note }); }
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
  net.armReceiptLoss();

  const paramsA: OrderParams = { item: "机械键盘（订单A）", qty: 1, address: "北京市朝阳区建国路 88 号" };
  const paramsA2: OrderParams = { item: "机械键盘（订单A）", qty: 1, address: "上海市浦东新区世纪大道 66 号" };

  p(HR);
  p("[2] 第一幕：回执丢失 → 先查询再决定（不盲目重发）");
  p("    client.submitOrder(key=K1, businessId=BIZ-1001, 订单A/原地址)");
  const r1 = client.submitOrder("K1", paramsA, "BIZ-1001");
  traceLines(r1);
  p(`    客户端 pending 表：${client.pending.size === 0 ? "空（「结果待确认」项已闭环）" : [...client.pending.values()].map((x) => `${x.key}:${x.state}`).join("；")}`);
  judge(r1.outcome === "confirmed-after-timeout" && !r1.resent && server.orders.size === 1,
    `已确认，未重发（网络请求 ${r1.callIds.length} 次，重发=${r1.resent}）｜订单总数=${server.orders.size}`);

  p(HR);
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
  p("[5] 第四幕：取消三态（按任务所处阶段判定，而非取消请求本身，L439）");
  clock.advanceHours(2);
  server.transition("ORD-7001", "PAID");
  server.transition("ORD-7002", "SHIPPED");
  p(`    时钟 +2h → ${stamp(clock.now())}；ORD-7001 已支付，ORD-7002 已发货`);
  board.addQueued("T1", "为 BIZ-1001 补开发票");
  board.addRunning("T2", "本地对账脚本（进程运行中）", "CPU 12%、内存 380MB");
  board.markExternalDone("T3", "向物流商下发 ORD-7002 取件指令", "物流商已接单并安排取件");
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
  for (const o of [...server.orders.values()].sort((a, b) => a.orderId.localeCompare(b.orderId))) {
    p(`    ${o.orderId}｜${o.businessId}｜${o.state}｜创建键=${o.firstKey}｜${stamp(o.createdAt)}｜${o.params.item} @ ${o.params.address}`);
  }
  p(`    订单总数=${server.orders.size}：ORD-7001 由 K1 首建；ORD-7002 为键过期后同键重提产生的重复单`);

  p(HR);
  p("[7] 幂等键登记表时间线（含每次网络请求的调用 ID——追查哪一次超时、哪一次收到回执，L431）");
  for (const e of server.timeline) p(`    ${stamp(e.t)}  [${e.key}]  ${e.event}  ${e.detail}`);
  p(`    网络层丢回执记录：${net.lostReceipts.join("、") || "无"}`);
  p(`    登记表现状：${[...server.keys.values()].map((r) => `${r.key}→${r.orderId}（登记于 ${stamp(r.registeredAt)}，${r.requests.length} 次请求）`).join("；") || "空"}`);
  p(`    客户端 pending（结果待确认）：${client.pending.size === 0 ? "空——全部闭环" : [...client.pending.values()].map((x) => `${x.key}:${x.state}`).join("；")}`);
  p();
  p("demo 完成");
}
main();
