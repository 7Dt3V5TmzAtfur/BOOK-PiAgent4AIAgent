// ============================================================================
// 05-orchestration —— 工作流 vs 自主 Agent 的取舍（chapter1.md §编排模式 L453-505）
//
// 验证：同一任务「订下周三 北京→上海 直飞、≤¥1200」在两条路由下各跑一遍。
// 路由 A 工作流：预定义代码路径（书 L463-476），只编码两个分支，遇「已取消」
//   这一未设计例外即停止；路由 B 自主循环：观测驱动（书 L499-505 图1-6），
//   观测到取消后改道（按预设偏好改选转机），交付前过完成验证器。
//
// 确定性内存模拟：零依赖、无网络、不调用 LLM（needsLLM=false，无回退需求）。
// LLM 常量按平台约定备查，本 demo 不使用：
const BASE_URL = "http://127.0.0.1:3065/v1"; // 未使用
const API_KEY = "123456789";                 // 未使用
const MODEL = "sn-deepseek-v4-1-flash-1017"; // 未使用

const BUDGET = 1200;                        // 用户约束：直飞 ≤¥1200
const PREFERENCE = "无直飞时接受最便宜转机"; // 预设用户偏好（改道的依据）
const MAX_STEPS = 12;                       // 自主循环步数预算（书 L503「限制这项任务可以使用的时间或资源」）

// ---------- 观测类型 ----------
type FlightStatus = "正常" | "已取消";
interface Flight { id: string; direct: boolean; price: number; status: FlightStatus }
type ObsKind = "INIT" | "SEARCHED" | "SELECTED" | "NEED_LOGIN" | "LOGGED_IN" | "FLIGHT_CANCELLED" | "PAID" | "TICKETED" | "HARNESS_FEEDBACK";
interface Obs { kind: ObsKind; text: string; flights?: Flight[]; amount?: number; ticket?: string }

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
        flights: flights.map((f) => ({ ...f })),
        text: `共 ${flights.length} 班：${flights.map(fmtFlight).join("；")}`,
      };
    },
    login(): Obs {
      loggedIn = true;
      // 未设计例外（书 L476「航班取消后需要重新比较方案」）：环境在登录成功后把
      // MU5101 置为「已取消」。该事件不通知任何一方，只能靠下一次支付/观测被发现。
      const mu = flights.find((f) => f.id === "MU5101")!;
      mu.status = "已取消";
      return { kind: "LOGGED_IN", text: "登录成功（环境侧事件：MU5101 已被置为「已取消」——两条路由都尚未观测到）" };
    },
    pay(id: string): Obs {
      const f = flights.find((x) => x.id === id)!;
      if (!loggedIn) return { kind: "NEED_LOGIN", text: `支付 ${id} 被拒：NEED_LOGIN（首次支付需先登录）` };
      if (f.status === "已取消") return { kind: "FLIGHT_CANCELLED", text: `支付 ${id} 失败：航班状态 [已取消]` };
      return { kind: "PAID", amount: f.price, text: `支付成功：${id} ¥${f.price}（支付凭证 PAY-${id}）` };
    },
    confirm(id: string): Obs {
      return { kind: "TICKETED", ticket: `TKT-${id}`, text: `出票成功：${id}，出票凭证 TKT-${id}` };
    },
  };
}

// ---------- 路由 A：工作流（预定义分支，书 L463-476 四节点简化） ----------
function routeA(out: (s?: string) => void): number {
  const log = (s: string) => out("    " + s);
  let steps = 0;
  const node = (s: string) => { steps++; log(s); };
  log("流程：查航班 → 规则选航班 → 支付 → 出票确认；预定义分支仅两个：① NEED_LOGIN→登录后重试 ② 超预算→失败退出报告");
  const env = makeEnv();
  const done: string[] = [];

  node("[A1] 节点① 查航班");
  const obs1 = env.search();
  log(`     观测：${obs1.text}`);
  done.push("查航班 ✓");

  node("[A2] 节点② 规则选航班（硬编码：直飞且 ≤¥1200，取最低价）");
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
interface Memory { selected: Flight | null; paid: { id: string; amount: number } | null; ticket: string | null; prefApproved: boolean }
type Action = "search" | "select" | "login" | "pay" | "confirm" | "end";

// 策略表：脚本替身模拟 LLM 决策 —— 确定性 if/else，按最新观测从动作集选下一步
//（对应书 L501「自主 Agent 根据任务进展和环境反馈选择下一步」；真实系统由 LLM 承担）
function policy(obs: Obs, m: Memory): Action {
  if (obs.kind === "INIT") return "search";               // 无观测 → 先查航班
  if (obs.kind === "HARNESS_FEEDBACK") return "confirm";  // Harness 说缺什么就补什么（书 L505）
  if (obs.kind === "FLIGHT_CANCELLED") return "search";   // 观测到「已取消」→ 回到 search 重新比较方案
  if (obs.kind === "NEED_LOGIN") return "login";
  if (obs.kind === "PAID") return "end";                  // 已付款就尝试收尾（可能还没出票 —— 交给验证器把关）
  if (obs.kind === "TICKETED") return "end";
  if (obs.kind === "LOGGED_IN") return "pay";             // 登录成功 → 重试支付
  if (obs.kind === "SELECTED") return "pay";
  return m.selected === null ? "select" : "pay";          // SEARCHED：没选就选，选好了就付
}

// 自主侧选票规则：直飞 ≤¥1200 取最低价；不可得时按预设偏好改选最便宜转机
//（书 L501 是「询问用户是否接受转机」，本 demo 用预设偏好代替这次询问）
function choose(obs: Obs): { flight: Flight | null; reason: string } {
  const fs = obs.flights ?? [];
  const direct = fs.filter((f) => f.direct && f.price <= BUDGET && f.status === "正常").sort((a, b) => a.price - b.price)[0];
  if (direct) return { flight: direct, reason: `直飞 ≤¥${BUDGET} 可得，取最低价 ${direct.id} ¥${direct.price}` };
  const blockers = fs.filter((f) => f.direct).map((f) => `${f.id} ¥${f.price} ${f.price > BUDGET ? "超预算" : "已取消"}`).join("、");
  const transfer = fs.filter((f) => !f.direct && f.status === "正常").sort((a, b) => a.price - b.price)[0];
  if (transfer) return { flight: transfer, reason: `直飞 ≤¥${BUDGET} 不可得（${blockers}）→ 按预设偏好「${PREFERENCE}」改选 ${transfer.id} ¥${transfer.price}` };
  return { flight: null, reason: "无可用航班" };
}

// 完成验证器（书 L505：验证通过才交付；缺少必要产物时 Harness 告诉模型还缺什么）
function verifyItems(m: Memory) {
  const prefDetail = m.selected === null ? "尚未选航班"
    : m.selected.direct ? "直飞"
    : `非直飞（${m.selected.id}）→ 直飞 ≤¥${BUDGET} 不可得，命中预设偏好「${PREFERENCE}」`;
  return [
    { label: "出票凭证存在", miss: "出票凭证", ok: m.ticket !== null, detail: m.ticket ?? "尚未出票" },
    { label: `金额 ≤ 预算 ¥${BUDGET}`, miss: `金额 ≤ ¥${BUDGET}`, ok: m.paid !== null && m.paid.amount <= BUDGET, detail: m.paid ? `${m.paid.id} ¥${m.paid.amount}` : "尚未支付" },
    { label: "直飞或偏好批准", miss: "直飞或偏好批准", ok: m.selected !== null && (m.selected.direct || m.prefApproved), detail: prefDetail },
  ];
}

function routeB(out: (s?: string) => void): { steps: number; delivered: boolean; divert: string; summary: string } {
  const log = (s: string) => out("    " + s);
  log(`循环：while 步数 < ${MAX_STEPS}（预算检查）：observe(env) → 策略表选动作 → 执行并打印「动作→观测」；交付前运行完成验证器（书 L505）`);
  const env = makeEnv();
  let obs: Obs = { kind: "INIT", text: "任务开始，尚无观测" };
  const m: Memory = { selected: null, paid: null, ticket: null, prefApproved: false };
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
      const items = verifyItems(m);
      const missing = items.filter((i) => !i.ok).map((i) => i.miss);
      if (missing.length > 0) {
        log(`[自主 步骤${step}] 尝试交付 → [Harness 反馈] 缺少：${missing.join("、")}（继续循环）`);
        obs = { kind: "HARNESS_FEEDBACK", text: `缺少：${missing.join("、")}` };
        continue;
      }
      log(`[自主 步骤${step}] 交付 → 完成验证器逐项检查：`);
      for (const i of items) log(`     ${i.ok ? "✓" : "✗"} ${i.label}：${i.detail}`);
      log(`     交付结论：已出票 ${m.paid!.id} ¥${m.paid!.amount} ≤ 预算 ¥${BUDGET}，凭证 ${m.ticket}`);
      log(`     变更说明：${changeNote ?? "无（按原计划交付）"}`);
      log(`     （预算检查：${step}/${MAX_STEPS} 步，未超限）`);
      delivered = true;
      break;
    }
    if (action === "search") obs = env.search();
    else if (action === "select") {
      const c = choose(obs);
      if (c.flight === null) { log(`[自主 步骤${step}] select → 观测：${c.reason}，无可交付方案，停止`); stopReason = `无可交付方案（步骤 ${step}）`; break; }
      m.selected = { ...c.flight };
      if (!c.flight.direct) { m.prefApproved = true; changeNote = c.reason; changedToTransfer = true; }
      obs = { kind: "SELECTED", text: `选中 ${c.flight.id} ${c.flight.direct ? "直飞" : "转机"} ¥${c.flight.price} —— ${c.reason}` };
    }
    else if (action === "login") obs = env.login();
    else if (action === "pay") {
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
  if (!delivered) { // 书 L505：达到最大轮数时保存进度，报告未完成部分
    stopReason ??= `达到步数预算 ${MAX_STEPS}`;
    log(`[自主] ${stopReason}，仍未交付 —— 保存进度，报告未完成部分`);
    log(`    进度：selected=${m.selected?.id ?? "无"}；paid=${m.paid ? `${m.paid.id} ¥${m.paid.amount}` : "无"}；ticket=${m.ticket ?? "无"}`);
  }
  const divert = sawCancel
    ? (changedToTransfer ? `观测取消 → 回 search → 按偏好改选 ${m.selected?.id ?? "转机"}` : "观测取消 → 回 search → 重新选票")
    : "无（未遇取消例外）";
  const summary = delivered ? `交付 ${m.paid!.id} ¥${m.paid!.amount}；完成验证 3/3 ✓` : `未交付（${stopReason}）`;
  return { steps: step, delivered, divert, summary };
}

// ---------- 对比表（中文按显示宽度 2 对齐） ----------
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
const aSteps = routeA(out);
out("");
out("[3] 路由 B：自主循环（观测驱动 + 完成验证，书 L499-505 图1-6）");
const b = routeB(out);
out("");
out("[4] 两条路由并排对比（同一任务、同一环境埋点）");
printTable(out, aSteps, b);
out("");
out("[5] 机制句摘录（ai-agent-book/book/chapter1.md）");
out("    L455：收到用户请求后，谁来决定下一步？单次模型调用适合已有资料足够、交付物明确的任务；固定步骤反复出现时，程序可以把它们组织成工作流；需要根据环境反馈更改路径时，可以把选择权交给模型。");
out("    L459：结构的复杂度应由业务约束和实际失败驱动。（Manus：“Less structure, more intelligence.”）");
out("    L476：要让固定流程处理好例外，开发者需要提前设计相应分支。……用户在付款阶段改变行程，或航班取消后需要重新比较方案时，系统只能沿已设计的分支处理，或把控制权交给人工。任务中的例外越多，维护这些分支的成本越高。");
out("    L628：编排应从简单方案开始，按需要增加复杂度。优先尝试单次调用；需要多个固定步骤时采用工作流，需要根据反馈调整路径时再引入自主 Agent。");
out("");
out("demo 完成");
