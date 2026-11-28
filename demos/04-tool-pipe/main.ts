// 04-tool-pipe：工具管道验证（JSON Schema 校验 + coerce 修复 + 工具结果三通道分发）
// 对齐：ai-agent-book/book/chapter4.md:63（JSON Schema 描述输入，校验由 Harness 检查）、
//   chapter4.md:106-116（参数保真：模型提交的参数与执行端实收参数对照）、
//   chapter4.md:341（参数不合法时返回具体字段与错误原因，让模型修正后重新提交）。
// Pi 对照：pi/packages/ai/src/utils/validation.ts:54-69（先 coerce 再校验与错误块格式）、
//   validation.ts:20-28（JSON Pointer→点号路径）、pi/packages/schema/src/coerce.ts:1-18（三条 coerce 规则的子集）、
//   pi/packages/agent/src/types.ts:424-446（AgentToolResult 的 content/details/structuredContent 三通道）。
// 机制地图：[1] 管道层——registerTool 登记 schema，validateAndCoerce 先 coerce 后校验，错误块格式化成模型可读文本；
//   [2] 演示工具 register_attendee 的 execute 返回 content/details/structuredContent 三通道，只有 content 回模型；
//   [3] 阶段一（确定性）喂五组参数只走管道不执行；阶段二用约 80 行最小 agent 循环观察「校验错误→模型修正」回路（chapter4.md:341）。

const BASE_URL = "http://127.0.0.1:3065/v1";
const API_KEY = "123456789";
const MODEL = "sn-deepseek-v4-1-flash-1017";
// MAX_ROUNDS 是修正回路的保险丝：「校验错误→模型修正」假设模型会收敛（chapter4.md:341），
// 但 Harness 不能赌它一定收敛——触顶后强制结束并如实交代，避免死循环烧掉预算。
const MAX_ROUNDS = 8;

// 本 demo 只实现 JSON Schema 的一个子集：type / properties / required / items / pattern / minimum / maximum。
// 取舍：这六个关键字足以演示「结构化工具调用用 JSON Schema 描述输入，其余校验由 Harness 检查」（chapter4.md:63）；
// 完整 JSON Schema（$ref/anyOf/enum…）交给编译器处理——pi 用 pi-schema 编译并以 WeakMap 缓存（validation.ts:5-18）。
interface JsonSchema {
  type?: string; properties?: Record<string, JsonSchema>; required?: string[]; items?: JsonSchema;
  pattern?: string; minimum?: number; maximum?: number;
}
interface CoerceChange { path: string; from: string; to: string; }
interface ValidationIssue { path: string; message: string; } // path 为 JSON Pointer（/age、/a/0/b）
// 三通道结果（照 pi AgentToolResult，types.ts:424-446）：content 是模型唯一可见的文本；details 供日志/UI；
// structuredContent 供程序化调用方按 outputSchema 消费。「给模型看的」与「给机器用的」在此分流，
// 回传消息只带 content（见 runStageTwo 里的泄漏自检行）。
interface ToolResult { content: string; details: unknown; structuredContent?: unknown; isError?: boolean; }
interface ToolDef {
  name: string; description: string; parameters: JsonSchema; outputSchema?: JsonSchema;
  execute: (args: any) => ToolResult;
}
// PipeOutcome 把 coerce 轨迹（changes）与校验结果一起带回，校验失败时也带——
// 调用方总能先打印「修复了什么」再打印「还差什么」，参数保真的对照材料才完整（chapter4.md:116）。
interface PipeOutcome { ok: boolean; coerced?: unknown; changes: CoerceChange[]; issues?: ValidationIssue[]; errorMessage?: string; }

// ---------- 基础判断：类型名与类型匹配 ----------
// isPlainObj 排除数组与 null：JSON Schema 的 "object" 指 plain object，数组与 null 各有独立类型名——
// 若把数组当 object 放行，后续按 properties 递归会把数组下标误当属性名校验，错误会指错地方。
function isPlainObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
// typeName 把 typeof 的粗粒度结果细分成 JSON Schema 的类型名（integer 与 number 分开、null/array 独立）：
// 错误消息里的「expected integer, got string "abc"」才能精确指认，模型才知道该改成什么。
function typeName(v: unknown): string {
  return v === null ? "null" : Array.isArray(v) ? "array" : typeof v === "number" ? (Number.isInteger(v) ? "integer" : "number") : typeof v;
}
// matchesType 的末位 default 放行未知类型名：校验器的错误应指向参数的真实问题，
// 而不是本 demo schema 方言的局限——宁可漏报也不误杀（本 demo 只声明六种关键字，见上）。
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
// 为什么先 coerce 再校验：模型最常见的不合法是「意思对但类型错」（age:"42"）——直接拒绝要多一轮
// 「模型改参重发」的往返，一次 Harness 侧转换就能放行。代价是执行端所见与模型所交不再逐字节相同，
// 所以书要求「写清转换规则，并返回实际采用的值」（chapter4.md:116）——每条修复都记录进 changes 即本实现的答案。
// structuredClone 的原因：coerce 在副本上改写，调用方手里的原始参数不被污染，保真对照才有「左列」可比。
function coerceNode(schema: JsonSchema | undefined, value: unknown, pointer: string, changes: CoerceChange[]): unknown {
  if (schema === undefined) return value;
  // 未声明 schema 的位置原样放行：demo 只对声明过的字段负责，不对未知数据做想当然的转换。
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
  // 规则③的前置纪律：trim 后为空、Infinity、非整数的小数都不转——coerce 只修「确定的笔误」，
  // 不确定的交给校验去拒、再由错误反馈回路让模型改（chapter4.md:341）；宁缺勿滥，防静默改写。
  if (typeof value === "string" && (schema.type === "number" || schema.type === "integer")) {
    // 规则③：字符串→数字/整数（pi 的 pass 3：integer 要求解析结果本身是整数）
    const n = Number(value.trim());
    if (value.trim() !== "" && Number.isFinite(n) && (schema.type === "number" || Number.isInteger(n))) {
      changes.push({ path: pointer || "root", from: `string ${JSON.stringify(value)}`, to: `${typeName(n)} ${n}` });
      return n;
    }
  }
  // 字符串/数字 → 布尔：只认 true/false/0/1 这类无歧义写法；"yes"/"on" 有立场空间不猜——
  // 布尔一旦猜错是静默的行为翻转，比类型错误危险得多。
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
// 递归按数据形状下降，路径随递归积累成 JSON Pointer（/age、/tags/0）。两个减少错误噪声的设计：
// ① 类型不匹配立即 return 不再深入——根因是类型错，子节点的错误只是回声，报出来会淹没第一个要修的字段；
// ② pattern/min/max 只在值类型匹配后才检查——一次提交不该刷出一屏连环错误，模型反而找不到重点。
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
// JSON Pointer（/a/0/b）转点号路径（a.0.b）并解 ~1/~0 转义：点号路径贴近模型书写参数时的字段名，
// 它一眼就能对上自己提交的 JSON——错误信息是写给模型读的，可读性直接决定修正轮数（chapter4.md:341）。
function formatValidationPath(pointer: string): string {
  if (pointer === "") return "root";
  return pointer.slice(1).split("/").map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~")).join(".");
}
// 错误块三要素：工具名 + 逐条「字段: 原因」+ 原始参数原样并排（格式照 pi validation.ts:64-66）。
// 附原始参数是参数保真的另一半：模型不仅看到「哪里错」，还看到「执行端实际收到了什么」，
// 两相对照才能把下一次提交改对（chapter4.md:116「模型得知道执行端究竟收到了什么，才能改对下一次调用」）。
function validationErrorMessage(toolName: string, issues: ValidationIssue[], originalArgs: unknown): string {
  const lines = issues.map((e) => `  - ${formatValidationPath(e.path)}: ${e.message}`).join("\n");
  return `Validation failed for tool "${toolName}":\n${lines}\n\nReceived arguments:\n${JSON.stringify(originalArgs, null, 2)}`;
}

// ---- 注册表与 validateAndCoerce（先 coerce 再校验，照 pi validation.ts:54-69）----
// 注册表用 Map（键=工具名）：阶段二的 tools 声明与 tools/call 路由都从这一份定义取，
// 「声明、校验、执行」共用同一来源，声明与实现才不会漂移。
const registry = new Map<string, ToolDef>();
function registerTool(tool: ToolDef): void { registry.set(tool.name, tool); }
// 管道入口：coerce（在克隆上改写并记录轨迹）→ 校验（对 coerce 后的值检查）。
// 校验失败仍返回 coerced/changes：阶段一第①组据此先打修复轨迹、再接 required 错误块；
// errorMessage 在本层就格式化成最终文本，回传时原样进 role=tool 消息，不做二次加工。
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
// 可选的 tags/note（README 偏差 3）：让规则②（单值包装）与规则①（可选 null 丢弃）在真实工具的 schema 上有落点。
// employee_id 的 pattern ^EMP-\d{4}$ 是阶段二修正回路的钩子：模型对「工号 27」天然会交 "27"，
// pattern 错误块回传后，模型才有机会演示「按错误提示修正参数后重新提交」（chapter4.md:341）。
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
    // 走到这里参数已过管道：实现端拿到的是 coerce 后的参数，不必再防御类型笔误——
    // 防御集中在管道一层做，工具实现保持只写业务主路径。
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

// 轨迹打印是 coerce 的「显式化」义务：修复不能静默，否则模型与执行端对参数的理解悄悄分叉，
// 参数保真对照（chapter4.md:116）无从谈起。无修改也打印「（无修改）」，证明轨迹经过了打印点。
function printCoerceTrack(changes: CoerceChange[]): void {
  if (changes.length === 0) { console.log("  coerce 轨迹: （无修改）"); return; }
  for (const c of changes) console.log(`  coerce 轨迹: ${formatValidationPath(c.path)}: ${c.from} → ${c.to}`);
}
// 8< 剪刀线把错误块与正常输出隔开：错误块会原样进入模型上下文，分隔符让它（和读者）一眼认出这是待修正的反馈。
function printErrorBlock(message: string): void {
  console.log("-------------------- 8< --------------------");
  console.log(message);
  console.log("-------------------- >8 --------------------");
}

// ---- 阶段一：确定性（不调 API）：三组规格参数 + 两条附加规则演示 ----
// 五组的编排（README 偏差 2）：①③ 来自规格——①补齐必填值后呈现「coerce 修复即过闸」的纯成功案例，
// ②是 coerce 救不了的类型错误（打印错误块），③是 required 缺失路径；④⑤补上规则②①，凑齐三条 coerce 规则。
// 阶段一不执行工具、不动台账：确定性阶段只验证「声明→coerce→校验→错误块」这一段管道。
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
    // 一站式管道入口；修复轨迹无条件先打印，再谈校验成败——即使失败，已做的 coerce 也是对照材料（chapter4.md:116）。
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
// chat：把注册表整体序列化成 OpenAI tools 声明随请求下发（chapter4.md:63——JSON Schema 描述输入）。
// stream:false：demo 要一次性拿到完整 message 做确定性处理；HTTP 错误按状态抛出，
// 由 main 的 catch 统一转成「阶段二未运行」的如实标注——无数据回退，不伪造登记。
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
// 单个 tool_call 的完整过闸流程：原始 arguments 打印（保真对照的左列）→ JSON 解析 → 管道校验 → 执行 → outputSchema 复检。
// state.firstCallValid 记录模型首次提交 register_attendee 是否合法，收尾注记据此区分「首轮即通过」与「自我修正」两分支。
function handleToolCall(call: any, state: { firstCallValid: boolean | null }): ToolResult {
  const fname: string = call.function?.name ?? "(无工具名)";
  const raw: string = call.function?.arguments ?? "";
  console.log(`  模型 tool_call 原始 arguments: ${raw}`);
  // JSON 解析失败也按「模型可读」的 isError 工具结果回传（附原始串）：协议层的坏参数与业务层的
  // 校验失败走同一条反馈通道，模型才有统一的修正入口（chapter4.md:341）。
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return { content: `Invalid arguments for tool "${fname}": arguments is not valid JSON (${(e as Error).message})\n\nReceived arguments:\n${raw}`, details: null, isError: true };
  }
  const pipe = validateAndCoerce(fname, parsed);
  printCoerceTrack(pipe.changes);
  if (state.firstCallValid === null && fname === "register_attendee") state.firstCallValid = pipe.ok;
  // 校验失败：错误块以 isError 工具结果回传——模型把 content 当错误结果读（pi types.ts:436-439），
  // details 另存结构化 issues 供 UI；改参交给模型，Harness 不代劳（coerce 已尽力，剩下的需要模型意图）。
  if (!pipe.ok) {
    console.log("  管道: 校验失败 → 错误块以 isError 工具结果回传，等模型修正后重新提交（chapter4.md:341）");
    printErrorBlock(pipe.errorMessage!);
    return { content: pipe.errorMessage, details: { validationIssues: pipe.issues }, isError: true };
  }
  console.log(`  管道: 通过  |  执行端实收参数（coerce 后；参数保真对照 chapter4.md:106-116）: ${JSON.stringify(pipe.coerced)}`);
  const tool = registry.get(fname)!;
  const result = tool.execute(pipe.coerced);
  // 返回侧复检（pi types.ts:486-490 的 outputSchema）：工具实现也会出错，structuredContent 在交给
  // 程序化调用方之前按声明的输出 schema 复检——校验不只把守入口，也把守出口。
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
  // 最小 agent 循环（约 80 行版本）：请求 → 有 tool_calls 则逐个过管道并回传、无则结束。
  // 与 pi 的 runLoop 相比省掉流式、中断与并行执行（pi types.ts:503-510 的 executionMode），
  // 骨架是同一套：模型输出 → 工具执行 → 结果回灌 → 再请求，直到模型不再发起调用。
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
      // 三通道分流的关键：role=tool 消息只携带 content——details/structuredContent 留在 Harness 侧
      // （pi types.ts:429-433「Not sent to the model」），机器可读结果不占模型 token、不混淆模型决策。
      const toolMsg = { role: "tool", tool_call_id: call.id, content: result.content };
      const leaks = "structuredContent" in toolMsg || "details" in toolMsg;
      console.log(`  回传给模型的消息（仅含 content 通道；是否泄漏 details/structuredContent: ${leaks}）: ${JSON.stringify(toolMsg)}`);
      messages.push(toolMsg);
    }
  }
  // 收尾如实交代两种结局：正常结束（模型不再调用）或触顶强制结束；再按首次提交是否合法
  // 打印分支注记——同一次运行要能解释「模型为何多一轮/少一轮」，这是观察修正成本的钩子。
  if (!finished) console.log(`\n  已达轮次上限 ${MAX_ROUNDS}，强制结束循环`);
  if (state.firstCallValid === true) console.log(`  注记: 模型首轮即提交了合法参数（首轮即通过），未经历"校验错误→修正"回路`);
  else if (state.firstCallValid === false) console.log(`  注记: 模型首轮提交的参数未通过校验并已回传错误块（上方应能看到后续轮次的自我修正）`);
}

async function main(): Promise<void> {
  console.log("== 04-tool-pipe：工具管道验证（JSON Schema 校验 + coerce 修复 + 三通道结果分发） ==");
  console.log("[1] 阶段一：确定性管道验证（不调 LLM），工具 register_attendee");
  runStageOne();
  console.log("\n[2] 阶段二：LLM agent 循环（tool_calls，校验错误回传后观察模型自我修正）");
  // 阶段一已确定性跑完（不依赖网络），阶段二失败只标注不炸进程：catch 后照常打印台账并退出 0——
  // 退出码 0 的语义是「demo 按规格跑完了它该跑的部分」，API 不可达时如实标注而非伪造登记。
  try {
    await runStageTwo();
  } catch (e) {
    console.log(`  阶段二未运行（LLM API 不可达或调用失败）：${(e as Error).message}`);
    console.log("  规格回退语义：无数据回退；阶段一已确定性执行完毕，此处如实标注\"未运行\"，不伪造登记。");
  }
  // 台账只收执行过的登记：阶段一五组参数从未走到 execute——任何失败情形下它都该是空，或只有真实登记。
  console.log(`\n[3] 最终台账（内存 ledger，共 ${ledger.length} 条）`);
  if (ledger.length === 0) console.log("  （空：没有任何登记发生）");
  ledger.forEach((row, i) => console.log(`  #${i + 1} ${JSON.stringify(row)}`));
  console.log("demo 完成");
}
main().catch((e) => { console.error("demo 失败:", e); process.exit(1); });
