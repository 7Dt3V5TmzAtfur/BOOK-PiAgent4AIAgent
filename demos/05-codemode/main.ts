// demo 05-codemode —— run_code 单工具，脚本内嵌套工具调用不进 LLM 上下文（对照 chapter5.md:379-385；codemode README:3,47-58,252-262,362；vm.ts:254-296）
// 机制地图：[1] 夹具（orders/returns/products 三份 JSON）→ [2] 三个数据工具与 TS 声明渲染 →
// [3] run_code 执行器（node:vm + {tools, console} 注入，嵌套调用宿主直执行并计数）→ [4] codemode 模式
// （唯一 LLM 工具 run_code，可一轮修复）→ [5] naive 模式（3 工具直接暴露、逐轮往返）→ [6] 回退路径
// （无 LLM 时走同一 vm 管线的同构消息序列）→ [7] 对比统计与 node:vm 隔离面探测。
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const BASE_URL = "http://127.0.0.1:3065/v1";
const API_KEY = "123456789";
const MODEL = "sn-deepseek-v4-1-flash-1017";
const DATA_DIR = path.join(import.meta.dirname, "sandbox", "data");
// 端点与模型与 05-coding-tools 相同：同一 LLM 服务跑两种模式，模型能力不进入对比变量。

// 类型即协议：ToolCall/Msg 与 OpenAI 兼容接口对齐；ExecResult 把脚本执行的三条通路分开——
// calls（嵌套调用计数）、output（console 行）、value/error（返回或异常），对应 pi 的
// vm.ts:254-296 bridge 的 call/output/done 三类消息。
type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
type Msg = { role: "system" | "user" | "assistant" | "tool"; content: string | null; tool_calls?: ToolCall[]; tool_call_id?: string; name?: string };
type Stats = { msgs: number; charsSent: number; requests: number; visibleCalls: number; fallback: boolean };
type ExecResult = { ok: boolean; calls: { name: string; args: string }[]; output: string[]; value?: unknown; error?: string };

// ---------- [1] 夹具：复刻 chapter5.md:381 的口径样本（A 十件分两单、一单退一件） ----------
// 口径样本特意选"分单购买、部分退货"：按件数算 A=1/10，按"发生过退货的订单数"算 A=1/2——
// 同一份数据两种算法都成立（chapter5.md:381），所以 TASK 必须先固定口径，代码才能表达这个约束。
const ORDERS = { orders: [
  { orderId: "O1", productId: "A", qty: 5 }, { orderId: "O2", productId: "A", qty: 5 },
  { orderId: "O3", productId: "B", qty: 6 },
  { orderId: "O4", productId: "C", qty: 4 }, { orderId: "O5", productId: "C", qty: 4 },
] };
const RETURNS = { returns: [
  { returnId: "R1", orderId: "O1", productId: "A", qty: 1 },
  { returnId: "R2", orderId: "O3", productId: "B", qty: 2 },
] };
const PRODUCTS = { products: [
  { productId: "A", name: "商品A", category: "家居" },
  { productId: "B", name: "商品B", category: "电子" },
  { productId: "C", name: "商品C", category: "服饰" },
] };

// 夹具每次重建到 sandbox/data/：与其它 demo 一样"可重复运行"优先；数据就三份小 JSON，
// 落盘让宿主工具的 execute() 与 readData 共用同一份事实，不含任何内存里的隐藏状态。
function prepareData(): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const files = { orders: ORDERS, returns: RETURNS, products: PRODUCTS };
  for (const [name, obj] of Object.entries(files)) fs.writeFileSync(path.join(DATA_DIR, name + ".json"), JSON.stringify(obj, null, 2) + "\n");
  console.log("[1] 夹具就绪: sandbox/data/{orders,returns,products}.json");
  console.log("    A 卖 10 件分 2 单退 1 件 | B 卖 6 件 1 单退 2 件 | C 卖 8 件 2 单退 0 件");
}

// readData 是宿主侧的读取原语：数据工具的 execute() 全靠它——脚本里没有 fs，读文件只能
// 经过工具；这也是注入面最小化的自然结果（上下文只给 {tools, console}）。
function readData(file: string): any {
  return JSON.parse(fs.readFileSync(path.join(DATA_DIR, file), "utf8"));
}

// ---------- 三个数据工具（宿主实现；run_code 脚本与 naive 模式共用） ----------
// 同一套实现喂两种模式：codemode 里它们是被脚本嵌套调用的"函数"，naive 里是暴露给 LLM 的
// "工具"——execute 完全相同，差别只在调用方与可见性；对比因此才公平（同数据、同任务、
// 同端点，只有"工具怎么暴露"一个变量）。
type DataTool = { name: string; description: string; decl: string; execute: () => unknown[] };
const dataTools: DataTool[] = [
  { name: "get_orders", description: "获取全部订单列表，每条为 {orderId, productId, qty}，qty 为售出件数",
    decl: "get_orders(): Promise<{ orderId: string; productId: string; qty: number }[]>", execute: () => readData("orders.json").orders },
  { name: "get_returns", description: "获取全部退货记录，每条为 {returnId, orderId, productId, qty}，qty 为退货件数",
    decl: "get_returns(): Promise<{ returnId: string; orderId: string; productId: string; qty: number }[]>", execute: () => readData("returns.json").returns },
  { name: "get_products", description: "获取商品主数据，每条为 {productId, name, category}",
    decl: "get_products(): Promise<{ productId: string; name: string; category: string }[]>", execute: () => readData("products.json").products },
];

// renderDeclarations 风格的模型可见声明（对照 codemode README:252-262）
// 模型看不到工具实现，只看得到这份 TS 声明——类型签名就是脚本可用的全部"API 文档"，
// 模型把它当代码直接引用即可，不必像普通工具调用那样靠 description 学用法。
function renderDeclarations(): string {
  return "declare const tools: {\n" + dataTools.map((t) => `  /** ${t.description} */\n  ${t.decl};`).join("\n") + "\n};";
}

// TASK 把口径钉死在提示词里（按件数、不是按订单数）：两种模式都要先消化同一个约束，
// 对比才落在"上下文花费"这一个变量上，而不是"谁理解了题意"。
const TASK = "计算每个商品的退货率（退货件数/售出件数），返回退货率最高的商品名与比率。口径固定为按件数统计（不是按发生过退货的订单数统计）。";
// 两份系统提示词就是两种模式的全部分野：codemode 明说"嵌套调用的参数与结果都不会进入
// 对话上下文"，把上下文经济学写进模型的世界观（模型因此敢写"先取全量再聚合"的脚本）；
// naive 只列工具清单，模型自己规划逐轮调用。
const CODEMODE_SYSTEM = `你是数据分析助手。你的唯一工具是 run_code({code})：宿主把你给的 code 作为 async 函数体放进 node:vm 沙箱执行。
脚本内用 await tools.<name>(args) 调用数据工具，可任意多次；这些嵌套调用的参数与结果都不会进入对话上下文。
用 console.log(...) 输出中间过程，用 return 返回最终结果；只有这两样会拼成一条 tool 结果返回给你。
数据工具的 TypeScript 声明：
${renderDeclarations()}`;
const NAIVE_SYSTEM = "你是数据分析助手，可以直接调用以下数据工具回答问题：\n" + dataTools.map((t) => `- ${t.name}: ${t.description}`).join("\n");

// 两套 tools 声明是两种模式在 API 层的全部差异：codemode 只有 1 个工具（模型生成的是代码），
// naive 有 3 个（模型生成的是参数）；NAIVE_TOOLS 的 parameters 留空——数据工具无参。
const RUN_CODE_TOOL = [{ type: "function", function: {
  name: "run_code",
  description: "Run JavaScript that calls tools as `await tools.<name>(args)`. Output with console.log() or return.",
  parameters: { type: "object", properties: { code: { type: "string", description: "async 函数体；可 await tools.*、console.log、return" } }, required: ["code"] } } }];
const NAIVE_TOOLS = dataTools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: { type: "object", properties: {}, required: [] } } }));

// ---------- run_code 执行器：node:vm + {tools, console} 注入（对齐 codemode README:47-58） ----------
// 上下文经济学的机关全在这里：tools.* 由宿主直接执行、只进 calls 计数，不产生任何"消息"——
// 嵌套调用的参数与结果永远不进 LLM 上下文（codemode README:3）；能进上下文的只有 console
// 输出与 return 值，两者由 resultText 拼成一条 tool 结果。"(async (tools) => { ... })" 包装把
// code 变成函数体：await 可用、tools 作参数注入（README:47-58 的脚本环境形状）。
// vm 上下文只注入 {tools, console}：脚本拿不到 process/require/fetch（见 [6] 探测），
// timeout 10s 只覆盖同步段——node:vm 不是安全边界，这里只求"够用的隔离面"。
function executeScript(code: string): Promise<ExecResult> {
  const calls: { name: string; args: string }[] = [];
  const output: string[] = [];
  const push = (...a: unknown[]) => output.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
  const tools: Record<string, (args?: unknown) => unknown> = {};
  for (const t of dataTools) {
    tools[t.name] = (args?: unknown) => { calls.push({ name: t.name, args: args === undefined ? "" : JSON.stringify(args) }); return t.execute(); };
  }
  // createContext 的注入面就是脚本的全部能力面：除 tools 与 console 外一无所有——
  // 没有 fs、没有 fetch、没有 process（[6] 会实测这张隔离面到底挡住了什么）。
  const ctx = vm.createContext({ tools, console: { log: push, info: push, warn: push, error: push } });
  try {
    const fn = vm.runInNewContext("(async (tools) => {\n" + code + "\n})", ctx, { timeout: 10000 }) as (t: unknown) => Promise<unknown>;
    return fn(tools).then(
      (value) => ({ ok: true, calls, output, value }),
      (e: unknown) => ({ ok: false, calls, output, error: e instanceof Error ? e.message : String(e) }),
    );
  } catch (e) {
    return Promise.resolve({ ok: false, calls, output, error: e instanceof Error ? e.message : String(e) });
  }
}

// ---------- LLM 调用与上下文统计 ----------
// send 是统计探针：每次真实请求前累计"这条请求发了多少字符"（消息体 + tools 定义一起算）
// ——codemode 与 naive 的差距最终都落在 charsSent 这一个数字上；requests 计请求次数。
async function chat(messages: Msg[], tools?: unknown[]): Promise<Msg> {
  const res = await fetch(BASE_URL + "/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + API_KEY },
    body: JSON.stringify({ model: MODEL, messages, temperature: 0.2, ...(tools ? { tools } : {}) }),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`LLM HTTP ${res.status}: ${(await res.text()).slice(0, 160)}`);
  const data: any = await res.json();
  const m = data?.choices?.[0]?.message;
  if (!m) throw new Error("LLM 响应缺少 choices[0].message");
  return { role: "assistant", content: m.content ?? null, tool_calls: m.tool_calls };
}

// send/chat 分工：chat 只管 HTTP 细节，send 顺带完成计量——统计逻辑不散落在业务路径里。
function send(messages: Msg[], s: Stats, tools?: unknown[]): Promise<Msg> {
  s.charsSent += JSON.stringify(messages).length + (tools ? JSON.stringify(tools).length : 0);
  s.requests++;
  return chat(messages, tools);
}

// parseCode 容错：arguments 本该是 {"code": "..."} 的 JSON，个别模型会直接给裸代码——按裸串
// 兜底，不让参数格式抖动升级成一次失败运行。
function parseCode(tc: ToolCall): string {
  const a = tc.function.arguments ?? "";
  try { const p = JSON.parse(a); if (typeof p.code === "string") return p.code; } catch {}
  return a;
}

// 一条 tool 结果 = console 行 + return/error 行，2000 字符封顶：脚本内部可以做任意多事，
// 但回灌上下文的摘要永远有界——这是"折叠 N 次工具往返为 1 条结果"的另一半。
function resultText(exec: ExecResult): string {
  const lines = exec.output.map((l) => "console: " + l);
  lines.push(exec.ok ? "return: " + JSON.stringify(exec.value) : "error: " + exec.error);
  const text = lines.join("\n");
  return text.length > 2000 ? text.slice(0, 2000) + "\n...(输出过长已截断)" : text;
}

/** 回退时按真实语义模拟"如果 LLM 在场，每轮会发送什么"：每个 assistant 轮次是一次请求边界 */
// 回退也要可比：合成轨迹按真实请求边界逐轮累计 charsSent，而不是一勺烩一笔算——两种模式
// 的统计口径在 fallback 下保持一致，[4] 的对比行才有意义。
function synthChars(messages: Msg[], s: Stats, tools: unknown, toolsOnFinal: boolean): void {
  const last = messages.length - 1;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== "assistant" || (!m.tool_calls?.length && i !== last)) continue;
    const withTools = m.tool_calls?.length ? true : toolsOnFinal;
    s.charsSent += JSON.stringify(messages.slice(0, i)).length + (withTools ? JSON.stringify(tools).length : 0);
    s.requests++;
  }
}

// ---------- [2] codemode 模式：唯一 LLM 工具 run_code ----------
// 循环里只可能有一种工具调用 run_code：执行成功就再发一轮"看结果说答案"；失败则把错误
// 文本当 tool 结果回传、给模型一轮修复机会（attempts 记每段脚本与嵌套调用次数）。注意
// 修复的最小单位是整段脚本——可见性换经济性的代价（README「观察什么」修复轮条目）。
async function runCodemode(s: Stats) {
  const messages: Msg[] = [{ role: "system", content: CODEMODE_SYSTEM }, { role: "user", content: TASK }];
  const attempts: { code: string; n: number; ok: boolean }[] = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    const resp = await send(messages, s, RUN_CODE_TOOL);
    if (!resp.tool_calls?.length) { messages.push({ role: "assistant", content: resp.content ?? "" }); return { messages, answer: resp.content ?? "", attempts }; }
    const tc = resp.tool_calls[0];
    const code = parseCode(tc);
    messages.push({ role: "assistant", content: resp.content, tool_calls: resp.tool_calls });
    // 宿主执行脚本：模型生成的 code 在这里才第一次被"运行"；其内部的 N 次 tools.* 调用
    // 发生在脚本与宿主工具之间，对话上下文对此全程无感（这正是 README:3 那句话的运行时位置）。
    const exec = await executeScript(code);
    attempts.push({ code, n: exec.calls.length, ok: exec.ok }); s.visibleCalls++;
    messages.push({ role: "tool", tool_call_id: tc.id, name: "run_code", content: resultText(exec) });
    if (!exec.ok) continue; // 脚本报错：错误作为 tool 结果回传，让模型修一轮
    // 成功后的第二次请求不带 tools：模型只需解读 return 值、组织最终回答。
    const last = await send(messages, s);
    messages.push({ role: "assistant", content: last.content ?? "" });
    return { messages, answer: last.content ?? "", attempts, finalValue: exec.value };
  }
  throw new Error("脚本两次执行均失败");
}

// ---------- [3] naive 模式：3 个数据工具直接暴露给 LLM ----------
// naive 每轮都要重发全部历史 + 完整 JSON 结果（206/115/142 字符逐一入账），累计发送字符随
// 轮数线性增长；forceFinal 在 6 次可见调用后摘掉 tools 强制收尾，防止个别模型无限调用——
// 这本身就是一个微型的循环护栏（与 05-error-recovery 的路径上限同一思想）。
async function runNaive(s: Stats) {
  const messages: Msg[] = [{ role: "system", content: NAIVE_SYSTEM }, { role: "user", content: TASK }];
  const rounds: string[] = [];
  for (;;) {
    // 阈值 6 是兜底而非目标：正常情况下模型两三轮就答完，forceFinal 只在异常循环时接管。
    const forceFinal = s.visibleCalls >= 6;
    const resp = await send(messages, s, forceFinal ? undefined : NAIVE_TOOLS);
    if (!resp.tool_calls?.length || forceFinal) { messages.push({ role: "assistant", content: resp.content ?? "" }); return { messages, answer: resp.content ?? "", rounds }; }
    messages.push({ role: "assistant", content: resp.content, tool_calls: resp.tool_calls });
    // 逐个执行并逐条回填：每条结果都是完整 JSON——naive 的上下文成本就累积在这些逐条回填里。
    for (const tc of resp.tool_calls) {
      const t = dataTools.find((x) => x.name === tc.function.name);
      const result = t ? JSON.stringify(t.execute()) : JSON.stringify({ error: "unknown tool: " + tc.function.name });
      messages.push({ role: "tool", tool_call_id: tc.id, name: tc.function.name, content: result });
      s.visibleCalls++;
      rounds.push(`${tc.function.name}() -> ${result.length} 字符全部进入上下文`);
    }
  }
}

// ---------- 回退路径（无 LLM 时仍走同一 vm 管线与同构消息序列） ----------
// FIXED_SCRIPT 就是"模型本该写出的那段代码"：同一 vm 管线、同一 executeScript、同一
// resultText，差别只在脚本作者从模型换成常量——回退演示的是管线本身，不引入第二条执行路径。
const FIXED_SCRIPT = `const [orders, returns, products] = [await tools.get_orders(), await tools.get_returns(), await tools.get_products()];
const sold = {}, ret = {}, name = {};
for (const o of orders) sold[o.productId] = (sold[o.productId] || 0) + o.qty;
for (const r of returns) ret[r.productId] = (ret[r.productId] || 0) + r.qty;
for (const p of products) name[p.productId] = p.name;
const rates = Object.keys(sold).map((id) => ({ product: name[id], sold: sold[id], returned: ret[id] || 0, rate: (ret[id] || 0) / sold[id] }));
console.log(JSON.stringify(rates));
let best = rates[0];
for (const r of rates) if (r.rate > best.rate) best = r;
return best;`;

// codemode 回退构造同构的 5 条消息（system/user/assistant+tool_calls/tool/assistant 答案），
// visibleCalls=1——"可见调用 1 次"正是 codemode 的签名特征，回退也保住这个统计形状。
async function runCodemodeFallback(s: Stats) {
  s.fallback = true;
  s.charsSent = 0; s.requests = 0; s.visibleCalls = 1;
  const exec = await executeScript(FIXED_SCRIPT);
  const best = exec.value as { product: string; sold: number; returned: number; rate: number };
  const answer = `退货率最高的商品：${best.product}（退货率 ${best.returned}/${best.sold} ≈ ${(best.rate * 100).toFixed(1)}%）。`;
  const tc: ToolCall = { id: "fallback_run_code_1", type: "function", function: { name: "run_code", arguments: JSON.stringify({ code: FIXED_SCRIPT }) } };
  const messages: Msg[] = [
    { role: "system", content: CODEMODE_SYSTEM }, { role: "user", content: TASK },
    { role: "assistant", content: null, tool_calls: [tc] }, { role: "tool", tool_call_id: tc.id, name: "run_code", content: resultText(exec) },
    { role: "assistant", content: answer },
  ];
  synthChars(messages, s, RUN_CODE_TOOL, false);
  return { messages, answer, attempts: [{ code: FIXED_SCRIPT, n: exec.calls.length, ok: exec.ok }], finalValue: exec.value };
}

// naive 回退按真实语义预置 3 次调用轨迹（get_orders→get_returns→get_products 的合理顺序），
// 每轮的完整 JSON 仍逐轮入账——naive 的统计形状（9 条消息 / 3 次可见调用）原样保留。
function runNaiveFallback(s: Stats) {
  s.fallback = true;
  s.charsSent = 0; s.requests = 0;
  const messages: Msg[] = [{ role: "system", content: NAIVE_SYSTEM }, { role: "user", content: TASK }];
  const rounds: string[] = [];
  ["get_orders", "get_returns", "get_products"].forEach((name, i) => {
    const t = dataTools.find((x) => x.name === name)!;
    const result = JSON.stringify(t.execute());
    const id = `fallback_${i + 1}`;
    messages.push({ role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: "{}" } }] });
    messages.push({ role: "tool", tool_call_id: id, name, content: result });
    s.visibleCalls++;
    rounds.push(`${name}() -> ${result.length} 字符全部进入上下文`);
  });
  // 预置答案与 [5] 的正确答案一致：回退不改变"答对"的判定，只改变生成答案的作者。
  const answer = "退货率最高的商品：商品B（退货率 2/6 ≈ 33.3%）。";
  messages.push({ role: "assistant", content: answer });
  synthChars(messages, s, NAIVE_TOOLS, true);
  return { messages, answer, rounds };
}

// ---------- 输出 ----------
// 输出层把两种模式的可观察量对齐打印：codemode 打 attempts（脚本 + 嵌套调用次数），
// naive 打 rounds（逐轮往返），最后一行都是同一条 statsLine——对比不偏袒任何一侧。
function statsLine(s: Stats): string {
  return `进入 LLM 上下文: ${s.msgs} 条消息 / 累计发送 ${s.charsSent} 字符（含 tools 定义）/ 可见工具调用 ${s.visibleCalls} 次`;
}

// printMode 按"模式自有证据"打印：codemode 展示脚本与嵌套调用计数，naive 展示逐轮往返——
// 各自的证据形态不同，尾部的 statsLine 则完全同构，保证可比。
function printMode(s: Stats, answer: string, attempts?: { code: string; n: number }[], rounds?: string[]): void {
  rounds?.forEach((line, i) => console.log(`    第 ${i + 1} 轮 -> ${line}`));
  attempts?.forEach((a, i) => {
    console.log("    模型生成的脚本" + (attempts.length > 1 ? "（修复轮）" : "") + ":");
    for (const line of a.code.split("\n")) console.log("      | " + line);
    console.log(`    脚本内工具调用: N=${a.n} 次（宿主计数；嵌套调用的参数与结果一律不进 LLM 上下文）${i < attempts.length - 1 ? " -> 报错回传，让模型修复" : ""}`);
  });
  console.log("    " + statsLine(s));
  console.log("    最终回答: " + answer.replace(/\n+/g, " ").slice(0, 220));
}

// hit 是"答案命中"判定：正确答案 商品B 2/6≈33.3% 的两种常见写法（含"33"或"2/6"）都认——
// "答对了"与"跑完了"分开判定，避免用退出码代替正确性。
function hit(t: string): boolean {
  return /B/.test(t) && (/33/.test(t) || /2\s*\/\s*6/.test(t));
}

// --mode 参数决定跑哪个/哪些模式：默认 both 保证对比行总在；README 的三条命令各对应一种
// 观察入口（只看 codemode / 只看 naive / 看对比）。
function modeArg(): "codemode" | "naive" | "both" {
  const a = process.argv.find((x) => x.startsWith("--mode"));
  const v = a ? a.split("=")[1] ?? process.argv[process.argv.indexOf(a) + 1] : undefined;
  return v === "codemode" || v === "naive" ? v : "both";
}

// main 的顺序就是论证顺序：夹具 → codemode（折叠嵌套调用）→ naive（全量入上下文）→
// [4] 数字对比 → [5] 正确答案与命中核对 → [6] 隔离面探测收尾。任一步 LLM 失败都降级到
// 同构回退、退出码仍为 0——回退以 [fallback] 标注如实示人，从不冒充真实 LLM 轨迹。
async function main(): Promise<void> {
  prepareData();
  const which = modeArg();
  const s1: Stats = { msgs: 0, charsSent: 0, requests: 0, visibleCalls: 0, fallback: false };
  const s2: Stats = { msgs: 0, charsSent: 0, requests: 0, visibleCalls: 0, fallback: false };
  let apiError: string | null = null;
  let r1: Awaited<ReturnType<typeof runCodemode>> | null = null;
  if (which !== "naive") {
    console.log("\n[2] codemode 模式（唯一 LLM 工具 run_code）");
    try { r1 = await runCodemode(s1); } catch (e) {
      apiError = e instanceof Error ? e.message : String(e);
      console.log("    [fallback: fixed script, no LLM]  原因: " + apiError);
      r1 = await runCodemodeFallback(s1);
    }
    s1.msgs = r1.messages.length;
    printMode(s1, r1.answer, r1.attempts);
  }
  let r2: Awaited<ReturnType<typeof runNaive>> | null = null;
  if (which !== "codemode") {
    console.log("\n[3] naive 模式（3 个数据工具直接暴露，逐轮 tool_calls）");
    try { r2 = await runNaive(s2); } catch (e) {
      apiError = apiError ?? (e instanceof Error ? e.message : String(e));
      console.log("    [fallback: preset trajectory, no LLM]  原因: " + (e instanceof Error ? e.message : String(e)));
      r2 = runNaiveFallback(s2);
    }
    s2.msgs = r2.messages.length;
    printMode(s2, r2.answer, undefined, r2.rounds);
  }
  // [4] 对比行的两个数字分开读：M（消息条数）看结构、C（累计字符）看体积——真实 LLM 运行
  // 与回退运行的数字不同（真实运行下 naive 可能把调用合并成并行 tool_calls、轮数更少；
  // codemode 的系统提示词带 TS 声明、脚本本身有长度，C 甚至可能反向），以本次输出为准。
  if (r1 && r2) {
    console.log(`\n[4] 对比: codemode: ${s1.msgs} msgs / ${s1.charsSent} chars | naive: ${s2.msgs} msgs / ${s2.charsSent} chars`);
    console.log(`    （M=进入 LLM 上下文的消息条数, C=全部请求累计发送字符${s1.fallback || s2.fallback ? "；fallback 时 C 为合成轨迹的逐请求发送模拟" : ""}）`);
  } else console.log(`\n[4] 单模式统计: ${(r1 ? s1 : s2).msgs} msgs / ${(r1 ? s1 : s2).charsSent} chars / 可见工具调用 ${(r1 ? s1 : s2).visibleCalls} 次`);
  console.log("\n[5] 正确答案: 商品B 2/6≈33.3%（A 1/10=10%、B 2/6≈33.3%、C 0/8=0%，按件数口径；若按'发生过退货的订单数'算 A 是 1/2 —— chapter5.md:381）");
  if (r1 && r2) {
    console.log(`    codemode 回答命中: ${hit(r1.answer) ? "✓" : "✗"} | naive 回答命中: ${hit(r2.answer) ? "✓" : "✗"} | 两模式答案一致: ${hit(r1.answer) && hit(r2.answer) ? "✓" : "✗"}`);
  }
  // [6] 隔离面探测是诚实的边界声明：node:vm 的 createContext 只是同一 V8 isolate 内的上下文
  // 隔离，脚本与宿主共享 V8 堆、事件循环和文件系统——probe 显示 process/require/fetch/setTimeout
  // 不可达而 WebAssembly 仍可达，且 {timeout} 拦不住 await 间隙里的死循环。对照 Pi 的选择：
  // codemode README:362 每次 execute() 起 worker 线程实例化全新 QuickJS wasm VM（独立线性内存，
  // 仅 WASI shim 与 host-call 两个 import）、README:56 VM 内没有 timers/fetch/process/require/
  // modules/WebAssembly——工业实现把模型代码当不可信代码对待，本 demo 只把它当便宜的执行
  // 载体，只演示上下文经济学，绝不能当对抗性代码的安全隔离用。
  const probe = vm.runInNewContext("JSON.stringify([typeof process, typeof require, typeof fetch, typeof setTimeout, typeof WebAssembly])",
    vm.createContext({ tools: {}, console: { log: () => {} } })) as string;
  console.log("\n[6] node:vm 隔离面探测 [process, require, fetch, setTimeout, WebAssembly]: " + probe);
  console.log("    node:vm 与宿主共享 V8 堆、事件循环和文件系统，不是安全边界；本 demo 只演示上下文经济学。");
  if (apiError) console.log("    本次运行 LLM 调用失败，走规格回退路径: " + apiError);
  console.log("demo 完成");
}

main();
