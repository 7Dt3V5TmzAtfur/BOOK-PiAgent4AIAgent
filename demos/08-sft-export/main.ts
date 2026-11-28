// 08-sft-export — 会话 JSONL 活跃分支重建并导出 SFT 训练样本（分叉轨迹 → {messages} 样本）
// 书籍出处: ai-agent-book/book/chapter8.md L368-376（生产轨迹→训练数据）、L50-52（示范=输入+期望输出）
// pi 对照:  pi/packages/coding-agent/src/core/session-manager.ts:41 (CURRENT_SESSION_VERSION=3)
//           :390-416 (buildSessionPath: 默认 leaf=最后一条 entry, 沿 parentId 回溯后 reverse)
//           :439-466 (sessionEntryToContextMessages: 只投影 type=="message" 的 entry)
// 零依赖、零参数、无随机、无网络、无时间依赖（fixture 时间戳全部固定）。
// 运行: node main.ts（fixture/session.jsonl → sft.jsonl）

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = import.meta.dirname;
const FIXTURE = join(ROOT, "fixture", "session.jsonl");
const OUT = join(ROOT, "sft.jsonl");

type Json = Record<string, unknown>;
type Msg = { role: string; content: string | null; tool_calls?: Array<{ id: string; name: string; arguments: unknown }> };

function fail(msg: string): never {
  console.error(`[fail] ${msg}`);
  process.exit(1);
}

// 文本块拼接（对照 pi: session 文件不校验解析，content 缺失要容错）
function joinText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is Json => typeof b === "object" && b !== null && (b as Json).type === "text")
    .map((b) => String((b as Json).text ?? ""))
    .join("");
}

console.log("[1] 逐行 JSON.parse fixture/session.jsonl");
const lines = readFileSync(FIXTURE, "utf8")
  .split("\n")
  .filter((l) => l.trim().length > 0);
const records: Json[] = lines.map((line, i) => {
  try {
    return JSON.parse(line) as Json;
  } catch {
    return fail(`line ${i + 1} is not valid JSON`);
  }
});
const header = records[0];
if (header?.type !== "session") {
  fail(`first line must be type=="session" (got ${JSON.stringify(header?.type ?? null)}) — 对照 pi SessionHeader (session-manager.ts:43-50)`);
}
const version = header.version;
const entries = records.slice(1); // 非首行才是 entry
const byId = new Map<string, Json>(entries.map((e) => [e.id as string, e]));
console.log(
  `    header: id=${header.id} version=${version} (pi CURRENT_SESSION_VERSION=3) | ` +
  `${records.length} lines = 1 session header + ${entries.length} entries`,
);

// 叶子 = 文件最后一条 entry（复刻 buildSessionPath 的默认 leaf 行为: leaf ??= entries[entries.length-1]）
const leaf = entries[entries.length - 1] as Json;
const leafId = leaf.id as string;

// 沿 parentId 回溯到根，反转得活跃路径（session-manager.ts:408-415）
const chain: Json[] = [];
for (let cur: Json | undefined = leaf; cur; cur = cur.parentId ? byId.get(cur.parentId as string) : undefined) {
  chain.push(cur);
}
chain.reverse();
const onPath = new Set(chain.map((e) => e.id as string));

// 排除清单：文件 entry 中不在活跃路径上的（兄弟分支消息 / 非 message entry）；路径上的非 message 也会被跳过
const excluded: string[] = [];
for (const e of entries) {
  const id = e.id as string;
  if (onPath.has(id)) continue;
  if (e.type === "message") excluded.push(`${id} (message on sibling branch, off leaf path)`);
  else excluded.push(`${id} (non-message entry: ${e.type})`);
}
const onPathNonMessage = chain.filter((e) => e.type !== "message");

console.log(`[2] leaf=${leafId} (last entry in file) → 沿 parentId 回溯到根后反转 = 活跃分支 B:`);
console.log(`    ${chain.map((e) => e.id).join(" → ")}  (root=${header.id})`);
console.log(
  `    active path: ${chain.length + 1}/${entries.length} entries` +
  ` (session header root + ${chain.length} entries; branch A tail e4 abandoned)`,
);
console.log(`    excluded: ${excluded.length ? excluded.join("; ") : "none"}`);
if (onPathNonMessage.length) {
  console.log(`    skipped on path (non-message): ${onPathNonMessage.map((e) => `${e.id}(${e.type})`).join(", ")}`);
}

console.log("[3] 路径内只保留 type==\"message\" 的 entry，映射为 OpenAI {messages}（非 message 不进上下文，对照 session-manager.ts:439-466）");
const messages: Msg[] = [];
for (const e of chain) {
  if (e.type !== "message") continue;
  const m = e.message as Json;
  const role = m.role as string;
  const blocks = Array.isArray(m.content) ? (m.content as Json[]) : [];
  if (role === "system" || role === "user") {
    messages.push({ role, content: joinText(blocks) });
  } else if (role === "assistant") {
    const hasText = blocks.some((b) => b.type === "text");
    const msg: Msg = { role: "assistant", content: hasText ? joinText(blocks) : null };
    const calls = blocks
      .filter((b) => b.type === "toolCall")
      .map((b) => ({ id: String(b.id), name: String(b.name), arguments: b.arguments }));
    if (calls.length) msg.tool_calls = calls;
    messages.push(msg);
  } else if (role === "toolResult") {
    messages.push({ role: "tool", content: joinText(blocks), tool_call_id: String(m.toolCallId) } as Msg);
  } else {
    fail(`unknown message role "${role}" at entry ${e.id}`);
  }
}
const seq = messages
  .map((m) => (m.role === "assistant" && m.tool_calls ? "assistant(tool_calls)" : m.role))
  .join(" → ");
const counts: Record<string, number> = { system: 0, user: 0, assistant: 0, tool: 0 };
for (const m of messages) counts[m.role]++;
console.log(`    messages: ${seq}`);
console.log(`    角色计数: system=${counts.system} user=${counts.user} assistant=${counts.assistant} tool=${counts.tool}`);

console.log("[4] tool 配对断言: 每条 role:\"tool\" 的 tool_call_id 必须命中更早 assistant 消息中尚未配对的 tool_call");
const pending = new Set<string>();
const paired: string[] = [];
for (const m of messages) {
  if (m.role === "assistant" && m.tool_calls) {
    for (const tc of m.tool_calls) pending.add(tc.id);
  } else if (m.role === "tool") {
    if (!pending.has((m as Msg & { tool_call_id: string }).tool_call_id)) {
      fail(`tool_call_id "${(m as Msg & { tool_call_id: string }).tool_call_id}" has no preceding unmatched assistant tool_call`);
    }
    paired.push((m as Msg & { tool_call_id: string }).tool_call_id);
    pending.delete((m as Msg & { tool_call_id: string }).tool_call_id);
  }
}
console.log(`    tool pairing check: PASS (${paired.join(", ")})`);

const sample = { messages };
const sampleStr = JSON.stringify(sample);
if (sampleStr.includes("已发货")) {
  fail("branch A closing reply (e4 \"ORDER-1001 已发货。\") leaked into the sample — active branch selection is wrong");
}
console.log("[5] 分支 A 收尾回复（e4）未出现在样本中: PASS（活跃分支选择正确）");

console.log("[6] 写出 sft.jsonl（一行一个 {\"messages\":[...]}，assistant 无 tool_calls 时省略该字段）");
const nSamples = 1;
writeFileSync(OUT, sampleStr + "\n");
console.log(`    wrote sft.jsonl: ${nSamples} sample (${messages.length} messages; branch A e4 + model_change e6 excluded)`);

console.log("demo 完成");
