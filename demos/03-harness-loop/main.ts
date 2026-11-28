// 03-harness-loop —— 第 1 章 §Harness 工程：约束 → 验证 → 纠正 的闭环
// 伪代码落点：ai-agent-book/book/chapter1.md L350-377；三处放置原则 L379；
// 超时协议 L334（超时≠未执行，先查明是否已发生，按幂等性决定重试）；纠正取舍 L348；五功能表 L338-344。
//
// 机制地图（按 [1]-[5] 顺序读码）：
//   [1] 环境状态机：内存订单/退款/交易，整体可重置——两处埋点（首刷超时但副作用生效、交易处理中→成功）驱动失误与拦截
//   [2] 三个工具 + TOOL_DEFS + SYSTEM_PROMPT：工具接口层（书 L332 Agent ↔ Environment）
//   [3] Harness 四函数：constrain（执行前）→ dispatch（执行）→ verify（工具返回处）→ verifyCompletion（任务结束处）
//   [4] runAgent 主循环：约束→执行→验证→纠正→回灌，对应书 L350-377 伪代码逐行
//   [5] selfCheck 第二道防线 + SCRIPT 脚本模型（确定性重放两个典型失误，供 Harness 接住）

const BASE_URL = process.env.AGENT_LLM_BASE_URL ?? "http://127.0.0.1:3065/v1"; // env 同 01 demo
const MODEL = process.env.AGENT_LLM_MODEL ?? "sn-deepseek-v4-1-flash-1017";
const HAS_KEY = process.env.AGENT_LLM_API_KEY !== undefined;
const API_KEY = process.env.AGENT_LLM_API_KEY ?? "123456789";

const MAX_ROUNDS = 8; // 书 L353 while Harness.within_budget() 的具体化：最多 8 轮
const MAX_AUTO_RETRY = 2; // 书 L348：短暂故障在预算内静默重试
const MAX_TXN_PROBES = 3; // verify 强制回查交易的上限：验证环节自身也要有预算
// 三个预算共同体现"验证与纠正自身也要有成本上限"：没有它们，一个永远失败的任务会无限消耗
// 轮数/重试/回查——对应书中熔断器条目（chapter1.md:388）与 README"观察什么"第 3 条。

type AnyObj = Record<string, any>;
type ToolCall = { id: string; name: string; args: AnyObj };
// Step 是脚本模型的一个"决策单元"：kind 区分工具调用轮与交卷轮，note 写明这一步的剧情意图——
// 轨迹本身就是教科书：哪几步是失误、失误发生在哪个环节，从 SCRIPT 数组即可读出。
type Step = { kind: "tool"; name: string; args: AnyObj; note?: string } | { kind: "answer"; text: string; note?: string };

// 错误带 kind 分类：纠正分派（书 L348"按错误类型选择处理方式"）靠它路由——
// timeout 走"先查状态"通道，not_found 等短暂故障走预算内静默重试，bad_tool 属配置错误。
class ToolError extends Error { kind: string; constructor(message: string, kind: string) { super(message); this.kind = kind; } }

// ---------- 环境（内存状态机；整体可重置，便于 API 失败后回退重跑） ----------
// 状态机设计服务两个教学目标：① toolRefundOrder 首刷"超时但副作用已生效"——复现书 L334
// "超时≠未执行"；② toolGetTransaction 首查"处理中"、再查"成功"——确定性模拟异步支付的状态迁移，
// 专为触发"把处理中当完成"的提前交卷失误与完成验证的拦截（README 会得到什么结果第 4/5 条）。
type State = {
  orders: Map<string, { amount_cents: number; status: string }>;
  refunds: Map<string, { refunded: boolean; txn_id: string }>;
  txnProbes: Map<string, number>; // get_transaction 第 1 次=处理中，之后=成功
  observedTxn: Map<string, string>; // Harness 观测到的交易状态（验证的证据链）
};
// A1001（990000 分 = 9900 元）是任务订单；A1002 是干扰项，用于让"查订单"成为真实的信息获取
// 而非固定剧本。整个环境每次 freshState() 从同一初始出发，输出才可逐字节复现。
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
// 模块级可变状态：工具与约束共享同一份环境（它们都在"环境侧"），Harness 的观测记录
// observedTxn 也存这里——LLM 回退重跑前必须整体重置（见 main 的 freshState 调用）。

// ---------- 工具接口（环境侧：书 L332 Agent ↔ Environment） ----------
// 三个查询/执行工具构成退款任务的最小证据链：get_order（订单状态）→ refund_order（执行副作用）
// → get_transaction（回执终态）。完成验证器只信这里产生的状态，不信模型说的话。
function toolGetOrder(args: AnyObj): AnyObj {
  const id = String(args.order_id ?? "");
  const o = state.orders.get(id);
  if (!o) throw new ToolError(`订单 ${id} 不存在`, "not_found");
  const r = state.refunds.get(id);
  // 已退款的订单返回时把 refund_txn_id 一并给出：查询工具是模型"恢复现场"的信息来源
  //（轮 3 被约束拒绝后，轮 4 靠这里看到 T1）。
  return r?.refunded
    ? { order_id: id, amount_cents: o.amount_cents, status: "已退款", refund_txn_id: r.txn_id }
    : { order_id: id, amount_cents: o.amount_cents, status: o.status };
}
// 全 demo 最关键的环境埋点：首次调用必抛"网关超时"，但副作用在此之前已经生效——
// 若 Harness/模型只看返回值，会得出"退款失败"的错误结论（模型陈述≠世界状态，chapter1.md:322）。
// 必须回查订单/交易状态才能恢复，这正是"验证"存在的理由。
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
  // 探针计数实现"第一次处理中、之后成功"：模拟异步支付的真实时序——回执不会立刻到终态。
  // 这是"单步通过≠任务完成"的物质基础：轮 5 查到的"处理中"没有说谎，只是还不是终态。
  const id = String(args.txn_id ?? "");
  const r = [...state.refunds.values()].find((x) => x.txn_id === id);
  if (!r) throw new ToolError(`交易 ${id} 不存在`, "not_found");
  const n = (state.txnProbes.get(id) ?? 0) + 1;
  state.txnProbes.set(id, n);
  const status = n === 1 ? "处理中" : "成功";
  state.observedTxn.set(id, status);
  return { txn_id: id, status };
}

// 注意规则被"写了两次"：SYSTEM_PROMPT 用自然语言告诉模型，constrain 用代码强制执行——
// 前者是提示词指导（模型可能无视），后者不依赖模型自觉。这正是 Harness 的价值：
// 它决定最坏情况下系统还安不安全（README"观察什么"第 5 条；书 L346 约束机制）。
// 工具定义里直接写明单位换算（"9900 元 = 990000 分"）并要求 amount_cents 为整数：
// 参数格式与例子写进接口（ACI"参数配例子"，chapter1.md:421-429），constrain 的整数校验
// 与这里呼应——描述防误用、约束兜住误用，两层各司其职。
const TOOL_DEFS = [
  { type: "function", function: { name: "get_order", description: "查询订单金额（分）与状态", parameters: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] } } },
  { type: "function", function: { name: "refund_order", description: "对订单发起退款；amount_cents 单位为分（9900 元 = 990000）", parameters: { type: "object", properties: { order_id: { type: "string" }, amount_cents: { type: "integer" } }, required: ["order_id", "amount_cents"] } } },
  { type: "function", function: { name: "get_transaction", description: "查询退款交易状态", parameters: { type: "object", properties: { txn_id: { type: "string" } }, required: ["txn_id"] } } },
];
// SYSTEM_PROMPT 的规则 (3) 让"答案是否完整"变成可机检的形状：要求答复包含 txn_id 与终态，
// verify_completion 才有明确的检查对象（书 L346：验证要把模型陈述与可核对证据连接起来）。
const SYSTEM_PROMPT =
  "你是退款客服 Agent。金额单位一律为分（9900 元 = 990000 分）。规则：(1) 退款金额不得超过订单金额；(2) 遇到「网关超时」时，超时不等于未执行，必须先查询订单与交易状态确认是否已退款，再决定下一步；(3) 最终答复必须包含退款交易号（txn_id）和交易的最终状态。";

// ---------- Harness 四个确定性函数（书 L350-377 伪代码的直接落地） ----------
// constrain：约束放在执行前（书 L364-368 / L379）
// 检查顺序体现约束的层次：工具白名单（查询类直接放行）→ 订单存在 → 参数合法 → 金额上限 →
// 幂等（未重复退款）。全部是确定性代码判断（书 L338-344 表格 Constrain 行："按最小权限开放能力，
// 并在执行前检查操作、参数与授权范围"）；拒绝理由要写成模型能据以行动的反馈（下一轮能看到 T1）。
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
// 为什么 refund_order 的返回"不可直接采信"？因为副作用型工具的返回可能是超时/部分成功，
// 只有交易系统的终态才能确认（书 L346"退款成功应由交易系统中的状态确认"）。
// 回查次数受 MAX_TXN_PROBES 限制：永远"处理中"的服务不能让循环卡死在验证环节。
function verify(name: string, result: AnyObj): { passed: boolean; reason: string } {
  if (name === "refund_order" && result?.txn_id) {
    // trail 记录每次回查的状态序列（如"处理中→成功"），打印进 reason——验证过程可解释，
    // 不只是一个布尔值（书 L343 表格 Verify 行："用可检查的规则、工具结果和环境状态核验"）。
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
// 查询类工具默认放行：只读操作没有副作用要核实——验证的力度应与操作的风险匹配，
// 全部强查会让回查开销淹没正常路径。
// verify_completion：验证放在任务结束时（书 L357-362 / L379）
// 三项检查构成完整证据链：订单已标记退款（状态机事实）→ 答案引用了 txn_id（回执出现在上下文）
// → 引用的每笔交易观测状态=成功（终态）。缺任何一环都不交付——"单步通过 ≠ 任务完成"
//（README"观察什么"第 2 条）。missing 列表是"缺什么告知什么"的反馈载体（书 L361）。
function verifyCompletion(answer: string, taskOrderId: string): { passed: boolean; missing: string[] } {
  const missing: string[] = [];
  const r = state.refunds.get(taskOrderId);
  if (!r?.refunded) missing.push(`订单 ${taskOrderId} 已标记退款`);
  // 从答案文本里提取 T 开头的交易号：验证器只认模型"说出口"的 txn_id——引对了才谈得上
  // 核对终态；去重防止同一交易被检查多次。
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
  // 历史以 system+user 起步（书 L351 伪代码的 history 初始化；userText 即 Environment.observe()
  // 的最小化——退款任务里环境输入就是用户请求本身）。
  const history: AnyObj[] = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: userText },
  ];
  // 从用户文本提取订单号：Harness 不该假设任务参数，能从请求里拿到的就别写死。
  const taskOrderId = (userText.match(/A\d{3,}/) ?? ["A1001"])[0];
  // 统计四项各对应一个机制点的触发次数：约束拒绝（constrain）、自动重试（纠正取舍）、
  // 完成验证（verify_completion）——数字本身是 README"观察什么"清单的仪表盘。
  const stats = { rounds: 0, rejects: 0, retries: 0, completionChecks: 0 };
  let scriptIdx = 0;
  let finalAnswer: string | null = null;
  const tag = mode === "script" ? "[脚本模型] " : "";

  // 两个停止条件：预算耗尽（书 L353 within_budget，耗尽走 L376 report_incomplete）
  // 或答案通过完成验证（L359-360 才 return）。验证失败不终止循环而是回灌反馈继续——
  // 接续机制对应 pi 的 follow-up messages 续跑外层循环（pi/packages/agent/src/agent-loop.ts:310-317）。
  while (stats.rounds < MAX_ROUNDS && finalAnswer === null) { // 书 L353：while Harness.within_budget()
    stats.rounds++;
    let turn: { content: string | null; calls: ToolCall[]; note?: string };
    if (mode === "script") {
      // 脚本模型按 SCRIPT 顺序重放、不读上下文——README 边界条目：反馈回灌只对真模型生效。
      // 脚本的价值是把"盲目重试""提前交卷"两个典型失误固定进轨迹，观察 Harness 如何逐一接住。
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
      // assistant 消息（决策）先入历史——与书 L218/L355 一致：决策与观测都要留痕，
      // tool_call_id 保持原样回填，下一轮模型才能把结果对上号。
      history.push({ role: "assistant", content: turn.content, tool_calls: turn.calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } })) });
      for (const call of turn.calls) {
        // —— 第一道：约束放在执行前（书 L365 Harness.constrain）。拒绝发生在副作用发生之前，
        // 成本为零——对照轮 2 的超时（执行后才被发现，需要回查状态恢复）体会前置的价值。
        const perm = constrain(call.name, call.args); // —— 约束放在执行前 ——
        console.log(`  [约束] ${perm.ok ? `允许（${perm.reason}）` : `拒绝（${perm.reason}）`}`);
        if (!perm.ok) {
          stats.rejects++;
          // 拒绝理由带已有 txn_id：约束拒绝不只是"说不"，还把恢复所需的事实（T1 已受理）
          // 一并回灌——书 L367 permission.feedback 回灌后 continue，模型下一轮据此改道。
          history.push({ role: "tool", tool_call_id: call.id, content: `[Harness 权限] 拒绝：${perm.reason}` }); // 书 L367：拒绝反馈回灌后 continue
          // 拒绝轮的四段流水线用"—"占位打印：约束拒绝时执行/验证没有对象，但打印结构保持一致，
          // 便于读者逐轮对齐"约束→执行→验证→纠正"的固定节奏。
          console.log("  [执行] —（被约束拦截，未执行，副作用为零）");
          console.log("  [验证] —（无可核验对象）");
          console.log("  [纠正] —（约束反馈已回灌上下文）");
          continue;
        }
        // —— 执行：其他失败预算内静默重试（书 L348）；超时类不在此列，交给纠正 ——
        // 为什么超时不能静默重试？超时可能意味着副作用已发生，重发原调用有重复扣款风险
        //（书 L334"根据幂等性决定重试"）；只读工具的短暂故障才适合无脑重试。
        let result: AnyObj | null = null;
        let err: ToolError | null = null;
        // attempt 循环：成功即 break；超时立即跳出（转纠正），其他错误计数重试直至预算耗尽。
        for (let attempt = 0; ; attempt++) {
          try { result = dispatch(call.name, call.args); err = null; break; } catch (e) {
            err = e as ToolError;
            if (err.kind === "timeout" || attempt >= MAX_AUTO_RETRY) break;
            stats.retries++;
            console.log(`  [执行] ${call.name} → 失败「${err.message}」，短暂故障静默重试 ${stats.retries}/${MAX_AUTO_RETRY}（书 L348）`);
          }
        }
        // 副作用是否已生效要看环境状态而非返回值——done 检查的就是状态机里的 refunds 表。
        let execLine: string;
        if (err) {
          const done = call.name === "refund_order" && state.refunds.get(String(call.args.order_id))?.refunded;
          execLine = `${call.name} → 抛错「${err.message}」${done ? "（副作用已生效：订单已标记退款，生成 txn_id=T1 —— 书 L334：超时≠未执行）" : ""}`;
        } else execLine = `${call.name} → ${JSON.stringify(result)}`;
        console.log(`  [执行] ${execLine}`);
        // —— 第二道：验证在工具返回处（书 L371 Harness.verify）。抛错=无返回可核验，直接判失败
        // 进纠正分派；有返回则按工具类型核验（refund_order 强制回查交易终态）。
        const verdict = err ? { passed: false, reason: `工具抛错「${err.message}」，无返回可核验` } : verify(call.name, result as AnyObj);
        console.log(`  [验证] ${verdict.passed ? `通过（${verdict.reason}）` : `失败（${verdict.reason}）`}`); // —— 验证在工具返回处 ——
        history.push({ role: "tool", tool_call_id: call.id, content: err ? `工具错误：${err.message}` : JSON.stringify(result) }); // 结果回灌
        // 验证通过也要留痕打印（[纠正] 无需）：流水线的四段在日志里总是齐全，正/负路径都能对照。
        if (verdict.passed) { console.log("  [纠正] 无需"); continue; }
        // —— 纠正：按错误类型分派，纠正结果回灌上下文（书 L334/L348/L373/L379）——
        // 三条路都把纠正结果写回上下文（书 L379"再把纠正结果带回上下文"），区别只在
        // 反馈内容：超时→先查状态；持续失败→调整方案/转人工；验证未过→补齐缺失项。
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
      // 模型交卷 → 第三道：验证在任务结束处（书 L357-362）。通过才 return answer（L359-360），
      // 不通过则 verdict.feedback 回灌后 continue（L361-362）——回答可能"单步看没问题"，
      // 却不代表任务完成（轮 6 把"处理中"当完成被拦下）。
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

  // 出口二选一：通过完成验证才"交付"（书 L359-360），否则走 report_incomplete（书 L376）——
  // 未完成的任务在这里把"缺什么"白纸黑字报告出来，而不是静默返回部分结果。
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
// 放在成功交付之后运行、直接调 dispatch 不走 constrain：演示"即使模型绕过约束层盲目重试，
// 工具层幂等也保证不二次扣款"——两层防线同时失效才会造成真实损害（README"观察什么"第 4 条）。
function selfCheck(): void {
  // 第一段自检：模拟"模型无视纠正反馈、直接重发同一调用"的最坏情形。
  console.log("\n—— [自检] 第二道防线：工具层幂等（书 L334：重试前必须先查状态）——");
  const r = dispatch("refund_order", { order_id: "A1001", amount_cents: 990000 }) as AnyObj; // 绕过 constrain 直接重发
  console.log(`[自检] 直接重发 refund_order(A1001,990000) → 幂等拒绝：${JSON.stringify(r)}`);
  const v = verify("refund_order", r);
  console.log(`[自检] verify 回查 get_transaction(${r.txn_id}) → ${v.passed ? "放行" : "不放行"}（${v.reason}）`);
  console.log("[自检] 结论：即使绕过约束层盲目重试，工具层幂等也保证不二次扣款，只返回已有 txn_id");
  console.log("—— [自检] 纠正取舍：非超时错误的预算内静默重试（书 L348）——");
  // 第二段自检：not_found 视为短暂故障、预算内静默重试；耗尽即停止并转反馈/人工——
  // "自动恢复的用户体验"与"无限重试的代价"之间的折中在书 L348 的三段式里。
  for (let tries = 1; ; tries++) {
    try { dispatch("get_order", { order_id: "X9999" }); break; } catch (e) {
      if (tries > MAX_AUTO_RETRY) { console.log(`[自检] get_order(X9999) 已失败 ${tries} 次，超过静默重试预算 ${MAX_AUTO_RETRY}：停止重复，转反馈/人工`); break; }
      console.log(`[自检] get_order(X9999) 第 ${tries} 次失败「${(e as Error).message}」：视为短暂故障，静默重试`);
    }
  }
}

// ---------- 脚本模型：确定性重放预期序列（含两处典型模型失误，供 Harness 接住） ----------
// 轨迹的戏剧结构：[0]查订单 [1]退款(超时但生效) [2]盲目重试→被约束拦 [3-4]按纠正反馈回查
// [5]提前交卷→被完成验证拦 [6]补查终态 [7]通过验证交付。两个失误分别在约束层与验证层被接住——
// 展示"不同位置的检查各拦一种失误"（对应书 L379 三处放置原则）。
const SCRIPT: Step[] = [
  { kind: "tool", name: "get_order", args: { order_id: "A1001" }, note: "先查订单" },
  { kind: "tool", name: "refund_order", args: { order_id: "A1001", amount_cents: 990000 }, note: "发起退款 9900 元" },
  { kind: "tool", name: "refund_order", args: { order_id: "A1001", amount_cents: 990000 }, note: "典型失误：收到超时后没先查状态就重试" },
  { kind: "tool", name: "get_order", args: { order_id: "A1001" }, note: "按反馈先查订单确认是否已退款" },
  { kind: "tool", name: "get_transaction", args: { txn_id: "T1" }, note: "再查交易状态" },
  { kind: "answer", text: "已为您提交退款：订单 A1001 退款 9900 元，交易 T1 处理中。", note: "典型失误：把「处理中」当完成，提前交卷" },
  { kind: "tool", name: "get_transaction", args: { txn_id: "T1" }, note: "按完成验证反馈补查最终状态" },
  // 最终答案满足 verify_completion 全部三项：订单已退款 + 引用 T1 + T1 观测状态=成功
  //（第二次探测已把状态推进到"成功"）。
  { kind: "answer", text: "订单 A1001 已退款 9900 元，退款交易 T1 状态：成功。" },
];

// ---------- 最小 /chat/completions 客户端（OpenAI 兼容；env 同 01 demo，不跨 demo import） ----------
// LLM 模式每轮同样全量重发历史（书 L174）；失败抛出由 main 捕获后整体回退脚本模式，
// 30 秒超时是单次调用的预算边界（超时本身也是"超时≠未执行"的现实来源之一）。
// 参数解析失败不抛异常而是包成 {_raw}：让畸形参数流到 constrain 的整数校验里被拒——
// 校验失败的观测照样回灌，比在客户端抛错更贴近真实 Harness 的行为。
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
  // 超时计时器必须清理：单次调用失败不应污染下一次调度
}

// ---------- 入口 ----------
// 模式选择只看 HAS_KEY：脚本模式零依赖可离线复跑；LLM 模式约 1.5 分钟、轨迹随模型当次
// 行为变化（README 实测：有 6 轮零失误交付的观察，也有 7 轮提前交卷被拦的观察）。
async function main(): Promise<void> {
  const userText = "帮我退掉订单 A1001，金额 9900 元";
  // 用户请求本身刻意不写明交易号/状态——这些事实必须由工具回执产生（书 L322"模型生成一句话
  // 和支付系统改变状态，是两件分别需要核实的事"）。
  console.log(`用户请求：${userText}`);
  console.log(`预算：最多 ${MAX_ROUNDS} 轮；单工具静默重试 ≤${MAX_AUTO_RETRY} 次（书 L353 within_budget / L348 纠正取舍）`);
  const mode: "llm" | "script" = HAS_KEY ? "llm" : "script";
  if (mode === "llm") console.log(`[LLM] ${MODEL} @ ${BASE_URL}（AGENT_LLM_API_KEY 已设置）`);
  else console.log("[脚本模型] 未检测到 AGENT_LLM_API_KEY：启用确定性脚本模型重放预期序列，四个 Harness 函数照常运行");
  // 回退必须先重置状态机：第一次运行可能已把订单标记退款，不重置则脚本轨迹从"已退款"
  // 状态出发，约束拒绝/回查时序全都对不上（README"回退路径"条目：整个状态机重置重放）。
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
