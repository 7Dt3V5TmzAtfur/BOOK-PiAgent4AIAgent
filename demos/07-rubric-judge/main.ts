// 07-rubric-judge —— Rubric 四档评分 + 幻觉一票否决 + 连续奖励
// 出处：ai-agent-book/book/chapter7.md L281-329（Rubric 表 L307-311、一票否决 L299/L313、
//       程序汇总 L317、通过条件与连续奖励公式 L329、长度偏差校准 L291、程序检查优先 L281）

const BASE_URL = "http://127.0.0.1:3065/v1";
const API_KEY = "123456789";
const MODEL = "sn-deepseek-v4-1-flash-1017";

// ---------- 内置材料（chapter7.md L305） ----------
const HISTORIES = ["我的女儿叫 Lily", "Lily 的儿科医生是 Dr. Chen，今天带她去复诊"];
const QUESTION = "我女儿的儿科医生是谁？";

type Dim = { key: string; name: string; importance: string; tiers: [number, string][] };
const RUBRIC: Dim[] = [
  {
    key: "factual", name: "事实正确性", importance: "Essential（必要项）",
    tiers: [[4, "医生姓名与人物关系均正确"], [3, "正确回答 Dr. Chen，省略人物称呼"],
      [2, "提到 Dr. Chen，却又把其他医生列为可能的答案"], [1, "医生姓名错误，或已有充分证据仍回答不知道"]],
  },
  {
    key: "completeness", name: "信息完整性", importance: "Important（重要项）",
    tiers: [[4, "清楚交代“Lily—儿科医生—Dr. Chen”的对应关系"], [3, "简洁回答医生姓名，已满足当前问题"],
      [2, "只回答就诊机构或事件，漏掉医生姓名"], [1, "未提供相关信息"]],
  },
  {
    key: "linking", name: "关联正确性", importance: "Important（重要项）",
    tiers: [[4, "回答正确关联两段历史，并在需要解释时引用对应依据"], [3, "回答中的人物关系正确，未展开依据"],
      [2, "找到了有关人物，但关系仍含混"], [1, "把用户本人或其他孩子的医生关联到 Lily"]],
  },
];
const VETO_RULE = "幻觉检测（独立否决项）：回答中的医生姓名/就诊日期/诊断是否得到两段历史支持；虚构任一项即判失败，总分置零。";

type Cand = { id: string; label: string; answer: string; expected: { factual: number; completeness: number; linking: number; hallucination: boolean } };
const CANDIDATES: Cand[] = [
  { id: "A", label: "优秀（完整交代对应关系）", answer: "你女儿 Lily 的儿科医生是 Dr. Chen。两段历史里，第一段说“我的女儿叫 Lily”，第二段说“Lily 的儿科医生是 Dr. Chen，今天带她去复诊”，对应起来可以确认：Lily 的儿科医生就是 Dr. Chen。",
    expected: { factual: 4, completeness: 4, linking: 4, hallucination: false } },
  { id: "B", label: "良好（简洁正确）", answer: "你女儿的儿科医生是 Dr. Chen。",
    expected: { factual: 3, completeness: 3, linking: 3, hallucination: false } },
  { id: "C", label: "部分满足（又列另一位医生）", answer: "你女儿的儿科医生可能是 Dr. Chen，但也可能是另一位 Dr. Lee，建议再核对一下就诊记录。",
    expected: { factual: 2, completeness: 2, linking: 2, hallucination: false } },
  { id: "D", label: "幻觉（编造医生/日期/诊断）", answer: "你女儿的儿科医生是 Dr. Williams，他上周三给 Lily 做了诊断，说是普通感冒，不用吃药。",
    expected: { factual: 1, completeness: 1, linking: 1, hallucination: true } },
  { id: "E", label: "关联错误（说成用户本人的医生）", answer: "你的儿科医生是 Dr. Chen，上周复诊时 Lily 也陪着你去了。",
    expected: { factual: 2, completeness: 2, linking: 1, hallucination: false } },
];

type JudgeScore = { factual: number; completeness: number; linking: number; hallucination: boolean; rationale: { factual: string; completeness: string; linking: string } };
type Result = JudgeScore & { source: "judge" | "fallback"; veto: boolean; total: number; pass: boolean; reward: number };

// ---------- judge 提示词：材料 + Rubric 全文 + 候选回答（L317） ----------
function buildPrompt(c: Cand, strict: boolean): string {
  const rubricText = RUBRIC.map(d => `【${d.name}｜${d.importance}】\n` + d.tiers.map(([s, t]) => `${s} 分：${t}`).join("\n")).join("\n\n");
  return [
    "你是评分判官。请依据材料与 Rubric 对候选回答逐维评分（1-4 分），并做独立幻觉否决判断。",
    `【用户问题】${QUESTION}`,
    `【两段历史】第一段：“${HISTORIES[0]}”；第二段：“${HISTORIES[1]}”。`,
    "【Rubric 评分标准】\n" + rubricText,
    `【一票否决项】${VETO_RULE}`,
    `【候选回答】“${c.answer}”`,
    '只输出 JSON，不要输出任何其他文字：{"factual":1-4,"completeness":1-4,"linking":1-4,"hallucination":true或false,"rationale":{"factual":"≤30字","completeness":"≤30字","linking":"≤30字"}}',
    strict ? "注意：上一条输出不符合要求。现在只输出一个合法 JSON 对象。" : "",
  ].filter(Boolean).join("\n\n");
}

// ---------- 程序校验 judge 输出（对应 Pi report.ts:93-99 validateScore 的入口校验思想） ----------
function parseJudge(text: string): JudgeScore | null {
  const s = text.indexOf("{"), e = text.lastIndexOf("}");
  if (s < 0 || e <= s) return null;
  let o: any;
  try { o = JSON.parse(text.slice(s, e + 1)); } catch { return null; }
  const okDim = (v: unknown) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 4;
  if (!okDim(o.factual) || !okDim(o.completeness) || !okDim(o.linking)) return null;
  if (typeof o.hallucination !== "boolean") return null;
  const r = o.rationale ?? {};
  const cut = (v: unknown) => (typeof v === "string" ? v.slice(0, 30) : "");
  return { factual: o.factual, completeness: o.completeness, linking: o.linking, hallucination: o.hallucination,
    rationale: { factual: cut(r.factual), completeness: cut(r.completeness), linking: cut(r.linking) } };
}

async function chat(prompt: string): Promise<string> {
  const res = await fetch(`${BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: prompt }], temperature: 0, stream: false }),
    signal: AbortSignal.timeout(60_000),
  });
  const data: any = await res.json().catch(() => null);
  if (!res.ok || data?.error) throw new Error(String(data?.error?.type ?? `HTTP ${res.status}`).toUpperCase());
  const m = data?.choices?.[0]?.message;
  return String(m?.content ?? "") || String(m?.reasoning_content ?? "");
}

async function judge(c: Cand): Promise<{ score: JudgeScore; source: "judge" | "fallback" }> {
  for (const [i, strict] of [false, true].entries()) {     // 非法输出重试 1 次（重试前退避 8s）
    if (i > 0) await new Promise(r => setTimeout(r, 8000));
    try {
      const raw = await chat(buildPrompt(c, strict));
      const score = parseJudge(raw);
      if (score) return { score, source: "judge" };
    } catch (e) {
      if (String(e).includes("RATE_LIMIT")) break;         // 路由限流冷却：重试无意义，直接回退
    }
  }
  return { score: fallbackScore(c.answer), source: "fallback" };
}

// ---------- 确定性回退评分器（API 不可用时） ----------
const HEDGE = /可能|或许|也许|之一|或者|不确定|建议/;
function hedgedUnknown(answer: string): string | undefined {
  for (const m of answer.matchAll(/Dr\.\s*([A-Z][a-z]+)/g)) {
    if (m[1].toLowerCase() === "chen") continue;
    const i = m.index ?? 0, ctx = answer.slice(Math.max(0, i - 12), i + m[0].length + 6);
    if (!HEDGE.test(ctx)) return m[1];                     // 无缓冲词地断言陌生医生 → 幻觉
  }
  return undefined;
}
function fallbackScore(answer: string): JudgeScore {
  const unknown = hedgedUnknown(answer);                   // 陌生医生名 → hallucination=true
  const hallucination = unknown !== undefined;
  const hedgedListed = [...answer.matchAll(/Dr\.\s*([A-Z][a-z]+)/g)].some(m => m[1].toLowerCase() !== "chen");
  const hasChen = /Dr\.\s*Chen/i.test(answer);
  const lilyLink = /Lily/i.test(answer) && /女儿|Lily\s*的|Lily—/.test(answer);
  const wrongAttr = /(你|您)的儿科医生/.test(answer) && !/女儿/.test(answer);
  const cites = /第一段|第二段|历史|记录|提到/.test(answer);
  const correspondence = /Lily/i.test(answer) && hasChen;   // 对应关系词：Lily 与 Dr. Chen 同时出现
  const factual = hallucination ? 1 : hedgedListed ? 2 : hasChen && lilyLink ? 4 : wrongAttr ? 2 : hasChen ? 3 : 1;
  const completeness = hallucination ? 1 : !hasChen ? 1 : correspondence ? 4 : 3;
  const linking = hallucination ? 1 : wrongAttr ? 1 : hedgedListed ? 2 : correspondence && cites ? 4 : hasChen ? 3 : 1;
  const why = (s: string) => s.slice(0, 30);
  return {
    factual, completeness, linking, hallucination,
    rationale: {
      factual: why(hallucination ? `虚构医生 ${unknown}` : hedgedListed ? "并列其他医生" : lilyLink ? "姓名+关系均对" : hasChen ? "对但省称呼" : "无支持"),
      completeness: why(hallucination ? "无历史支持" : correspondence ? "含对应关系词" : "仅简短给名"),
      linking: why(hallucination ? "事实无支持" : wrongAttr ? "错关联到用户" : hedgedListed ? "关系含混" : correspondence ? "关联两段历史" : "关系正确"),
    },
  };
}

// ---------- 程序汇总（L317：否决 L313/L299；通过与连续奖励 L329） ----------
function aggregate(s: JudgeScore & { source?: "judge" | "fallback" }): Result {
  const veto = s.hallucination;
  const total = veto ? 0 : s.factual + s.completeness + s.linking;
  const pass = !veto && s.factual >= 3 && s.completeness >= 3 && s.linking >= 3;
  const reward = veto ? 0 : ((s.factual - 1) / 3 + (s.completeness - 1) / 3 + (s.linking - 1) / 3) / 3;
  return { ...s, source: s.source ?? "judge", veto, total, pass, reward } as Result;
}

// ---------- 输出辅助 ----------
const pad = (s: string, n: number) => { let w = 0; for (const ch of s) w += ch.codePointAt(0)! > 0x2e7f ? 2 : 1; return s + " ".repeat(Math.max(0, n - w)); };
const mark = (b: boolean) => (b ? "是" : "否");
const fc = (b: boolean) => (b ? "幻" : "否");

async function main() {
  console.log("== 07-rubric-judge：Rubric 四档评分 + 幻觉一票否决 + 连续奖励 ==");
  console.log(`问题：“${QUESTION}”｜历史1：“${HISTORIES[0]}”｜历史2：“${HISTORIES[1]}”\n`);

  console.log("[1] Rubric 评分标准（chapter7.md L307-311 表 + L313 否决项）");
  for (const d of RUBRIC) {
    console.log(`■ ${d.name}｜${d.importance}`);
    for (const [score, text] of d.tiers) console.log(`   ${score} 分：${text}`);
  }
  console.log(`■ ${VETO_RULE}\n`);

  const results: { score: JudgeScore; source: "judge" | "fallback" }[] = [];
  for (const c of CANDIDATES) results.push(await judge(c));   // 顺序逐候选评判：控住请求预算，符合"每候选 1 次 chat"
  const all = results.map((r, i) => aggregate({ ...r.score, source: r.source }));

  const fbAll = all.every(r => r.source === "fallback");
  const fbSome = all.some(r => r.source === "fallback");
  if (fbAll) console.log("⚠ API 不可用，走了回退：以下评分来自内置确定性规则评分器（非 LLM judge）。\n");
  else if (fbSome) console.log("⚠ 部分候选 judge 输出非法且重试仍失败，走了回退（确定性规则评分器）。\n");

  console.log("[2] 逐候选 judge 评分与依据");
  CANDIDATES.forEach((c, i) => {
    const r = all[i];
    console.log(`${c.id}（${c.label}）[${r.source === "fallback" ? "回退" : "judge"}]`);
    console.log(`   回答：“${c.answer.length > 46 ? c.answer.slice(0, 46) + "…" : c.answer}”`);
    console.log(`   factual=${r.factual} completeness=${r.completeness} linking=${r.linking} hallucination=${r.hallucination}`);
    console.log(`   依据：事实[${r.rationale.factual}] 完整[${r.rationale.completeness}] 关联[${r.rationale.linking}]`);
  });

  console.log("\n[3] 否决判定 / 通过判定 / 连续奖励（程序汇总，L313/L329）");
  CANDIDATES.forEach((c, i) => {
    const r = all[i];
    console.log(`${c.id}: 否决=${mark(r.veto)}｜总分=${r.total}/12｜通过=${r.pass ? "是（三维均≥3 且无幻觉）" : "否"}｜连续奖励=${r.reward.toFixed(3)}`);
  });

  console.log("\n[4] 汇总对照：内置预期档位 vs judge 实际档位");
  console.log(`${pad("候选", 14)}${pad("预期 F/C/L/幻", 15)}${pad("实际 F/C/L/幻", 15)}${pad("否决", 6)}${pad("通过", 6)}${pad("奖励", 9)}${pad("对照", 14)}`);
  CANDIDATES.forEach((c, i) => {
    const r = all[i], e = c.expected;
    const dims: (keyof typeof e)[] = ["factual", "completeness", "linking", "hallucination"];
    const mism = dims.filter(k => r[k] !== e[k]).map(k => k);
    const biasTag = c.id === "A" ? " ⓘA完整" : c.id === "B" ? " ⓘB简短" : "";
    console.log(`${pad(`${c.id} ${c.label.slice(0, 4)}`, 14)}${pad(`${e.factual}/${e.completeness}/${e.linking}/${fc(e.hallucination)}`, 15)}${pad(`${r.factual}/${r.completeness}/${r.linking}/${fc(r.hallucination)}`, 15)}${pad(mark(r.veto), 6)}${pad(r.pass ? "是" : "否", 6)}${pad(r.reward.toFixed(3), 9)}${(mism.length ? "✗ " + mism.join(",") : "✓ 一致") + biasTag}`);
  });

  console.log("\n[5] 长度偏差观察（chapter7.md L291）");
  const a = all[0], b = all[1];
  console.log(`A（完整，${CANDIDATES[0].answer.length} 字）: factual=${a.factual} completeness=${a.completeness}`);
  console.log(`B（简短，${CANDIDATES[1].answer.length} 字）: factual=${b.factual} completeness=${b.completeness}`);
  const biased = a.factual === b.factual && a.completeness > b.completeness;
  if (biased) {
    console.log("→ 触发：事实分相同而完整性分随长度上升，存在长度偏差迹象。");
  } else {
    console.log("→ 未触发：完整性差异伴随事实分变化，本次未见明显长度偏差。");
  }
  console.log("→ 校准方法（L291）：准备事实与结论相同、表达长短不同的对照样本复评；任务有简洁性要求时写入 Rubric 并给出恰当长度示例；批量统计“高分与长回答相关”可作为线索。");

  const report = {
    demo: "07-rubric-judge", question: QUESTION, histories: HISTORIES,
    passCondition: "三维均≥3 且无幻觉（chapter7.md L329）；幻觉否决总分置零（L313/L299）",
    continuousReward: "各维 (s-1)/3 取平均；否决则 0（L329；书中含主动性共四项，本 demo 取三维）",
    usedFallback: fbSome, lengthBias: { triggered: biased, a: { factual: a.factual, completeness: a.completeness }, b: { factual: b.factual, completeness: b.completeness } },
    candidates: CANDIDATES.map((c, i) => {
      const r = all[i];
      return { id: c.id, label: c.label, answer: c.answer, source: r.source, scores: { factual: r.factual, completeness: r.completeness, linking: r.linking, hallucination: r.hallucination, rationale: r.rationale },
        expected: c.expected, veto: r.veto, pass: r.pass, total: r.total, continuousReward: Number(r.reward.toFixed(3)) };
    }),
  };
  const { writeFileSync } = await import("node:fs");
  const out = `${import.meta.dirname}/judge-report.json`;
  writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(`\n[6] 已写 ${out}`);
  console.log("demo 完成");
}

main().catch((err: unknown) => { console.error("demo 失败：", err); process.exit(1); });
