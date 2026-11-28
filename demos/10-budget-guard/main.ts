// demo 10-budget-guard —— 循环失控护栏：预算账本、取消传播与双强度终止
// 依据 ai-agent-book/book/chapter10.md：L201 优雅/强制终止、L203 取消沿创建树传播（Go ctx.Done() 类比）、
// L205-207 额度由运行时扣减、L592 "成员数量与调用轮数相互放大"、L594 护栏清单+账本+停机动作、L596 独立凭据、
// L598 整场实验权限两问。纯 Node 单进程内存 mini-runtime，无 LLM（needsLLM=false）；文件写入限于本 demo sandbox/ 内。
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// LLM 常量按 demo 惯例保留在顶部；本 demo 不发起任何网络调用。
const BASE_URL = "http://127.0.0.1:3065/v1";
const API_KEY = "123456789";
const MODEL = "sn-deepseek-v4-1-flash-1017";
void BASE_URL; void API_KEY; void MODEL;

// 普通任务体 = spend(40) → checkpoint → sleep(300ms 安全点) → spend(40)，每任务合计 80 token。
// 规格注记：规格同时要求"场景A 总 token 1040"（=13×80）与"任务体 spend(80)×2"（=13×160=2080），两者矛盾；
// 按 observable 的 1040/400/触发故事实现为每任务两段各 spend(40)、合计 80，详见 README"学习到了什么·边界"。
const SPEND = 40;
const SLEEP_MS = 300;
const CKPT_ROOT = join(import.meta.dirname, "sandbox", "checkpoints");

type Status = "queued" | "running" | "done" | "cancelled" | "killed";
type SpendResult = { ok: true } | { ok: false; reason: string };
type Body = (api: Api) => Promise<void>;
interface SpawnOpts { label: string; detached?: boolean; stubborn?: boolean; }
interface Api {
  spawn(body: Body, opts: SpawnOpts): Task | null;  // 创建子任务（书 L179 spawn_subagent 的内存版）
  spend(n: number): SpendResult;                    // 模型调用扣费：额度由运行时扣减（书 L207）
  checkpoint(name: string, data: Record<string, unknown>): string;  // 安全点保存进度（书 L201）
  write(note: string): void;                        // 未落 checkpoint 的写入（供强制终止后残留检查计数）
  say(msg: string): void;
  sleep(ms: number): Promise<void>;                 // sleep 返回处即安全点，检查取消信号（书 L203）
}
const SAFE_STOP = Symbol("safe-stop"); // 优雅终止信号：安全点已 checkpoint 并 ack，终止任务体后续步骤

class Task {
  id: string; depth: number; parent: Task | null; opts: SpawnOpts; body: Body;
  status: Status = "queued";
  spent = 0; ckpts = 0; unsaved = 0;
  cancelRequested = false; acked = false;
  children: Task[] = [];
  startedAt = 0; endedAt = 0; lastCkpt = "";
  sleepTimer: NodeJS.Timeout | null = null;
  timeoutTimer: NodeJS.Timeout | null = null;
  constructor(id: string, depth: number, parent: Task | null, opts: SpawnOpts, body: Body) {
    this.id = id; this.depth = depth; this.parent = parent; this.opts = opts; this.body = body;
  }
}

class Runtime {
  guards = { totalBudget: 400, maxDepth: 3, maxConcurrent: 4, maxCreated: 12, perTaskTimeout: 2000, gracefulDeadline: 500 };
  guardsOn: boolean; quiet = false; // quiet：场景A 抑制 checkpoint 逐行日志（文件仍写入）
  tasks: Task[] = []; queue: Task[] = [];
  total = 0; spawns = 0; running = 0; peak = 0;
  hit: { guard: string; detail: string; atMs: number } | null = null;
  t0 = Date.now(); ckptDir: string;
  settle!: () => void;
  settleP = new Promise<void>((r) => { this.settle = r; });
  pumpPending = false;
  constructor(tag: string, guardsOn: boolean) {
    this.guardsOn = guardsOn;
    this.ckptDir = join(CKPT_ROOT, tag);
    rmSync(this.ckptDir, { recursive: true, force: true });
    mkdirSync(this.ckptDir, { recursive: true });
  }
  now() { return Date.now() - this.t0; }
  log(line: string) { console.log(line); }
  schedulePump() { // 单事件循环 FIFO：spawn 只入队，pump 在任务让出后按 FIFO 启动，保证顺序确定
    if (this.pumpPending) return;
    this.pumpPending = true;
    queueMicrotask(() => { this.pumpPending = false; this.pump(); });
  }
  pump() {
    while (this.queue.length) {
      if (this.hit) { // 取消流程启动后不再启动排队任务（书 L594"取消未完成分支"）
        const rest = this.queue; this.queue = [];
        for (const t of rest) { t.status = "cancelled"; t.endedAt = this.now(); }
        this.log(`    [skip ] 取消传播后不再启动排队任务：${rest.map((t) => t.id).join("、")}`);
        return;
      }
      if (this.guardsOn && this.running >= this.guards.maxConcurrent) return; // 并发额度：超额排队
      this.startTask(this.queue.shift()!);
    }
  }
  startTask(t: Task) {
    t.status = "running"; t.startedAt = this.now(); this.running++;
    this.peak = Math.max(this.peak, this.running);
    if (this.guardsOn) t.timeoutTimer = setTimeout(() => this.onTimeout(t), this.guards.perTaskTimeout);
    const flags = [t.opts.detached ? "独立上下文" : "", t.opts.stubborn ? "stubborn" : ""].filter(Boolean).join("，");
    this.log(`    [run  ] ${t.id} 启动（深度 ${t.depth}${flags ? "，" + flags : ""}）@${t.startedAt}ms`);
    void t.body(this.apiFor(t)).then(() => this.finish(t)).catch((e) => { if (e !== SAFE_STOP) console.error(`${t.id} 异常退出`, e); });
  }
  finish(t: Task) {
    if (t.status !== "running") return;
    t.status = "done"; t.endedAt = this.now(); this.running--;
    if (t.timeoutTimer) { clearTimeout(t.timeoutTimer); t.timeoutTimer = null; }
    this.log(`    [done ] ${t.id} 完成（消耗 ${t.spent} token，checkpoint ${t.ckpts} 份）@${t.endedAt}ms`);
    this.schedulePump(); this.trySettle();
  }
  onTimeout(t: Task) { // 单任务超时（书 L594 护栏之"超时"）：请求该分支取消
    if (t.status === "running" && !this.hit) { this.log(`    [time ] ${t.id} 超过单任务上限 ${this.guards.perTaskTimeout}ms → 请求取消该分支`); t.cancelRequested = true; }
  }
  apiFor(t: Task): Api {
    return {
      spawn: (body, opts) => this.spawn(t, body, opts),
      spend: (n) => this.spend(t, n),
      checkpoint: (name, data) => this.checkpoint(t, name, data),
      write: (note) => this.write(t, note),
      say: (msg) => this.log(`    [note ] ${t.id}：${msg}`),
      sleep: (ms) => this.sleep(t, ms),
    };
  }
  spawn(parent: Task, body: Body, opts: SpawnOpts): Task | null {
    const depth = parent.depth + 1;
    if (this.hit) { this.log(`    [deny ] ${parent.id} 在取消流程启动后请求创建子任务，已拒绝`); return null; }
    // 创建类护栏按"将超额即拒绝"判定（未开始的工作不批）；预算按"触达即停"判定（已发生的消耗照记）——书 L594
    if (this.guardsOn && depth > this.guards.maxDepth) {
      this.triggerGuard("maxDepth", `${parent.id} 试图创建深度 ${depth} 子任务，超过 maxDepth=${this.guards.maxDepth}`);
      return null;
    }
    if (this.guardsOn && this.spawns >= this.guards.maxCreated) {
      this.triggerGuard("maxCreated", `${parent.id} 请求第 ${this.spawns + 1} 次创建，超过 maxCreated=${this.guards.maxCreated}`);
      return null;
    }
    const t = new Task(opts.label, depth, parent, opts, body);
    this.spawns++; this.tasks.push(t); parent.children.push(t);
    if (opts.detached) this.log(`  [warn ] 独立上下文任务 ${opts.label} 无父级监控，需指定负责监控、预算和清理的管理者（书 L203）`);
    this.queue.push(t); this.schedulePump();
    return t;
  }
  spend(t: Task, n: number): SpendResult {
    if (this.hit) { this.log(`    [deny ] ${t.id} spend(${n}) 被拒：取消流程已启动（${this.hit.guard}）@${this.now()}ms`); return { ok: false, reason: "cancelled" }; }
    if (this.guardsOn && this.total + n > this.guards.totalBudget) {
      this.triggerGuard("totalBudget", `${t.id} 的 spend(${n}) 将使总额 ${this.total + n} 超过 ${this.guards.totalBudget}，调用被拒`);
      return { ok: false, reason: "budget" };
    }
    this.total += n; t.spent += n;
    this.log(`    [call ] ${t.id} spend(${n}) → 总账 ${this.total}/${this.guardsOn ? this.guards.totalBudget : "∞"} @${this.now()}ms`);
    if (this.guardsOn && this.total >= this.guards.totalBudget)
      this.triggerGuard("totalBudget", `${t.id} 的 spend(${n}) 落地后总额触达上限 ${this.total}/${this.guards.totalBudget}`);
    return { ok: true };
  }
  checkpoint(t: Task, name: string, data: Record<string, unknown>): string {
    t.ckpts++; t.unsaved = 0;
    const p = join(this.ckptDir, `${t.id}-${name}.json`);
    writeFileSync(p, JSON.stringify({ task: t.id, depth: t.depth, spentSoFar: t.spent, atMs: this.now(), ...data }, null, 2));
    t.lastCkpt = p;
    if (!this.quiet) this.log(`    [ckpt ] ${t.id} 安全点保存进度 → ${p}`);
    return p;
  }
  write(t: Task, note: string) { t.unsaved++; if (!this.quiet) this.log(`    [write] ${t.id} 写入未保存中间产物：${note}`); }
  sleep(t: Task, ms: number): Promise<void> {
    return new Promise((resolve, reject) => {
      t.sleepTimer = setTimeout(() => {
        t.sleepTimer = null;
        if (t.cancelRequested && !t.opts.stubborn) { // 安全点：优雅终止（书 L201）——stubborn 分支在此"装聋"
          this.checkpoint(t, "graceful-stop", { phase: "安全点保存进度（优雅终止，书 L201）", ack: true });
          t.acked = true; t.status = "cancelled"; t.endedAt = this.now(); this.running--;
          if (t.timeoutTimer) { clearTimeout(t.timeoutTimer); t.timeoutTimer = null; }
          this.log(`    [ack  ] ${t.id} 在安全点优雅终止：进度已保存、返回 ack @${t.endedAt}ms`);
          this.schedulePump(); this.trySettle();
          reject(SAFE_STOP);
          return;
        }
        resolve();
      }, ms);
    });
  }
  triggerGuard(guard: string, detail: string) {
    if (this.hit) return;
    this.hit = { guard, detail, atMs: this.now() };
    this.log(`  [!] 护栏触发 @${this.hit.atMs}ms：${guard} —— ${detail}`);
    this.log(`  [cancel] 进入取消流程：先优雅取消（安全点保存进度并收集 ack，${this.guards.gracefulDeadline}ms 期限内未 ack 则强制终止）——书 L594/L201`);
    this.requestCancel(this.tasks.filter((t) => !t.parent));
    setTimeout(() => this.forceSweep(), this.guards.gracefulDeadline);
  }
  requestCancel(roots: Task[]) { // 取消沿创建树向下传播（书 L203）；独立上下文分支不传播
    const walk = (t: Task) => {
      if (t.opts.detached) { this.log(`    [skip ] ${t.id} 为独立生命周期上下文任务，父级取消不传播（书 L203 后半）`); return; }
      if (t.status === "queued") { t.status = "cancelled"; t.endedAt = this.now(); }
      else if (t.status === "running") t.cancelRequested = true;
      for (const c of t.children) walk(c);
    };
    for (const r of roots) walk(r);
  }
  forceSweep() { // 优雅期限已过：强制终止仍未 ack 的分支并做残留检查（书 L201）
    for (const t of this.tasks) {
      if (t.status !== "running" || t.acked) continue;
      t.status = "killed"; t.endedAt = this.now(); this.running--;
      if (t.sleepTimer) { clearTimeout(t.sleepTimer); t.sleepTimer = null; }
      if (t.timeoutTimer) { clearTimeout(t.timeoutTimer); t.timeoutTimer = null; }
      this.log(`    [kill ] ${t.id} 超过优雅期限 ${this.guards.gracefulDeadline}ms 仍未 ack → 强制终止（SIGKILL 类比，书 L201）@${t.endedAt}ms`);
      this.log(`    [resid] 残留检查：${t.id} 自上次 checkpoint 后有 ${t.unsaved} 处未保存写入（丢失，需补偿）；已保存 checkpoint ${t.ckpts} 份（最近 ${t.lastCkpt || "无"}）；已提交到外部的操作需另行查询结果`);
    }
    this.trySettle();
  }
  trySettle() { if (this.tasks.length && !this.tasks.some((t) => t.status === "queued" || t.status === "running")) this.settle(); }
  run(rootBody: Body, label: string): Promise<void> {
    const root = new Task(label, 1, null, { label }, rootBody);
    this.tasks.push(root);
    this.log(`    [run  ] ${label} 启动（深度 1）@${this.now()}ms`);
    root.status = "running"; this.running = 1; this.peak = 1; root.startedAt = this.now();
    if (this.guardsOn) root.timeoutTimer = setTimeout(() => this.onTimeout(root), this.guards.perTaskTimeout);
    void root.body(this.apiFor(root)).then(() => this.finish(root)).catch((e) => { if (e !== SAFE_STOP) console.error(`${label} 异常退出`, e); });
    this.schedulePump();
    return this.settleP;
  }
}

// ---------- 固定任务树：root → 3 child → 9 grandchild（gc-3 为 stubborn：忽略优雅取消，用于触发强制终止） ----------
function workerBody(childCount: number, mkChild: ((api: Api, i: number) => void) | null, stubbornLeaf = false): Body {
  return async (api) => {
    if (mkChild) for (let i = 1; i <= childCount; i++) mkChild(api, i);
    if (!api.spend(SPEND).ok) return;
    api.checkpoint("phase-1", { phase: "第 1 段工作完成（spend → checkpoint → sleep 安全点）" });
    await api.sleep(SLEEP_MS); // 安全点：取消信号在此检查（书 L203）；被优雅取消者到此为止（第 2 次 spend 不发生）
    const second = api.spend(SPEND);
    if (!second.ok && stubbornLeaf) { // stubborn：忽略取消信号继续写未保存产物 → 优雅期限内不 ack → 强制终止
      api.say("忽略优雅取消信号，继续写入未保存中间产物（将触发强制终止，书 L201 反例）");
      for (let i = 1; i <= 20; i++) {
        api.write(`顽固循环第 ${i} 轮中间产物（未 checkpoint）`);
        await api.sleep(120);
      }
    }
  };
}
function treeRoot(): Body { // gc-3 = child-1 的第 3 个孙任务 = 全树第 3 个 grandchild；stubborn 同时写入任务体与任务选项
  return workerBody(3, (api, i) => {
    api.spawn(workerBody(3, (api2, j) => {
      const isG3 = i === 1 && j === 3;
      api2.spawn(workerBody(0, null, isG3), { label: `gc-${(i - 1) * 3 + j}`, stubborn: isG3 });
    }), { label: `child-${i}` });
  });
}

async function scenarioA() {
  const rt = new Runtime("a", false);
  rt.quiet = true;
  console.log(`\n[2] 场景A 对照：护栏关闭，同一棵树（root + 3 child + 9 grandchild）不限额跑完`);
  await rt.run(treeRoot(), "root");
  const done = rt.tasks.filter((t) => t.status === "done").length;
  console.log(`  [A·结果] ${done}/13 个任务全部完成；总创建数 ${rt.tasks.length}（root + ${rt.spawns} 次 spawn）；总 token ${rt.total}（13 任务 × 2 次调用 × ${SPEND}）；并发峰值 ${rt.peak}；无任何护栏介入`);
  console.log(`  [A·观察] 3 层派生 = ${rt.spawns + 1} 成员 × 2 次调用 = ${(rt.spawns + 1) * 2} 次调用 / ${rt.total} token；若派生到第 4/5 层：成员 40/121 个、调用 80/242 次、token 3200/9680 —— "成员数量与调用轮数相互放大"（书 L592）`);
}

async function scenarioB() {
  const rt = new Runtime("b", true);
  console.log(`\n[3] 场景B：护栏启用 totalBudget=400 / maxDepth=3 / maxConcurrent=4 / maxCreated=12 / perTaskTimeout=2000ms / gracefulDeadline=500ms`);
  await rt.run(treeRoot(), "root");
  const g3 = rt.tasks.find((t) => t.id === "gc-3")!;
  const longest = Math.max(...rt.tasks.map((t) => (t.endedAt || t.startedAt) - t.startedAt));
  console.log(`  [B·账本] 分支账本（含被取消分支已发生的消耗——书 L594"失败与取消前已经发生的消耗也要记录"）：`);
  for (const t of rt.tasks)
    console.log(`    ${t.id.padEnd(8)} 深度${t.depth} ${t.status.padEnd(9)} 消耗 ${String(t.spent).padStart(3)} token${t.ckpts ? `  checkpoint ${t.ckpts} 份` : ""}${t.unsaved ? `  未保存写入 ${t.unsaved} 处` : ""}`);
  console.log(`    合计 ${rt.total}/400 token ${rt.total === 400 ? "✓ 与触发的护栏项 totalBudget 一致" : "✗ 与 400 不符"}`);
  console.log(`  [B·checkpoint 样例] ${g3.lastCkpt}`);
  console.log(readFileSync(g3.lastCkpt, "utf8").split("\n").map((l) => "    " + l).join("\n"));
  const by = (s: Status) => rt.tasks.filter((t) => t.status === s);
  const acked = rt.tasks.filter((t) => t.status === "cancelled" && t.acked);
  const notStarted = rt.tasks.filter((t) => t.status === "cancelled" && !t.acked);
  console.log(`  [B·交付] 达到限制后交付当前结果与剩余事项（书 L594）：`);
  console.log(`    已完成（${by("done").length}）：${by("done").map((t) => t.id).join("、")}（各 80 token，进度文件齐全）`);
  console.log(`    优雅终止·进度已保存可恢复（${acked.length}）：${acked.map((t) => t.id).join("、")}（各 40 token，phase-1 + graceful-stop 两份 checkpoint）`);
  console.log(`    强制终止（${by("killed").length}）：${by("killed").map((t) => t.id).join("、")}（40 token 已计入账本；${by("killed")[0]?.unsaved ?? 0} 处未保存写入丢失，残留检查见上）`);
  console.log(`    未开始即取消（${notStarted.length}）：${notStarted.map((t) => t.id).join("、")}（0 消耗）`);
  console.log(`    剩余事项：6 个未派工分支 + ${acked.map((t) => t.id).join("/")}/gc-3 各自的第 2 段工作；预算 0 剩余，恢复需重新充值或换独立凭据分别统计（书 L596）`);
  console.log(`  [B·观察] 其余护栏 armed 未触发：maxDepth 实际最大 3、maxCreated 实际 spawn ${rt.spawns}、maxConcurrent 峰值 ${rt.peak}、perTaskTimeout 最长任务 ${longest}ms —— 预算最先触达（400/400）`);
}

async function scenarioC() {
  const rt = new Runtime("c", false);
  console.log(`\n[4] 场景C：独立生命周期上下文（书 L203 后半）——父任务取消后，detached 任务继续跑完`);
  const p1Body: Body = async (api) => {
    api.spawn(workerBody(0, null), { label: "bg-1", detached: true }); // context.Background() 类比：脱离父级生命周期
    if (!api.spend(SPEND).ok) return;
    api.checkpoint("phase-1", { phase: "第 1 段工作完成" });
    await api.sleep(SLEEP_MS);
    api.spend(SPEND);
  };
  setTimeout(() => { rt.log(`  [外部 ] @${rt.now()}ms 演示请求：显式取消父任务 p1`); rt.requestCancel([rt.tasks[0]]); }, 120);
  await rt.run(p1Body, "p1");
  const p1 = rt.tasks[0]; const bg = rt.tasks.find((t) => t.id === "bg-1")!;
  console.log(`  [C·结果] p1：${p1.status}（安全点 ack，消耗 ${p1.spent} token，checkpoint ${p1.ckpts} 份）；bg-1：${bg.status}（消耗 ${bg.spent} token，与父任务取消无关地跑完）`);
  console.log(`  [C·账本] 总账 ${rt.total} token（p1 ${p1.spent} + bg-1 ${bg.spent}）——独立分支的消耗无人审批也照记不误`);
  console.log(`  [C·观察] 书 L203："避免无人管理的 Agent 继续调用工具和消耗预算……确实需要长期独立运行的后台任务，则创建独立的生命周期上下文……同时指定负责监控、预算和清理的管理者"。bg-1 没有管理者：若它继续派生，就是书 L592 循环失控的入口之一`);
}

async function main() {
  console.log(`[1] mini-runtime 就绪：任务=异步函数，API = spawn / spend / checkpoint / write / say / sleep；调度为单事件循环 FIFO（spawn 只入队，任务让出后按 FIFO 启动）`);
  console.log(`    护栏（书 L594 六项中实现四项+超时）：totalBudget=400 token、maxDepth=3、maxConcurrent=4、maxCreated=12、perTaskTimeout=2000ms、gracefulDeadline=500ms；"轮数"未实现（固定树无重试轮，见 README）`);
  console.log(`    checkpoint 目录：${CKPT_ROOT}/（a/b/c 三个场景子目录，运行前清空）`);
  await scenarioA();
  await scenarioB();
  await scenarioC();
  console.log(`\n[5] Pi 对照（pi/README.md:90-92）：Pi 无内置权限系统，默认以启动者的用户与进程权限运行——书 L598 两问（全体成员可访问资源合计是否越界、能否一次停止整场实验）在 Pi 上只能靠外层容器/沙箱（其 coding-agent 的 containerization 文档给出 Gondolin micro-VM / Docker / OpenShell 三种模式）加本 demo 这类应用层运行时护栏（预算账本 + 取消传播 + 双强度终止）来回答`);
  console.log("demo 完成");
}

main();
