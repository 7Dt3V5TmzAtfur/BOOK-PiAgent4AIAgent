// 07-eval — mini 评估 harness：程序判定 3 任务 + LLM judge 失败分类 + Pass@2/Pass^2 双指标
// 书出处：ai-agent-book/book/chapter7.md
//   §评估指标：成功的定义 L82-113（Pass@k 定义 L84、Pass^k 定义 L94、公式 L98-101、
//   样本配对估计 L105-107、统计单位一致 L113）、L103（p=0.6,k=5 对照例）
//   §自动化评估方法 L281（能用程序核验的优先写成程序检查）、L317（判断模型先评、程序汇总）
// 机制：每任务同一 prompt 独立调用 2 次（本地服务无种子，seedless=true）；
//   3 个程序判定器给出 {pass, mechanicalReason}；失败尝试交给 LLM judge 分类；
//   统计单位=任务：逐题算 Pass@2 / Pass^2（样本估计 + 二项公式估计）再对任务取均值。

// 机制地图：[1] 任务与判定规则清单 → [2] 逐任务 × 2 次独立尝试与程序判定 → [3] LLM judge 失败分类 →
//   [4] Pass@2/Pass^2 汇总（样本估计与二项公式估计并列）→ [5] 数值分裂的业务含义 → [6] report.json。
// 为什么每任务同一 prompt 跑 2 次：Pass@k 与 Pass^k 是同一批运行的两个视角（L84/L94）——
//   n=k=2 是能同时演示两种指标、又让样本估计公式（C(n-s,k)/C(n,k)）落码的最小配置。
import { writeFileSync } from "node:fs";
import { join } from "node:path";

// 本 demo 无回退（规格要求）：服务不可达/限流/非 200 直接退出码 1，不伪造结果——
// 评估 harness 的第一原则是"宁可失败也不产假数据"。N=K=2：每任务 2 次尝试，指标取 k=2。
const BASE_URL = "http://127.0.0.1:3065/v1";
const API_KEY = "123456789";
const MODEL = "sn-deepseek-v4-1-flash-1017";

const N = 2; // 每任务尝试次数 n（样本配对估计的分母组合 C(n,k)）
const K = 2; // Pass@2 / Pass^2 的 k

// judge 三字段（category/evidence/unavailable）可选：只有失败尝试才会有，由 [3] 段补写——
// pass 与 mechanicalReason 在 [2] 就已定死，judge 不回头修改。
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
// 判定器签名 (output)=>Verdict：与环境无关的纯函数——同一个判定器可复用到任何采集端。
type Task = {
  id: string;
  desc: string;
  prompt: string;
  rule: string;
  judge: (output: string) => Verdict;
};

// 单行化显示（换行转 \n），report.json 里保留逐字原文
const show = (s: string): string => s.replace(/\r/g, "\\r").replace(/\n/g, "\\n");

// 最小 OpenAI 兼容 chat 封装：网络错误/HTTP 非 200 都转成带上下文的异常向上抛（无回退规格）；
// 60s 超时防挂死。content 为空时兜底取 reasoning_content——推理模型有时只回思考字段。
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
  // HTTP 非 200 把状态码与响应体片段带进异常：限流（429）等场景的排错信息不能吞掉（无回退规格）。
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`LLM 服务返回 HTTP ${res.status}：${text.slice(0, 260)}`);
  }
  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string; reasoning_content?: string } }>;
  };
  // 只取第一个 choice：评估场景单候选；"多尝试"在调用层做（N 次独立调用），不靠服务端一次返回多选。
  const msg = data?.choices?.[0]?.message;
  const content = typeof msg?.content === "string" ? msg.content.trim() : "";
  // 流式/推理模型增量里可能先出现 reasoning_content 再出现 content；非流式兜底取其一
  return content || (typeof msg?.reasoning_content === "string" ? msg.reasoning_content.trim() : "");
}

// 3 个任务的判定器全部程序化，覆盖三类典型校验：结构解析（JSON.parse）、数值计算（最后数字）、
// 结构+指令（模板行转换）。mechanicalReason 三枚举（format/value/instruction）是程序给出的硬事实——
// judge 只在失败时出场做归因（L317），不参与通过判定。
const tasks: Task[] = [
  // T1 信息抽取：判定=JSON.parse 成功 + 三字段相等（amount 数值比较）——规则写进 rule 字段供打印，
  // 与 judge 闭包保持一致（规则即文档，也是 judge 提示词的素材）。
  {
    id: "T1",
    desc: "信息抽取 → JSON",
    prompt: `从下面的句子中抽取订单信息，以 JSON 对象输出。
字段：order（订单号字符串）、amount（金额数字）、status（"paid" 表示已支付）。
句子：订单 A-1024 的金额是 129.5 元，状态为已支付`,
    rule: 'JSON.parse(输出) 成功 且 order=="A-1024"、amount==129.5（数值比较）、status=="paid"；解析失败=format，字段不等=value',
    // 先过解析关（失败=format），再逐字段核对（不等=value）：两档失败原因在判定时点就分开。
    judge(out) {
      let obj: unknown;
      try {
        obj = JSON.parse(out.trim());
      } catch {
        return { pass: false, mechanicalReason: "format" };
      }
      // as Record 收窄 unknown：null/数组虽是 object，字段核对处会 fail（value）——不会误判通过。
      const o = obj as Record<string, unknown> | null;
      // amount 用 Number() 数值比较：字符串 "129.5" 也算过——语义正确优先于类型严苛（rule 字段同口径）。
      const ok =
        !!o && typeof o === "object" &&
        o["order"] === "A-1024" &&
        Number(o["amount"]) === 129.5 &&
        o["status"] === "paid";
      // 通过时记录判定所依据的维度：字段值全部核对一致
      return ok ? { pass: true, mechanicalReason: "value" } : { pass: false, mechanicalReason: "value" };
    },
  },
  // T2 算术：规格"允许算式文本"→ 判定取输出中最后一个数字的数值（等于 1081），而不是要求
  // 输出恰为 "1081"——宽进严出，卡结果不卡过程。
  {
    id: "T2",
    desc: "算术，只输出最终数字",
    prompt: "计算 23 × 47，只输出最终数字。",
    rule: "输出中最后一个数字的数值 == 1081（允许算式文本）；无任何数字=format，数值不等=value",
    // 取"最后一个数字"而不是全文匹配：允许算式文本、只要最终数字正确就算过。
    judge(out) {
      const norm = out.replace(/(\d),(\d)/g, "$1$2"); // 容忍千分位写法 1,081
      const nums = [...norm.matchAll(/-?\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
      if (nums.length === 0) return { pass: false, mechanicalReason: "format" };
      // "最后一个数字"= 最右边的数字 token：`1081` 或算式 `23×47=1081` 都以尾部数字为准。
      const last = nums[nums.length - 1];
      return last === 1081
        ? { pass: true, mechanicalReason: "value" }
        : { pass: false, mechanicalReason: "value" };
    },
  },
  // T3 模板转换：行数/竖线段数是 format 关卡，行序是 instruction 关卡（唯一会触发"结构合法但
  // 违反指令"的任务），字段值是 value 关卡——三枚举在此各有一例。
  {
    id: "T3",
    desc: "模板转换 NAME|QTY|PRICE",
    prompt: `把下面的原始数据逐行转换成 NAME|QTY|PRICE 模板输出（竖线 | 分隔、保持行序、只输出转换结果）：
苹果,5,3.2
香蕉,12,1.8
樱桃,0,9.9`,
    rule: "恰好 3 个非空行且每行 strip 后按 | 恰好切出 3 段=format 关卡；行集合相同但行序不一致=instruction；字段 strip 后与原始对应=value",
    // 关卡按最廉价判据优先：行数/段数（format）→ 字段逐行对应（value）→ 集合同而顺序错（instruction），
    // judge 才有结构化的归因起点。
    judge(out) {
      const lines = out.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
      const expected = [["苹果", "5", "3.2"], ["香蕉", "12", "1.8"], ["樱桃", "0", "9.9"]];
      if (lines.length !== 3 || lines.some((l) => l.split("|").length !== 3)) {
        return { pass: false, mechanicalReason: "format" };
      }
      // strip 后逐段比较：字段两侧空格不算错——模板转换的语义是"内容对应"，不是字节一致。
      const rows = lines.map((l) => l.split("|").map((s) => s.trim()));
      const eq = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);
      if (rows.every((r, i) => eq(r, expected[i]))) return { pass: true, mechanicalReason: "value" };
      // 集合比较用排序后的 join 串：行序无关地判断"内容是否都写了"——区分 instruction 与 value。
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
// judge 的输入=任务说明+机械判定结果+原始输出：mechanicalReason 先给了 judge 归类的"硬锚点"，
// 模型只补语义解读（错在哪、为什么），不推翻程序结论。
// 输出必须 JSON、重试 1 次、仍失败返回 null 标记 judgeUnavailable——judge 自身也是被评估对象（L317）。
async function judgeFailure(task: Task, attempt: Attempt): Promise<{ category: string; evidence: string } | null> {
  // reasonHelp 把三枚举的边界写进提示词：judge 不用猜 format/value/instruction 各自覆盖什么。
  const reasonHelp =
    "format=输出结构无法解析；value=结构可解析但字段/数值与期望不符；instruction=结构合法但违反任务指令（如行序错误）";
  // 提示词四件套：任务说明/机械判定+原因对照/原始输出/输出格式要求——材料、待评对象与判据同框（L317）。
  const user = [
    `任务说明：\n${task.prompt}`,
    `机械判定结果：失败（mechanicalReason=${attempt.mechanicalReason}；${reasonHelp}）`,
    `模型原始输出：\n${attempt.output}`,
    '请判断该失败属于哪类。只输出 JSON：{"category":"format|value|instruction|other","evidence":"不超过40字的依据"}',
  ].join("\n\n");
  // 最多 2 次（首次+重试 1 次）：重试不加纠偏文字，只靠模型自查格式；仍失败就承认 judge 不可用，
  // 不无限重试——judge 的预算也要有上界。
  for (let i = 0; i < 2; i++) {
    // judge 调用 temperature=0：分类要稳定可复现，与任务尝试的 temperature=1.0 形成对照。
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
        // evidence 截到 40 字：prompt 约定 + 程序截断双保险，模型不守约时以截断为准。
        return { category: obj.category, evidence: obj.evidence.slice(0, 40) };
      }
    } catch {
      // 解析失败 → 重试 1 次（书 L317：判断模型先评，最后由程序汇总兜底）
    }
  }
  return null;
}

// C(n,k) 用乘法累积而非阶乘：小 n 下数值等价且无溢出风险。它是两个样本估计公式的公共底座——
// Pass@k 样本估计=1-C(n-s,k)/C(n,k)（至少一次通过的组合占比），Pass^k 样本估计=C(s,k)/C(n,k)
// （全过的组合占比），对齐书 L105-107 的"通,败"配对记法。
function comb(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1);
  return r;
}
// 统一 3 位小数：样本估计只可能是 0/0.5/1（n=2），公式估计光滑——同列并列时裂口一目了然。
const fmt = (x: number): string => x.toFixed(3);

async function main(): Promise<void> {
  // 实测时长 22-55s（6 次任务调用 + 最多 6 次 judge 调用）：打总耗时方便对照 README 的实测记录。
  const t0 = Date.now();
  console.log("== 07-eval mini 评估 harness ==");
  console.log(`模型 ${MODEL} @ ${BASE_URL}`);
  console.log(`每任务 ${N} 次独立尝试（同一 prompt；本地服务无种子，seedless=true，temperature=1.0）`);

  // [1] 任务与判定规则
  console.log("\n[1] 3 个程序判定任务与判定规则");
  // 先把规则摆出来再跑：读者带着判定标准看 [2] 的原始输出，核对成本最低。
  for (const t of tasks) {
    console.log(`  ${t.id}（${t.desc}）`);
    console.log(`    prompt: ${show(t.prompt)}`);
    console.log(`    判定: ${t.rule}`);
  }

  // [2] 逐任务逐尝试：原始输出与程序判定
  // 同一 prompt 连发 N 次（temperature=1.0）：书 L113 统计单位一致——同一任务内的多次尝试
  // 才能按 L105-107 的"通,败"记法配对计数；meta.seedless=true 如实声明独立性来源不可控
  // （L113 末句：共享状态、缓存或相同故障也会使多次运行相关，独立性问题见 README 观察段）。
  const runs: Array<{ task: Task; attempts: Attempt[] }> = [];
  console.log("\n[2] 逐任务 × 2 次独立尝试：原始输出与程序判定");
  for (const t of tasks) {
    console.log(`  ${t.id}（${t.desc}）`);
    const attempts: Attempt[] = [];
    // 内层按 N 次独立调用：无种子服务下同一 prompt 不保证分化（实测输出可逐字相同，
    // 独立性退化讨论见 README）；原始输出与判定一起入 attempts，供 [3]/[4] 复用。
    for (let i = 0; i < N; i++) {
      const output = await chat([{ role: "user", content: t.prompt }], 1.0);
      const v = t.judge(output);
      attempts.push({ output, pass: v.pass, mechanicalReason: v.mechanicalReason });
      console.log(`    尝试 ${i + 1}/${N} 原始输出: ${show(output)}`);
      console.log(`      判定: ${v.pass ? "✅ pass" : "❌ fail"}（mechanicalReason=${v.mechanicalReason}）`);
    }
    // 一条 run=一个任务的 2 次尝试：[3] 按 run 遍历补 judge 字段，[4] 按 run 算指标。
    runs.push({ task: t, attempts });
  }

  // [3] LLM judge 失败分类
  console.log("\n[3] LLM judge 失败分类（每个失败尝试 1 次调用；解析失败重试 1 次，仍失败标记 judge 不可用）");
  // judge 只看不改：给失败尝试贴 category/evidence，不改 pass 值、不参与统计——
  // 分类的价值在"下次怎么修"，不在"这次过没过"（程序判定已定，L317：程序汇总兜底）。
  let failureCount = 0;
  for (const { task, attempts } of runs) {
    for (let i = 0; i < attempts.length; i++) {
      const a = attempts[i];
      // 只处理失败尝试：judge 调用次数=失败数（每失败 1 次），预算可控（README：最多 6 次）。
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
  // judge 跳过也要明说：让观察者知道 judge 路径本次未被真实覆盖（当日实测即此形态，stub 单测另行覆盖）。
  if (failureCount === 0) console.log("  本轮无失败尝试，judge 跳过。");

  // [4] 汇总表：样本估计（L105-107）与二项公式估计（L98-101）并列；统计单位=任务（L113）
  // 样本估计的落码：passAt2Sample=1-C(n-s,k)/C(n,k)（2 次里至少 1 次过的组合占比），
  // passPow2Sample=C(s,k)/C(n,k)（2 次全过的组合占比）——n=k=2 时退化为 s>=1 与 s==2。
  // 公式估计用 p̂=s/N 外推（1-(1-p̂)² 与 p̂²，L98-101）：光滑但带"各次独立、p̂ 稳定"假定（L109 警告的代价）。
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
  // 聚合=逐题算完再对任务取均值（L107/L113）：不做"跨题合并平方"——那需要各题同 p 且独立
  // 的额外假定（L109 明确警告"把 0.8 直接平方"的陷阱）。
  const agg = {
    passAt2Sample: perTask.reduce((a, p) => a + p.passAt2Sample, 0) / perTask.length,
    passPow2Sample: perTask.reduce((a, p) => a + p.passPow2Sample, 0) / perTask.length,
    passAt2Formula: perTask.reduce((a, p) => a + p.passAt2Formula, 0) / perTask.length,
    passPow2Formula: perTask.reduce((a, p) => a + p.passPow2Formula, 0) / perTask.length,
  };
  console.log("\n[4] 汇总（统计单位=任务：逐题计算再对任务取均值 —— 书 L107/L113；n=2, k=2）");
  console.log("  任务  尝试模式  s/2   pass@2(样本/公式)   pass^2(样本/公式)");
  // 打印对齐表头：尝试模式列（"通,败"）即 L105-107 的配对记法，两个指标各给样本/公式两列。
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
  // 数值分裂（书 L103 的 99.0% vs 7.8% 的 n=2 缩影）：同一份"1/2 通过"的记录，
  // pass@2 给 100%（重试能救）、pass^2 给 0%（可靠性不达标）——指标选择就是业务口径选择。
  const split = perTask.filter((p) => p.passAt2Sample === 1 && p.passPow2Sample === 0);
  if (split.length > 0) {
    for (const p of split) {
      console.log(`  ${p.id} 尝试模式=${p.pattern}（s=${p.s}/${N}）：pass@2 样本估计=100% 而 pass^2 样本估计=0% —— 数值分裂。`);
    }
  } else {
    console.log("  本次运行没有出现 s=1/2 的任务（每任务两次尝试同过或同败），未见 pass@2=100% / pass^2=0% 的分裂。");
  }
  // 口径示例明确标注"非本次实测"：全过的运行里没有自然分裂，用假设数字把两种指标的分歧摆出来。
  console.log("  口径示例（假设某任务 s=1/2、尝试模式“通,败”，非本次实测）：pass@2 样本=1-C(1,2)/C(2,2)=100%，pass^2 样本=C(1,2)/C(2,2)=0%");
  console.log("  —— 同一份“1/2 通过”的记录，两种指标给出 100% vs 0% 的数值分裂。");
  console.log("  pass@2 高而 pass^2 低 → 只适合允许重试的探索型使用（k 次里挑一次成功）；");
  console.log("  业务可靠性看 pass^k：要求多次运行都正确交付，这一成绩不合格。");
  console.log("  书中对照例（chapter7.md L103）：p=0.6、k=5 时 Pass@5≈99.0% vs Pass^5≈7.8% —— 五次通常能蒙对一次，五次全对仍罕见。");

  // [6] report.json
  // report.json 保留逐字原文与两套指标：judge 分类与 mechanicalReason 并存、互不覆盖——
  // 事后审计既看程序的硬事实，也看模型的语义归因（对照 Pi report.ts:360-414 的分组聚合思想）。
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
    // perTask 与 agg 平铺进 summary：逐题数字与均值都在，读者可自己验算"均值=逐题平均"。
    summary: { perTask, ...agg },
  };
  // 唯一的写文件动作：report.json 进 demo 目录（无子进程、无其他副作用）。
  const reportPath = join(import.meta.dirname, "report.json");
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`\n[6] report.json 已写入 ${reportPath}`);
  console.log(`总耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log("\ndemo 完成");
}

// 失败路径也是规格的一部分：打印错误与提示后退出码 1，不写 report.json、不打印"demo 完成"——
// 评估工具链里"静默降级"比崩溃更危险（假数据会污染结论）。
main().catch((err: Error) => {
  console.error(`\n[错误] ${err.message}`);
  console.error("本 demo 无回退（规格要求）：API 不可达即失败退出。请先启动本地 LLM 服务后再运行。");
  process.exit(1);
});
