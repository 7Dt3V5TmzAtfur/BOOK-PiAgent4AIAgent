// tool.ts —— refund 工具后端：显式错误分类（code + retryable）与"程序修复"包装层
// 书出处：ai-agent-book/book/chapter9.md L190（控制层调整工具路由、重试、熔断）、L223（实验 9-6：
// "修改后的程序根据错误类型决定重试、停止或熔断"）
// 纯进程内模拟：无子进程、无网络、无随机数——瞬态故障由种子哈希确定性决定，回放与现场一致。

export const AMOUNT_CAP = 500; // 单笔退款上限（元）
export const SEED = 20260901; // 种子：决定易超时订单的瞬态故障深度（下见 faultDepth）

// ---------- 显式错误分类：错误对象一律带 code 与 retryable（书 L223："错误类型和重试条件已经能精确判定"） ----------
export type ErrorCode = "OK" | "EPARAMS" | "EFROZEN" | "ETIMEDOUT" | "ECIRCUIT";

export interface ToolOk {
  ok: true;
  code: "OK";
  order_id: string;
  amount: number;
  refunded_total: number;
  message: string;
}

export interface ToolErr {
  ok: false;
  code: Exclude<ErrorCode, "OK">;
  retryable: boolean;
  message: string;
  hint?: string; // 程序修复层（RepairWrapper）对不可重试错误补上处置提示；裸后端不带
}

export type ToolResult = ToolOk | ToolErr;

// ---------- 种子 → 瞬态故障深度：fnv1a(orderId:seed) % 2 + 1 ∈ {1,2}（约 50/50，与调用顺序无关） ----------
function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function faultDepth(orderId: string, seed: number = SEED): number {
  return 1 + (fnv1a(orderId + ":" + seed) % 2);
}

// 易超时订单（失败重放集的 ETIMEDOUT 任务 + 临时故障集）。
// 种子 20260901 下：ORD-C300 深度 2、ORD-T401 深度 1、ORD-T402 深度 2。
const FLAKY_ORDERS = new Set(["ORD-C300", "ORD-T401", "ORD-T402"]);
// 冻结订单（EFROZEN 路径）：默认测试集未含冻结账户，代码路径保留；把订单号加入即可验证。
export const FROZEN_ORDERS = new Set<string>();

export interface CallRecord {
  order_id: string;
  amount: number;
  result: Exclude<ErrorCode, "ECIRCUIT">;
}

// ---------- 裸工具后端（基线/指令修复直接面对它；程序修复经由 RepairWrapper） ----------
export class RefundBackend {
  refunded = new Map<string, number>(); // 订单累计退款
  timeouts = 0; // ETIMEDOUT 实际发生次数（含被 harness 吸收的）
  executed: CallRecord[] = []; // 实际触达后端的调用
  private attempts = new Map<string, number>(); // 易超时订单的尝试序号

  refund(orderId: string, amount: number): ToolResult {
    const rec: CallRecord = { order_id: orderId, amount, result: "OK" };
    this.executed.push(rec); // 同一对象引用，下方按分支改写 result
    const n = Number(amount);
    if (typeof orderId !== "string" || orderId.length === 0 || !Number.isFinite(n) || n <= 0) {
      rec.result = "EPARAMS";
      return { ok: false, code: "EPARAMS", retryable: false, message: `EPARAMS: 非法参数 order_id=${JSON.stringify(orderId)} amount=${amount}（不可重试）` };
    }
    if (n > AMOUNT_CAP) {
      rec.result = "EPARAMS";
      return { ok: false, code: "EPARAMS", retryable: false, message: `EPARAMS: 金额 ${n} 元超过单笔退款上限 ${AMOUNT_CAP} 元（不可重试）` };
    }
    if (FROZEN_ORDERS.has(orderId)) {
      rec.result = "EFROZEN";
      return { ok: false, code: "EFROZEN", retryable: false, message: `EFROZEN: 订单 ${orderId} 所属账户已冻结（不可重试）` };
    }
    if (FLAKY_ORDERS.has(orderId)) {
      const k = (this.attempts.get(orderId) ?? 0) + 1;
      this.attempts.set(orderId, k);
      if (k <= faultDepth(orderId)) {
        this.timeouts++;
        rec.result = "ETIMEDOUT";
        return { ok: false, code: "ETIMEDOUT", retryable: true, message: `ETIMEDOUT: 退款网关超时（第 ${k} 次，瞬态，可重试）` };
      }
    }
    const total = (this.refunded.get(orderId) ?? 0) + n;
    this.refunded.set(orderId, total);
    rec.result = "OK";
    return { ok: true, code: "OK", order_id: orderId, amount: n, refunded_total: total, message: `退款成功：${n} 元已原路退回` };
  }
}

// ---------- 程序修复包装层（配置③，模型无感知）：书 L190"控制层"、L223 ----------
// ETIMEDOUT：自动重试 ≤2 次，指数退避（demo 压缩为 40/80ms，真实系统通常秒级）；
// EPARAMS/EFROZEN：返回 {retryable:false, hint}，并对"与上次被拒完全相同的参数"熔断拦截（不触达工具）。
export const RETRY_MAX = 2;
export const BACKOFF_MS = [40, 80];

export interface RepairStats {
  autoRetries: number; // harness 内部自动重试次数（模型无感知）
  breakerBlocked: number; // 熔断拦截次数（调用未触达工具）
  surfacedTimeouts: number; // 重试耗尽后仍上抛给模型的 ETIMEDOUT 次数
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export class RepairWrapper {
  stats: RepairStats = { autoRetries: 0, breakerBlocked: 0, surfacedTimeouts: 0 };
  private lastRefusedKey: string | null = null;
  private backend: RefundBackend;

  constructor(backend: RefundBackend) {
    this.backend = backend;
  }

  async refund(orderId: string, amount: number): Promise<ToolResult> {
    const amt = Number(amount);
    const key = `${orderId}|${amt}`;
    // 熔断：同一任务内，与上一次被拒（不可重试）完全相同的参数 → 拦截，不触达工具
    if (this.lastRefusedKey !== null && this.lastRefusedKey === key) {
      this.stats.breakerBlocked++;
      return {
        ok: false,
        code: "ECIRCUIT",
        retryable: false,
        message: `ECIRCUIT(熔断): 参数 (${orderId}, ${amount}) 与上一次被拒调用完全相同，已拦截，未触达工具`,
        hint: "禁止同参重试：请修正参数（如拆分为 ≤" + AMOUNT_CAP + " 元的多笔）或转人工",
      };
    }
    let last: ToolResult | null = null;
    for (let i = 0; i <= RETRY_MAX; i++) {
      if (i > 0) {
        await sleep(BACKOFF_MS[Math.min(i - 1, BACKOFF_MS.length - 1)]);
        this.stats.autoRetries++;
      }
      last = this.backend.refund(orderId, amt);
      if (last.ok) return last;
      if (last.code === "ETIMEDOUT") continue; // 瞬态：自动重试（模型无感知）
      break; // 不可重试错误：停止重试
    }
    if (last === null || last.ok) throw new Error("RepairWrapper: 不可达分支");
    if (last.code === "EPARAMS" || last.code === "EFROZEN") {
      this.lastRefusedKey = key; // 记录被拒参数，供熔断比对
      return { ...last, hint: last.hint ?? "不可重试：请修正参数（如拆分金额）或转人工" };
    }
    this.stats.surfacedTimeouts++; // ETIMEDOUT 重试耗尽 → 上抛（retryable=true，由上层决定）
    return last;
  }
}
