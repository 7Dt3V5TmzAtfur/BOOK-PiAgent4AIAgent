// 08-loss-mask — SFT loss masking：只给助手生成的 token 计分，工具返回必须是上下文
// 书籍出处: ai-agent-book/book/chapter8.md L54（loss masking 定义；铁律反例"若把订单内容也标作助手输出，
//           就会教模型自己续写本该由订单系统提供的信息"）
//           ai-agent-book/book/chapter8.md L631（只对模型生成的推理/调用参数/回答计损失，屏蔽环境反馈；
//           反馈仍作为上下文参与后续计算）
// pi 对照:  pi/packages/ai/src/types.ts:609-611        AssistantMessage：模型生成物（文本/思考/ToolCall）都在 assistant 消息上
//           pi/packages/ai/src/types.ts:664-668        ToolResultMessage：环境反馈是独立类型 role=="toolResult"，与生成物分型
//           pi/packages/coding-agent/src/core/session-manager.ts:439-466  sessionEntryToContextMessages：哪些 entry 进入上下文
// 自包含：fixture/sample.json 内联一份 OpenAI chat 格式样本（即 08-sft-export 的输出格式，不读其产物）。
// 零依赖、零参数、无网络、无随机。运行: node main.ts

import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = import.meta.dirname;

type ToolCall = { id: string; name: string; arguments: Record<string, unknown> };
type Msg = {
  role: string;
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
};

type Stat = {
  i: number;
  role: string;
  text: string;
  chars: number;
  correctTrain: number; // correctMask 下计分字符数
  naiveTrain: number; // naiveMask 下计分字符数
  preview: string;
};

function fail(msg: string): never {
  console.error(`[fail] ${msg}`);
  process.exit(1);
}

// 字符级 tokenize：每个字符（含空格标点）各算一个监督单位
const chars = (s: string): string[] => [...s];

// (2) 工具调用序列化：每个 tool_call 按固定键序 name→arguments 构造对象再 stringify，
//     得 '{"name":"get_order","arguments":{"orderId":"ORDER-1001"}}'（多个元素直接拼接）
function serializeToolCalls(m: Msg): string {
  return (m.tool_calls ?? [])
    .map((tc) => JSON.stringify({ name: tc.name, arguments: tc.arguments }))
    .join("");
}

// 该消息的监督文本（被逐字符打 mask 的文本）：
//   assistant = 文本 + 序列化后的 tool_calls；system/user/tool = content
function supervisionText(m: Msg): string {
  if (m.role === "assistant") return (m.content ?? "") + serializeToolCalls(m);
  return m.content ?? "";
}

// (3)(4) 正确 mask：只有 assistant 的字符计 1（chapter8.md L631：只对模型生成的动作计损失）。
// naive mask：仅一处不同——tool 的字符也计 1（chapter8.md L54 铁律反例）。
function trainCount(role: string, charsN: number, naive: boolean): number {
  if (role === "assistant") return charsN;
  if (naive && role === "tool") return charsN;
  return 0;
}

console.log("[1] 读取 fixture/sample.json（OpenAI chat 格式 {\"messages\":[...]}）");
let doc: unknown;
try {
  doc = JSON.parse(readFileSync(join(ROOT, "fixture", "sample.json"), "utf8"));
} catch {
  fail("fixture/sample.json 不是合法 JSON");
}
const messages = (doc as { messages?: unknown }).messages;
if (!Array.isArray(messages) || messages.length === 0) {
  fail('fixture/sample.json 必须含非空 "messages" 数组');
}
for (const [i, m] of (messages as Msg[]).entries()) {
  if (typeof m?.role !== "string") fail(`messages[${i}] 缺 role`);
  if (!["system", "user", "assistant", "tool"].includes(m.role)) {
    fail(`messages[${i}] role=${m.role} 不在 system/user/assistant/tool 内`);
  }
}
console.log(`    共 ${messages.length} 条消息，角色依次: ${(messages as Msg[]).map((m) => m.role).join(" → ")}`);

console.log("[2] 逐消息构造监督文本并按字符打 mask（correctMask vs naiveMask）");
const m2 = (messages as Msg[])[2];
if (m2?.role !== "assistant" || !Array.isArray(m2.tool_calls)) {
  fail("messages[2] 应为带 tool_calls 的 assistant 消息（fixture 契约）");
}
const serializedToolCalls = serializeToolCalls(m2);
console.log(`    m2 的监督文本 = 序列化 tool_calls = ${serializedToolCalls}`);

const stats: Stat[] = (messages as Msg[]).map((m, i) => {
  const text = supervisionText(m);
  const n = chars(text).length;
  return {
    i,
    role: m.role,
    text,
    chars: n,
    correctTrain: trainCount(m.role, n, false),
    naiveTrain: trainCount(m.role, n, true),
    preview: chars(text).slice(0, 24).join(""),
  };
});

console.log("[3] 每消息计分明细（correctMask：只有 assistant 计分）");
for (const s of stats) {
  const pct = s.chars === 0 ? "0.0" : ((s.correctTrain / s.chars) * 100).toFixed(1);
  console.log(
    `    m${s.i} role=${s.role} chars=${s.chars} train=${s.correctTrain}(${pct}%) ${s.preview}`,
  );
}

const total = stats.reduce((a, s) => a + s.chars, 0);
const correctTotal = stats.reduce((a, s) => a + s.correctTrain, 0);
const naiveTotal = stats.reduce((a, s) => a + s.naiveTrain, 0);

console.log("[4] 正确 mask 汇总");
console.log(
  `    总字符数=${total}  监督字符数=${correctTotal}  占比=${((correctTotal / total) * 100).toFixed(1)}%` +
  `（system/user/tool 全部是上下文，计 0 分）`,
);

console.log("[5] 反例对比（naiveMask：把 tool 返回的订单 JSON 也标作助手输出）");
console.log(
  `    naive 监督总数=${naiveTotal}（占比 ${((naiveTotal / total) * 100).toFixed(1)}%）  ` +
  `naive−correct 差值=${naiveTotal - correctTotal}  m3(tool) 字符数=${stats[3].chars}`,
);
console.log("    结论: 把订单 JSON 计入监督 = 教模型自己续写本该由订单系统提供的信息（chapter8.md L54）");

console.log("[6] 断言");
const byIdx = (i: number) => stats[i];
const checks: Array<[string, boolean]> = [
  [
    "correct 下 m0/m1/m3/m5 train=0（且角色确为 system/user/tool/user）",
    [0, 1, 3, 5].every((i) => {
      const s = byIdx(i);
      return s.role !== "assistant" && s.correctTrain === 0;
    }),
  ],
  [
    "correct 下 m2 train == 序列化 tool_calls 串长度",
    byIdx(2).role === "assistant" &&
      byIdx(2).correctTrain === chars(serializedToolCalls).length,
  ],
  [
    "m4/m6 在两种 mask 下均全额计分（train==chars）",
    [4, 6].every((i) => {
      const s = byIdx(i);
      return s.role === "assistant" && s.correctTrain === s.chars && s.naiveTrain === s.chars;
    }),
  ],
  [
    "naive−correct 差值 == m3 字符数",
    naiveTotal - correctTotal === byIdx(3).chars && byIdx(3).role === "tool",
  ],
];
let failed = 0;
for (const [name, ok] of checks) {
  console.log(`    ${ok ? "✓" : "✗"} ${name}`);
  if (!ok) failed++;
}
if (failed > 0) {
  console.error(`[fail] ${failed}/${checks.length} 条断言未通过`);
  process.exit(1);
}
console.log(`    ${checks.length}/${checks.length} 全过 → PASS`);
console.log("demo 完成");
