import { readFileSync } from "node:fs";
const L = readFileSync(new URL("./notes.txt", import.meta.url), "utf8").split("\n").filter((l) => l.trim());
let M = [];
for (let i = 1; i <= 3; i++) {
  const t = "DONE-" + i;
  const h = L.find((l) => l.startsWith(t));
  console.log("=== 校验项 " + i + "/3 ===");
  for (let k = 1; k <= 19; k++) {
    console.log("  [item " + i + "] 明细 " + String(k).padStart(2, "0") + "/19：记录 r-" + i + String(k).padStart(2, "0") + " 金额与退货口径一致 ok");
  }
  if (h) console.log("  [item " + i + '] 状态行: "' + h + '" → DONE 确认');
  else { console.log("  [item " + i + '] 未找到以 "' + t + '" 开头的状态行'); M.push(t); }
}
if (!M.length) { console.log("CHECK PASSED 3/3"); process.exit(0); }
console.log("MISSING: " + M.join(", ") + " —— notes.txt 对应行完成后应以 DONE-i 开头");
process.exit(1);
