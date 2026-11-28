// demo 10-budget-guard —— 循环失控护栏：预算账本、取消传播与双强度终止
// 依据 ai-agent-book/book/chapter10.md：L201 优雅/强制终止、L203 取消沿创建树传播（Go ctx.Done() 类比）、
// L205-207 额度由运行时扣减、L592 "成员数量与调用轮数相互放大"、L594 护栏清单+账本+停机动作、L596 独立凭据、
// L598 整场实验权限两问。纯 Node 单进程内存 mini-runtime，无 LLM（needsLLM=false）；文件写入限于本 demo sandbox/ 内。
// 机制地图：[1] mini-runtime——任务=异步函数，API=spawn/spend/checkpoint/write/say/sleep，账本与护栏全在 runtime 侧；
//           [2] 场景A——同一棵固定树关掉护栏不限额跑完，展示"成员数量与调用轮数相互放大"（L592）；
//           [3] 场景B——护栏启用，预算触达即停：优雅取消（安全点 ack）→ 500ms 期限 → 强制终止+残留检查（L201/L594）；
//           [4] 场景C——独立生命周期上下文：父任务取消不传播、消耗照记（L203 后半）。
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
// 固定任务树 + 固定 spend/sleep 参数，让三个场景的输出（顺序、总量、触发点）完全确定、可逐字节复现。
const SPEND = 40;
const SLEEP_MS = 300;
const CKPT_ROOT = join(import.meta.dirname, "sandbox", "checkpoints");

type Status = "queued" | "running" | "done" | "cancelled" | "killed";
type SpendResult = { ok: true } | { ok: false; reason: string };
// 任务=异步函数：body 只通过 api 句柄做事，runtime 由此掌握每个任务的消耗、安全点与父子关系——
// 这层间接是护栏能"由运行时扣减"（书 L207）而非靠任务自觉的前提。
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

// Task 是 runtime 的簿记载体：spent（分支账本）、ckpts/unsaved（残留检查的计数依据）、
// cancelRequested/acked（双强度终止的状态位）、children（取消传播沿它递归）。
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
  // 书 L594 六项护栏中实现四项+超时；gracefulDeadline 是优雅→强制的切换期限；"轮数"未实现（固定树无重试轮，见 README）。
  guards = { totalBudget: 400, maxDepth: 3, maxConcurrent: 4, maxCreated: 12, perTaskTimeout: 2000, gracefulDeadline: 500 };
  // guardsOn 是场景A/B 的唯一变量：同一棵树、同一任务体，只差"护栏开/关"，对照因此干净。
  guardsOn: boolean; quiet = false; // quiet：场景A 抑制 checkpoint 逐行日志（文件仍写入）
  tasks: Task[] = []; queue: Task[] = [];
  // 账本与并发的全部状态都挂在 runtime 上：total（总账）、spawns（累计创建数）、running/peak（并发即时值/峰值）。
  total = 0; spawns = 0; running = 0; peak = 0;
  // hit 记录触发的护栏（只记第一次）：它既是停机标志也是账本对账的依据——"合计 400 ✓ 与触发的护栏项一致"。
  hit: { guard: string; detail: string; atMs: number } | null = null;
  t0 = Date.now(); ckptDir: string;
  // settle/settleP：所有任务离开 queued/running 即 resolve——run() 以"没有任务还在跑"为完成，而非以 root 完成。
  settle!: () => void;
  settleP = new Promise<void>((r) => { this.settle = r; });
  pumpPending = false;
  constructor(tag: string, guardsOn: boolean) {
    this.guardsOn = guardsOn;
    // 每个场景独立 checkpoint 子目录（a/b/c），先清空再建：场景产物互不残留。
    this.ckptDir = join(CKPT_ROOT, tag);
    rmSync(this.ckptDir, { recursive: true, force: true });
    mkdirSync(this.ckptDir, { recursive: true });
  }
  // now() 给出相对 runtime 起点的毫秒数：输出里的 @Nms 顺序确定，绝对数值随机器浮动（属运行期观测量）。
  now() { return Date.now() - this.t0; }
  log(line: string) { console.log(line); }
  schedulePump() { // 单事件循环 FIFO：spawn 只入队，pump 在任务让出后按 FIFO 启动，保证顺序确定
    // queueMicrotask 去重：同一轮让出期间多次 spawn 只排一次 pump——"只入队、让出后才启动"是输出可复现的关键。
    if (this.pumpPending) return;
    this.pumpPending = true;
    queueMicrotask(() => { this.pumpPending = false; this.pump(); });
  }
  pump() {
    while (this.queue.length) {
      if (this.hit) { // 取消流程启动后不再启动排队任务（书 L594"取消未完成分支"）
        // 未启动的分支直接 cancelled（零消耗）——"取消未完成分支"最便宜的一类：连第一笔 spend 都不必发生。
        const rest = this.queue; this.queue = [];
        for (const t of rest) { t.status = "cancelled"; t.endedAt = this.now(); }
        this.log(`    [skip ] 取消传播后不再启动排队任务：${rest.map((t) => t.id).join("、")}`);
        return;
      }
      // 并发额度是"超额排队"而非"超额拒绝"：排队分支零消耗，这正是护栏省钱的地方；代价是启动时间被推迟。
      if (this.guardsOn && this.running >= this.guards.maxConcurrent) return; // 并发额度：超额排队
      this.startTask(this.queue.shift()!);
    }
  }
  startTask(t: Task) {
    // 状态先行、日志随后、最后才跑任务体：三步的顺序决定输出里 [run] 行总是先于任务体自己的第一行日志。
    t.status = "running"; t.startedAt = this.now(); this.running++;
    this.peak = Math.max(this.peak, this.running);
    // 单任务超时计时器在此武装：防"单分支卡死"这种全局预算管不到的失控（本树最长任务 ~504ms < 2000ms，永不触发）。
    if (this.guardsOn) t.timeoutTimer = setTimeout(() => this.onTimeout(t), this.guards.perTaskTimeout);
    const flags = [t.opts.detached ? "独立上下文" : "", t.opts.stubborn ? "stubborn" : ""].filter(Boolean).join("，");
    this.log(`    [run  ] ${t.id} 启动（深度 ${t.depth}${flags ? "，" + flags : ""}）@${t.startedAt}ms`);
    void t.body(this.apiFor(t)).then(() => this.finish(t)).catch((e) => { if (e !== SAFE_STOP) console.error(`${t.id} 异常退出`, e); });
    // 任务体是真正的异步函数：优雅终止靠 reject(SAFE_STOP) 这个哨兵——catch 里认出它就不算故障。
  }
  finish(t: Task) {
    // 已被取消/杀掉的任务不再重复记账（status!=="running" 直接返回）——状态机保证每任务只结算一次。
    if (t.status !== "running") return;
    t.status = "done"; t.endedAt = this.now(); this.running--;
    if (t.timeoutTimer) { clearTimeout(t.timeoutTimer); t.timeoutTimer = null; }
    this.log(`    [done ] ${t.id} 完成（消耗 ${t.spent} token，checkpoint ${t.ckpts} 份）@${t.endedAt}ms`);
    this.schedulePump(); this.trySettle();
  }
  onTimeout(t: Task) { // 单任务超时（书 L594 护栏之"超时"）：请求该分支取消
    // 超时也走"请求取消"而非直接杀：给任务一个到安全点自清的机会，与全局预算触发同一套双强度终止。
    if (t.status === "running" && !this.hit) { this.log(`    [time ] ${t.id} 超过单任务上限 ${this.guards.perTaskTimeout}ms → 请求取消该分支`); t.cancelRequested = true; }
  }
  apiFor(t: Task): Api {
    // 每个任务拿到的是"绑定自己"的 api 句柄：spend 记到自己的账上、checkpoint 写自己的目录——账本按分支可拆。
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
    // 挂上 parent.children 这一刻，任务才进入取消传播的树——detached 任务刻意不挂监控关系（场景C 的例外）。
    if (opts.detached) this.log(`  [warn ] 独立上下文任务 ${opts.label} 无父级监控，需指定负责监控、预算和清理的管理者（书 L203）`);
    this.queue.push(t); this.schedulePump();
    return t;
  }
  spend(t: Task, n: number): SpendResult {
    // 取消流程启动后的 spend 一律拒绝：停机意味着不再产生新消耗——stubborn 分支正是在这里被拒后转写未保存产物。
    if (this.hit) { this.log(`    [deny ] ${t.id} spend(${n}) 被拒：取消流程已启动（${this.hit.guard}）@${this.now()}ms`); return { ok: false, reason: "cancelled" }; }
    // 两道闸（书 L205-207"额度由运行时扣减；预算耗尽也得停下来"）：
    // 将超额 → 拒绝本次调用（消耗未发生，可拦住）；触达上限 → 放行并触发停机（下面 else 路径）。
    if (this.guardsOn && this.total + n > this.guards.totalBudget) {
      this.triggerGuard("totalBudget", `${t.id} 的 spend(${n}) 将使总额 ${this.total + n} 超过 ${this.guards.totalBudget}，调用被拒`);
      return { ok: false, reason: "budget" };
    }
    this.total += n; t.spent += n;
    this.log(`    [call ] ${t.id} spend(${n}) → 总账 ${this.total}/${this.guardsOn ? this.guards.totalBudget : "∞"} @${this.now()}ms`);
    // 触达即停：这次 spend 已落地、计入总账，所以场景B 账本合计恰好等于 400——"已发出的调用无法收回"。
    if (this.guardsOn && this.total >= this.guards.totalBudget)
      this.triggerGuard("totalBudget", `${t.id} 的 spend(${n}) 落地后总额触达上限 ${this.total}/${this.guards.totalBudget}`);
    return { ok: true };
  }
  checkpoint(t: Task, name: string, data: Record<string, unknown>): string {
    // checkpoint 做两件事：把进度（含 spentSoFar，恢复时的记账依据）落盘；把 unsaved 清零——
    // 残留检查只数"自上次 checkpoint 之后"的写入，这两个计数器是一对。
    t.ckpts++; t.unsaved = 0;
    const p = join(this.ckptDir, `${t.id}-${name}.json`);
    writeFileSync(p, JSON.stringify({ task: t.id, depth: t.depth, spentSoFar: t.spent, atMs: this.now(), ...data }, null, 2));
    t.lastCkpt = p;
    if (!this.quiet) this.log(`    [ckpt ] ${t.id} 安全点保存进度 → ${p}`);
    return p;
  }
  // write 与 checkpoint 相对：不落进度文件的写入只累加 unsaved 计数——强制终止后的残留检查就是数它。
  write(t: Task, note: string) { t.unsaved++; if (!this.quiet) this.log(`    [write] ${t.id} 写入未保存中间产物：${note}`); }
  sleep(t: Task, ms: number): Promise<void> {
    // sleep 返回处即安全点（书 L203"运行循环在安全点检查取消信号"）：任务体每次睡醒先看取消标志——
    // 这是优雅强度唯一的检查时机；stubborn 分支在此"装聋"，正好为强制强度提供演示理由。
    return new Promise((resolve, reject) => {
      t.sleepTimer = setTimeout(() => {
        t.sleepTimer = null;
        if (t.cancelRequested && !t.opts.stubborn) { // 安全点：优雅终止（书 L201）——stubborn 分支在此"装聋"
          this.checkpoint(t, "graceful-stop", { phase: "安全点保存进度（优雅终止，书 L201）", ack: true });
          t.acked = true; t.status = "cancelled"; t.endedAt = this.now(); this.running--;
          if (t.timeoutTimer) { clearTimeout(t.timeoutTimer); t.timeoutTimer = null; }
          this.log(`    [ack  ] ${t.id} 在安全点优雅终止：进度已保存、返回 ack @${t.endedAt}ms`);
          this.schedulePump(); this.trySettle();
          // reject(SAFE_STOP) 是任务体的"正常退出方式"：catch 里认出这个哨兵就静默——它表示取消是编排者的决定，不是故障。
          reject(SAFE_STOP);
          return;
        }
        // 未被取消（或 stubborn 装聋）：正常醒来，任务体继续第二段 spend——取消信号只在安全点被看见一次。
        resolve();
      }, ms);
    });
  }
  triggerGuard(guard: string, detail: string) {
    // hit 只记第一次触发：多个护栏同时 armed，谁先到谁触发——停机动作只走一遍，避免二次取消打乱状态机。
    if (this.hit) return;
    this.hit = { guard, detail, atMs: this.now() };
    this.log(`  [!] 护栏触发 @${this.hit.atMs}ms：${guard} —— ${detail}`);
    this.log(`  [cancel] 进入取消流程：先优雅取消（安全点保存进度并收集 ack，${this.guards.gracefulDeadline}ms 期限内未 ack 则强制终止）——书 L594/L201`);
    // 双强度的调度在此定下：先沿根任务树发优雅取消，500ms 期限一到由 forceSweep 收拾仍未 ack 的分支。
    this.requestCancel(this.tasks.filter((t) => !t.parent));
    setTimeout(() => this.forceSweep(), this.guards.gracefulDeadline);
  }
  requestCancel(roots: Task[]) { // 取消沿创建树向下传播（书 L203）；独立上下文分支不传播
    // 两种处置按状态分流：排队的直接取消（零消耗）；在跑的只置标志，等它自己走到安全点——优雅强度不撕任务。
    const walk = (t: Task) => {
      if (t.opts.detached) { this.log(`    [skip ] ${t.id} 为独立生命周期上下文任务，父级取消不传播（书 L203 后半）`); return; }
      if (t.status === "queued") { t.status = "cancelled"; t.endedAt = this.now(); }
      else if (t.status === "running") t.cancelRequested = true;
      for (const c of t.children) walk(c);
    };
    for (const r of roots) walk(r);
  }
  forceSweep() { // 优雅期限已过：强制终止仍未 ack 的分支并做残留检查（书 L201）
    // 强制强度的判据=超期未 ack：不是"不听话就立刻杀"，而是给了充足期限后的兜底——
    // 代价此刻显形：未落 checkpoint 的进度丢失 + 残留检查/补偿成本（杀掉的 40 token 早入了账，损失不在 token）。
    for (const t of this.tasks) {
      if (t.status !== "running" || t.acked) continue;
      t.status = "killed"; t.endedAt = this.now(); this.running--;
      // 残留检查三样：未保存写入（丢失需补偿）、已保存 checkpoint（可恢复）、已提交外部的操作（需另行查询）。
      if (t.sleepTimer) { clearTimeout(t.sleepTimer); t.sleepTimer = null; }
      if (t.timeoutTimer) { clearTimeout(t.timeoutTimer); t.timeoutTimer = null; }
      this.log(`    [kill ] ${t.id} 超过优雅期限 ${this.guards.gracefulDeadline}ms 仍未 ack → 强制终止（SIGKILL 类比，书 L201）@${t.endedAt}ms`);
      this.log(`    [resid] 残留检查：${t.id} 自上次 checkpoint 后有 ${t.unsaved} 处未保存写入（丢失，需补偿）；已保存 checkpoint ${t.ckpts} 份（最近 ${t.lastCkpt || "无"}）；已提交到外部的操作需另行查询结果`);
    }
    this.trySettle();
  }
  trySettle() { if (this.tasks.length && !this.tasks.some((t) => t.status === "queued" || t.status === "running")) this.settle(); }
  run(rootBody: Body, label: string): Promise<void> {
    // 根任务没有 parent：护栏触发时 requestCancel 的"根集合"就是这类任务（detached 根除外）。
    const root = new Task(label, 1, null, { label }, rootBody);
    this.tasks.push(root);
    this.log(`    [run  ] ${label} 启动（深度 1）@${this.now()}ms`);
    root.status = "running"; this.running = 1; this.peak = 1; root.startedAt = this.now();
    if (this.guardsOn) root.timeoutTimer = setTimeout(() => this.onTimeout(root), this.guards.perTaskTimeout);
    void root.body(this.apiFor(root)).then(() => this.finish(root)).catch((e) => { if (e !== SAFE_STOP) console.error(`${label} 异常退出`, e); });
    this.schedulePump();
    // run() 等的是 settleP（全部任务离开 queued/running），不是 root 完成——root 先结束时其余分支还要继续跑。
    return this.settleP;
  }
}

// ---------- 固定任务树：root → 3 child → 9 grandchild（gc-3 为 stubborn：忽略优雅取消，用于触发强制终止） ----------
// 任务体统一为两段：spend(40) → checkpoint → sleep 安全点 → spend(40)；被优雅取消者停在第 1 段后（第 2 次 spend 不发生）。
// 同一个 workerBody 既当无护栏的场景A 任务体、又当有护栏的场景B 任务体——对照实验"同一棵树、同一任务体"由此保证。
function workerBody(childCount: number, mkChild: ((api: Api, i: number) => void) | null, stubbornLeaf = false): Body {
  return async (api) => {
    // 先派生、后干活：父任务 spend 时子任务已在排队——场景A 并发峰值 13 就是"派生不等父任务结束"的结果。
    if (mkChild) for (let i = 1; i <= childCount; i++) mkChild(api, i);
    if (!api.spend(SPEND).ok) return;
    api.checkpoint("phase-1", { phase: "第 1 段工作完成（spend → checkpoint → sleep 安全点）" });
    await api.sleep(SLEEP_MS); // 安全点：取消信号在此检查（书 L203）；被优雅取消者到此为止（第 2 次 spend 不发生）
    const second = api.spend(SPEND);
    // stubborn 分支剧本： spend 被拒（取消流程已启动）后不收手，继续写 20 轮未保存产物——
    // 优雅期限内必然不 ack，强制强度由它触发；它演示的是"优雅取消依赖任务愿意配合"这一前提可以被打破。
    if (!second.ok && stubbornLeaf) { // stubborn：忽略取消信号继续写未保存产物 → 优雅期限内不 ack → 强制终止
      api.say("忽略优雅取消信号，继续写入未保存中间产物（将触发强制终止，书 L201 反例）");
      for (let i = 1; i <= 20; i++) {
        // 20 轮 × 120ms ≈ 2.4s > 500ms 优雅期限：保证期限到时它仍在 running，强制强度必然有用武之地。
        api.write(`顽固循环第 ${i} 轮中间产物（未 checkpoint）`);
        await api.sleep(120);
      }
    }
  };
}
function treeRoot(): Body { // gc-3 = child-1 的第 3 个孙任务 = 全树第 3 个 grandchild；stubborn 同时写入任务体与任务选项
  // 三层固定树：root 派 3 个 child，每个 child 再派 3 个 grandchild（3×3=9）——树形完全确定，编号便于在账本里逐行对照。
  return workerBody(3, (api, i) => {
    api.spawn(workerBody(3, (api2, j) => {
      const isG3 = i === 1 && j === 3;
      api2.spawn(workerBody(0, null, isG3), { label: `gc-${(i - 1) * 3 + j}`, stubborn: isG3 });
    }), { label: `child-${i}` });
  });
}

async function scenarioA() {
  // 对照组：guardsOn=false——同一棵树不限额跑完。它量化"没有护栏时的损失"：1040 token、13 并发、13 个全完成的任务，
  // 并外推第 4/5 层派生的成员数与 token——书 L592"成员数量与调用轮数相互放大"的指数曲线。
  const rt = new Runtime("a", false);
  rt.quiet = true;
  console.log(`\n[2] 场景A 对照：护栏关闭，同一棵树（root + 3 child + 9 grandchild）不限额跑完`);
  await rt.run(treeRoot(), "root");
  const done = rt.tasks.filter((t) => t.status === "done").length;
  // 对照结果行：13/13 全完成、1040 token、并发峰值 13——这就是"不设防"的基线数字，供与场景B 逐项对比。
  console.log(`  [A·结果] ${done}/13 个任务全部完成；总创建数 ${rt.tasks.length}（root + ${rt.spawns} 次 spawn）；总 token ${rt.total}（13 任务 × 2 次调用 × ${SPEND}）；并发峰值 ${rt.peak}；无任何护栏介入`);
  console.log(`  [A·观察] 3 层派生 = ${rt.spawns + 1} 成员 × 2 次调用 = ${(rt.spawns + 1) * 2} 次调用 / ${rt.total} token；若派生到第 4/5 层：成员 40/121 个、调用 80/242 次、token 3200/9680 —— "成员数量与调用轮数相互放大"（书 L592）`);
}

async function scenarioB() {
  // 实验组：guardsOn=true。预算触达即停 → 取消传播 → 优雅 ack / 强制 kill / 排队不启动——
  // 停机动作三件套（保存进度、取消未完成分支并收集确认、交付当前结果与剩余事项，书 L594）在此逐行落地。
  const rt = new Runtime("b", true);
  console.log(`\n[3] 场景B：护栏启用 totalBudget=400 / maxDepth=3 / maxConcurrent=4 / maxCreated=12 / perTaskTimeout=2000ms / gracefulDeadline=500ms`);
  await rt.run(treeRoot(), "root");
  const g3 = rt.tasks.find((t) => t.id === "gc-3")!;
  const longest = Math.max(...rt.tasks.map((t) => (t.endedAt || t.startedAt) - t.startedAt));
  console.log(`  [B·账本] 分支账本（含被取消分支已发生的消耗——书 L594"失败与取消前已经发生的消耗也要记录"）：`);
  // 账本的两个不变量盯这里：合计恰好 400（触达那笔 spend 已落地）；被取消/被杀分支的消耗不从账本抹去——
  // 盯住 gc-3 那行：status=killed 但消耗照记，killed 的代价是进度丢失而非 token。
  for (const t of rt.tasks)
    console.log(`    ${t.id.padEnd(8)} 深度${t.depth} ${t.status.padEnd(9)} 消耗 ${String(t.spent).padStart(3)} token${t.ckpts ? `  checkpoint ${t.ckpts} 份` : ""}${t.unsaved ? `  未保存写入 ${t.unsaved} 处` : ""}`);
  // 合计行是账本的封闭性检查：总账=各分支之和=400（触达即停 + 消耗不抹除，两个不变量合起来就是这个等式）。
  console.log(`    合计 ${rt.total}/400 token ${rt.total === 400 ? "✓ 与触发的护栏项 totalBudget 一致" : "✗ 与 400 不符"}`);
  console.log(`  [B·checkpoint 样例] ${g3.lastCkpt}`);
  // 打印 gc-3 的 phase-1 文件：task/depth/spentSoFar/atMs 齐全——"保存进度"的恢复依据就长这样（书 L594 停机动作第一件）。
  console.log(readFileSync(g3.lastCkpt, "utf8").split("\n").map((l) => "    " + l).join("\n"));
  const by = (s: Status) => rt.tasks.filter((t) => t.status === s);
  // 交付清单按结局分四类（书 L594 停机动作第三件"交付当前结果与剩余事项"）：
  // 完成 / 优雅终止可恢复 / 强制终止需补偿 / 未开始即取消——每一类的后续动作不同，所以必须分开列。
  const acked = rt.tasks.filter((t) => t.status === "cancelled" && t.acked);
  const notStarted = rt.tasks.filter((t) => t.status === "cancelled" && !t.acked);
  console.log(`  [B·交付] 达到限制后交付当前结果与剩余事项（书 L594）：`);
  console.log(`    已完成（${by("done").length}）：${by("done").map((t) => t.id).join("、")}（各 80 token，进度文件齐全）`);
  console.log(`    优雅终止·进度已保存可恢复（${acked.length}）：${acked.map((t) => t.id).join("、")}（各 40 token，phase-1 + graceful-stop 两份 checkpoint）`);
  console.log(`    强制终止（${by("killed").length}）：${by("killed").map((t) => t.id).join("、")}（40 token 已计入账本；${by("killed")[0]?.unsaved ?? 0} 处未保存写入丢失，残留检查见上）`);
  console.log(`    未开始即取消（${notStarted.length}）：${notStarted.map((t) => t.id).join("、")}（0 消耗）`);
  console.log(`    剩余事项：6 个未派工分支 + ${acked.map((t) => t.id).join("/")}/gc-3 各自的第 2 段工作；预算 0 剩余，恢复需重新充值或换独立凭据分别统计（书 L596）`);
  // 观察行证明护栏是参数敏感的：本树恰好预算最先触达；把预算调大，maxCreated/perTaskTimeout 就会轮到先触发。
  console.log(`  [B·观察] 其余护栏 armed 未触发：maxDepth 实际最大 3、maxCreated 实际 spawn ${rt.spawns}、maxConcurrent 峰值 ${rt.peak}、perTaskTimeout 最长任务 ${longest}ms —— 预算最先触达（400/400）`);
}

async function scenarioC() {
  // 书 L203 后半的例外路径：detached 任务"脱离父级生命周期"是双刃剑——父级取消伤不到它，
  // 但它的消耗也脱离了父级审批，无人叫停；这正是 L203"避免无人管理的 Agent 继续消耗预算"要防的洞。
  const rt = new Runtime("c", false);
  console.log(`\n[4] 场景C：独立生命周期上下文（书 L203 后半）——父任务取消后，detached 任务继续跑完`);
  const p1Body: Body = async (api) => {
    // detached spawn：bg-1 不进任何父级的监控树（context.Background() 类比）——预算仍记在同一本总账上（跑完见账本行）。
    api.spawn(workerBody(0, null), { label: "bg-1", detached: true }); // context.Background() 类比：脱离父级生命周期
    if (!api.spend(SPEND).ok) return;
    api.checkpoint("phase-1", { phase: "第 1 段工作完成" });
    await api.sleep(SLEEP_MS);
    api.spend(SPEND);
  };
  setTimeout(() => { rt.log(`  [外部 ] @${rt.now()}ms 演示请求：显式取消父任务 p1`); rt.requestCancel([rt.tasks[0]]); }, 120);
  // 取消只发给 p1：requestCancel 沿 children 递归时在 bg-1 处因 detached 短路——传播树与创建树在这里分叉。
  await rt.run(p1Body, "p1");
  const p1 = rt.tasks[0]; const bg = rt.tasks.find((t) => t.id === "bg-1")!;
  console.log(`  [C·结果] p1：${p1.status}（安全点 ack，消耗 ${p1.spent} token，checkpoint ${p1.ckpts} 份）；bg-1：${bg.status}（消耗 ${bg.spent} token，与父任务取消无关地跑完）`);
  // 同一次取消、两种结局：p1 在安全点优雅终止，bg-1 完全无感——传播树在 detached 处断开，但账本不分叉。
  console.log(`  [C·账本] 总账 ${rt.total} token（p1 ${p1.spent} + bg-1 ${bg.spent}）——独立分支的消耗无人审批也照记不误`);
  console.log(`  [C·观察] 书 L203："避免无人管理的 Agent 继续调用工具和消耗预算……确实需要长期独立运行的后台任务，则创建独立的生命周期上下文……同时指定负责监控、预算和清理的管理者"。bg-1 没有管理者：若它继续派生，就是书 L592 循环失控的入口之一`);
}

async function main() {
  // 场景顺序 A → B → C：先看失控的代价，再看护栏怎么停，最后看护栏的例外——三个 checkpoint 子目录一一对应。
  console.log(`[1] mini-runtime 就绪：任务=异步函数，API = spawn / spend / checkpoint / write / say / sleep；调度为单事件循环 FIFO（spawn 只入队，任务让出后按 FIFO 启动）`);
  console.log(`    护栏（书 L594 六项中实现四项+超时）：totalBudget=400 token、maxDepth=3、maxConcurrent=4、maxCreated=12、perTaskTimeout=2000ms、gracefulDeadline=500ms；"轮数"未实现（固定树无重试轮，见 README）`);
  console.log(`    checkpoint 目录：${CKPT_ROOT}/（a/b/c 三个场景子目录，运行前清空）`);
  await scenarioA();
  await scenarioB();
  await scenarioC();
  console.log(`\n[5] Pi 对照（pi/README.md:90-92）：Pi 无内置权限系统，默认以启动者的用户与进程权限运行——书 L598 两问（全体成员可访问资源合计是否越界、能否一次停止整场实验）在 Pi 上只能靠外层容器/沙箱（其 coding-agent 的 containerization 文档给出 Gondolin micro-VM / Docker / OpenShell 三种模式）加本 demo 这类应用层运行时护栏（预算账本 + 取消传播 + 双强度终止）来回答`);
  // 只盯单分支"按时结束"回答不了 L598 两问——两问都问的是整场实验的合计与总闸，本 demo 的账本/取消链就是它们的内存版。
  console.log("demo 完成");
}

main();
