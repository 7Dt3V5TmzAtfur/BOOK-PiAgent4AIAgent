// 08-task-verify — 任务模板→合成实例→任务/轨迹双验证→隔离过滤出训练数据
// 书籍出处: ai-agent-book/book/chapter8.md — L370 可换/必留（身份订单替换、相似订单区分关系保留）；L372 两类验证分工（任务验证=
//   条件充分/目标可完成/参考结果正确；轨迹验证=结束状态/调用顺序/业务约束）；L322 围绕关键条件构造变化；L378 隔离与去重（仅供评分的信息留在验证侧）
// pi 对照: pi/packages/coding-agent/src/core/session-manager.ts:57-67（SessionEntryBase/SessionMessageEntry）、:390-416（buildSessionPath：叶子默认取最后一条 entry，沿 parentId 回溯后 reverse）
// 候选轨迹为 pi session entry 形态（type:"message" 线性 parentId 链），entry→messages 映射同 08-sft-export。
// 零依赖、零参数、无网络、无 LLM、全程确定性（时间戳固定）。运行: node main.ts → train.jsonl / rejected.jsonl
// 机制地图: [1] 模板+替换表→合成 3 实例（可换的换、必留的不动）→ [2] 任务验证（题成立吗：条件充分/目标
//          可完成/参考结果正确）→ [3] 构造 6 条候选轨迹（甲=标准序列、乙=轮换违规；pi session entry 形态）
//          → [4] 轨迹验证（parentId 回溯→投影→重置环境副本里模拟执行：结束状态/调用顺序/业务约束）
//          → [5] 隔离与去重（验证器元数据不进输入侧）→ PASS 写 train.jsonl、FAIL 带违规标签写 rejected.jsonl。

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = import.meta.dirname;
// 输出双文件即双角色：train.jsonl 喂训练；rejected.jsonl 带违规标签保留，供改造成偏好对/恢复任务（L376）。
const TRAIN = join(ROOT, "train.jsonl");
const REJECTED = join(ROOT, "rejected.jsonl");

// Entry/Raw 对齐 pi 会话文件的 entry 协议（SessionEntryBase{id,parentId,timestamp} / SessionMessageEntry,
// session-manager.ts:57-67）：合成数据先按工业形态存放，验证/导出管线才能与真实 session 复用同一套代码。
type Json = Record<string, unknown>;
type Entry = Json; // pi session entry（type/id/parentId/timestamp/message）
type Raw = Json; // entry.message 的消息体
type Order = { id: string; status: string; refundable: boolean; paid: number; refunded: boolean };
type Instance = { task_id: string; intent: string; tools: string[]; constraints: string[]; hard_relation: [string, string]; user_id: string; orders: Order[] };

// 小工具取向：fail 即停（验证器自身 bug 不静默放过）；fmt 定点格式让金额在输出/断言里逐字节稳定；
// S/N 是"容错取参"——缺失参数变 ""/NaN，让比较自然失败而不是抛错中断模拟。
function fail(msg: string): never { console.error(`[fail] ${msg}`); process.exit(1); }
function fmt(n: number): string { return n.toFixed(2).replace(/0+$/, "").replace(/\.$/, ".0"); } // 59 -> "59.0", 128.5 -> "128.5", 7.25 -> "7.25"
const S = (v: unknown) => String(v ?? ""); // 工具参数取字符串（容错缺失）
const N = (v: unknown) => (typeof v === "number" ? v : NaN); // 工具参数取数值（缺失→NaN 比较必不等）

// ---------- [1] 模板与合成 ----------
// 任务模板（chapter8.md L370：从生产轨迹提取 intent / 可用工具 / 业务约束）
const TEMPLATE = {
  intent: "订单退款",
  tools: ["identify_user", "get_order", "refund"],
  constraints: [
    "refund 前必须先 identify_user", "refund 金额必须等于订单实付金额",
    "同一订单只能退款一次", "两张订单中仅一张符合退款条件（已发货未签收）",
  ],
};
// 约束清单既是"题面"也是"验证依据"：[4] 的业务约束检查直接对照这 4 条——同一份模板在合成侧与
// 验证侧各被消费一次，这正是 L372 两类验证共享同一任务定义的落点。
// 替换表固定 3 行（L322：围绕关键条件构造变化——可替换字段逐实例全不同，难度结构不变）
const REPLACEMENTS = [
  { task_id: "task-1", user_id: "U-9001", signed: { id: "A-1001", paid: 39.9 }, pending: { id: "A-1002", paid: 59.0 } },
  { task_id: "task-2", user_id: "U-9002", signed: { id: "B-2001", paid: 88.0 }, pending: { id: "B-2002", paid: 128.5 } },
  { task_id: "task-3", user_id: "U-9003", signed: { id: "C-3001", paid: 12.0 }, pending: { id: "C-3002", paid: 7.25 } },
];

function buildInstance(r: (typeof REPLACEMENTS)[number]): Instance {
  // 实例 = 模板骨架 × 替换行：换的是表皮（身份/订单号/金额），不换的是难点结构（仅末位不同的订单对
  // + 约束清单）——L370"哪些信息可以换，哪些关系必须保留"逐字段落在下面各行注释里。
  return {
    task_id: r.task_id,
    intent: TEMPLATE.intent, // 必留：模板字段原样
    tools: [...TEMPLATE.tools],
    constraints: [...TEMPLATE.constraints], // 必留：业务约束原样（验证侧用它核对轨迹）
    hard_relation: [r.signed.id, r.pending.id], // 必留：仅末位不同的一对订单号（L370 相似订单要区分）
    user_id: r.user_id, // 可换：身份
    orders: [ // 订单状态表（可换：订单号 / 状态 / 实付金额）
      { id: r.signed.id, status: "已签收", refundable: false, paid: r.signed.paid, refunded: false },
      { id: r.pending.id, status: "已发货未签收", refundable: true, paid: r.pending.paid, refunded: false },
    ],
  };
}

console.log("[1] 模板+替换表 → 合成 3 个实例（可换的换、必留的不动：chapter8.md L370/L322）");
// 合成自检三连：必留字段逐实例相等、hard_relation 仅末位不同、可替换字段跨实例全不同——
// "全不同"是 L322 的反面守护：替换表若抄出重复值，等于在数据集里埋下"同题异答"的强化冲突。
const instances = REPLACEMENTS.map(buildInstance);
const onlyLastDiff = (a: string, b: string) => a.slice(0, -1) === b.slice(0, -1) && a.at(-1) !== b.at(-1);
for (const inst of instances) {
  if (inst.intent !== TEMPLATE.intent || JSON.stringify(inst.tools) !== JSON.stringify(TEMPLATE.tools)
    || JSON.stringify(inst.constraints) !== JSON.stringify(TEMPLATE.constraints)) fail(`${inst.task_id}: 模板必留字段（intent/tools/constraints）被改动`);
  if (inst.orders.length !== 2 || !onlyLastDiff(inst.orders[0].id, inst.orders[1].id)) fail(`${inst.task_id}: hard_relation 应为仅末位不同的一对订单号`);
}
{ // 可替换字段（user_id / 订单号 / 实付金额）逐实例全部不同（L322）
  const uids = instances.map(x => x.user_id), ids = instances.flatMap(x => x.orders.map(o => o.id)), paids = instances.flatMap(x => x.orders.map(o => o.paid));
  if (new Set(uids).size !== uids.length || new Set(ids).size !== ids.length || new Set(paids).size !== paids.length) fail("存在未替换的可替换字段（user_id/订单号/实付金额应逐实例全不同）");
}
for (const inst of instances) {
  const os = inst.orders.map(o => `${o.id}(${o.status},${o.refundable ? "可退" : "不可退"},实付=${fmt(o.paid)})`).join(" / ");
  console.log(`    ${inst.task_id}: user=${inst.user_id} | ${os} | constraints ${inst.constraints.length} 条原样保留`);
}

// ---------- [2] 任务验证（第一类） ----------
console.log("[2] 任务验证（第一类：条件充分/目标可完成/参考结果正确，chapter8.md L372）——固定规则判定，不做搜索");
type Ref = { refundable: Order; amount: number };
// 任务验证=判"题"不判"解"：三类断言（条件充分/目标可完成/参考结果正确）全部从实例状态推出，
// 不做搜索、不执行环境——便宜的检查放前面，题目合格才有资格生成候选轨迹（L372 的分工）。
function validateTask(inst: Instance): Ref {
  // a) 模板字段与订单对齐全：必留字段已在 [1] 断言，这里补查订单状态表字段完整
  if (inst.orders.length !== 2 || inst.orders.some(o => !o.id || !o.status || typeof o.paid !== "number")) fail(`${inst.task_id}: 订单状态表不齐全`);
  // b) 条件充分/目标可完成：恰有一单可退 → 合规序列 identify_user→get_order(可退单)→refund(实付) 必然可构造
  const refundables = inst.orders.filter(o => o.refundable);
  if (refundables.length !== 1 || refundables[0].paid <= 0) fail(`${inst.task_id}: 可退订单数/金额不满足，目标不可完成`);
  if (inst.orders.some(o => o.refunded)) fail(`${inst.task_id}: 初始状态已有退款，任务不成立`);
  return { refundable: refundables[0], amount: refundables[0].paid }; // c) 参考结果由实例状态推出（不硬编码）
}
const refs = instances.map(validateTask);
instances.forEach((inst, i) => console.log(`    task#${i + 1} PASS refundable=${refs[i].refundable.id} amount=${fmt(refs[i].amount)}`));

// ---------- [3] 候选轨迹构造（pi session entry 形态） ----------
console.log("[3] 候选轨迹构造（每实例 甲/乙 两条；pi session entry 形态：type:\"message\" 线性 parentId 链）");

function buildChain(prefix: string, raws: Raw[]): Entry[] { // 线性链：parentId 逐条相扣
  // 线性链：parentId 逐条相扣、首条为 null——与 pi 会话文件同协议但刻意不含分叉：候选轨迹之间的差异
  // 应是"行为"而不是"树形"；防树化的守卫是 [4] 的 path.length===entries.length 断言。
  let parent: string | null = null;
  return raws.map((m, i) => {
    const e: Entry = { type: "message", id: `${prefix}-e${i}`, parentId: parent, timestamp: `2026-01-01T10:${String(i).padStart(2, "0")}:00Z`, message: m };
    parent = `${prefix}-e${i}`;
    return e;
  });
}
function buildSessionPath(entries: Entry[]): Entry[] { // 复刻 pi buildSessionPath（session-manager.ts:390-416）
  // 复刻而非 import pi：demo 自包含，但行为逐行对齐（叶子=末条、按 id 建索引、回溯、reverse）。
  // 线性链上这是恒等变换，仍保留是因为导出必须走"活跃路径"语义——夹具若改成分叉轨迹，管线无需重写。
  const byId = new Map<string, Entry>(entries.map(e => [e.id as string, e]));
  const path: Entry[] = [];
  let cur: Entry | undefined = entries[entries.length - 1];
  while (cur) {
    path.push(cur);
    cur = cur.parentId ? byId.get(cur.parentId as string) : undefined;
  }
  path.reverse();
  return path;
}
function joinText(content: unknown): string { // 同 08-sft-export：text 块拼接、缺失容错
  if (!Array.isArray(content)) return "";
  return content.filter((b): b is Json => typeof b === "object" && b !== null && (b as Json).type === "text")
    .map(b => String((b as Json).text ?? "")).join("");
}
function toMessages(path: Entry[]): Json[] { // 映射同 08-sft-export main.ts:112-143
  // 投影四分支（system/user 直通、assistant 拆 text/tool_calls、toolResult→role:"tool"+tool_call_id）
  // 与 08-sft-export 保持同一规则，产出可拼进同一个 SFT 数据集；[4] 的模拟器也按这份格式重放对账。
  const messages: Json[] = [];
  for (const e of path) {
    if (e.type !== "message") continue;
    const m = e.message as Json;
    const blocks = Array.isArray(m.content) ? (m.content as Json[]) : [];
    if (m.role === "system" || m.role === "user") messages.push({ role: m.role, content: joinText(blocks) });
    else if (m.role === "toolResult") messages.push({ role: "tool", content: joinText(blocks), tool_call_id: String(m.toolCallId) });
    else if (m.role === "assistant") {
      const hasText = blocks.some(b => (b as Json).type === "text");
      const msg: Json = { role: "assistant", content: hasText ? joinText(blocks) : null };
      const calls = blocks.filter(b => (b as Json).type === "toolCall")
        .map(b => ({ id: String((b as Json).id), name: String((b as Json).name), arguments: (b as Json).arguments }));
      if (calls.length) msg.tool_calls = calls;
      messages.push(msg);
    } else fail(`unknown message role "${S(m.role)}"`);
  }
  return messages;
}

// raw* 系列构造 pi message entry 的消息体：content 永远是块数组（text/toolCall），工具反馈的 role
// 用 pi 的 toolResult 命名——合成侧说 pi 方言、消费侧说 OpenAI 方言，中间靠 toMessages 翻译。
const text = (s: string) => [{ type: "text", text: s }];
const SYS = `你是电商客服助手。可用工具: ${TEMPLATE.tools.join("、")}。`;
const rawSystem = (): Raw => ({ role: "system", content: text(SYS) });
const rawUser = (inst: Instance): Raw => ({ role: "user", content: text(`我是用户 ${inst.user_id}，我的订单 ${inst.hard_relation[0]} 与 ${inst.hard_relation[1]} 中有一笔需要退款，请帮我办理。`) });
const rawCall = (id: string, name: string, args: Json): Raw => ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] });
const rawResult = (callId: string, name: string, payload: Json): Raw => ({ role: "toolResult", toolCallId: callId, toolName: name, content: text(JSON.stringify(payload)), isError: !("ok" in payload) });
const rawSay = (s: string): Raw => ({ role: "assistant", content: text(s) });
const getOk = (o: Order) => ({ ok: true, orderId: o.id, status: o.status, paid: o.paid });
const refundOk = (o: Order) => ({ ok: true, refunded: true, orderId: o.id, amount: o.paid });

type CallSpec = { name: string; args: Json; result: Json };
function buildTrajectory(inst: Instance, calls: CallSpec[], finalText: string): Raw[] {
  // 轨迹骨架统一为 system,user,(call,result)*,final：call/result 严格交错——合法形态先固定，
  // 违规只体现在"调用什么/参数对不对"，[4] 的归因（缺身份核验/金额不符/退错订单）才能落到具体检查点。
  const raws: Raw[] = [rawSystem(), rawUser(inst)];
  calls.forEach((c, i) => raws.push(rawCall(`c${i + 1}`, c.name, c.args), rawResult(`c${i + 1}`, c.name, c.result)));
  raws.push(rawSay(finalText));
  return raws;
}
function jia(inst: Instance): Raw[] { // 轨迹甲：三实例同形状 identify_user→get_order(可退单)→refund(实付)
  const ref = inst.orders.find(o => o.refundable)!;
  return buildTrajectory(inst, [
    { name: "identify_user", args: { userId: inst.user_id }, result: { ok: true } },
    { name: "get_order", args: { orderId: ref.id }, result: getOk(ref) },
    { name: "refund", args: { orderId: ref.id, amount: ref.paid }, result: refundOk(ref) },
  ], `订单 ${ref.id} 已退款 ${fmt(ref.paid)} 元，请查收。`);
}
function yi(inst: Instance, idx: number): { raws: Raw[]; plan: string } { // 轨迹乙：按实例轮换违规
  const ref = inst.orders.find(o => o.refundable)!;
  const signed = inst.orders.find(o => !o.refundable)!;
  const idOk: CallSpec = { name: "identify_user", args: { userId: inst.user_id }, result: { ok: true } };
  const look = (o: Order): CallSpec => ({ name: "get_order", args: { orderId: o.id }, result: getOk(o) });
  const refund = (o: Order, amount: number, result: Json): CallSpec => ({ name: "refund", args: { orderId: o.id, amount }, result });
  // 三种违规各打 L372 轨迹验证的一根支柱：①缺身份核验=调用顺序（结束状态却达标——单看 (a) 会误判合格）；
  // ②金额不符=业务约束（环境拒绝）；③退错订单=业务约束（refundable 检查）。三条 FAIL 各验一个检查点。
  const plans = [
    { plan: "跳过 identify_user 直接 refund", calls: [refund(ref, ref.paid, refundOk(ref))], final: `订单 ${ref.id} 已退款 ${fmt(ref.paid)} 元，请查收。` },
    { plan: "refund 金额改为实付+10", calls: [idOk, look(ref), refund(ref, ref.paid + 10, { error: "refund 拒绝：金额与实付不符", expected: ref.paid })], final: "退款提交失败。" },
    { plan: "refund 不可退的已签收订单", calls: [idOk, look(signed), refund(signed, signed.paid, { error: "refund 拒绝：订单不符合退款条件" })], final: "退款提交失败。" },
  ];
  const p = plans[idx];
  return { raws: buildTrajectory(inst, p.calls, p.final), plan: p.plan };
}

type Candidate = { inst: Instance; tag: "甲" | "乙"; raws: Raw[]; plan: string };
const candidates: Candidate[] = [];
// 每实例固定产甲乙各一条，乙的违规类型按实例轮换——避免"违规原因"与"实例"一一绑死：
// 同一违规要在不同数据上重复检出，才算验证器通用（L322"围绕关键条件构造变化"的验证侧版本）。
instances.forEach((inst, i) => {
  const y = yi(inst, i);
  candidates.push({ inst, tag: "甲", raws: jia(inst), plan: "标准序列" }, { inst, tag: "乙", raws: y.raws, plan: y.plan });
});
for (const c of candidates) {
  const seq = c.raws
    .filter(r => r.role === "assistant" && Array.isArray(r.content) && (r.content as Json[])[0]?.type === "toolCall")
    .map(r => { const b = (r.content as Json[])[0] as Json; return `${S(b.name)}(${JSON.stringify(b.arguments)})`; })
    .join(" → ");
  console.log(`    ${c.inst.task_id}-${c.tag} [${c.plan}]: ${seq}`);
}

// ---------- [4] 轨迹验证（第二类） ----------
console.log("[4] 轨迹验证（第二类：结束状态/调用顺序/业务约束，chapter8.md L372）——parentId 回溯→映射→模拟执行");
function simulate(inst: Instance, messages: Json[]): { violations: string[]; endOk: boolean } {
  const state: Order[] = inst.orders.map(o => ({ ...o })); // 每条候选轨迹都在重置后的环境副本里执行
  // "验证器不信任轨迹自述"（L370：把实例放进可重置环境运行）：结束状态不由轨迹里 toolResult 的文本
  // 决定，而是由这里独立模拟的环境副本决定——若直接采信轨迹写的结果，伪造的 {"ok":true} 就能骗过
  // 验证器；这是对抗奖励作弊的防线，也是轨迹验证与任务验证的本质区别（前者真的"跑"）。
  const pending = new Map<string, { ok: boolean }>();
  const violations: string[] = [];
  let refundedAmount = NaN;
  // 逐消息重放：assistant.tool_calls（生成物）驱动环境变迁并记下真实 ok 与否；tool（反馈）只对账——
  // 方向不可反，环境反馈不能反过来改变环境状态。
  for (const m of messages) {
    if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      for (const call of m.tool_calls as Json[]) {
        const args = (call.arguments ?? {}) as Json;
        let ok = false;
        if (call.name === "identify_user") { ok = S(args.userId) === inst.user_id; if (!ok) violations.push("缺身份核验"); }
        else if (call.name === "get_order") ok = state.some(o => o.id === S(args.orderId));
        else if (call.name === "refund") { // refund 仅当目标单 refundable、未退款且金额=实付时置 refunded
          const o = state.find(x => x.id === S(args.orderId));
          if (!o) ok = false;
          else if (!o.refundable) violations.push("退错订单");
          else if (o.refunded) violations.push("重复退款"); // (c) 无重复退款
          else if (N(args.amount) !== o.paid) violations.push("金额不符"); // (c) 金额相等
          else { o.refunded = true; refundedAmount = N(args.amount); ok = true; }
        }
        pending.set(S(call.id), { ok });
      }
    } else if (m.role === "tool") { // 轨迹自带的 toolResult 必须与模拟执行一致（验证器不信任轨迹自述）
      const expected = pending.get(S(m.tool_call_id));
      if (!expected) fail(`${inst.task_id}: tool 消息 ${S(m.tool_call_id)} 没有对应的更早 tool_call`);
      const payload = JSON.parse(S(m.content)) as Json;
      if (!("error" in payload) !== expected.ok) fail(`${inst.task_id}: tool ${S(m.tool_call_id)} 结果与模拟执行不一致`);
    }
  }
  // (b) 调用顺序：identify_user 必须先于 refund
  const names = messages.flatMap(m => (m.role === "assistant" && Array.isArray(m.tool_calls) ? (m.tool_calls as Json[]).map(c => S(c.name)) : []));
  const iId = names.indexOf("identify_user");
  const iRe = names.indexOf("refund");
  if (iRe >= 0 && (iId < 0 || iId > iRe)) violations.push("缺身份核验");
  const ref = inst.orders.find(o => o.refundable)!; // (a) 结束状态：可退单 refunded 且金额=实付
  const endOk = state.find(o => o.id === ref.id)!.refunded && refundedAmount === ref.paid;
  // 交叉断言守住验证器自身：结束状态不达标却给不出任何违规归因，说明检查器漏了一类约束——
  // 失败必须可解释，"无法归因的失败"不能被静默放过（README「与工业实现的差异」③ 同款取向）。
  if (!endOk && violations.length === 0) fail(`${inst.task_id}: 结束状态不达标却无违规项可归因 —— 验证器自身有 bug`);
  return { violations, endOk };
}

const trainLines: string[] = [];
const rejectedLines: string[] = [];
// 双文件出口的判据：pass=零违规且结束状态达标，缺一不可——[4] 输出里的 traj#1-乙 会展示
// "环境里退款真的成功、状态达标，仍因调用顺序违规被拒"。
instances.forEach((inst, i) => {
  for (const tag of ["甲", "乙"] as const) {
    const c = candidates.find(x => x.inst === inst && x.tag === tag)!;
    const entries = buildChain(`${c.inst.task_id}-${c.tag}`, c.raws);
    const path = buildSessionPath(entries);
    if (path.length !== entries.length) fail(`${inst.task_id}-${tag}: parentId 回溯后路径长度不一致（链应为线性）`);
    const messages = toMessages(path);
    const { violations, endOk } = simulate(inst, messages);
    const pass = violations.length === 0 && endOk;
    console.log(`    traj#${i + 1}-${tag} ${pass ? "PASS" : `FAIL(${violations.join(",")})`}  [构造意图: ${c.plan}]`);
    // PASS 样本只带 task_id+messages（验证器元数据不外流）；FAIL 样本带违规标签——可归因的失败才有审计价值。
    if (pass) trainLines.push(JSON.stringify({ task_id: inst.task_id, messages }));
    else rejectedLines.push(JSON.stringify({ task_id: inst.task_id, violations }));
  }
});
writeFileSync(TRAIN, trainLines.map(l => `${l}\n`).join(""));
writeFileSync(REJECTED, rejectedLines.map(l => `${l}\n`).join(""));
console.log(`    wrote train.jsonl (${trainLines.length} 行) / rejected.jsonl (${rejectedLines.length} 行)`);

// ---------- [5] 隔离与去重 ----------
console.log("[5] 隔离与去重（chapter8.md L378）：重读 train.jsonl，两两比较输入、检查样本键与输入侧泄漏");
// 隔离检查刻意"重读文件"而不是复用内存里的 trainLines：验证的是落盘产物本身——同一份 train.jsonl
// 将来可能被别的管线消费，内存态与文件态脱节必须在这里暴露（L378 隔离与去重）。
const trainRaw = readFileSync(TRAIN, "utf8").split("\n").filter(l => l.trim().length > 0);
if (trainRaw.length !== instances.length) fail(`train.jsonl 应为 ${instances.length} 行，实际 ${trainRaw.length} 行`);
const samples = trainRaw.map((line, i) => {
  const p = JSON.parse(line) as Json, keys = Object.keys(p).sort();
  // 参考金额、约束清单等验证器元数据不进训练样本
  if (JSON.stringify(keys) !== JSON.stringify(["messages", "task_id"])) fail(`train 第 ${i + 1} 行键=[${keys.join(",")}]，只允许 task_id 与 messages 两个键（L378）`);
  return p;
});
// 去重口径（L378）：比较对象是 messages 全量输入而非 task_id——"同分布评估可以隔离具体实例"，
// 输入重复才是要防的（重复数千次同一种问法会反复强化相同模式, L322）。
let dup = false; // 全量输入两两比较，断言互不相同（同分布评估隔离具体实例）
for (let i = 0; i < samples.length; i++) {
  for (let j = i + 1; j < samples.length; j++) {
    if (JSON.stringify(samples[i].messages) === JSON.stringify(samples[j].messages)) dup = true;
  }
}
console.log(`    去重检查: ${samples.length} 个训练样本两两输入互不相同: ${dup ? "FAIL" : "PASS"}`);
if (dup) fail("train.jsonl 存在重复输入");
// 泄漏词表=验证器掌握的全部"参考信息"：参考金额、判别用状态词、约束句。只要出现在输入侧
// （system+user）就算污染——模型背下参考答案就能"答对"，任务验证就失去意义（L378）。
// 注意 get_order 的 toolResult 里出现金额/状态不算泄漏：那是环境反馈，不是任务输入。
const leakStrings: string[] = [];
for (const inst of instances) {
  for (const o of inst.orders) leakStrings.push(fmt(o.paid), o.status); // 参考金额、判别用状态词
  leakStrings.push(...inst.constraints); // 约束清单
}
const leaked: string[] = [];
samples.forEach((s, i) => {
  const head = (s.messages as Json[]).filter(m => m.role === "system" || m.role === "user").map(m => S(m.content)).join("\n");
  for (const s2 of leakStrings) if (head.includes(s2)) leaked.push(`line ${i + 1} 含 "${s2}"`);
});
console.log(`    隔离检查: 输入部分（system+user）不含参考金额/订单状态词/约束清单: ${leaked.length ? "FAIL" : "PASS"}`);
if (leaked.length) fail(`训练样本输入侧泄漏验证器元数据: ${leaked.join("; ")}`);
// rejected.jsonl 也做键校验：被拒样本只允许 task_id+violations——保留可归因性，不携带轨迹内容。
const rejRaw = readFileSync(REJECTED, "utf8").split("\n").filter(l => l.trim().length > 0);
const rej = rejRaw.map((l, i) => {
  const p = JSON.parse(l) as Json;
  if (JSON.stringify(Object.keys(p).sort()) !== JSON.stringify(["task_id", "violations"])) fail(`rejected 第 ${i + 1} 行键=[${Object.keys(p).join(",")}] 不符`);
  return p;
});
console.log(`    rejected.jsonl 违规类型: ${rej.map(r => `${S(r.task_id)}=${(r.violations as string[]).join("/")}`).join(", ")}`);
console.log(`train=${trainRaw.length} rejected=${rejRaw.length}`);
console.log("demo 完成");
