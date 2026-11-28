#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
06-recovery —— 三种进度分离与三类崩溃故障（机制本体：单文件 Python，仅 stdlib）

对应 ai-agent-book/book/chapter6.md：
  §接入层·确认时机与进度分离 L184/L188-196：先写日志后确认；三种进度表（L190-194）；
    outbox：发送前记发送意图+幂等键，收到渠道回执再标记完成；重放只影响分派进度（L196）
  §从邮件事件建立基本循环 L257-284：回执铁律（L259）；三类故障（L275-277）；
    验收标准（L279）；本地文件模拟 SQS/邮箱（L281）
  §可靠处理异步任务 L355：延迟 tool.result 携带原 call_id，映射到对应任务，数据到达后继续决策

全程确定性：无网络、无 API、无随机；崩溃 = 进程内 CrashError；重启 = 重新加载状态文件 + 从接入日志重放。
运行：python3 main.py   （入口垫片 main.ts 转发到这里；node main.ts 等价）
"""
import hashlib
import json
import os
from datetime import datetime, timedelta, timezone

DEMO_DIR = os.path.dirname(os.path.abspath(__file__))
STATE = os.path.join(DEMO_DIR, "sandbox", "state")
F = {name: os.path.join(STATE, fname) for name, fname in {
    "log": "ingress_log.jsonl", "queue": "queue_state.json", "dispatch": "dispatch_state.json",
    "tasks": "task_state.json", "sent": "sent_log.jsonl", "chan": "channel_state.json"}.items()}
TZ = timezone(timedelta(hours=8))
_now = 0


class CrashError(Exception):
    pass


def crash(point):
    raise CrashError(point)


def tick(ms):
    global _now
    _now += ms


def iso():
    base = datetime(2026, 11, 23, 14, 0, 0, tzinfo=TZ).timestamp() * 1000
    return datetime.fromtimestamp((base + _now) / 1000, TZ).isoformat()


# ---------- 文件层（本地文件模拟，chapter6.md:281） ----------
def read_json(path, fallback):
    if not os.path.exists(path):
        return fallback
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def write_json(path, value):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(value, f, ensure_ascii=False, indent=1)
        f.write("\n")


def append_line(path, rec):
    with open(path, "a", encoding="utf-8") as f:
        f.write(json.dumps(rec, ensure_ascii=False) + "\n")


def read_lines(path):
    if not os.path.exists(path):
        return []
    with open(path, encoding="utf-8") as f:
        return [json.loads(l) for l in f.read().splitlines() if l.strip()]


def digest(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()[:10]


# ---------- 接入日志（只增不改）与去重（chapter6.md:184/186） ----------
def log_records():
    return read_lines(F["log"])


def log_events():
    return [r for r in log_records() if r["kind"] == "event"]


def log_seq():
    return len(log_records()) + 1


def env_count(dedupe_key):
    return sum(1 for r in log_events() if r["envelope"]["dedupe_key"] == dedupe_key)


def notes_named(name):
    return [r for r in log_records() if r.get("note") == name]


def note(rec):
    append_line(F["log"], dict({"seq": log_seq(), "kind": "note", "at": _now}, **rec))


def ingest(env):
    """适配器写接入日志；同 dedupe_key 已存在则不写——重投的那一次由去重键挡掉（chapter6.md:184）。"""
    if env_count(env["dedupe_key"]):
        return False
    append_line(F["log"], {"seq": log_seq(), "kind": "event", "at": _now, "envelope": env})
    return True


# ---------- 来源进度：SQS 模拟，可见性超时/接收句柄/消息组顺序（chapter6.md:281） ----------
def load_queue():
    return read_json(F["queue"], {"visibility_timeout_ms": 30000, "messages": []})


def save_queue(q):
    write_json(F["queue"], q)


def sqs_receive(q):
    """读取：可见且未删除的消息转为在途，换新接收句柄，起算可见性超时。"""
    got = []
    for m in q["messages"]:
        if m["status"] != "deleted" and _now >= m["visible_at"]:
            m["deliver_count"] += 1
            m["handle"] = "rh#%s#%d" % (m["message_id"], m["deliver_count"])
            m["status"] = "inflight"
            m["visible_at"] = _now + q["visibility_timeout_ms"]
            got.append(m)
    save_queue(q)
    return got


def sqs_delete(q, m):
    m["status"] = "deleted"
    m["handle"] = None
    save_queue(q)


# ---------- 分派进度（路由维护）与任务状态（运行时维护），chapter6.md:193-194 ----------
def load_dispatch():
    return read_json(F["dispatch"], {"dispatched": {}})


def save_dispatch(d):
    write_json(F["dispatch"], d)


def load_tasks():
    return read_json(F["tasks"], {"tasks": {}, "outbox": []})


def save_tasks(t):
    write_json(F["tasks"], t)


def load_qdt():
    return load_queue(), load_dispatch(), load_tasks()


def log_at(event_id):
    for r in log_events():
        if r["envelope"]["id"] == event_id:
            return r["at"]
    return _now


def route_event(env, disp, ts):
    """路由：分派进度 = 日志中的事件已交给哪些任务；同一事件只分派一次。"""
    hit = disp["dispatched"].get(env["id"])
    if hit:
        return hit["task_id"]
    exist = next((t for t in ts["tasks"].values() if t["thread"] == env["thread"]), None)
    tid = exist["id"] if exist else "T-%d" % (len(ts["tasks"]) + 1)
    if not exist:
        ts["tasks"][tid] = {"id": tid, "thread": env["thread"], "correlation": env["correlation"],
                            "status": "running", "notes": [], "pending_calls": []}
    disp["dispatched"][env["id"]] = {"task_id": tid, "at": log_at(env["id"])}
    return tid


def replay(disp, ts):
    """重放：只重建分派进度（chapter6.md:196），来源进度与任务状态不动。
    崩溃时已入日志但尚未分派的事件列为待分派，由运行时补分派。"""
    disp["dispatched"] = {}
    pending = []
    for r in log_events():
        env = r["envelope"]
        t = next((x for x in ts["tasks"].values() if x["thread"] == env["thread"]), None)
        if t is None:
            pending.append(env["id"])
        else:
            disp["dispatched"][env["id"]] = {"task_id": t["id"], "at": r["at"]}
    save_dispatch(disp)
    return len(disp["dispatched"]), pending


def restart(label):
    """同进程“重启” = 重新加载全部状态文件 + 从接入日志重放（规格指定，不依赖真实子进程）。"""
    q, disp, ts = load_qdt()
    rebuilt, pending = replay(disp, ts)
    extra = ("，另有 %d 条已入日志但未分派：%s → 运行时补分派" % (len(pending), ",".join(pending))) if pending else "，待分派 0 条"
    print("  ↻ 重启(%s)：重新加载 6 个状态文件；从接入日志重放 → 分派进度重建 %d 条%s" % (label, rebuilt, extra))
    print("    （重放只影响分派进度，chapter6.md:196；来源进度与任务状态未被重放改动）")
    return q, disp, ts


# ---------- 运行时：outbox 规矩（chapter6.md:196/259）与确定性任务处理 ----------
def channel_send(e):
    """真正发出；发出后、渠道回执记录前是崩溃窗口（chapter6.md:277）。"""
    e["receipt_status"] = "sent_awaiting_receipt"
    if e["channel"] == "email":
        e["sent_ref"] = "smtp-%04d" % (len(read_lines(F["sent"])) + 1)
        append_line(F["sent"], {"message_id": e["sent_ref"], "idem_key": e["idem_key"],
                                "to": e["target"], "subject": e["intent"], "sent_at": iso()})
    elif e["channel"] == "app_chat":
        c = read_json(F["chan"], {"app_idem": {}, "sms_sent_count": 0})
        e["sent_ref"] = "app_msg_%d" % (len(c["app_idem"]) + 1)
        c["app_idem"][e["idem_key"]] = e["sent_ref"]
        write_json(F["chan"], c)
    else:  # sms：无幂等键、无已发送记录可查（chapter6.md:281）
        c = read_json(F["chan"], {"app_idem": {}, "sms_sent_count": 0})
        c["sms_sent_count"] += 1
        write_json(F["chan"], c)
        e["sent_ref"] = None


def reply(ts, tid, channel, target, intent, idem_key):
    """outbox：发送前先记发送意图+幂等键，发出后等渠道回执再标记完成（chapter6.md:196）。"""
    e = {"outbox_id": "ob-%d" % (len(ts["outbox"]) + 1), "task_id": tid, "channel": channel,
         "target": target, "intent": intent, "idem_key": idem_key,
         "receipt_status": "pending", "sent_ref": None, "receipt": None}
    ts["outbox"].append(e)
    ts["tasks"][tid]["status"] = "awaiting_receipt"
    channel_send(e)
    save_tasks(ts)


def process_task(tid, env, disp, ts):
    """运行时处理（确定性脚本代替模型决策；本 demo 无 LLM）。"""
    t = ts["tasks"][tid]
    if env["id"] == "evt_w1":
        t["notes"].append("支付回调：退款成功（状态型事件，仅记轨迹；无回复路径，chapter6.md:173）")
        t["status"] = "done"
    elif env["id"] == "evt_q1":
        t["notes"].append("SQS 事件：订单已退款（状态型事件，记轨迹）")
        t["status"] = "done"
    elif env["id"] == "evt_e1":
        reply(ts, tid, "email", "customer@example.com", "退款进度：order:12345 已完成（邮件通知）", "refund:order:12345:notify:email:v1")
    elif env["id"] == "evt_a1":
        reply(ts, tid, "app_chat", "app:conv:88", "退款进度：order:12345 已完成（App 对话通知）", "refund:order:12345:notify:app:v1")
    elif env["id"] == "evt_s1":
        reply(ts, tid, "sms", "+86138****0000", "退款进度：order:12345 已完成（短信通知）", "refund:order:12345:notify:sms:v1")
    elif env["id"] == "evt_c1":
        t["pending_calls"].append({"call_id": "call_77", "tool": "query_refund_status", "args": "order:12345"})
        t["status"] = "waiting_tool"
        t["notes"].append("发起延迟工具调用 query_refund_status(call_77)，等结果到达再决策")
    save_tasks(ts)
    save_dispatch(disp)


def reconcile(ts):
    """重启后核对回执：发现发出了请求却没有回执 → 先核实渠道实际状态，再决定是否重发（chapter6.md:259/277）。"""
    for e in ts["outbox"]:
        if e["receipt_status"] != "sent_awaiting_receipt":
            continue
        if e["channel"] == "email":
            hit = next((s for s in read_lines(F["sent"]) if s["idem_key"] == e["idem_key"]), None)
            if hit:
                e["receipt"] = "查已发送记录 sent_log 核实：%s 已发出 → 不重发" % hit["message_id"]
            else:
                channel_send(e)
                e["receipt"] = "已发送记录中查无此信 → 核实确未发出，补发并记录"
            e["receipt_status"] = "confirmed"
            ts["tasks"][e["task_id"]]["status"] = "done"
            ts["tasks"][e["task_id"]]["notes"].append("重启后查 sent_log 核实回执，未重发（chapter6.md:259/277）")
            note({"note": "receipt_verified", "outbox_id": e["outbox_id"], "channel": "email", "action": e["receipt"]})
        elif e["channel"] == "app_chat":
            c = read_json(F["chan"], {"app_idem": {}, "sms_sent_count": 0})
            orig = c["app_idem"].get(e["idem_key"])
            if orig:
                e["receipt"] = "携幂等键 %s 重发尝试 → 渠道幂等键命中原消息 %s → 未产生新发送" % (e["idem_key"], orig)
            else:
                channel_send(e)
                e["receipt"] = "渠道无此幂等键 → 核实确未发出，重发成功"
            e["receipt_status"] = "confirmed"
            ts["tasks"][e["task_id"]]["status"] = "done"
            ts["tasks"][e["task_id"]]["notes"].append("重启后携幂等键重发尝试，被渠道幂等键挡住（chapter6.md:277）")
            note({"note": "receipt_verified", "outbox_id": e["outbox_id"], "channel": "app_chat", "action": e["receipt"]})
        else:
            e["receipt_status"] = "needs_human"
            e["receipt"] = "短信渠道：无幂等键、无法查询已发送 → 无法核实是否已发出，标待人工确认（不盲目重发）"
            ts["tasks"][e["task_id"]]["status"] = "needs_human"
            ts["tasks"][e["task_id"]]["notes"].append("回复标待人工确认：sms 渠道无幂等键、无可查的已发送记录（chapter6.md:277）")
            note({"note": "needs_human_flagged", "outbox_id": e["outbox_id"], "channel": "sms", "action": e["receipt"]})
    save_tasks(ts)


def deliver_tool_result(ts, call_id, result):
    """结果归属：延迟 tool.result 携带原 call_id → 映射到对应任务，数据到达后继续决策（chapter6.md:355）。"""
    for t in ts["tasks"].values():
        if any(c["call_id"] == call_id for c in t["pending_calls"]):
            t["pending_calls"] = [c for c in t["pending_calls"] if c["call_id"] != call_id]
            t["notes"].append("tool.result(%s)=%s → 数据到达，决策继续：退款状态 completed，对账通过，任务完成" % (call_id, result))
            t["status"] = "done"
            save_tasks(ts)
            return t["id"]
    return None


def snapshot(q, disp, ts, title):
    """三种进度快照（chapter6.md:190-194），各一行、注明维护者。"""
    msgs = " ".join("%s:%s(投递%d次)" % (m["message_id"], m["status"], m["deliver_count"]) for m in q["messages"]) or "空"
    inflight = ",".join(m["handle"] for m in q["messages"] if m["status"] == "inflight") or "无"
    confirmed = sum(1 for e in ts["outbox"] if e["receipt_status"] == "confirmed")
    human = sum(1 for e in ts["outbox"] if e["receipt_status"] == "needs_human")
    print("  [快照·%s] 来源进度(适配器维护): SQS 消息 %s；在途句柄 %s" % (title, msgs, inflight))
    print("  [快照·%s] 分派进度(路由维护): %d 条事件已分派" % (title, len(disp["dispatched"])))
    print("  [快照·%s] 任务状态(运行时维护): %d 个任务, outbox %d 条（回执已确认 %d / 待人工 %d）" % (title, len(ts["tasks"]), len(ts["outbox"]), confirmed, human))


def main():
    os.makedirs(STATE, exist_ok=True)
    for p in F.values():
        if os.path.exists(p):
            os.remove(p)
    print("[1] 初始化本地文件模拟（chapter6.md:281）：ingress_log.jsonl(只增不改) + queue_state.json(SQS：可见性超时/接收句柄/消息组顺序) "
          "+ dispatch_state.json(分派进度) + task_state.json(任务表+outbox) + sent_log.jsonl(邮件已发送记录) + channel_state.json(App 幂等键/短信计数)；"
          "逻辑时钟推进、无随机、无 API；崩溃=进程内 CrashError，重启=重载文件+从日志重放")
    tick(1000)

    # ---------- F1 重复投递（chapter6.md:275） ----------
    print("\n[2] F1 重复投递（chapter6.md:275）：webhook 端点以同一投递 ID 收到两次请求（此故障无崩溃点，F2/F3 才注入 CrashError）")
    snapshot(*load_qdt(), "F1 前")
    delivery, key1 = "whv_9f2c", "webhook:delivery:whv_9f2c"

    def webhook_env(content):
        return {"id": "evt_w1", "source": {"type": "webhook", "sender": "pay-service", "verified": True},
                "dedupe_key": key1, "thread": "pay:order:12345", "kind": "state", "correlation": ["order:12345"],
                "content": content, "reply": None, "occurred_at": iso()}

    tick(10)
    ingest(webhook_env("支付回调：退款成功（第 1 次投递）"))
    print("  第 1 次投递 delivery=%s → 去重键未命中 → 写入日志事件 evt_w1 → 返回 2xx（先写日志后确认，chapter6.md:184）" % delivery)
    tick(10)
    ok2 = ingest(webhook_env("支付回调：退款成功（第 2 次投递，同一投递 ID）"))
    if not ok2:
        note({"note": "dedupe_blocked", "delivery_id": delivery, "attempt": 2, "dedupe_key": key1,
              "detail": "重复投递被去重键挡下；仍返回 2xx，避免对端无限重试"})
    print("  第 2 次投递 delivery=%s → 去重键命中 → 不写事件、记录 dedupe_blocked → 仍返回 2xx" % delivery)
    env_w1 = webhook_env("支付回调：退款成功")
    _, disp, ts = load_qdt()
    process_task(route_event(env_w1, disp, ts), env_w1, disp, ts)
    n1 = env_count(key1)
    f1 = n1 == 1 and len(notes_named("dedupe_blocked")) == 1
    print("  [F1 验收·chapter6.md:279] 哪次投递被去重：第 2 次投递 %s 被去重键 %s 挡下；日志中该投递的事件数=%d（应为 1）→ %s"
          % (delivery, key1, n1, "✓" if f1 else "✗"))

    # ---------- F2 确认前崩溃（chapter6.md:276） ----------
    print("\n[3] F2 确认前崩溃（chapter6.md:276）：适配器写入日志后、删除 SQS 消息前被终止")
    q, disp, ts = load_qdt()
    q["messages"].append({"message_id": "m_1", "group": "g-order-12345", "body": "订单已退款 order:12345",
                          "status": "available", "visible_at": 0, "deliver_count": 0, "handle": None})
    save_queue(q)
    snapshot(q, disp, ts, "F2 崩溃前")
    tick(10)
    m1 = sqs_receive(q)[0]
    print("  SQS 读取：message_id=m_1（消息组 %s）句柄 %s 第 %d 次投递；可见性超时 %dms（模拟队列保留可见性超时/接收句柄/消息组顺序，chapter6.md:281）"
          % (m1["group"], m1["handle"], m1["deliver_count"], q["visibility_timeout_ms"]))
    env_q1 = {"id": "evt_q1", "source": {"type": "sqs", "sender": "queue:sqs-demo.fifo", "verified": True},
              "dedupe_key": "sqs:msg:m_1", "thread": "queue:order:12345", "kind": "state",
              "correlation": ["order:12345"], "content": "订单已退款", "reply": None, "occurred_at": iso()}
    ingest(env_q1)
    print("  适配器：去重键 sqs:msg:m_1 未命中 → 写入日志事件 evt_q1")
    try:
        crash("F2 crashpoint：接入日志已写(evt_q1)、SQS 消息 m_1 未删除（来源未确认）——进程终止")
    except CrashError as err:
        print("  !! CrashError： %s" % err)
    wait = q["visibility_timeout_ms"] + 1000
    tick(wait)
    print("  逻辑时钟推进 %dms → 可见性超时已过，m_1 重新可见（超时内未删除会被再取一次，chapter6.md:184）" % wait)
    q, disp, ts = restart("F2")
    m1b = sqs_receive(q)[0]
    print("  SQS 再次读取：m_1 第 %d 次投递，新接收句柄 %s（旧句柄 %s 已随崩溃失效）" % (m1b["deliver_count"], m1b["handle"], m1["handle"]))
    if not ingest(env_q1):
        note({"note": "reread_blocked", "message_id": "m_1", "attempt": m1b["deliver_count"],
              "dedupe_key": "sqs:msg:m_1", "detail": "确认前崩溃导致重新读取；去重键挡下，不重复写事件"})
    print("  适配器：去重键 sqs:msg:m_1 命中（evt_q1 已在日志）→ 记录 reread_blocked → 删除消息（这一刻才确认来源）")
    sqs_delete(q, m1b)
    process_task(route_event(env_q1, disp, ts), env_q1, disp, ts)
    n2 = env_count("sqs:msg:m_1")
    f2 = n2 == 1 and len(notes_named("reread_blocked")) == 1 and m1b["status"] == "deleted" and m1b["deliver_count"] == 2
    print("  [F2 验收·chapter6.md:279] 哪条消息被重新读取：m_1 因确认前崩溃重新可见被再次读取（第 2 次、句柄更换），"
          "去重键挡下 → 日志中该消息的事件数=%d（应为 1）→ %s" % (n2, "✓" if f2 else "✗"))

    # ---------- F3 场景准备（chapter6.md:281） ----------
    print("\n[4] F3 场景准备（chapter6.md:281）：三个回复任务各占一个渠道（email 查已发送记录 / app_chat 幂等键 / sms 两样都没有）"
          "+ 一个等待延迟工具结果的任务")
    q, disp, ts = load_qdt()
    spec = [
        ("evt_e1", {"type": "email", "sender": "customer@example.com", "verified": True}, "email:msg:e-1029",
         "email:conv:42", "邮件：我的退款到哪一步了？", {"via": "email", "target": "customer@example.com"}),
        ("evt_a1", {"type": "app_chat", "sender": "user:u_5521", "verified": True}, "app:msg:msg_1029",
         "app:conv:88", "App 消息：退款什么时候到账？", {"via": "app_chat", "target": "app:conv:88"}),
        ("evt_s1", {"type": "sms", "sender": "+86138****0000", "verified": True}, "sms:msg:s-77",
         "sms:conv:+86138****0000", "短信：退款进度查询", {"via": "sms", "target": "+86138****0000"}),
        ("evt_c1", {"type": "webhook", "sender": "audit-service", "verified": True}, "webhook:delivery:whv_77aa",
         "audit:order:12345", "对账请求：核对 order:12345 最终退款状态", None),
    ]
    for eid, src, key, thread, content, rep in spec:
        env = {"id": eid, "source": src, "dedupe_key": key, "thread": thread, "kind": "message",
               "correlation": ["order:12345"], "content": content, "reply": rep, "occurred_at": iso()}
        ingest(env)
        process_task(route_event(env, disp, ts), env, disp, ts)
        tick(10)
    snapshot(q, disp, ts, "F3 崩溃前")
    ob = {e["outbox_id"]: e for e in ts["outbox"]}
    sms_n = read_json(F["chan"], {"sms_sent_count": 0})["sms_sent_count"]
    print("  此刻 outbox：ob-1[email]=%s(sent_ref=%s) / ob-2[app_chat]=%s(sent_ref=%s) / ob-3[sms]=%s(渠道不记) ；短信已发计数=%d"
          % (ob["ob-1"]["receipt_status"], ob["ob-1"]["sent_ref"], ob["ob-2"]["receipt_status"],
             ob["ob-2"]["sent_ref"], ob["ob-3"]["receipt_status"], sms_n))

    # ---------- F3 回执前崩溃（chapter6.md:277） ----------
    print("\n[5] F3 回执前崩溃（chapter6.md:277）：运行时发出回复后、记录回执前被终止 → 重启重放")
    try:
        crash("F3 crashpoint：三条回复已发出（email=%s / app_chat=%s / sms 第 1 条）、渠道回执未记录——进程终止"
              % (ob["ob-1"]["sent_ref"], ob["ob-2"]["sent_ref"]))
    except CrashError as err:
        print("  !! CrashError： %s" % err)
    tick(5000)
    q, disp, ts = restart("F3")

    print("\n[6] F3 恢复：对 sent_awaiting_receipt 的 outbox 逐条核实——先核实渠道实际状态，再决定是否重发（chapter6.md:259）")
    reconcile(ts)
    for e in ts["outbox"]:
        print("  outbox %s [%s] → %s；%s" % (e["outbox_id"], e["channel"], e["receipt_status"], e["receipt"]))
    sent, chan = read_lines(F["sent"]), read_json(F["chan"], {"app_idem": {}, "sms_sent_count": 0})
    email = next(e for e in ts["outbox"] if e["channel"] == "email")
    app = next(e for e in ts["outbox"] if e["channel"] == "app_chat")
    sms = next(e for e in ts["outbox"] if e["channel"] == "sms")
    f3 = (email["receipt_status"] == "confirmed" and sum(1 for s in sent if s["idem_key"] == email["idem_key"]) == 1
          and app["receipt_status"] == "confirmed" and len(chan["app_idem"]) == 1
          and app["sent_ref"] == chan["app_idem"].get(app["idem_key"])
          and sms["receipt_status"] == "needs_human" and chan["sms_sent_count"] == 1)
    print("  [F3 验收·chapter6.md:279] 哪封回复经过核实后没有重发或标待人工确认：email 查 sent_log 核实后不重发（sent_log 中该信仍 1 封）✓；"
          "app_chat 幂等键挡住（渠道幂等表未新增、原消息 %s 未变）✓；sms 两样都没有 → 标待人工确认，"
          "渠道侧已发送计数仍=%d 证明未重发 → %s" % (app["sent_ref"], chan["sms_sent_count"], "✓" if f3 else "✗"))

    print("\n[7] 结果归属（chapter6.md:355）：延迟 tool.result 携带原 call_id → 映射到对应任务，数据到达后继续决策")
    tid77 = deliver_tool_result(ts, "call_77", "refund_status=completed")
    t4 = ts["tasks"][tid77] if tid77 else None
    f7 = tid77 is not None and not t4["pending_calls"] and t4["status"] == "done"
    print("  延迟结果 tool.result{call_id: call_77, refund_status: completed} → 按任务状态里崩溃前已落盘的调用登记归属到 %s"
          "（重放不改动任务状态，故映射不丢）→ 决策继续：对账通过，任务完成 → %s" % (tid77, "✓" if f7 else "✗"))

    print("\n[8] 三种进度最终快照（chapter6.md:190-194）")
    q, disp, ts = load_qdt()
    snapshot(q, disp, ts, "最终")
    for t in sorted(ts["tasks"].values(), key=lambda x: x["id"]):
        print("    %s [%s] %s | %s" % (t["id"], t["thread"], t["status"], "；".join(t["notes"])))

    print("\n[9] 重放演示（chapter6.md:196）：清空分派进度（模拟其丢失）→ 从日志重放 → 只影响分派进度")
    hq, ht = digest(F["queue"]), digest(F["tasks"])
    before = open(F["dispatch"], encoding="utf-8").read()
    d = load_dispatch()
    d["dispatched"] = {}
    save_dispatch(d)
    _, disp, ts = load_qdt()
    rebuilt, pending = replay(disp, ts)
    after = open(F["dispatch"], encoding="utf-8").read()
    print("  重放前 hash(queue_state.json)=%s hash(task_state.json)=%s" % (hq, ht))
    print("  重放后 hash(queue_state.json)=%s hash(task_state.json)=%s → 来源进度与任务状态字节不变 %s；"
          "分派进度重建 %d 条、待分派 %d 条，与重放前内容一致 %s"
          % (digest(F["queue"]), digest(F["tasks"]), "✓" if digest(F["queue"]) == hq and digest(F["tasks"]) == ht else "✗",
             rebuilt, len(pending), "✓" if before == after else "✗"))
    print("\ndemo 完成")


if __name__ == "__main__":
    main()
