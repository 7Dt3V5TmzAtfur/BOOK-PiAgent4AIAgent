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
const READ_MAX_LINES = 40;
const READ_MAX_BYTES = 500;
const BASH_LIMIT_CHARS = 500;
const BASH_KEEP_HEAD = 200;
const BASH_KEEP_TAIL = 200;
const BASH_TIMEOUT_MS = 20_000;
const MAX_ROUNDS = 12;

const TASK = "把 notes.txt 中的 TODO 项改成 DONE 并运行 node check.mjs 验证，直到 CHECK PASSED";
const SYSTEM_PROMPT = `你是在受限 sandbox 中运行的最小 Coding Agent，只能操作 sandbox/ 内的文件（相对路径以 sandbox/ 为基准）。
可用四个工具：
- read(path, offset?, limit?)：读文件；每行带实际行号前缀 "行号| "；超过 40 行或 500 字节会截断，按提示用 offset 续读。
- write(path, content)：全量覆盖写，自动创建父目录。
- edit(path, old_string, new_string)：精确唯一匹配替换；old_string 必须与文件内容逐字一致且唯一。
- bash(command)：在 sandbox/ 目录内执行命令（超时 20 秒）。
约定：notes.txt 中三条 "TODO-i 描述" 完成后应改为以 "DONE-i 描述" 开头。check.mjs 无需阅读，直接用 bash 运行，其输出会说明校验规则。
流程：先读取文件再编辑；全部编辑完成后再运行 node check.mjs 验证；输出 CHECK PASSED 即给出最终回复。`;

// ---------- sandbox 预置夹具 ----------
const NOTES_TXT = [
  "# 退货核对 TODO 清单",
  "TODO-1 重新核对退货率口径",
  "TODO-2 确认 3 月 refunds.csv 是否补传",
  "TODO-3 复核 SKU-8817 的异常退货记录",
].join("\n") + "\n";
// check.mjs：读 notes.txt，逐条打印约 60 行校验明细（输出 >500 字符，必然触发一次 bash 截断）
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

function resetSandbox(): void {
  rmSync(SANDBOX, { recursive: true, force: true });
  mkdirSync(OUTPUT_DIR, { recursive: true });
  writeFileSync(join(SANDBOX, "notes.txt"), NOTES_TXT);
  writeFileSync(join(SANDBOX, "check.mjs"), CHECK_MJS);
}
// ---------- 步骤标记 ----------
let step = 0;
function nextStep(label: string): void {
  step += 1;
  console.log(`\n[${step}] ${label}`);
}

// ---------- 截断器（chapter5.md L250 + truncate.ts） ----------
let truncCount = 0;
let callSeq = 0;
const persisted: string[] = [];

/** bash/长输出截断：>500 字符 → 前 200 + omitted + 后 200，完整输出持久化到 sandbox/.output/call-{n}.txt（L250）。 */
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
function guardInSandbox(p: string): string {
  const abs = resolve(SANDBOX, p);
  if (abs !== SANDBOX && !abs.startsWith(SANDBOX + "/")) {
    throw new Error(`path escapes sandbox (only sandbox/ files are accessible): ${p}`);
  }
  return abs;
}

// ---------- 四工具实现 ----------
/** read：每行前缀 "行号| "（实际行号，1-indexed，read.ts:298-299）；超限 truncateHead + 续读提示（read.ts:323-332）。 */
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
function toolWrite(args: Record<string, unknown>): string {
  const abs = guardInSandbox(String(args.path));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, String(args.content));
  return `Successfully wrote to ${args.path}`;
}

/** edit：精确唯一匹配；0 处 / >1 处的错误文案逐字对齐 edit-diff.ts:296-316；不匹配不写文件。 */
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
const TOOLS = [
  { type: "function", function: { name: "read", description: "读 sandbox/ 内文件，每行带实际行号前缀；超 40 行/500 字节截断并提示续读 offset", parameters: { type: "object", properties: { path: { type: "string" }, offset: { type: "number", description: "起始行（1-indexed）" }, limit: { type: "number", description: "最多读取行数" } }, required: ["path"] } } },
  { type: "function", function: { name: "write", description: "全量覆盖写 sandbox/ 内文件，自动创建父目录", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } } },
  { type: "function", function: { name: "edit", description: "对 sandbox/ 内文件做精确唯一匹配替换；old_string 必须逐字一致且唯一", parameters: { type: "object", properties: { path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" } }, required: ["path", "old_string", "new_string"] } } },
  { type: "function", function: { name: "bash", description: "在 sandbox/ 目录执行命令，合并返回 stdout/stderr/exit code，超时 20 秒", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } } },
];

type Msg = Record<string, unknown>;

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
