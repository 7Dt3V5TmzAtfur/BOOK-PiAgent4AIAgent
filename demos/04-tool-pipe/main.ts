// 04-tool-pipe：工具管道验证（JSON Schema 校验 + coerce 修复 + 工具结果三通道分发）
// 对齐：ai-agent-book/book/chapter4.md:63（JSON Schema 描述输入，校验由 Harness 检查）、
//   chapter4.md:106-116（参数保真：模型提交的参数与执行端实收参数对照）、
//   chapter4.md:341（参数不合法时返回具体字段与错误原因，让模型修正后重新提交）。
// Pi 对照：pi/packages/ai/src/utils/validation.ts:54-69（先 coerce 再校验与错误块格式）、
//   validation.ts:20-28（JSON Pointer→点号路径）、pi/packages/schema/src/coerce.ts:1-18（三条 coerce 规则的子集）、
//   pi/packages/agent/src/types.ts:424-446（AgentToolResult 的 content/details/structuredContent 三通道）。

const BASE_URL = "http://127.0.0.1:3065/v1";
const API_KEY = "123456789";
const MODEL = "sn-deepseek-v4-1-flash-1017";
const MAX_ROUNDS = 8;

interface JsonSchema {
  type?: string; properties?: Record<string, JsonSchema>; required?: string[]; items?: JsonSchema;
  pattern?: string; minimum?: number; maximum?: number;
}
interface CoerceChange { path: string; from: string; to: string; }
interface ValidationIssue { path: string; message: string; } // path 为 JSON Pointer（/age、/a/0/b）
interface ToolResult { content: string; details: unknown; structuredContent?: unknown; isError?: boolean; }
interface ToolDef {
  name: string; description: string; parameters: JsonSchema; outputSchema?: JsonSchema;
  execute: (args: any) => ToolResult;
}
interface PipeOutcome { ok: boolean; coerced?: unknown; changes: CoerceChange[]; issues?: ValidationIssue[]; errorMessage?: string; }

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function typeName(v: unknown): string {
  return v === null ? "null" : Array.isArray(v) ? "array" : typeof v === "number" ? (Number.isInteger(v) ? "integer" : "number") : typeof v;
}
function matchesType(v: unknown, t: string): boolean {
  return t === "integer" ? typeof v === "number" && Number.isInteger(v)
    : t === "number" ? typeof v === "number" && Number.isFinite(v)
    : t === "string" ? typeof v === "string"
    : t === "boolean" ? typeof v === "boolean"
    : t === "array" ? Array.isArray(v)
    : t === "object" ? isPlainObj(v)
    : t === "null" ? v === null
    : true;
}

// ---- 工具管道层 1/2：coerce 子集，先于校验（pi coerce.ts:1-18 三条规则中最常用的三条）----
// ① 可选属性上的 null 丢弃；② 单值包装为一项数组；③ 字符串转数字/布尔。不改输入（structuredClone 后改写副本）。
function coerceNode(schema: JsonSchema | undefined, value: unknown, pointer: string, changes: CoerceChange[]): unknown {
  if (schema === undefined) return value;
  if (isPlainObj(value)) {
    const required = new Set(schema.required ?? []);
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      const prop = schema.properties?.[key];
      // 规则①：schema 拒绝 null 的可选属性收到 null → 当作未提供，丢弃
      if (v === null && prop && !required.has(key) && prop.type !== "null") {
        changes.push({ path: `${pointer}/${key}`, from: "null", to: "（可选属性上的 null，已丢弃）" });
        continue;
      }
      out[key] = coerceNode(prop, v, `${pointer}/${key}`, changes);
    }
    return out;
  }
  if (schema.type === "array" && !Array.isArray(value) && value !== null && value !== undefined) {
    // 规则②：单值包装为一项数组
    changes.push({ path: pointer || "root", from: `${typeName(value)} ${JSON.stringify(value)}`, to: "array（单值包装为一项）" });
    return [coerceNode(schema.items, value, pointer, changes)];
  }
  if (Array.isArray(value) && schema.items) {
    return value.map((item, i) => coerceNode(schema.items, item, `${pointer}/${i}`, changes));
  }
  if (typeof value === "string" && (schema.type === "number" || schema.type === "integer")) {
    // 规则③：字符串→数字/整数（pi 的 pass 3：integer 要求解析结果本身是整数）
    const n = Number(value.trim());
    if (value.trim() !== "" && Number.isFinite(n) && (schema.type === "number" || Number.isInteger(n))) {
      changes.push({ path: pointer || "root", from: `string ${JSON.stringify(value)}`, to: `${typeName(n)} ${n}` });
      return n;
    }
  }
  if ((typeof value === "string" || typeof value === "number") && schema.type === "boolean") {
    const low = String(value).toLowerCase();
    const b = low === "true" || low === "1" || value === 1 ? true : low === "false" || low === "0" || value === 0 ? false : undefined;
    if (b !== undefined) {
      changes.push({ path: pointer || "root", from: `${typeName(value)} ${JSON.stringify(value)}`, to: `boolean ${b}` });
      return b;
    }
  }
  return value;
}

// ---- 工具管道层 2/2：校验 required / type / pattern / minimum / maximum（chapter4.md:63：由 Harness 检查）----
function validateNode(schema: JsonSchema | undefined, value: unknown, pointer: string, issues: ValidationIssue[]): void {
  if (schema === undefined || value === undefined) return;
  if (schema.type && !matchesType(value, schema.type)) {
    issues.push({ path: pointer || "root", message: `expected ${schema.type}, got ${typeName(value)} ${JSON.stringify(value)}` });
    return;
  }
  if (typeof value === "string" && schema.pattern && !new RegExp(schema.pattern).test(value)) {
    issues.push({ path: pointer || "root", message: `string does not match pattern ${schema.pattern}` });
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) issues.push({ path: pointer || "root", message: `must be >= ${schema.minimum}` });
    if (schema.maximum !== undefined && value > schema.maximum) issues.push({ path: pointer || "root", message: `must be <= ${schema.maximum}` });
  }
  if (isPlainObj(value)) {
    for (const req of schema.required ?? []) {
      if (!(req in value)) issues.push({ path: `${pointer}/${req}`, message: `required property "${req}" is missing` });
    }
    for (const [key, v] of Object.entries(value)) {
      const prop = schema.properties?.[key];
      if (prop) validateNode(prop, v, `${pointer}/${key}`, issues);
    }
  }
  if (Array.isArray(value) && schema.items) value.forEach((item, i) => validateNode(schema.items, item, `${pointer}/${i}`, issues));
}

// ---- 错误块格式（照 pi validation.ts:64-66，路径格式照 validation.ts:20-28）----
function formatValidationPath(pointer: string): string {
  if (pointer === "") return "root";
  return pointer.slice(1).split("/").map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~")).join(".");
}
function validationErrorMessage(toolName: string, issues: ValidationIssue[], originalArgs: unknown): string {
  const lines = issues.map((e) => `  - ${formatValidationPath(e.path)}: ${e.message}`).join("\n");
  return `Validation failed for tool "${toolName}":\n${lines}\n\nReceived arguments:\n${JSON.stringify(originalArgs, null, 2)}`;
}

// ---- 注册表与 validateAndCoerce（先 coerce 再校验，照 pi validation.ts:54-69）----
const registry = new Map<string, ToolDef>();
function registerTool(tool: ToolDef): void { registry.set(tool.name, tool); }
function validateAndCoerce(name: string, rawArgs: unknown): PipeOutcome {
  const tool = registry.get(name);
  if (!tool) return { ok: false, changes: [], errorMessage: `Tool "${name}" not found` };
  const changes: CoerceChange[] = [];
  const coerced = coerceNode(tool.parameters, structuredClone(rawArgs), "", changes);
  const issues: ValidationIssue[] = [];
  validateNode(tool.parameters, coerced, "", issues);
  if (issues.length > 0) return { ok: false, coerced, changes, issues, errorMessage: validationErrorMessage(name, issues, rawArgs) };
  return { ok: true, coerced, changes };
}

// ---- 演示工具 register_attendee：真实登记到内存台账，返回三通道 ----
const ledger: { attendee: Record<string, unknown>; timestamp: string }[] = [];
registerTool({
  name: "register_attendee",
  description: "把一名参会者登记到会议台账。参数：name（string，姓名）；age（integer，年龄，例如 42）；"
    + "employee_id（string，工号，格式为 EMP- 前缀加 4 位数字，例如 EMP-1234）；tags（可选，string 数组）；note（可选，string）。返回登记确认文本。",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string" },
      age: { type: "integer" },
      employee_id: { type: "string", pattern: "^EMP-\\d{4}$" },
      tags: { type: "array", items: { type: "string" } },
      note: { type: "string" },
    },
    required: ["name", "age", "employee_id"],
  },
  outputSchema: {
    type: "object",
    properties: { registered: { type: "boolean" }, id: { type: "string" } },
    required: ["registered", "id"],
  },
  execute(args) {
    const attendee: Record<string, unknown> = { name: args.name, age: args.age, employee_id: args.employee_id };
    if (args.tags !== undefined) attendee.tags = args.tags;
    if (args.note !== undefined) attendee.note = args.note;
    const timestamp = new Date().toISOString();
    ledger.push({ attendee, timestamp });
    // 三通道（pi types.ts:424-446）：content 发给模型；details 供日志/UI；structuredContent 程序用、不发模型
    return {
      content: `已登记 ${args.name}（${args.employee_id}）`,
      details: { attendee, timestamp },
      structuredContent: { registered: true, id: args.employee_id },
    };
  },
});

function printCoerceTrack(changes: CoerceChange[]): void {
  if (changes.length === 0) { console.log("  coerce 轨迹: （无修改）"); return; }
  for (const c of changes) console.log(`  coerce 轨迹: ${formatValidationPath(c.path)}: ${c.from} → ${c.to}`);
}
function printErrorBlock(message: string): void {
  console.log("-------------------- 8< --------------------");
  console.log(message);
  console.log("-------------------- >8 --------------------");
}

// ---- 阶段一：确定性（不调 API）：三组规格参数 + 两条附加规则演示 ----
function runStageOne(): void {
  const groups = [
    { label: "① age 以字符串提交（name/employee_id 为必填故给合法值，单看 age 的修复）", args: { name: "Carol", age: "42", employee_id: "EMP-0001" } },
    { label: "② age 无法转成整数（应校验失败并打印错误块）", args: { name: "Dan", age: "abc", employee_id: "EMP-0002" } },
    { label: "③ 空参数（应报 required 缺失，指出 name 缺失路径）", args: {} as Record<string, unknown> },
    { label: "④ 附：tags 单值 \"vip\"（规则②，应包装为 [\"vip\"]）", args: { name: "Eve", age: 30, employee_id: "EMP-0003", tags: "vip" } },
    { label: "⑤ 附：note: null（规则①，可选属性上的 null 应丢弃）", args: { name: "Fay", age: 25, employee_id: "EMP-0004", note: null } },
  ];
  groups.forEach((g, i) => {
    console.log(`\n[1.${i + 1}] 喂参数 ${JSON.stringify(g.args)}  —  ${g.label}`);
    const pipe = validateAndCoerce("register_attendee", g.args);
    printCoerceTrack(pipe.changes);
    if (pipe.ok) console.log(`  校验: 通过  |  执行端将看到的参数（coerce 后）: ${JSON.stringify(pipe.coerced)}`);
    else {
      console.log("  校验: 失败 → 错误块（原样回传给模型）:");
      printErrorBlock(pipe.errorMessage!);
    }
  });
}

// ---- 阶段二：LLM agent 循环（tool_calls；无数据回退）----
async function chat(messages: unknown[]): Promise<any> {
  const tools = [...registry.values()].map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
  const res = await fetch(`${BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({ model: MODEL, messages, tools, tool_choice: "auto", stream: false }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data: any = await res.json();
  return data.choices[0].message;
}
function handleToolCall(call: any, state: { firstCallValid: boolean | null }): ToolResult {
  const fname: string = call.function?.name ?? "(无工具名)";
  const raw: string = call.function?.arguments ?? "";
  console.log(`  模型 tool_call 原始 arguments: ${raw}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return { content: `Invalid arguments for tool "${fname}": arguments is not valid JSON (${(e as Error).message})\n\nReceived arguments:\n${raw}`, details: null, isError: true };
  }
  const pipe = validateAndCoerce(fname, parsed);
  printCoerceTrack(pipe.changes);
  if (state.firstCallValid === null && fname === "register_attendee") state.firstCallValid = pipe.ok;
  if (!pipe.ok) {
    console.log("  管道: 校验失败 → 错误块以 isError 工具结果回传，等模型修正后重新提交（chapter4.md:341）");
    printErrorBlock(pipe.errorMessage!);
    return { content: pipe.errorMessage, details: { validationIssues: pipe.issues }, isError: true };
  }
  console.log(`  管道: 通过  |  执行端实收参数（coerce 后；参数保真对照 chapter4.md:106-116）: ${JSON.stringify(pipe.coerced)}`);
  const tool = registry.get(fname)!;
  const result = tool.execute(pipe.coerced);
  const outIssues: ValidationIssue[] = [];
  validateNode(tool.outputSchema, result.structuredContent, "", outIssues);
  if (outIssues.length > 0) return { content: `tool 实现错误: structuredContent 不满足 outputSchema: ${outIssues.map((i) => i.message).join("; ")}`, details: result.details, isError: true };
  return result;
}
async function runStageTwo(): Promise<void> {
  // 系统提示属于 Harness 安排（chapter4.md:341 的回路需要模型先提交、出错后修正重试）；用户消息保持规格原文
  const messages: any[] = [
    { role: "system", content: "你是会议登记助手。用户给出登记信息时，直接调用 register_attendee 工具办理，不要先向用户确认格式；工具结果报错时，按错误提示修正参数后重新提交，直到成功。" },
    { role: "user", content: "给 Alice 登记参会资格，42 岁，工号 27" },
  ];
  console.log(`  用户消息: ${JSON.stringify(messages[1].content)}`);
  const state = { firstCallValid: null as boolean | null };
  let finished = false;
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    const assistant = await chat(messages);
    const text: string = assistant.content ?? "";
    const calls: any[] = assistant.tool_calls ?? [];
    if (calls.length === 0) {
      console.log(`\n[2.${round}] 模型不再发起 tool_call，循环结束`);
      console.log(`  最终回答: ${text.trim() || "（无文本）"}`);
      finished = true;
      break;
    }
    console.log(`\n[2.${round}] 模型发起 ${calls.length} 个 tool_call`);
    if (text.trim()) console.log(`  模型附言: ${text.trim()}`);
    messages.push(assistant);
    for (const call of calls) {
      const result = handleToolCall(call, state);
      console.log(`  通道 content（发给模型）: ${JSON.stringify(result.content)}`);
      console.log(`  通道 details（日志/UI，不发给模型）: ${JSON.stringify(result.details)}`);
      console.log(`  通道 structuredContent（程序用，按 pi types.ts:429-433 不发给模型）: ${JSON.stringify(result.structuredContent)}`);
      const toolMsg = { role: "tool", tool_call_id: call.id, content: result.content };
      const leaks = "structuredContent" in toolMsg || "details" in toolMsg;
      console.log(`  回传给模型的消息（仅含 content 通道；是否泄漏 details/structuredContent: ${leaks}）: ${JSON.stringify(toolMsg)}`);
      messages.push(toolMsg);
    }
  }
  if (!finished) console.log(`\n  已达轮次上限 ${MAX_ROUNDS}，强制结束循环`);
  if (state.firstCallValid === true) console.log(`  注记: 模型首轮即提交了合法参数（首轮即通过），未经历"校验错误→修正"回路`);
  else if (state.firstCallValid === false) console.log(`  注记: 模型首轮提交的参数未通过校验并已回传错误块（上方应能看到后续轮次的自我修正）`);
}

async function main(): Promise<void> {
  console.log("== 04-tool-pipe：工具管道验证（JSON Schema 校验 + coerce 修复 + 三通道结果分发） ==");
  console.log("[1] 阶段一：确定性管道验证（不调 LLM），工具 register_attendee");
  runStageOne();
  console.log("\n[2] 阶段二：LLM agent 循环（tool_calls，校验错误回传后观察模型自我修正）");
  try {
    await runStageTwo();
  } catch (e) {
    console.log(`  阶段二未运行（LLM API 不可达或调用失败）：${(e as Error).message}`);
    console.log("  规格回退语义：无数据回退；阶段一已确定性执行完毕，此处如实标注\"未运行\"，不伪造登记。");
  }
  console.log(`\n[3] 最终台账（内存 ledger，共 ${ledger.length} 条）`);
  if (ledger.length === 0) console.log("  （空：没有任何登记发生）");
  ledger.forEach((row, i) => console.log(`  #${i + 1} ${JSON.stringify(row)}`));
  console.log("demo 完成");
}
main().catch((e) => { console.error("demo 失败:", e); process.exit(1); });
