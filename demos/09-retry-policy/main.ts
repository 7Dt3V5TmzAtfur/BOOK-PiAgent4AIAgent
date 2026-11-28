// 09-retry-policy —— 实验 9-6：不可重试错误后反复调用：Prompt 提醒 vs 程序重试/熔断策略
// 运行：node main.ts（现场 LLM；服务不可达或中断时自动切换确定性回放，照常退出 0）
//       node main.ts --replay（强制确定性回放）
// 书出处：ai-agent-book/book/chapter9.md L188-190、L211、L221-225（实验 9-6，结论句在 L223）
//
// 机制地图（三配置单变量对照，输出 [1]-[5] 顺序）：
//   [1] ① 基线——裸工具，模型收到不可重试错误后自行决定下一步（同参重复调用的原始失败形态在这里出现）；
//   [2] ② 指令修复——同一条重试/熔断规则写进 system prompt（对模型可见）；
//   [3] ③ 程序修复——同一条规则写进工具包装层（对模型无感知：system prompt 与 ① 完全相同）；
//   [4] [5] 对比表与结论——三配置的成功率、同参重复次数、瞬态恢复率对照，验证书 L223 的倾向。
// 实验骨架（书 L211）：失败重放集（复现原失败）→ 临时故障集（测恢复）→ 回归集（确认旧任务不破）。
import { runDemo } from "./run.ts";

// ---- LLM 常量（实验环境本地 OpenAI 兼容服务）----
// 为什么常量放 main.ts 顶部：README 的可达性自检命令与本文件一一对应；模型名/端点换成别的即可复做实验。
const BASE_URL = "http://127.0.0.1:3065/v1";
const API_KEY = "123456789";
const MODEL = "sn-deepseek-v4-1-flash-1017";

// 入口只管两件事：选通路（现场/回放）、现场失败时按规格降级。三种配置的真正逻辑在 run.ts
// （harness 包装、策略模拟器、对比表），本文件刻意保持薄——通路的切换不影响实验语义。
async function main(): Promise<void> {
  const forceReplay = process.argv.includes("--replay");
  const opts = { baseUrl: BASE_URL, apiKey: API_KEY, model: MODEL, forceReplay };
  if (forceReplay) {
    await runDemo(opts);
    return;
  }
  try {
    await runDemo(opts);
  } catch (e) {
    // 回退捕获整个现场运行：任何一次 API 失败都不留"半现场"数字——要么全现场、要么全回放，
    // 对比表的三行永远同源，这是"数字来源逐项标注"得以成立的前提。
    // 规格指定的确定性回退：现场 API 失败 → 全部配置改用预录轨迹回放/策略模拟器，照常退出 0
    const msg = e instanceof Error ? e.message : String(e);
    console.log(`\n※ 现场运行中断（${msg}），按规格切换 --replay 确定性回退并重跑全部配置（以下数字来源=回放，非现场运行）。`);
    await runDemo({ ...opts, forceReplay: true });
  }
}

// 回放路径自身再失败才是真失败（预录轨迹缺失/后端异常）：此时无路可退，非 0 退出。
main()
  .then(() => console.log("\ndemo 完成"))
  .catch((e) => {
    console.error("demo 失败:", e);
    process.exit(1);
  });
