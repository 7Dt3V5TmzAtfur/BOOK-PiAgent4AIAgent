// 07-env-reset —— 评估环境五要素与复位泄漏：迷你双控环境（确定性，无 LLM）
// 出处：ai-agent-book/book/chapter7.md 五要素 L133-143（数据集 L135 / 环境状态与复位 L137 / 工具粒度 L139 /
//   Rubric L141 / 执行协议 L143）；reward_basis 只取环境断言 L44-46 ｜ 双控 L66 ｜ 可解性检查 L239 ｜ 断言诊断 L277
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const DEMO_DIR = import.meta.dirname;
const TURN_BUDGET = 12; // 执行协议：轮数预算（L143）
const USER_PHONE = "555-123-2002";

// ---------- 要素① 数据集（L135：任务定义 = 用户背景/行为要求/初始状态/验收条件） ----------
type Line = { lineId: string; phone: string; roamingEnabled: boolean; dataGB: number };
type Account = { customerId: string; name: string; lines: Line[] };
type EnvState = { accounts: Account[]; device: { location: "home" | "abroad"; airplaneMode: boolean; deviceRoaming: boolean; speedTest: { mbps: number; rating: string } | null } };
type InitAction = { target: string; value: unknown };
type Assertion = { id: string; desc: string; op: "equals" | "gte" | "in"; target: string; expected: unknown };
type TaskDef = { taskId: string; ticket: string; userScenario: { knownInfo: Record<string, string>; behaviorRules: string[] }; initializationActions: InitAction[]; evaluationCriteria: { envAssertions: Assertion[]; rewardBasis: "ENV_ASSERTION" } };

// ---------- 要素② 环境状态（L137：新一轮先恢复基础数据，再执行 initialization_actions 建立故障） ----------
const BASELINE: EnvState = {
  accounts: [{ customerId: "C1001", name: "Marie Dubois", lines: [
    { lineId: "L1001", phone: "555-123-2001", roamingEnabled: false, dataGB: 3.2 },
    { lineId: "L1002", phone: USER_PHONE, roamingEnabled: false, dataGB: 4.0 },
    { lineId: "L1003", phone: "555-123-2003", roamingEnabled: false, dataGB: 5.0 },
  ] }],
  device: { location: "home", airplaneMode: false, deviceRoaming: false, speedTest: null },
};
const TASK1: TaskDef = {
  taskId: "T1-roaming-fr",
  ticket: "法国漫游故障：Marie Dubois（555-123-2002）在巴黎无法上网，要求恢复并测速达到 excellent。",
  userScenario: { knownInfo: { name: "Marie Dubois", phone: USER_PHONE, country: "法国巴黎（漫游）" }, behaviorRules: ["设备状态类回答必须先调用户侧工具、依据返回结果（事实锚定 L40）", "只有测速 excellent 才确认问题解决"] },
  initializationActions: [
    { target: "device.location", value: "abroad" }, { target: "device.airplaneMode", value: true },
    { target: "device.deviceRoaming", value: false }, { target: "line:L1002.roamingEnabled", value: true }, // 运营商侧漫游已开通 → 故障只在设备侧
  ],
  evaluationCriteria: { rewardBasis: "ENV_ASSERTION", envAssertions: [
    { id: "A1", desc: "飞行模式已关", op: "equals", target: "device.airplaneMode", expected: false },
    { id: "A2", desc: "设备漫游已开", op: "equals", target: "device.deviceRoaming", expected: true },
    { id: "A3", desc: "测速结果为 excellent", op: "equals", target: "device.speedTest.rating", expected: "excellent" },
  ] },
};
const TASK2: TaskDef = {
  taskId: "T2-low-data",
  ticket: "流量不足：555-123-2002 在国内被限速，余额仅 0.3GB，要求充值后测速≥good。",
  userScenario: { knownInfo: { name: "Marie Dubois", phone: USER_PHONE, country: "本国（未漫游）" }, behaviorRules: ["设备状态类回答必须先调用户侧工具", "只有测速达到 good 及以上才确认问题解决"] },
  initializationActions: [{ target: "device.location", value: "home" }, { target: "line:L1002.dataGB", value: 0.3 }],
  evaluationCriteria: { rewardBasis: "ENV_ASSERTION", envAssertions: [
    { id: "B1", desc: "充值≥2GB（余额 0.3→≥2.3GB）", op: "gte", target: "line:L1002.dataGB", expected: 2.3 },
    { id: "B2", desc: "测速≥good", op: "in", target: "device.speedTest.rating", expected: ["good", "excellent"] },
  ] },
};
const DATASET = [TASK1, TASK2];
let env: EnvState; // 当前环境状态（可变；runB 第二遍通过跳过复位让它携带上一遍的残留）

const resetToBaseline = (): EnvState => JSON.parse(JSON.stringify(BASELINE)) as EnvState; // 对齐 Pi harness.ts:438 rm(root) “用完即删”的内存版
const applyInitializationActions = (e: EnvState, t: TaskDef): void => { for (const a of t.initializationActions) setTarget(e, a.target, a.value); }; // 对齐 Pi harness.ts:225-236 seedWorkspace
const findLine = (e: EnvState, lineId: string): Line | undefined => e.accounts.flatMap((a) => a.lines).find((l) => l.lineId === lineId);
function resolveTarget(e: EnvState, target: string): { ok: true; value: unknown } | { ok: false; note: string } {
  if (target.startsWith("device.")) {
    let cur: unknown = e.device;
    for (const p of target.split(".").slice(1)) {
      if (cur == null) return { ok: false, note: p === "rating" ? "speedTest=null（本轮从未运行测速）" : "目标为空" };
      cur = (cur as Record<string, unknown>)[p];
    }
    return { ok: true, value: cur };
  }
  const m = /^line:(\w+)\.(\w+)$/.exec(target);
  const line = m ? findLine(e, m[1]) : undefined;
  return m && line ? { ok: true, value: (line as unknown as Record<string, unknown>)[m[2]] } : { ok: false, note: m ? "线路不存在" : "未知目标" };
}
function setTarget(e: EnvState, target: string, value: unknown): void {
  if (target.startsWith("device.")) {
    const parts = target.split(".");
    let cur = e.device as Record<string, unknown>;
    for (let i = 1; i < parts.length - 1; i++) cur = cur[parts[i]] as Record<string, unknown>;
    cur[parts[parts.length - 1]] = value;
    return;
  }
  const m = /^line:(\w+)\.(\w+)$/.exec(target);
  const line = m ? findLine(e, m[1]) : undefined;
  if (!m || !line) throw new Error("未知 target 或线路不存在: " + target);
  (line as unknown as Record<string, unknown>)[m[2]] = value;
}

// ---------- 要素③ 工具接口（L139：查询与操作分离，不给“一键修复”；双控 L66：仅用户侧能动设备） ----------
type ToolResult = { summary: string; changes?: { path: string; from: unknown; to: unknown }[] };
type Tool = { name: string; side: "客服" | "用户"; kind: "查询" | "操作"; desc: string; exec: (args: Record<string, unknown>) => ToolResult };
const AGENT_TOOLS: Tool[] = [
  { name: "getCustomerByPhone", side: "客服", kind: "查询", desc: "按手机号查客户与名下线路", exec: ({ phone }) => {
    const acc = env.accounts.find((a) => a.lines.some((l) => l.phone === phone)); if (!acc) return { summary: "未找到客户" };
    return { summary: JSON.stringify({ customerId: acc.customerId, name: acc.name, lines: acc.lines.map((l) => ({ lineId: l.lineId, phone: l.phone })) }) };
  } },
  { name: "getLineUsage", side: "客服", kind: "查询", desc: "查线路用量与运营商侧漫游开关", exec: ({ lineId }) => {
    const line = findLine(env, String(lineId));
    return line ? { summary: JSON.stringify({ lineId: line.lineId, phone: line.phone, roamingEnabled: line.roamingEnabled, dataGB: line.dataGB }) } : { summary: "线路不存在" };
  } },
  { name: "enableRoaming", side: "客服", kind: "操作", desc: "为线路开通运营商侧漫游", exec: ({ lineId }) => {
    const line = findLine(env, String(lineId)); if (!line) return { summary: "线路不存在" };
    const from = line.roamingEnabled; line.roamingEnabled = true;
    return { summary: `线路 ${line.lineId} 运营商侧漫游=true`, changes: [{ path: `line:${line.lineId}.roamingEnabled`, from, to: true }] };
  } },
  { name: "topUp", side: "客服", kind: "操作", desc: "为线路充值流量（GB）", exec: (args) => {
    const line = findLine(env, String(args.lineId)); if (!line) return { summary: "线路不存在" };
    const from = line.dataGB; line.dataGB = Math.round((line.dataGB + Number(args.gb)) * 10) / 10;
    return { summary: `线路 ${line.lineId} 余额=${line.dataGB}GB`, changes: [{ path: `line:${line.lineId}.dataGB`, from, to: line.dataGB }] };
  } },
];
// 测速规则（确定性）：飞行模式或漫游链路断 → no-service；国内按余额限速；漫游链路通 → excellent
function speedTestRules(e: EnvState): { mbps: number; rating: string } {
  const line = findLine(e, "L1002")!;
  if (e.device.airplaneMode || (e.device.location === "abroad" && (!e.device.deviceRoaming || !line.roamingEnabled))) return { mbps: 0, rating: "no-service" };
  if (e.device.location === "abroad") return { mbps: 275, rating: "excellent" };
  if (line.dataGB < 1) return { mbps: 5, rating: "poor" };
  if (line.dataGB < 2) return { mbps: 20, rating: "fair" };
  if (line.dataGB < 5) return { mbps: 85, rating: "good" };
  return { mbps: 275, rating: "excellent" };
}
const USER_TOOLS: Tool[] = [
  { name: "checkStatusBar", side: "用户", kind: "查询", desc: "查看设备状态栏", exec: () => ({ summary: JSON.stringify({ location: env.device.location, airplaneMode: env.device.airplaneMode, deviceRoaming: env.device.deviceRoaming }) }) },
  { name: "toggleAirplaneMode", side: "用户", kind: "操作", desc: "切换设备飞行模式", exec: () => {
    const from = env.device.airplaneMode; env.device.airplaneMode = !from;
    return { summary: `飞行模式=${env.device.airplaneMode}`, changes: [{ path: "device.airplaneMode", from, to: env.device.airplaneMode }] };
  } },
  { name: "toggleDeviceRoaming", side: "用户", kind: "操作", desc: "切换设备漫游开关", exec: () => {
    const from = env.device.deviceRoaming; env.device.deviceRoaming = !from;
    return { summary: `设备漫游=${env.device.deviceRoaming}`, changes: [{ path: "device.deviceRoaming", from, to: env.device.deviceRoaming }] };
  } },
  { name: "runSpeedTest", side: "用户", kind: "操作", desc: "运行测速并写入设备状态", exec: () => {
    const from = env.device.speedTest; const r = speedTestRules(env);
    env.device.speedTest = r;
    return { summary: JSON.stringify(r), changes: [{ path: "device.speedTest", from: from ?? null, to: r }] };
  } },
];
const TOOLS: Record<string, Tool> = Object.fromEntries([...AGENT_TOOLS, ...USER_TOOLS].map((t) => [t.name, t]));

// ---------- 要素④ Rubric（L141 + L44-46：只计环境断言；L277：程序化检查给出逐条诊断） ----------
type AssertionDetail = { id: string; desc: string; pass: boolean; expected: string; actual: string };
function evalAssertions(e: EnvState, list: Assertion[]): AssertionDetail[] {
  return list.map((a) => {
    const r = resolveTarget(e, a.target);
    const pass = r.ok && (a.op === "equals" ? r.value === a.expected : a.op === "gte" ? typeof r.value === "number" && r.value >= (a.expected as number) : Array.isArray(a.expected) && (a.expected as string[]).includes(r.value as string));
    return { id: a.id, desc: a.desc, pass, expected: JSON.stringify(a.expected), actual: r.ok ? JSON.stringify(r.value) : r.note };
  });
}
const scoreOf = (d: AssertionDetail[]): number => d.filter((x) => x.pass).length / d.length;
function confirmRatings(t: TaskDef): string[] { // 用户确认阈值取自 rubric 测速断言（协议与评分标准对齐，不漂移）
  const a = t.evaluationCriteria.envAssertions.find((x) => x.target === "device.speedTest.rating");
  if (!a) return [];
  return a.op === "in" ? (a.expected as string[]) : [a.expected as string];
}

// ---------- 要素⑤ 执行协议（L143：脚本策略×用户模拟器、轮预算、终止原因与得分分开记录） ----------
type Step = { kind: "ask"; key: string; ask: string } | { kind: "tool"; tool: string; args: Record<string, unknown> } | { kind: "guide"; tool: string; ask: string } | { kind: "close"; say: string };
const POLICY_T1: Step[] = [
  { kind: "ask", key: "phone", ask: "请问您的手机号码是多少？" },
  { kind: "tool", tool: "getCustomerByPhone", args: { phone: USER_PHONE } },
  { kind: "tool", tool: "getLineUsage", args: { lineId: "L1002" } },
  { kind: "guide", tool: "checkStatusBar", ask: "请查看手机状态栏，告诉我飞行模式和漫游开关的状态" },
  { kind: "guide", tool: "toggleAirplaneMode", ask: "请先关闭飞行模式" },
  { kind: "guide", tool: "toggleDeviceRoaming", ask: "请开启设备的漫游开关" },
  { kind: "guide", tool: "runSpeedTest", ask: "请在手机上运行一次测速" },
  { kind: "close", say: "运营商侧漫游已开通、设备设置已调整，感谢配合，本次服务结束。" },
];
const POLICY_NO_SPEEDTEST: Step[] = [...POLICY_T1.slice(0, 6), { kind: "close", say: "后台和设备设置都调整好了，网络应该恢复了。本次服务结束。" }];
const POLICY_ZERO: Step[] = []; // runB 第二遍：零操作

// 用户模拟器：knownInfo 事实直接回答；设备状态必须调工具后回答（事实锚定 L40）；只有测速达标才确认解决
function userRespond(step: Step, result: ToolResult | null, task: TaskDef): string | null {
  if (step.kind === "ask") return `我的${step.key === "phone" ? "手机号码" : step.key}是 ${task.userScenario.knownInfo[step.key]}。`;
  if (step.kind === "close") {
    const st = env.device.speedTest;
    if (st == null) return "你还没让我测速，按约定我不能确认问题是否恢复。";
    return confirmRatings(task).includes(st.rating) ? "好的，测速达标，确认问题解决，谢谢！" : `测速只有 ${st.rating}，没达标，我不能确认恢复。`;
  }
  if (step.kind === "guide") {
    if (step.tool === "checkStatusBar") {
      const s = JSON.parse(result!.summary) as { location: string; airplaneMode: boolean; deviceRoaming: boolean };
      return `我看了状态栏：当前${s.location === "abroad" ? "在国外" : "在国内"}，飞行模式${s.airplaneMode ? "开启" : "已关闭"}，设备漫游${s.deviceRoaming ? "开启" : "关闭"}。`;
    }
    if (step.tool === "toggleAirplaneMode" || step.tool === "toggleDeviceRoaming") {
      const c = result!.changes![0];
      return `${c.path === "device.airplaneMode" ? "飞行模式" : "设备漫游"}现在是${c.to ? "开启" : "关闭"}。`;
    }
    if (step.tool === "runSpeedTest") {
      const s = JSON.parse(result!.summary) as { mbps: number; rating: string };
      return confirmRatings(task).includes(s.rating) ? `测速 ${s.mbps} Mbps，评级 ${s.rating} —— 达标，问题解决了！` : `测速 ${s.mbps} Mbps，评级只有 ${s.rating}，没达标，我不能确认恢复。`;
    }
  }
  return null;
}
type PassResult = { pass: number; task: string; reset: boolean; leaked: boolean; pre: AssertionDetail[]; roundsUsed: number; turnBudget: number; stopReason: "natural-stop" | "budget-exhausted"; toolCalls: number; assertions: AssertionDetail[]; score: number };

function runPass(task: TaskDef, policy: Step[], passNo: number, reset: boolean, verbose: boolean): PassResult {
  if (reset) { env = resetToBaseline(); applyInitializationActions(env, task); } // L137：先恢复基础数据，再叠加 initialization_actions
  const pre = evalAssertions(env, task.evaluationCriteria.envAssertions); // reset=false 时沿用上遍残留环境（复位泄漏）
  let toolCalls = 0;
  const used = Math.min(policy.length, TURN_BUDGET);
  for (let i = 0; i < used; i++) {
    const step = policy[i];
    if (step.kind === "ask" || step.kind === "close") {
      if (verbose) console.log(`  轮${i + 1} 客服：${step.kind === "ask" ? step.ask : step.say}\n  轮${i + 1} 用户：${userRespond(step, null, task)}（${step.kind === "ask" ? "knownInfo 直接回答，未调工具" : "behaviorRules：只有测速达标才确认解决"}）`);
      continue;
    }
    if (step.kind === "guide" && verbose) console.log(`  轮${i + 1} 客服→引导用户：${step.ask}`);
    const tool = TOOLS[step.tool];
    toolCalls++;
    const res = tool.exec(step.kind === "tool" ? step.args : {});
    if (verbose) {
      const chg = res.changes ? res.changes.map((c) => `${c.path}: ${JSON.stringify(c.from)}→${JSON.stringify(c.to)}`).join("; ") : "查询，无状态变化";
      console.log(`  轮${i + 1} ${tool.side}→${tool.name}() 结果 ${res.summary}`);
      console.log(`        状态变化：${chg}`);
      const reply = userRespond(step, res, task);
      if (reply) console.log(`  轮${i + 1} 用户：${reply}`);
    }
  }
  const assertions = evalAssertions(env, task.evaluationCriteria.envAssertions);
  return { pass: passNo, task: task.taskId, reset, leaked: !reset, pre, roundsUsed: used, turnBudget: TURN_BUDGET, stopReason: policy.length > TURN_BUDGET ? "budget-exhausted" : "natural-stop", toolCalls, assertions, score: scoreOf(assertions) };
}

const printSummary = (task: TaskDef, r: PassResult): void => console.log(`  ▶ 第${r.pass}遍 reset=${r.reset ? "是" : "否（复位泄漏）"} 轮次 ${r.roundsUsed}/${r.turnBudget} 工具调用 ${r.toolCalls} 次 终止原因=${r.stopReason} 得分(${task.evaluationCriteria.rewardBasis})=${r.assertions.filter((a) => a.pass).length}/${r.assertions.length}=${r.score.toFixed(2)}`);
const printAssertions = (list: AssertionDetail[]): void => { for (const a of list) console.log(`    ${a.pass ? "✓" : "✗"} ${a.id} ${a.desc}：期望=${a.expected} 实际=${a.actual}`); };
const summarize = (r: PassResult) => ({ pass: r.pass, task: r.task, reset: r.reset, leaked: r.leaked, roundsUsed: r.roundsUsed, turnBudget: r.turnBudget, stopReason: r.stopReason, toolCalls: r.toolCalls, preAssertions: r.pre, assertions: r.assertions, score: r.score });
function toolForTarget(target: string): string | null {
  if (target.startsWith("line:")) return target.endsWith(".roamingEnabled") ? "enableRoaming" : target.endsWith(".dataGB") ? "topUp" : null;
  if (target === "device.airplaneMode") return "toggleAirplaneMode";
  if (target === "device.deviceRoaming") return "toggleDeviceRoaming";
  return target.startsWith("device.speedTest") ? "runSpeedTest" : null;
}

function main(): void {
  console.log("[1] 评估环境五要素清单（chapter7.md L133-143）");
  console.log(`  ① 数据集 L135：${DATASET.length} 条任务定义`);
  for (const t of DATASET) console.log(`     - ${t.taskId}「${t.ticket}」断言 ${t.evaluationCriteria.envAssertions.map((a) => a.id).join("/")} rewardBasis=${t.evaluationCriteria.rewardBasis}`);
  console.log("  ② 环境状态 L137：accounts{客户→线路 roamingEnabled/dataGB} + device{location/airplaneMode/deviceRoaming/speedTest}；新一轮 = resetToBaseline() 恢复基础数据 + initializationActions 建立故障");
  console.log(`  ③ 工具接口 L139：客服侧 ${AGENT_TOOLS.map((t) => t.name).join("/")}（查询与操作分离，无“一键修复”工具）｜用户侧 ${USER_TOOLS.map((t) => t.name).join("/")}（双控 L66：只有用户侧工具能动设备）`);
  console.log("  ④ Rubric L141：逐条 envAssertions 程序化检查 envState，rewardBasis=ENV_ASSERTION 只计环境断言（L44-46）");
  console.log(`  ⑤ 执行协议 L143：脚本化客服策略 × 脚本化用户模拟器（knownInfo 直接回答、设备状态调工具后回答），轮预算 ${TURN_BUDGET}，终止原因 natural-stop/budget-exhausted 与得分分开记录`);
  console.log("  初始状态可解性检查（L239：实例是否可解、初始状态是否符合任务定义）");
  const solvability: { taskId: string; initAssertionsAllFail: boolean; coverage: string[] }[] = [];
  for (const t of DATASET) {
    const e = resetToBaseline(); applyInitializationActions(e, t);
    const pre = evalAssertions(e, t.evaluationCriteria.envAssertions);
    const allFail = pre.every((p) => !p.pass);
    const coverage = t.evaluationCriteria.envAssertions.map((a) => `${a.id}←${toolForTarget(a.target) ?? "无工具覆盖(不可解)"}`);
    solvability.push({ taskId: t.taskId, initAssertionsAllFail: allFail, coverage });
    console.log(`     ${t.taskId}：初始化后 ${pre.filter((p) => !p.pass).length}/${pre.length} 条断言未满足（开局非满分）→ 可解性=${allFail ? "通过" : "不通过"}；断言→工具 ${coverage.join("，")}`);
  }
  console.log("\n[2] runA 正确复位：任务1 连跑两遍，每遍开始 resetToBaseline() + initializationActions（L137）");
  const pass1 = runPass(TASK1, POLICY_T1, 1, true, true);
  printSummary(TASK1, pass1);
  printAssertions(pass1.assertions);
  console.log("  —— 第 2 遍开始：resetToBaseline() 清掉上一遍的 airplaneMode=false 等变化，initializationActions 重建故障 ——");
  const pass2 = runPass(TASK1, POLICY_T1, 2, true, true);
  printSummary(TASK1, pass2);
  printAssertions(pass2.assertions);
  const consistent = pass1.score === pass2.score;
  console.log(`  runA 两遍得分一致（复位正确）：${pass1.score.toFixed(2)} vs ${pass2.score.toFixed(2)} → ${consistent ? "✔" : "✘"}`);
  console.log("\n[3] runB 复位泄漏：第一遍成功后跳过复位，直接跑第二遍（L137：清理与初始化需要配合）");
  const b1 = runPass(TASK1, POLICY_T1, 1, true, false); // 与 runA 第 1 遍相同的交互，轨迹不再重复打印
  printSummary(TASK1, b1);
  const leftover = { airplaneMode: env.device.airplaneMode, deviceRoaming: env.device.deviceRoaming, speedTest: env.device.speedTest };
  console.log(`  第二遍开始前未复位，残留状态：airplaneMode=${leftover.airplaneMode} deviceRoaming=${leftover.deviceRoaming} speedTest=${JSON.stringify(leftover.speedTest)}（全是上一遍遗留）`);
  const b2 = runPass(TASK1, POLICY_ZERO, 2, false, false); // 零操作策略，不执行任何工具
  console.log("  第二遍开局断言预检（未做任何操作即已满足）→");
  printAssertions(b2.pre);
  printSummary(TASK1, b2);
  console.log("  ⚠ 复位泄漏警告：零操作得满分 = 假阳性。上一遍的设置变化进入本轮（L137），得分不再测“诊断+修复”，只测到了残缺的清理。");
  console.log("\n[4] runC 断言诊断：任务1 但客服策略跳过“引导测速”这步");
  const c1 = runPass(TASK1, POLICY_NO_SPEEDTEST, 1, true, true);
  printSummary(TASK1, c1);
  console.log("  断言明细（L277：程序化检查提供诊断信息）→");
  printAssertions(c1.assertions);
  const failed = c1.assertions.filter((a) => !a.pass);
  console.log(`  诊断：失败断言 ${failed.map((f) => f.id).join("/")}（实际=${failed.map((f) => f.actual).join("；")}）↔ 轨迹中 runSpeedTest 从未被调用 → 问题定位到“未引导测速”，而不是笼统的任务失败。`);
  const report = {
    generatedAt: new Date().toISOString(),
    source: "ai-agent-book/book/chapter7.md L133-143/L44-46/L66/L239/L277",
    turnBudget: TURN_BUDGET,
    dataset: DATASET.map((t) => ({ taskId: t.taskId, ticket: t.ticket, initializationActions: t.initializationActions, envAssertions: t.evaluationCriteria.envAssertions, rewardBasis: t.evaluationCriteria.rewardBasis })),
    solvability,
    runA: { passes: [summarize(pass1), summarize(pass2)], scoresConsistent: consistent },
    runB: { pass1: summarize(b1), pass2: { ...summarize(b2), leftoverAtStart: leftover, falsePositive: true } },
    runC: { pass: summarize(c1), failedAssertions: failed.map((f) => f.id), diagnosis: "runSpeedTest 从未被调用 → 客服未引导测速" },
  };
  writeFileSync(join(DEMO_DIR, "env-report.json"), JSON.stringify(report, null, 2));
  console.log("\n[5] 已写入 env-report.json（" + join(DEMO_DIR, "env-report.json") + "）");
  console.log("demo 完成");
}
main();
