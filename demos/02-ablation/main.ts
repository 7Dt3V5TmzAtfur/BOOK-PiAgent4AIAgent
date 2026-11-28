// agent-lab demo 02-ablation —— 复现实验 1-1「上下文的关键作用」（chapter1.md L176-192）
// 零依赖单文件 ESM；Node>=22.6 可直接跑 .ts（本机自查于 v26.4.0）。禁止 npm install。
// 运行模式：未设置 AGENT_LLM_API_KEY 时启用脚本模型（确定性回退，按书 L186-190 定性结论固定动作序列）。

const BASE_URL = process.env.AGENT_LLM_BASE_URL ?? "http://127.0.0.1:3065/v1";
const API_KEY = process.env.AGENT_LLM_API_KEY ?? "123456789";
const MODEL = process.env.AGENT_LLM_MODEL ?? "sn-deepseek-v4-1-flash-1017";
const USE_REAL = (process.env.AGENT_LLM_API_KEY ?? "") !== "";

const MAX_ROUNDS = 5; // 书 L182：每组最多运行五轮
const EXPECT_TOTAL = 9602895.73; // 书 L186
const EXPECT_AVG = 2400723.93;
const PER_USD: Record<string, number> = { USD: 1, EUR: 0.92, GBP: 0.79, JPY: 149.5 }; // 书 L208 固定汇率表

type Msg = { role: string; content: string | null; tool_calls?: TCall[]; reasoning_content?: string; tool_call_id?: string };
type TCall = { id: string; name: string; args: any };
interface RunResult { rounds: number; toolCalls: number; finalText: string | null; verdict: string; scriptMode: boolean; sawReasoning: boolean }

const SYS_WITH_TOOLS = "你是财务分析 Agent。换汇只能用 convert_currency 工具（禁止心算汇率），求和与平均只能用 calculate 工具；金额一律保留两位小数。";
const SYS_NO_TOOLS = "你是严谨的财务分析助手。"; // 书 L182：移除工具定义时 system 不提及工具
const USER_TASK = "汇总这家公司的季度收入：第一季度 2,500,000 美元，第二季度 2,100,000 欧元，第三季度 1,800,000 英镑，第四季度 380,000,000 日元。请通过换汇工具将各季度收入统一换算为美元，再用计算工具求年度总收入与季度平均收入，结果保留两位小数。";

const TOOLS: any[] = [
  { type: "function", function: { name: "convert_currency", description: "按固定汇率表把一笔金额换算为美元 USD，返回换算结果与所用反向汇率。", parameters: { type: "object", properties: { amount: { type: "number", description: "金额" }, from_currency: { type: "string", description: "原币种：USD/EUR/GBP/JPY" }, to_currency: { type: "string", description: "目标币种，仅支持 USD" } }, required: ["amount", "from_currency", "to_currency"] } } },
  { type: "function", function: { name: "calculate", description: "计算四则运算表达式（仅数字与 + - * / ( )），返回结果。", parameters: { type: "object", properties: { expression: { type: "string", description: "算式，如 1+2*3" } }, required: ["expression"] } } },
];

let degraded = false; // 真实 API 一旦失败，其后全部走脚本模型

// ---------- 工具实现（Harness 侧永远真实执行，消融只裁剪上下文） ----------
const round2 = (x: number) => Math.round(x * 100) / 100;
const round4 = (x: number) => Math.round(x * 10000) / 10000;

function convertCurrency(amount: number, from: string, to: string): string {
  const perUsd = PER_USD[from.toUpperCase()];
  if (perUsd === undefined) return JSON.stringify({ error: `unsupported from_currency: ${from}` });
  if (to.toUpperCase() !== "USD") return JSON.stringify({ error: `仅支持换算为 USD，收到 ${to}` });
  // 书 L208：0.92 → 反向汇率 1.087；2,100,000 EUR → 2,282,608.70 USD
  return `{"usd":${round2(amount / perUsd).toFixed(2)},"rate_used":${round4(1 / perUsd)}}`;
}

function calculate(expression: string): string {
  if (expression.length > 200 || !/^[0-9+\-*/().\s]+$/.test(expression)) return JSON.stringify({ error: "表达式只允许数字与 + - * / ( )" });
  try {
    const raw = new Function(`"use strict";return (${expression})`)() as number; // 字符集已被白名单限制
    if (typeof raw !== "number" || !Number.isFinite(raw)) return String(raw);
    return String(Math.round(raw * 1e10) / 1e10); // 消除浮点噪声
  } catch { return JSON.stringify({ error: "表达式无法求值" }); }
}

function execTool(name: string, args: any): string {
  if (name === "convert_currency") return convertCurrency(Number(args?.amount), String(args?.from_currency ?? ""), String(args?.to_currency ?? ""));
  if (name === "calculate") return calculate(String(args?.expression ?? ""));
  return JSON.stringify({ error: `unknown tool: ${name}` });
}

// ---------- 最小 /chat/completions 客户端 ----------
function safeParse(s: any): any { try { return typeof s === "string" ? JSON.parse(s) : (s ?? {}); } catch { return {}; } }

async function chat(messages: any[], tools: any[] | null): Promise<{ content: string | null; tool_calls: TCall[]; reasoning?: string }> {
  const body: any = { model: MODEL, messages, temperature: 0 };
  if (tools) body.tools = tools;
  const res = await fetch(`${BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 160)}`);
  const data: any = await res.json();
  const m = data?.choices?.[0]?.message ?? {};
  const tcs = Array.isArray(m.tool_calls) ? m.tool_calls : [];
  return {
    content: typeof m.content === "string" ? m.content : null,
    tool_calls: tcs.map((t: any) => ({ id: String(t.id ?? `call_${Math.random().toString(36).slice(2, 8)}`), name: String(t.function?.name ?? ""), args: safeParse(t.function?.arguments) })),
    reasoning: typeof m.reasoning_content === "string" && m.reasoning_content ? m.reasoning_content : undefined,
  };
}

// ---------- Harness 侧：按条件裁剪上下文（消融的唯一开关） ----------
function buildRequest(cond: string, history: Msg[]): { messages: Msg[]; tools: any[] | null } {
  const sys = cond === "no_tool_definitions" ? SYS_NO_TOOLS : SYS_WITH_TOOLS;
  const tools = cond === "no_tool_definitions" ? null : TOOLS;
  const convo = cond === "no_history_messages" ? [history[0]] : history.slice(); // ⑤ 只保留原始 user
  let out: Msg[] = [{ role: "system", content: sys }, ...convo];
  if (cond === "no_tool_results") out = out.map(m => (m.role === "tool" ? { ...m, content: "[结果已隐藏]" } : m)); // ③ 保留调用记录，隐藏返回内容
  if (cond === "no_history_reasoning") out = out.map(m => { // ④ 发下一轮前剥离 assistant.reasoning_content
    if (m.role !== "assistant") return m;
    const { reasoning_content, ...rest } = m;
    return rest as Msg;
  });
  return { messages: out, tools };
}

function serialize(msgs: Msg[]): any[] {
  return msgs.map(m => {
    if (m.role === "assistant") {
      const out: any = { role: "assistant", content: m.content };
      if (m.reasoning_content) out.reasoning_content = m.reasoning_content;
      if (m.tool_calls?.length) out.tool_calls = m.tool_calls.map(t => ({ id: t.id, type: "function", function: { name: t.name, arguments: JSON.stringify(t.args) } }));
      return out;
    }
    if (m.role === "tool") return { role: "tool", tool_call_id: m.tool_call_id, content: m.content };
    return { role: m.role, content: m.content };
  });
}

function reqDesc(cond: string, req: { messages: Msg[]; tools: any[] | null }): string {
  const toolsPart = req.tools ? "含tools" : "无tools";
  const histPart = cond === "no_history_messages" ? "仅原始user" : `历史${req.messages.length - 1}条`;
  const mark = cond === "no_tool_results" && req.messages.length > 2 ? "，工具结果=[结果已隐藏]" : cond === "no_history_reasoning" && req.messages.length > 2 ? "，reasoning已剥离" : "";
  return `(${toolsPart}; ${histPart}${mark}; 共${req.messages.length}条)`;
}

// ---------- 判定：从答案文本提取数字与期望值比对 ----------
// 正确：两个期望值都命中；错误：文本给出了「年度总量级」（≥1e6）的汇总数字但与期望不符；
// 未完成：没有最终文本、或从未给出汇总量级的结果（拒绝/如实声明无法完成/预算耗尽）。
// 精确回显的四个季度输入金额不算汇总尝试（如拒绝文本中复述「2,500,000 美元」）。
const QUARTER_INPUTS = [2500000, 2100000, 1800000, 380000000];
function judge(finalText: string | null): string {
  if (finalText === null || finalText.trim() === "") return "未完成";
  const nums = Array.from(finalText.matchAll(/-?\d[\d,]*(?:\.\d+)?/g)).map(m => Number(m[0].replace(/,/g, "")));
  const cands = nums.filter(n => n >= 1e6 && !QUARTER_INPUTS.includes(n));
  if (cands.length === 0) return "未完成";
  const hit = (v: number) => cands.some(n => Math.abs(n - v) <= 0.01);
  return hit(EXPECT_TOTAL) && hit(EXPECT_AVG) ? "正确" : "错误";
}

// ---------- 脚本模型：书 L186-190 定性结论的确定性复刻（离线回退） ----------
const CONVERT_ARGS = [
  { amount: 2100000, from_currency: "EUR", to_currency: "USD" },
  { amount: 1800000, from_currency: "GBP", to_currency: "USD" },
  { amount: 380000000, from_currency: "JPY", to_currency: "USD" },
]; // 书 L241-245 的三笔换汇参数

function scriptedDecision(cond: string, round: number, mk: (name: string, args: any) => TCall): { content: string | null; tool_calls: TCall[] } {
  if (cond === "no_tool_definitions") return { content: "当前请求未提供任何可用工具（tools 为空）：我无法调用换汇工具获取固定汇率，也无法用计算工具汇总，因此无法完成该任务。", tool_calls: [] };
  if (cond === "no_tool_results" || cond === "no_history_messages") return { content: null, tool_calls: CONVERT_ARGS.map(a => mk("convert_currency", a)) }; // 反复发起换汇直至预算耗尽
  if (round === 1) return { content: null, tool_calls: CONVERT_ARGS.map(a => mk("convert_currency", a)) }; // 基线第 1 轮：三笔换汇
  if (round === 2) return { content: null, tool_calls: [mk("calculate", { expression: "2500000+2282608.70+2278481.01+2541806.02" })] }; // 第 2 轮：求和
  return { content: "四个季度换算为美元后依次为 2,500,000.00、2,282,608.70、2,278,481.01、2,541,806.02，年度总收入 9,602,895.73 美元，季度平均收入 2,400,723.93 美元。", tool_calls: [] };
}

// ---------- 单条件运行：每组独立 messages，预算 ≤5 轮模型调用 ----------
async function runCondition(cond: string, log: (s: string) => void): Promise<RunResult> {
  const scriptMode = degraded || !USE_REAL;
  const history: Msg[] = [{ role: "user", content: USER_TASK }];
  let rounds = 0, toolCalls = 0, sawReasoning = false;
  let finalText: string | null = null;
  let idSeq = 0;
  const mk = (name: string, args: any): TCall => ({ id: `${name}_${idSeq++}`, name, args });

  for (let round = 1; round <= MAX_ROUNDS && finalText === null; round++) {
    const req = buildRequest(cond, history);
    log(`第${round}轮 请求 → ${reqDesc(cond, req)}`);
    rounds++;
    let resp: { content: string | null; tool_calls: TCall[]; reasoning?: string };
    if (scriptMode) resp = scriptedDecision(cond, round, mk);
    else {
      try { resp = await chat(serialize(req.messages), req.tools); }
      catch (e) {
        degraded = true;
        log(`[回退] API 调用失败：${(e as Error).message} —— 本组起改用脚本模型（确定性回退，输出见 [脚本模型] 前缀）`);
        resp = scriptedDecision(cond, round, mk);
      }
    }
    if (resp.reasoning) sawReasoning = true;
    const tag = scriptMode ? "[脚本模型] " : "";
    history.push({ role: "assistant", content: resp.content, tool_calls: resp.tool_calls.length ? resp.tool_calls : undefined, reasoning_content: resp.reasoning });
    if (resp.tool_calls.length === 0) {
      finalText = resp.content ?? "";
      log(`${tag}最终文本：${truncate(finalText, 80)}`);
      break;
    }
    log(`${tag}发起调用 ×${resp.tool_calls.length}: ` + resp.tool_calls.map(t => `${t.name}(${JSON.stringify(t.args)})`).join("; "));
    for (const tc of resp.tool_calls) {
      const result = execTool(tc.name, tc.args);
      toolCalls++;
      log(`  执行 ${tc.id} → ${cond === "no_tool_results" ? "[结果已隐藏]（真实结果仅写入内部历史，下一轮请求中被占位符替换）" : truncate(result, 70)}`);
      history.push({ role: "tool", tool_call_id: tc.id, content: result });
    }
  }
  if (cond === "no_history_reasoning" && !sawReasoning) log("[边界] 本服务未返回独立推理字段，本组与基线等价");
  if (finalText === null) log("[预算] 5 轮模型调用已耗尽，任务未完成");
  return { rounds, toolCalls, finalText, verdict: judge(finalText), scriptMode, sawReasoning };
}

function truncate(s: string, n: number): string { const t = s.replace(/\s+/g, " ").trim(); return t.length <= n ? t : t.slice(0, n) + "…"; }

const dispW = (s: string) => Array.from(s).reduce((w, ch) => w + (ch.charCodeAt(0) > 0x2e80 ? 2 : 1), 0); // CJK 按宽度 2 计
function pad(s: string, n: number): string { return s + " ".repeat(Math.max(1, n - dispW(s))); }

// ---------- 主流程 ----------
const CONDS: [string, string][] = [
  ["baseline", "完整基线：system+tools+user，保留全部历史（含推理信息）"],
  ["no_tool_definitions", "移除工具定义：请求不带 tools 字段，system 不提及工具（书 L182）"],
  ["no_tool_results", "移除工具结果：保留调用记录，回填 [结果已隐藏]（书 L182）"],
  ["no_history_reasoning", "移除历史推理：发下一轮前剥离 assistant.reasoning_content（书 L182）"],
  ["no_history_messages", "移除历史消息：每轮只发 system+tools+原始 user（书 L182）"],
];

const BOOK_REF: Record<string, string> = {
  baseline: "3 轮 4 次调用完成，9,602,895.73 / 2,400,723.93（L186）",
  no_tool_definitions: "0 次调用，告知缺少换汇工具（L188）",
  no_tool_results: "9 次调用，5 轮内仍未完成（L188）",
  no_history_reasoning: "与基线轮数相同，结果正确（L186）",
  no_history_messages: "累计 15 次调用，反复换汇耗尽预算（L188）",
};

const fmt = (v: number) => v.toLocaleString("en-US", { minimumFractionDigits: 2 });

async function main() {
  console.log("=== agent-lab · 02-ablation：复现实验 1-1「上下文的关键作用」（chapter1.md L176-192）===");
  console.log(`[1] 运行模式: ${USE_REAL && !degraded ? `真实 LLM（${BASE_URL} / ${MODEL}）` : "脚本模型 —— 未设置 AGENT_LLM_API_KEY，启用确定性回退（Harness 侧消息裁剪逻辑照常运行）"}`);
  console.log("[2] 任务与工具（书 L180/L208）");
  console.log(`    任务: ${truncate(USER_TASK, 120)}`);
  console.log("    工具: convert_currency(amount,from_currency,to_currency)，固定汇率表 1USD=0.92EUR/0.79GBP/149.5JPY；calculate(expression)，白名单 ^[0-9+\\-*/().\\s]+$");
  console.log(`    期望值: 年度总收入 ${fmt(EXPECT_TOTAL)} USD，季度平均 ${fmt(EXPECT_AVG)} USD（书 L186）`);
  const rows: { key: string; r: RunResult }[] = [];
  for (let i = 0; i < CONDS.length; i++) {
    const [key, desc] = CONDS[i];
    console.log(`\n[${3 + i}] 组${"①②③④⑤"[i]} ${key} —— ${desc}`);
    const r = await runCondition(key, s => console.log("    " + s));
    console.log(`    汇总: ${key} ｜ 轮数 ${r.rounds} ｜ 工具调用 ${r.toolCalls} ｜ 最终答案 ${r.finalText ? "有" : "无"} ｜ 「${truncate(r.finalText ?? "(无)", 80)}」 ｜ 判定: ${r.verdict}${r.scriptMode ? " ｜[脚本模型]" : ""}`);
    rows.push({ key, r });
  }
  console.log("\n[8] 五组对照汇总（实际运行 vs 书 L186-190/图1-3）");
  console.log("    " + pad("条件", 24) + pad("轮数", 6) + pad("调用", 6) + pad("判定", 9) + "书中参考行为");
  for (const { key, r } of rows) console.log("    " + pad(key, 24) + pad(String(r.rounds), 6) + pad(String(r.toolCalls), 6) + pad(r.verdict, 9) + BOOK_REF[key]);
  console.log("\n[9] 机制结论（书 L192）");
  console.log("    ① 工具定义提供可调用能力 —— 移除后模型 0 次工具调用，任务停在起点");
  console.log("    ② 工具结果提供环境事实 —— 隐藏返回内容后，模型知道查过什么、不知道查回了什么 → 反复重查，预算内无法推进");
  console.log("    ③ 历史消息保存任务进度 —— 每轮只发原始 user，已完成的工作进不了下一轮上下文，进度无法积累");
  console.log("    ④ 历史推理信息的价值取决于当前决策能否从其他记录恢复依据 —— 工具记录已保存换汇结果，剥离推理后本组不受影响");
  console.log("demo 完成");
}

main().catch(e => { console.error("[失败]", e); process.exit(1); });
