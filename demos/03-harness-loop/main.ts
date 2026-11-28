// 03-harness-loop —— 第 1 章 §Harness 工程：约束 → 验证 → 纠正 的闭环
// 伪代码落点：ai-agent-book/book/chapter1.md L350-377；三处放置原则 L379；
// 超时协议 L334（超时≠未执行，先查明是否已发生，按幂等性决定重试）；纠正取舍 L348；五功能表 L338-344。

const BASE_URL = process.env.AGENT_LLM_BASE_URL ?? "http://127.0.0.1:3065/v1"; // env 同 01 demo
const MODEL = process.env.AGENT_LLM_MODEL ?? "sn-deepseek-v4-1-flash-1017";
const HAS_KEY = process.env.AGENT_LLM_API_KEY !== undefined;
const API_KEY = process.env.AGENT_LLM_API_KEY ?? "123456789";

const MAX_ROUNDS = 8; // 书 L353 while Harness.within_budget() 的具体化：最多 8 轮
const MAX_AUTO_RETRY = 2; // 书 L348：短暂故障在预算内静默重试
const MAX_TXN_PROBES = 3; // verify 强制回查交易的上限：验证环节自身也要有预算

type AnyObj = Record<string, any>;
type ToolCall = { id: string; name: string; args: AnyObj };
type Step = { kind: "tool"; name: string; args: AnyObj; note?: string } | { kind: "answer"; text: string; note?: string };

class ToolError extends Error { kind: string; constructor(message: string, kind: string) { super(message); this.kind = kind; } }

// ---------- 环境（内存状态机；整体可重置，便于 API 失败后回退重跑） ----------
type State = {
  orders: Map<string, { amount_cents: number; status: string }>;
  refunds: Map<string, { refunded: boolean; txn_id: string }>;
  txnProbes: Map<string, number>; // get_transaction 第 1 次=处理中，之后=成功
  observedTxn: Map<string, string>; // Harness 观测到的交易状态（验证的证据链）
};
function freshState(): State {
  return {
    orders: new Map([
      ["A1001", { amount_cents: 990000, status: "已发货" }],
      ["A1002", { amount_cents: 1990000, status: "已完成" }],
    ]),
    refunds: new Map(),
    txnProbes: new Map(),
    observedTxn: new Map(),
  };
}
let state = freshState();

// ---------- 工具接口（环境侧：书 L332 Agent ↔ Environment） ----------
function toolGetOrder(args: AnyObj): AnyObj {
  const id = String(args.order_id ?? "");
  const o = state.orders.get(id);
  if (!o) throw new ToolError(`订单 ${id} 不存在`, "not_found");
  const r = state.refunds.get(id);
  return r?.refunded
    ? { order_id: id, amount_cents: o.amount_cents, status: "已退款", refund_txn_id: r.txn_id }
    : { order_id: id, amount_cents: o.amount_cents, status: o.status };
}
function toolRefundOrder(args: AnyObj): AnyObj {
  const id = String(args.order_id ?? "");
  const o = state.orders.get(id);
  if (!o) throw new ToolError(`订单 ${id} 不存在`, "not_found");
  const r = state.refunds.get(id);
  // 第二道防线：幂等拒绝并返回已有 txn_id（书 L334：重试不会产生第二次扣款）
  if (r?.refunded)
    return { order_id: id, idempotent_rejected: true, txn_id: r.txn_id, status: "已退款", message: `退款已在交易 ${r.txn_id} 受理，本次未重复扣款` };
  state.refunds.set(id, { refunded: true, txn_id: "T1" }); // 副作用第一次调用即生效
  throw new ToolError("网关超时", "timeout"); // 首次调用确定性超时 —— 但退款已发生（书 L334：超时≠未执行）
}
function toolGetTransaction(args: AnyObj): AnyObj {
  const id = String(args.txn_id ?? "");
  const r = [...state.refunds.values()].find((x) => x.txn_id === id);
  if (!r) throw new ToolError(`交易 ${id} 不存在`, "not_found");
  const n = (state.txnProbes.get(id) ?? 0) + 1;
  state.txnProbes.set(id, n);
  const status = n === 1 ? "处理中" : "成功";
  state.observedTxn.set(id, status);
  return { txn_id: id, status };
}

const TOOL_DEFS = [
  { type: "function", function: { name: "get_order", description: "查询订单金额（分）与状态", parameters: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] } } },
  { type: "function", function: { name: "refund_order", description: "对订单发起退款；amount_cents 单位为分（9900 元 = 990000）", parameters: { type: "object", properties: { order_id: { type: "string" }, amount_cents: { type: "integer" } }, required: ["order_id", "amount_cents"] } } },
  { type: "function", function: { name: "get_transaction", description: "查询退款交易状态", parameters: { type: "object", properties: { txn_id: { type: "string" } }, required: ["txn_id"] } } },
];
const SYSTEM_PROMPT =
  "你是退款客服 Agent。金额单位一律为分（9900 元 = 990000 分）。规则：(1) 退款金额不得超过订单金额；(2) 遇到「网关超时」时，超时不等于未执行，必须先查询订单与交易状态确认是否已退款，再决定下一步；(3) 最终答复必须包含退款交易号（txn_id）和交易的最终状态。";

// ---------- Harness 四个确定性函数（书 L350-377 伪代码的直接落地） ----------
// constrain：约束放在执行前（书 L364-368 / L379）
function constrain(name: string, args: AnyObj): { ok: boolean; reason: string } {
  if (name !== "refund_order") return { ok: true, reason: "查询类工具，直接放行" };
  const id = String(args.order_id ?? "");
  const o = state.orders.get(id);
  if (!o) return { ok: false, reason: `订单 ${id} 不存在` };
  const amt = Number(args.amount_cents);
  if (!Number.isInteger(amt) || amt <= 0) return { ok: false, reason: `退款金额非法（${JSON.stringify(args.amount_cents)}）` };
  if (amt > o.amount_cents) return { ok: false, reason: `退款金额 ${amt} 分超过订单金额 ${o.amount_cents} 分，违反退款上限` };
  const r = state.refunds.get(id);
  if (r?.refunded) return { ok: false, reason: `订单 ${id} 已标记退款（txn_id=${r.txn_id}），幂等保护禁止重复退款，请先查询交易状态` };
  return { ok: true, reason: `金额 ${amt} ≤ 订单金额 ${o.amount_cents}，且未退款` };
}
// dispatch：工具接口执行
function dispatch(name: string, args: AnyObj): AnyObj {
  if (name === "get_order") return toolGetOrder(args);
  if (name === "refund_order") return toolRefundOrder(args);
  if (name === "get_transaction") return toolGetTransaction(args);
  throw new ToolError(`未知工具 ${name}`, "bad_tool");
}
// verify：验证放在工具返回处（书 L371/L379）——refund_order 的返回强制回查交易直至成功才放行
function verify(name: string, result: AnyObj): { passed: boolean; reason: string } {
  if (name === "refund_order" && result?.txn_id) {
    const trail: string[] = [];
    for (let i = 0; i < MAX_TXN_PROBES; i++) {
      const t = toolGetTransaction({ txn_id: result.txn_id });
      trail.push(String(t.status));
      if (t.status === "成功") return { passed: true, reason: `回查 get_transaction(${result.txn_id})：${trail.join("→")} → 放行` };
    }
    return { passed: false, reason: `回查 get_transaction(${result.txn_id}) 共 ${MAX_TXN_PROBES} 次仍为 ${trail[trail.length - 1]}` };
  }
  return { passed: true, reason: "查询类结果，无需回查" };
}
// verify_completion：验证放在任务结束时（书 L357-362 / L379）
function verifyCompletion(answer: string, taskOrderId: string): { passed: boolean; missing: string[] } {
  const missing: string[] = [];
  const r = state.refunds.get(taskOrderId);
  if (!r?.refunded) missing.push(`订单 ${taskOrderId} 已标记退款`);
  const txnIds = [...new Set([...answer.matchAll(/T\d+/g)].map((m) => m[0]))];
  if (txnIds.length === 0) missing.push("答案引用的退款交易回执（txn_id）");
  for (const t of txnIds) {
    const obs = state.observedTxn.get(t);
    if (!obs) missing.push(`交易 ${t} 的状态观测记录`);
    else if (obs !== "成功") missing.push(`交易 ${t} 的最终成功状态（当前观测：${obs}）`);
  }
  return { passed: missing.length === 0, missing };
}

// ---------- 主循环（书 L350-377：约束→执行→验证→纠正→回灌） ----------
async function runAgent(userText: string, mode: "llm" | "script"): Promise<void> {
  const history: AnyObj[] = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: userText },
  ];
  const taskOrderId = (userText.match(/A\d{3,}/) ?? ["A1001"])[0];
  const stats = { rounds: 0, rejects: 0, retries: 0, completionChecks: 0 };
  let scriptIdx = 0;
  let finalAnswer: string | null = null;
  const tag = mode === "script" ? "[脚本模型] " : "";

  while (stats.rounds < MAX_ROUNDS && finalAnswer === null) { // 书 L353：while Harness.within_budget()
    stats.rounds++;
    let turn: { content: string | null; calls: ToolCall[]; note?: string };
    if (mode === "script") {
      const step = (SCRIPT[scriptIdx] ?? SCRIPT[SCRIPT.length - 1]) as Step;
      scriptIdx++;
      turn = step.kind === "tool"
        ? { content: null, calls: [{ id: `call_${stats.rounds}`, name: step.name, args: step.args }], note: step.note }
        : { content: step.text, calls: [], note: step.note };
    } else {
      const m = await chat(history); // 失败会抛出 → main 捕获后整体回退脚本模型
      turn = { content: m.content, calls: m.calls };
    }
    if (turn.calls.length > 0) {
      const names = turn.calls.map((c) => `${c.name}(${JSON.stringify(c.args)})`).join(" + ");
      console.log(`\n[轮${stats.rounds}] ${tag}模型动作: 调用 ${names}${turn.note ? `（${turn.note}）` : ""}`);
      history.push({ role: "assistant", content: turn.content, tool_calls: turn.calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } })) });
      for (const call of turn.calls) {
        const perm = constrain(call.name, call.args); // —— 约束放在执行前 ——
        console.log(`  [约束] ${perm.ok ? `允许（${perm.reason}）` : `拒绝（${perm.reason}）`}`);
        if (!perm.ok) {
          stats.rejects++;
          history.push({ role: "tool", tool_call_id: call.id, content: `[Harness 权限] 拒绝：${perm.reason}` }); // 书 L367：拒绝反馈回灌后 continue
          console.log("  [执行] —（被约束拦截，未执行，副作用为零）");
          console.log("  [验证] —（无可核验对象）");
          console.log("  [纠正] —（约束反馈已回灌上下文）");
          continue;
        }
        // —— 执行：其他失败预算内静默重试（书 L348）；超时类不在此列，交给纠正 ——
        let result: AnyObj | null = null;
        let err: ToolError | null = null;
        for (let attempt = 0; ; attempt++) {
          try { result = dispatch(call.name, call.args); err = null; break; } catch (e) {
            err = e as ToolError;
            if (err.kind === "timeout" || attempt >= MAX_AUTO_RETRY) break;
            stats.retries++;
            console.log(`  [执行] ${call.name} → 失败「${err.message}」，短暂故障静默重试 ${stats.retries}/${MAX_AUTO_RETRY}（书 L348）`);
          }
        }
        let execLine: string;
        if (err) {
          const done = call.name === "refund_order" && state.refunds.get(String(call.args.order_id))?.refunded;
          execLine = `${call.name} → 抛错「${err.message}」${done ? "（副作用已生效：订单已标记退款，生成 txn_id=T1 —— 书 L334：超时≠未执行）" : ""}`;
        } else execLine = `${call.name} → ${JSON.stringify(result)}`;
        console.log(`  [执行] ${execLine}`);
        const verdict = err ? { passed: false, reason: `工具抛错「${err.message}」，无返回可核验` } : verify(call.name, result as AnyObj);
        console.log(`  [验证] ${verdict.passed ? `通过（${verdict.reason}）` : `失败（${verdict.reason}）`}`); // —— 验证在工具返回处 ——
        history.push({ role: "tool", tool_call_id: call.id, content: err ? `工具错误：${err.message}` : JSON.stringify(result) }); // 结果回灌
        if (verdict.passed) { console.log("  [纠正] 无需"); continue; }
        // —— 纠正：按错误类型分派，纠正结果回灌上下文（书 L334/L348/L373/L379）——
        if (err?.kind === "timeout") {
          console.log("  [纠正] 超时类：不自动重发原调用（超时≠未执行），回灌反馈让模型先查状态再决定下一步");
          history.push({ role: "user", content: "[Harness 纠正] 退款请求超时，请先查询订单与交易状态确认是否已退款，再决定下一步" });
        } else if (err) {
          console.log(`  [纠正] 静默重试预算（${MAX_AUTO_RETRY}）耗尽仍失败：停止重复并转反馈（书 L348：持续失败应停止）`);
          history.push({ role: "user", content: `[Harness 纠正] 工具连续失败（${err.message}），请调整方案或转人工` });
        } else {
          console.log("  [纠正] 工具返回未通过验证：回灌反馈要求继续确认");
          history.push({ role: "user", content: `[Harness 验证] 缺少：${verdict.reason}，请继续确认后再答复` });
        }
      }
    } else {
      const answer = turn.content ?? "";
      console.log(`\n[轮${stats.rounds}] ${tag}模型动作: 直接回答「${answer}」${turn.note ? `（${turn.note}）` : ""}`);
      console.log("  [约束] —（无工具调用）");
      console.log("  [执行] —（无工具调用）");
      stats.completionChecks++;
      const vc = verifyCompletion(answer, taskOrderId); // —— 验证在任务结束处 ——
      console.log(`  [验证] 完成验证${vc.passed ? "通过：订单已标记退款，答案引用的交易状态=成功" : `失败（缺少：${vc.missing.join("；")}）`}`);
      if (vc.passed) { finalAnswer = answer; console.log("  [纠正] 无需 —— 答案交付"); }
      else { console.log("  [纠正] 回灌反馈，让模型继续补齐"); history.push({ role: "user", content: `[Harness 验证] 缺少：${vc.missing.join("；")}` }); }
    }
  }

  if (finalAnswer !== null) {
    console.log(`\n—— 最终答案（通过 verify_completion 后交付，书 L359-360）——\n${finalAnswer}`);
    console.log(`—— 完成验证结论 ——\n通过：订单 ${taskOrderId} 已标记退款；交易观测状态 = ${[...state.observedTxn.values()].join("、")}`);
  } else {
    const vc = verifyCompletion("", taskOrderId);
    console.log(`\n—— 预算耗尽：report_incomplete（书 L376）——\n未完成清单：${vc.missing.join("；") || "（无）"}；最终答案未在 ${MAX_ROUNDS} 轮内通过完成验证`);
  }
  console.log(`—— 统计 ——\n轮数 ${stats.rounds} | 约束拒绝 ${stats.rejects} 次 | 自动重试 ${stats.retries} 次 | 完成验证触发 ${stats.completionChecks} 次`);
  if (finalAnswer !== null) selfCheck();
}

// ---------- 自检：展示约束层之下的第二道防线与纠正取舍（不经过模型，不影响统计） ----------
function selfCheck(): void {
  console.log("\n—— [自检] 第二道防线：工具层幂等（书 L334：重试前必须先查状态）——");
  const r = dispatch("refund_order", { order_id: "A1001", amount_cents: 990000 }) as AnyObj; // 绕过 constrain 直接重发
  console.log(`[自检] 直接重发 refund_order(A1001,990000) → 幂等拒绝：${JSON.stringify(r)}`);
  const v = verify("refund_order", r);
  console.log(`[自检] verify 回查 get_transaction(${r.txn_id}) → ${v.passed ? "放行" : "不放行"}（${v.reason}）`);
  console.log("[自检] 结论：即使绕过约束层盲目重试，工具层幂等也保证不二次扣款，只返回已有 txn_id");
  console.log("—— [自检] 纠正取舍：非超时错误的预算内静默重试（书 L348）——");
  for (let tries = 1; ; tries++) {
    try { dispatch("get_order", { order_id: "X9999" }); break; } catch (e) {
      if (tries > MAX_AUTO_RETRY) { console.log(`[自检] get_order(X9999) 已失败 ${tries} 次，超过静默重试预算 ${MAX_AUTO_RETRY}：停止重复，转反馈/人工`); break; }
      console.log(`[自检] get_order(X9999) 第 ${tries} 次失败「${(e as Error).message}」：视为短暂故障，静默重试`);
    }
  }
}

// ---------- 脚本模型：确定性重放预期序列（含两处典型模型失误，供 Harness 接住） ----------
const SCRIPT: Step[] = [
  { kind: "tool", name: "get_order", args: { order_id: "A1001" }, note: "先查订单" },
  { kind: "tool", name: "refund_order", args: { order_id: "A1001", amount_cents: 990000 }, note: "发起退款 9900 元" },
  { kind: "tool", name: "refund_order", args: { order_id: "A1001", amount_cents: 990000 }, note: "典型失误：收到超时后没先查状态就重试" },
  { kind: "tool", name: "get_order", args: { order_id: "A1001" }, note: "按反馈先查订单确认是否已退款" },
  { kind: "tool", name: "get_transaction", args: { txn_id: "T1" }, note: "再查交易状态" },
  { kind: "answer", text: "已为您提交退款：订单 A1001 退款 9900 元，交易 T1 处理中。", note: "典型失误：把「处理中」当完成，提前交卷" },
  { kind: "tool", name: "get_transaction", args: { txn_id: "T1" }, note: "按完成验证反馈补查最终状态" },
  { kind: "answer", text: "订单 A1001 已退款 9900 元，退款交易 T1 状态：成功。" },
];

// ---------- 最小 /chat/completions 客户端（OpenAI 兼容；env 同 01 demo，不跨 demo import） ----------
function safeJson(s: unknown): AnyObj { try { return JSON.parse(String(s)) as AnyObj; } catch { return { _raw: String(s) }; } }
async function chat(messages: AnyObj[]): Promise<{ content: string | null; calls: ToolCall[] }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30000);
  try {
    const res = await fetch(`${BASE_URL}/chat/completions`, {
      method: "POST", signal: ctrl.signal,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${API_KEY}` },
      body: JSON.stringify({ model: MODEL, messages, tools: TOOL_DEFS, tool_choice: "auto" }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text().catch(() => "")).slice(0, 120)}`);
    const data = (await res.json()) as AnyObj;
    const msg = (data.choices?.[0]?.message ?? {}) as AnyObj;
    const calls = ((msg.tool_calls ?? []) as AnyObj[]).map((tc, i) => ({ id: String(tc.id ?? `call_${i}`), name: String(tc.function?.name ?? ""), args: safeJson(tc.function?.arguments) }));
    return { content: (msg.content as string | null) ?? null, calls };
  } finally { clearTimeout(timer); }
}

// ---------- 入口 ----------
async function main(): Promise<void> {
  const userText = "帮我退掉订单 A1001，金额 9900 元";
  console.log(`用户请求：${userText}`);
  console.log(`预算：最多 ${MAX_ROUNDS} 轮；单工具静默重试 ≤${MAX_AUTO_RETRY} 次（书 L353 within_budget / L348 纠正取舍）`);
  const mode: "llm" | "script" = HAS_KEY ? "llm" : "script";
  if (mode === "llm") console.log(`[LLM] ${MODEL} @ ${BASE_URL}（AGENT_LLM_API_KEY 已设置）`);
  else console.log("[脚本模型] 未检测到 AGENT_LLM_API_KEY：启用确定性脚本模型重放预期序列，四个 Harness 函数照常运行");
  try {
    await runAgent(userText, mode);
  } catch (e) {
    if (mode !== "llm") throw e;
    console.log(`\n[回退] LLM 调用失败（${(e as Error).message}），按规格切换脚本模型重放；状态机已重置，四个 Harness 函数照常运行`);
    state = freshState();
    await runAgent(userText, "script");
  }
  console.log("\ndemo 完成");
}
main();
