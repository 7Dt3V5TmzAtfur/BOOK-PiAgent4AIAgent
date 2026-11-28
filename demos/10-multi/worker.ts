/**
 * 10-multi/worker.ts —— 子进程入口（由 main.ts 用 child_process.spawn 启动，不是交互进程）
 * 用法：node worker.ts <dbPath> <name> [mode]
 *   mode 缺省 = claim          场景A：条件 UPDATE 原子登记（chapter10.md L331-344 的跨进程版）
 *   mode = racy                场景B：先读旧值 → 固定 500ms → 无条件写（chapter10.md L346 的反例）
 *   mode = manager-crash       场景C：Manager 同一笔事务登记+待发通知，提交后立即 process.exit()（L348）
 */
import { DatabaseSync } from "node:sqlite";

const [dbPath, name = "worker", mode = "claim"] = process.argv.slice(2);
const db = new DatabaseSync(dbPath);
// 并发写必需：node:sqlite 默认不装 busy handler，写锁冲突会直接抛 SQLITE_BUSY（未捕获 → 进程崩溃）。
// 对应书 L327「锁、事务或比较并交换都可以用于保护这一步」的最低限度工程保障。
db.exec("PRAGMA busy_timeout = 3000");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 场景A：单条条件 UPDATE 同时完成“检查还没人登记”与“写入提交者”（书 L346 对这句的正面写法）。 */
async function claim(): Promise<void> {
  await sleep(50 + Math.random() * 100); // 模拟各自干活、时长不同 → 谁先到每轮可能不同
  const stmt = db.prepare("UPDATE task SET winner = ? WHERE id = ? AND winner IS NULL");
  const first = stmt.run(name, 1);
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
  db.prepare("UPDATE task SET winner = ? WHERE id = ?").run(name, 1); // 无条件写：后写覆盖先写
  console.log(`${name} 已写入 (读到 winner=${old})`);
}

/** 场景C：Manager 在同一笔事务里写入已选定的结果和待发通知，提交后未发通知即退出。 */
function managerCrash(): void {
  // node:sqlite 没有 .transaction() 助手（本会话实测 typeof db.transaction === "undefined"），手动 BEGIN/COMMIT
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
