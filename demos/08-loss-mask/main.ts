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
// 机制地图: [1] 读入 OpenAI 格式样本并校验角色封闭集 → [2] 逐消息构造"监督文本"（assistant=文本+序列化
//          tool_calls，其余=content）→ [3][4] correctMask：只有 assistant 计分，汇总监督占比 →
//          [5] naiveMask 反例（tool 也计分）量化污染 → [6] 四条断言钉死"差值恰为 tool 字符数"。

import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = import.meta.dirname;

// 四种角色同构为一个 Msg 类型（OpenAI chat 格式）：assistant 可带 tool_calls（模型生成物）、
// tool 带 tool_call_id（环境反馈回指）。类型本身不区分"生成物/反馈"，区分只发生在 mask 函数——
// 这正是书 L631"训练系统需要能区分两类 token"在数据层的落点（pi 用消息类型区分，见 README Pi 对照）。
type ToolCall = { id: string; name: string; arguments: Record<string, unknown> };
type Msg = {
  role: string;
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
};

// 每消息一份计分账目：chars=监督文本长度，correctTrain/naiveTrain=两种 mask 下的计分字符数，
// preview 截前 24 字符——"什么在被计分"要能从输出里直接看出来。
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
// [...s] 按 Unicode 码点切分而非 UTF-16 编码单元：中文一个字就是一个监督单位。这是教学具象——
// 真实训练以 tokenizer 的 token 为单位（README「边界」），字符级足以展示 mask 的"位置决策"本质。

// (2) 工具调用序列化：每个 tool_call 按固定键序 name→arguments 构造对象再 stringify，
//     得 '{"name":"get_order","arguments":{"orderId":"ORDER-1001"}}'（多个元素直接拼接）
// 固定键序（name→arguments）保证序列化字节串确定——JSON.stringify 按键的插入序输出，换序会改变
// 计分数；真实训练里这段文本对应 chat template 渲染出的调用段。
function serializeToolCalls(m: Msg): string {
  return (m.tool_calls ?? [])
    .map((tc) => JSON.stringify({ name: tc.name, arguments: tc.arguments }))
    .join("");
}

// 该消息的监督文本（被逐字符打 mask 的文本）：
//   assistant = 文本 + 序列化后的 tool_calls；system/user/tool = content
// 注意 tool 的 content 也进入"监督文本"（参与 chars 统计），但 correctMask 下计 0 分——
// 环境反馈"在场但不计分"：它通过条件上下文影响前向计算，只是不更新参数（L631）。
function supervisionText(m: Msg): string {
  if (m.role === "assistant") return (m.content ?? "") + serializeToolCalls(m);
  return m.content ?? "";
}

// (3)(4) 正确 mask：只有 assistant 的字符计 1（chapter8.md L631：只对模型生成的动作计损失）。
// naive mask：仅一处不同——tool 的字符也计 1（chapter8.md L54 铁律反例）。
// 两种 mask 的唯一差异就是第二个 if：naive 多给 tool 计分。差值=全部 tool 字符数=被污染的监督信号量。
function trainCount(role: string, charsN: number, naive: boolean): number {
  if (role === "assistant") return charsN;
  if (naive && role === "tool") return charsN;
  return 0;
}

console.log("[1] 读取 fixture/sample.json（OpenAI chat 格式 {\"messages\":[...]}）");
// 契约校验先行：文件必须是合法 JSON、messages 非空——夹具坏损在入口就失败，不产出误导性计分表。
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
// role 逐条校验：system/user/assistant/tool 四类是 chat 格式"谁在说话"的封闭集，
// 多出任何一类就无法决定 mask 归属（trainCount 没有第五个分支）。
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
// m2 的监督文本恰好只有 tool_calls（content=null）：工具调用示范的极端形态——模型此刻的全部
// "动作"就是那段调用参数 JSON（L52"学习接下来应选择哪个工具、填写哪些参数"）。
const serializedToolCalls = serializeToolCalls(m2);
console.log(`    m2 的监督文本 = 序列化 tool_calls = ${serializedToolCalls}`);

// 一次性算好每条消息在两种 mask 下的账目，[3]-[6] 全部只读这份账目不再重算——
// 单一事实源，断言与打印不会各说各话。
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
// 逐条打印让"同是 JSON、计分天差地别"并排可见：m2(57)全额、m3(80)零分——只差在谁写的（L631）。
for (const s of stats) {
  const pct = s.chars === 0 ? "0.0" : ((s.correctTrain / s.chars) * 100).toFixed(1);
  console.log(
    `    m${s.i} role=${s.role} chars=${s.chars} train=${s.correctTrain}(${pct}%) ${s.preview}`,
  );
}

// 三笔总账并排：total/正确监督数/naive 监督数。[5] 的差值等式与 [6] 的断言 4 都从这三笔导出，
// 占比口径统一为"计分字符/总字符"——分母含全部角色，而非只数生成物。
const total = stats.reduce((a, s) => a + s.chars, 0);
const correctTotal = stats.reduce((a, s) => a + s.correctTrain, 0);
const naiveTotal = stats.reduce((a, s) => a + s.naiveTrain, 0);

// 汇总占比量化 mask 的"数据利用率"代价：correct 下过半字符不作监督，但它们仍通过条件上下文参与
// 前向计算——屏蔽≠丢弃（L631"反馈仍作为上下文参与后续计算"）。
console.log("[4] 正确 mask 汇总");
console.log(
  `    总字符数=${total}  监督字符数=${correctTotal}  占比=${((correctTotal / total) * 100).toFixed(1)}%` +
  `（system/user/tool 全部是上下文，计 0 分）`,
);

// 反例必须可量化才有说服力：naive−correct 差值恰等于 m3 全部字符——错标污染的不是零星几个 token，
// 而是"环境反馈"这整块语义（L54 铁律反例的数字版）。
console.log("[5] 反例对比（naiveMask：把 tool 返回的订单 JSON 也标作助手输出）");
console.log(
  `    naive 监督总数=${naiveTotal}（占比 ${((naiveTotal / total) * 100).toFixed(1)}%）  ` +
  `naive−correct 差值=${naiveTotal - correctTotal}  m3(tool) 字符数=${stats[3].chars}`,
);
console.log("    结论: 把订单 JSON 计入监督 = 教模型自己续写本该由订单系统提供的信息（chapter8.md L54）");

console.log("[6] 断言");
const byIdx = (i: number) => stats[i];
// 四条断言钉死不变量：非 assistant 恒 0 分、m2 计分=调用串长、纯文本 assistant 两 mask 同额、
// naive−correct=m3。最后一条把"反例污染量"从叙述变成可回归校验的等式。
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
// 断言失败计数到统一出口：任一失败 exit 1——计分表的正确性没有部分正确。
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
