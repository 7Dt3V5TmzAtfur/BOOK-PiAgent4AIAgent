// demo 05-codemode —— run_code 单工具，脚本内嵌套工具调用不进 LLM 上下文（对照 chapter5.md:379-385；codemode README:3,47-58,252-262,362；vm.ts:254-296）
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const BASE_URL = "http://127.0.0.1:3065/v1";
const API_KEY = "123456789";
const MODEL = "sn-deepseek-v4-1-flash-1017";
const DATA_DIR = path.join(import.meta.dirname, "sandbox", "data");

type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
type Msg = { role: "system" | "user" | "assistant" | "tool"; content: string | null; tool_calls?: ToolCall[]; tool_call_id?: string; name?: string };
type Stats = { msgs: number; charsSent: number; requests: number; visibleCalls: number; fallback: boolean };
type ExecResult = { ok: boolean; calls: { name: string; args: string }[]; output: string[]; value?: unknown; error?: string };

// ---------- [1] 夹具：复刻 chapter5.md:381 的口径样本（A 十件分两单、一单退一件） ----------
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

function prepareData(): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const files = { orders: ORDERS, returns: RETURNS, products: PRODUCTS };
  for (const [name, obj] of Object.entries(files)) fs.writeFileSync(path.join(DATA_DIR, name + ".json"), JSON.stringify(obj, null, 2) + "\n");
  console.log("[1] 夹具就绪: sandbox/data/{orders,returns,products}.json");
  console.log("    A 卖 10 件分 2 单退 1 件 | B 卖 6 件 1 单退 2 件 | C 卖 8 件 2 单退 0 件");
}

function readData(file: string): any {
  return JSON.parse(fs.readFileSync(path.join(DATA_DIR, file), "utf8"));
}

// ---------- 三个数据工具（宿主实现；run_code 脚本与 naive 模式共用） ----------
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
function renderDeclarations(): string {
  return "declare const tools: {\n" + dataTools.map((t) => `  /** ${t.description} */\n  ${t.decl};`).join("\n") + "\n};";
}

const TASK = "计算每个商品的退货率（退货件数/售出件数），返回退货率最高的商品名与比率。口径固定为按件数统计（不是按发生过退货的订单数统计）。";
const CODEMODE_SYSTEM = `你是数据分析助手。你的唯一工具是 run_code({code})：宿主把你给的 code 作为 async 函数体放进 node:vm 沙箱执行。
脚本内用 await tools.<name>(args) 调用数据工具，可任意多次；这些嵌套调用的参数与结果都不会进入对话上下文。
用 console.log(...) 输出中间过程，用 return 返回最终结果；只有这两样会拼成一条 tool 结果返回给你。
数据工具的 TypeScript 声明：
${renderDeclarations()}`;
const NAIVE_SYSTEM = "你是数据分析助手，可以直接调用以下数据工具回答问题：\n" + dataTools.map((t) => `- ${t.name}: ${t.description}`).join("\n");

const RUN_CODE_TOOL = [{ type: "function", function: {
  name: "run_code",
  description: "Run JavaScript that calls tools as `await tools.<name>(args)`. Output with console.log() or return.",
  parameters: { type: "object", properties: { code: { type: "string", description: "async 函数体；可 await tools.*、console.log、return" } }, required: ["code"] } } }];
const NAIVE_TOOLS = dataTools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: { type: "object", properties: {}, required: [] } } }));

// ---------- run_code 执行器：node:vm + {tools, console} 注入（对齐 codemode README:47-58） ----------
function executeScript(code: string): Promise<ExecResult> {
  const calls: { name: string; args: string }[] = [];
  const output: string[] = [];
  const push = (...a: unknown[]) => output.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
  const tools: Record<string, (args?: unknown) => unknown> = {};
  for (const t of dataTools) {
    tools[t.name] = (args?: unknown) => { calls.push({ name: t.name, args: args === undefined ? "" : JSON.stringify(args) }); return t.execute(); };
  }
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

function send(messages: Msg[], s: Stats, tools?: unknown[]): Promise<Msg> {
  s.charsSent += JSON.stringify(messages).length + (tools ? JSON.stringify(tools).length : 0);
  s.requests++;
  return chat(messages, tools);
}

function parseCode(tc: ToolCall): string {
  const a = tc.function.arguments ?? "";
  try { const p = JSON.parse(a); if (typeof p.code === "string") return p.code; } catch {}
  return a;
}

function resultText(exec: ExecResult): string {
  const lines = exec.output.map((l) => "console: " + l);
  lines.push(exec.ok ? "return: " + JSON.stringify(exec.value) : "error: " + exec.error);
  const text = lines.join("\n");
  return text.length > 2000 ? text.slice(0, 2000) + "\n...(输出过长已截断)" : text;
}

/** 回退时按真实语义模拟"如果 LLM 在场，每轮会发送什么"：每个 assistant 轮次是一次请求边界 */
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
async function runCodemode(s: Stats) {
  const messages: Msg[] = [{ role: "system", content: CODEMODE_SYSTEM }, { role: "user", content: TASK }];
  const attempts: { code: string; n: number; ok: boolean }[] = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    const resp = await send(messages, s, RUN_CODE_TOOL);
    if (!resp.tool_calls?.length) { messages.push({ role: "assistant", content: resp.content ?? "" }); return { messages, answer: resp.content ?? "", attempts }; }
    const tc = resp.tool_calls[0];
    const code = parseCode(tc);
    messages.push({ role: "assistant", content: resp.content, tool_calls: resp.tool_calls });
    const exec = await executeScript(code);
    attempts.push({ code, n: exec.calls.length, ok: exec.ok }); s.visibleCalls++;
    messages.push({ role: "tool", tool_call_id: tc.id, name: "run_code", content: resultText(exec) });
    if (!exec.ok) continue; // 脚本报错：错误作为 tool 结果回传，让模型修一轮
    const last = await send(messages, s);
    messages.push({ role: "assistant", content: last.content ?? "" });
    return { messages, answer: last.content ?? "", attempts, finalValue: exec.value };
  }
  throw new Error("脚本两次执行均失败");
}

// ---------- [3] naive 模式：3 个数据工具直接暴露给 LLM ----------
async function runNaive(s: Stats) {
  const messages: Msg[] = [{ role: "system", content: NAIVE_SYSTEM }, { role: "user", content: TASK }];
  const rounds: string[] = [];
  for (;;) {
    const forceFinal = s.visibleCalls >= 6;
    const resp = await send(messages, s, forceFinal ? undefined : NAIVE_TOOLS);
    if (!resp.tool_calls?.length || forceFinal) { messages.push({ role: "assistant", content: resp.content ?? "" }); return { messages, answer: resp.content ?? "", rounds }; }
    messages.push({ role: "assistant", content: resp.content, tool_calls: resp.tool_calls });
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
  const answer = "退货率最高的商品：商品B（退货率 2/6 ≈ 33.3%）。";
  messages.push({ role: "assistant", content: answer });
  synthChars(messages, s, NAIVE_TOOLS, true);
  return { messages, answer, rounds };
}

// ---------- 输出 ----------
function statsLine(s: Stats): string {
  return `进入 LLM 上下文: ${s.msgs} 条消息 / 累计发送 ${s.charsSent} 字符（含 tools 定义）/ 可见工具调用 ${s.visibleCalls} 次`;
}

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

function hit(t: string): boolean {
  return /B/.test(t) && (/33/.test(t) || /2\s*\/\s*6/.test(t));
}

function modeArg(): "codemode" | "naive" | "both" {
  const a = process.argv.find((x) => x.startsWith("--mode"));
  const v = a ? a.split("=")[1] ?? process.argv[process.argv.indexOf(a) + 1] : undefined;
  return v === "codemode" || v === "naive" ? v : "both";
}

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
  if (r1 && r2) {
    console.log(`\n[4] 对比: codemode: ${s1.msgs} msgs / ${s1.charsSent} chars | naive: ${s2.msgs} msgs / ${s2.charsSent} chars`);
    console.log(`    （M=进入 LLM 上下文的消息条数, C=全部请求累计发送字符${s1.fallback || s2.fallback ? "；fallback 时 C 为合成轨迹的逐请求发送模拟" : ""}）`);
  } else console.log(`\n[4] 单模式统计: ${(r1 ? s1 : s2).msgs} msgs / ${(r1 ? s1 : s2).charsSent} chars / 可见工具调用 ${(r1 ? s1 : s2).visibleCalls} 次`);
  console.log("\n[5] 正确答案: 商品B 2/6≈33.3%（A 1/10=10%、B 2/6≈33.3%、C 0/8=0%，按件数口径；若按'发生过退货的订单数'算 A 是 1/2 —— chapter5.md:381）");
  if (r1 && r2) {
    console.log(`    codemode 回答命中: ${hit(r1.answer) ? "✓" : "✗"} | naive 回答命中: ${hit(r2.answer) ? "✓" : "✗"} | 两模式答案一致: ${hit(r1.answer) && hit(r2.answer) ? "✓" : "✗"}`);
  }
  const probe = vm.runInNewContext("JSON.stringify([typeof process, typeof require, typeof fetch, typeof setTimeout, typeof WebAssembly])",
    vm.createContext({ tools: {}, console: { log: () => {} } })) as string;
  console.log("\n[6] node:vm 隔离面探测 [process, require, fetch, setTimeout, WebAssembly]: " + probe);
  console.log("    node:vm 与宿主共享 V8 堆、事件循环和文件系统，不是安全边界；本 demo 只演示上下文经济学。");
  if (apiError) console.log("    本次运行 LLM 调用失败，走规格回退路径: " + apiError);
  console.log("demo 完成");
}

main();
