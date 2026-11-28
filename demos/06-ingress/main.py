#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
06-ingress —— 接入层统一信封 demo（机制本体：单文件 Python，仅 stdlib）

对应 ai-agent-book/book/chapter6.md §接入层：多种来源，一种事件（L133-214）：
  - 统一信封字段照 L156-166；webhook/kafka 的 reply=null 照 L173
  - dedupe_key 三种语义（L171）：客户端消息 ID / 投递 ID·分区与位点 / 业务幂等键（退款单号+状态）
  - 接入层只在线程内承诺顺序（L178）；迟到的旧状态靠 occurred_at 识别，只记轨迹不改任务状态
  - 关联关系另设 correlation 字段表达，不改写线程（L180）
  - 适配器先写接入日志、后确认来源（L184）；接入日志只增不改（L186）
  - 四来源走查（L208-212）；第 4 步是接入层去重的边界（L214）

运行：python3 main.py [A|B]   （缺省跑 config-A、config-B 两档并对比；入口垫片 main.ts 转发到这里）
"""
import hashlib
import hmac
import json
import os
import sys
import time
from datetime import datetime

DEMO_DIR = os.path.dirname(os.path.abspath(__file__))
SANDBOX = os.path.join(DEMO_DIR, "sandbox")          # 运行时文件全部限制在 demo 目录 sandbox/ 内
DAY = "2026-11-23"
T1 = "2026-11-23T14:02:09+08:00"                     # 消息①，书 L165 示例时间
T3 = "2026-11-23T14:02:41+08:00"                     # 消息③「算了，换货吧」
T4 = "2026-11-23T14:03:12+08:00"                     # 消息④ 主管点击「同意」
T5 = "2026-11-23T14:05:30+08:00"                     # 消息⑤ webhook「退款成功」
T7 = "2026-11-23T14:05:29.500000+08:00"              # 消息⑦ kafka，occurred_at 早于 ⑤ 0.5 秒

# 去重键语义（chapter6.md:171/211）：config-A = webhook 与 kafka 都从载荷取业务幂等键「退款单号+状态」，
# Kafka 事件在接入时被挡下；config-B = 各按投递 ID / 分区与位点，两条都进日志，运行时靠任务状态兜底。
# app_chat 固定客户端消息 ID（用户对话相反，L171 末句）；wecom 固定事件 ID（L145）。
DEDUPE_CONFIG = {
    "config-A": {"webhook": "business", "kafka": "business"},
    "config-B": {"webhook": "delivery", "kafka": "offset"},
}
WEBHOOK_SECRET = b"whsec_payment_2026"               # webhook HMAC 共享密钥
APP_TOKEN, WECOM_TOKEN, KAFKA_TOKEN = "tok_app_conv_88", "tok_wecom_after_sales", "tok_kafka_order_svc"


def ts() -> str:
    """真实时钟，用于打印 written→acked 的先后（chapter6.md:184）。"""
    return time.strftime("%H:%M:%S", time.localtime()) + f".{int(time.time() * 1000) % 1000:03d}"


def iso(s: str) -> datetime:
    return datetime.fromisoformat(s)


def short_id(*parts: str) -> str:
    return "evt_" + hashlib.sha1("|".join(parts).encode("utf-8")).hexdigest()[:4]


def sign_webhook(payload: dict) -> str:
    body = json.dumps(payload, sort_keys=True, ensure_ascii=False)
    return hmac.new(WEBHOOK_SECRET, body.encode("utf-8"), hashlib.sha256).hexdigest()


class RefundTask:
    """任务状态由运行时维护（chapter6.md:194）；来源进度归适配器、分派进度归路由（L188-196）。"""

    def __init__(self):
        self.tid = None
        self.subscribed_threads = []      # 任务按关联对象订阅相关线程（L180/208）
        self.correlations = set()         # 按卡片标识补上关联对象（L209）
        self.card_ref = None              # 卡片标识记入任务（L209）
        self.state = "OPEN"
        self.states_seen = {}             # 同名状态事件 → 已处理的 occurred_at（L178 迟到旧状态判据）
        self.trajectory = []              # 只记轨迹、不唤醒模型的事件（L178/211）

    def subscribe(self, thread: str, note: bool = True) -> str:
        if thread in self.subscribed_threads:
            return ""
        self.subscribed_threads.append(thread)
        return "｜任务订阅该线程（按关联对象，chapter6.md:180）" if note else ""


class Runtime:
    """seen-set 去重 + 接入日志（只增不改，L186）+ 按 thread 分组的运行时处理（L178）。"""

    def __init__(self, label: str):
        self.label = label
        self.seen = set()                                  # 运行时维护的 seen-set（按 dedupe_key）
        self.log_path = os.path.join(SANDBOX, f"ingress_log_{label}.jsonl")
        self.raw_dir = os.path.join(SANDBOX, label)        # raw_ref 形如 raw/2026-11-23/app/msg_1029.json
        os.makedirs(self.raw_dir, exist_ok=True)
        if os.path.exists(self.log_path):
            os.remove(self.log_path)                       # 每档从干净状态重放
        self.log_lines = []
        self.threads = {}                                  # thread -> [(到达序, 标记)]，跨线程可交错
        self.thread_last_text = {}                         # thread -> 上一条消息摘要（线程内顺序承诺，L178）
        self.arrival = 0
        self.task = RefundTask()
        self.stats = {"written": 0, "deduped": 0, "trajectory": 0, "rejected": 0}

    def append_log(self, env: dict) -> int:
        with open(self.log_path, "a", encoding="utf-8") as f:   # append-only，只增不改（chapter6.md:186）
            f.write(json.dumps(env, ensure_ascii=False) + "\n")
        self.log_lines.append(env)
        return len(self.log_lines)

    def process(self, env: dict, marker: str) -> None:
        self.arrival += 1
        th = env["thread"]
        self.threads.setdefault(th, []).append((self.arrival, marker))
        n = len(self.threads[th])
        summary = env["content"].get("text") or env["content"].get("state")
        if env["kind"] == "message":
            self._process_message(env, th, n, summary)
        else:
            self._process_status(env, th, n)

    def _process_message(self, env: dict, th: str, n: int, summary: str) -> None:
        prev = self.thread_last_text.get(th)
        self.thread_last_text[th] = summary
        if self.task.tid is None:
            # 步骤 1：路由按 correlation 创建退款任务，任务订阅对话线程（chapter6.md:208）
            self.task.tid = "task_refund_" + env["correlation"][0].split(":")[1]
            self.task.subscribed_threads.append(th)
            self.task.conversation_reply = env["reply"]    # 步骤 5 顾客通知用的 reply 句柄（chapter6.md:212）
            print(f"   线程处理：thread={th}（线程首条；chapter6.md:178 接入层只在线程内承诺顺序）")
            print(f"   运行时（模拟）：路由按 correlation={env['correlation']} 创建退款任务 {self.task.tid}"
                  f"，任务订阅该线程（chapter6.md:208）；模型唤醒 → 金额超权限，发企业微信确认卡片 card_301，"
                  f"卡片标识记入任务（chapter6.md:209）")
            self.task.card_ref = "card_301"
            return
        sub = self.task.subscribe(th)
        order = ("线程首条" if prev is None else
                 f"上一条「{prev}」→ 本条「{summary}」按到达顺序处理，未颠倒（chapter6.md:178）")
        print(f"   线程处理：thread={th}（线程内到达序 #{n}，{order}）{sub}")
        if env["source"]["type"] == "wecom_card":
            self.task.correlations.add("refund:RF-9012")
            self.task.state = "REFUND_REQUESTED"
            print(f"   运行时（模拟）：按卡片标识 {self.task.card_ref} 补上关联对象 refund:RF-9012"
                  f"（chapter6.md:209）；模型唤醒 → 主管已同意，调用退款接口，任务状态=REFUND_REQUESTED")
        else:
            self.task.trajectory.append(f"{env['content']['text']}（顾客补充，消息型事件）")
            print(f"   运行时（模拟）：消息型事件成批不丢弃（chapter6.md:203）；"
                  f"模型唤醒 → 轨迹 += 「{env['content']['text']}」")

    def _process_status(self, env: dict, th: str, n: int) -> None:
        if self.task.tid is None:                          # 防御：状态先于对话到达时也建任务
            self.task.tid = "task_refund_" + env["correlation"][0].split(":")[1]
        sub = self.task.subscribe(th)
        print(f"   线程处理：thread={th}（{'线程首条' if n == 1 else f'线程内到达序 #{n}'}；"
              f"状态型事件，chapter6.md:203）{sub}")
        state = env["content"]["state"]
        prev_at = self.task.states_seen.get(state)
        late = prev_at is not None and iso(env["occurred_at"]) < iso(prev_at)
        confirmed = self.task.state == "REFUND_CONFIRMED"
        suppress = False
        if late:
            suppress = True
            print(f"   运行时判定 1（chapter6.md:178 迟到旧状态）：occurred_at={env['occurred_at']} "
                  f"早于已处理同名状态事件 {state}@{prev_at} → 只记轨迹，不改任务状态")
        if confirmed:
            suppress = True
            print(f"   运行时判定 2（chapter6.md:211）：任务里退款已确认 → 只记入轨迹，不唤醒模型")
        if suppress:
            self.stats["trajectory"] += 1
            self.task.trajectory.append(f"{env['content'].get('text') or state}（只记轨迹，不唤醒模型）")
            return
        self.task.states_seen[state] = env["occurred_at"]
        self.task.state = "REFUND_CONFIRMED" if state == "REFUND_SUCCESS" else state
        print(f"   运行时：状态型事件 {state} → 任务状态={self.task.state}"
              f"（登记 occurred_at={env['occurred_at']}）")
        if state == "REFUND_SUCCESS":
            self.notify_customer(env)

    def notify_customer(self, env: dict) -> None:
        # 步骤 5：回调和 Kafka 都没有 reply，运行时用第 1 步对话线程信封的 reply 通知顾客（chapter6.md:212）
        order = env["correlation"][0].split(":")[1]
        amount = env["content"].get("amount")
        money = f"¥{amount:.2f} 原路退回" if amount is not None else "退款已原路退回"
        reply = json.dumps(self.task.conversation_reply, ensure_ascii=False)
        print(f"   顾客通知：取步骤 1 对话线程信封的 reply={reply}，经 App 出站适配器通知顾客"
              f"（chapter6.md:212）→ 「订单 {order} 退款成功（{env['content']['state']}），{money}」")

    def print_summary(self) -> None:
        view = "  ".join(f"{th}=[{' '.join(f'#{s}{m}' for s, m in evs)}]"
                         for th, evs in self.threads.items())
        print(f"   线程视图（四来源四线程，chapter6.md:180；到达序交错可见，线程内不颠倒）：{view}")
        print(f"   任务状态：{self.task.tid}={self.task.state} ｜订阅线程 {len(self.task.subscribed_threads)} 条"
              f" ｜轨迹={self.task.trajectory}")
        s = self.stats
        print(f"   统计 {self.label}：入日志={s['written']}  被去重={s['deduped']}  只记轨迹={s['trajectory']}")


class Adapter:
    """每个适配器只做三件事：verify（未验证拒收）→ build_envelope → deliver（先写日志后确认）。"""
    name = "?"
    semantic = "?"

    def verify(self, raw: dict):
        raise NotImplementedError

    def build_envelope(self, raw: dict) -> dict:
        raise NotImplementedError

    def ack(self, raw: dict, duplicate: bool):
        raise NotImplementedError

    def save_raw(self, rt: Runtime, env: dict, raw: dict) -> None:
        # raw_ref：原样保存的原始载荷（chapter6.md:172）；只增不改，同一投递不重写
        path = os.path.join(rt.raw_dir, env["raw_ref"])
        if not os.path.exists(path):
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8") as f:
                f.write(json.dumps(raw, ensure_ascii=False, sort_keys=True))

    def deliver(self, rt: Runtime, raw: dict, marker: str = "") -> None:
        ok, why = self.verify(raw)
        if not ok:
            rt.stats["rejected"] += 1
            print(f"   [{self.name}] {marker} verify ✗ {why}：不写日志、不 ack（chapter6.md:170）")
            return
        env = self.build_envelope(raw)
        key = env["dedupe_key"]
        dup = key in rt.seen
        print(f"   [{self.name}] 信封 {json.dumps(env, ensure_ascii=False)}")
        print(f"        verify ✓ ｜去重结果：{'重复（命中 seen-set，不写日志）' if dup else '新事件'}"
              f"（dedupe_key={key}｜语义={self.semantic}）")
        if dup:
            rt.stats["deduped"] += 1
            how, when = self.ack(raw, True)
            print(f"        written → 跳过：去重键挡下重投（chapter6.md:184 每个事件至少进日志一次，重投由去重键挡掉）")
            print(f"        acked   → {how} @ {when}（仍确认来源，止住继续重投）")
            print(f"   线程处理：无 —— 未进入接入日志")
            return
        self.save_raw(rt, env, raw)
        seq = rt.append_log(env)
        rt.seen.add(key)
        rt.stats["written"] += 1
        print(f"        written → 接入日志 L{seq}（只增不改，chapter6.md:186）")
        how, when = self.ack(raw, False)
        print(f"        acked   → {how} @ {when}（先写日志、后确认，chapter6.md:184）")
        rt.process(env, marker)


def _token_ok(raw: dict, field: str, expected: str) -> bool:
    return hmac.compare_digest(str(raw.get(field, "")), expected)


class AppChatAdapter(Adapter):
    """App 长连接消息：dedupe=客户端消息 ID（chapter6.md:145/171），线程=一段对话（L178），reply=原对话（L148）。"""
    name = "app_chat"
    semantic = "客户端消息 ID（顾客两次说“退款”是两条消息，chapter6.md:171）"

    def verify(self, raw: dict):
        return _token_ok(raw, "conn_token", APP_TOKEN), "连接令牌不匹配（未验证，拒收）"

    def build_envelope(self, raw: dict) -> dict:
        thread = f"app:conv:{raw['conv_id']}"
        return {
            "id": short_id("app_chat", raw["msg_id"]),
            "source": {"type": "app_chat", "sender": raw["sender"], "verified": True},
            "dedupe_key": f"app:msg:{raw['msg_id']}",
            "thread": thread,
            "kind": "message",
            "correlation": [f"order:{raw['order_num']}"],
            "content": {"type": "text", "text": raw["text"]},
            "raw_ref": f"raw/{DAY}/app/{raw['msg_id']}.json",
            "reply": {"via": "app_chat", "target": thread},
            "occurred_at": raw["occurred_at"],
            "expires_at": None,
        }

    def ack(self, raw: dict, duplicate: bool):
        return "客户端回执" + ("（重复消息，回执已收到）" if duplicate else ""), ts()


class WeComCardAdapter(Adapter):
    """企业微信卡片点击：dedupe=事件 ID（chapter6.md:145），线程=卡片（来源自己的顺序单元），reply=原对话。"""
    name = "wecom_card"
    semantic = "事件 ID（消息 ID、事件 ID，chapter6.md:145）"

    def verify(self, raw: dict):
        return _token_ok(raw, "token", WECOM_TOKEN), "渠道令牌不匹配（未验证，拒收）"

    def build_envelope(self, raw: dict) -> dict:
        return {
            "id": short_id("wecom", raw["event_id"]),
            "source": {"type": "wecom_card", "sender": raw["clicker"], "verified": True},
            "dedupe_key": f"wecom:evt:{raw['event_id']}",
            "thread": f"wecom:card:{raw['card_id']}",
            "kind": "message",                          # 主管的点击是消息型事件（chapter6.md:203）
            "correlation": [f"order:{raw['order_num']}"],
            "content": {"type": "card_action", "card_id": raw["card_id"], "action": raw["action"]},
            "raw_ref": f"raw/{DAY}/wecom/{raw['event_id']}.json",
            "reply": {"via": "wecom", "target": f"wecom:group:{raw['group']}"},
            "occurred_at": raw["occurred_at"],
            "expires_at": None,
        }

    def ack(self, raw: dict, duplicate: bool):
        return "时限内返回成功" + ("（重复点击）" if duplicate else ""), ts()


class PaymentWebhookAdapter(Adapter):
    """支付回调：带投递 ID 与 HMAC 签名；没有回复路径，reply=null（chapter6.md:173）。"""
    name = "payment_webhook"

    def __init__(self, dedupe_mode: str):
        self.dedupe_mode = dedupe_mode
        self.semantic = ("业务幂等键：退款单号+状态（chapter6.md:171）" if dedupe_mode == "business"
                         else "投递 ID（标识同一次投递，chapter6.md:171）")

    def verify(self, raw: dict):
        ok = hmac.compare_digest(str(raw.get("sig", "")), sign_webhook(raw.get("payload", {})))
        return ok, "HMAC 签名不匹配（未验证，拒收）"

    def build_envelope(self, raw: dict) -> dict:
        p = raw["payload"]
        rid, st = p["refund_id"], p["state"]
        key = (f"biz:refund:{rid}:{st}" if self.dedupe_mode == "business"
               else f"webhook:delivery:{raw['delivery_id']}")
        return {
            "id": short_id("webhook", raw["delivery_id"]),
            "source": {"type": "payment_webhook", "sender": "payment-svc", "verified": True},
            "dedupe_key": key,
            "thread": f"payment:refund:{rid}",           # webhook 不保证顺序，取退款单为顺序单元（chapter6.md:178）
            "kind": "status",                            # 状态型事件：描述退款状态的当前值（chapter6.md:203）
            "correlation": [p["order"], f"refund:{rid}"],
            "content": {"type": "refund_status", "refund_id": rid, "state": st, "amount": p.get("amount")},
            "raw_ref": f"raw/{DAY}/webhook/{raw['delivery_id']}.json",
            "reply": None,                               # 支付回调没有回复路径（chapter6.md:173）
            "occurred_at": raw["occurred_at"],
            "expires_at": None,
        }

    def ack(self, raw: dict, duplicate: bool):
        return "返回 2xx" + ("（重复投递仍按成功应答，止住重试）" if duplicate else ""), ts()


class KafkaOrderAdapter(Adapter):
    """Kafka 分区事件：dedupe=分区与位点或业务幂等键；线程=分区键（chapter6.md:178）；reply=null（L173）。"""
    name = "kafka_order"

    def __init__(self, dedupe_mode: str):
        self.dedupe_mode = dedupe_mode
        self.semantic = ("业务幂等键：退款单号+状态（chapter6.md:171）" if dedupe_mode == "business"
                         else "分区与位点（topic+partition+offset，chapter6.md:145/171）")

    def verify(self, raw: dict):
        return _token_ok(raw, "token", KAFKA_TOKEN), "消费者令牌不匹配（未验证，拒收）"

    def build_envelope(self, raw: dict) -> dict:
        p = raw["payload"]
        rid, st = p["refund_id"], p["state"]
        key = (f"biz:refund:{rid}:{st}" if self.dedupe_mode == "business"
               else f"kafka:{raw['topic']}:p{raw['partition']}@{raw['offset']}")
        return {
            "id": short_id("kafka", raw["topic"], str(raw["partition"]), str(raw["offset"])),
            "source": {"type": "kafka", "sender": "order-svc", "verified": True,
                       "topic": raw["topic"], "partition": raw["partition"], "offset": raw["offset"]},
            "dedupe_key": key,
            "thread": f"kafka:{raw['topic']}:key={raw['key']}",   # 分区键映射为 thread（chapter6.md:178）
            "kind": "status",
            "correlation": [p["order"], f"refund:{rid}"],
            "content": {"type": "refund_status", "refund_id": rid, "state": st},
            "raw_ref": f"raw/{DAY}/kafka/{raw['topic']}-p{raw['partition']}-{raw['offset']}.json",
            "reply": None,                                # Kafka 没有回复路径（chapter6.md:173）
            "occurred_at": raw["occurred_at"],
            "expires_at": None,
        }

    def ack(self, raw: dict, duplicate: bool):
        return "提交位点" + ("（重复事件不重复消费）" if duplicate else ""), ts()


def scenario_messages():
    """默认场景 = chapter6.md:208-212 退款走查，按顺序 7 条原始消息（各自清空状态重放）。"""
    wpay = {"refund_id": "RF-9012", "order": "order:12345", "state": "REFUND_SUCCESS", "amount": 129.00}
    kpay = {"refund_id": "RF-9012", "order": "order:12345", "state": "REFUND_SUCCESS"}
    return [
        ("①", "app_chat", {"conn_token": APP_TOKEN, "conv_id": "conv_88", "sender": "user:u_5521",
                           "msg_id": "msg_1029", "text": "这个订单我想退款", "order_num": "12345",
                           "occurred_at": T1}, "App 长连接「这个订单我想退款」(msg_1029)"),
        ("②", "app_chat", {"conn_token": APP_TOKEN, "conv_id": "conv_88", "sender": "user:u_5521",
                           "msg_id": "msg_1029", "text": "这个订单我想退款", "order_num": "12345",
                           "occurred_at": T1}, "App 重发同 msg_1029（同客户端消息 ID）"),
        ("③", "app_chat", {"conn_token": APP_TOKEN, "conv_id": "conv_88", "sender": "user:u_5521",
                           "msg_id": "msg_1030", "text": "算了，换货吧", "order_num": "12345",
                           "occurred_at": T3}, "App 长连接「算了，换货吧」(msg_1030)"),
        ("④", "wecom", {"token": WECOM_TOKEN, "group": "cs_after_sales", "event_id": "evt_card_301_click",
                        "card_id": "card_301", "clicker": "user:boss_wang", "action": "同意",
                        "order_num": "12345", "occurred_at": T4}, "企业微信卡片点击「同意」(evt_card_301_click)"),
        ("⑤", "webhook", {"delivery_id": "d1", "sig": sign_webhook(wpay), "payload": wpay,
                          "occurred_at": T5}, "支付回调「退款成功」(投递 ID=d1)"),
        ("⑥", "webhook", {"delivery_id": "d1", "sig": sign_webhook(wpay), "payload": wpay,
                          "occurred_at": T5}, "支付回调重发（同投递 ID=d1）"),
        ("⑦", "kafka", {"token": KAFKA_TOKEN, "topic": "orders", "partition": 3, "offset": 1042,
                        "key": "order:12345", "payload": kpay, "occurred_at": T7},
         "Kafka「订单已退款」(orders p3@1042，occurred_at 早于⑤ 0.5 秒)"),
    ]


def run_config(label: str) -> Runtime:
    mode = DEDUPE_CONFIG[label]
    adapters = {"app_chat": AppChatAdapter(), "wecom": WeComCardAdapter(),
                "webhook": PaymentWebhookAdapter(mode["webhook"]), "kafka": KafkaOrderAdapter(mode["kafka"])}
    rt = Runtime(label)
    for marker, src, raw, note in scenario_messages():
        print(f"--- 消息{marker} {note} ---")
        adapters[src].deliver(rt, raw, marker)
    return rt


def print_comparison(results: dict) -> None:
    print("接入日志 JSONL 全文（只增不改的收件箱，chapter6.md:186；按写入顺序 L1..Ln）：")
    for label, rt in results.items():
        print(f"--- {label} · sandbox/ingress_log_{label}.jsonl ---")
        for i, env in enumerate(rt.log_lines, 1):
            print(f"L{i} {json.dumps(env, ensure_ascii=False)}")
    a, b = results["config-A"].stats, results["config-B"].stats
    print("统计对比（chapter6.md:211：同一条 Kafka 事件，两种去重键声明 → 两种去向）：")
    print(f"   指标        config-A   config-B")
    print(f"   入日志数    {a['written']:<11}{b['written']}")
    print(f"   被去重数    {a['deduped']:<11}{b['deduped']}")
    print(f"   只记轨迹数  {a['trajectory']:<11}{b['trajectory']}")
    print("   边界（chapter6.md:214）：能挡住哪些重复，取决于适配器声明了什么去重键；"
          "没挡住的（config-B 的 Kafka 事件），靠任务状态判断。")


def selftest() -> None:
    print("[4] 自检：未验证的消息拒收（“已验证”由适配器依据签名、令牌判断，chapter6.md:170；不计入上面统计）")
    rt = Runtime("selftest")
    bad_hook = {"delivery_id": "dX", "payload": {"refund_id": "RF-9012", "state": "REFUND_SUCCESS"},
                "sig": "00" * 32, "occurred_at": T5}
    PaymentWebhookAdapter("delivery").deliver(rt, bad_hook, "自检-a")
    bad_app = {"conn_token": "tok_wrong", "conv_id": "conv_88", "sender": "user:u_5521",
               "msg_id": "msg_hack", "text": "冒充顾客", "order_num": "12345", "occurred_at": T1}
    AppChatAdapter().deliver(rt, bad_app, "自检-b")
    print(f"   自检运行时接入日志行数 = {len(rt.log_lines)}（应为 0：未验证的消息不写日志）")


def main() -> None:
    os.makedirs(SANDBOX, exist_ok=True)
    only = sys.argv[1].upper() if len(sys.argv) > 1 else None
    if only not in (None, "A", "B"):
        print(f"未知参数 {sys.argv[1]}（可选 A / B；缺省跑两档并对比）")
        sys.exit(2)
    print("06-ingress —— 接入层统一信封：三种去重键语义、线程内顺序承诺、先写日志后确认")
    print("[1] 构建接入层：四个适配器 verify → build_envelope → deliver；运行时维护 seen-set 按 dedupe_key 去重")
    print("    语义（chapter6.md:171）：app_chat=客户端消息 ID ｜ wecom=事件 ID ｜ webhook/kafka=随 DEDUPE_CONFIG 切换")
    print(f"    DEDUPE_CONFIG = {json.dumps(DEDUPE_CONFIG, ensure_ascii=False)}")
    print("    接入日志 sandbox/ingress_log_<config>.jsonl：先写日志后确认（chapter6.md:184），只增不改（chapter6.md:186）")
    results = {}
    if only in (None, "A"):
        print("\n[2] config-A 重放 7 条原始消息（webhook+kafka=业务幂等键；预期 Kafka「订单已退款」在接入时被挡下，chapter6.md:211）")
        results["config-A"] = run_config("config-A")
        results["config-A"].print_summary()
    if only in (None, "B"):
        print("\n[3] 清空状态，config-B 重放同 7 条（webhook=投递 ID，kafka=分区与位点；预期 Kafka 事件进日志、运行时只记轨迹，chapter6.md:211）")
        results["config-B"] = run_config("config-B")
        results["config-B"].print_summary()
    selftest()
    if only is None:
        print("\n[5] 接入日志全文与统计对比")
        print_comparison(results)
    print("\ndemo 完成")


if __name__ == "__main__":
    main()
