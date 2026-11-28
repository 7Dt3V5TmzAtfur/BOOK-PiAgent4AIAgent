/**
 * 10-multi —— 双 worker 原子登记：SQLite claim、无保护对照与崩溃恢复通知重放
 * 对照：ai-agent-book/book/chapter10.md
 *   L327  并行收尾要求登记操作同时满足原子性与幂等性；「锁、事务或比较并交换都可以用于保护这一步」
 *   L331-344  SQLite 交接示例：单条条件 UPDATE，claimed 即登记成功，否则沿用已登记结果
 *   L346  「把检查和写入拆开，两个执行者就可能都读到空值」
 *   L348  换持久库后：Manager 登记了甲却没来得及通知乙就退出；同一笔事务写登记+待发通知；重启补发未确认通知；乙凭原编号认出重发通知，直接返回上次处理结果
 *   实验10-4 L425-427  验证后原子登记并取消其余分支（terminate）；消息重试按事件标识去重
 * 运行：node main.ts（无 LLM、零 npm 依赖；三个场景全自动，约 2 秒）
 */
// 机制地图：[1] 场景A——两个真实子进程并发对同一行执行条件 UPDATE，演示"检查+写入"压缩进单条 SQL 的原子登记；
//           [2] 场景B——同一并发改成"先 SELECT 旧值 → 固定延迟 → 无条件 UPDATE"，确定性复现书 L346 预言的双登记；
//           [3] 场景C——Manager 在同一笔事务写登记+待发通知后立即退出，重启补发 acked=0 的通知，接收方按唯一编号去重（书 L348）。
import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SANDBOX = join(import.meta.dirname, "sandbox");
const WORKER = join(import.meta.dirname, "worker.ts");
// task 表固定一行 winner=NULL——三个场景共用的初始交接表（书 L336）；"有没有人登记过"就问这一行的 winner 是否为 NULL。
const TASK_SCHEMA = "CREATE TABLE task (id INTEGER PRIMARY KEY, winner TEXT); INSERT INTO task VALUES (1, NULL);";

interface Row { winner: string | null; }
interface NotifyRow { nonce: string; recipient: string; action: string; acked: number; }

// notify 表的字段语义（书 L348）：nonce 是通知的唯一编号，充当幂等键——补发时接收方凭它认出"这条我已处理过"；
// acked 是 Manager 侧的确认位（0=未确认，重启后要补发；1=回执已送达）。ack 丢失不破坏协议：接收端还有自己的去重台账 notify_seen。

/** 删除同名旧库后新建，保证每轮从书 L336 的初始状态（winner=NULL）开始。 */
function freshDb(file: string, schema: string): DatabaseSync {
  // 连 -journal/-wal/-shm 一起删：SQLite 的回滚日志/WAL 侧文件里可能残留旧库状态，不删则"全新开始"名不副实。
  for (const suffix of ["", "-journal", "-wal", "-shm"]) rmSync(join(SANDBOX, file + suffix), { force: true });
  const db = new DatabaseSync(join(SANDBOX, file));
  db.exec(schema);
  return db;
}

/** 启动一个 worker 子进程，实时转发它打印的每一行；退出后返回全部行。 */
function runWorker(label: string, args: string[]): Promise<string[]> {
  // 用 spawn（非 spawnSync）才能"同时"起两个子进程：两个进程各自抢同一条 SQLite 写锁，
  // 跨进程的锁争用才是书里说的并发场景——单进程里顺序执行两个函数复现不出这场竞争。
  // stdout 逐行实时转发，让子进程的动作与主进程的检查行出现在同一份输出里，便于对照观察。
  const child = spawn(process.execPath, [WORKER, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  const lines: string[] = [];
  let buf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buf += chunk;
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) { lines.push(line); console.log(`    ${line}`); }
    }
  });
  let err = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (c: string) => { err += c; });
  // 子进程非 0 退出会让整个 Promise 拒绝，最终由 main 顶部的 catch 转成非 0 退出码——
  // demo 是验证脚本，自身失败必须显式可见，不允许静默吞掉。
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => {
      if (buf.trim()) { lines.push(buf.trim()); console.log(`    ${buf.trim()}`); }
      if (code !== 0) reject(new Error(`${label} 异常退出 code=${code}${err.trim() ? "：" + err.trim() : ""}`));
      else resolve(lines);
    });
  });
}

// 只读检查表内容，用于三个场景结尾取证。注意机制保证的不是"某个成员赢"（谁先到由锁调度决定），
// 而是"恰好发生一次登记"——与书 L346"如果乙先到，表里记下的就是乙"一致。
const winnerOf = (db: DatabaseSync) => (db.prepare("SELECT winner FROM task WHERE id = 1").get() as Row).winner;

/** 场景A：两个 worker 并发提交，条件 UPDATE 原子登记（书 L331-344 的跨进程版）。
 *  验收两条：登记成功恰好 1 次（原子性）；沿用恰好 3 次（幂等性）——输出末尾的 [检查] 行给结论。 */
async function sceneA(): Promise<void> {
  console.log("[1] 场景A 原子登记：甲、乙两个 worker 并发抢占同一行（chapter10.md L331-344 的跨进程版）");
  const db = freshDb("atomic.db", TASK_SCHEMA);
  console.log("    文件库 sandbox/atomic.db 就绪：task(id=1, winner=NULL)；用 spawn（非 spawnSync）同时启动两个子进程");
  const dbPath = join(SANDBOX, "atomic.db");
  // Promise.all 让甲、乙几乎同时开跑：谁先拿到 SQLite 的写锁由库内调度决定，主进程不安排顺序。
  // 两个 worker 跑的是同一个 worker.ts 的 claim 分支（书 L331-344 那条单条条件 UPDATE 的跨进程版）。
  const [aLines, bLines] = await Promise.all([
    runWorker("worker-甲", [dbPath, "甲"]),
    runWorker("worker-乙", [dbPath, "乙"]),
  ]);
  const winner = winnerOf(db);
  // 收尾机制保证的是"恰好一次状态转换"，不是"某个成员赢"：winner 每轮可能不同，
  // 但"登记成功"恒为 1 次——跨轮对比这两个量，才能看清机制到底保证了什么（书 L346"如果乙先到，表里记下的就是乙"）。
  console.log(`    表内容：winner=${winner}（本轮 ${winner} 先到；谁赢每轮可能不同，但登记次数不变）`);
  const all = [...aLines, ...bLines];
  // 两条检查分别验收两个性质（书 L327 的定义句）：原子性看"登记成功"恰好 1 次——两个结果同时到达也只发生一次状态转换；
  // 幂等性看"沿用"恰好 3 次——赢家对同一 UPDATE 重试、输家首提、输家重试，同一事件重复到达一律退回已有结果。
  const claimed = all.filter((l) => l.includes("登记成功")).length;
  const reused = all.filter((l) => l.includes("沿用")).length;
  console.log(`    [检查] "登记成功"出现 ${claimed} 次（期望恰好 1）→ ${claimed === 1 ? "✓ 两个结果同时到达，只发生一次状态转换（原子性，L327）" : "✗ 意外，请报告"}`);
  console.log(`    [检查] "沿用已登记结果"出现 ${reused} 次（期望 3：输家首提 + 赢家重试 + 输家重试）→ ${reused === 3 ? "✓ 同一事件重复提交时沿用已有处理结果（幂等性，L327）" : "✗ 意外，请报告"}`);
  db.close();
}

/** 场景B：检查与写入拆开的对照——书 L346 的预言（双登记）被确定性复现。 */
async function sceneB(): Promise<void> {
  console.log("[2] 场景B 无原子保护对照：先 SELECT 旧值 → 固定 500ms → 无条件 UPDATE（chapter10.md L346）");
  const db = freshDb("racy.db", TASK_SCHEMA);
  console.log("    重置 winner=NULL；并发启动两个 racy worker（固定 500ms 延迟保证两读先于两写）");
  const dbPath = join(SANDBOX, "racy.db");
  // 与场景A唯一的差别在 worker 的写法：把"检查"（SELECT）与"写入"（无条件 UPDATE）拆成两步，中间隔一个固定延迟。
  // 固定 500ms 把真实系统里不受控的竞态窗口拉宽并排好序——两个 worker 必然都先读、后写，
  // 于是书 L346 的"就**可能**都读到空值"从概率事件变成确定性复现；真实系统里双登记只是概率事件。
  const [aLines, bLines] = await Promise.all([
    runWorker("worker-甲", [dbPath, "甲", "racy"]),
    runWorker("worker-乙", [dbPath, "乙", "racy"]),
  ]);
  const winner = winnerOf(db);
  // 与场景A相反：表内容恒有值但已无意义——两条登记都写了，谁留到最后只取决于写盘顺序；"登记了两次"本身才是要点。
  // 取证两件事：两行"(读到 winner=NULL)"证明两个执行者都在写入前读到了空值（双登记的前提）；
  // 表里 winner 只留最后写入者——先写者的更新被静默覆盖，全程没有任何报错。
  const nullReads = [...aLines, ...bLines].filter((l) => l.includes("(读到 winner=NULL)")).length;
  console.log(`    表内容：winner=${winner}（两条登记都写了，后写覆盖先写——双登记）`);
  console.log(`    [检查] 两个执行者都读到空值：${nullReads}/2 → ${nullReads === 2 ? "✓ 书 L346 的预言复现：「把检查和写入拆开，两个执行者就可能都读到空值」" : "✗ 未复现，请报告"}`);
  db.close();
}

/** 场景C：同事务登记+待发通知、Manager 崩溃、重启补发、接收方按唯一编号去重（书 L348）。 */
async function sceneC(): Promise<void> {
  console.log("[3] 场景C 崩溃恢复：同一事务写登记+待发通知 → 崩溃 → 重启补发 + 按唯一编号去重（chapter10.md L348）");
  // 三张表各司其职：task 登记结果；notify 是"待发/未确认"通知清单，与登记结果同一事务落盘——
  // "谁知道这条通知还没发"这个问题的答案只能来自登记那一刻就一起落盘的待发清单（拆成两笔事务，
  // 中间崩溃就会登记了结果却永远没人被通知）；notify_seen 是接收方（乙）的"已处理"台账，是幂等性的持久化载体。
  const db = freshDb(
    "crash.db",
    `${TASK_SCHEMA}
     CREATE TABLE notify (nonce TEXT PRIMARY KEY, recipient TEXT, action TEXT, acked INTEGER DEFAULT 0);
     CREATE TABLE notify_seen (nonce TEXT PRIMARY KEY);`,
  );
  console.log("    文件库 sandbox/crash.db 就绪：task(1,NULL) + notify(唯一编号,收件分支,要做的事,acked) + notify_seen");
  console.log("    启动 Manager 子进程：同一笔事务里写入已选定的结果和待发通知（node:sqlite 无 .transaction()，手动 BEGIN/COMMIT）");
  await runWorker("manager", [join(SANDBOX, "crash.db"), "manager", "manager-crash"]);
  // worker.ts 的 manager-crash 分支在 COMMIT 后立即 process.exit(0)——这里模拟书 L348 的"登记完成却没来得及通知乙就退出"。
  console.log("    —— Manager 已崩溃：winner=甲 已登记，但通知 n-001 没有发出。重启 Manager ——");

  // 重启后的 Manager：补发 acked=0 的通知；接收方（乙）按唯一编号去重。receiptGetsThrough=false 模拟回执丢失。
  // 三次重启构成一条收敛链："at-least-once 投递 + 接收端去重 = 效果上的 exactly-once 处理"：
  //   #1 乙执行了动作但回执丢失 → Manager 只能再补发；#2 乙凭 nonce 认出重复、直接沿用上次结果，这次回执送达置 acked=1；
  //   #3 已无未确认通知——acked 状态收敛，收尾闭环。Manager 端"宁可重发"，是否重复由接收端负责，两侧职责分开。
  function recoveryPass(tag: string, receiptGetsThrough: boolean): void {
    // 为什么补发同一条通知（同 nonce）而不是发一条新的：接收方认的是编号——换编号等于换了一个事件，去重随即失效。
    // 每轮补发只挑 acked=0 的：Manager 端不记录"发过没有"，只记录"确认过没有"——任何一条消息丢失都不破坏收尾。
    const pending = db.prepare("SELECT nonce, recipient, action FROM notify WHERE acked = 0 ORDER BY nonce").all() as NotifyRow[];
    if (pending.length === 0) { console.log(`  [${tag}] 没有 acked=0 的待发通知，收尾完成`); return; }
    console.log(`  [${tag}] 扫描到 ${pending.length} 条未确认通知，逐条补发`);
    for (const n of pending) {
      console.log(`  [${tag}] [补发] ${n.nonce} -> ${n.recipient}: ${n.action}`);
      // 接收端去重：notify_seen 里查得到 = 上次已处理过，直接沿用上次结果——动作（停止分支、清理资源）不会执行第二次。
      const seen = db.prepare("SELECT 1 AS s FROM notify_seen WHERE nonce = ?").get(n.nonce);
      if (seen) {
        console.log(`  [${tag}] 重复通知 ${n.nonce}，沿用上次处理结果`);
        if (receiptGetsThrough) { console.log(`  [${tag}] 这次回执送达：Manager 置 acked=1`); db.prepare("UPDATE notify SET acked = 1 WHERE nonce = ?").run(n.nonce); }
      } else {
        console.log(`  [${tag}] [乙] 首次收到 ${n.nonce}，执行动作：${n.action}（停止分支、清理资源；注明已采用的资料来自甲——实验10-4 L425 的 terminate 语义）`);
        // 首次处理：先把"已处理"编号落库再谈回执——即使回执丢了，下次补发也只会命中"沿用"分支。
        db.prepare("INSERT INTO notify_seen (nonce) VALUES (?)").run(n.nonce);
        if (!receiptGetsThrough) console.log(`  [${tag}] [模拟] 乙的确认回执在传输中丢失（书 L348：「即使乙已清理完毕、只是确认消息丢了……」），Manager 侧 acked 仍为 0`);
      }
    }
  }
  recoveryPass("重启#1", false); // 乙处理完毕，但回执丢失 → Manager 仍视其为未确认
  recoveryPass("重启#2", true);  // 再次补发：乙凭原编号认出，直接返回上次处理结果；回执送达
  recoveryPass("重启#3", true);  // 全部确认 → 无待补发
  const winner = winnerOf(db);
  // 终态取证三样齐了才算收尾闭环：winner 已登记、notify.acked=1（回执送达）、notify_seen 里有 n-001（接收端已去重）。
  const n = db.prepare("SELECT nonce, acked FROM notify WHERE nonce = 'n-001'").get() as { nonce: string; acked: number };
  const seen = (db.prepare("SELECT nonce FROM notify_seen").all() as { nonce: string }[]).map((r) => r.nonce).join(", ");
  console.log(`    表内容：winner=${winner}；notify: ${n.nonce} acked=${n.acked}；notify_seen: [${seen}]`);
  db.close();
}

async function main(): Promise<void> {
  // 三个场景顺序执行：A 正面（原子登记）、B 反面（无保护对照）、C 引申（崩溃恢复）——每个场景自建库、每轮删除重建、互不污染。
  mkdirSync(SANDBOX, { recursive: true });
  console.log("10-multi：双 worker 原子登记（SQLite claim）、无保护对照、崩溃恢复通知重放 —— chapter10.md L327-350");
  await sceneA();
  await sceneB();
  await sceneC();
  console.log("demo 完成");
}

// 任何场景抛错都转成非 0 退出码——读者/脚本可直接用退出码判断验证是否通过。
main().catch((e) => {
  console.error("demo 失败：", e instanceof Error ? e.message : e);
  process.exit(1);
});
