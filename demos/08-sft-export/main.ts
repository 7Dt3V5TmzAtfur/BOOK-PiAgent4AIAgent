// 08-sft-export — 会话 JSONL 活跃分支重建并导出 SFT 训练样本（分叉轨迹 → {messages} 样本）
// 书籍出处: ai-agent-book/book/chapter8.md L368-376（生产轨迹→训练数据）、L50-52（示范=输入+期望输出）
// pi 对照:  pi/packages/coding-agent/src/core/session-manager.ts:41 (CURRENT_SESSION_VERSION=3)
//           :390-416 (buildSessionPath: 默认 leaf=最后一条 entry, 沿 parentId 回溯后 reverse)
//           :439-466 (sessionEntryToContextMessages: 只投影 type=="message" 的 entry)
// 零依赖、零参数、无随机、无网络、无时间依赖（fixture 时间戳全部固定）。
// 运行: node main.ts（fixture/session.jsonl → sft.jsonl）
// 机制地图: [1] 逐行解析 JSONL、校验 session 头 → [2] 取文件末条 entry 为叶子、沿 parentId 回溯再反转 = 活跃分支
//          → [3] 路径内只投影 type=="message" 的 entry 为 OpenAI {messages} → [4] 工具调用/结果配对断言
//          → [5] 断言被弃分支的收尾回复未泄漏进样本 → [6] 写出单行 SFT 样本。

// 仅依赖 node 内置模块（零 npm）；import.meta.dirname 把输入输出锚定在 demo 目录内，与 cwd 无关。
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = import.meta.dirname;
const FIXTURE = join(ROOT, "fixture", "session.jsonl");
const OUT = join(ROOT, "sft.jsonl");

// 最小类型面：Json 表示"未校验的 entry"（字段存在性与类型都要在用点自查），Msg 是投影目标的
// OpenAI 消息形态——导出器的全部职责就是把前者收敛成后者。
type Json = Record<string, unknown>;
type Msg = { role: string; content: string | null; tool_calls?: Array<{ id: string; name: string; arguments: unknown }> };

// fail 即退出（exit 1）而不做降级导出：导出器是数据管线的"闸门"，契约被破坏时宁可零产出，
// 也不静默产出被污染的样本（与 pi"session 文件不校验解析"的宽容取向相反——训练数据侧要求确定性）。
function fail(msg: string): never {
  console.error(`[fail] ${msg}`);
  process.exit(1);
}

// 文本块拼接（对照 pi: session 文件不校验解析，content 缺失要容错）
// content 是块数组 [{type:"text",text:...},...]：只挑 text 块拼接，toolCall/thinking 等其他块
// 不掺进文本字段；非数组（null/缺失）按空串容错——pi 对旧版本/手改文件同样如此（null content 容错分支 :442-450）。
function joinText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is Json => typeof b === "object" && b !== null && (b as Json).type === "text")
    .map((b) => String((b as Json).text ?? ""))
    .join("");
}

// [1] 解析契约：JSONL=每行一个 JSON 对象，首行 session 头、其余 entry。任何一行坏 JSON 都整体失败——
// 坏行静默跳过会让"哪些轨迹进了训练集"变得不可审计。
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
// 头部只硬校验 type=="session"（对齐 pi SessionHeader :43-50）；version 读取但不高精校验——
// demo 夹具恒为 3（pi CURRENT_SESSION_VERSION=3, :41），真实导出器应在此分版本分支。
const header = records[0];
if (header?.type !== "session") {
  fail(`first line must be type=="session" (got ${JSON.stringify(header?.type ?? null)}) — 对照 pi SessionHeader (session-manager.ts:43-50)`);
}
const version = header.version;
const entries = records.slice(1); // 非首行才是 entry
// byId：id→entry 索引，回溯时按 parentId 跳转（pi buildSessionPath 同样先按 id 建索引, :390-416）。
const byId = new Map<string, Json>(entries.map((e) => [e.id as string, e]));
console.log(
  `    header: id=${header.id} version=${version} (pi CURRENT_SESSION_VERSION=3) | ` +
  `${records.length} lines = 1 session header + ${entries.length} entries`,
);

// 叶子 = 文件最后一条 entry（复刻 buildSessionPath 的默认 leaf 行为: leaf ??= entries[entries.length-1]）
const leaf = entries[entries.length - 1] as Json;
const leafId = leaf.id as string;
// 为什么"文件末条"就是叶子：pi 会话文件按追加写组织，新 entry 永远落在文件末尾，末条即当前分支
// 最新节点（buildSessionPath 未传 leafId 时的默认分支, session-manager.ts:403）。叶子是活跃分支
// 的唯一信息源——换叶子=换整条分支，正是 README"观察什么"第一项实验的基础。

// 沿 parentId 回溯到根，反转得活跃路径（session-manager.ts:408-415）
const chain: Json[] = [];
for (let cur: Json | undefined = leaf; cur; cur = cur.parentId ? byId.get(cur.parentId as string) : undefined) {
  chain.push(cur);
}
chain.reverse();
const onPath = new Set(chain.map((e) => e.id as string));
// 回溯终止：parentId 为 null（到根）或索引查不到（断链）都停——与 pi 的 while 回溯同构（:408-413），
// reverse 后路径从根排到叶（:414）；断链不报错，给出"从断点到叶子"的部分路径（宽容读取的取向）。
// onPath 是反向标注集：路径外 entry 进排除清单而非静默丢弃，被弃数据可审计（书 L376：失败记录≠垃圾）。

// 排除清单：文件 entry 中不在活跃路径上的（兄弟分支消息 / 非 message entry）；路径上的非 message 也会被跳过
const excluded: string[] = [];
for (const e of entries) {
  const id = e.id as string;
  if (onPath.has(id)) continue;
  if (e.type === "message") excluded.push(`${id} (message on sibling branch, off leaf path)`);
  else excluded.push(`${id} (non-message entry: ${e.type})`);
}
const onPathNonMessage = chain.filter((e) => e.type !== "message");

// [2] 回溯结果全量打印：路径序列、排除清单、路径上被跳过的非 message entry——"选了哪条分支、
// 弃了哪些条目"必须从输出直接可读，这是本 demo 的核心观察面。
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
// 投影规则（pi sessionEntryToContextMessages 的 message 分支, :439-466）：system/user 直通；
// assistant 把 text 块拼进 content、toolCall 块聚成 tool_calls；toolResult 折成 role:"tool"+tool_call_id。
// 注意 pi 其实还有三类非 message entry 也进上下文（custom_message/branch_summary/compaction, :452-464），
// 本 demo 只保留 message——夹具里唯一的非 message 项是 model_change，恰不在 pi 投影清单内
// （它走 getSessionContextSettings :418-433 恢复"当前模型"），此简化对这份夹具无损；换真实会话需补齐三类。
const messages: Msg[] = [];
for (const e of chain) {
  if (e.type !== "message") continue;
  const m = e.message as Json;
  const role = m.role as string;
  const blocks = Array.isArray(m.content) ? (m.content as Json[]) : [];
  if (role === "system" || role === "user") {
    messages.push({ role, content: joinText(blocks) });
  } else if (role === "assistant") {
    // assistant 是唯一"一分为二"的角色：文本与工具调用同属模型生成物（书 L50-52：示范=输入+期望输出）；
    // 纯调用时 content 置 null 而非丢弃整条消息——OpenAI 格式里 tool 结果必须能回指一条 assistant 消息。
    const hasText = blocks.some((b) => b.type === "text");
    const msg: Msg = { role: "assistant", content: hasText ? joinText(blocks) : null };
    const calls = blocks
      .filter((b) => b.type === "toolCall")
      .map((b) => ({ id: String(b.id), name: String(b.name), arguments: b.arguments }));
    if (calls.length) msg.tool_calls = calls;
    messages.push(msg);
  } else if (role === "toolResult") {
    // toolResult 折成 role:"tool"：环境反馈与生成物在消息格式上就分型，下游做 loss masking
    // （见 08-loss-mask）时才能按角色决定计分位置。
    messages.push({ role: "tool", content: joinText(blocks), tool_call_id: String(m.toolCallId) } as Msg);
  } else {
    fail(`unknown message role "${role}" at entry ${e.id}`);
  }
}
// 角色序列与计数是给观察用的：assistant(tool_calls) 标记让"生成物拆两段"在输出里可见，
// 角色计数（system/user/assistant/tool）对应 README"会得到什么结果"的 [3] 项。
const seq = messages
  .map((m) => (m.role === "assistant" && m.tool_calls ? "assistant(tool_calls)" : m.role))
  .join(" → ");
const counts: Record<string, number> = { system: 0, user: 0, assistant: 0, tool: 0 };
for (const m of messages) counts[m.role]++;
console.log(`    messages: ${seq}`);
console.log(`    角色计数: system=${counts.system} user=${counts.user} assistant=${counts.assistant} tool=${counts.tool}`);

console.log("[4] tool 配对断言: 每条 role:\"tool\" 的 tool_call_id 必须命中更早 assistant 消息中尚未配对的 tool_call");
// [4] 孤儿工具结果=最隐蔽的污染源：role:"tool" 必须回指一条更早且尚未配对的 assistant tool_call
// （既是 OpenAI 格式硬约束，也是因果序——结果不能先于调用出现）。README 动手实验改坏 toolCallId 即触发 exit 1。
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

// [5] 分支纯净断言：e4"ORDER-1001 已发货。"是被弃分支 A 的收尾回复，子串检查守住"它绝不混进样本"——
// 活跃分支选择的任何回归都会在此爆掉，而不是静默导出脏数据。
const sample = { messages };
const sampleStr = JSON.stringify(sample);
if (sampleStr.includes("已发货")) {
  fail("branch A closing reply (e4 \"ORDER-1001 已发货。\") leaked into the sample — active branch selection is wrong");
}
console.log("[5] 分支 A 收尾回复（e4）未出现在样本中: PASS（活跃分支选择正确）");

console.log("[6] 写出 sft.jsonl（一行一个 {\"messages\":[...]}，assistant 无 tool_calls 时省略该字段）");
// [6] 一行一个 {"messages":[...]}（JSONL 样本行格式）；写盘前样本已通过 [4] 配对与 [5] 分支纯净两道闸。
const nSamples = 1;
writeFileSync(OUT, sampleStr + "\n");
console.log(`    wrote sft.jsonl: ${nSamples} sample (${messages.length} messages; branch A e4 + model_change e6 excluded)`);

console.log("demo 完成");
