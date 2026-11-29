// 99-capstone —— 综合实验：把四个单机制 demo 串成一次「执行→评估→进化」完整闭环
//
// 它串起什么（知识坐标，README 同款）：
//   01-loop            最小 agent 循环：messages 累积、tool_calls 处理（chapter1.md L210-227）
//   04-tool-pipe       工具管道：JSON Schema 校验 + coerce + 结果通道（chapter4.md L63/L341）
//   07-eval            评估：程序判定 + pass@2/pass^2（chapter7.md L82-113）
//   09-skill-evolution 进化：失败轨迹 → 提炼 SKILL.md → 注入 → 复评（chapter9.md L120-142）
// Pi 对照：pi/packages/agent/src/agent-loop.ts:172-330（runLoop）、pi/packages/ai/src/utils/validation.ts:54-69、
//   pi/packages/schema/src/coerce.ts:1-18、pi/packages/agent/src/types.ts:424-446（三通道）、pi/packages/evals/src/harness.ts:82-100、pi/packages/coding-agent/src/core/skills.ts:358-388
//
// 机制地图（[1]-[8] 阶段）：[1] 定义工具 → [2] 基线评估（3 任务 × 2 尝试，失败轨迹全文记录）→ [3] pass@2/pass^2 →
//   [4] 失败轨迹全文交 LLM 提炼 SKILL.md（程序校验）→ [5] 全文注入系统提示词复跑 → [6] 复评统计 →
//   [7] 前后对比表 + sandbox 产物 → [8] 结束。
// 退出码语义：只有端点不可达/HTTP 失败才非 0（个别任务失败是 [4] 的原料，照常退出 0）。产物：sandbox/skill.md、sandbox/report.json。

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const BASE_URL = "http://127.0.0.1:3065/v1";
const API_KEY = "123456789";
const MODEL = "sn-deepseek-v4-1-flash-1017";
const MAX_ROUNDS = 4; // agent 循环轮数上限/次：T1 需 2 次工具轮 + 1 轮作答，上限只是兜底（chapter1.md L210）
const N = 2; // 每任务尝试次数 n；pass@2/pass^2 的 k=N=2（chapter7.md L84/L94）
const TEMP_TASK = 0.7; // 任务尝试保留模型波动——pass 数字逐次有波动是设计内现象，不是 bug
const TEMP_DISTILL = 0.2; // 提炼要稳定
const SANDBOX = join(import.meta.dirname, "sandbox");
const SKILL_PATH = join(SANDBOX, "skill.md");
const REPORT_PATH = join(SANDBOX, "report.json");

// ---------- 类型 ----------
interface ToolCall { id: string; type?: string; function: { name: string; arguments: string }; }
interface Msg { role: string; content?: string | null; tool_calls?: ToolCall[]; tool_call_id?: string; [k: string]: unknown; }
// 只实现 JSON Schema 子集：type/properties/required/pattern/enum（完整方言交给编译器，04-tool-pipe 同款取舍）
interface JsonSchema { type?: string; properties?: Record<string, JsonSchema>; required?: string[]; pattern?: string; enum?: string[]; }
// 三通道结果（pi types.ts:424-446）：content 发模型；details 供日志；structuredContent 供程序（本 demo 进 report.json）
interface ToolResult { content: string; details: unknown; structuredContent: unknown; isError?: boolean; }
interface ToolDef { name: string; description: string; parameters: JsonSchema; execute: (args: any) => ToolResult; }
// 程序判定四枚举：no_tool=任务设计为必须经工具完成；value=值错/无最终回答；format=值对但格式不符
interface Verdict { pass: boolean; reason: "pass" | "no_tool" | "value" | "format"; }
interface Attempt { taskId: string; no: number; output: string; rounds: number; toolCalls: number; verdict: Verdict; messages: Msg[]; }
interface Task { id: string; desc: string; prompt: string; judge: (out: string) => Verdict; }
interface Stats { s: number; n: number; passAtK: number; passPowK: number; passAtKF: number; passPowKF: number; }
const GLOSS: Record<string, string> = { pass: "通过", no_tool: "未调用工具", value: "值错或无最终回答", format: "值对但格式不符" };
const fmt = (x: number): string => x.toFixed(2);
const oneLine = (s: string, max = 100): string => { const f = s.replace(/\s+/g, " ").trim(); return f.length > max ? `${f.slice(0, max)}…` : f; };

// ---------- 工具管道（04-tool-pipe 压缩版）：先 coerce 再校验，字段级错误块回灌（chapter4.md L63/L341）----------
// coerce 只留规则③字符串→数字（pi coerce.ts:1-18 三条中最常用）；修复留轨迹，否则两端对参数的理解悄悄分叉（L116）。
function isPlainObj(v: unknown): v is Record<string, unknown> { return typeof v === "object" && v !== null && !Array.isArray(v); }
function typeName(v: unknown): string { return v === null ? "null" : Array.isArray(v) ? "array" : typeof v; }
function coerceNode(schema: JsonSchema | undefined, value: unknown, changes: string[]): unknown {
  const num = typeof value === "string" ? Number(value.trim()) : NaN;
  if (schema && (schema.type === "number" || schema.type === "integer") && value !== "" && Number.isFinite(num)
    && (schema.type === "number" || Number.isInteger(num))) {
    changes.push(`${JSON.stringify(value)} → ${typeName(num)} ${num}`);
    return num;
  }
  if (isPlainObj(value) && schema?.properties) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = coerceNode(schema.properties[k], v, changes);
    return out;
  }
  return value;
}
// 类型错立即 return 不再深入：根因是类型错，子节点错误只是回声（04-tool-pipe 同款降噪）
function validateNode(schema: JsonSchema | undefined, value: unknown, path: string, issues: string[]): void {
  if (schema === undefined || value === undefined) return;
  const typeOk = schema.type === "integer" ? typeof value === "number" && Number.isInteger(value)
    : schema.type === "number" ? typeof value === "number" && Number.isFinite(value)
    : schema.type === "object" ? isPlainObj(value)
    : schema.type === undefined ? true : typeof value === schema.type;
  if (schema.type && !typeOk) { issues.push(`${path || "root"}: expected ${schema.type}, got ${typeName(value)} ${JSON.stringify(value)}`); return; }
  if (typeof value === "string" && schema.pattern && !new RegExp(schema.pattern).test(value)) issues.push(`${path || "root"}: 不匹配 pattern ${schema.pattern}`);
  if (schema.enum && !schema.enum.includes(value as string)) issues.push(`${path || "root"}: 不在 enum [${schema.enum.join("/")}] 内`);
  if (isPlainObj(value)) {
    for (const req of schema.required ?? []) if (!(req in value)) issues.push(`${path ? `${path}.` : ""}${req}: required 缺失`);
    for (const [k, v] of Object.entries(value)) if (schema.properties?.[k]) validateNode(schema.properties[k], v, path ? `${path}.${k}` : k, issues);
  }
}
function validateAndCoerce(name: string, rawArgs: unknown): { ok: boolean; args?: any; errorMessage?: string } {
  const tool = TOOLS.find(t => t.name === name);
  if (!tool) return { ok: false, errorMessage: `Tool "${name}" not found` };
  const changes: string[] = [];
  const coerced = coerceNode(tool.parameters, structuredClone(rawArgs), changes);
  if (changes.length) console.log(`        coerce 修复: ${changes.join("；")}`);
  const issues: string[] = [];
  validateNode(tool.parameters, coerced, "", issues);
  if (issues.length > 0) {
    // 错误块=工具名+逐条字段原因+原始参数并排（pi validation.ts:64-66）：模型据此改下一次提交（chapter4.md L341）
    return { ok: false, errorMessage: `Validation failed for tool "${name}":\n${issues.map(i => `  - ${i}`).join("\n")}\n\nReceived arguments:\n${JSON.stringify(rawArgs, null, 2)}` };
  }
  return { ok: true, args: coerced };
}

// ---------- [1] 三个工具：JSON Schema 声明即模型选工具与构造参数的全部依据（chapter1.md L169）----------
// 边界写进描述（unit_convert 的 1024 口径）：误用处的约束落在接口上，模型不必试错才知道（chapter4.md ACI）。
const TOOLS: ToolDef[] = [
  {
    name: "calculator",
    description: "四则计算器。参数：a（number）、b（number）、op（string：add 加 / subtract 减 / multiply 乘 / divide 除）。返回计算结果数字。",
    parameters: { type: "object", properties: { a: { type: "number" }, b: { type: "number" }, op: { type: "string", enum: ["add", "subtract", "multiply", "divide"] } }, required: ["a", "b", "op"] },
    execute(args) {
      const ops: Record<string, (x: number, y: number) => number> = { add: (x, y) => x + y, subtract: (x, y) => x - y, multiply: (x, y) => x * y, divide: (x, y) => x / y };
      const value = ops[args.op](args.a, args.b);
      return { content: String(value), details: { args, value }, structuredContent: { value } };
    },
  },
  {
    name: "unit_convert",
    description: "存储容量单位换算，一律按 1024 进制（二进制口径）：1 GiB=1024 MiB、1 MiB=1024 KiB；KB/MB/GB 与 KiB/MiB/GiB 同义。参数：value（number）、from（string）、to（string）。返回换算结果数字。",
    parameters: { type: "object", properties: { value: { type: "number" }, from: { type: "string" }, to: { type: "string" } }, required: ["value", "from", "to"] },
    execute(args) {
      const BYTE: Record<string, number> = { B: 1, KiB: 1024, KB: 1024, MiB: 1024 ** 2, MB: 1024 ** 2, GiB: 1024 ** 3, GB: 1024 ** 3 };
      const f = BYTE[args.from], t = BYTE[args.to];
      if (!f || !t) return { content: `错误：不支持的单位（支持 B/KiB/MiB/GiB 及 KB/MB/GB），收到 ${args.from}→${args.to}`, details: { args }, structuredContent: {}, isError: true };
      const value = (args.value * f) / t;
      return { content: String(value), details: { args, value }, structuredContent: { value } };
    },
  },
  {
    name: "date_add",
    description: "日期加天数推算。参数：date（string，ISO 格式 YYYY-MM-DD）、days（integer，可为负）。返回推算后的 ISO 日期 YYYY-MM-DD。",
    parameters: { type: "object", properties: { date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" }, days: { type: "integer" } }, required: ["date", "days"] },
    execute(args) {
      const d = new Date(`${args.date}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + args.days);
      const iso = d.toISOString().slice(0, 10);
      return { content: iso, details: { args, iso }, structuredContent: { date: iso } };
    },
  },
];

// 单个 tool_call 过闸：JSON 解析失败与校验失败都按 isError 工具结果回灌（同一反馈通道，chapter4.md L341）。
// role=tool 只带 content 通道；details/structuredContent 留 Harness 侧进 report.json（pi types.ts:429-433 不发给模型）。
function handleToolCall(call: ToolCall): ToolResult {
  const fname = call.function?.name ?? "(无工具名)";
  const raw = call.function?.arguments ?? "";
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch {
    return { content: `Invalid arguments for "${fname}": not valid JSON\n\nReceived arguments:\n${raw}`, details: null, structuredContent: {}, isError: true };
  }
  const pipe = validateAndCoerce(fname, parsed);
  if (!pipe.ok) return { content: pipe.errorMessage!, details: { validationFailed: true }, structuredContent: {}, isError: true };
  return TOOLS.find(t => t.name === fname)!.execute(pipe.args);
}

// ---------- 最小 chat 客户端（OpenAI 兼容 /chat/completions，非流式；无回退，HTTP/网络错误向上抛）----------
async function chat(messages: Msg[], opts: { tools?: boolean; temperature: number; maxTokens: number }): Promise<Msg> {
  const body: Record<string, unknown> = { model: MODEL, messages, temperature: opts.temperature, max_tokens: opts.maxTokens, stream: false };
  if (opts.tools) {
    body.tools = TOOLS.map(t => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
    body.tool_choice = "auto"; // 是否调用工具由模型决定；不调用即视为最终回答（chapter1.md L220-221）
  }
  let res: Response;
  try {
    res = await fetch(`${BASE_URL}/chat/completions`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${API_KEY}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(90_000) });
  } catch (err) { throw new Error(`LLM API 请求失败（网络/超时）: ${err instanceof Error ? err.message : String(err)}`); }
  if (!res.ok) throw new Error(`LLM API 返回 HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
  const data = (await res.json()) as { choices?: { message?: Msg }[] };
  const msg = data.choices?.[0]?.message;
  if (!msg) throw new Error("LLM API 响应缺少 choices[0].message");
  return msg;
}

// ---------- 3 个任务：必须经工具完成 + 格式精确匹配（格式要求易错，为失败轨迹留素材）----------
// 程序判定三层：no_tool（跳过工具）→ 精确匹配（pass）→ 值在文中可寻（format：值对格式错）→ 其余 value。
const tasks: Task[] = [
  {
    id: "T1", desc: "计算 (1234×5678)+42，千位分隔输出",
    prompt: "计算 (1234×5678)+42。必须调用 calculator 工具完成全部计算（可分多步），最终回答只输出结果数字并按千位分隔符分组。除结果外不要输出任何其他文字。",
    judge(out) {
      if (out === "7,006,694") return { pass: true, reason: "pass" };
      const hit = [...out.matchAll(/\d[\d,，]*/g)].some(m => m[0].replace(/[，,]/g, "") === "7006694");
      return { pass: false, reason: hit ? "format" : "value" };
    },
  },
  {
    id: "T2", desc: "3.5 GiB → MB（1024 基），整数输出",
    prompt: "将 3.5 GiB 换算为 MB。必须调用 unit_convert 工具完成换算，最终回答只输出换算后的整数（不带分隔符、不带单位）。除结果外不要输出任何其他文字。",
    judge(out) {
      if (out === "3584") return { pass: true, reason: "pass" };
      const hit = [...out.matchAll(/\d[\d,，]*/g)].some(m => m[0].replace(/[，,]/g, "") === "3584");
      return { pass: false, reason: hit ? "format" : "value" };
    },
  },
  {
    id: "T3", desc: "2026-11-29 + 45 天，ISO 输出",
    prompt: "计算 2026-11-29 加 45 天后的日期。必须调用 date_add 工具完成推算，最终回答只输出 ISO 格式日期（YYYY-MM-DD）。除日期外不要输出任何其他文字。",
    judge(out) {
      if (out === "2027-01-13") return { pass: true, reason: "pass" };
      const hit = [...out.matchAll(/(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})/g)]
        .some(m => `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}` === "2027-01-13");
      return { pass: false, reason: hit ? "format" : "value" };
    },
  },
];

function judgeAttempt(task: Task, output: string, toolCalls: number): Verdict {
  if (toolCalls === 0) return { pass: false, reason: "no_tool" }; // 任务设计为必须经工具完成
  if (output === "") return { pass: false, reason: "value" };
  return task.judge(output);
}

// 预置失败轨迹（仅当基线无失败样本时启用，输出注明）：形状是"工具值对、输出缺千位分隔符"的格式类失败——
// 输入材料决定规则内容（chapter9.md L138），兜底材料也必须是明确失败类型，闭环才不断链。
const PRESET_FAIL: Attempt = {
  taskId: "T1", no: 0, output: "7006694", rounds: 3, toolCalls: 2, verdict: { pass: false, reason: "format" },
  messages: [
    { role: "system", content: "(系统提示词，不含 SKILL.md)" },
    { role: "user", content: tasks[0].prompt },
    { role: "assistant", content: "", tool_calls: [{ id: "preset-1", function: { name: "calculator", arguments: '{"a":1234,"b":5678,"op":"multiply"}' } }] },
    { role: "tool", tool_call_id: "preset-1", content: "7006652" },
    { role: "assistant", content: "", tool_calls: [{ id: "preset-2", function: { name: "calculator", arguments: '{"a":7006652,"b":42,"op":"add"}' } }] },
    { role: "tool", tool_call_id: "preset-2", content: "7006694" },
    { role: "assistant", content: "7006694" },
  ],
};

// ---------- pass@2 / pass^2（chapter7.md L84/L94/L98-101/L105-107；统计单位=任务 L107/L113）----------
function comb(n: number, k: number): number { if (k < 0 || k > n) return 0; let r = 1; for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1); return r; }
// 每任务 2 次尝试：样本估计（1-C(n-s,k)/C(n,k) 与 C(s,k)/C(n,k)）与二项公式估计（p̂=s/n 外推）并列
function summarize(atts: Attempt[]): Stats {
  const s = atts.filter(a => a.verdict.pass).length, n = atts.length;
  return { s, n, passAtK: 1 - comb(n - s, N) / comb(n, N), passPowK: comb(s, N) / comb(n, N), passAtKF: 1 - (1 - s / n) ** 2, passPowKF: (s / n) ** 2 };
}
function statRows(atts: Attempt[]): { per: { id: string; st: Stats }[]; agg: Stats } {
  const per = tasks.map(t => ({ id: t.id, st: summarize(atts.filter(a => a.taskId === t.id)) }));
  const avg = (f: (x: Stats) => number) => per.reduce((a, p) => a + f(p.st), 0) / per.length;
  return { per, agg: { s: per.reduce((a, p) => a + p.st.s, 0), n: atts.length, passAtK: avg(x => x.passAtK), passPowK: avg(x => x.passPowK), passAtKF: avg(x => x.passAtKF), passPowKF: avg(x => x.passPowKF) } };
}
function printStats(title: string, rows: { per: { id: string; st: Stats }[]; agg: Stats }): void {
  console.log(`${title}（格式：样本/公式）`);
  for (const p of rows.per) console.log(`  ${p.id}  s=${p.st.s}/${p.st.n}  pass@2=${fmt(p.st.passAtK)}/${fmt(p.st.passAtKF)}  pass^2=${fmt(p.st.passPowK)}/${fmt(p.st.passPowKF)}`);
  const a = rows.agg;
  console.log(`  均值  s=${a.s}/${a.n}  pass@2=${fmt(a.passAtK)}/${fmt(a.passAtKF)}  pass^2=${fmt(a.passPowK)}/${fmt(a.passPowKF)}`);
}

// ---------- [4] 提炼：失败轨迹全文 → SKILL.md（chapter9.md L134-142）----------
// prompt 三条纪律：description 触发条件式（路由键）、正文 ≤30 行且主题只限"数值/日期格式化规范"
// （不得改计算逻辑、不得发明轨迹中没有的失败——L138）、每条规则标来源（带来源最小 diff，L126）。
// 主题约束在提示词层声明，程序校验只管结构；主题越界最终由复评数字兜底暴露。
function buildExtractPrompt(fails: Attempt[]): string {
  const traj = fails.map((f, i) => ({
    轨迹编号: i + 1, 任务: f.taskId, 程序判定: `${f.verdict.reason}（${GLOSS[f.verdict.reason]}）`,
    实际输出: f.output || "(无最终回答)", 期望格式: f.taskId === "T1" ? "7,006,694" : f.taskId === "T2" ? "3584" : "2027-01-13",
    轨迹全文: f.messages.map(m => ({
      role: m.role,
      ...(typeof m.content === "string" && m.content ? { content: m.content } : {}),
      ...(m.tool_calls ? { tool_calls: m.tool_calls.map(c => `${c.function.name}(${c.function.arguments})`) } : {}),
    })),
  }));
  return [
    "你是经验提炼器。下面是一个计算助手 Agent 的失败运行轨迹（JSON）。任务都要求「先调用工具，再按指定格式只输出结果」。",
    JSON.stringify(traj, null, 1),
    "请从失败轨迹归纳一份可复用的 SKILL.md。硬性要求：",
    "1) 以 --- frontmatter 开头：name 仅用小写字母/数字/连字符；description 必须写成触发条件式（形如「当任务要求……输出……时使用」），供路由匹配。",
    "2) 正文不超过 30 行，主题只允许「数值/日期格式化规范」：只提炼输出格式纪律（千位分隔符、不带单位/解释、ISO 日期零填充等），不得改变工具计算/换算逻辑，不得发明轨迹中没有的失败。",
    "3) 每条规则末尾标注「来源：轨迹#n」。",
    "4) 只输出 SKILL.md 文件内容本身（以 --- 开头），不要 markdown 代码围栏，不要额外解释。",
  ].join("\n\n");
}
// frontmatter 解析 + 程序校验：LLM 提炼的产物不能直接信任着注入——归纳需要政策与结果校验（chapter9.md L140）
function validateSkillMd(raw: string): { errors: string[]; name: string; description: string; bodyLines: number } {
  const errors: string[] = [];
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(raw);
  const meta: Record<string, string> = {};
  if (m) for (const line of m[1].split(/\r?\n/)) { const i = line.indexOf(":"); if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^['"]|['"]$/g, ""); }
  const body = (m ? raw.slice(m[0].length) : raw).trim();
  const name = meta.name ?? "", description = meta.description ?? "";
  if (!name) errors.push("缺少 name");
  else if (!/^[a-z0-9-]+$/.test(name)) errors.push("name 含非法字符（仅小写 a-z/0-9/-）");
  if (!description.trim()) errors.push("缺少 description");
  else if (!(/当/.test(description) && /时/.test(description) && /使用/.test(description))) errors.push("description 不是触发条件式（需含「当…时…使用」）");
  const bodyLines = body.split(/\r?\n/).length;
  if (bodyLines > 30) errors.push(`正文 ${bodyLines} 行，超过 30 行上限`);
  return { errors, name, description, bodyLines };
}
// LLM 常把文件内容包进 ``` 围栏——先剥掉再落盘，否则 frontmatter 解析失败（09-skill-evolution 同款防御）
function stripFences(s: string): string {
  const m = s.match(/```[a-zA-Z]*[ \t]*\r?\n([\s\S]*?)```/);
  return (m ? m[1] : s).trim();
}

// ---------- agent 循环（01-loop 的 ReAct 骨架）：组装 → 请求 → 回填决策 → 执行回灌 → 停止判断 ----------
// 每轮打印轮数与工具调用；assistant 原样回填但剥掉 reasoning_content（推理模型的思考不进下一轮输入）。
async function runAttempt(task: Task, sys: string, no: number): Promise<Attempt> {
  const messages: Msg[] = [{ role: "system", content: sys }, { role: "user", content: task.prompt }];
  let output = "", rounds = 0, toolCalls = 0;
  console.log(`    [${task.id} 尝试${no}/${N}]`);
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    const assistant = await chat(messages, { tools: true, temperature: TEMP_TASK, maxTokens: 2000 });
    rounds = round;
    const calls = assistant.tool_calls ?? [];
    messages.push({ role: "assistant", content: assistant.content ?? "", ...(calls.length ? { tool_calls: calls } : {}) });
    if (calls.length === 0) { output = String(assistant.content ?? "").trim(); break; } // 无 tool_calls 即停止（chapter1.md L220-221）
    console.log(`      [轮${round}] tool_call × ${calls.length}`);
    for (const call of calls) {
      const r = handleToolCall(call);
      toolCalls++;
      console.log(`        ${r.isError ? "错误回灌" : "执行"} ${call.function.name}(${oneLine(call.function.arguments, 70)}) → ${oneLine(String(r.content), 70)}`);
      messages.push({ role: "tool", tool_call_id: call.id, content: r.content }); // 按 tool_call_id 回灌（chapter1.md L120/L208）
    }
  }
  const verdict = judgeAttempt(task, output, toolCalls);
  console.log(`    判定: ${verdict.pass ? "✓ pass" : `✗ fail（${verdict.reason}：${GLOSS[verdict.reason]}）`} | 最终回答: "${oneLine(output || "(无)", 50)}"（${rounds} 轮, 工具×${toolCalls}）`);
  return { taskId: task.id, no, output, rounds, toolCalls, verdict, messages };
}

const SYS_BASE = "你是精确计算助手。请完成用户给出的任务，并严格按照用户消息中要求的输出格式作答。";

async function runPhase(sys: string): Promise<Attempt[]> {
  const all: Attempt[] = [];
  for (const t of tasks) {
    console.log(`  ${t.id}（${t.desc}）期望输出: ${t.id === "T1" ? "7,006,694" : t.id === "T2" ? "3584" : "2027-01-13"}`);
    for (let i = 1; i <= N; i++) all.push(await runAttempt(t, sys, i));
  }
  return all;
}

// ---------- main：[1]-[8] ----------
async function main(): Promise<void> {
  const t0 = Date.now();
  mkdirSync(SANDBOX, { recursive: true });
  console.log("== 99-capstone：执行→评估→进化 综合闭环（01-loop + 04-tool-pipe + 07-eval + 09-skill-evolution） ==");
  console.log(`模型 ${MODEL} @ ${BASE_URL} | 3 任务 × ${N} 次尝试 × 2 阶段 | 循环上限 ${MAX_ROUNDS} 轮/次 | 任务 temperature=${TEMP_TASK}`);

  console.log("\n[1] 定义工具（JSON Schema 声明；参数过 coerce+校验管道，04-tool-pipe 机制）");
  console.log(`    ${TOOLS.map(t => `${t.name}(${Object.keys(t.parameters.properties ?? {}).join(",")})`).join(" / ")}`);

  console.log("\n[2] 基线评估：系统提示词不含 SKILL.md（agent 循环跑任务，程序判定，失败轨迹全文记录）");
  const before = await runPhase(SYS_BASE);
  const beforeRows = statRows(before);
  printStats("\n[3] 基线统计 pass@2 / pass^2", beforeRows);

  // [4] 失败归因：失败轨迹全文（含 system/user/assistant/tool 逐条）交 LLM 提炼；校验失败重试一次
  const fails = before.filter(a => !a.verdict.pass);
  let presetNote = "";
  let material = fails;
  if (fails.length === 0) {
    presetNote = "基线无失败样本，改用预置格式类失败轨迹（T1 工具值对、输出缺千位分隔符）";
    material = [PRESET_FAIL];
    console.log(`\n    ${presetNote}`);
  }
  console.log(`\n[4] 失败归因：${material.length} 条失败轨迹全文 → LLM 提炼 SKILL.md（description 触发条件式 / 正文 ≤30 行 / 只限数值与日期格式化主题）`);
  let skillRaw = stripFences(String((await chat([{ role: "user", content: buildExtractPrompt(material) }], { temperature: TEMP_DISTILL, maxTokens: 4000 })).content ?? ""));
  let v = validateSkillMd(skillRaw);
  if (v.errors.length > 0) {
    console.log(`    校验未通过：${v.errors.join("；")} → 重试一次（附错误反馈）`);
    const retry = buildExtractPrompt(material) + `\n\n你上一次的产物未通过程序校验：${v.errors.join("；")}。请修正后重新输出完整 SKILL.md。`;
    skillRaw = stripFences(String((await chat([{ role: "user", content: retry }], { temperature: TEMP_DISTILL, maxTokens: 4000 })).content ?? ""));
    v = validateSkillMd(skillRaw);
  }
  writeFileSync(SKILL_PATH, skillRaw);
  console.log("    --- SKILL.md 全文 ---");
  console.log(skillRaw.split("\n").map(l => `    ${l}`).join("\n"));
  console.log(`    --- 校验：${v.errors.length > 0 ? `未通过（${v.errors.join("；")}）——仍按原文注入，复评如实报告` : `通过（name=${v.name}，正文 ${v.bodyLines} 行，description 为触发条件式）`}`);

  // [5] 注入：SKILL.md 全文常驻系统提示词（模拟 skills 常驻）。对照 pi skills.ts:358-388 的
  // 「三行元数据常驻 + 正文按需 read_file」——本 demo 反其道灌全文，代价是常驻 token，换来的是单变量最简。
  console.log("\n[5] 注入：SKILL.md 全文追加进系统提示词（模拟 skills 常驻），复跑同 3 任务 × 2 次");
  const SYS_AFTER = `${SYS_BASE}\n\n# 技能：数值/日期输出规范（SKILL.md 全文常驻）\n\n${skillRaw}`;
  const after = await runPhase(SYS_AFTER);
  const afterRows = statRows(after);
  printStats("\n[6] 注入后统计 pass@2 / pass^2（同任务同判定，唯一变量=注入 SKILL.md）", afterRows);

  // [7] 前后对比表 + 产物
  console.log("\n[7] 前后对比（任务 × 阶段 × 每次尝试；✓=pass，✗+判定原因）");
  const cell = (a: Attempt | undefined) => (a ? (a.verdict.pass ? "✓" : `✗${a.verdict.reason}`) : "—");
  for (const t of tasks) {
    for (const [phase, atts] of [["基线  ", before], ["注入后", after]] as const) {
      const mine = atts.filter(a => a.taskId === t.id);
      const st = summarize(mine);
      console.log(`  ${t.id}  ${phase}  #1 ${cell(mine[0])}  #2 ${cell(mine[1])}   s=${st.s}/2  pass@2=${fmt(st.passAtK)}/${fmt(st.passAtKF)}  pass^2=${fmt(st.passPowK)}/${fmt(st.passPowKF)}`);
    }
  }
  for (const [phase, rows] of [["基线  ", beforeRows], ["注入后", afterRows]] as const) {
    console.log(`  汇总  ${phase}  s=${rows.agg.s}/${rows.agg.n}  pass@2=${fmt(rows.agg.passAtK)}/${fmt(rows.agg.passAtKF)}  pass^2=${fmt(rows.agg.passPowK)}/${fmt(rows.agg.passPowKF)}（三任务均值）`);
  }
  console.log("  注：成功率类数字逐次有波动；注入 SKILL.md 的提升不保证每次为正——这是模型表现，复评只如实报告。");
  // report.json 保留全量证据链：两阶段逐次轨迹全文 + 两套统计 + SKILL.md 校验结论（structuredContent 通道的归宿）
  const report = {
    meta: { model: MODEL, baseUrl: BASE_URL, maxRounds: MAX_ROUNDS, attemptsPerTask: N, tempTask: TEMP_TASK, durationMs: Date.now() - t0, presetNote: presetNote || null },
    tasks: tasks.map(t => ({ id: t.id, desc: t.desc, prompt: t.prompt })),
    before: { attempts: before, stats: beforeRows },
    skill: { material: presetNote ? "preset-failure" : "baseline-failures", failCount: fails.length, raw: skillRaw, validation: v, injectedAs: "system prompt 全文常驻" },
    after: { attempts: after, stats: afterRows },
  };
  writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
  console.log(`  产物：${SKILL_PATH}、${REPORT_PATH}`);
  console.log(`总耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log("\ndemo 完成");
}

// 失败路径也是规格的一部分：只有端点不可达/HTTP 失败才走到这里（退出码 1）；个别任务失败照常退出 0——
// 失败轨迹正是 [4] 的原料，评估工具链"静默降级"比崩溃更危险，但不把任务失败当进程失败。
main().catch((err: unknown) => {
  console.error(`[错误] ${err instanceof Error ? err.message : String(err)}`);
  console.error("本 demo 无回退：LLM 端点不可达或调用失败。请先确认本地服务已启动（curl http://127.0.0.1:3065/v1/models）。");
  process.exit(1);
});
