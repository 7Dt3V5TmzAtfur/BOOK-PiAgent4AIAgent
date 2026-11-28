/**
 * 10-multi/worker.ts —— 子进程入口（由 main.ts 用 child_process.spawn 启动，不是交互进程）
 * 用法：node worker.ts <dbPath> <name> [mode]
 *   mode 缺省 = claim          场景A：条件 UPDATE 原子登记（chapter10.md L331-344 的跨进程版）
 *   mode = racy                场景B：先读旧值 → 固定 500ms → 无条件写（chapter10.md L346 的反例）
 *   mode = manager-crash       场景C：Manager 同一笔事务登记+待发通知，提交后立即 process.exit()（L348）
 */
// 机制地图：claim——单条条件 UPDATE 原子登记 + 重试验证幂等（提交方方向）；racy——读/写拆开 + 固定延迟，确定性复现双登记；
//           manager-crash——同一事务登记+待发通知后立即退出，留下"登记了结果却没人被通知"的残局，交给主进程的重启补发去收尾。
import { DatabaseSync } from "node:sqlite";

const [dbPath, name = "worker", mode = "claim"] = process.argv.slice(2);
const db = new DatabaseSync(dbPath);
// 并发写必需：node:sqlite 默认不装 busy handler，写锁冲突会直接抛 SQLITE_BUSY（未捕获 → 进程崩溃）。
// 对应书 L327「锁、事务或比较并交换都可以用于保护这一步」的最低限度工程保障。
// 实测去掉这行的行为：另一 worker 持锁期间本进程直接抛 database is locked 并以非 0 退出；
// 有了它，SQLite 把"立刻失败"换成"等待（本 demo 设 3 秒）再报错"，短暂的写锁冲突被吸收成库内等待。
db.exec("PRAGMA busy_timeout = 3000");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 场景A：单条条件 UPDATE 同时完成“检查还没人登记”与“写入提交者”（书 L346 对这句的正面写法）。 */
async function claim(): Promise<void> {
  await sleep(50 + Math.random() * 100); // 模拟各自干活、时长不同 → 谁先到每轮可能不同
  // 防双登记的关键在 WHERE winner IS NULL：一条语句里先检查"还没人登记"、再写入提交者，两步不可拆分——
  // 书 L327 把这类手法归为"锁、事务或比较并交换"。两个并发提交在 SQLite 的单写者锁前串行化：
  // 后到者拿到写锁时 winner 已非 NULL，条件不成立 → changes=0 → 走"沿用"分支，双登记没有发生的机会。
  const stmt = db.prepare("UPDATE task SET winner = ? WHERE id = ? AND winner IS NULL");
  const first = stmt.run(name, 1);
  // changes===1 说明本进程就是登记者；changes===0 说明别人已登记（或自己重试）——两种情况都收敛到同一个稳定状态。
  console.log(first.changes === 1 ? `${name} 登记成功` : `${name} 沿用已登记结果`);
  // 同一 worker 对同一 UPDATE 重试一次：验证幂等（书 L329「甲又重试了一次」）
  const retry = stmt.run(name, 1);
  console.log(retry.changes === 1 ? `${name} 重试一次：登记成功（不应发生）` : `${name} 重试一次：沿用已登记结果`);
}

/** 场景B：把检查（SELECT）和写入（无条件 UPDATE）拆开——书 L346 预言的双登记复现路径。 */
async function racy(): Promise<void> {
  const row = db.prepare("SELECT winner FROM task WHERE id = ?").get(1) as { winner: string | null };
  const old = row.winner === null ? "NULL" : row.winner;
  await sleep(500); // 固定延迟：保证两个 worker 都先读、后写，双登记确定性复现
  // 对照错在哪一步：SELECT 与 UPDATE 之间隔着一个 500ms 的窗口，另一个 worker 在同一窗口里做了同样的"检查"——
  // 两个检查都在写入发生前通过；随后的 UPDATE 不带任何条件，先写者的登记被后写者整份覆盖（无原子性），
  // 也没有"沿用"的依据（无幂等）。书 L346 一句反话的具体形态就在这三行里。
  db.prepare("UPDATE task SET winner = ? WHERE id = ?").run(name, 1); // 无条件写：后写覆盖先写
  console.log(`${name} 已写入 (读到 winner=${old})`);
}

/** 场景C：Manager 在同一笔事务里写入已选定的结果和待发通知，提交后未发通知即退出。 */
function managerCrash(): void {
  // node:sqlite 没有 .transaction() 助手（本会话实测 typeof db.transaction === "undefined"），手动 BEGIN/COMMIT
  // 为什么通知要和登记同一笔事务（书 L348 的交接问题）：拆成两笔，"先登记、后崩溃"就会留下登记了结果、
  // 却没有任何人知道还要通知谁的残局；同一笔事务落盘后，"还没发出去的通知"作为数据存在（acked=0 的行），
  // 要么都落盘、要么都不落盘——重启的 Manager 才有据可补。
  db.exec("BEGIN");
  db.prepare("UPDATE task SET winner = ? WHERE id = ?").run("甲", 1);
  db.prepare("INSERT INTO notify (nonce, recipient, action, acked) VALUES (?, ?, ?, ?)").run("n-001", "乙", "terminate", 0);
  db.exec("COMMIT");
  console.log("[Manager] 事务已提交：登记 winner=甲 + 待发通知 n-001(乙, terminate, acked=0)");
  process.exit(0); // 模拟 Manager 登记完成、却没来得及通知乙就退出（书 L348 的交接问题）
}

if (mode === "racy") {
  racy().catch((e) => { console.error(String(e)); process.exit(1); });
} else if (mode === "manager-crash") {
  managerCrash();
} else {
  claim().catch((e) => { console.error(String(e)); process.exit(1); });
}
