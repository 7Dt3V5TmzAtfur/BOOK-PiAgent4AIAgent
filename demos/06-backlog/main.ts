// 06-backlog —— 分派前消化积压：时效过滤、状态型/消息型合并、背压与逐项批次呈现。
//
// 机制出处：ai-agent-book/book/chapter6.md
// - §接入层 §时效、合并与背压 L198-204：同一条线程上每秒涌来上百个事件时，不该逐条交给模型，
//   路由在分派前处理积压（L200）：
//   · 时效：过了 expires_at 的事件只记入轨迹，不再唤醒模型（L202）；
//   · 合并：状态型事件同一线程积压多条时只把最新一条交给模型，中间值留在日志里；
//     消息型事件可以成批交给模型，不能丢弃（L203）；
//   · 背压：拉取型来源可以放慢拉取，积压留在来源；推送型来源无法让对方暂停，适配器照常写日志、
//     确认，积压转到接入日志，由前两条规则消化（L204）。
// - §不支持原生异步时的兼容方案 §逐项处理批量事件 L310-323：多个事件一次进入上下文时模型可能
//   只回应最后一条，状态栏逐项列出尚未处理的信息（L312/L314-318）；批次摘要提示构成（L321）；
//   处理后记录 完成/等待/需澄清 的状态，下一轮继续保留未解决项（L321 末句）。
//
// needsLLM=false：全程确定性，不调用任何模型/API；只用 Node 内置能力，纯 stdout，无文件产物。
//
// 机制地图：[1] 场景与常量（NOW/来源 transport/阈值）→ [2] 10 tick 到达与接入模拟（push 直写并确认、pull 攒批按间隔
// 拉取+背压调速）→ [3] 原始积压列表 → [4] step1 时效过滤（L202）→ [5] step2 合并（L203：状态型按 correlation 只留
// occurred_at 最新、消息型成批）→ [6] step3 背压结论（L204）→ [7] 状态栏批次呈现（L314-318）→ [8] 逐项三态（L321）
// → [9] 下一轮保留项（L321 末句）。计数链条 20 → 17 → 2+7 → 9 贯穿 [3]-[7]。

// ---------------------------------------------------------------- 场景常量

// NOW 是唯一的"当前时刻"：全部时效判定都是它与 expires_at 的纯数据比较（chapter6.md:202），无模型参与——
// 把 NOW 改到 14:02 前后再跑，即可观察过期数 0/1/3 对批次大小的影响（README「观察什么」建议的实验）。
const NOW_ISO = "2026-11-23T14:10:00+08:00"; // 固定时钟（chapter6.md:202）
const NOW = Date.parse(NOW_ISO);
// 单线程 20 事件是书中"同一条线程上每秒涌来上百个事件"（chapter6.md:198）的教学缩小版：规模小到可以
// 肉眼核对 [3]-[7] 每一步的计数，同时保留"状态型/消息型/过期项"三种命运的完整样本。
const THREAD = "app:conv:conv_88"; // 单线程场景：10 tick 内涌来 20 个事件
const TICKS = 10;
const PULL_BACKLOG_THRESHOLD = 8; // 拉取型来源的积压阈值（chapter6.md:204）

// 来源常量：transport 明确标注 pull / push 两类（chapter6.md:204）
// transport 决定背压的缓冲位置：pull 型放慢拉取、积压留在来源手里；push 型无法让对方暂停，照常写日志确认、
// 积压转接入日志交给 step1/step2 消化——pullEvery 是初始拉取间隔，越过阈值时 ×2（见 simulateIngress）。
interface Source { desc: string; transport: "pull" | "push"; pullEvery?: number }
const SOURCES: Record<string, Source> = {
  kafka_orders:     { desc: "Kafka 订单/报价主题", transport: "pull", pullEvery: 2 },
  payment_callback: { desc: "支付回调 Webhook",    transport: "push" },
  app_chat:         { desc: "App 对话回调",        transport: "push" },
  sms_gateway:      { desc: "短信网关回调",        transport: "push" },
};

// 接入日志信封（字段为 chapter6.md:156-166 示例的关键子集）
// kind 二分是合并规则的分叉依据：state=业务对象的当前值（可被更新值覆盖，旧值只有害处）；message=某人说的话/
// 下的指令（每条都可能是未满足的诉求，不可丢）——"为什么状态型能合并、消息型不能"的语义根据（chapter6.md:203）。
interface IngressEvent {
  eid: string;
  source: string;
  kind: "state" | "message"; // "state" 状态型 / "message" 消息型（chapter6.md:203）
  correlation: string[];     // 涉及的业务对象（chapter6.md:180）
  label: string;             // 呈现用类型名：状态/报价/用户消息/验证码
  content: string;
  occurredAt: string;        // 来源给出的发生时间（chapter6.md:174）
  expiresAt: string | null;  // 报价、验证码这类事件才填（chapter6.md:174）
  arriveTick: number;        // 10 tick 模拟中的到达来源时刻
}
// "最新"只认 occurred_at 不认到达序：ev-o7/ev-o8 是迟到的旧状态（arriveTick 靠后、occurred_at 靠前），若按到达序
// 取最新会把"退款处理中/审核中"当成现状（chapter6.md:178——来源不保证顺序时靠 occurred_at 或版本号识别）。
const occurred = (e: IngressEvent): number => Date.parse(e.occurredAt);
const hm = (e: IngressEvent): string => e.occurredAt.slice(11, 19);

// 20 个事件：8 条 order:12345 状态型（o7/o8 是 occurred_at 较早、迟到的旧状态）、
// 2 条 payment:9001 状态型、5 条积压期用户消息 + 2 条新用户消息、3 条已过期验证码/报价。
const EVENTS: IngressEvent[] = [
  { eid: "ev-o1", source: "kafka_orders", kind: "state", correlation: ["order:12345"], label: "状态", content: "订单已申请退款", occurredAt: "2026-11-23T14:00:05+08:00", expiresAt: null, arriveTick: 1 },
  { eid: "ev-o2", source: "kafka_orders", kind: "state", correlation: ["order:12345"], label: "状态", content: "退款审核通过", occurredAt: "2026-11-23T14:01:10+08:00", expiresAt: null, arriveTick: 1 },
  { eid: "ev-o3", source: "kafka_orders", kind: "state", correlation: ["order:12345"], label: "状态", content: "退款处理中", occurredAt: "2026-11-23T14:02:45+08:00", expiresAt: null, arriveTick: 1 },
  { eid: "ev-o4", source: "kafka_orders", kind: "state", correlation: ["order:12345"], label: "状态", content: "退款处理中（进度重推）", occurredAt: "2026-11-23T14:04:20+08:00", expiresAt: null, arriveTick: 1 },
  { eid: "ev-o5", source: "kafka_orders", kind: "state", correlation: ["order:12345"], label: "状态", content: "退款成功", occurredAt: "2026-11-23T14:05:55+08:00", expiresAt: null, arriveTick: 1 },
  { eid: "ev-o6", source: "kafka_orders", kind: "state", correlation: ["order:12345"], label: "状态", content: "已退款到账", occurredAt: "2026-11-23T14:06:30+08:00", expiresAt: null, arriveTick: 2 },
  { eid: "ev-o7", source: "kafka_orders", kind: "state", correlation: ["order:12345"], label: "状态", content: "退款处理中（迟到的旧状态）", occurredAt: "2026-11-23T14:03:10+08:00", expiresAt: null, arriveTick: 2 },
  { eid: "ev-o8", source: "kafka_orders", kind: "state", correlation: ["order:12345"], label: "状态", content: "退款审核中（迟到的旧状态）", occurredAt: "2026-11-23T14:02:20+08:00", expiresAt: null, arriveTick: 2 },
  { eid: "ev-q1", source: "kafka_orders", kind: "state", correlation: ["order:12345"], label: "报价", content: "物流报价：3 日达，运费 ¥12", occurredAt: "2026-11-23T13:58:10+08:00", expiresAt: "2026-11-23T14:04:00+08:00", arriveTick: 2 },
  { eid: "ev-q2", source: "kafka_orders", kind: "state", correlation: ["order:12345"], label: "报价", content: "加急报价：1 日达，加价 ¥30", occurredAt: "2026-11-23T13:59:40+08:00", expiresAt: "2026-11-23T14:03:00+08:00", arriveTick: 2 },
  { eid: "ev-p1", source: "payment_callback", kind: "state", correlation: ["payment:9001"], label: "状态", content: "退款受理：预计 1-3 个工作日到账", occurredAt: "2026-11-23T14:01:30+08:00", expiresAt: null, arriveTick: 2 },
  { eid: "ev-p2", source: "payment_callback", kind: "state", correlation: ["payment:9001"], label: "状态", content: "退款已原路退回", occurredAt: "2026-11-23T14:07:45+08:00", expiresAt: null, arriveTick: 7 },
  { eid: "ev-m1", source: "app_chat", kind: "message", correlation: ["order:12345"], label: "用户消息", content: "这个订单我想退款", occurredAt: "2026-11-23T14:01:05+08:00", expiresAt: null, arriveTick: 1 },
  { eid: "ev-m2", source: "app_chat", kind: "message", correlation: ["order:12345"], label: "用户消息", content: "退款原因：商品有质量问题，已附照片", occurredAt: "2026-11-23T14:02:15+08:00", expiresAt: null, arriveTick: 2 },
  { eid: "ev-m3", source: "app_chat", kind: "message", correlation: ["order:12345"], label: "用户消息", content: "你们多久能到账？", occurredAt: "2026-11-23T14:03:25+08:00", expiresAt: null, arriveTick: 3 },
  { eid: "ev-m4", source: "app_chat", kind: "message", correlation: ["order:12345"], label: "用户消息", content: "等不及了，能不能加急处理", occurredAt: "2026-11-23T14:05:30+08:00", expiresAt: null, arriveTick: 4 },
  { eid: "ev-m5", source: "app_chat", kind: "message", correlation: ["order:12345"], label: "用户消息", content: "好的，那我等通知", occurredAt: "2026-11-23T14:07:10+08:00", expiresAt: null, arriveTick: 7 },
  { eid: "ev-m6", source: "app_chat", kind: "message", correlation: ["order:12345"], label: "用户消息", content: "另外，发票能开电子的吗？", occurredAt: "2026-11-23T14:08:20+08:00", expiresAt: null, arriveTick: 8 },
  { eid: "ev-m7", source: "app_chat", kind: "message", correlation: ["order:12345"], label: "用户消息", content: "收货地址还是用默认的那个", occurredAt: "2026-11-23T14:09:15+08:00", expiresAt: null, arriveTick: 9 },
  { eid: "ev-c1", source: "sms_gateway", kind: "message", correlation: ["order:12345"], label: "验证码", content: "短信验证码 309482（用于确认退款操作）", occurredAt: "2026-11-23T14:00:30+08:00", expiresAt: "2026-11-23T14:05:30+08:00", arriveTick: 1 },
];

// 脚本决策：对批次逐项标注 完成/等待/需澄清（chapter6.md:321）
// 三态不只是"回没回完"：完成=诉求闭环、等待=后台仍有动作要跟踪（ev-m4 加急审核）、需澄清=缺输入无法执行
// （ev-m6 缺发票抬头）——后两态连同原编号进下一轮保留（chapter6.md:321 末句），未解决诉求不因本轮消化而消失。
// 真实系统里这一步是提示词要求模型逐项检查+运行时记录的产物，demo 硬编码只为可复现（README「边界」已述）。
const DECISIONS: Record<string, [string, string]> = {
  "ev-o6": ["完成",   "订单侧最新事实：退款已到账，顾客退款诉求的闭环依据"],
  "ev-p2": ["完成",   "支付侧最新事实：已原路退回，与订单状态相互印证"],
  "ev-m1": ["完成",   "退款诉求已由订单/支付最新状态闭环"],
  "ev-m2": ["完成",   "退款原因与照片已并入退款工单记录"],
  "ev-m3": ["完成",   "到账问题已按 ev-p2 答复：已原路退回"],
  "ev-m4": ["等待",   "加急审核仍在后台进行，下一轮跟踪结果"],
  "ev-m5": ["完成",   "知会性消息，无需新动作"],
  "ev-m6": ["需澄清", "缺发票抬头与税号，需顾客补充后才能开票"],
  "ev-m7": ["完成",   "按默认收货地址执行，无待办"],
};

// 纯 stdout demo 不读写文件；仍用 import.meta.dirname 把工作目录锚定到本文件所在目录。
process.chdir(import.meta.dirname);

// ---------------------------------------------------------------- 10 tick 接入模拟

// 接入模拟只回答"积压落在哪一侧"：push 直写接入日志并确认来源（被动承接）；pull 攒在来源队列，按间隔拉取，
// 首次越过阈值调速一次（边沿触发）。ingress/logTick 即 [3] 列表与 [4][5] 消化的输入。
function simulateIngress() {
  // push 直写接入日志并确认来源；pull 按间隔拉取，积压>阈值则间隔×2（chapter6.md:204）
  const trace: string[] = [];
  const ingress: IngressEvent[] = [];        // 接入日志（只增不改，chapter6.md:186）
  const logTick = new Map<string, number>(); // 事件 eid → 实际写入接入日志的 tick
  const pullNames = Object.keys(SOURCES).filter((n) => SOURCES[n].transport === "pull");
  const pending = new Map(pullNames.map((n) => [n, [] as IngressEvent[]]));
  const interval = new Map(pullNames.map((n) => [n, SOURCES[n].pullEvery ?? 1]));
  const nextPull = new Map(interval);
  const throttled = new Map(pullNames.map((n) => [n, false])); // 边沿触发：越过阈值只调速一次
  const peak = new Map<string, number>();
  const acked = new Map<string, number>();

  for (let t = 1; t <= TICKS; t++) {
    const arrivals = EVENTS.filter((ev) => ev.arriveTick === t);
    if (arrivals.length > 0) {
      const bySrc = new Map<string, IngressEvent[]>();
      for (const ev of arrivals) {
        const q = bySrc.get(ev.source);
        if (q) q.push(ev);
        else bySrc.set(ev.source, [ev]);
      }
      const parts: string[] = [];
      for (const [src, evs] of bySrc) {
        if (SOURCES[src].transport === "push") {
          ingress.push(...evs); // 照常写日志
          for (const ev of evs) logTick.set(ev.eid, t);
          acked.set(src, (acked.get(src) ?? 0) + evs.length);
          parts.push(`${src}×${evs.length} → 写入接入日志并确认来源（push）`);
        } else {
          const q = pending.get(src)!; // 积压先留在来源
          q.push(...evs);
          peak.set(src, Math.max(peak.get(src) ?? 0, q.length));
          parts.push(`${src}×${evs.length} → 来源积压 ${q.length} 条（pull）`);
        }
      }
      trace.push(`  tick ${t}: ` + parts.join("；"));
    }
    for (const [src, q] of pending) { // 拉取型来源按间隔轮询
      if (t < (nextPull.get(src) ?? 0)) continue;
      if (q.length > PULL_BACKLOG_THRESHOLD && !throttled.get(src)) {
        // 首次越过阈值：放慢拉取（间隔×2），本拍不拉，积压继续留在来源，
        // 等拉长后的间隔到期再拉（否则水平触发会让队列永远排空不了）
        const old = interval.get(src)!;
        interval.set(src, old * 2); // 拉取间隔 ×2
        nextPull.set(src, t + old * 2);
        throttled.set(src, true);
        trace.push(`  tick ${t}: ${src} 积压 ${q.length} > 阈值 ${PULL_BACKLOG_THRESHOLD} → 拉取间隔 ${old} tick → ${old * 2} tick；backpressure: pulled slower, backlog stays at source`);
      } else {
        if (q.length > 0) { // 放慢后的间隔到期，照常拉取，积压清空
          ingress.push(...q);
          for (const ev of q) logTick.set(ev.eid, t);
          trace.push(`  tick ${t}: ${src} 拉取 ${q.length} 条进入接入日志，来源积压清空`);
        }
        q.length = 0;
        throttled.set(src, false);
        nextPull.set(src, t + (interval.get(src) ?? 1));
      }
    }
  }
  return { ingress, trace, peak, acked, logTick };
}

// ---------------------------------------------------------------- 三步消化

// 时效是最便宜的一步：纯时间比较；被过滤项仍进 trajectory——"丢弃不丢账"，轨迹（发生了什么的完整记录）
// 与批次（唤醒模型的输入）分离（chapter6.md:202），省一次模型唤醒的代价是依赖来源时钟与 expires_at 标注正确。
function step1Freshness(log: IngressEvent[]) {
  // 时效：NOW ≥ expires_at 的事件只记入轨迹，不进模型批次（chapter6.md:202）
  const trajectory: IngressEvent[] = [];
  const alive: IngressEvent[] = [];
  for (const ev of log) {
    const exp = ev.expiresAt === null ? null : Date.parse(ev.expiresAt);
    if (exp !== null && NOW >= exp) trajectory.push(ev);
    else alive.push(ev);
  }
  return { alive, trajectory };
}

const latest = (evs: IngressEvent[]): IngressEvent =>
  evs.reduce((a, b) => (occurred(b) > occurred(a) ? b : a)); // 只认 occurred_at 最新

// 合并的输入是 step1 的存活集：按 correlation[0]（业务对象）分组而非按线程——一条线程可同时挂多个对象，
// 按线程合并会让 order 与 payment 的最新状态互相顶掉（chapter6.md:180「关联不改写线程」在合并侧的后果）。
function step2Merge(alive: IngressEvent[]) {
  // 合并：状态型按 correlation 分组只留最新，消息型全部成批（chapter6.md:203）
  const states = alive.filter((ev) => ev.kind === "state");
  const messages = alive.filter((ev) => ev.kind === "message");
  const groups = new Map<string, IngressEvent[]>();
  for (const ev of states) {
    const key = ev.correlation[0] ?? ev.eid;
    const g = groups.get(key);
    if (g) g.push(ev);
    else groups.set(key, [ev]);
  }
  // 组内 winner 之外全部进 leftInLog：中间值留在日志里（审计可回查），合并只影响"唤醒模型"的批次、不动日志——
  // 省的是 token 与注意力，代价是审计时要回日志翻中间值（README 权衡段）。
  const kept: IngressEvent[] = [];
  const leftInLog: IngressEvent[] = [];
  for (const evs of groups.values()) {
    const winner = latest(evs);
    kept.push(winner);
    leftInLog.push(...evs.filter((e) => e !== winner)); // 中间值留在日志
  }
  kept.sort((a, b) => occurred(a) - occurred(b));
  messages.sort((a, b) => occurred(a) - occurred(b));
  const batch = [...kept, ...messages]; // 2 条状态 + 7 条消息
  return { batch, groups, kept, leftInLog, messages };
}

// 背压结论按来源枚举：两种固定句式对应两种缓冲位置——"pulled slower, backlog stays at source"（来源侧缓冲，
// 主动调速）与 "backlog stays in ingress log"（日志侧缓冲，被动承接后只能交给 step1/step2 消化）（chapter6.md:204）。
// 同一句"积压"，落在哪一侧决定谁来消化（README「观察什么」的句式语义差条目）。
function step3Backpressure(peak: Map<string, number>, acked: Map<string, number>): string[] {
  // 背压：pull 放慢拉取积压留来源；push 照常写日志确认积压转接入日志（chapter6.md:204）
  const lines: string[] = [];
  for (const [src, info] of Object.entries(SOURCES)) {
    if (info.transport === "pull") {
      lines.push(`  - ${src}（pull，${info.desc}）：本次来源积压峰值 ${peak.get(src) ?? 0} > 阈值 ${PULL_BACKLOG_THRESHOLD} → 拉取间隔 ×2（${info.pullEvery}→${(info.pullEvery ?? 1) * 2} tick）`);
      lines.push("    backpressure: pulled slower, backlog stays at source");
    } else {
      lines.push(`  - ${src}（push，${info.desc}）：${acked.get(src) ?? 0} 条照常写入接入日志并确认来源，积压转接入日志`);
      lines.push("    backpressure: backlog stays in ingress log");
    }
  }
  lines.push("  积压位置结论：拉取型积压留在来源（放慢拉取）；推送型积压落在接入日志，由时效/合并两步消化（chapter6.md:204）");
  return lines;
}

// 每项独立编号 k/N 是对"模型可能只回应最后一条"（chapter6.md:312）的直接防御：任何一项漏回应都会在编号缺席中
// 显形；批次摘要行（chapter6.md:321）提供计数核对——呈现层也是机制的一部分，不只是格式化。
function renderBar(batch: IngressEvent[]): string[] {
  // 状态栏逐项列出未处理信息（chapter6.md:314-318 格式：[未处理事件 k/N] 类型：内容）
  const n = batch.length;
  return batch.map((ev, i) =>
    ev.kind === "state"
      ? `[未处理事件 ${i + 1}/${n}] 状态：${ev.correlation[0]} ${ev.content}（occurred_at ${hm(ev)}）`
      : `[未处理事件 ${i + 1}/${n}] ${ev.label}：${ev.content}（${hm(ev)}）`);
}

// ---------------------------------------------------------------- 主流程

function main(): void {
  const nTotal = EVENTS.length;
  console.log(`[1] 场景与常量`);
  console.log(`  线程：${THREAD}（${TICKS} tick 内到达 ${nTotal} 个事件）`);
  console.log(`  NOW（固定）：${NOW_ISO}（chapter6.md:202 过期判定用）`);
  console.log(`  来源（transport 常量标注，chapter6.md:204）：`);
  for (const [name, info] of Object.entries(SOURCES)) {
    const extra = info.transport === "pull" ? `，拉取间隔 ${info.pullEvery} tick` : "";
    console.log(`    - ${name.padEnd(17)} ${info.transport.padEnd(4)} ${info.desc}${extra}`);
  }
  console.log(`  PULL_BACKLOG_THRESHOLD = ${PULL_BACKLOG_THRESHOLD}（chapter6.md:204）`);

  const { ingress, trace, peak, acked, logTick } = simulateIngress();
  console.log(`\n[2] ${TICKS} tick 到达与接入模拟（push 直写并确认；pull 攒批按间隔拉取）`);
  for (const line of trace) console.log(line);
  const pushed = [...acked.values()].reduce((a, b) => a + b, 0);
  console.log(`  → 接入日志共 ${ingress.length} 条（拉取型来源积压已清空；推送型 ${pushed} 条全部直达接入日志）`);

  console.log(`\n[3] 原始积压列表（接入日志 ${ingress.length} 条，按入日志顺序）`);
  ingress.forEach((ev, i) => {
    const exp = ev.expiresAt === null ? "——" : ev.expiresAt.slice(11, 19);
    console.log(`  #${String(i + 1).padEnd(2)} ${ev.eid} ${ev.source.padEnd(16)} ${ev.kind.padEnd(7)} corr=${ev.correlation[0].padEnd(13)} occurred=${hm(ev)} expires=${exp} 入日志=t${logTick.get(ev.eid)} | ${ev.label}：${ev.content}`);
  });

  // [4][5][6] 三步消化依次打印：盯计数链条 20 → 17 → 2+7 → 9，与 [7] 摘要行「10 条状态合并为 2 条、7 条消息成批、
  // 3 条过期只记轨迹」逐一对应——这是本 demo 的核心可核对线索。
  const { alive, trajectory } = step1Freshness(ingress);
  console.log(`\n[4] step1 时效（chapter6.md:202）：NOW ≥ expires_at 的事件只记入轨迹，不再唤醒模型`);
  for (const ev of trajectory) {
    console.log(`  - ${ev.eid} ${ev.label}「${ev.content}」expires_at ${ev.expiresAt!.slice(11, 19)} ≤ NOW ${NOW_ISO.slice(11, 19)} → 只记入轨迹，不进模型批次`);
  }
  console.log(`  trajectory 列表 ← [${trajectory.map((e) => `'${e.eid}'`).join(", ")}]（${trajectory.length} 条，仅记录）`);
  console.log(`  其余 ${alive.length} 条进入 step2`);

  const { batch, groups, kept, leftInLog, messages } = step2Merge(alive);
  const nStateIn = [...groups.values()].reduce((a, g) => a + g.length, 0);
  console.log(`\n[5] step2 合并（chapter6.md:203）：kind 区分状态型/消息型`);
  console.log(`  状态型 ${nStateIn} 条按 correlation 对象分组，同组只保留 occurred_at 最新一条：`);
  for (const [key, evs] of groups) {
    const winner = latest(evs);
    console.log(`  - 组 ${key}（${evs.length} 条）→ 保留最新 ${winner.eid}「${winner.content}」（occurred_at ${hm(winner)}）`);
    for (const e of evs) {
      if (e !== winner) console.log(`      · ${e.eid}「${e.content}」（occurred_at ${hm(e)}）→ 中间值留在日志`);
    }
  }
  console.log(`  消息型 ${messages.length} 条全部成批保留、不丢弃：${messages.map((e) => e.eid).join(", ")}`);
  console.log(`  → 批次 ${batch.length} 项 = ${kept.length} 条状态最新 + ${messages.length} 条消息（${leftInLog.length} 条状态中间值留日志）`);

  console.log(`\n[6] step3 背压（chapter6.md:204）：按来源 transport 分流`);
  for (const line of step3Backpressure(peak, acked)) console.log(line);

  console.log(`\n[7] 呈现给模型的批次（chapter6.md:312：状态栏逐项列出，防止只回应最后一条）`);
  for (const line of renderBar(batch)) console.log("  " + line);
  console.log(`  批次摘要：${nStateIn} 条状态合并为 ${kept.length} 条、${messages.length} 条消息成批、${trajectory.length} 条过期只记轨迹（chapter6.md:321）`);

  // [8] 逐项决策查 DECISIONS 表并计数：完成/等待/需澄清的分布（7/1/1）直接决定 [9] 保留哪些项。
  console.log(`\n[8] 逐项处理状态表（chapter6.md:321：处理后记录 完成/等待/需澄清 三态）`);
  const counts: Record<string, number> = { 完成: 0, 等待: 0, 需澄清: 0 };
  batch.forEach((ev, i) => {
    const [status, reason] = DECISIONS[ev.eid];
    counts[status] += 1;
    console.log(`  ${i + 1}/${batch.length} ${ev.eid} ${ev.label}：${ev.content} → ${status}（${reason}）`);
  });
  console.log(`  计数：完成 ${counts["完成"]} / 等待 ${counts["等待"]} / 需澄清 ${counts["需澄清"]}（共 ${batch.length} 项）`);

  // 保留项带原编号（[6/9][8/9]）进入下一轮：编号来自 [7] 的批次序——跨轮引用不漂移，"尚未回应的诉求继续可见"
  // 落成可打印的列表（chapter6.md:312/321）。
  console.log(`\n[9] 下一轮保留项（chapter6.md:321 末句：下一轮继续保留未解决项）`);
  let keepIdx = 0;
  batch.forEach((ev, i) => {
    const [status, reason] = DECISIONS[ev.eid];
    if (status === "等待" || status === "需澄清") {
      keepIdx += 1;
      console.log(`  [保留→下一轮 ${keepIdx}] [未处理事件 ${i + 1}/${batch.length}] ${ev.eid} ${ev.label}：${ev.content} —— ${status}：${reason}`);
    }
  });
  console.log(`  已解决 ${counts["完成"]} 项不再进入下一轮；未解决 ${keepIdx} 项连同原编号保留，让尚未回应的诉求继续可见（chapter6.md:312）`);
  console.log("demo 完成");
}

main();
