// 08-task-verify — 任务模板→合成实例→任务/轨迹双验证→隔离过滤出训练数据
// 书籍出处: ai-agent-book/book/chapter8.md — L370 可换/必留（身份订单替换、相似订单区分关系保留）；L372 两类验证分工（任务验证=
//   条件充分/目标可完成/参考结果正确；轨迹验证=结束状态/调用顺序/业务约束）；L322 围绕关键条件构造变化；L378 隔离与去重（仅供评分的信息留在验证侧）
// pi 对照: pi/packages/coding-agent/src/core/session-manager.ts:57-67（SessionEntryBase/SessionMessageEntry）、:390-416（buildSessionPath：叶子默认取最后一条 entry，沿 parentId 回溯后 reverse）
// 候选轨迹为 pi session entry 形态（type:"message" 线性 parentId 链），entry→messages 映射同 08-sft-export。
// 零依赖、零参数、无网络、无 LLM、全程确定性（时间戳固定）。运行: node main.ts → train.jsonl / rejected.jsonl

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = import.meta.dirname;
const TRAIN = join(ROOT, "train.jsonl");
const REJECTED = join(ROOT, "rejected.jsonl");

type Json = Record<string, unknown>;
type Entry = Json; // pi session entry（type/id/parentId/timestamp/message）
type Raw = Json; // entry.message 的消息体
type Order = { id: string; status: string; refundable: boolean; paid: number; refunded: boolean };
type Instance = { task_id: string; intent: string; tools: string[]; constraints: string[]; hard_relation: [string, string]; user_id: string; orders: Order[] };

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
// 替换表固定 3 行（L322：围绕关键条件构造变化——可替换字段逐实例全不同，难度结构不变）
const REPLACEMENTS = [
  { task_id: "task-1", user_id: "U-9001", signed: { id: "A-1001", paid: 39.9 }, pending: { id: "A-1002", paid: 59.0 } },
  { task_id: "task-2", user_id: "U-9002", signed: { id: "B-2001", paid: 88.0 }, pending: { id: "B-2002", paid: 128.5 } },
  { task_id: "task-3", user_id: "U-9003", signed: { id: "C-3001", paid: 12.0 }, pending: { id: "C-3002", paid: 7.25 } },
];

function buildInstance(r: (typeof REPLACEMENTS)[number]): Instance {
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
  let parent: string | null = null;
  return raws.map((m, i) => {
    const e: Entry = { type: "message", id: `${prefix}-e${i}`, parentId: parent, timestamp: `2026-01-01T10:${String(i).padStart(2, "0")}:00Z`, message: m };
    parent = `${prefix}-e${i}`;
    return e;
  });
}
function buildSessionPath(entries: Entry[]): Entry[] { // 复刻 pi buildSessionPath（session-manager.ts:390-416）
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
function toMessages(path: Entry[]): Json[] { // 映射同 08-sft-export main.ts:89-111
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
  const pending = new Map<string, { ok: boolean }>();
  const violations: string[] = [];
  let refundedAmount = NaN;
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
  if (!endOk && violations.length === 0) fail(`${inst.task_id}: 结束状态不达标却无违规项可归因 —— 验证器自身有 bug`);
  return { violations, endOk };
}

const trainLines: string[] = [];
const rejectedLines: string[] = [];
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
    if (pass) trainLines.push(JSON.stringify({ task_id: inst.task_id, messages }));
    else rejectedLines.push(JSON.stringify({ task_id: inst.task_id, violations }));
  }
});
writeFileSync(TRAIN, trainLines.map(l => `${l}\n`).join(""));
writeFileSync(REJECTED, rejectedLines.map(l => `${l}\n`).join(""));
console.log(`    wrote train.jsonl (${trainLines.length} 行) / rejected.jsonl (${rejectedLines.length} 行)`);

// ---------- [5] 隔离与去重 ----------
console.log("[5] 隔离与去重（chapter8.md L378）：重读 train.jsonl，两两比较输入、检查样本键与输入侧泄漏");
const trainRaw = readFileSync(TRAIN, "utf8").split("\n").filter(l => l.trim().length > 0);
if (trainRaw.length !== instances.length) fail(`train.jsonl 应为 ${instances.length} 行，实际 ${trainRaw.length} 行`);
const samples = trainRaw.map((line, i) => {
  const p = JSON.parse(line) as Json, keys = Object.keys(p).sort();
  // 参考金额、约束清单等验证器元数据不进训练样本
  if (JSON.stringify(keys) !== JSON.stringify(["messages", "task_id"])) fail(`train 第 ${i + 1} 行键=[${keys.join(",")}]，只允许 task_id 与 messages 两个键（L378）`);
  return p;
});
let dup = false; // 全量输入两两比较，断言互不相同（同分布评估隔离具体实例）
for (let i = 0; i < samples.length; i++) {
  for (let j = i + 1; j < samples.length; j++) {
    if (JSON.stringify(samples[i].messages) === JSON.stringify(samples[j].messages)) dup = true;
  }
}
console.log(`    去重检查: ${samples.length} 个训练样本两两输入互不相同: ${dup ? "FAIL" : "PASS"}`);
if (dup) fail("train.jsonl 存在重复输入");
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
const rejRaw = readFileSync(REJECTED, "utf8").split("\n").filter(l => l.trim().length > 0);
const rej = rejRaw.map((l, i) => {
  const p = JSON.parse(l) as Json;
  if (JSON.stringify(Object.keys(p).sort()) !== JSON.stringify(["task_id", "violations"])) fail(`rejected 第 ${i + 1} 行键=[${Object.keys(p).join(",")}] 不符`);
  return p;
});
console.log(`    rejected.jsonl 违规类型: ${rej.map(r => `${S(r.task_id)}=${(r.violations as string[]).join("/")}`).join(", ")}`);
console.log(`train=${trainRaw.length} rejected=${rejRaw.length}`);
console.log("demo 完成");
