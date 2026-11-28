// 06-ingress —— 接入层统一信封 demo（机制本体：单文件 TypeScript，仅 Node 内置模块，`node main.ts` 直接运行）
// 对应 ai-agent-book/book/chapter6.md §接入层：多种来源，一种事件（L133-214）：dedupe_key 三种语义（L171：客户端消息 ID /
// 投递 ID·分区与位点 / 业务幂等键）；线程内顺序承诺、迟到旧状态靠 occurred_at 识别（L178）；关联走 correlation 不改写线程（L180）；
// 先写接入日志、后确认来源（L184）；接入日志只增不改（L186）。运行：node main.ts [A|B] 缺省跑两档对比；确定性 demo，不调用 LLM
//
// 机制地图：[1] 构建接入层（DEDUPE_CONFIG 去重键声明 + 四个适配器）→ [2] config-A 重放 7 条原始消息
// （webhook/kafka 用业务幂等键，Kafka 事件在接入时被挡下）→ [3] config-B 重放同一批（投递 ID/分区位点，Kafka 进日志、
// 运行时靠任务状态兜底）→ [4] 自检（坏签名/坏令牌在信封构造之前被拒收）→ [5] 两份接入日志全文与统计对比。
// 主路径：Adapter.deliver（verify → build_envelope → 先写日志后 ack）→ Runtime.process（按 thread 分组）→ 消息型/状态型分道处理。
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
// 最小 JSON 递归类型：只用于给 raw/envelope 的动态字段做类型收窄（不引第三方 schema 库）——
// 机制本体的重点在信封的字段语义，不在解析器的完备性。
type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Raw = { [k: string]: Json };
// 接入层统一信封（字段与书 L156-166 同构）
// 信封只收"到达时就能确定的事实"（chapter6.md:152）：id/来源/去重键/线程/关联/内容/raw_ref/reply/时间——
// reply 为 null 表示该来源没有回复路径（chapter6.md:173），运行时之后要用别的信封的 reply 补（见 notifyCustomer）。
interface Envelope { id: string; source: { [k: string]: Json }; dedupe_key: string; thread: string; kind: string;
  correlation: string[]; content: { [k: string]: Json }; raw_ref: string; reply: Json; occurred_at: string; expires_at: null; }
const SANDBOX = join(import.meta.dirname, "sandbox"); // 运行时文件全部限制在 demo 目录 sandbox/ 内
const DAY = "2026-11-23";
const T1 = "2026-11-23T14:02:09+08:00"; // 消息①，书 L165 示例时间
const T3 = "2026-11-23T14:02:41+08:00", T4 = "2026-11-23T14:03:12+08:00", T5 = "2026-11-23T14:05:30+08:00"; // ③换货④同意⑤退款成功
const T7 = "2026-11-23T14:05:29.500000+08:00"; // 消息⑦ kafka，occurred_at 早于 ⑤ 0.5 秒
// 去重键语义（chapter6.md:171/211）：config-A = webhook/kafka 都取业务幂等键「退款单号+状态」，Kafka 事件在接入时被挡下；
// config-B = 各按投递 ID / 分区与位点，两条都进日志、运行时靠任务状态兜底；app_chat 固定客户端消息 ID，wecom 固定事件 ID（L145/171）
const DEDUPE_CONFIG: Record<string, { webhook: string; kafka: string }> =
  { "config-A": { webhook: "business", kafka: "business" }, "config-B": { webhook: "delivery", kafka: "offset" } };
const WEBHOOK_SECRET = "whsec_payment_2026"; // webhook HMAC 共享密钥
const APP_TOKEN = "tok_app_conv_88", WECOM_TOKEN = "tok_wecom_after_sales", KAFKA_TOKEN = "tok_kafka_order_svc";
// 按 json.dumps(ensure_ascii=False) 默认风格序列化（", "/": " 分隔、非 ASCII 不转义），使输出与原 Python 版逐行可对照
// 为什么手写序列化器而不直接 JSON.stringify：Python 版 float 保留 129.0 形态（PyFloat）、键序默认按插入序——
// 与 Python 版做逐字节对拍靠它；sort=true 仅用于 webhook HMAC 签名（签名前把载荷键序规范化，防止键序抖动）。
function pyJson(v: unknown, sort = false): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "string") return JSON.stringify(v);
  if (v instanceof PyFloat) return v.repr;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return `[${v.map((x) => pyJson(x, sort)).join(", ")}]`;
  const o = v as { [k: string]: unknown }; const ks = Object.keys(o); if (sort) ks.sort();
  return `{${ks.map((k) => `${JSON.stringify(k)}: ${pyJson(o[k], sort)}`).join(", ")}}`;
}
const pyList = (xs: string[]) => `[${xs.map((x) => `'${x}'`).join(", ")}]`; // Python 列表 repr 风格
const ts = () => { // 真实时钟，打印 written→acked 的先后（chapter6.md:184）
  const d = new Date(), p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`; };
function isoMs(s: string): number { // 解析 ISO8601（含 +08:00 与 6 位小数秒）为毫秒
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:([+-])(\d{2}):(\d{2}))?$/)!;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], Number(((m[7] ?? "") + "000").slice(0, 3))) - (m[8] === "-" ? -1 : 1) * ((+m[9]) * 60 + (+m[10])) * 60000;
}
const shortId = (...parts: string[]) => "evt_" + createHash("sha1").update(parts.join("|"), "utf8").digest("hex").slice(0, 4);
const signWebhook = (payload: unknown) => createHmac("sha256", WEBHOOK_SECRET).update(pyJson(payload, true), "utf8").digest("hex");
const eq = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
const tokenOk = (raw: Raw, field: string, expected: string) => eq(String(raw[field] ?? ""), expected);
class PyFloat { repr: string; constructor(repr: string) { this.repr = repr; } valueOf() { return Number(this.repr); } } // Python float：repr 保留 129.0 形态

class RefundTask { // 任务状态由运行时维护（chapter6.md:194）；来源进度归适配器、分派进度归路由（L188-196）
  // statesSeen 记"同名状态事件 → 最近一次处理的 occurred_at"：迟到的旧状态（occurred_at 更早）只记轨迹不改状态
  // （chapter6.md:178）；trajectory 是"发生了什么"的完整流水，要不要唤醒模型另由判定给出（chapter6.md:203）——
  // 轨迹与唤醒分离，丢信息与丢决策不是一回事。
  tid: string | null = null;
  subscribedThreads: string[] = []; correlations = new Set<string>(); cardRef: string | null = null; state = "OPEN";
  statesSeen = new Map<string, string>(); // 同名状态事件 → 已处理的 occurred_at（L178 迟到旧状态判据）
  trajectory: string[] = []; conversationReply: Json = null; // 轨迹（L178/211）；顾客通知 reply 句柄（L212）
  subscribe(thread: string): string { // 任务按关联对象订阅相关线程（L180/208）
    if (this.subscribedThreads.includes(thread)) return "";
    this.subscribedThreads.push(thread); return "｜任务订阅该线程（按关联对象，chapter6.md:180）";
  }
}

class Runtime { // seen-set 去重 + 接入日志（只增不改，L186）+ 按 thread 分组的运行时处理（L178）
  // threads 保存每条线程的 (到达序, 标记)：跨线程可交错、线程内不颠倒，printSummary 的线程视图直接由此渲染；
  // seen 是内存 seen-set（重放靠进程重启清空）——内存态不抗重启是它的边界，工业实现要落到唯一约束存储
  // （chapter6.md:186；README「观察什么」的 seen-set 边界条目）。
  seen = new Set<string>(); logLines: Envelope[] = []; arrival = 0; task = new RefundTask(); // seen-set 按 dedupe_key
  threads = new Map<string, [number, string][]>(); // thread -> [(到达序, 标记)]，跨线程可交错
  threadLastText = new Map<string, string>(); // thread -> 上一条消息摘要（线程内顺序承诺，L178）
  stats = { written: 0, deduped: 0, trajectory: 0, rejected: 0 };
  label: string; logPath: string; rawDir: string;
  constructor(label: string) { // raw_ref 形如 raw/2026-11-23/app/msg_1029.json；每档从干净状态重放
    this.label = label; this.logPath = join(SANDBOX, `ingress_log_${label}.jsonl`); this.rawDir = join(SANDBOX, label);
    mkdirSync(this.rawDir, { recursive: true }); if (existsSync(this.logPath)) rmSync(this.logPath);
  }
  appendLog(env: Envelope): number { // append-only，只增不改（chapter6.md:186）
    appendFileSync(this.logPath, pyJson(env) + "\n", "utf8"); this.logLines.push(env); return this.logLines.length;
  }
  process(env: Envelope, marker: string): void { // 按 thread 分组；跨线程可交错，线程内不颠倒
    this.arrival++; const evs = this.threads.get(env.thread) ?? []; evs.push([this.arrival, marker]); this.threads.set(env.thread, evs);
    const n = evs.length, summary = String(env.content.text ?? env.content.state);
    if (env.kind === "message") this.processMessage(env, env.thread, n, summary);
    else this.processStatus(env, env.thread, n);
  }
  // 消息型事件的处理：首条创建任务并订阅对话线程（chapter6.md:208），后续按「上一条→本条」打印线程内顺序承诺
  // （chapter6.md:178——承诺只在单条线程内成立，跨线程无此约束）；卡片点击走 wecom_card 分支补关联对象并改任务状态
  // （chapter6.md:209），其余用户消息进轨迹（消息型成批不丢弃，chapter6.md:203）。
  private processMessage(env: Envelope, th: string, n: number, summary: string): void {
    const prev = this.threadLastText.get(th); this.threadLastText.set(th, summary);
    if (this.task.tid === null) { // 步骤 1：路由按 correlation 创建退款任务，任务订阅对话线程（chapter6.md:208）
      this.task.tid = "task_refund_" + env.correlation[0].split(":")[1]; this.task.subscribedThreads.push(th);
      this.task.conversationReply = env.reply;
      console.log(`   线程处理：thread=${th}（线程首条；chapter6.md:178 接入层只在线程内承诺顺序）`);
      console.log(`   运行时（模拟）：路由按 correlation=${pyList(env.correlation)} 创建退款任务 ${this.task.tid}，任务订阅该线程（chapter6.md:208）；模型唤醒 → 金额超权限，发企业微信确认卡片 card_301，卡片标识记入任务（chapter6.md:209）`);
      this.task.cardRef = "card_301"; return;
    }
    const sub = this.task.subscribe(th);
    const order = prev === undefined ? "线程首条" : `上一条「${prev}」→ 本条「${summary}」按到达顺序处理，未颠倒（chapter6.md:178）`;
    console.log(`   线程处理：thread=${th}（线程内到达序 #${n}，${order}）${sub}`);
    if (env.source.type === "wecom_card") {
      this.task.correlations.add("refund:RF-9012"); this.task.state = "REFUND_REQUESTED";
      console.log(`   运行时（模拟）：按卡片标识 ${this.task.cardRef} 补上关联对象 refund:RF-9012（chapter6.md:209）；模型唤醒 → 主管已同意，调用退款接口，任务状态=REFUND_REQUESTED`);
    } else {
      this.task.trajectory.push(`${env.content.text}（顾客补充，消息型事件）`);
      console.log(`   运行时（模拟）：消息型事件成批不丢弃（chapter6.md:203）；模型唤醒 → 轨迹 += 「${env.content.text}」`);
    }
  }
  // 状态型事件过两道闸（都命中则压成"只记轨迹不唤醒模型"）：① 迟到的旧状态——occurred_at 早于已处理的同名状态
  // （chapter6.md:178，乱序来源的兜底判定）；② 任务里退款已确认——后续同主题状态不再唤醒模型（chapter6.md:211）。
  // 两道闸都不拦才改任务状态，并可能在 REFUND_SUCCESS 时触发顾客通知。
  private processStatus(env: Envelope, th: string, n: number): void {
    if (this.task.tid === null) this.task.tid = "task_refund_" + env.correlation[0].split(":")[1]; // 防御：状态先于对话到达
    const sub = this.task.subscribe(th);
    console.log(`   线程处理：thread=${th}（${n === 1 ? "线程首条" : `线程内到达序 #${n}`}；状态型事件，chapter6.md:203）${sub}`);
    const state = String(env.content.state), prevAt = this.task.statesSeen.get(state);
    const late = prevAt !== undefined && isoMs(env.occurred_at) < isoMs(prevAt);
    const confirmed = this.task.state === "REFUND_CONFIRMED";
    let suppress = false;
    if (late) { suppress = true; // 迟到的旧状态：只记轨迹，不改任务状态（chapter6.md:178）
      console.log(`   运行时判定 1（chapter6.md:178 迟到旧状态）：occurred_at=${env.occurred_at} 早于已处理同名状态事件 ${state}@${prevAt} → 只记轨迹，不改任务状态`);
    }
    if (confirmed) { suppress = true; console.log(`   运行时判定 2（chapter6.md:211）：任务里退款已确认 → 只记入轨迹，不唤醒模型`); }
    if (suppress) { this.stats.trajectory++; this.task.trajectory.push(`${env.content.text ?? state}（只记轨迹，不唤醒模型）`); return; }
    this.task.statesSeen.set(state, env.occurred_at); this.task.state = state === "REFUND_SUCCESS" ? "REFUND_CONFIRMED" : state;
    console.log(`   运行时：状态型事件 ${state} → 任务状态=${this.task.state}（登记 occurred_at=${env.occurred_at}）`);
    if (state === "REFUND_SUCCESS") this.notifyCustomer(env);
  }
  private notifyCustomer(env: Envelope): void { // 回调和 Kafka 没有 reply，运行时用第 1 步对话线程信封的 reply 通知顾客（L212）
    const money = env.content.amount == null ? "退款已原路退回" : `¥${Number(env.content.amount).toFixed(2)} 原路退回`;
    console.log(`   顾客通知：取步骤 1 对话线程信封的 reply=${pyJson(this.task.conversationReply)}，经 App 出站适配器通知顾客（chapter6.md:212）→ 「订单 ${env.correlation[0].split(":")[1]} 退款成功（${env.content.state}），${money}」`);
  }
  // 摘要三行：线程视图（到达序全局交错、线程内不乱）、任务状态与轨迹、统计计数——config-A/B 的差异
  // （入日志/被去重/只记轨迹）在 [5] 统计对比里并排呈现；config-A 的线程视图缺 Kafka 线程，
  // 因为⑦在接入层就被业务幂等键挡下、从未建线程（README「观察什么」已核对）。
  printSummary(): void {
    const view = [...this.threads.entries()].map(([th, evs]) => `${th}=[${evs.map(([s, m]) => `#${s}${m}`).join(" ")}]`).join("  ");
    console.log(`   线程视图（四来源四线程，chapter6.md:180；到达序交错可见，线程内不颠倒）：${view}`);
    console.log(`   任务状态：${this.task.tid}=${this.task.state} ｜订阅线程 ${this.task.subscribedThreads.length} 条 ｜轨迹=${pyList(this.task.trajectory)}`);
    console.log(`   统计 ${this.label}：入日志=${this.stats.written}  被去重=${this.stats.deduped}  只记轨迹=${this.stats.trajectory}`);
  }
}

abstract class Adapter { // 每个适配器只做三件事：verify（未验证拒收，L170）→ build_envelope → deliver（先写日志后确认，L184）
  // 模板方法模式：deliver 把流水线顺序固定死，子类只填 verify/buildEnvelope/ack 三个钩子——「先写日志后确认」
  // 因此在任何子类里都不可能被颠倒（chapter6.md:184）。重复事件仍 ack 是为止住来源继续重投：推送型来源
  // 时限内收不到成功回执就会再推，去重挡得住重复、挡不住无限重试。
  name = "?"; semantic = "?";
  abstract verify(raw: Raw): [boolean, string];
  abstract buildEnvelope(raw: Raw): Envelope;
  abstract ack(raw: Raw, duplicate: boolean): [string, string];
  private saveRaw(rt: Runtime, env: Envelope, raw: Raw): void { // raw_ref 原样保存原始载荷（L172），只增不改，同一投递不重写
    const path = join(rt.rawDir, env.raw_ref); if (existsSync(path)) return;
    mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, pyJson(raw, true), "utf8");
  }
  deliver(rt: Runtime, raw: Raw, marker = ""): void {
    const [ok, why] = this.verify(raw);
    if (!ok) { rt.stats.rejected++; // 未验证拒收：不写日志、不 ack（chapter6.md:170）
      console.log(`   [${this.name}] ${marker} verify ✗ ${why}：不写日志、不 ack（chapter6.md:170）`); return;
    }
    const env = this.buildEnvelope(raw), key = env.dedupe_key, dup = rt.seen.has(key);
    console.log(`   [${this.name}] 信封 ${pyJson(env)}`);
    console.log(`        verify ✓ ｜去重结果：${dup ? "重复（命中 seen-set，不写日志）" : "新事件"}（dedupe_key=${key}｜语义=${this.semantic}）`);
    if (dup) { // 重投被挡下但仍 ack，止住来源继续重投（chapter6.md:184）
      rt.stats.deduped++; const [how, when] = this.ack(raw, true);
      console.log(`        written → 跳过：去重键挡下重投（chapter6.md:184 每个事件至少进日志一次，重投由去重键挡掉）`);
      console.log(`        acked   → ${how} @ ${when}（仍确认来源，止住继续重投）`);
      console.log(`   线程处理：无 —— 未进入接入日志`);
      return;
    }
    // 新事件的三个动作按序：保存原始载荷（raw_ref 指向的落盘文件，重投不重写）→ 追加日志行 → seen-set 登记——
    // 这个顺序保证"日志里有的事件，重放一定能重放出来"；随后才 ack（先写日志后确认，chapter6.md:184），
    // ack 时间用真实时钟打印，直观呈现 written→acked 的先后与代价。
    this.saveRaw(rt, env, raw); const seq = rt.appendLog(env); rt.seen.add(key); rt.stats.written++;
    console.log(`        written → 接入日志 L${seq}（只增不改，chapter6.md:186）`);
    const [ackHow, ackWhen] = this.ack(raw, false);
    console.log(`        acked   → ${ackHow} @ ${ackWhen}（先写日志、后确认，chapter6.md:184）`);
    rt.process(env, marker);
  }
}

class AppChatAdapter extends Adapter { // App 长连接消息：dedupe=客户端消息 ID（L145/171），线程=一段对话（L178），reply=原对话（L148）
  // 客户端消息 ID 的语义边界：重发同 msg_id 被挡（②），msg_1030 是另一条消息正常进日志（③）——
  // 用户对话"两次说退款"就是两条消息，去重键必须来自消息本身而非内容。
  name = "app_chat"; semantic = "客户端消息 ID（顾客两次说“退款”是两条消息，chapter6.md:171）";
  verify(raw: Raw): [boolean, string] { return [tokenOk(raw, "conn_token", APP_TOKEN), "连接令牌不匹配（未验证，拒收）"]; }
  buildEnvelope(raw: Raw): Envelope {
    const thread = `app:conv:${raw.conv_id}`;
    return {
      id: shortId("app_chat", String(raw.msg_id)), source: { type: "app_chat", sender: raw.sender, verified: true },
      dedupe_key: `app:msg:${raw.msg_id}`, thread, kind: "message", correlation: [`order:${raw.order_num}`],
      content: { type: "text", text: raw.text }, raw_ref: `raw/${DAY}/app/${raw.msg_id}.json`,
      reply: { via: "app_chat", target: thread }, occurred_at: String(raw.occurred_at), expires_at: null,
    };
  }
  ack(_raw: Raw, dup: boolean): [string, string] { return [`客户端回执${dup ? "（重复消息，回执已收到）" : ""}`, ts()]; }
}

class WeComCardAdapter extends Adapter { // 企业微信卡片点击：dedupe=事件 ID（L145），线程=卡片（来源自己的顺序单元），reply=原对话
  name = "wecom_card"; semantic = "事件 ID（消息 ID、事件 ID，chapter6.md:145）";
  verify(raw: Raw): [boolean, string] { return [tokenOk(raw, "token", WECOM_TOKEN), "渠道令牌不匹配（未验证，拒收）"]; }
  buildEnvelope(raw: Raw): Envelope {
    return {
      id: shortId("wecom", String(raw.event_id)), source: { type: "wecom_card", sender: raw.clicker, verified: true },
      dedupe_key: `wecom:evt:${raw.event_id}`, thread: `wecom:card:${raw.card_id}`, kind: "message", // 主管点击是消息型事件（L203）
      correlation: [`order:${raw.order_num}`], content: { type: "card_action", card_id: raw.card_id, action: raw.action },
      raw_ref: `raw/${DAY}/wecom/${raw.event_id}.json`, reply: { via: "wecom", target: `wecom:group:${raw.group}` },
      occurred_at: String(raw.occurred_at), expires_at: null,
    };
  }
  ack(_raw: Raw, dup: boolean): [string, string] { return [`时限内返回成功${dup ? "（重复点击）" : ""}`, ts()]; }
}

class PaymentWebhookAdapter extends Adapter { // 支付回调：带投递 ID 与 HMAC 签名；没有回复路径，reply=null（chapter6.md:173）
  name = "payment_webhook"; dedupeMode: string;
  constructor(dedupeMode: string) { super(); this.dedupeMode = dedupeMode;
    this.semantic = dedupeMode === "business" ? "业务幂等键：退款单号+状态（chapter6.md:171）" : "投递 ID（标识同一次投递，chapter6.md:171）"; }
  verify(raw: Raw): [boolean, string] { return [eq(String(raw.sig ?? ""), signWebhook(raw.payload)), "HMAC 签名不匹配（未验证，拒收）"]; }
  buildEnvelope(raw: Raw): Envelope {
    const p = raw.payload as Raw, rid = String(p.refund_id), st = String(p.state);
    return {
      id: shortId("webhook", String(raw.delivery_id)), source: { type: "payment_webhook", sender: "payment-svc", verified: true },
      dedupe_key: this.dedupeMode === "business" ? `biz:refund:${rid}:${st}` : `webhook:delivery:${raw.delivery_id}`,
      thread: `payment:refund:${rid}`, kind: "status", // webhook 不保证顺序，取退款单为顺序单元（L178）；状态型事件（L203）
      correlation: [String(p.order), `refund:${rid}`], content: { type: "refund_status", refund_id: rid, state: st, amount: p.amount ?? null },
      raw_ref: `raw/${DAY}/webhook/${raw.delivery_id}.json`, reply: null, // 支付回调没有回复路径（L173）
      occurred_at: String(raw.occurred_at), expires_at: null,
    };
  }
  ack(_raw: Raw, dup: boolean): [string, string] { return [`返回 2xx${dup ? "（重复投递仍按成功应答，止住重试）" : ""}`, ts()]; }
}

class KafkaOrderAdapter extends Adapter { // Kafka 分区事件：dedupe=分区与位点或业务幂等键；线程=分区键（L178）；reply=null（L173）
  name = "kafka_order"; dedupeMode: string;
  constructor(dedupeMode: string) { super(); this.dedupeMode = dedupeMode;
    this.semantic = dedupeMode === "business" ? "业务幂等键：退款单号+状态（chapter6.md:171）" : "分区与位点（topic+partition+offset，chapter6.md:145/171）"; }
  verify(raw: Raw): [boolean, string] { return [tokenOk(raw, "token", KAFKA_TOKEN), "消费者令牌不匹配（未验证，拒收）"]; }
  buildEnvelope(raw: Raw): Envelope {
    const p = raw.payload as Raw, rid = String(p.refund_id), st = String(p.state);
    return {
      id: shortId("kafka", String(raw.topic), String(raw.partition), String(raw.offset)),
      source: { type: "kafka", sender: "order-svc", verified: true, topic: raw.topic, partition: raw.partition, offset: raw.offset },
      dedupe_key: this.dedupeMode === "business" ? `biz:refund:${rid}:${st}` : `kafka:${raw.topic}:p${raw.partition}@${raw.offset}`,
      thread: `kafka:${raw.topic}:key=${raw.key}`, kind: "status", // 分区键映射为 thread（chapter6.md:178）
      correlation: [String(p.order), `refund:${rid}`], content: { type: "refund_status", refund_id: rid, state: st },
      raw_ref: `raw/${DAY}/kafka/${raw.topic}-p${raw.partition}-${raw.offset}.json`, reply: null, // Kafka 没有回复路径（L173）
      occurred_at: String(raw.occurred_at), expires_at: null,
    };
  }
  ack(_raw: Raw, dup: boolean): [string, string] { return [`提交位点${dup ? "（重复事件不重复消费）" : ""}`, ts()]; }
}

// 7 条原始消息复刻书的退款走查（chapter6.md:208-212）：②同 msg_id 重发、⑥同 delivery_id 重投、⑦ Kafka 的
// occurred_at 早于⑤ 0.5 秒（迟到的旧状态）——三种去重键语义与迟到判定在同一事件流上各有一次出场；
// 每条带 marker（①-⑦）供线程视图与日志行对号。
function scenarioMessages(): [string, string, Raw, string][] { // 默认场景 = chapter6.md:208-212 退款走查，7 条原始消息按序重放
  const wpay: Raw = { refund_id: "RF-9012", order: "order:12345", state: "REFUND_SUCCESS", amount: new PyFloat("129.0") };
  const kpay: Raw = { refund_id: "RF-9012", order: "order:12345", state: "REFUND_SUCCESS" };
  return [
    ["①", "app_chat", { conn_token: APP_TOKEN, conv_id: "conv_88", sender: "user:u_5521", msg_id: "msg_1029", text: "这个订单我想退款", order_num: "12345", occurred_at: T1 }, "App 长连接「这个订单我想退款」(msg_1029)"],
    ["②", "app_chat", { conn_token: APP_TOKEN, conv_id: "conv_88", sender: "user:u_5521", msg_id: "msg_1029", text: "这个订单我想退款", order_num: "12345", occurred_at: T1 }, "App 重发同 msg_1029（同客户端消息 ID）"],
    ["③", "app_chat", { conn_token: APP_TOKEN, conv_id: "conv_88", sender: "user:u_5521", msg_id: "msg_1030", text: "算了，换货吧", order_num: "12345", occurred_at: T3 }, "App 长连接「算了，换货吧」(msg_1030)"],
    ["④", "wecom", { token: WECOM_TOKEN, group: "cs_after_sales", event_id: "evt_card_301_click", card_id: "card_301", clicker: "user:boss_wang", action: "同意", order_num: "12345", occurred_at: T4 }, "企业微信卡片点击「同意」(evt_card_301_click)"],
    ["⑤", "webhook", { delivery_id: "d1", sig: signWebhook(wpay), payload: wpay, occurred_at: T5 }, "支付回调「退款成功」(投递 ID=d1)"],
    ["⑥", "webhook", { delivery_id: "d1", sig: signWebhook(wpay), payload: wpay, occurred_at: T5 }, "支付回调重发（同投递 ID=d1）"],
    ["⑦", "kafka", { token: KAFKA_TOKEN, topic: "orders", partition: 3, offset: 1042, key: "order:12345", payload: kpay, occurred_at: T7 }, "Kafka「订单已退款」(orders p3@1042，occurred_at 早于⑤ 0.5 秒)"],
  ];
}

// 每档一个 Runtime + 一组按 DEDUPE_CONFIG 配置的适配器：两档重放同一事件流，唯一变量是去重键声明——
// "能挡住哪些重复，取决于适配器声明了什么去重键"（chapter6.md:214）由此显形。
function runConfig(label: string): Runtime {
  const mode = DEDUPE_CONFIG[label];
  const adapters: Record<string, Adapter> = { app_chat: new AppChatAdapter(), wecom: new WeComCardAdapter(),
    webhook: new PaymentWebhookAdapter(mode.webhook), kafka: new KafkaOrderAdapter(mode.kafka) };
  const rt = new Runtime(label);
  for (const [marker, src, raw, note] of scenarioMessages()) {
    console.log(`--- 消息${marker} ${note} ---`); adapters[src].deliver(rt, raw, marker);
  }
  return rt;
}

// 只增不改的收件箱在此全文重印：L1..Ln 就是写入顺序（append-only 的可见形态）；统计对比是两档唯一的分叉点，
// 差的 1 条正是 config-A 挡下、config-B 放行的 Kafka 事件——挡下的次数以 dedupe_blocked 形态留在被去重计数里。
function printComparison(results: Record<string, Runtime>): void {
  console.log("接入日志 JSONL 全文（只增不改的收件箱，chapter6.md:186；按写入顺序 L1..Ln）：");
  for (const [label, rt] of Object.entries(results)) {
    console.log(`--- ${label} · sandbox/ingress_log_${label}.jsonl ---`);
    rt.logLines.forEach((env, i) => console.log(`L${i + 1} ${pyJson(env)}`));
  }
  const a = results["config-A"].stats, b = results["config-B"].stats;
  console.log("统计对比（chapter6.md:211：同一条 Kafka 事件，两种去重键声明 → 两种去向）：");
  console.log("   指标        config-A   config-B");
  console.log(`   入日志数    ${String(a.written).padEnd(11)}${b.written}`); console.log(`   被去重数    ${String(a.deduped).padEnd(11)}${b.deduped}`);
  console.log(`   只记轨迹数  ${String(a.trajectory).padEnd(11)}${b.trajectory}`);
  console.log("   边界（chapter6.md:214）：能挡住哪些重复，取决于适配器声明了什么去重键；没挡住的（config-B 的 Kafka 事件），靠任务状态判断。");
}

// 自检单独开 Runtime：坏 HMAC 签名与坏令牌的两条消息都必须在信封构造之前被拒收——"已验证"由适配器依据
// 签名/令牌判断（chapter6.md:170），正文里的自我介绍不算；日志行数必须为 0，拒收连日志都不写。
function selftest(): void {
  console.log("[4] 自检：未验证的消息拒收（“已验证”由适配器依据签名、令牌判断，chapter6.md:170；不计入上面统计）");
  const rt = new Runtime("selftest");
  const badHook: Raw = { delivery_id: "dX", payload: { refund_id: "RF-9012", state: "REFUND_SUCCESS" }, sig: "00".repeat(32), occurred_at: T5 };
  new PaymentWebhookAdapter("delivery").deliver(rt, badHook, "自检-a");
  const badApp: Raw = { conn_token: "tok_wrong", conv_id: "conv_88", sender: "user:u_5521", msg_id: "msg_hack", text: "冒充顾客", order_num: "12345", occurred_at: T1 };
  new AppChatAdapter().deliver(rt, badApp, "自检-b");
  console.log(`   自检运行时接入日志行数 = ${rt.logLines.length}（应为 0：未验证的消息不写日志）`);
}

// 入口只编排段序：[1] 构建接入层 → [2]/[3] 两档重放 → [4] 自检 → [5] 对比。未知参数退出码 2（参数契约），
// A/B 单跑用于调试；SANDBOX 产物每次运行清空重放，可反复重跑。
function main(): void {
  mkdirSync(SANDBOX, { recursive: true });
  const arg = process.argv[2]?.toUpperCase();
  if (arg !== undefined && arg !== "A" && arg !== "B") {
    console.log(`未知参数 ${process.argv[2]}（可选 A / B；缺省跑两档并对比）`); process.exit(2);
  }
  const only = arg ?? null;
  console.log("06-ingress —— 接入层统一信封：三种去重键语义、线程内顺序承诺、先写日志后确认");
  console.log("[1] 构建接入层：四个适配器 verify → build_envelope → deliver；运行时维护 seen-set 按 dedupe_key 去重");
  console.log("    语义（chapter6.md:171）：app_chat=客户端消息 ID ｜ wecom=事件 ID ｜ webhook/kafka=随 DEDUPE_CONFIG 切换");
  console.log(`    DEDUPE_CONFIG = ${pyJson(DEDUPE_CONFIG)}`);
  console.log("    接入日志 sandbox/ingress_log_<config>.jsonl：先写日志后确认（chapter6.md:184），只增不改（chapter6.md:186）");
  const results: Record<string, Runtime> = {};
  if (only === null || only === "A") { console.log("\n[2] config-A 重放 7 条原始消息（webhook+kafka=业务幂等键；预期 Kafka「订单已退款」在接入时被挡下，chapter6.md:211）");
    results["config-A"] = runConfig("config-A"); results["config-A"].printSummary(); }
  if (only === null || only === "B") { console.log("\n[3] 清空状态，config-B 重放同 7 条（webhook=投递 ID，kafka=分区与位点；预期 Kafka 事件进日志、运行时只记轨迹，chapter6.md:211）");
    results["config-B"] = runConfig("config-B"); results["config-B"].printSummary(); }
  selftest();
  if (only === null) { console.log("\n[5] 接入日志全文与统计对比"); printComparison(results); }
  console.log("\ndemo 完成");
}
main();
