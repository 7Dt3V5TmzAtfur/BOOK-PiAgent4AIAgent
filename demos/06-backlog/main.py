#!/usr/bin/env python3
"""06-backlog —— 分派前消化积压：时效过滤、状态型/消息型合并、背压与逐项批次呈现。

机制出处：ai-agent-book/book/chapter6.md
- §接入层 §时效、合并与背压 L198-204：同一条线程上每秒涌来上百个事件时，不该逐条交给模型，
  路由在分派前处理积压（L200）：
  · 时效：过了 expires_at 的事件只记入轨迹，不再唤醒模型（L202）；
  · 合并：状态型事件同一线程积压多条时只把最新一条交给模型，中间值留在日志里；
    消息型事件可以成批交给模型，不能丢弃（L203）；
  · 背压：拉取型来源可以放慢拉取，积压留在来源；推送型来源无法让对方暂停，适配器照常写日志、
    确认，积压转到接入日志，由前两条规则消化（L204）。
- §不支持原生异步时的兼容方案 §逐项处理批量事件 L310-323：多个事件一次进入上下文时模型可能
  只回应最后一条，状态栏逐项列出尚未处理的信息（L312/L314-318）；批次摘要提示构成（L321）；
  处理后记录 完成/等待/需澄清 的状态，下一轮继续保留未解决项（L321 末句）。

needsLLM=false：全程确定性，不调用任何模型/API；纯 stdout，无文件产物。
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import Optional

# ---------------------------------------------------------------- 场景常量

NOW = datetime.fromisoformat("2026-11-23T14:10:00+08:00")  # 固定时钟（chapter6.md:202）
THREAD = "app:conv:conv_88"   # 单线程场景：10 tick 内涌来 20 个事件
TICKS = 10
PULL_BACKLOG_THRESHOLD = 8    # 拉取型来源的积压阈值（chapter6.md:204）

# 来源常量：transport 明确标注 pull / push 两类（chapter6.md:204）
SOURCES = {
    "kafka_orders":     {"desc": "Kafka 订单/报价主题", "transport": "pull", "pull_every": 2},
    "payment_callback": {"desc": "支付回调 Webhook",    "transport": "push"},
    "app_chat":         {"desc": "App 对话回调",        "transport": "push"},
    "sms_gateway":      {"desc": "短信网关回调",        "transport": "push"},
}


@dataclass
class Event:
    """接入日志信封（字段为 chapter6.md:156-166 示例的关键子集）。"""

    eid: str
    source: str
    kind: str                  # "state" 状态型 / "message" 消息型（chapter6.md:203）
    correlation: list          # 涉及的业务对象（chapter6.md:180）
    label: str                 # 呈现用类型名：状态/报价/用户消息/验证码
    content: str
    occurred_at: str           # 来源给出的发生时间（chapter6.md:174）
    expires_at: Optional[str]  # 报价、验证码这类事件才填（chapter6.md:174）
    arrive_tick: int           # 10 tick 模拟中的到达来源时刻

    @property
    def occurred(self) -> datetime:
        return datetime.fromisoformat(self.occurred_at)

    @property
    def expires(self) -> Optional[datetime]:
        return datetime.fromisoformat(self.expires_at) if self.expires_at else None

    def hm(self) -> str:
        return self.occurred_at[11:19]


# 20 个事件：8 条 order:12345 状态型（o7/o8 是 occurred_at 较早、迟到的旧状态）、
# 2 条 payment:9001 状态型、5 条积压期用户消息 + 2 条新用户消息、3 条已过期验证码/报价。
EVENTS = [
    Event("ev-o1", "kafka_orders", "state", ["order:12345"], "状态",
          "订单已申请退款", "2026-11-23T14:00:05+08:00", None, 1),
    Event("ev-o2", "kafka_orders", "state", ["order:12345"], "状态",
          "退款审核通过", "2026-11-23T14:01:10+08:00", None, 1),
    Event("ev-o3", "kafka_orders", "state", ["order:12345"], "状态",
          "退款处理中", "2026-11-23T14:02:45+08:00", None, 1),
    Event("ev-o4", "kafka_orders", "state", ["order:12345"], "状态",
          "退款处理中（进度重推）", "2026-11-23T14:04:20+08:00", None, 1),
    Event("ev-o5", "kafka_orders", "state", ["order:12345"], "状态",
          "退款成功", "2026-11-23T14:05:55+08:00", None, 1),
    Event("ev-o6", "kafka_orders", "state", ["order:12345"], "状态",
          "已退款到账", "2026-11-23T14:06:30+08:00", None, 2),
    Event("ev-o7", "kafka_orders", "state", ["order:12345"], "状态",
          "退款处理中（迟到的旧状态）", "2026-11-23T14:03:10+08:00", None, 2),
    Event("ev-o8", "kafka_orders", "state", ["order:12345"], "状态",
          "退款审核中（迟到的旧状态）", "2026-11-23T14:02:20+08:00", None, 2),
    Event("ev-q1", "kafka_orders", "state", ["order:12345"], "报价",
          "物流报价：3 日达，运费 ¥12", "2026-11-23T13:58:10+08:00",
          "2026-11-23T14:04:00+08:00", 2),
    Event("ev-q2", "kafka_orders", "state", ["order:12345"], "报价",
          "加急报价：1 日达，加价 ¥30", "2026-11-23T13:59:40+08:00",
          "2026-11-23T14:03:00+08:00", 2),
    Event("ev-p1", "payment_callback", "state", ["payment:9001"], "状态",
          "退款受理：预计 1-3 个工作日到账", "2026-11-23T14:01:30+08:00", None, 2),
    Event("ev-p2", "payment_callback", "state", ["payment:9001"], "状态",
          "退款已原路退回", "2026-11-23T14:07:45+08:00", None, 7),
    Event("ev-m1", "app_chat", "message", ["order:12345"], "用户消息",
          "这个订单我想退款", "2026-11-23T14:01:05+08:00", None, 1),
    Event("ev-m2", "app_chat", "message", ["order:12345"], "用户消息",
          "退款原因：商品有质量问题，已附照片", "2026-11-23T14:02:15+08:00", None, 2),
    Event("ev-m3", "app_chat", "message", ["order:12345"], "用户消息",
          "你们多久能到账？", "2026-11-23T14:03:25+08:00", None, 3),
    Event("ev-m4", "app_chat", "message", ["order:12345"], "用户消息",
          "等不及了，能不能加急处理", "2026-11-23T14:05:30+08:00", None, 4),
    Event("ev-m5", "app_chat", "message", ["order:12345"], "用户消息",
          "好的，那我等通知", "2026-11-23T14:07:10+08:00", None, 7),
    Event("ev-m6", "app_chat", "message", ["order:12345"], "用户消息",
          "另外，发票能开电子的吗？", "2026-11-23T14:08:20+08:00", None, 8),
    Event("ev-m7", "app_chat", "message", ["order:12345"], "用户消息",
          "收货地址还是用默认的那个", "2026-11-23T14:09:15+08:00", None, 9),
    Event("ev-c1", "sms_gateway", "message", ["order:12345"], "验证码",
          "短信验证码 309482（用于确认退款操作）", "2026-11-23T14:00:30+08:00",
          "2026-11-23T14:05:30+08:00", 1),
]

# 脚本决策：对批次逐项标注 完成/等待/需澄清（chapter6.md:321）
DECISIONS = {
    "ev-o6": ("完成",   "订单侧最新事实：退款已到账，顾客退款诉求的闭环依据"),
    "ev-p2": ("完成",   "支付侧最新事实：已原路退回，与订单状态相互印证"),
    "ev-m1": ("完成",   "退款诉求已由订单/支付最新状态闭环"),
    "ev-m2": ("完成",   "退款原因与照片已并入退款工单记录"),
    "ev-m3": ("完成",   "到账问题已按 ev-p2 答复：已原路退回"),
    "ev-m4": ("等待",   "加急审核仍在后台进行，下一轮跟踪结果"),
    "ev-m5": ("完成",   "知会性消息，无需新动作"),
    "ev-m6": ("需澄清", "缺发票抬头与税号，需顾客补充后才能开票"),
    "ev-m7": ("完成",   "按默认收货地址执行，无待办"),
}


# ---------------------------------------------------------------- 10 tick 接入模拟

def simulate_ingress():
    """push 直写接入日志并确认来源；pull 按间隔拉取，积压>阈值则间隔×2（chapter6.md:204）。"""
    trace: list[str] = []
    ingress: list[Event] = []                      # 接入日志（只增不改，chapter6.md:186）
    log_tick: dict[str, int] = {}                  # 事件 eid → 实际写入接入日志的 tick
    pending = {n: [] for n, s in SOURCES.items() if s["transport"] == "pull"}
    interval = {n: SOURCES[n]["pull_every"] for n in pending}
    next_pull = dict(interval)
    throttled = {n: False for n in pending}        # 边沿触发：越过阈值只调速一次
    peak: dict[str, int] = {}
    acked: dict[str, int] = {}

    for t in range(1, TICKS + 1):
        arrivals = [ev for ev in EVENTS if ev.arrive_tick == t]
        if arrivals:
            by_src: dict[str, list[Event]] = {}
            for ev in arrivals:
                by_src.setdefault(ev.source, []).append(ev)
            parts = []
            for src, evs in by_src.items():
                if SOURCES[src]["transport"] == "push":
                    ingress.extend(evs)            # 照常写日志
                    for ev in evs:
                        log_tick[ev.eid] = t
                    acked[src] = acked.get(src, 0) + len(evs)
                    parts.append(f"{src}×{len(evs)} → 写入接入日志并确认来源（push）")
                else:
                    pending[src].extend(evs)       # 积压先留在来源
                    peak[src] = max(peak.get(src, 0), len(pending[src]))
                    parts.append(f"{src}×{len(evs)} → 来源积压 {len(pending[src])} 条（pull）")
            trace.append(f"  tick {t}: " + "；".join(parts))
        for src, q in pending.items():             # 拉取型来源按间隔轮询
            if t < next_pull[src]:
                continue
            if len(q) > PULL_BACKLOG_THRESHOLD and not throttled[src]:
                # 首次越过阈值：放慢拉取（间隔×2），本拍不拉，积压继续留在来源，
                # 等拉长后的间隔到期再拉（否则水平触发会让队列永远排空不了）
                old = interval[src]
                interval[src] *= 2                 # 拉取间隔 ×2
                next_pull[src] = t + interval[src]
                throttled[src] = True
                trace.append(f"  tick {t}: {src} 积压 {len(q)} > 阈值 {PULL_BACKLOG_THRESHOLD}"
                             f" → 拉取间隔 {old} tick → {interval[src]} tick；"
                             f"backpressure: pulled slower, backlog stays at source")
            else:
                if q:
                    ingress.extend(q)              # 放慢后的间隔到期，照常拉取，积压清空
                    for ev in q:
                        log_tick[ev.eid] = t
                    trace.append(f"  tick {t}: {src} 拉取 {len(q)} 条进入接入日志，来源积压清空")
                q.clear()
                throttled[src] = False
                next_pull[src] = t + interval[src]
    return ingress, trace, peak, acked, log_tick


# ---------------------------------------------------------------- 三步消化

def step1_freshness(log: list[Event]):
    """时效：NOW ≥ expires_at 的事件只记入轨迹，不进模型批次（chapter6.md:202）。"""
    trajectory: list[Event] = []
    alive: list[Event] = []
    for ev in log:
        if ev.expires is not None and NOW >= ev.expires:
            trajectory.append(ev)
        else:
            alive.append(ev)
    return alive, trajectory


def step2_merge(alive: list[Event]):
    """合并：状态型按 correlation 分组只留最新，消息型全部成批（chapter6.md:203）。"""
    states = [ev for ev in alive if ev.kind == "state"]
    messages = [ev for ev in alive if ev.kind == "message"]
    groups: dict[str, list[Event]] = {}
    for ev in states:
        key = ev.correlation[0] if ev.correlation else ev.eid
        groups.setdefault(key, []).append(ev)
    kept: list[Event] = []
    left_in_log: list[Event] = []
    for key, evs in groups.items():
        winner = max(evs, key=lambda e: e.occurred)   # 只认 occurred_at 最新
        kept.append(winner)
        left_in_log.extend(e for e in evs if e is not winner)  # 中间值留在日志
    kept.sort(key=lambda e: e.occurred)
    messages.sort(key=lambda e: e.occurred)
    batch = kept + messages                            # 2 条状态 + 7 条消息
    return batch, groups, kept, left_in_log, messages


def step3_backpressure(peak: dict, acked: dict) -> list[str]:
    """背压：pull 放慢拉取积压留来源；push 照常写日志确认积压转接入日志（chapter6.md:204）。"""
    lines = []
    for src, info in SOURCES.items():
        transport = info["transport"]
        if transport == "pull":
            lines.append(f"  - {src}（pull，{info['desc']}）：本次来源积压峰值 {peak.get(src, 0)}"
                         f" > 阈值 {PULL_BACKLOG_THRESHOLD} → 拉取间隔 ×2（2→4 tick）")
            lines.append("    backpressure: pulled slower, backlog stays at source")
        else:
            n = acked.get(src, 0)
            lines.append(f"  - {src}（push，{info['desc']}）：{n} 条照常写入接入日志并确认来源，"
                         f"积压转接入日志")
            lines.append("    backpressure: backlog stays in ingress log")
    lines.append("  积压位置结论：拉取型积压留在来源（放慢拉取）；推送型积压落在接入日志，"
                 "由时效/合并两步消化（chapter6.md:204）")
    return lines


def render_bar(batch: list[Event]) -> list[str]:
    """状态栏逐项列出未处理信息（chapter6.md:314-318 格式：[未处理事件 k/N] 类型：内容）。"""
    n = len(batch)
    lines = []
    for i, ev in enumerate(batch, 1):
        if ev.kind == "state":
            lines.append(f"[未处理事件 {i}/{n}] 状态：{ev.correlation[0]} {ev.content}"
                         f"（occurred_at {ev.hm()}）")
        else:
            lines.append(f"[未处理事件 {i}/{n}] {ev.label}：{ev.content}（{ev.hm()}）")
    return lines


# ---------------------------------------------------------------- 主流程

def main() -> None:
    n_total = len(EVENTS)
    print(f"[1] 场景与常量")
    print(f"  线程：{THREAD}（{TICKS} tick 内到达 {n_total} 个事件）")
    print(f"  NOW（固定）：{NOW.isoformat()}（chapter6.md:202 过期判定用）")
    print(f"  来源（transport 常量标注，chapter6.md:204）：")
    for name, info in SOURCES.items():
        extra = f"，拉取间隔 {info['pull_every']} tick" if info["transport"] == "pull" else ""
        print(f"    - {name:<17} {info['transport']:<4} {info['desc']}{extra}")
    print(f"  PULL_BACKLOG_THRESHOLD = {PULL_BACKLOG_THRESHOLD}（chapter6.md:204）")

    ingress, trace, peak, acked, log_tick = simulate_ingress()
    print(f"\n[2] {TICKS} tick 到达与接入模拟（push 直写并确认；pull 攒批按间隔拉取）")
    for line in trace:
        print(line)
    print(f"  → 接入日志共 {len(ingress)} 条（拉取型来源积压已清空；"
          f"推送型 {sum(acked.values())} 条全部直达接入日志）")

    print(f"\n[3] 原始积压列表（接入日志 {len(ingress)} 条，按入日志顺序）")
    for i, ev in enumerate(ingress, 1):
        exp = ev.expires_at[11:19] if ev.expires_at else "——"
        print(f"  #{i:<2} {ev.eid} {ev.source:<16} {ev.kind:<7} corr={ev.correlation[0]:<13}"
              f" occurred={ev.hm()} expires={exp} 入日志=t{log_tick[ev.eid]}"
              f" | {ev.label}：{ev.content}")

    alive, trajectory = step1_freshness(ingress)
    print(f"\n[4] step1 时效（chapter6.md:202）：NOW ≥ expires_at 的事件只记入轨迹，不再唤醒模型")
    for ev in trajectory:
        print(f"  - {ev.eid} {ev.label}「{ev.content}」expires_at {ev.expires_at[11:19]} ≤ NOW"
              f" {NOW.isoformat()[11:19]} → 只记入轨迹，不进模型批次")
    print(f"  trajectory 列表 ← {[ev.eid for ev in trajectory]}（{len(trajectory)} 条，仅记录）")
    print(f"  其余 {len(alive)} 条进入 step2")

    batch, groups, kept, left_in_log, messages = step2_merge(alive)
    n_state_in = sum(len(v) for v in groups.values())
    print(f"\n[5] step2 合并（chapter6.md:203）：kind 区分状态型/消息型")
    print(f"  状态型 {n_state_in} 条按 correlation 对象分组，同组只保留 occurred_at 最新一条：")
    for key, evs in groups.items():
        winner = max(evs, key=lambda e: e.occurred)
        losers = [e for e in evs if e is not winner]
        print(f"  - 组 {key}（{len(evs)} 条）→ 保留最新 {winner.eid}「{winner.content}」"
              f"（occurred_at {winner.hm()}）")
        for e in losers:
            print(f"      · {e.eid}「{e.content}」（occurred_at {e.hm()}）→ 中间值留在日志")
    print(f"  消息型 {len(messages)} 条全部成批保留、不丢弃：{', '.join(e.eid for e in messages)}")
    print(f"  → 批次 {len(batch)} 项 = {len(kept)} 条状态最新 + {len(messages)} 条消息"
          f"（{len(left_in_log)} 条状态中间值留日志）")

    print(f"\n[6] step3 背压（chapter6.md:204）：按来源 transport 分流")
    for line in step3_backpressure(peak, acked):
        print(line)

    print(f"\n[7] 呈现给模型的批次（chapter6.md:312：状态栏逐项列出，防止只回应最后一条）")
    for line in render_bar(batch):
        print("  " + line)
    print(f"  批次摘要：{n_state_in} 条状态合并为 {len(kept)} 条、{len(messages)} 条消息成批、"
          f"{len(trajectory)} 条过期只记轨迹（chapter6.md:321）")

    print(f"\n[8] 逐项处理状态表（chapter6.md:321：处理后记录 完成/等待/需澄清 三态）")
    counts = {"完成": 0, "等待": 0, "需澄清": 0}
    for i, ev in enumerate(batch, 1):
        status, reason = DECISIONS[ev.eid]
        counts[status] += 1
        print(f"  {i}/{len(batch)} {ev.eid} {ev.label}：{ev.content} → {status}（{reason}）")
    print(f"  计数：完成 {counts['完成']} / 等待 {counts['等待']} / 需澄清 {counts['需澄清']}"
          f"（共 {len(batch)} 项）")

    print(f"\n[9] 下一轮保留项（chapter6.md:321 末句：下一轮继续保留未解决项）")
    keep_idx = 0
    for i, ev in enumerate(batch, 1):
        status, reason = DECISIONS[ev.eid]
        if status in ("等待", "需澄清"):
            keep_idx += 1
            print(f"  [保留→下一轮 {keep_idx}] [未处理事件 {i}/{len(batch)}] {ev.eid} "
                  f"{ev.label}：{ev.content} —— {status}：{reason}")
    print(f"  已解决 {counts['完成']} 项不再进入下一轮；未解决 {keep_idx} 项连同原编号保留，"
          f"让尚未回应的诉求继续可见（chapter6.md:312）")
    print("demo 完成")


if __name__ == "__main__":
    main()
