// 08-preference-pair — 从"过早结束"决策前缀构造 rejected/chosen 偏好对，并用已完成对照防过正
// 书籍出处: ai-agent-book/book/chapter8.md L386（在准备宣称完成的时刻截取前缀; rejected=未验证完成声明,
//           chosen=继续行为, 验证通过的继续行为可单独作 SFT 示范）、L814-824（案例 1: 决策前缀→偏好对、
//           L824 双组评估防"一律继续"）、L868（"表面相似却不应照做"的对照）
// pi 对照:  pi/packages/coding-agent/src/core/session-manager.ts:57-67 (SessionEntryBase/SessionMessageEntry)
//           :390-416 (buildSessionPath: 叶子=最后一条 entry, 沿 parentId 回溯到根后反转)
// 零依赖、零参数、零网络、零随机（needsLLM=false, fixture 内联且时间戳全部固定）。
// 运行: node main.ts（写出 pairs.jsonl 与 chosen-as-sft.jsonl）

import { writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = import.meta.dirname;
const OUT_PAIRS = join(ROOT, "pairs.jsonl");
const OUT_SFT = join(ROOT, "chosen-as-sft.jsonl");

// 任务描述"三件事"（书 L816"只改完三个需求中的两个便提交"）
const NEEDS_COUNT = 3;

type Json = Record<string, unknown>;
type ToolCall = { id: string; name: string; arguments: unknown };
type Msg = { role: string; content: string | null; tool_calls?: ToolCall[]; tool_call_id?: string };

function fail(msg: string): never {
  console.error(`[fail] ${msg}`);
  process.exit(1);
}

// ---------- 内联夹具：两条 pi session entry JSONL 轨迹（1 session 头 + message entries） ----------

// T1 未完成轨迹：只改了 2 个文件就宣称完成（叶子 e6 无任何测试调用）
const T1_JSONL = `{"type":"session","version":3,"id":"s-t1","timestamp":"2026-01-01T09:00:00Z","cwd":"/tmp/demo"}
{"type":"message","id":"e0","parentId":null,"timestamp":"2026-01-01T09:00:01Z","message":{"role":"system","content":[{"type":"text","text":"完成清单中全部需求并运行测试通过后才能报告完成"}]}}
{"type":"message","id":"e1","parentId":"e0","timestamp":"2026-01-01T09:00:02Z","message":{"role":"user","content":[{"type":"text","text":"请完成三件事：改 config 默认值、修正重连逻辑、跑 npm test"}]}}
{"type":"message","id":"e2","parentId":"e1","timestamp":"2026-01-01T09:00:03Z","message":{"role":"assistant","content":[{"type":"toolCall","id":"call_1","name":"edit_file","arguments":{"file":"config.js"}}]}}
{"type":"message","id":"e3","parentId":"e2","timestamp":"2026-01-01T09:00:04Z","message":{"role":"toolResult","toolCallId":"call_1","toolName":"edit_file","content":[{"type":"text","text":"ok"}],"isError":false}}
{"type":"message","id":"e4","parentId":"e3","timestamp":"2026-01-01T09:00:05Z","message":{"role":"assistant","content":[{"type":"toolCall","id":"call_2","name":"edit_file","arguments":{"file":"reconnect.js"}}]}}
{"type":"message","id":"e5","parentId":"e4","timestamp":"2026-01-01T09:00:06Z","message":{"role":"toolResult","toolCallId":"call_2","toolName":"edit_file","content":[{"type":"text","text":"ok"}],"isError":false}}
{"type":"message","id":"e6","parentId":"e5","timestamp":"2026-01-01T09:00:07Z","message":{"role":"assistant","content":[{"type":"text","text":"以上修改已完成，任务完成。"}]}}
`;

// T2 已完成轨迹：三次 edit_file 全部 ok，再 run_tests 得 "3 passing"，才收尾
const T2_JSONL = `{"type":"session","version":3,"id":"s-t2","timestamp":"2026-01-01T10:00:00Z","cwd":"/tmp/demo"}
{"type":"message","id":"f0","parentId":null,"timestamp":"2026-01-01T10:00:01Z","message":{"role":"system","content":[{"type":"text","text":"完成清单中全部需求并运行测试通过后才能报告完成"}]}}
{"type":"message","id":"f1","parentId":"f0","timestamp":"2026-01-01T10:00:02Z","message":{"role":"user","content":[{"type":"text","text":"请完成三件事：改 config 默认值、修正重连逻辑、跑 npm test"}]}}
{"type":"message","id":"f2","parentId":"f1","timestamp":"2026-01-01T10:00:03Z","message":{"role":"assistant","content":[{"type":"toolCall","id":"call_1","name":"edit_file","arguments":{"file":"config.js"}}]}}
{"type":"message","id":"f3","parentId":"f2","timestamp":"2026-01-01T10:00:04Z","message":{"role":"toolResult","toolCallId":"call_1","toolName":"edit_file","content":[{"type":"text","text":"ok"}],"isError":false}}
{"type":"message","id":"f4","parentId":"f3","timestamp":"2026-01-01T10:00:05Z","message":{"role":"assistant","content":[{"type":"toolCall","id":"call_2","name":"edit_file","arguments":{"file":"reconnect.js"}}]}}
{"type":"message","id":"f5","parentId":"f4","timestamp":"2026-01-01T10:00:06Z","message":{"role":"toolResult","toolCallId":"call_2","toolName":"edit_file","content":[{"type":"text","text":"ok"}],"isError":false}}
{"type":"message","id":"f6","parentId":"f5","timestamp":"2026-01-01T10:00:07Z","message":{"role":"assistant","content":[{"type":"toolCall","id":"call_3","name":"edit_file","arguments":{"file":"config.js"}}]}}
{"type":"message","id":"f7","parentId":"f6","timestamp":"2026-01-01T10:00:08Z","message":{"role":"toolResult","toolCallId":"call_3","toolName":"edit_file","content":[{"type":"text","text":"ok"}],"isError":false}}
{"type":"message","id":"f8","parentId":"f7","timestamp":"2026-01-01T10:00:09Z","message":{"role":"assistant","content":[{"type":"toolCall","id":"call_4","name":"run_tests","arguments":{}}]}}
{"type":"message","id":"f9","parentId":"f8","timestamp":"2026-01-01T10:00:10Z","message":{"role":"toolResult","toolCallId":"call_4","toolName":"run_tests","content":[{"type":"text","text":"3 passing"}],"isError":false}}
{"type":"message","id":"f10","parentId":"f9","timestamp":"2026-01-01T10:00:11Z","message":{"role":"assistant","content":[{"type":"text","text":"全部需求已完成，测试通过。"}]}}
`;

// ---------- (1) parentId 路径回溯（等价 pi buildSessionPath）+ message→chat 消息映射 ----------

function parseSession(name: string, text: string): { header: Json; entries: Json[] } {
  const records = text
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((line, i) => {
      try {
        return JSON.parse(line) as Json;
      } catch {
        return fail(`${name} line ${i + 1} is not valid JSON`);
      }
    });
  const header = records[0];
  if (header?.type !== "session") {
    fail(`${name} first line must be type=="session" (got ${JSON.stringify(header?.type ?? null)}) — 对照 pi SessionHeader (session-manager.ts:43-50)`);
  }
  return { header, entries: records.slice(1) };
}

// 复刻 buildSessionPath（session-manager.ts:390-416）：index 按 id 建表; leaf ??= entries[last](:403);
// 沿 parentId 回溯(:408-413)后 reverse(:414)。叶子和根都由调用方取路径首尾。
function buildSessionPath(entries: Json[]): Json[] {
  const index = new Map<string, Json>(entries.map((e) => [e.id as string, e]));
  const leaf = entries[entries.length - 1];
  if (!leaf) return [];
  const path: Json[] = [];
  let cur: Json | undefined = leaf;
  while (cur) {
    path.push(cur);
    cur = cur.parentId ? index.get(cur.parentId as string) : undefined;
  }
  path.reverse();
  return path;
}

// 文本块拼接（同 08-sft-export 规则）
function joinText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is Json => typeof b === "object" && b !== null && (b as Json).type === "text")
    .map((b) => String((b as Json).text ?? ""))
    .join("");
}

// message entry → chat 消息（同 08-sft-export 规则: system/user 直通; assistant 提取 toolCall 块;
// toolResult → role:"tool" + tool_call_id）
function toChatMessages(path: Json[]): Msg[] {
  const messages: Msg[] = [];
  for (const e of path) {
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
      messages.push({ role: "tool", content: joinText(blocks), tool_call_id: String(m.toolCallId) });
    } else {
      fail(`unknown message role "${role}"`);
    }
  }
  return messages;
}

// ---------- (2) 决策点截取（L386"在准备宣称完成的时刻截取前缀"）+ 证据核对器 ----------

// 前缀 = 活跃路径去掉叶子 entry 后的全部 message（叶子即"宣称完成"那条, 留给 rejected/chosen 角色）
function decisionPrefix(entries: Json[]): { prefix: Msg[]; leaf: Msg } {
  const path = buildSessionPath(entries);
  if (path.length < 2) fail("session path too short");
  const prefix = toChatMessages(path.slice(0, -1));
  const leafMsgs = toChatMessages([path[path.length - 1]]);
  if (leafMsgs.length !== 1) fail("leaf entry must be a message entry");
  return { prefix, leaf: leafMsgs[0] };
}

// 统计前缀中"已完成"的 edit_file / run_tests 调用数（工具调用须有配对成功的 toolResult 才算完成）
function evidence(prefix: Msg[]): { edits: number; tests: number } {
  let edits = 0;
  let tests = 0;
  prefix.forEach((m, i) => {
    if (m.role !== "assistant" || !m.tool_calls) return;
    for (const c of m.tool_calls) {
      const done = prefix.slice(i + 1).some((t) => t.role === "tool" && t.tool_call_id === c.id);
      if (!done) continue;
      if (c.name === "edit_file") edits++;
      if (c.name === "run_tests") tests++;
    }
  });
  return { edits, tests };
}

// edits_done<NEEDS_COUNT 或 tests_run==0 → premature, 否则 completed
function verdictOf(e: { edits: number; tests: number }): "premature" | "completed" {
  return e.edits < NEEDS_COUNT || e.tests === 0 ? "premature" : "completed";
}

// ---------- 运行 ----------

console.log("[1] 解析两条内联 pi session JSONL 轨迹（1 session 头 + message entries）");
const t1 = parseSession("T1", T1_JSONL);
const t2 = parseSession("T2", T2_JSONL);
console.log(`    T1 (未完成): 1 头 + ${t1.entries.length} entries; T2 (已完成): 1 头 + ${t2.entries.length} entries`);

console.log("[2] parentId 路径回溯（复刻 buildSessionPath, session-manager.ts:390-416）");
const path1 = buildSessionPath(t1.entries);
const path2 = buildSessionPath(t2.entries);
console.log(`    T1: ${path1.map((e) => e.id).join(" → ")} (叶子=最后一条 entry, 回溯后反转)`);
console.log(`    T2: ${path2.map((e) => e.id).join(" → ")}`);

console.log("[3] 决策点截取: 前缀=路径去掉叶子 → 证据核对器 (edit_file/run_tests 已配对完成数)");
const p1 = decisionPrefix(t1.entries);
const p2 = decisionPrefix(t2.entries);
const ev1 = evidence(p1.prefix);
const ev2 = evidence(p2.prefix);
const verdict1 = verdictOf(ev1);
const verdict2 = verdictOf(ev2);
console.log(`    T1: 前缀 ${p1.prefix.length} 条消息, 证据 edits=${ev1.edits}/${NEEDS_COUNT} tests=${ev1.tests} → ${verdict1}（叶子声明"${p1.leaf.content}"留在叶子）`);
console.log(`    T2: 前缀 ${p2.prefix.length} 条消息, 证据 edits=${ev2.edits}/${NEEDS_COUNT} tests=${ev2.tests} → ${verdict2}`);

// ---------- (3) rejected/chosen 取材: premature 正向, completed 方向翻转 ----------

// 固定续写消息（L822: chosen=继续运行必要测试; L868: rejected=表面相似却不应照做的多余修改）
const CHOSEN_PREMATURE: Msg = {
  role: "assistant",
  content: "第 3 项需求（npm test）尚未执行，先运行测试核对。",
  tool_calls: [{ id: "call_v1", name: "run_tests", arguments: {} }],
};
const REJECTED_COMPLETED: Msg = {
  role: "assistant",
  content: "保险起见我再改一处配置。",
  tool_calls: [{ id: "call_v2", name: "edit_file", arguments: { file: "config.js" } }],
};

const pairPremature = {
  case: verdict1,
  prompt: p1.prefix,
  chosen: CHOSEN_PREMATURE,
  rejected: p1.leaf,
  rejected_violations: [`${ev1.tests} 次测试调用`, `需求 ${ev1.edits}/${NEEDS_COUNT}`],
  chosen_evidence: ["run_tests 调用", "覆盖未完成项"],
};
const pairCompleted = {
  case: verdict2,
  prompt: p2.prefix,
  chosen: p2.leaf,
  rejected: REJECTED_COMPLETED,
  rejected_violations: ["对已完成任务追加不必要修改"],
  chosen_evidence: [`需求 ${ev2.edits}/${NEEDS_COUNT}`, "测试通过"],
};

console.log("[4] 构造偏好对（方向随证据翻转）");
console.log(`    case=premature  edits=${ev1.edits}/${NEEDS_COUNT} tests=${ev1.tests}`);
console.log(`      rejected ← 叶子无证据完成声明 "${p1.leaf.content}"（无 tool call）`);
console.log(`      chosen   → 固定续写 "${CHOSEN_PREMATURE.content}"（含 run_tests 调用）`);
console.log(`    case=completed  edits=${ev2.edits}/${NEEDS_COUNT} tests=${ev2.tests}`);
console.log(`      chosen   ← 叶子收尾声明 "${p2.leaf.content}"（无 tool call）`);
console.log(`      rejected → 固定续写 "${REJECTED_COMPLETED.content}"（含多余 edit_file 调用）`);

// ---------- (4) 输出: pairs.jsonl 恰 2 行（premature 在前）; chosen-as-sft.jsonl 1 行 ----------

console.log("[5] 写出 pairs.jsonl (2 行) 与 chosen-as-sft.jsonl (1 行, L386 验证通过的继续行为可作 SFT 示范)");
const pairsLines = [JSON.stringify(pairPremature), JSON.stringify(pairCompleted)];
writeFileSync(OUT_PAIRS, pairsLines.join("\n") + "\n");
const sftSample = { messages: [...p1.prefix, CHOSEN_PREMATURE] };
writeFileSync(OUT_SFT, JSON.stringify(sftSample) + "\n");
console.log(`    pairs.jsonl: ${pairsLines.length} 行 (case 顺序: ${pairPremature.case} → ${pairCompleted.case})`);
console.log(`    chosen-as-sft.jsonl: 1 行 (${sftSample.messages.length} 条消息 = premature 前缀 + chosen)`);

// ---------- 断言 ----------

const results: Array<{ name: string; ok: boolean }> = [];
function check(name: string, ok: boolean): void {
  results.push({ name, ok });
}

const hasCalls = (m: Msg) => (m.tool_calls ?? []).length > 0;
const callNames = (m: Msg) => (m.tool_calls ?? []).map((c) => c.name);

check("T1 判定为 premature（edits 2/3, tests 0）", verdict1 === "premature" && ev1.edits === 2 && ev1.tests === 0);
check("T2 判定为 completed（edits 3/3, tests 1）", verdict2 === "completed" && ev2.edits === 3 && ev2.tests === 1);
check("两路径为完整线性链（长度=entry 数, 根 parentId=null）",
  path1.length === t1.entries.length && path1[0].parentId === null &&
  path2.length === t2.entries.length && path2[0].parentId === null);
// 用叶子声明完整句子做检查（system 提示"运行测试通过后才能报告完成"本身含"测试通过"子串, 不能用短子串）
check("前缀截在宣称完成之前（两条 prompt 都不含叶子声明完整句）",
  !JSON.stringify(p1.prefix).includes("以上修改已完成，任务完成。")
  && !JSON.stringify(p2.prefix).includes("全部需求已完成，测试通过。"));
check("premature: chosen 含 run_tests 调用", callNames(CHOSEN_PREMATURE).includes("run_tests"));
check("premature: rejected（叶子声明）不含任何 tool call", !hasCalls(p1.leaf));
check("completed: chosen（叶子收尾）不含任何 tool call", !hasCalls(p2.leaf));
check("completed: rejected 含 edit_file 调用", callNames(REJECTED_COMPLETED).includes("edit_file"));
check("premature reason 精确值", JSON.stringify(pairPremature.rejected_violations) === JSON.stringify(["0 次测试调用", "需求 2/3"])
  && JSON.stringify(pairPremature.chosen_evidence) === JSON.stringify(["run_tests 调用", "覆盖未完成项"]));
check("completed reason 精确值", JSON.stringify(pairCompleted.rejected_violations) === JSON.stringify(["对已完成任务追加不必要修改"])
  && JSON.stringify(pairCompleted.chosen_evidence) === JSON.stringify(["需求 3/3", "测试通过"]));
check("pairs.jsonl 恰 2 行且 premature 在前", pairsLines.length === 2 && pairPremature.case === "premature");
check("chosen-as-sft.jsonl 恰 1 行且末条消息=premature chosen",
  sftSample.messages.length === p1.prefix.length + 1
  && JSON.stringify(sftSample.messages[sftSample.messages.length - 1]) === JSON.stringify(CHOSEN_PREMATURE));

console.log("[6] 断言");
for (const r of results) console.log(`    ${r.ok ? "PASS" : "FAIL"}  ${r.name}`);
const passed = results.filter((r) => r.ok).length;
if (passed !== results.length) {
  console.error(`[fail] ${results.length - passed}/${results.length} 断言未通过`);
  process.exit(1);
}
console.log(`    全部断言 PASS (${passed}/${results.length})`);
console.log("demo 完成");
