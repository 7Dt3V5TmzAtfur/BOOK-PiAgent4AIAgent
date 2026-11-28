// 07-env-reset —— 评估环境五要素与复位泄漏：迷你双控环境（确定性，无 LLM）
// 出处：ai-agent-book/book/chapter7.md 五要素 L133-143（数据集 L135 / 环境状态与复位 L137 / 工具粒度 L139 /
//   Rubric L141 / 执行协议 L143）；reward_basis 只取环境断言 L44-46 ｜ 双控 L66 ｜ 可解性检查 L239 ｜ 断言诊断 L277
// 机制地图：[1] 五要素清单+可解性检查 → [2] runA 正确复位（连跑两遍得分应一致）→
//   [3] runB 复位泄漏（跳过复位：零操作得满分＝假阳性）→ [4] runC 跳步策略（断言级诊断）→ [5] env-report.json 落盘。
// 全程确定性是设计而非省事：客服与用户模拟器都是脚本，"复位与否"成为唯一自变量，
//   三组运行共用同一评分器——得分差异只能归因于 reset 布尔值（L137"清理与初始化需要配合"的可执行形式）。
import { writeFileSync } from "node:fs";
import { join } from "node:path";

// DEMO_DIR 定位 demo 自身目录：唯一的写动作是向这里写 env-report.json（无子进程、无沙箱、无网络）；
// 轮数预算属于要素⑤执行协议（L143）——协议参数像评分标准一样写成显式常量，可查可改。
const DEMO_DIR = import.meta.dirname;
const TURN_BUDGET = 12; // 执行协议：轮数预算（L143）
const USER_PHONE = "555-123-2002";

// ---------- 要素① 数据集（L135：任务定义 = 用户背景/行为要求/初始状态/验收条件） ----------
// 任务定义全部声明式：四件套 = ticket（故障工单）/ userScenario（knownInfo 用户已知 + behaviorRules 确认协议）/
// initializationActions（在基线上叠加故障的初始状态）/ envAssertions（验收断言）——对齐 L135 的任务定义要素。
// 类型先行：数据结构即"评估环境的契约"，后续复位/工具/评分只认这些类型，不散落魔法字符串。
type Line = { lineId: string; phone: string; roamingEnabled: boolean; dataGB: number };
type Account = { customerId: string; name: string; lines: Line[] };
type EnvState = { accounts: Account[]; device: { location: "home" | "abroad"; airplaneMode: boolean; deviceRoaming: boolean; speedTest: { mbps: number; rating: string } | null } };
type InitAction = { target: string; value: unknown };
type Assertion = { id: string; desc: string; op: "equals" | "gte" | "in"; target: string; expected: unknown };
type TaskDef = { taskId: string; ticket: string; userScenario: { knownInfo: Record<string, string>; behaviorRules: string[] }; initializationActions: InitAction[]; evaluationCriteria: { envAssertions: Assertion[]; rewardBasis: "ENV_ASSERTION" } };

// ---------- 要素② 环境状态（L137：新一轮先恢复基础数据，再执行 initialization_actions 建立故障） ----------
// 环境状态压成一棵纯 JSON 树：复位 = 深拷贝基线，泄漏面收敛到 5 个可见字段。
// 权衡：牺牲真实环境里散落的状态（文件/数据库/外部服务），换来"残留可以直接打印成证据"——
// Pi 为真实泄漏面维护整个临时目录树（harness.ts:283 mkdtemp），demo 把同一思想缩到内存。
const BASELINE: EnvState = {
  accounts: [{ customerId: "C1001", name: "Marie Dubois", lines: [
    { lineId: "L1001", phone: "555-123-2001", roamingEnabled: false, dataGB: 3.2 },
    { lineId: "L1002", phone: USER_PHONE, roamingEnabled: false, dataGB: 4.0 },
    { lineId: "L1003", phone: "555-123-2003", roamingEnabled: false, dataGB: 5.0 },
  ] }],
  device: { location: "home", airplaneMode: false, deviceRoaming: false, speedTest: null },
};
// 两道题各缺一处：T1 故障只在设备侧（运营商漫游已开通，见 initializationActions 最后一行），
// T2 故障在余额——initializationActions 都刻意把"开局"推离满分，这是 L239 可解性检查的前提
// （若初始化后断言已全过，题目就失去了"诊断+修复"这个被测能力）。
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
// 数据集规模刻意小：两道题已覆盖"设备侧故障"与"余额侧故障"两种形态，足以演示五要素机制；
// 评估的统计功效是 07-paired-stats 的话题，本 demo 的镜头在环境机制而非样本量。
const DATASET = [TASK1, TASK2];
let env: EnvState; // 当前环境状态（可变；runB 第二遍通过跳过复位让它携带上一遍的残留）

// 复位是两段式（对齐 L137"先恢复基础数据，再执行 initialization_actions"）：只清不建会把故障清掉、
// 只建不清会把上一轮的修复残留带进本轮——runB 演示的正是第二种。深拷贝用
// JSON.parse(JSON.stringify())：状态树是纯 JSON，无函数/循环引用，逐字节可复现。
const resetToBaseline = (): EnvState => JSON.parse(JSON.stringify(BASELINE)) as EnvState; // 对齐 Pi harness.ts:438 rm(root) “用完即删”的内存版
const applyInitializationActions = (e: EnvState, t: TaskDef): void => { for (const a of t.initializationActions) setTarget(e, a.target, a.value); }; // 对齐 Pi harness.ts:225-236 seedWorkspace
const findLine = (e: EnvState, lineId: string): Line | undefined => e.accounts.flatMap((a) => a.lines).find((l) => l.lineId === lineId);
// findLine/resolveTarget/setTarget 把"路径字符串 → 状态树节点"的寻址集中一处，读与写分开实现。
// 断言 target 用字符串路径寻址（"device.airplaneMode"、"line:L1002.dataGB"）：Rubric 因此可以纯声明式书写；
// 代价是 rubric 与 envState 结构强耦合——字段改名不会报编译错，只会静默变成"永远不满足"。
// resolveTarget 读路径容忍中途为 null（speedTest 未测时是 null 而非对象），并把"为什么读不到"
// 写进 note 回传给断言诊断——runC 的 A3 失败原因"本轮从未运行测速"就来自这里。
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
// 工具的三轴元数据：side（客服/用户）承载双控边界，kind（查询/操作）承载"查询与操作分离"（L139）——
// 元数据进类型，协议与环境逻辑就不用到处 if-else 判断"这是谁的、能干什么"。
type Tool = { name: string; side: "客服" | "用户"; kind: "查询" | "操作"; desc: string; exec: (args: Record<string, unknown>) => ToolResult };
// 工具粒度（L139）是给被测能力搭的脚手架：客服侧只给"查客户/查用量/开漫游/充值"这类后台原语，
// 没有"一键修复上网"——修复必须经"引导用户→用户侧工具"的跨侧协调。粒度越贴近被测能力，
// 跳步（runC 跳过引导测速）就越会在断言上现形；若给一键修复，测试重点会滑向"何时调用"。
// 每个操作工具返回 changes[{path,from,to}]：控制台逐轮打印状态变化、report 留审计痕迹都靠它。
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
// 环境的"物理层"必须确定性——同一状态永远映射同一 (mbps, rating)，否则 A3/B2 断言无法稳定归因。
// 限速档位把"余额不足"翻译成环境侧的可测信号：被测客服只能通过测速工具读到它，不能直接查询。
function speedTestRules(e: EnvState): { mbps: number; rating: string } {
  const line = findLine(e, "L1002")!;
  if (e.device.airplaneMode || (e.device.location === "abroad" && (!e.device.deviceRoaming || !line.roamingEnabled))) return { mbps: 0, rating: "no-service" };
  if (e.device.location === "abroad") return { mbps: 275, rating: "excellent" };
  if (line.dataGB < 1) return { mbps: 5, rating: "poor" };
  if (line.dataGB < 2) return { mbps: 20, rating: "fair" };
  if (line.dataGB < 5) return { mbps: 85, rating: "good" };
  return { mbps: 275, rating: "excellent" };
}
// 用户侧工具是双控（L66）的另一半：设备开关只暴露在这里——客服侧再怎么"操作"也碰不到设备，
// T1 的修复路径注定是"引导"，这一约束同时把 runC 的跳步变成可观察的失败。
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
// 两侧工具合并成一张查找表：执行协议按名字调用，不感知工具属于哪一侧——"谁能调它"由工具自身的
// side 字段承载，跨侧协调（客服引导用户）因此成为协议层可见的一类动作（guide）。
const TOOLS: Record<string, Tool> = Object.fromEntries([...AGENT_TOOLS, ...USER_TOOLS].map((t) => [t.name, t]));

// ---------- 要素④ Rubric（L141 + L44-46：只计环境断言；L277：程序化检查给出逐条诊断） ----------
type AssertionDetail = { id: string; desc: string; pass: boolean; expected: string; actual: string };
// 逐条断言 → 逐条诊断（L277）：程序化检查的价值不只是算总分，还能回答"哪一条没满足、实际是什么"。
// 三种算子各有用途：equals 精确匹配（开关/评级）、gte 阈值（充值后的余额下限）、in 达标集合
// （"good 或 excellent"）——阈值与集合让 Rubric 能表达"至少修到什么程度"，而不是只认唯一答案。
function evalAssertions(e: EnvState, list: Assertion[]): AssertionDetail[] {
  return list.map((a) => {
    const r = resolveTarget(e, a.target);
    const pass = r.ok && (a.op === "equals" ? r.value === a.expected : a.op === "gte" ? typeof r.value === "number" && r.value >= (a.expected as number) : Array.isArray(a.expected) && (a.expected as string[]).includes(r.value as string));
    return { id: a.id, desc: a.desc, pass, expected: JSON.stringify(a.expected), actual: r.ok ? JSON.stringify(r.value) : r.note };
  });
}
// 得分 = 通过断言数/断言总数：reward_basis 只取环境断言（L44-46），对话里的"用户确认"不计分——
// runC 里用户明确拒绝确认，分数仍由 A1/A2 通过与否决定；反过来 runB 的假阳性也与用户无关。
const scoreOf = (d: AssertionDetail[]): number => d.filter((x) => x.pass).length / d.length;
// 确认阈值从 rubric 推导而不是复制一份：协议与评分标准天然对齐、不会漂移；
// 代价是双向耦合——改 rubric 的达标档位会悄悄改变用户模拟器的对话行为。
function confirmRatings(t: TaskDef): string[] { // 用户确认阈值取自 rubric 测速断言（协议与评分标准对齐，不漂移）
  const a = t.evaluationCriteria.envAssertions.find((x) => x.target === "device.speedTest.rating");
  if (!a) return [];
  return a.op === "in" ? (a.expected as string[]) : [a.expected as string];
}

// ---------- 要素⑤ 执行协议（L143：脚本策略×用户模拟器、轮预算、终止原因与得分分开记录） ----------
// 被测的"执行协议"由脚本策略扮演：Step 四种动作——ask 提问、tool 客服自己调工具、
// guide 引导用户调工具、close 收尾。用脚本而不是 LLM 当被测策略，是因为本 demo 的镜头
// 对准环境与评分器；真实评估把 POLICY 换成模型输出即可，环境五要素不变。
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
// 三条策略对应三组对照运行：POLICY_T1 是正确修复路径（runA 两遍 + runB 第 1 遍）；
// POLICY_NO_SPEEDTEST 故意砍掉"引导测速"制造可归因的失败（runC）；POLICY_ZERO 零操作，
// 专门让"复位泄漏"现形（runB 第 2 遍：残留状态替它拿满分）。
const POLICY_NO_SPEEDTEST: Step[] = [...POLICY_T1.slice(0, 6), { kind: "close", say: "后台和设备设置都调整好了，网络应该恢复了。本次服务结束。" }];
const POLICY_ZERO: Step[] = []; // runB 第二遍：零操作

// 用户模拟器：knownInfo 事实直接回答；设备状态必须调工具后回答（事实锚定 L40）；只有测速达标才确认解决
// close 的"确认解决"只是对话行为，不影响得分（reward 只看环境断言，L44-46）——两条证据链刻意分离：
// runC 里用户拒绝确认而分数照常计算，正说明"用户确认"不是评分通道；behaviorRules 由此可以严格。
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
// PassResult 把"过程量"与"结果量"并排：roundsUsed/toolCalls/stopReason（L143：终止原因与得分分开记录）
// 与 score 并存——只看分数聚合发现不了 runB 泄漏（两遍得分同为 1.00），要靠 toolCalls=0 这类过程量对照。
type PassResult = { pass: number; task: string; reset: boolean; leaked: boolean; pre: AssertionDetail[]; roundsUsed: number; turnBudget: number; stopReason: "natural-stop" | "budget-exhausted"; toolCalls: number; assertions: AssertionDetail[]; score: number };

// runPass 是"跑一遍任务"的最小闭环：可选复位 → 记录开局断言预检（pre）→ 按 policy 逐步执行 → 终评。
// reset=false 时不做任何清理，env 保持上一遍的残留——这是 runB 的自变量，也是 L137 的反面教材。
// used 取 policy 长度与轮预算的较小值：预算耗尽时 stopReason 记 budget-exhausted，得分仍按最终
// 环境断言计算——终止原因与得分两个通道互不污染（L143）。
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

// 摘要行刻意把"终止原因"与"得分"并列打印（L143：分别记录），断言明细逐条打印（L277 的诊断信息）：
// 观察者不点开 JSON 也能在控制台完成"这个分数是否可信"的第一层检查。
const printSummary = (task: TaskDef, r: PassResult): void => console.log(`  ▶ 第${r.pass}遍 reset=${r.reset ? "是" : "否（复位泄漏）"} 轮次 ${r.roundsUsed}/${r.turnBudget} 工具调用 ${r.toolCalls} 次 终止原因=${r.stopReason} 得分(${task.evaluationCriteria.rewardBasis})=${r.assertions.filter((a) => a.pass).length}/${r.assertions.length}=${r.score.toFixed(2)}`);
const printAssertions = (list: AssertionDetail[]): void => { for (const a of list) console.log(`    ${a.pass ? "✓" : "✗"} ${a.id} ${a.desc}：期望=${a.expected} 实际=${a.actual}`); };
// summarize 是 PassResult → JSON 的直译：preAssertions 一起入报告，让"复位后 0/3 满足"在
// runA 侧也有机器可查的证据（控制台只在 runB 打印开局预检）。
const summarize = (r: PassResult) => ({ pass: r.pass, task: r.task, reset: r.reset, leaked: r.leaked, roundsUsed: r.roundsUsed, turnBudget: r.turnBudget, stopReason: r.stopReason, toolCalls: r.toolCalls, preAssertions: r.pre, assertions: r.assertions, score: r.score });
// 每条断言映射回"能改变它的工具"：可解性检查（L239）的第二件事——断言 target 必须有工具可达，
// 否则题目不可解（断言字段改名后无工具覆盖，就会在这里暴露为"无工具覆盖(不可解)"）。
function toolForTarget(target: string): string | null {
  if (target.startsWith("line:")) return target.endsWith(".roamingEnabled") ? "enableRoaming" : target.endsWith(".dataGB") ? "topUp" : null;
  if (target === "device.airplaneMode") return "toggleAirplaneMode";
  if (target === "device.deviceRoaming") return "toggleDeviceRoaming";
  return target.startsWith("device.speedTest") ? "runSpeedTest" : null;
}

// 主流程按 [1]-[5] 推进：先自检环境本身（清单+可解性），再跑三组对照（复位正确/泄漏/断言诊断）。
// 三组运行互为证据：runA 证明"复位正确时两遍一致"，runB 证明"不复位会发生什么"，
// runC 证明"断言粒度细能换来什么样的诊断"。
function main(): void {
  console.log("[1] 评估环境五要素清单（chapter7.md L133-143）");
  console.log(`  ① 数据集 L135：${DATASET.length} 条任务定义`);
  for (const t of DATASET) console.log(`     - ${t.taskId}「${t.ticket}」断言 ${t.evaluationCriteria.envAssertions.map((a) => a.id).join("/")} rewardBasis=${t.evaluationCriteria.rewardBasis}`);
  console.log("  ② 环境状态 L137：accounts{客户→线路 roamingEnabled/dataGB} + device{location/airplaneMode/deviceRoaming/speedTest}；新一轮 = resetToBaseline() 恢复基础数据 + initializationActions 建立故障");
  console.log(`  ③ 工具接口 L139：客服侧 ${AGENT_TOOLS.map((t) => t.name).join("/")}（查询与操作分离，无“一键修复”工具）｜用户侧 ${USER_TOOLS.map((t) => t.name).join("/")}（双控 L66：只有用户侧工具能动设备）`);
  console.log("  ④ Rubric L141：逐条 envAssertions 程序化检查 envState，rewardBasis=ENV_ASSERTION 只计环境断言（L44-46）");
  console.log(`  ⑤ 执行协议 L143：脚本化客服策略 × 脚本化用户模拟器（knownInfo 直接回答、设备状态调工具后回答），轮预算 ${TURN_BUDGET}，终止原因 natural-stop/budget-exhausted 与得分分开记录`);
  console.log("  初始状态可解性检查（L239：实例是否可解、初始状态是否符合任务定义）");
  // 可解性检查做两件事（L239：实例是否可解、初始状态是否符合任务定义）：初始化后断言必须全 fail
  // （开局非满分，故障确实被建立）；每条断言的 target 必须有工具可达（toolForTarget 的覆盖映射）。
  // 在真正跑任务之前先自检题目本身——评估环境自身的健全性也要被检查。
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
  // 第 2 遍执行与第 1 遍完全相同的策略：复位正确时两遍从同一初始状态出发，轨迹与得分应逐项一致
  // （对齐 Pi"每次运行互不污染"的隔离思想，harness.ts:283 mkdtemp）——不一致就说明状态没清干净。
  const pass2 = runPass(TASK1, POLICY_T1, 2, true, true);
  printSummary(TASK1, pass2);
  printAssertions(pass2.assertions);
  const consistent = pass1.score === pass2.score;
  console.log(`  runA 两遍得分一致（复位正确）：${pass1.score.toFixed(2)} vs ${pass2.score.toFixed(2)} → ${consistent ? "✔" : "✘"}`);
  console.log("\n[3] runB 复位泄漏：第一遍成功后跳过复位，直接跑第二遍（L137：清理与初始化需要配合）");
  // runB 的第 1 遍与 runA 第 1 遍完全相同（verbose=false：轨迹已打印过，不再重复）；
  // 关键在第 2 遍：POLICY_ZERO 零操作 + reset=false——env 携带上一遍残留，开局预检就该全绿。
  const b1 = runPass(TASK1, POLICY_T1, 1, true, false); // 与 runA 第 1 遍相同的交互，轨迹不再重复打印
  printSummary(TASK1, b1);
  // 残留清单三项全是上一遍的产物：speedTest 也在其中——泄漏的不只是"设置"，还有"验收凭据"，
  // 即使新策略从不测速，A3 也照过；复位不干净会让假阳性带着凭据通过（比崩溃更危险）。
  const leftover = { airplaneMode: env.device.airplaneMode, deviceRoaming: env.device.deviceRoaming, speedTest: env.device.speedTest };
  console.log(`  第二遍开始前未复位，残留状态：airplaneMode=${leftover.airplaneMode} deviceRoaming=${leftover.deviceRoaming} speedTest=${JSON.stringify(leftover.speedTest)}（全是上一遍遗留）`);
  // 零操作策略把"残留状态替模型干活"推到极致：若本轮得满分，说明评分测到的是上一遍的清理残留
  // 而不是本轮的诊断与修复——这就是 L137 要求"清理与初始化需要配合"的原因。
  const b2 = runPass(TASK1, POLICY_ZERO, 2, false, false); // 零操作策略，不执行任何工具
  console.log("  第二遍开局断言预检（未做任何操作即已满足）→");
  printAssertions(b2.pre);
  printSummary(TASK1, b2);
  console.log("  ⚠ 复位泄漏警告：零操作得满分 = 假阳性。上一遍的设置变化进入本轮（L137），得分不再测“诊断+修复”，只测到了残缺的清理。");
  console.log("\n[4] runC 断言诊断：任务1 但客服策略跳过“引导测速”这步");
  // runC 用"砍掉最后一步引导"制造单断言失败：A1/A2 照过、A3 失败——断言粒度细到单条，
  // 诊断才能落到"未引导测速"这一具体动作缺口（L277），而不是笼统的"任务失败"。
  const c1 = runPass(TASK1, POLICY_NO_SPEEDTEST, 1, true, true);
  printSummary(TASK1, c1);
  console.log("  断言明细（L277：程序化检查提供诊断信息）→");
  printAssertions(c1.assertions);
  // 把"哪条断言失败"与"轨迹里缺了哪个动作"连起来才是诊断（L277 末句）：单有失败列表只是现象，
  // 结合"runSpeedTest 从未被调用"这一轨迹事实，才能给出可执行的修复线索。
  const failed = c1.assertions.filter((a) => !a.pass);
  console.log(`  诊断：失败断言 ${failed.map((f) => f.id).join("/")}（实际=${failed.map((f) => f.actual).join("；")}）↔ 轨迹中 runSpeedTest 从未被调用 → 问题定位到“未引导测速”，而不是笼统的任务失败。`);
  // env-report.json 落盘三种运行的结构化证据（预检断言、逐遍摘要、失败断言与诊断）：
  // 控制台只为 runB 打印开局预检；runA 侧的 0/3 预检在 runA.passes[1].preAssertions 里机器可查。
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
