// ============================================================================
// 05-orchestration —— 工作流 vs 自主 Agent 的取舍（chapter1.md §编排模式 L453-505）
//
// 验证：同一任务「订下周三 北京→上海 直飞、≤¥1200」在两条路由下各跑一遍。
// 路由 A 工作流：预定义代码路径（书 L463-476），只编码两个分支，遇「已取消」
//   这一未设计例外即停止；路由 B 自主循环：观测驱动（书 L499-505 图1-6），
//   观测到取消后改道（按预设偏好改选转机），交付前过完成验证器。
//
// 确定性内存模拟：零依赖、无网络、不调用 LLM（needsLLM=false，无回退需求）。
//
// 机制地图（按 [1]-[6] 顺序读码）：
//   [1] 常量与观测类型：任务约束（BUDGET）、预设偏好（PREFERENCE）、步数预算（MAX_STEPS）；
//       观测枚举覆盖图1-6 两条回路的输入（FLIGHT_CANCELLED / HARNESS_FEEDBACK）
//   [2] makeEnv()：有状态内存环境，两处埋点（首刷 NEED_LOGIN、登录后 MU5101 静默置为已取消）
//   [3] routeA()：工作流——分支编码期已枚举，只编码 ①NEED_LOGIN ②超预算，遇"已取消"即停（书 L463-476）
//   [4] policy()/choose()：自主侧策略——"观测 → 可行动作"映射与改道依据（书 L455/L501）
//   [5] verifyItems() + routeB()：完成验证器（缺什么告知什么，书 L505）+ 观测驱动主循环
//   [6] 对比表 + 机制句摘录（L455/L459/L476/L628）
//
// LLM 常量按平台约定备查，本 demo 不使用：
const BASE_URL = "http://127.0.0.1:3065/v1"; // 未使用
const API_KEY = "123456789";                 // 未使用
const MODEL = "sn-deepseek-v4-1-flash-1017"; // 未使用

const BUDGET = 1200;                        // 用户约束：直飞 ≤¥1200
const PREFERENCE = "无直飞时接受最便宜转机"; // 预设用户偏好（改道的依据）
const MAX_STEPS = 12;                       // 自主循环步数预算（书 L503「限制这项任务可以使用的时间或资源」）
// 预算是自主循环不可省略的安全带：改为 5 会在观测到取消的下一步搜索前耗尽预算，触发
// 书 L505"保存进度、报告未完成部分"分支（README 手工实验 1）。工作流 A 无需此预算——
// 它的步数在编码期就是常数，这本身就是两种编排模式的差异之一。

// ---------- 观测类型 ----------
// 观测枚举是两条回路的输入面：FLIGHT_CANCELLED 供左回路（工具结果驱动改道）、
// HARNESS_FEEDBACK 供右回路（验收发现缺产物）——对应书 L499-505 图1-6。
type FlightStatus = "正常" | "已取消";
interface Flight { id: string; direct: boolean; price: number; status: FlightStatus }
type ObsKind = "INIT" | "SEARCHED" | "SELECTED" | "NEED_LOGIN" | "LOGGED_IN" | "FLIGHT_CANCELLED" | "PAID" | "TICKETED" | "HARNESS_FEEDBACK";
interface Obs { kind: ObsKind; text: string; flights?: Flight[]; amount?: number; ticket?: string }
// Obs 的载荷字段按动作需要携带：flights 供选票决策、amount/ticket 供 Memory 沉淀与完成验证。
// kind 是策略表分派的键——"观测稀疏化"（mapping.md §观测空间 L47）的最小版：把可能改变
// 下一步行动的变化提炼成类型化观测，而不是把环境全量倒给决策者。

const fmtFlight = (f: Flight) => `${f.id} ${f.direct ? "直飞" : "转机"} ¥${f.price} [${f.status}]`;

// ---------- 有状态内存环境（每次 makeEnv() 都从同一初始状态出发，保证输出确定性） ----------
function makeEnv() {
  const flights: Flight[] = [
    { id: "CA1501", direct: true, price: 1250, status: "正常" },
    { id: "MU5101", direct: true, price: 1180, status: "正常" },
    { id: "KA8907", direct: false, price: 980, status: "正常" },
  ];
  let loggedIn = false;
  return {
    search(): Obs {
      return {
        kind: "SEARCHED",
        // 观测带航班快照的浅拷贝：调用方拿到的列表改不动环境内部状态——观测是读，不是引用。
        flights: flights.map((f) => ({ ...f })),
        text: `共 ${flights.length} 班：${flights.map(fmtFlight).join("；")}`,
      };
    },
    login(): Obs {
      loggedIn = true;
      // 未设计例外（书 L476「航班取消后需要重新比较方案」）：环境在登录成功后把
      // MU5101 置为「已取消」。该事件不通知任何一方，只能靠下一次支付/观测被发现。
      // 埋点只改环境状态——例外必须由观测"撞见"：A 在 [A5] 重试支付处撞见并死亡，
      // B 在 pay 观测处撞见后回 search（README"观察什么"第 1 条：变量是有没有再决策回路）。
      const mu = flights.find((f) => f.id === "MU5101")!;
      mu.status = "已取消";
      return { kind: "LOGGED_IN", text: "登录成功（环境侧事件：MU5101 已被置为「已取消」——两条路由都尚未观测到）" };
    },
    pay(id: string): Obs {
      // 已取消的航班拒绝支付：这一步把"埋点"变成"观测"——谁在这里读到观测，谁就有机会改道。
      const f = flights.find((x) => x.id === id)!;
      if (!loggedIn) return { kind: "NEED_LOGIN", text: `支付 ${id} 被拒：NEED_LOGIN（首次支付需先登录）` };
      if (f.status === "已取消") return { kind: "FLIGHT_CANCELLED", text: `支付 ${id} 失败：航班状态 [已取消]` };
      return { kind: "PAID", amount: f.price, text: `支付成功：${id} ¥${f.price}（支付凭证 PAY-${id}）` };
    },
    confirm(id: string): Obs {
      // 出票无失败路径（只要付过款就能成功）：真实系统的锁座→支付→出票顺序与补偿路径
      // 未模拟（书 L472；README 边界条目）——demo 聚焦"改道"这一条主线。
      return { kind: "TICKETED", ticket: `TKT-${id}`, text: `出票成功：${id}，出票凭证 TKT-${id}` };
    },
  };
}

// ---------- 路由 A：工作流（预定义分支，书 L463-476 四节点简化） ----------
// 工作流的每个岔路在编码期已枚举（书 L463"通过预定义的代码路径组织模型和工具"）。
// 本 demo 只编码两个分支：① NEED_LOGIN→登录重试（会被触发）② 超预算→失败报告（已编码、
// 本场景未触发）；"航班取消→重新比较方案"没有分支——这正是书 L476 的未设计例外。
// 工作流的优势也真实存在：每一步可静态检查（L474"流程控制明确"），失败报告能精确说出卡在哪。
function routeA(out: (s?: string) => void): number {
  const log = (s: string) => out("    " + s);
  let steps = 0;
  const node = (s: string) => { steps++; log(s); };
  log("流程：查航班 → 规则选航班 → 支付 → 出票确认；预定义分支仅两个：① NEED_LOGIN→登录后重试 ② 超预算→失败退出报告");
  const env = makeEnv();
  // done 收集已完成步骤：工作流失败报告要精确列出"走到哪"，靠的就是这种显式记账——
  // 自主循环的对应物是 Memory（但 Memory 服务于验证，done 服务于失败归因）。
  const done: string[] = [];

  node("[A1] 节点① 查航班");
  const obs1 = env.search();
  log(`     观测：${obs1.text}`);
  done.push("查航班 ✓");

  node("[A2] 节点② 规则选航班（硬编码：直飞且 ≤¥1200，取最低价）");
  // 这条过滤规则与自主侧 choose() 的第一分支逻辑完全相同——两种路由的差异不在"选票规则"，
  // 而在"例外发生后有没有重新决策的回路"（README"观察什么"第 1 条）。
  const cands = (obs1.flights ?? []).filter((f) => f.direct && f.price <= BUDGET && f.status === "正常").sort((a, b) => a.price - b.price);
  if (cands.length === 0) {
    log("     无直飞 ≤¥1200 → 命中预定义分支②：超预算 → 失败退出报告");
    log("[工作流] 超预算，按分支②退出");
    return steps;
  }
  const pick = cands[0];
  log(`     选中：${pick.id} ¥${pick.price}（${pick.direct ? "直飞" : "转机"}）`);
  done.push(`选航班 ✓（${pick.id} ¥${pick.price}）`);

  node(`[A3] 节点③ 支付 ${pick.id}`);
  let obs = env.pay(pick.id);
  log(`     观测：${obs.text}`);
  if (obs.kind === "NEED_LOGIN") {
    // 分支①是"已设计例外"：首次支付需登录这一规则，开发者预先知道并写好了处理路径——
    // 工作流在此类例外上与自主循环同样鲁棒（README 目标段：它由两条路由按已设计分支处理）。
    log("     命中预定义分支① NEED_LOGIN → 登录后重试");
    done.push("支付首试 ✗（NEED_LOGIN）→ 分支①登录");
    node("[A4] 节点③-a 登录");
    const obs2 = env.login();
    log(`     观测：${obs2.text}`);
    done.push("登录 ✓");
    node(`[A5] 节点③-b 重试支付 ${pick.id}`);
    const obs3 = env.pay(pick.id);
    log(`     观测：${obs3.text}`);
    if (obs3.kind !== "PAID") {
      // 书 L476：工作流只能沿已设计的分支处理，「航班取消→重新比较方案」没有对应分支 → 立即停止
      // 失败报告是"把控制权交给人工"（L476）的工作流形态：已完成步骤、分支盘点、卡点俱全——
      // 流程控制明确（L474）的好处在这里兑现：失败可精确归因，但也止步于此。
      log("");
      log("[工作流] 未设计此分支：航班已取消");
      log("    —— 工作流失败报告 ——");
      log(`    已完成步骤：${done.join("；")}；重试支付 ✗`);
      log("    预定义分支盘点：分支① NEED_LOGIN（已触发）；分支② 超预算（已编码，本场景未触发）；「航班取消→重新比较方案」：无此分支");
      log("    卡点：重试支付观测到 MU5101「已取消」，节点④ 出票确认不可达，工作流无法自行改道");
      log("    最终交付：无");
      return steps;
    }
    obs = obs3;
  }
  done.push(`支付 ✓（¥${obs.amount}）`);
  node("[A6] 节点④ 出票确认");
  const obs4 = env.confirm(pick.id);
  log(`     观测：${obs4.text}`);
  return steps;
}

// ---------- 路由 B：自主循环（观测驱动 + 完成验证，书 L499-505 图1-6） ----------
// Memory 是任务状态的四格账本：selected/paid/ticket 对应完成验证的三项产物检查，
// prefApproved 单独记录"偏好是否批准过转机"——验证器第 3 项的证据，不能靠重读观测恢复。
interface Memory { selected: Flight | null; paid: { id: string; amount: number } | null; ticket: string | null; prefApproved: boolean }
// Action 末位的 "end" 不是环境动作：它是"模型想收尾"的信号，触发右回路的完成验证。
type Action = "search" | "select" | "login" | "pay" | "confirm" | "end";

// 策略表：脚本替身模拟 LLM 决策 —— 确定性 if/else，按最新观测从动作集选下一步
//（对应书 L501「自主 Agent 根据任务进展和环境反馈选择下一步」；真实系统由 LLM 承担）
// 每个分支都是"观测 → 可行动作"的映射：鲁棒性来自映射的完备性而非循环本身——删掉
// FLIGHT_CANCELLED→search 这一行（或 choose() 的转机回退），自主循环同样会像工作流一样停摆
//（README 手工实验 2）。
function policy(obs: Obs, m: Memory): Action {
  if (obs.kind === "INIT") return "search";               // 无观测 → 先查航班
  if (obs.kind === "HARNESS_FEEDBACK") return "confirm";  // Harness 说缺什么就补什么（书 L505）
  if (obs.kind === "FLIGHT_CANCELLED") return "search";   // 观测到「已取消」→ 回到 search 重新比较方案
  // NEED_LOGIN→login 与工作流分支①同一语义，但这里由观测驱动、写法只有一行——
  // 自主侧把"已设计例外"降格成普通观测处理。
  if (obs.kind === "NEED_LOGIN") return "login";
  if (obs.kind === "PAID") return "end";                  // 已付款就尝试收尾（可能还没出票 —— 交给验证器把关）
  if (obs.kind === "TICKETED") return "end";
  if (obs.kind === "LOGGED_IN") return "pay";             // 登录成功 → 重试支付
  if (obs.kind === "SELECTED") return "pay";
  return m.selected === null ? "select" : "pay";          // SEARCHED：没选就选，选好了就付
}

// 自主侧选票规则：直飞 ≤¥1200 取最低价；不可得时按预设偏好改选最便宜转机
//（书 L501 是「询问用户是否接受转机」，本 demo 用预设偏好代替这次询问）
// 预设偏好是改道的唯一合法依据：偏好进入代码的位置决定它是护栏（verifyItems 第 3 项）
// 还是默认值（这里的回退分支）——同样的观测，偏好是"只要直飞"的用户会得到不同交付物。
function choose(obs: Obs): { flight: Flight | null; reason: string } {
  const fs = obs.flights ?? [];
  const direct = fs.filter((f) => f.direct && f.price <= BUDGET && f.status === "正常").sort((a, b) => a.price - b.price)[0];
  // 第一分支与 routeA 的硬编码过滤完全同逻辑：直飞可得时两种编排给出的答案一致——
  // 分歧只在例外发生后才出现。
  if (direct) return { flight: direct, reason: `直飞 ≤¥${BUDGET} 可得，取最低价 ${direct.id} ¥${direct.price}` };
  const blockers = fs.filter((f) => f.direct).map((f) => `${f.id} ¥${f.price} ${f.price > BUDGET ? "超预算" : "已取消"}`).join("、");
  // blockers 把"为什么直飞不可得"逐班写清：改道理由可解释、可审计（对比表第 4 列的数据来源）。
  const transfer = fs.filter((f) => !f.direct && f.status === "正常").sort((a, b) => a.price - b.price)[0];
  if (transfer) return { flight: transfer, reason: `直飞 ≤¥${BUDGET} 不可得（${blockers}）→ 按预设偏好「${PREFERENCE}」改选 ${transfer.id} ¥${transfer.price}` };
  return { flight: null, reason: "无可用航班" };
}

// 完成验证器（书 L505：验证通过才交付；缺少必要产物时 Harness 告诉模型还缺什么）
// 三项检查 = 该任务的人工验收清单（README 边界条目：真实 Harness 需按任务定义，第五、七章展开）。
// miss 字段即"缺什么告知什么"的反馈内容——右回路把 missing 转成 HARNESS_FEEDBACK 观测。
function verifyItems(m: Memory) {
  const prefDetail = m.selected === null ? "尚未选航班"
    : m.selected.direct ? "直飞"
    : `非直飞（${m.selected.id}）→ 直飞 ≤¥${BUDGET} 不可得，命中预设偏好「${PREFERENCE}」`;
  return [
    // 每项 = {label 检查名, miss 缺失时告知的产物名, ok 布尔, detail 证据}：
    // miss 直接变成 HARNESS_FEEDBACK 的文案（右回路"缺什么告知什么"），detail 打进交付结论。
    { label: "出票凭证存在", miss: "出票凭证", ok: m.ticket !== null, detail: m.ticket ?? "尚未出票" },
    { label: `金额 ≤ 预算 ¥${BUDGET}`, miss: `金额 ≤ ¥${BUDGET}`, ok: m.paid !== null && m.paid.amount <= BUDGET, detail: m.paid ? `${m.paid.id} ¥${m.paid.amount}` : "尚未支付" },
    { label: "直飞或偏好批准", miss: "直飞或偏好批准", ok: m.selected !== null && (m.selected.direct || m.prefApproved), detail: prefDetail },
  ];
}

function routeB(out: (s?: string) => void): { steps: number; delivered: boolean; divert: string; summary: string } {
  const log = (s: string) => out("    " + s);
  // 自主循环骨架（书 L499-505 图1-6）：observe → 策略 → 动作 → 观测。策略表是 LLM 的替身——
  // 真实系统换成 LLM 后路径不再可静态枚举，这正是 L455 三分法的取舍点（对照 L423"保持简单"）。
  // 交付前的完成验证器对应 pi 的 finishTurn 决策钩子（pi/packages/agent/src/agent-loop.ts:295-301，
  // README Pi 对照段：pi 把"何时结束"做成可插拔决策，demo 写成固定验证器）。
  log(`循环：while 步数 < ${MAX_STEPS}（预算检查）：observe(env) → 策略表选动作 → 执行并打印「动作→观测」；交付前运行完成验证器（书 L505）`);
  const env = makeEnv();
  let obs: Obs = { kind: "INIT", text: "任务开始，尚无观测" };
  const m: Memory = { selected: null, paid: null, ticket: null, prefApproved: false };
  // 四个轨迹标记供对比表取数：changeNote 记录改道理由，sawCancel/changedToTransfer 描述
  // 是否遭遇例外、如何处置——对比表第 4 列"异常处理结果"由此动态生成。
  let changeNote: string | null = null;
  let delivered = false;
  let sawCancel = false;
  let changedToTransfer = false;
  let stopReason: string | null = null;
  let step = 0;
  while (step < MAX_STEPS) { // 预算检查（图1-6：两条回路都经过预算检查）
    step += 1;
    const action = policy(obs, m);
    if (action === "end") {
      // 模型准备结束（图1-6 右回路）：Harness 检查所需产物是否齐全
      // 缺什么告知什么（书 L505）：missing 转成 HARNESS_FEEDBACK 观测，策略表下一步就补什么——
      // 步骤 9 的 confirm 由此而来：付款成功 ≠ 可以交付，过早收尾被验证器拦下。
      const items = verifyItems(m);
      const missing = items.filter((i) => !i.ok).map((i) => i.miss);
      if (missing.length > 0) {
        log(`[自主 步骤${step}] 尝试交付 → [Harness 反馈] 缺少：${missing.join("、")}（继续循环）`);
        obs = { kind: "HARNESS_FEEDBACK", text: `缺少：${missing.join("、")}` };
        continue;
      }
      log(`[自主 步骤${step}] 交付 → 完成验证器逐项检查：`);
      // 逐项打勾交付：交付结论必须能从 Memory 证据重建（金额/凭证/偏好批准），
      // 而不是复述模型的话——与 03-harness-loop 的完成验证同一原则。
      for (const i of items) log(`     ${i.ok ? "✓" : "✗"} ${i.label}：${i.detail}`);
      log(`     交付结论：已出票 ${m.paid!.id} ¥${m.paid!.amount} ≤ 预算 ¥${BUDGET}，凭证 ${m.ticket}`);
      log(`     变更说明：${changeNote ?? "无（按原计划交付）"}`);
      log(`     （预算检查：${step}/${MAX_STEPS} 步，未超限）`);
      delivered = true;
      break;
    }
    if (action === "search") obs = env.search();
    else if (action === "select") {
      // select 是策略表里唯一"做决定"的动作：选票结果连同理由写进观测与 Memory。
      const c = choose(obs);
      if (c.flight === null) { log(`[自主 步骤${step}] select → 观测：${c.reason}，无可交付方案，停止`); stopReason = `无可交付方案（步骤 ${step}）`; break; }
      m.selected = { ...c.flight };
      // 非直飞选中即视为偏好批准（PREFERENCE 代替了书 L501 的询问用户）：改道事实在这里
      // 一次性写入 Memory 与 changeNote，完成验证第 3 项读的就是这个标志。
      if (!c.flight.direct) { m.prefApproved = true; changeNote = c.reason; changedToTransfer = true; }
      obs = { kind: "SELECTED", text: `选中 ${c.flight.id} ${c.flight.direct ? "直飞" : "转机"} ¥${c.flight.price} —— ${c.reason}` };
    }
    else if (action === "login") obs = env.login();
    else if (action === "pay") {
      // 左回路入口：pay 观测到 FLIGHT_CANCELLED → 记 sawCancel、作废已选方案——
      // 下一轮 policy(obs) 因观测为取消而返回 search（步骤 5→6 的改道就发生在这一格）。
      obs = env.pay(m.selected!.id);
      if (obs.kind === "PAID") m.paid = { id: m.selected!.id, amount: obs.amount! };
      if (obs.kind === "FLIGHT_CANCELLED") { sawCancel = true; m.selected = null; } // 已选方案作废，重新比较
    }
    else if (action === "confirm") {
      obs = env.confirm(m.paid!.id);
      if (obs.kind === "TICKETED") m.ticket = obs.ticket!;
    }
    log(`[自主 步骤${step}] ${action} → 观测：${obs.text}`);
  }
  // 未交付出口 = 书 L505 的未完成报告分支：保存进度（Memory 就是"进度"）、报告缺什么。
  // 本场景默认不触发；MAX_STEPS 改 5 可覆盖（README 手工实验 1）。
  if (!delivered) { // 书 L505：达到最大轮数时保存进度，报告未完成部分
    stopReason ??= `达到步数预算 ${MAX_STEPS}`;
    log(`[自主] ${stopReason}，仍未交付 —— 保存进度，报告未完成部分`);
    log(`    进度：selected=${m.selected?.id ?? "无"}；paid=${m.paid ? `${m.paid.id} ¥${m.paid.amount}` : "无"}；ticket=${m.ticket ?? "无"}`);
  }
  // 汇总字段供对比表与 [4] 段引用：divert 三态（未遇例外/回 search 重选/按偏好改道）——
  // 表格里"异常处理结果"一列的措辞不写死，改常量做实验后如实跟随。
  const divert = sawCancel
    ? (changedToTransfer ? `观测取消 → 回 search → 按偏好改选 ${m.selected?.id ?? "转机"}` : "观测取消 → 回 search → 重新选票")
    : "无（未遇取消例外）";
  const summary = delivered ? `交付 ${m.paid!.id} ¥${m.paid!.amount}；完成验证 3/3 ✓` : `未交付（${stopReason}）`;
  return { steps: step, delivered, divert, summary };
}

// ---------- 对比表（中文按显示宽度 2 对齐） ----------
// 对比表第 4、5 列由路由 B 的实际运行结果动态生成（divert/summary），手工实验改动常量后
// 表格如实反映，不会与正文脱节（README 会得到什么结果第 [4] 条）。
function dwidth(s: string): number { let w = 0; for (const ch of s) w += (ch.codePointAt(0) ?? 0) > 0x2e7f ? 2 : 1; return w; }
function pad(s: string, n: number): string { return s + " ".repeat(Math.max(0, n - dwidth(s))); }

function printTable(out: (s?: string) => void, aSteps: number, b: { steps: number; delivered: boolean; divert: string; summary: string }): void {
  const head = ["路由", "步骤数", "分支来源", "异常处理结果", "最终交付与验证结论"];
  const rows = [
    ["A 工作流", String(aSteps), "预定义（仅分支①②已编码）", "「已取消」无分支 → 立即停止", "未交付：失败报告（卡点=重试遇已取消）"],
    ["B 自主循环", String(b.steps), "运行时观测驱动", b.divert, b.summary],
  ];
  const widths = head.map((h, i) => Math.max(dwidth(h), ...rows.map((r) => dwidth(r[i]))));
  const sep = "  ";
  out("    " + head.map((h, i) => pad(h, widths[i])).join(sep));
  out("    " + widths.map((w) => "-".repeat(w)).join("  "));
  for (const r of rows) out("    " + r.map((c, i) => pad(c, widths[i])).join(sep));
}

// ---------- 主流程 ----------
const out = (s = "") => console.log(s);

out("[1] 环境初始化（有状态内存模拟：无随机、无时钟、无网络、不调用 LLM，输出确定性）");
out(`    任务：订下周三 北京→上海 直飞、≤¥${BUDGET}；预设用户偏好：「${PREFERENCE}」`);
out(`    初始航班表：${makeEnv().search().text}`);
out("    环境埋点：首次支付返回 NEED_LOGIN；登录成功后环境把 MU5101 置为「已取消」（复现书 L476 的未设计例外）");
out("    两条路由从同一初始状态、对同一环境各跑一遍。");
out("");
out("[2] 路由 A：工作流（预定义分支，书 L463-476 四节点简化）");
// 先跑工作流再跑自主循环：两次运行使用同一初始环境（makeEnv 各建一份），保证对比公平。
const aSteps = routeA(out);
out("");
out("[3] 路由 B：自主循环（观测驱动 + 完成验证，书 L499-505 图1-6）");
const b = routeB(out);
out("");
out("[4] 两条路由并排对比（同一任务、同一环境埋点）");
// 并排对比是本 demo 的论点呈现方式：同一埋点在 A 死、在 B 改道——差别只剩"有没有
// 观测→重新决策的回路"与"分支是编码期枚举还是运行期产生"（README"分支来源对比"条目）。
printTable(out, aSteps, b);
out("");
out("[5] 机制句摘录（ai-agent-book/book/chapter1.md）");
// 摘录顺序即论证顺序：L455 三分法（本 demo 的路由依据）→ L459 复杂度由失败驱动 →
// L476 工作流的例外代价（A 的死因）→ L628 小结回到"从简单方案开始"——与 [4] 的并排对比
// 互为论据。
out("    L455：收到用户请求后，谁来决定下一步？单次模型调用适合已有资料足够、交付物明确的任务；固定步骤反复出现时，程序可以把它们组织成工作流；需要根据环境反馈更改路径时，可以把选择权交给模型。");
out("    L459：结构的复杂度应由业务约束和实际失败驱动。（Manus：“Less structure, more intelligence.”）");
out("    L476：要让固定流程处理好例外，开发者需要提前设计相应分支。……用户在付款阶段改变行程，或航班取消后需要重新比较方案时，系统只能沿已设计的分支处理，或把控制权交给人工。任务中的例外越多，维护这些分支的成本越高。");
out("    L628：编排应从简单方案开始，按需要增加复杂度。优先尝试单次调用；需要多个固定步骤时采用工作流，需要根据反馈调整路径时再引入自主 Agent。");
out("");
out("demo 完成");
