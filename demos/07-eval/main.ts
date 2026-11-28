// 07-eval — mini 评估 harness：程序判定 3 任务 + LLM judge 失败分类 + Pass@2/Pass^2 双指标
// 书出处：ai-agent-book/book/chapter7.md
//   §评估指标：成功的定义 L82-113（Pass@k 定义 L84、Pass^k 定义 L94、公式 L98-101、
//   样本配对估计 L105-107、统计单位一致 L113）、L103（p=0.6,k=5 对照例）
//   §自动化评估方法 L281（能用程序核验的优先写成程序检查）、L317（判断模型先评、程序汇总）
// 机制：每任务同一 prompt 独立调用 2 次（本地服务无种子，seedless=true）；
//   3 个程序判定器给出 {pass, mechanicalReason}；失败尝试交给 LLM judge 分类；
//   统计单位=任务：逐题算 Pass@2 / Pass^2（样本估计 + 二项公式估计）再对任务取均值。

import { writeFileSync } from "node:fs";
import { join } from "node:path";

const BASE_URL = "http://127.0.0.1:3065/v1";
const API_KEY = "123456789";
const MODEL = "sn-deepseek-v4-1-flash-1017";

const N = 2; // 每任务尝试次数 n（样本配对估计的分母组合 C(n,k)）
const K = 2; // Pass@2 / Pass^2 的 k

type MechReason = "format" | "value" | "instruction";
type Verdict = { pass: boolean; mechanicalReason: MechReason };
type Attempt = {
  output: string;
  pass: boolean;
  mechanicalReason: MechReason;
  judgeCategory?: string;
  judgeEvidence?: string;
  judgeUnavailable?: boolean;
};
type Task = {
  id: string;
  desc: string;
  prompt: string;
  rule: string;
  judge: (output: string) => Verdict;
};

// 单行化显示（换行转 \n），report.json 里保留逐字原文
const show = (s: string): string => s.replace(/\r/g, "\\r").replace(/\n/g, "\\n");

async function chat(messages: Array<{ role: string; content: string }>, temperature: number): Promise<string> {
  let res: Response;
  try {
    res = await fetch(`${BASE_URL}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${API_KEY}` },
      body: JSON.stringify({ model: MODEL, messages, temperature }),
      signal: AbortSignal.timeout(60_000),
    });
  } catch (err) {
    throw new Error(`无法连接 LLM 服务 ${BASE_URL}：${(err as Error).message}`);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`LLM 服务返回 HTTP ${res.status}：${text.slice(0, 260)}`);
  }
  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string; reasoning_content?: string } }>;
  };
  const msg = data?.choices?.[0]?.message;
  const content = typeof msg?.content === "string" ? msg.content.trim() : "";
  // 流式/推理模型增量里可能先出现 reasoning_content 再出现 content；非流式兜底取其一
  return content || (typeof msg?.reasoning_content === "string" ? msg.reasoning_content.trim() : "");
}

const tasks: Task[] = [
  {
    id: "T1",
    desc: "信息抽取 → JSON",
    prompt: `从下面的句子中抽取订单信息，以 JSON 对象输出。
字段：order（订单号字符串）、amount（金额数字）、status（"paid" 表示已支付）。
句子：订单 A-1024 的金额是 129.5 元，状态为已支付`,
    rule: 'JSON.parse(输出) 成功 且 order=="A-1024"、amount==129.5（数值比较）、status=="paid"；解析失败=format，字段不等=value',
    judge(out) {
      let obj: unknown;
      try {
        obj = JSON.parse(out.trim());
      } catch {
        return { pass: false, mechanicalReason: "format" };
      }
      const o = obj as Record<string, unknown> | null;
      const ok =
        !!o && typeof o === "object" &&
        o["order"] === "A-1024" &&
        Number(o["amount"]) === 129.5 &&
        o["status"] === "paid";
      // 通过时记录判定所依据的维度：字段值全部核对一致
      return ok ? { pass: true, mechanicalReason: "value" } : { pass: false, mechanicalReason: "value" };
    },
  },
  {
    id: "T2",
    desc: "算术，只输出最终数字",
    prompt: "计算 23 × 47，只输出最终数字。",
    rule: "输出中最后一个数字的数值 == 1081（允许算式文本）；无任何数字=format，数值不等=value",
    judge(out) {
      const norm = out.replace(/(\d),(\d)/g, "$1$2"); // 容忍千分位写法 1,081
      const nums = [...norm.matchAll(/-?\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
      if (nums.length === 0) return { pass: false, mechanicalReason: "format" };
      const last = nums[nums.length - 1];
      return last === 1081
        ? { pass: true, mechanicalReason: "value" }
        : { pass: false, mechanicalReason: "value" };
    },
  },
  {
    id: "T3",
    desc: "模板转换 NAME|QTY|PRICE",
    prompt: `把下面的原始数据逐行转换成 NAME|QTY|PRICE 模板输出（竖线 | 分隔、保持行序、只输出转换结果）：
苹果,5,3.2
香蕉,12,1.8
樱桃,0,9.9`,
    rule: "恰好 3 个非空行且每行 strip 后按 | 恰好切出 3 段=format 关卡；行集合相同但行序不一致=instruction；字段 strip 后与原始对应=value",
    judge(out) {
      const lines = out.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
      const expected = [["苹果", "5", "3.2"], ["香蕉", "12", "1.8"], ["樱桃", "0", "9.9"]];
      if (lines.length !== 3 || lines.some((l) => l.split("|").length !== 3)) {
        return { pass: false, mechanicalReason: "format" };
      }
      const rows = lines.map((l) => l.split("|").map((s) => s.trim()));
      const eq = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);
      if (rows.every((r, i) => eq(r, expected[i]))) return { pass: true, mechanicalReason: "value" };
      const key = (r: string[]) => r.join("|");
      const rs = rows.map(key).sort();
      const es = expected.map(key).sort();
      const setEq = rs.length === es.length && rs.every((v, i) => v === es[i]);
      // 集合相同但顺序不对 → 违反了“保持行序”的指令，而非字段算错
      return { pass: false, mechanicalReason: setEq ? "instruction" : "value" };
    },
  },
];

// LLM judge：对每个失败尝试分类，只输出 JSON；解析失败重试 1 次，仍失败返回 null（judge 不可用）
async function judgeFailure(task: Task, attempt: Attempt): Promise<{ category: string; evidence: string } | null> {
  const reasonHelp =
    "format=输出结构无法解析；value=结构可解析但字段/数值与期望不符；instruction=结构合法但违反任务指令（如行序错误）";
  const user = [
    `任务说明：\n${task.prompt}`,
    `机械判定结果：失败（mechanicalReason=${attempt.mechanicalReason}；${reasonHelp}）`,
    `模型原始输出：\n${attempt.output}`,
    '请判断该失败属于哪类。只输出 JSON：{"category":"format|value|instruction|other","evidence":"不超过40字的依据"}',
  ].join("\n\n");
  for (let i = 0; i < 2; i++) {
    const raw = await chat(
      [
        { role: "system", content: "你是评估 judge，负责给失败尝试分类。只输出一个 JSON 对象，禁止输出任何其他文字或代码块标记。" },
        { role: "user", content: user },
      ],
      0,
    ); // 网络/HTTP 错误向上抛 → 全局按 API 不可达处理
    try {
      const obj = JSON.parse(raw) as { category?: unknown; evidence?: unknown };
      if (typeof obj?.category === "string" && typeof obj?.evidence === "string") {
        return { category: obj.category, evidence: obj.evidence.slice(0, 40) };
      }
    } catch {
      // 解析失败 → 重试 1 次（书 L317：判断模型先评，最后由程序汇总兜底）
    }
  }
  return null;
}

function comb(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1);
  return r;
}
const fmt = (x: number): string => x.toFixed(3);

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log("== 07-eval mini 评估 harness ==");
  console.log(`模型 ${MODEL} @ ${BASE_URL}`);
  console.log(`每任务 ${N} 次独立尝试（同一 prompt；本地服务无种子，seedless=true，temperature=1.0）`);

  // [1] 任务与判定规则
  console.log("\n[1] 3 个程序判定任务与判定规则");
  for (const t of tasks) {
    console.log(`  ${t.id}（${t.desc}）`);
    console.log(`    prompt: ${show(t.prompt)}`);
    console.log(`    判定: ${t.rule}`);
  }

  // [2] 逐任务逐尝试：原始输出与程序判定
  const runs: Array<{ task: Task; attempts: Attempt[] }> = [];
  console.log("\n[2] 逐任务 × 2 次独立尝试：原始输出与程序判定");
  for (const t of tasks) {
    console.log(`  ${t.id}（${t.desc}）`);
    const attempts: Attempt[] = [];
    for (let i = 0; i < N; i++) {
      const output = await chat([{ role: "user", content: t.prompt }], 1.0);
      const v = t.judge(output);
      attempts.push({ output, pass: v.pass, mechanicalReason: v.mechanicalReason });
      console.log(`    尝试 ${i + 1}/${N} 原始输出: ${show(output)}`);
      console.log(`      判定: ${v.pass ? "✅ pass" : "❌ fail"}（mechanicalReason=${v.mechanicalReason}）`);
    }
    runs.push({ task: t, attempts });
  }

  // [3] LLM judge 失败分类
  console.log("\n[3] LLM judge 失败分类（每个失败尝试 1 次调用；解析失败重试 1 次，仍失败标记 judge 不可用）");
  let failureCount = 0;
  for (const { task, attempts } of runs) {
    for (let i = 0; i < attempts.length; i++) {
      const a = attempts[i];
      if (a.pass) continue;
      failureCount++;
      const j = await judgeFailure(task, a);
      if (j) {
        a.judgeCategory = j.category;
        a.judgeEvidence = j.evidence;
        console.log(`  ${task.id} 尝试 ${i + 1}（${a.mechanicalReason}）→ category=${j.category}, evidence="${j.evidence}"`);
      } else {
        a.judgeUnavailable = true;
        console.log(`  ${task.id} 尝试 ${i + 1}（${a.mechanicalReason}）→ judge 不可用（2 次输出均无法解析为 JSON）`);
      }
    }
  }
  if (failureCount === 0) console.log("  本轮无失败尝试，judge 跳过。");

  // [4] 汇总表：样本估计（L105-107）与二项公式估计（L98-101）并列；统计单位=任务（L113）
  const perTask = runs.map(({ task, attempts }) => {
    const s = attempts.filter((a) => a.pass).length;
    return {
      id: task.id,
      pattern: attempts.map((a) => (a.pass ? "通" : "败")).join(","),
      s,
      passAt2Sample: 1 - comb(N - s, K) / comb(N, K),
      passPow2Sample: comb(s, K) / comb(N, K),
      passAt2Formula: 1 - (1 - s / N) ** 2,
      passPow2Formula: (s / N) ** 2,
    };
  });
  const agg = {
    passAt2Sample: perTask.reduce((a, p) => a + p.passAt2Sample, 0) / perTask.length,
    passPow2Sample: perTask.reduce((a, p) => a + p.passPow2Sample, 0) / perTask.length,
    passAt2Formula: perTask.reduce((a, p) => a + p.passAt2Formula, 0) / perTask.length,
    passPow2Formula: perTask.reduce((a, p) => a + p.passPow2Formula, 0) / perTask.length,
  };
  console.log("\n[4] 汇总（统计单位=任务：逐题计算再对任务取均值 —— 书 L107/L113；n=2, k=2）");
  console.log("  任务  尝试模式  s/2   pass@2(样本/公式)   pass^2(样本/公式)");
  for (const p of perTask) {
    console.log(
      `  ${p.id}   ${p.pattern}   ${p.s}/${N}   ${fmt(p.passAt2Sample)} / ${fmt(p.passAt2Formula)}       ${fmt(p.passPow2Sample)} / ${fmt(p.passPow2Formula)}`,
    );
  }
  console.log(
    `  均值  —         —    ${fmt(agg.passAt2Sample)} / ${fmt(agg.passAt2Formula)}       ${fmt(agg.passPow2Sample)} / ${fmt(agg.passPow2Formula)}`,
  );

  // [5] 业务含义解读
  console.log("\n[5] 业务含义解读");
  const split = perTask.filter((p) => p.passAt2Sample === 1 && p.passPow2Sample === 0);
  if (split.length > 0) {
    for (const p of split) {
      console.log(`  ${p.id} 尝试模式=${p.pattern}（s=${p.s}/${N}）：pass@2 样本估计=100% 而 pass^2 样本估计=0% —— 数值分裂。`);
    }
  } else {
    console.log("  本次运行没有出现 s=1/2 的任务（每任务两次尝试同过或同败），未见 pass@2=100% / pass^2=0% 的分裂。");
  }
  console.log("  口径示例（假设某任务 s=1/2、尝试模式“通,败”，非本次实测）：pass@2 样本=1-C(1,2)/C(2,2)=100%，pass^2 样本=C(1,2)/C(2,2)=0%");
  console.log("  —— 同一份“1/2 通过”的记录，两种指标给出 100% vs 0% 的数值分裂。");
  console.log("  pass@2 高而 pass^2 低 → 只适合允许重试的探索型使用（k 次里挑一次成功）；");
  console.log("  业务可靠性看 pass^k：要求多次运行都正确交付，这一成绩不合格。");
  console.log("  书中对照例（chapter7.md L103）：p=0.6、k=5 时 Pass@5≈99.0% vs Pass^5≈7.8% —— 五次通常能蒙对一次，五次全对仍罕见。");

  // [6] report.json
  const report = {
    meta: { model: MODEL, baseUrl: BASE_URL, seedless: true },
    tasks: runs.map(({ task, attempts }) => ({
      id: task.id,
      desc: task.desc,
      prompt: task.prompt,
      attempts: attempts.map((a) => ({
        output: a.output,
        pass: a.pass,
        mechanicalReason: a.mechanicalReason,
        ...(a.judgeCategory !== undefined ? { judgeCategory: a.judgeCategory } : {}),
        ...(a.judgeEvidence !== undefined ? { judgeEvidence: a.judgeEvidence } : {}),
        ...(a.judgeUnavailable ? { judgeUnavailable: true } : {}),
      })),
    })),
    summary: { perTask, ...agg },
  };
  const reportPath = join(import.meta.dirname, "report.json");
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`\n[6] report.json 已写入 ${reportPath}`);
  console.log(`总耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log("\ndemo 完成");
}

main().catch((err: Error) => {
  console.error(`\n[错误] ${err.message}`);
  console.error("本 demo 无回退（规格要求）：API 不可达即失败退出。请先启动本地 LLM 服务后再运行。");
  process.exit(1);
});
