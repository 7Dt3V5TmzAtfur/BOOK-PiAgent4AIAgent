// 06-ingress 入口垫片：规格指定机制本体为「单文件 Python（仅 stdlib）」，见 main.py。
// 本文件只做转发，让实验场的标准入口 `node main.ts` 可运行同一机制；不含任何 demo 逻辑。
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const args = process.argv.slice(2); // 可选 A / B，透传给 main.py
const r = spawnSync("python3", [join(import.meta.dirname, "main.py"), ...args], {
  cwd: import.meta.dirname,
  stdio: "inherit",
});
if (r.error) {
  console.error(`启动 python3 失败：${r.error.message}（也可直接运行 python3 main.py）`);
  process.exit(1);
}
process.exit(r.status ?? 1);
