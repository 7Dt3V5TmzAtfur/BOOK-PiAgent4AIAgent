// 05-error-recovery —— 故障分层恢复状态机：三段证据、调用指纹、退避与重入终止
// 单文件 / 无 LLM / 无随机 / 无真实定时器：虚拟时钟 Clock{now, advance(ms)}，退避用固定序列
// 书出处：ai-agent-book/book/chapter5.md §故障与错误恢复 L165-228
import { createHash } from "node:crypto";

// ---------- 虚拟时钟：只推进逻辑时间，绝不用 setTimeout ----------
class Clock {
  now = 0; // 逻辑毫秒
  advance(ms: number): void { this.now += ms; }
}
const clock = new Clock();
const ts = (): string => `t+${clock.now}ms`;

// ---------- 三段证据台账（书 L169："请求已发出""远端已确认""结果已保存"分开记录） ----------
type Field = "requestSent" | "remoteAcked" | "resultSaved";
type Entry = Record<Field, number | null>;
class Ledger {
  #ops = new Map<string, Entry>();
  private op(id: string): Entry {
    let e = this.#ops.get(id);
    if (!e) {
      e = { requestSent: null, remoteAcked: null, resultSaved: null };
      this.#ops.set(id, e);
    }
    return e;
  }
  mark(id: string, f: Field): void { this.op(id)[f] = clock.now; }
  render(id: string): string {
    const e = this.op(id);
    const f = (t: number | null): string => (t === null ? "✗" : `✓@t+${t}ms`);
    return `requestSent ${f(e.requestSent)} | remoteAcked ${f(e.remoteAcked)} | resultSaved ${f(e.resultSaved)}`;
  }
}

// ---------- 任务级 Harness：路径失败计数 + 全局预算 + 指纹闸门（书 L184、L226） ----------
const PATH_THRESHOLD = 3; // 单条恢复路径失败计数阈值（书 L226：每条恢复路径都需要上限）
const GLOBAL_BUDGET = 5; // 任务级全局预算：约束整个任务的恢复消耗（书 L184）
const DEPTH_LIMIT = 1; // 恢复嵌套深度上限（书 L228：重入标记与递归深度限制）
const BACKOFF_SEQ = [1000, 2000, 4000]; // 固定指数退避序列（demo 无随机抖动）

interface CaseResult {
  id: string; layer: string; action: string; pathFail: string; budget: string; outcome: string; used: number;
  checks: Array<[string, boolean]>;
}

class Harness {
  ledger = new Ledger();
  timeline: string[] = [];
  globalUsed = 0;
  pathFails = 0;
  submits = 0;
  #fpFails = new Map<string, number>();

  log(tag: string, msg: string): void { this.timeline.push(`[${ts()}][${tag}] ${msg}`); }
  spend(units: number, what: string): string {
    this.globalUsed += units;
    return `全局预算 ${this.globalUsed}/${GLOBAL_BUDGET}（${what}）`;
  }
  /** 调用指纹 = sha256(工具名 + 键排序后的参数 JSON)[:12]（书 L184："工具名＋规范化参数"） */
  static fingerprint(tool: string, args: Record<string, unknown>): string {
    const canon: Record<string, unknown> = {};
    for (const k of Object.keys(args).sort()) canon[k] = args[k];
    return createHash("sha256").update(tool + JSON.stringify(canon)).digest("hex").slice(0, 12);
  }
  /** 指纹闸门：同一指纹即将第 N 次失败且 N 达阈值 → 拦截。书 L184 提醒相同调用也可能是合理轮询，
   *  还需看等待条件/外部状态/时长；demo 以失败计数为主判据，判定理由在案例内打印。 */
  gate(tool: string, args: Record<string, unknown>): { allowed: boolean; fp: string; prior: number } {
    const fp = Harness.fingerprint(tool, args);
    const prior = this.#fpFails.get(fp) ?? 0;
    return { allowed: prior + 1 < PATH_THRESHOLD, fp, prior };
  }
  recordFail(fp: string): void { this.pathFails += 1; this.#fpFails.set(fp, (this.#fpFails.get(fp) ?? 0) + 1); }
  clearFails(): void { this.pathFails = 0; } // 恢复成功 → 连续失败计数清零
  flush(): void { for (const l of this.timeline) console.log("  " + l); }
}

// ---------- C1 API 层：429 限流，指数退避被服务端 Retry-After 覆盖（书 L175/L192） ----------
function caseC1(): CaseResult {
  const h = new Harness();
  h.log("API", `场景：fakeApi POST /v1/tasks {title:"整理周报"}（故障注入：首次 429）`);
  h.ledger.mark("create_task", "requestSent");
  h.log("API", `submit → requestSent ✓ @${ts()}`);
  clock.advance(3);
  h.ledger.mark("create_task", "remoteAcked");
  const hintMs = 2000; // 服务端 Retry-After: 2s
  h.log("API", `429 rate_limited（Retry-After: ${hintMs / 1000}s）→ 远端已应答但拒绝，resultSaved ✗`);
  h.recordFail("api-429");
  const planned = BACKOFF_SEQ[0]; // 指数退避第 1 档 1000ms
  const actual = Math.max(planned, hintMs); // 遵循服务端等待提示覆盖（书 L192）
  h.log("API", `恢复：指数退避 ${planned}ms(attempt=1) → 读到服务端提示 → 覆盖为 backoff(${actual}ms, server Retry-After)`);
  h.log("API", h.spend(1, "退避重试"));
  clock.advance(actual);
  h.ledger.mark("create_task", "resultSaved");
  h.clearFails();
  h.log("API", `retry #1 ok → 200 {task:"t-88"} → resultSaved ✓（第 2 次调用成功，路径失败计数清零）`);
  h.log("台账", `op=create_task: ${h.ledger.render("create_task")}`);
  h.flush();
  return {
    id: "C1", layer: "API层", action: "指数退避 → 服务端 Retry-After 覆盖 → 重试", pathFail: "0（成功清零）",
    budget: `1/${GLOBAL_BUDGET}`, outcome: "成功", used: h.globalUsed,
    checks: [["C1 两次调用内成功，且实际退避遵守 Retry-After（2000ms 覆盖 1000ms）", actual === hintMs && hintMs > planned]],
  };
}

// ---------- C2 工具层：参数错误 → 结构化诊断进上下文 → 按诊断修正（书 L176/L198） ----------
function caseC2(): CaseResult {
  const h = new Harness();
  h.log("工具", "场景：search_flights({}) —— 漏传必填参数（故障注入：结构化诊断）");
  h.ledger.mark("sf#1", "requestSent");
  clock.advance(5);
  h.ledger.mark("sf#1", "remoteAcked");
  const diag = { error: "invalid_params", tool: "search_flights", missing: ["city"], allowed: ["北京", "上海"] };
  h.log("工具", `执行 → 结构化诊断 ${JSON.stringify(diag)}（书 L198：返回出错字段及允许的取值）`);
  h.recordFail(Harness.fingerprint("search_flights", {}));
  h.log("工具", "诊断作为结构化结果进上下文 → 恢复动作：按诊断修正参数");
  h.log("工具", `city 取自任务事实 {city:"上海"}（含义确定 → 程序补全并记录；取值不明确时应交模型重新生成）`);
  h.log("工具", h.spend(1, "修正参数重试"));
  const args2 = { city: "上海" };
  h.ledger.mark("sf#2", "requestSent");
  clock.advance(4);
  h.ledger.mark("sf#2", "remoteAcked");
  h.ledger.mark("sf#2", "resultSaved");
  h.clearFails();
  h.log("工具", `search_flights(${JSON.stringify(args2)}) → ok，2 条航班 → resultSaved ✓（路径失败计数清零）`);
  h.log("台账", `op=sf#1: ${h.ledger.render("sf#1")}`);
  h.log("台账", `op=sf#2: ${h.ledger.render("sf#2")}`);
  h.flush();
  return {
    id: "C2", layer: "工具层", action: "读结构化诊断 → 补必填参数重试", pathFail: "0（成功清零）",
    budget: `1/${GLOBAL_BUDGET}`, outcome: "成功", used: h.globalUsed,
    checks: [["C2 第二次调用带 city=\"上海\"（诊断 missing=[\"city\"] 被补上）", args2.city === "上海" && diag.missing[0] === "city"]],
  };
}

// ---------- C3 上下文层：断线在提交后 → 先查执行记录，恢复真实结果不重提交（书 L177/L188） ----------
function caseC3(): CaseResult {
  const h = new Harness();
  h.log("上下文", `场景：submit_remote("整理索引") —— 断线发生在提交之后（故障注入：ConnectionReset）`);
  h.submits += 1;
  h.ledger.mark("job-9", "requestSent");
  h.log("上下文", `submit_remote → requestSent ✓ @${ts()}`);
  clock.advance(40);
  h.ledger.mark("job-9", "remoteAcked");
  h.log("上下文", `远端接单 {job:"job-9"} → remoteAcked ✓ @${ts()}`);
  clock.advance(2);
  h.recordFail("conn-reset");
  h.log("上下文", `✗ ConnectionReset —— 结果未及保存 → resultSaved ✗；台账: ${h.ledger.render("job-9")}`);
  h.log("上下文", "恢复第一问：上一步留下了什么证据？→ 有任务标识 job-9 且 remoteAcked ✓（书 L169）");
  h.log("上下文", "恢复动作：先查执行记录 GET /status/job-9 —— 不盲目重新提交（书 L188）");
  h.log("上下文", h.spend(1, "状态查询"));
  clock.advance(18);
  const status = { state: "completed", result: "索引整理完成：412 条" };
  h.ledger.mark("job-9", "resultSaved");
  h.clearFails();
  h.log("上下文", `/status/job-9 → ${JSON.stringify(status)} → 恢复已保存的真实结果，resultSaved ✓`);
  const noResubmit = h.submits === 1 && h.timeline.some((l) => l.includes("GET /status/job-9"));
  h.log("上下文", `✔ submit 次数=${h.submits}（无第二次提交——下游据此区分"正在恢复"与"已失败"，书 L196）`);
  h.log("台账", `op=job-9: ${h.ledger.render("job-9")}`);
  h.flush();
  return {
    id: "C3", layer: "上下文层", action: "先查执行记录 → 恢复真实结果（不重提交）", pathFail: "0（成功清零）",
    budget: `1/${GLOBAL_BUDGET}`, outcome: "成功，未重复提交", used: h.globalUsed,
    checks: [["C3 时间线可见 query-before-resubmit，且 submit 总数=1", noResubmit && status.state === "completed"]],
  };
}

// ---------- C4 控制流层：无进展循环 → 调用指纹拦截 → 路径终止升级（书 L178/L184/L226） ----------
function caseC4(): CaseResult {
  const h = new Harness();
  const tool = "fetch_exchange_rate";
  const args = { from: "USD", to: "CNY" };
  const fp = Harness.fingerprint(tool, args);
  h.log("控制流", `场景：${tool}(${JSON.stringify(args)}) 连续超时（故障注入：每次同一错误）`);
  let blockedCall = 0;
  const step = (n: number): void => {
    const g = h.gate(tool, args);
    if (!g.allowed) {
      blockedCall = n;
      h.recordFail(fp);
      h.log("控制流", `第 ${n} 次同指纹调用被指纹闸门拦截（fp=sha256[:12]=${fp}）—— 不执行；${h.spend(1, "拦截计入消耗")}`);
      return;
    }
    clock.advance(10);
    h.recordFail(fp);
    h.log("控制流", `第 ${n} 次 ${tool}(${JSON.stringify(args)}) → {error:"timeout"} → 路径失败计数 ${h.pathFails}/${PATH_THRESHOLD}；${h.spend(1, "失败重试")}`);
  };
  step(1);
  step(2);
  step(3);
  h.log("控制流", `路径失败计数 ${h.pathFails}/${PATH_THRESHOLD} 达阈值 → 终止该恢复路径（书 L226）`);
  h.log("控制流", "判定依据：无等待条件、外部状态未变、错误相同 → 无进展循环而非合理轮询（书 L184）");
  h.log("控制流", `升级给用户：${tool} 连续 ${h.pathFails} 次超时，全局预算 ${h.globalUsed}/${GLOBAL_BUDGET}，请人工决定下一步（书 L194/L226）`);
  h.flush();
  return {
    id: "C4", layer: "控制流层", action: "指纹拦截 → 路径终止 → 升级给用户", pathFail: `${h.pathFails}（达阈值）`,
    budget: `${h.globalUsed}/${GLOBAL_BUDGET}`, outcome: "终止并升级", used: h.globalUsed,
    checks: [["C4 第 3 次重复调用被指纹拦截，路径失败计数=3，全局预算 3/5", blockedCall === 3 && h.pathFails === 3 && h.globalUsed === 3]],
  };
}

// ---------- C5 控制流层：恢复逻辑重入 → inRecovery+深度上限打断（书 L178/L228） ----------
function caseC5(): CaseResult {
  const h = new Harness();
  const AUX_BUDGET = 2;
  let inRecovery = false;
  let blockedDepth = -1;
  let auxDeferred = false;
  h.log("控制流", "场景：上下文溢出触发压缩钩子，钩子失败又触发压缩钩子（书 L228）");
  h.log("控制流", "上下文 12.4k > 12k 上限 → 触发压缩钩子 [depth=0, inRecovery=true]");
  inRecovery = true;
  h.log("控制流", h.spend(1, "压缩钩子尝试·内含一次模型调用"));
  clock.advance(30);
  h.recordFail("compaction-hook");
  h.log("控制流", `钩子内"生成摘要"的模型调用再次溢出 → 钩子失败（路径失败计数 ${h.pathFails}）`);
  const reentryDepth = 1; // 失败再次触发钩子 → 重入请求将处于深度 1
  if (inRecovery && reentryDepth >= DEPTH_LIMIT) {
    blockedDepth = reentryDepth;
    h.log("控制流", `失败再次触发压缩钩子 → 重入检查：inRecovery=true 且将进入 depth=${reentryDepth} ≥ 深度上限 ${DEPTH_LIMIT} → 打断重入链条`);
  }
  h.log("控制流", "确定性清理（无需模型，立即执行）：丢弃最旧 3 条工具输出，12.4k → 9.8k ✓");
  auxDeferred = true;
  h.log("控制流", `辅助工作「生成压缩摘要」需模型调用 → 标记 deferred，分配独立预算 auxBudget=0/${AUX_BUDGET}（不占全局预算）`);
  inRecovery = false;
  h.log("控制流", "钩子退出 → inRecovery=false；压缩以降级策略（确定性清理）完成，任务继续");
  h.flush();
  return {
    id: "C5", layer: "控制流层", action: "重入标记+深度上限打断 → 清理执行、辅助工作转 deferred",
    pathFail: `${h.pathFails}（重入被拒不计数）`, budget: `1/${GLOBAL_BUDGET}＋独立预算 0/2`,
    outcome: "链条打断，任务继续", used: h.globalUsed,
    checks: [["C5 重入在 depth=1 被打断，辅助任务转 deferred 并分配独立预算", blockedDepth === 1 && auxDeferred]],
  };
}

// ---------- 摘要表 ----------
function dw(s: string): number {
  let n = 0;
  for (const ch of s) n += (ch.codePointAt(0) ?? 0) > 0xff ? 2 : 1;
  return n;
}
function pad(s: string, w: number): string {
  return s + " ".repeat(Math.max(0, w - dw(s)));
}
function printTable(rows: CaseResult[]): void {
  const head = ["案例", "故障层", "恢复动作", "路径失败计数", "全局预算消耗", "最终结果"];
  const body = rows.map((r) => [r.id, r.layer, r.action, r.pathFail, r.budget, r.outcome]);
  const w = head.map((_, c) => Math.max(dw(head[c]), ...body.map((b) => dw(b[c]))) + 2);
  const line = (cells: string[]): string => cells.map((c, i) => pad(c, w[i])).join("|");
  console.log("\n[6] 恢复摘要（故障层次对应书表 L173-179）");
  console.log("  " + line(head));
  console.log("  " + w.map((x) => "-".repeat(x)).join("+"));
  for (const b of body) console.log("  " + line(b));
}

function main(): void {
  console.log("05-error-recovery —— 故障分层恢复状态机（虚拟时钟 · 无 LLM · 无随机，全程确定性）");
  const cases: Array<[string, () => CaseResult]> = [
    ["C1 API层 —— 429 限流：退避遵循服务端提示（书 L175/L192）", caseC1],
    ["C2 工具层 —— 参数错误：结构化诊断进上下文（书 L176/L198）", caseC2],
    ["C3 上下文层 —— 断线在提交后：先查询再决策（书 L177/L188）", caseC3],
    ["C4 控制流层 —— 无进展循环：调用指纹拦截与终止升级（书 L178/L184/L226）", caseC4],
    ["C5 控制流层 —— 恢复逻辑重入：深度限制打断链条（书 L178/L228）", caseC5],
  ];
  const rows: CaseResult[] = [];
  cases.forEach(([title, fn], i) => {
    clock.now = 0; // 每个案例=一个独立任务：时钟与全局预算各自归零
    console.log(`\n[${i + 1}] ${title}`);
    rows.push(fn());
  });
  printTable(rows);
  console.log(`\n  预算口径：每个案例=独立任务，各配全局预算 ${GLOBAL_BUDGET}（书 L184"以全局预算约束整个任务"以任务为单位）；`);
  const total = rows.reduce((n, r) => n + r.used, 0);
  console.log(`  五路径消耗 ${rows.map((r) => r.used).join("/")}（合计 ${total}）—— 若五案例共享同一 5 单位预算，合计已超限：全局预算的用处正是在超限前叫停。`);
  console.log("\n[7] 自查（规格 observable 逐条）");
  let pass = 0;
  let all = 0;
  for (const r of rows) {
    for (const [label, ok] of r.checks) {
      all += 1;
      if (ok) pass += 1;
      console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}`);
    }
  }
  const budgetOk = rows.every((r) => r.used <= GLOBAL_BUDGET);
  all += 1;
  if (budgetOk) pass += 1;
  console.log(`  ${budgetOk ? "PASS" : "FAIL"}  五路径全局预算消耗均在 ${GLOBAL_BUDGET} 以内（${rows.map((r) => `${r.id}:${r.used}`).join(", ")}）`);
  console.log(`  自查：${pass}/${all} PASS`);
  process.exitCode = pass === all ? 0 : 1;
  console.log("\ndemo 完成");
}

main();
