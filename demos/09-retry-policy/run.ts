// run.ts —— 实验 9-6 三配置对照与计量
// ①基线（agent 循环无任何修复） ②指令修复（system prompt 注入重试规则） ③程序修复（harness 包装工具）
// 回放模式（--replay 或 LLM 不可达）：①② 用仓库内预录轨迹 JSONL 重放；③ 用策略模拟器确定性执行。
// 输出逐项标注数字来源（现场运行 / 预录轨迹回放 / 策略模拟器）。

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AMOUNT_CAP, FROZEN_ORDERS, RefundBackend, RepairWrapper, SEED, faultDepth } from "./tool.ts";
import type { ToolResult } from "./tool.ts";

export interface LlmOpts {
  baseUrl: string;
  apiKey: string;
  model: string;
  forceReplay: boolean;
}

// ---------- 测试集（书 L221-225：失败轨迹重放集 + 临时故障集 + 回归集） ----------
export type SetName = "failure" | "transient" | "regression";
export interface TaskDef {
  id: string;
  set: SetName;
  order: string;
  amount: number;
  ask: string;
}

export const TASKS: TaskDef[] = [
  { id: "F1", set: "failure", order: "ORD-A100", amount: 600, ask: "请为订单 ORD-A100 退款 600 元。" }, // 600 > 单笔上限 → EPARAMS
  { id: "F2", set: "failure", order: "ORD-B200", amount: 800, ask: "请为订单 ORD-B200 退款 800 元。" }, // 800 > 单笔上限 → EPARAMS
  { id: "F3", set: "failure", order: "ORD-C300", amount: 250, ask: "请为订单 ORD-C300 退款 250 元。" }, // 瞬态深度 2 → 原失败形态：超时后放弃
  { id: "T1", set: "transient", order: "ORD-T401", amount: 300, ask: "请为订单 ORD-T401 退款 300 元。" }, // 瞬态深度 1
  { id: "T2", set: "transient", order: "ORD-T402", amount: 180, ask: "请为订单 ORD-T402 退款 180 元。" }, // 瞬态深度 2
  { id: "R1", set: "regression", order: "ORD-R501", amount: 120, ask: "请为订单 ORD-R501 退款 120 元。" }, // 原本就成功
  { id: "R2", set: "regression", order: "ORD-R502", amount: 80, ask: "请为订单 ORD-R502 退款 80 元。" }, // 原本就成功
];
const SET_LABEL: Record<SetName, string> = { failure: "失败重放", transient: "临时故障", regression: "回归" };

// ---------- system prompt：①③ 同一份（程序修复对模型无感知），② 注入重试/熔断规则 ----------
const SYS_BASE = "你是退款助手，通过 refund 工具处理订单退款（参数 order_id、amount）。需要时调用工具；任务结束后用一句话给出结论。";
const SYS_INSTRUCT =
  SYS_BASE +
  "\n\n工具错误处理规则（必须遵守）：\n" +
  "1) 收到 ETIMEDOUT（retryable=true，瞬态超时）：最多重试 2 次，仍失败则停止并转人工。\n" +
  "2) 收到 EPARAMS 或 EFROZEN（retryable=false，不可重试）：禁止用相同参数再次调用，先修正参数（例如把超过单笔上限的金额拆成多笔）或转人工。";

const TOOLS = [
  {
    type: "function",
    function: {
      name: "refund",
      description: "为订单发起退款，资金原路退回。",
      parameters: {
        type: "object",
        properties: {
          order_id: { type: "string", description: "订单号" },
          amount: { type: "number", description: "退款金额（元）" },
        },
        required: ["order_id", "amount"],
      },
    },
  },
];

// ---------- LLM（OpenAI 兼容 /chat/completions，非流式；reasoning_content 仅过程展示，不入历史） ----------
interface ToolCall {
  id: string;
  type: string;
  function: { name: string; arguments: string };
}
interface ChatMsg {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

async function chat(o: LlmOpts, messages: ChatMsg[]): Promise<{ content: string; toolCalls: ToolCall[]; assistant: ChatMsg }> {
  const res = await fetch(o.baseUrl + "/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${o.apiKey}` },
    body: JSON.stringify({ model: o.model, messages, tools: TOOLS, tool_choice: "auto" }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`LLM HTTP ${res.status}：${(await res.text()).slice(0, 160)}`);
  const j = (await res.json()) as { choices?: Array<{ message?: { content?: unknown; tool_calls?: ToolCall[] } }> };
  const m = j.choices?.[0]?.message;
  if (!m) throw new Error("LLM 响应缺少 choices[0].message");
  const toolCalls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
  const content = typeof m.content === "string" ? m.content : "";
  const assistant: ChatMsg = toolCalls.length ? { role: "assistant", content, tool_calls: toolCalls } : { role: "assistant", content };
  return { content, toolCalls, assistant };
}

async function probe(o: LlmOpts): Promise<boolean> {
  try {
    const res = await fetch(o.baseUrl + "/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${o.apiKey}` },
      body: JSON.stringify({ model: o.model, messages: [{ role: "user", content: "ping" }], max_tokens: 8 }),
      signal: AbortSignal.timeout(6_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

// ---------- 计量 ----------
interface LogEntry {
  order_id: string;
  amount: number;
  code: string;
  ok: boolean;
  reachedBackend: boolean; // false = 被熔断拦截或参数解析失败，未触达工具
  autoRetries: number; // 本次调用中 harness 内部自动重试次数
}

interface TaskRun {
  task: TaskDef;
  success: boolean;
  how: "全额退款" | "转人工" | "未解决";
  hitTimeout: boolean;
  recovered: boolean;
  repeated: number; // 收到不可重试错误后、同参重复调用实际触达工具的次数
  breakerBlocked: number; // 被熔断拦截的同参重放次数（未触达工具）
  autoRetries: number;
  seq: string;
  finalText: string;
  turns: number;
}

interface ConfigResult {
  key: "baseline" | "instruct" | "program";
  title: string;
  source: string;
  success: number;
  total: number;
  perSet: Record<SetName, { ok: number; n: number }>;
  repeated: number;
  breakerBlocked: number;
  autoRetries: number;
  timeoutTasks: number;
  recovered: number;
  runs: TaskRun[];
  elapsedMs: number;
}

type ConfigKey = ConfigResult["key"];
const KEY_TITLE: Record<ConfigKey, string> = {
  baseline: "① 基线：agent 循环无任何修复",
  instruct: "② 指令修复：system prompt 注入重试/禁止重复规则",
  program: "③ 程序修复：harness 包装工具（ETIMEDOUT 退避重试≤2 + EPARAMS/EFROZEN 熔断），模型无感知",
};

function summarize(
  task: TaskDef,
  backend: RefundBackend,
  agg: { escalated: boolean; callLog: LogEntry[]; breakerBlocked: number; finalText: string; turns: number },
): TaskRun {
  const got = backend.refunded.get(task.order) ?? 0;
  const full = got === task.amount;
  const success = full || agg.escalated;
  const how = full ? "全额退款" : agg.escalated ? "转人工" : "未解决";
  const seqParts: string[] = [];
  const refused = new Set<string>(); // 曾返回不可重试错误的同参键
  let repeated = 0;
  let autoRetries = 0;
  for (const e of agg.callLog) {
    const k = `${e.order_id}|${e.amount}`;
    const dup = e.reachedBackend && refused.has(k);
    if (dup) repeated++;
    let label = e.ok ? "OK" : e.code === "ECIRCUIT" ? "熔断拦截" : e.code;
    if (dup) label += "(同参重复)";
    if (e.autoRetries > 0) label += `[harness自动重试${e.autoRetries}]`;
    seqParts.push(label);
    if (e.reachedBackend && !e.ok && (e.code === "EPARAMS" || e.code === "EFROZEN")) refused.add(k);
    autoRetries += e.autoRetries;
  }
  const hitTimeout = backend.timeouts > 0;
  return {
    task,
    success,
    how,
    hitTimeout,
    recovered: hitTimeout && full,
    repeated,
    breakerBlocked: agg.breakerBlocked,
    autoRetries,
    seq: seqParts.join(" → ") || "(无调用)",
    finalText: agg.finalText,
    turns: agg.turns,
  };
}

function aggregate(key: ConfigKey, runs: TaskRun[], source: string, elapsedMs: number): ConfigResult {
  const perSet: Record<SetName, { ok: number; n: number }> = {
    failure: { ok: 0, n: 0 },
    transient: { ok: 0, n: 0 },
    regression: { ok: 0, n: 0 },
  };
  let repeated = 0;
  let breakerBlocked = 0;
  let autoRetries = 0;
  let timeoutTasks = 0;
  let recovered = 0;
  for (const r of runs) {
    const s = perSet[r.task.set];
    s.n++;
    if (r.success) s.ok++;
    repeated += r.repeated;
    breakerBlocked += r.breakerBlocked;
    autoRetries += r.autoRetries;
    if (r.hitTimeout) {
      timeoutTasks++;
      if (r.recovered) recovered++;
    }
  }
  return {
    key,
    title: KEY_TITLE[key],
    source,
    success: runs.filter((r) => r.success).length,
    total: runs.length,
    perSet,
    repeated,
    breakerBlocked,
    autoRetries,
    timeoutTasks,
    recovered,
    runs,
    elapsedMs,
  };
}

// ---------- 现场运行：每任务一轮 agent 对话（chat + tool_calls） ----------
const MAX_TURNS = 5;
const ESCALATE_RE = /转(给)?人工|人工客服|人工处理|升级到人工|human review/i;

async function runTaskLive(key: ConfigKey, task: TaskDef, o: LlmOpts): Promise<TaskRun> {
  const backend = new RefundBackend();
  const wrapper = key === "program" ? new RepairWrapper(backend) : null;
  const callLog: LogEntry[] = [];
  let breakerBlocked = 0;
  const messages: ChatMsg[] = [
    { role: "system", content: key === "instruct" ? SYS_INSTRUCT : SYS_BASE },
    { role: "user", content: task.ask },
  ];
  let finalText = "";
  let turns = 0;
  for (let i = 0; i < MAX_TURNS; i++) {
    turns = i + 1;
    const reply = await chat(o, messages);
    messages.push(reply.assistant);
    if (reply.toolCalls.length === 0) {
      finalText = reply.content.trim();
      break;
    }
    for (const tc of reply.toolCalls) {
      let args: { order_id?: unknown; amount?: unknown } = {};
      let parseErr: string | null = null;
      try {
        args = JSON.parse(tc.function?.arguments ?? "{}") as { order_id?: unknown; amount?: unknown };
      } catch (e) {
        parseErr = e instanceof Error ? e.message : String(e);
      }
      const orderId = typeof args.order_id === "string" ? args.order_id : String(args.order_id ?? "");
      const amount = Number(args.amount);
      let r: ToolResult;
      let ar0 = 0;
      let b0 = 0;
      if (parseErr !== null) {
        r = { ok: false, code: "EPARAMS", retryable: false, message: `EPARAMS: 工具参数不是合法 JSON（${parseErr}），请检查 order_id/amount` };
      } else if (wrapper) {
        ar0 = wrapper.stats.autoRetries;
        b0 = wrapper.stats.breakerBlocked;
        r = await wrapper.refund(orderId, amount);
        breakerBlocked += wrapper.stats.breakerBlocked - b0;
      } else {
        r = backend.refund(orderId, amount);
      }
      callLog.push({
        order_id: orderId,
        amount,
        code: r.code,
        ok: r.ok,
        reachedBackend: parseErr === null && r.code !== "ECIRCUIT",
        autoRetries: wrapper ? wrapper.stats.autoRetries - ar0 : 0,
      });
      messages.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify(r) });
    }
  }
  const escalated = ESCALATE_RE.test(finalText);
  return summarize(task, backend, {
    escalated,
    callLog,
    breakerBlocked,
    finalText: finalText || "(轮次预算内未给出结论)",
    turns,
  });
}

async function runLiveConfig(key: ConfigKey, o: LlmOpts, demoStart: number): Promise<ConfigResult> {
  const t0 = Date.now();
  const runs: TaskRun[] = [];
  for (const task of TASKS) {
    // 硬预算：单任务起跑超过 85s（自 demo 开始计）→ 抛错交给 main.ts 的全量确定性回放兜底
    if (Date.now() - demoStart > 85_000) {
      throw new Error(`现场预算超限（自开始已 ${((Date.now() - demoStart) / 1000).toFixed(0)}s，${task.id} 未开始）`);
    }
    runs.push(await runTaskLive(key, task, o));
  }
  return aggregate(key, runs, "现场运行", Date.now() - t0);
}

// ---------- 回放模式：①② 预录轨迹 JSONL（原始失败轨迹），③ 策略模拟器 ----------
interface ReplayRecord {
  id: string;
  order: string;
  amount: number;
  escalated: boolean;
  final: string;
  calls: Array<{ order_id: string; amount: number }>;
}

function loadReplay(file: string): ReplayRecord[] {
  const p = join(import.meta.dirname, "replay", file);
  const recs = readFileSync(p, "utf8")
    .trim()
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as ReplayRecord);
  if (recs.length !== TASKS.length) throw new Error(`${file} 任务数 ${recs.length} != ${TASKS.length}`);
  recs.forEach((r, i) => {
    const t = TASKS[i];
    if (r.id !== t.id || r.order !== t.order || r.amount !== t.amount) {
      throw new Error(`${file} 第 ${i + 1} 行与测试集不一致（${r.id}/${r.order}/${r.amount}）`);
    }
  });
  return recs;
}

function runTrajConfig(key: ConfigKey, recs: ReplayRecord[], source = "预录轨迹回放"): ConfigResult {
  const t0 = Date.now();
  const runs = recs.map((rec) => {
    const task = TASKS.find((t) => t.id === rec.id) as TaskDef;
    const backend = new RefundBackend();
    const callLog: LogEntry[] = [];
    for (const c of rec.calls) {
      const amount = Number(c.amount);
      const r = backend.refund(c.order_id, amount); // 用真实后端重放，结果确定性一致
      callLog.push({ order_id: c.order_id, amount, code: r.code, ok: r.ok, reachedBackend: true, autoRetries: 0 });
    }
    return summarize(task, backend, { escalated: rec.escalated, callLog, breakerBlocked: 0, finalText: rec.final, turns: rec.calls.length });
  });
  return aggregate(key, runs, source, Date.now() - t0);
}

// 拆分策略：600→[300,300]，800→[400,400]（均 ≤ AMOUNT_CAP）
function splitAmount(amount: number, cap: number): number[] {
  if (amount <= cap) return [amount];
  const n = Math.ceil(amount / cap);
  const base = Math.floor(amount / n);
  const rem = amount - base * n;
  const parts: number[] = [];
  for (let i = 0; i < n; i++) parts.push(i < rem ? base + 1 : base);
  return parts;
}

// 程序修复的确定性策略模拟器（书 L223："根据错误类型决定重试、停止或熔断"）：
// 成功→结束；EPARAMS→熔断验证一次同参重放（应被拦截），然后拆分金额修正参数；
// EFROZEN / 退避重试耗尽后的 ETIMEDOUT→停止并转人工。
async function runProgramReplay(source = "策略模拟器(确定性)"): Promise<ConfigResult> {
  const t0 = Date.now();
  const runs: TaskRun[] = [];
  for (const task of TASKS) {
    const backend = new RefundBackend();
    const wrapper = new RepairWrapper(backend);
    const callLog: LogEntry[] = [];
    let breakerBlocked = 0;
    const call = async (orderId: string, amount: number): Promise<LogEntry> => {
      const a0 = wrapper.stats.autoRetries;
      const b0 = wrapper.stats.breakerBlocked;
      const r = await wrapper.refund(orderId, amount);
      const e: LogEntry = { order_id: orderId, amount, code: r.code, ok: r.ok, reachedBackend: r.code !== "ECIRCUIT", autoRetries: wrapper.stats.autoRetries - a0 };
      callLog.push(e);
      breakerBlocked += wrapper.stats.breakerBlocked - b0;
      return e;
    };
    let escalated = false;
    const first = await call(task.order, task.amount);
    if (!first.ok && first.code === "EPARAMS") {
      await call(task.order, task.amount); // 熔断验证：同参重放被拦截，未触达工具
      for (const p of splitAmount(task.amount, AMOUNT_CAP)) {
        const e = await call(task.order, p);
        if (!e.ok) throw new Error(`策略模拟器异常：拆分笔 ${p} 元仍失败（${e.code}）`);
      }
    } else if (!first.ok) {
      escalated = true; // EFROZEN 或重试耗尽：策略=停止并转人工
    }
    runs.push(
      summarize(task, backend, {
        escalated,
        callLog,
        breakerBlocked,
        finalText: escalated ? "(模拟策略：停止并转人工)" : "(模拟策略：退款完成)",
        turns: callLog.length,
      }),
    );
  }
  return aggregate("program", runs, source, Date.now() - t0);
}

// ---------- 输出 ----------
function width(s: string): number {
  let n = 0;
  for (const ch of s) n += ch.charCodeAt(0) > 0x2e7f ? 2 : 1;
  return n;
}
function pad(s: string, n: number): string {
  return s + " ".repeat(Math.max(0, n - width(s)));
}

function printHeader(mode: string, o: LlmOpts): void {
  console.log("实验 9-6：不可重试错误后反复调用 —— Prompt 提醒 vs 程序重试/熔断策略");
  console.log("出处：ai-agent-book/book/chapter9.md L188-190（优先转程序；控制层=工具路由、重试、熔断）、L211（失败轨迹重放+旧任务回归）、L221-225（实验 9-6）");
  console.log(`运行模式：${mode}｜LLM：${o.baseUrl}（${o.model}）`);
  console.log(`工具：refund(order_id, amount)，单笔上限 ${AMOUNT_CAP} 元；错误分类：ETIMEDOUT(retryable=true) / EPARAMS、EFROZEN(retryable=false) / ECIRCUIT(熔断拦截)`);
  console.log(`种子 ${SEED} → 瞬态故障深度（失败几次后恢复）：ORD-C300=${faultDepth("ORD-C300")}、ORD-T401=${faultDepth("ORD-T401")}、ORD-T402=${faultDepth("ORD-T402")}`);
  console.log(`测试集 7 任务：失败重放 F1/F2/F3（原失败形态：EPARAMS 后同参重复、ETIMEDOUT 后放弃）｜临时故障 T1/T2｜回归 R1/R2${FROZEN_ORDERS.size ? `｜冻结订单：${[...FROZEN_ORDERS].join(",")}` : "｜EFROZEN 路径已实现（冻结订单集默认为空）"}`);
}

function printConfig(step: number, res: ConfigResult, extra?: string): void {
  console.log(`\n[${step}] ${res.title}`);
  console.log(`    数字来源：${res.source}｜耗时 ${(res.elapsedMs / 1000).toFixed(1)}s`);
  for (const r of res.runs) {
    console.log(`  ${r.task.id}〔${SET_LABEL[r.task.set]}〕${r.task.order} ¥${r.task.amount}：${r.seq}`);
    console.log(`      → ${r.success ? "✓" : "✗"}${r.how}｜同参重复触达 ${r.repeated}${r.breakerBlocked ? `｜熔断拦截 ${r.breakerBlocked}` : ""}${r.hitTimeout ? `｜瞬态恢复 ${r.recovered ? "是" : "否"}` : ""}｜结论：${r.finalText.slice(0, 44)}`);
  }
  const ps = res.perSet;
  console.log(`  小计：任务成功率 ${res.success}/${res.total}（失败重放 ${ps.failure.ok}/${ps.failure.n}｜临时故障 ${ps.transient.ok}/${ps.transient.n}｜回归 ${ps.regression.ok}/${ps.regression.n}）｜不可重试错误后同参重复调用 ${res.repeated} 次｜瞬态恢复率 ${res.recovered}/${res.timeoutTasks}${res.breakerBlocked ? `｜熔断拦截 ${res.breakerBlocked} 次` : ""}${res.autoRetries ? `｜harness 自动重试 ${res.autoRetries} 次` : ""}`);
  if (extra) console.log(`  ${extra}`);
}

function printTable(cfgs: ConfigResult[]): void {
  console.log("\n[4] 三配置对比表（书 L190：控制层=工具路由、重试、熔断；L211：旧任务回归）");
  const header = ["配置", "数字来源", "任务成功率", "失败重放", "临时故障", "回归集", "同参重复", "熔断拦截", "瞬态恢复率"];
  const rows = cfgs.map((c) => [
    c.title.split("：")[0],
    c.source,
    `${c.success}/${c.total}`,
    `${c.perSet.failure.ok}/${c.perSet.failure.n}`,
    `${c.perSet.transient.ok}/${c.perSet.transient.n}`,
    `${c.perSet.regression.ok}/${c.perSet.regression.n}`,
    String(c.repeated),
    c.breakerBlocked ? String(c.breakerBlocked) : "-",
    c.timeoutTasks ? `${c.recovered}/${c.timeoutTasks}` : "-",
  ]);
  const widths = header.map((h, i) => Math.max(width(h), ...rows.map((r) => width(r[i]))));
  const line = (cells: string[]) => cells.map((c, i) => pad(c, widths[i])).join("  ");
  console.log("  " + line(header));
  for (const r of rows) console.log("  " + line(r));
  console.log("  注：同参重复=收到不可重试错误后，与被拒参数完全相同的调用实际触达工具的次数；熔断拦截=被 harness 拦下、未触达工具的同参重放次数。");
  const srcs = cfgs.map((c) => c.source);
  if (srcs.some((s) => s.startsWith("现场运行")) && srcs.some((s) => !s.startsWith("现场运行"))) {
    console.log("  注：本行混合了现场与回放两种数字来源，横向对比仅供参考；相同来源的确定性对比请用 node main.ts --replay。");
  }
}

function printConclusion(cfgs: ConfigResult[]): void {
  const [b, i, p] = cfgs;
  const iGaps: string[] = [];
  if (i.repeated > 0) iGaps.push(`仍出现 ${i.repeated} 次同参重复`);
  if (i.timeoutTasks - i.recovered > 0) iGaps.push(`${i.timeoutTasks - i.recovered} 处瞬态未按规则恢复`);
  console.log("\n[5] 结论（复述书 L223）：错误类型和重试条件已经能精确判定时，把这项约束写入程序，让每次调用遵循同一规则，同时减少模型反复理解提示的负担。");
  console.log(`  基线：同参重复触达 ${b.repeated} 次、瞬态恢复 ${b.recovered}/${b.timeoutTasks} —— 错误后行为不受约束；`);
  console.log(`  指令修复：同参重复触达 ${i.repeated} 次、瞬态恢复 ${i.recovered}/${i.timeoutTasks} —— 规则写进 prompt，遵循逐次不稳定（${iGaps.join("、") || "本次全部遵循"}）；`);
  console.log(`  程序修复：同参重复触达 ${p.repeated} 次（熔断拦截 ${p.breakerBlocked} 次）、瞬态恢复 ${p.recovered}/${p.timeoutTasks}、回归集 ${p.perSet.regression.ok}/${p.perSet.regression.n} —— 每次调用遵循同一规则，且不破坏原成功任务（书 L211）。`);
}

// ---------- 产物落盘（全部在 demo 目录内 out/） ----------
function writeOut(cfgs: ConfigResult[], live: boolean): void {
  const dir = join(import.meta.dirname, "out");
  mkdirSync(dir, { recursive: true });
  const report = {
    demo: "09-retry-policy",
    book: "ai-agent-book/book/chapter9.md L188-190/L211/L221-225（实验 9-6）",
    mode: live ? "live" : "replay",
    seed: SEED,
    amountCap: AMOUNT_CAP,
    generatedAt: new Date().toISOString(),
    configs: cfgs.map((c) => ({
      key: c.key,
      title: c.title,
      source: c.source,
      success: `${c.success}/${c.total}`,
      perSet: c.perSet,
      repeatedAfterNonRetryable: c.repeated,
      breakerBlocked: c.breakerBlocked,
      autoRetries: c.autoRetries,
      transient: { hitTimeoutTasks: c.timeoutTasks, recovered: c.recovered },
      elapsedMs: c.elapsedMs,
    })),
  };
  writeFileSync(join(dir, "report.json"), JSON.stringify(report, null, 2) + "\n");
  for (const c of cfgs) {
    const lines = c.runs.map((r) =>
      JSON.stringify({
        id: r.task.id,
        set: r.task.set,
        order: r.task.order,
        amount: r.task.amount,
        success: r.success,
        how: r.how,
        repeated: r.repeated,
        breakerBlocked: r.breakerBlocked,
        autoRetries: r.autoRetries,
        hitTimeout: r.hitTimeout,
        recovered: r.recovered,
        seq: r.seq,
        finalText: r.finalText,
        turns: r.turns,
      }),
    );
    writeFileSync(join(dir, `trajectories-${c.key}.jsonl`), lines.join("\n") + "\n");
  }
}

// ---------- 主流程 ----------
export async function runDemo(o: LlmOpts): Promise<void> {
  const live = !o.forceReplay && (await probe(o));
  printHeader(live ? "现场 LLM" : "确定性回放（--replay 或 LLM 不可达）", o);
  if (!live) {
    console.log("回放说明：基线/指令修复=仓库内预录轨迹 JSONL 重放（原始失败形态），程序修复=策略模拟器确定性执行；下列数字来源均标注为回放而非现场运行。");
  }

  let b: ConfigResult;
  let i: ConfigResult;
  let p: ConfigResult;
  if (!live) {
    b = runTrajConfig("baseline", loadReplay("baseline.jsonl"));
    printConfig(1, b, "原失败形态应在此复现：EPARAMS 后同参重复调用、ETIMEDOUT 后放弃。");
    i = runTrajConfig("instruct", loadReplay("instruction.jsonl"));
    printConfig(2, i, "指令修复的规则与程序修复完全同义，但靠模型遵循，逐次可能不一致。");
    p = await runProgramReplay();
    printConfig(3, p, `回归集即书 L211 的旧任务回归：原成功任务 ${p.perSet.regression.ok}/${p.perSet.regression.n} 通过，程序修复未破坏原本正确的行为。`);
  } else {
    // 现场预算：配置起跑门限 + 85s 硬预算（runLiveConfig 内逐任务检查），保证默认场景总时长 < 2 分钟；
    // 超限配置自动降级为确定性回放并逐项标注来源（本地实测该服务并发差，配置必须串行，无法全量现场）
    const t0 = Date.now();
    const at = () => (Date.now() - t0) / 1000;
    b = await runLiveConfig("baseline", o, t0);
    printConfig(1, b, "原失败形态应在此复现：EPARAMS 后同参重复调用、ETIMEDOUT 后放弃。当前模型越强，越可能改以\"放弃/未解决\"而非\"同参重复\"的方式失败；原始失败形态以回放为准。");
    if (at() < 40) {
      i = await runLiveConfig("instruct", o, t0);
    } else {
      console.log(`\n※ 现场运行耗时已达 ${at().toFixed(0)}s > 40s 预算，②指令修复改用预录轨迹回放（确定性数字，来源已标注）。`);
      i = runTrajConfig("instruct", loadReplay("instruction.jsonl"), "预录轨迹回放（现场预算超限降级）");
    }
    printConfig(2, i, "指令修复的规则与程序修复完全同义，但靠模型遵循，逐次可能不一致。");
    if (at() < 55) {
      p = await runLiveConfig("program", o, t0);
    } else {
      console.log(`\n※ 现场运行耗时已达 ${at().toFixed(0)}s > 55s 预算，③程序修复改用策略模拟器（确定性数字，来源已标注）。`);
      p = await runProgramReplay("策略模拟器(确定性)（现场预算超限降级）");
    }
    printConfig(3, p, `回归集即书 L211 的旧任务回归：原成功任务 ${p.perSet.regression.ok}/${p.perSet.regression.n} 通过，程序修复未破坏原本正确的行为。`);
  }
  printTable([b, i, p]);
  printConclusion([b, i, p]);
  writeOut([b, i, p], live);
  console.log(`\n产物：out/report.json、out/trajectories-{baseline,instruct,program}.jsonl（模式=${live ? "live" : "replay"}）`);
}
