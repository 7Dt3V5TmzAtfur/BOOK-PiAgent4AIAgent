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
import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SANDBOX = join(import.meta.dirname, "sandbox");
const WORKER = join(import.meta.dirname, "worker.ts");
const TASK_SCHEMA = "CREATE TABLE task (id INTEGER PRIMARY KEY, winner TEXT); INSERT INTO task VALUES (1, NULL);";

interface Row { winner: string | null; }
interface NotifyRow { nonce: string; recipient: string; action: string; acked: number; }

/** 删除同名旧库后新建，保证每轮从书 L336 的初始状态（winner=NULL）开始。 */
function freshDb(file: string, schema: string): DatabaseSync {
  for (const suffix of ["", "-journal", "-wal", "-shm"]) rmSync(join(SANDBOX, file + suffix), { force: true });
  const db = new DatabaseSync(join(SANDBOX, file));
  db.exec(schema);
  return db;
}

/** 启动一个 worker 子进程，实时转发它打印的每一行；退出后返回全部行。 */
function runWorker(label: string, args: string[]): Promise<string[]> {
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
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => {
      if (buf.trim()) { lines.push(buf.trim()); console.log(`    ${buf.trim()}`); }
      if (code !== 0) reject(new Error(`${label} 异常退出 code=${code}${err.trim() ? "：" + err.trim() : ""}`));
      else resolve(lines);
    });
  });
}

const winnerOf = (db: DatabaseSync) => (db.prepare("SELECT winner FROM task WHERE id = 1").get() as Row).winner;

/** 场景A：两个 worker 并发提交，条件 UPDATE 原子登记（书 L331-344 的跨进程版）。 */
async function sceneA(): Promise<void> {
  console.log("[1] 场景A 原子登记：甲、乙两个 worker 并发抢占同一行（chapter10.md L331-344 的跨进程版）");
  const db = freshDb("atomic.db", TASK_SCHEMA);
  console.log("    文件库 sandbox/atomic.db 就绪：task(id=1, winner=NULL)；用 spawn（非 spawnSync）同时启动两个子进程");
  const dbPath = join(SANDBOX, "atomic.db");
  const [aLines, bLines] = await Promise.all([
    runWorker("worker-甲", [dbPath, "甲"]),
    runWorker("worker-乙", [dbPath, "乙"]),
  ]);
  const winner = winnerOf(db);
  console.log(`    表内容：winner=${winner}（本轮 ${winner} 先到；谁赢每轮可能不同，但登记次数不变）`);
  const all = [...aLines, ...bLines];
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
  const [aLines, bLines] = await Promise.all([
    runWorker("worker-甲", [dbPath, "甲", "racy"]),
    runWorker("worker-乙", [dbPath, "乙", "racy"]),
  ]);
  const winner = winnerOf(db);
  const nullReads = [...aLines, ...bLines].filter((l) => l.includes("(读到 winner=NULL)")).length;
  console.log(`    表内容：winner=${winner}（两条登记都写了，后写覆盖先写——双登记）`);
  console.log(`    [检查] 两个执行者都读到空值：${nullReads}/2 → ${nullReads === 2 ? "✓ 书 L346 的预言复现：「把检查和写入拆开，两个执行者就可能都读到空值」" : "✗ 未复现，请报告"}`);
  db.close();
}

/** 场景C：同事务登记+待发通知、Manager 崩溃、重启补发、接收方按唯一编号去重（书 L348）。 */
async function sceneC(): Promise<void> {
  console.log("[3] 场景C 崩溃恢复：同一事务写登记+待发通知 → 崩溃 → 重启补发 + 按唯一编号去重（chapter10.md L348）");
  const db = freshDb(
    "crash.db",
    `${TASK_SCHEMA}
     CREATE TABLE notify (nonce TEXT PRIMARY KEY, recipient TEXT, action TEXT, acked INTEGER DEFAULT 0);
     CREATE TABLE notify_seen (nonce TEXT PRIMARY KEY);`,
  );
  console.log("    文件库 sandbox/crash.db 就绪：task(1,NULL) + notify(唯一编号,收件分支,要做的事,acked) + notify_seen");
  console.log("    启动 Manager 子进程：同一笔事务里写入已选定的结果和待发通知（node:sqlite 无 .transaction()，手动 BEGIN/COMMIT）");
  await runWorker("manager", [join(SANDBOX, "crash.db"), "manager", "manager-crash"]);
  console.log("    —— Manager 已崩溃：winner=甲 已登记，但通知 n-001 没有发出。重启 Manager ——");

  // 重启后的 Manager：补发 acked=0 的通知；接收方（乙）按唯一编号去重。receiptGetsThrough=false 模拟回执丢失。
  function recoveryPass(tag: string, receiptGetsThrough: boolean): void {
    const pending = db.prepare("SELECT nonce, recipient, action FROM notify WHERE acked = 0 ORDER BY nonce").all() as NotifyRow[];
    if (pending.length === 0) { console.log(`  [${tag}] 没有 acked=0 的待发通知，收尾完成`); return; }
    console.log(`  [${tag}] 扫描到 ${pending.length} 条未确认通知，逐条补发`);
    for (const n of pending) {
      console.log(`  [${tag}] [补发] ${n.nonce} -> ${n.recipient}: ${n.action}`);
      const seen = db.prepare("SELECT 1 AS s FROM notify_seen WHERE nonce = ?").get(n.nonce);
      if (seen) {
        console.log(`  [${tag}] 重复通知 ${n.nonce}，沿用上次处理结果`);
        if (receiptGetsThrough) { console.log(`  [${tag}] 这次回执送达：Manager 置 acked=1`); db.prepare("UPDATE notify SET acked = 1 WHERE nonce = ?").run(n.nonce); }
      } else {
        console.log(`  [${tag}] [乙] 首次收到 ${n.nonce}，执行动作：${n.action}（停止分支、清理资源；注明已采用的资料来自甲——实验10-4 L425 的 terminate 语义）`);
        db.prepare("INSERT INTO notify_seen (nonce) VALUES (?)").run(n.nonce);
        if (!receiptGetsThrough) console.log(`  [${tag}] [模拟] 乙的确认回执在传输中丢失（书 L348：「即使乙已清理完毕、只是确认消息丢了……」），Manager 侧 acked 仍为 0`);
      }
    }
  }
  recoveryPass("重启#1", false); // 乙处理完毕，但回执丢失 → Manager 仍视其为未确认
  recoveryPass("重启#2", true);  // 再次补发：乙凭原编号认出，直接返回上次处理结果；回执送达
  recoveryPass("重启#3", true);  // 全部确认 → 无待补发
  const winner = winnerOf(db);
  const n = db.prepare("SELECT nonce, acked FROM notify WHERE nonce = 'n-001'").get() as { nonce: string; acked: number };
  const seen = (db.prepare("SELECT nonce FROM notify_seen").all() as { nonce: string }[]).map((r) => r.nonce).join(", ");
  console.log(`    表内容：winner=${winner}；notify: ${n.nonce} acked=${n.acked}；notify_seen: [${seen}]`);
  db.close();
}

async function main(): Promise<void> {
  mkdirSync(SANDBOX, { recursive: true });
  console.log("10-multi：双 worker 原子登记（SQLite claim）、无保护对照、崩溃恢复通知重放 —— chapter10.md L327-350");
  await sceneA();
  await sceneB();
  await sceneC();
  console.log("demo 完成");
}

main().catch((e) => {
  console.error("demo 失败：", e instanceof Error ? e.message : e);
  process.exit(1);
});
