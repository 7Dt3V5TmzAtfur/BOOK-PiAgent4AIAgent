// 09-retry-policy —— 实验 9-6：不可重试错误后反复调用：Prompt 提醒 vs 程序重试/熔断策略
// 运行：node main.ts（现场 LLM；服务不可达或中断时自动切换确定性回放，照常退出 0）
//       node main.ts --replay（强制确定性回放）
// 书出处：ai-agent-book/book/chapter9.md L188-190、L211、L221-225（实验 9-6，结论句在 L223）
import { runDemo } from "./run.ts";

// ---- LLM 常量（实验环境本地 OpenAI 兼容服务）----
const BASE_URL = "http://127.0.0.1:3065/v1";
const API_KEY = "123456789";
const MODEL = "sn-deepseek-v4-1-flash-1017";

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
    // 规格指定的确定性回退：现场 API 失败 → 全部配置改用预录轨迹回放/策略模拟器，照常退出 0
    const msg = e instanceof Error ? e.message : String(e);
    console.log(`\n※ 现场运行中断（${msg}），按规格切换 --replay 确定性回退并重跑全部配置（以下数字来源=回放，非现场运行）。`);
    await runDemo({ ...opts, forceReplay: true });
  }
}

main()
  .then(() => console.log("\ndemo 完成"))
  .catch((e) => {
    console.error("demo 失败:", e);
    process.exit(1);
  });
