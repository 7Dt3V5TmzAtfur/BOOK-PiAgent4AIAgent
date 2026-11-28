import { formatDate } from "../solution/format.js";
import assert from "node:assert/strict";

const CASES = [
  ["UTC 时间戳 -> YYYY-MM-DD", () => formatDate(1709596800), "2024-03-05"],
  ["空值返回空串", () => formatDate(""), ""],
  ["千分位时间戳字符串", () => formatDate("1,709,596,800"), "2024-03-05"],
];

let failed = 0;
for (const [name, run, expected] of CASES) {
  try {
    assert.equal(run(), expected);
    console.log(`PASS ${name}: ${JSON.stringify(expected)}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}: expected ${JSON.stringify(e.expected)}, got ${JSON.stringify(e.actual)}`);
  }
}
console.log(`${CASES.length - failed}/${CASES.length} assertions passed`);
process.exit(failed > 0 ? 1 : 0);
