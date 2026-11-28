/**
 * 05-coding-tools —— 四工具 Coding Agent：最小循环上的 read/bash/edit/write 与输出截断持久化
 *
 * 出处：ai-agent-book/book/chapter5.md
 *   L17-27   七种基础工具清单（教学收敛为 read/write/edit/bash 四工具）
 *   L248     读取工具按行范围返回片段，并为每行附上文件中的实际行号（模型可引用"第 142 行"）
 *   L250     "编译或测试可能产生数千行输出，可以采用第四章的截断与持久化机制：
 *            返回开头、结尾和省略数量，保存完整输出供按需检索"
 *
 * Pi 对照（pi/packages/coding-agent/src/core/tools/）：
 *   truncate.ts:11-12 生产默认 2000 行/50KB（本 demo 教学值 40 行/500 字节）；82-164 truncateHead（read 用）；172-250 truncateTail（Pi bash 用）
 *   read.ts:14-18/239 read schema（offset 1-indexed）；298-299 转 0-indexed；323-332 续读提示文案（本 demo 逐字沿用）
 *   edit.ts:18-38 精确唯一匹配；edit-diff.ts:296-316 两种错误文案（逐字引用）；write.ts:52 覆盖写+自动建父目录
 *   bash.ts:288 截断+完整输出落盘描述；301 commandPrefix 注入（真正边界在 guardrails demo）
 *
 * 单文件自包含，禁止跨 demo import；一切文件操作限制在 demo 目录 sandbox/ 内。
 */
// 机制地图：[1] 端点/教学阈值/提示词与 sandbox 夹具 → [2] 截断器与路径守卫 → [3] 四工具实现（read/write/edit/bash）
// → [4] tool schemas 与 OpenAI 兼容 chat() → [5] 最小 agent 循环（无 tool_calls 即停、有则逐个执行并回填）→ [6] 统计与退出码。

// 端点与模型名是本 demo 唯一的外部依赖：循环本体不用任何厂商 SDK，一个 /chat/completions 就够——
// 第 5 章 Coding Agent 的内核被收窄到"消息进、消息出"的 HTTP 原语，方便逐轮观察上下文里到底有什么。
const BASE_URL = "http://127.0.0.1:3065/v1";
const API_KEY = "123456789";
const MODEL = "sn-deepseek-v4-1-flash-1017";

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const DEMO = import.meta.dirname;
const SANDBOX = join(DEMO, "sandbox");
const OUTPUT_DIR = join(SANDBOX, ".output");

// ---------- 教学阈值（生产值见 truncate.ts:11-12 的 2000 行 / 50KB） ----------
// 教学值压到 40 行/500 字节，是为了让截断在单次运行的 check.mjs 输出（2616 字符）上必然发生——
// 学习者不用构造长输出任务就能看到"截断 + 持久化 + 续读"全链路；生产阈值大两个数量级，
// 机制相同、只是触发更少。MAX_ROUNDS=12 是轮数护栏：模型反复重试时循环在预算内硬终止。
const READ_MAX_LINES = 40;
const READ_MAX_BYTES = 500;
const BASH_LIMIT_CHARS = 500;
const BASH_KEEP_HEAD = 200;
const BASH_KEEP_TAIL = 200;
const BASH_TIMEOUT_MS = 20_000;
const MAX_ROUNDS = 12;

const TASK = "把 notes.txt 中的 TODO 项改成 DONE 并运行 node check.mjs 验证，直到 CHECK PASSED";
// 系统提示词一次讲清四件事：路径基准（sandbox/）、工具清单、编辑约定（TODO→DONE）、操作顺序
// （先读后改、改完跑 check）——"何时算完成"不由提示词断言，而是指向 check.mjs 的验收输出
// （CHECK PASSED），让停止依据落在可执行的证据上（chapter5.md L105 的"测试—修复—验证"循环，
// 见 notes/mapping.md 第 5 章笔记）。
const SYSTEM_PROMPT = `你是在受限 sandbox 中运行的最小 Coding Agent，只能操作 sandbox/ 内的文件（相对路径以 sandbox/ 为基准）。
可用四个工具：
- read(path, offset?, limit?)：读文件；每行带实际行号前缀 "行号| "；超过 40 行或 500 字节会截断，按提示用 offset 续读。
- write(path, content)：全量覆盖写，自动创建父目录。
- edit(path, old_string, new_string)：精确唯一匹配替换；old_string 必须与文件内容逐字一致且唯一。
- bash(command)：在 sandbox/ 目录内执行命令（超时 20 秒）。
约定：notes.txt 中三条 "TODO-i 描述" 完成后应改为以 "DONE-i 描述" 开头。check.mjs 无需阅读，直接用 bash 运行，其输出会说明校验规则。
流程：先读取文件再编辑；全部编辑完成后再运行 node check.mjs 验证；输出 CHECK PASSED 即给出最终回复。`;

// ---------- sandbox 预置夹具 ----------
// 首行标题故意保留一个裸 "TODO" 字样（"# 退货核对 TODO 清单"）：若模型偷懒用裸 "TODO" 当 old_string，
// 会命中 4 处而被 edit 的唯一性检查拒绝（edit-diff.ts:307-311 文案），逼它下一轮改用 "TODO-1"
// 这类更长且唯一的上下文——这是观察"唯一性约束倒逼精确引用"的机关（README「观察什么」）。
const NOTES_TXT = [
  "# 退货核对 TODO 清单",
  "TODO-1 重新核对退货率口径",
  "TODO-2 确认 3 月 refunds.csv 是否补传",
  "TODO-3 复核 SKU-8817 的异常退货记录",
].join("\n") + "\n";
// check.mjs：读 notes.txt，逐条打印约 60 行校验明细（输出 >500 字符，必然触发一次 bash 截断）
// 明细中段全是重复的 "ok" 噪音行，而关键信号——MISSING 列表、CHECK PASSED、退出码——都在首尾：
// 这正是 L250"保开头结尾、省略中段"策略成立的现实形状，中段丢了不改变模型的下一步决策。
const CHECK_MJS = `import { readFileSync } from "node:fs";
const L = readFileSync(new URL("./notes.txt", import.meta.url), "utf8").split("\\n").filter((l) => l.trim());
let M = [];
for (let i = 1; i <= 3; i++) {
  const t = "DONE-" + i;
  const h = L.find((l) => l.startsWith(t));
  console.log("=== 校验项 " + i + "/3 ===");
  for (let k = 1; k <= 19; k++) {
    console.log("  [item " + i + "] 明细 " + String(k).padStart(2, "0") + "/19：记录 r-" + i + String(k).padStart(2, "0") + " 金额与退货口径一致 ok");
  }
  if (h) console.log("  [item " + i + '] 状态行: "' + h + '" → DONE 确认');
  else { console.log("  [item " + i + '] 未找到以 "' + t + '" 开头的状态行'); M.push(t); }
}
if (!M.length) { console.log("CHECK PASSED 3/3"); process.exit(0); }
console.log("MISSING: " + M.join(", ") + " —— notes.txt 对应行完成后应以 DONE-i 开头");
process.exit(1);
`;

// 每次运行先 rm -rf 再重建：上一轮的 DONE 终态与 .output/ 残留会让重跑"无事可做"——
// 夹具可重复是观察模型策略的前提，同一起点跑不同模型/不同随机种子，轨迹差异才可归因。
function resetSandbox(): void {
  rmSync(SANDBOX, { recursive: true, force: true });
  mkdirSync(OUTPUT_DIR, { recursive: true });
  writeFileSync(join(SANDBOX, "notes.txt"), NOTES_TXT);
  writeFileSync(join(SANDBOX, "check.mjs"), CHECK_MJS);
}
// ---------- 步骤标记 ----------
// 步骤标记只是输出组织：[1][2][3]… 与 README「会得到什么结果」的编号一一对应，边读文档边对输出。
let step = 0;
function nextStep(label: string): void {
  step += 1;
  console.log(`\n[${step}] ${label}`);
}

// ---------- 截断器（chapter5.md L250 + truncate.ts） ----------
// truncCount / persisted 是教学仪表盘：截断不允许静默发生——次数与落盘路径最后进统计块，
// "上下文省了多少、完整输出在哪"必须可核对，而不是让模型自己体感。
let truncCount = 0;
let callSeq = 0;
const persisted: string[] = [];

/** bash/长输出截断：>500 字符 → 前 200 + omitted + 后 200，完整输出持久化到 sandbox/.output/call-{n}.txt（L250）。 */
// 为什么保首尾不保中：输出的开头是进度与明细起点，结尾是结论与退出码（MISSING/CHECK PASSED
// 都在最后）；中段是重复明细，删掉不改变下一步行动。三件套"开头 + 结尾 + 省略数量"再附一行
// Full output 指针——上下文里只留索引，取回全量的代价转移到模型主动读取完整文件时。
// 与 Pi 生产版的取向对照：truncate.ts:172-250 用 truncateTail 只保结尾（错误信息在输出的最后），
// read 则用 truncateHead（truncate.ts:82-164，文件开头信息密度高）——几种策略各押注
// "哪一端更有价值"，押注对不对取决于错误/结论落在输出的哪一端（README「观察什么」）。
function truncateMiddleKeepEnds(raw: string): string {
  if (raw.length <= BASH_LIMIT_CHARS) return raw;
  truncCount += 1;
  const file = join(OUTPUT_DIR, `call-${callSeq}.txt`);
  writeFileSync(file, raw);
  persisted.push(`sandbox/.output/call-${callSeq}.txt`);
  const omitted = raw.length - BASH_KEEP_HEAD - BASH_KEEP_TAIL;
  return `${raw.slice(0, BASH_KEEP_HEAD)}\n[... omitted ${omitted} chars of ${raw.length} ...]\n${raw.slice(-BASH_KEEP_TAIL)}\nFull output: ${file}`;
}

// ---------- 路径守卫：只允许 sandbox/ 内 ----------
// 词法级守卫：resolve 成绝对路径后要求前缀落在 sandbox/ 内，"../" 逃逸在此被拒。它是教学护栏
// 而非安全边界——命令内容本身仍可写绝对路径越权（真正的边界治理在 05-guardrails 的执行层结构
// 解析；Pi 的做法是给命令注入受控前缀 commandPrefix，bash.ts:301）。
function guardInSandbox(p: string): string {
  const abs = resolve(SANDBOX, p);
  if (abs !== SANDBOX && !abs.startsWith(SANDBOX + "/")) {
    throw new Error(`path escapes sandbox (only sandbox/ files are accessible): ${p}`);
  }
  return abs;
}

// ---------- 四工具实现 ----------
/** read：每行前缀 "行号| "（实际行号，1-indexed，read.ts:298-299）；超限 truncateHead + 续读提示（read.ts:323-332）。 */
// 行号前缀是书 L248 的直接落地：offset 按 1-indexed 传入（read.ts:14-18）、内部转 0-indexed 切片、
// 回显时 +1 还原成实际行号——模型由此才能在 edit 的 old_string 里可靠引用"第 N 行"的内容，
// 而不是凭空猜行。截断按"行数或字节数任一超限"触发（字节按 UTF-8 实测，中文每字 3 字节）；
// 截断时追加 [Showing lines X-Y of Z. Use offset=N to continue.]（文案逐字沿用 read.ts:323-332），
// 把"还有一半没读到"变成模型可以照做的续读动作，而不是让它猜。
function toolRead(args: Record<string, unknown>): string {
  const abs = guardInSandbox(String(args.path));
  if (!existsSync(abs) || !statSync(abs).isFile()) return `Error: file not found: ${args.path}`;
  const raw = readFileSync(abs, "utf8");
  const lines = raw.endsWith("\n") ? raw.slice(0, -1).split("\n") : raw.split("\n");
  const total = lines.length;
  const start0 = args.offset ? Math.max(0, Math.floor(Number(args.offset)) - 1) : 0;
  if (start0 >= total) return `Error: Offset ${args.offset} is beyond end of file (${total} lines total)`;
  let win = lines.slice(start0);
  const hasLimit = typeof args.limit === "number";
  if (hasLimit) win = win.slice(0, Math.max(0, Math.floor(Number(args.limit))));

  const kept: string[] = [];
  let bytes = 0;
  let hitLimit = false;
  for (let i = 0; i < win.length; i++) {
    const b = Buffer.byteLength(win[i], "utf8") + (kept.length ? 1 : 0);
    if (kept.length >= READ_MAX_LINES || bytes + b > READ_MAX_BYTES) { hitLimit = i < win.length; break; }
    kept.push(win[i]);
    bytes += b;
  }
  if (kept.length === 0 && win.length > 0) kept.push(win[0]); // 教学简化：首行超限也至少返回 1 行

  let text = kept.map((l, i) => `${start0 + i + 1}| ${l}`).join("\n");
  const end = start0 + kept.length;
  if (hitLimit) {
    truncCount += 1;
    text += `\n[Showing lines ${start0 + 1}-${end} of ${total}. Use offset=${end + 1} to continue.]`;
  } else if (hasLimit && end < total) {
    text += `\n[${total - end} more lines in file. Use offset=${end + 1} to continue.]`;
  }
  return text;
}

/** write：sandbox 内全量覆盖写 + 自动创建父目录，返回 write.ts:52 的成功文案。 */
// write 只有"整文件覆盖"一种语义：没有追加、没有局部写——写操作粒度越粗，"写到一半"的
// 中间态越少，失败后重做越简单；自动建父目录省掉一次 mkdir 工具往返（语义同 write.ts:52）。
function toolWrite(args: Record<string, unknown>): string {
  const abs = guardInSandbox(String(args.path));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, String(args.content));
  return `Successfully wrote to ${args.path}`;
}

/** edit：精确唯一匹配；0 处 / >1 处的错误文案逐字对齐 edit-diff.ts:296-316；不匹配不写文件。 */
// 唯一性检查的取舍（编辑三路线之一，全貌见 05-edit-routes demo）：匹配 0 处或多处都拒绝且
// 不落盘、只有恰好 1 处才 replace——模糊匹配被关在门外，换来的不变式是"落盘结果与模型意图
// 逐字对齐"。诊断文案把"该怎么改"写进错误里（补更多上下文使其唯一），模型的下一轮修复
// 有明确抓手；old === new 同样拒绝，防止空操作白耗一轮循环。
function toolEdit(args: Record<string, unknown>): string {
  const oldS = String(args.old_string);
  const newS = String(args.new_string);
  const abs = guardInSandbox(String(args.path));
  if (!existsSync(abs) || !statSync(abs).isFile()) return `Error: file not found: ${args.path}`;
  if (oldS.length === 0) return `Error: old_string must not be empty in ${args.path}.`;
  const raw = readFileSync(abs, "utf8");
  const occurrences = raw.split(oldS).length - 1;
  if (occurrences === 0) {
    return `Could not find the exact text in ${args.path}. The old text must match exactly including all whitespace and newlines.`;
  }
  if (occurrences > 1) {
    return `Found ${occurrences} occurrences of the text in ${args.path}. The text must be unique. Please provide more context to make it unique.`;
  }
  if (oldS === newS) return `Error: old_string and new_string are the same in ${args.path}.`;
  writeFileSync(abs, raw.replace(oldS, newS));
  return "Successfully replaced 1 block(s)";
}

let lastCheckExit: number | string | null = null;
let checkPassedSeen = false;

/** bash：先打印命令再执行；spawn /bin/bash -c，cwd=sandbox，timeout 20s；合并 stdout+stderr+exit code 后过截断器。 */
// bash 是四个工具里唯一能产生"上下文外副作用"的，所以必须（a）限制在 sandbox/ 内——cwd 钉死，
// 路径守卫只管 read/write/edit，bash 的越界要靠 guardrails 层的结构解析；（b）先打印（$ ...）再
// 执行——命令先进入观察者视野才能被核对，这是"可审计"的最小形态；（c）stdout/stderr 合并、
// 退出码拼在输出末尾：模型不区分两个流，分开传只会在截断时丢掉其中一股；退出码是 check
// 通过与否的硬信号，"测试—修复—验证"循环靠它收敛（chapter5.md L105，notes/mapping.md 第 5 章笔记）。
function toolBash(args: Record<string, unknown>): string {
  const command = String(args.command);
  console.log(`  $ ${command}`);
  const r = spawnSync("/bin/bash", ["-c", command], { cwd: SANDBOX, timeout: BASH_TIMEOUT_MS, encoding: "utf8" });
  const out = (r.stdout ?? "") + (r.stderr ?? "");
  const exit = r.status !== null ? r.status : r.signal ? `signal ${r.signal}` : -1;
  if (command.includes("check.mjs")) {
    lastCheckExit = exit;
    if (out.includes("CHECK PASSED 3/3")) checkPassedSeen = true;
  }
  return truncateMiddleKeepEnds(`${out}[exit code: ${exit}]`);
}

function runTool(name: string, args: Record<string, unknown>): string {
  try {
    if (name === "read") return toolRead(args);
    if (name === "write") return toolWrite(args);
    if (name === "edit") return toolEdit(args);
    if (name === "bash") return toolBash(args);
    return `Error: unknown tool ${name}`;
  } catch (e) {
    return `Error: ${(e as Error).message}`;
  }
}

// ---------- OpenAI 兼容 tool schemas ----------
// description 字段就是模型的"工具说明书"：截断阈值、offset 语义、唯一性要求全部写进参数描述——
// 模型只能看到这份说明与工具返回结果，工具行为的一切边界都要在这里先行声明（对应第四章
// "工具描述要写清使用边界与参数格式"的原则，notes/mapping.md 第 4 章笔记）。
const TOOLS = [
  { type: "function", function: { name: "read", description: "读 sandbox/ 内文件，每行带实际行号前缀；超 40 行/500 字节截断并提示续读 offset", parameters: { type: "object", properties: { path: { type: "string" }, offset: { type: "number", description: "起始行（1-indexed）" }, limit: { type: "number", description: "最多读取行数" } }, required: ["path"] } } },
  { type: "function", function: { name: "write", description: "全量覆盖写 sandbox/ 内文件，自动创建父目录", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } } },
  { type: "function", function: { name: "edit", description: "对 sandbox/ 内文件做精确唯一匹配替换；old_string 必须逐字一致且唯一", parameters: { type: "object", properties: { path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" } }, required: ["path", "old_string", "new_string"] } } },
  { type: "function", function: { name: "bash", description: "在 sandbox/ 目录执行命令，合并返回 stdout/stderr/exit code，超时 20 秒", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } } },
];

type Msg = Record<string, unknown>;

// chat() 只包一层 fetch：temperature 0.2 压低随机性让轨迹更可复现；45 秒超时、非 2xx 或缺
// choices[0].message 都直接抛错——本 demo 无回退，API 不可达就如实非 0 退出（README「先做什么」），
// 静默降级会把真实故障藏进循环，毁掉演示的可信度。
async function chat(messages: Msg[]): Promise<Msg> {
  const res = await fetch(`${BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({ model: MODEL, messages, tools: TOOLS, tool_choice: "auto", temperature: 0.2, max_tokens: 4000 }),
    signal: AbortSignal.timeout(45_000),
  });
  if (!res.ok) throw new Error(`LLM HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = (await res.json()) as { choices?: { message?: Msg }[] };
  const msg = data.choices?.[0]?.message;
  if (!msg) throw new Error(`LLM 响应缺少 choices[0].message: ${JSON.stringify(data).slice(0, 300)}`);
  return msg;
}

function indent(text: string, pad = "    "): string {
  return text.split("\n").join(`\n${pad}`);
}


// ---------- 最小 agent 循环（约 80 行核心） ----------
// 循环的全部逻辑：把全部历史发给模型 → 回复无 tool_calls 即视为最终回复、循环结束（停止条件）；
// 有 tool_calls 则先把 assistant 消息（连同 tool_calls 原样）入列，再逐个执行工具，把每个结果以
// role:"tool" + tool_call_id 回填。tool_call_id 是"调用↔结果"的配对键——漏配或错配，下一次
// 请求会被 API 直接拒绝。上下文只增不减：每轮重发完整历史，截断与持久化省下的每一个字符
// 都直接体现在这里。
async function agentLoop(): Promise<void> {
  const messages: Msg[] = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: TASK },
  ];
  let rounds = 0;
  let toolCallsTotal = 0;
  let finalReply: string | null = null;

  for (let round = 1; round <= MAX_ROUNDS; round++) {
    rounds = round;
    console.log(`--- 第 ${round} 轮 ---`);
    const msg = await chat(messages);
    const text = typeof msg.content === "string" && msg.content.length > 0 ? msg.content : "";
    if (text) console.log(`[assistant] ${text}`);

    const calls = (msg.tool_calls ?? []) as { id: string; function: { name: string; arguments: string } }[];
    if (calls.length === 0) {
      finalReply = text || "(空回复)";
      console.log(`[最终回复] ${finalReply}`);
      break;
    }
    messages.push({ role: "assistant", content: msg.content ?? null, tool_calls: msg.tool_calls });

    for (const tc of calls) {
      callSeq += 1;
      toolCallsTotal += 1;
      let args: Record<string, unknown> = {};
      try { args = JSON.parse(tc.function.arguments || "{}") as Record<string, unknown>; }
      catch { console.log(`[tool call #${callSeq}] ${tc.function.name} 参数 JSON 解析失败: ${tc.function.arguments.slice(0, 120)}`); }
      console.log(`[tool call #${callSeq}] ${tc.function.name} ${JSON.stringify(args).slice(0, 160)}`);
      const result = runTool(tc.function.name, args);
      console.log(`[tool result #${callSeq}] ${indent(result)}`);
      messages.push({ role: "tool", tool_call_id: tc.id, content: result });
    }
  }

  // 统计块把观察结论落在可核对的数字上：轮数/调用数/截断次数/退出码/CHECK PASSED 是否出现——
  // 达 MAX_ROUNDS 上限仍未给最终回复时置 exitCode=1（循环必须有硬终止，"可能不收敛"不能靠运气）。
  nextStep("统计");
  console.log(`  轮数: ${rounds}（上限 ${MAX_ROUNDS}）`);
  console.log(`  tool call 总数: ${toolCallsTotal}`);
  console.log(`  截断触发次数: ${truncCount}`);
  console.log(`  最后一次 node check.mjs 退出码: ${lastCheckExit ?? "未运行"}`);
  console.log(`  CHECK PASSED 3/3 出现: ${checkPassedSeen ? "是" : "否"}`);
  console.log(`  最终回复是否给出: ${finalReply !== null ? "是" : `否（达 ${MAX_ROUNDS} 轮上限停止）`}`);
  if (persisted.length) console.log(`  截断完整输出持久化: ${persisted.join(", ")}`);
  if (finalReply === null) process.exitCode = 1;
}

// ---------- 主流程 ----------
// 主流程只有两步：重置夹具 → 进循环。循环内的 LLM/网络错误被 catch 后显式 process.exit(1)——
// "无回退"是刻意设计：内置一条伪造的成功轨迹，会让这个 demo 想展示的真实模型行为失去意义。
nextStep("初始化 sandbox（重置并预置 notes.txt / check.mjs）");
resetSandbox();
console.log(`  sandbox/ = ${SANDBOX}`);
console.log(`  notes.txt (预置):`);
console.log(indent(NOTES_TXT.trimEnd()));

nextStep(`Agent 循环（tools=read/write/edit/bash，任务：${TASK}）`);
const t0 = Date.now();
try {
  await agentLoop();
} catch (e) {
  console.error(`\n[失败] LLM/循环错误（本 demo 无回退，按要求以非 0 退出）: ${(e as Error).message}`);
  process.exit(1);
}
console.log(`  总耗时: ${((Date.now() - t0) / 1000).toFixed(1)}s`);
console.log("\ndemo 完成");
