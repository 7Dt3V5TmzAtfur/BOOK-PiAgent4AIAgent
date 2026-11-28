// 07-rubric-judge —— Rubric 四档评分 + 幻觉一票否决 + 连续奖励
// 出处：ai-agent-book/book/chapter7.md L281-329（Rubric 表 L307-311、一票否决 L299/L313、
//       程序汇总 L317、通过条件与连续奖励公式 L329、长度偏差校准 L291、程序检查优先 L281）

// 机制地图：[1] 打印 Rubric 三维四档+否决项 → [2] 逐候选 judge 评分（非法重试 1 次，仍败走回退）→
//   [3] 程序汇总：否决置零/通过判定/连续奖励 → [4] 预期 vs 实际档位对照 → [5] 长度偏差观察 → [6] judge-report.json。
// 分工边界（L281/L317）：judge 只产"三维分数+幻觉布尔"的原始判断；校验、否决、通过、奖励全部
//   程序计算——模型负责读语义，规则执行零容忍地留给代码。
const BASE_URL = "http://127.0.0.1:3065/v1";
const API_KEY = "123456789";
const MODEL = "sn-deepseek-v4-1-flash-1017";

// ---------- 内置材料（chapter7.md L305） ----------
// 材料与问题取自书中记忆 Rubric 的场景：两段历史 + 一问——judge 必须关联两段才能答对，
// "关联正确性"维度才有区分度（L305 的原题形态）。
const HISTORIES = ["我的女儿叫 Lily", "Lily 的儿科医生是 Dr. Chen，今天带她去复诊"];
const QUESTION = "我女儿的儿科医生是谁？";

type Dim = { key: string; name: string; importance: string; tiers: [number, string][] };
// Rubric 是结构化数据而非散文（L293-301 设计准则的落地）：每维带 importance 权重标签
// （Essential/Important）与四档判据文本——判据自包含（L301），judge 不需要额外上下文就能打分。
// 四档是"行为分级"不是"分数刻度"：4/3 的差别是"是否交代对应关系"，不是数值精度。
const RUBRIC: Dim[] = [
  // Essential 维：事实正确性——否决的"事实"主要落在这里；4/3 分界是"是否省略人物称呼"。
  {
    key: "factual", name: "事实正确性", importance: "Essential（必要项）",
    tiers: [[4, "医生姓名与人物关系均正确"], [3, "正确回答 Dr. Chen，省略人物称呼"],
      [2, "提到 Dr. Chen，却又把其他医生列为可能的答案"], [1, "医生姓名错误，或已有充分证据仍回答不知道"]],
  },
  // Important 维：信息完整性——长度偏差观察主要盯它（A/B 完整性差一档而事实分相同，L291）。
  {
    key: "completeness", name: "信息完整性", importance: "Important（重要项）",
    tiers: [[4, "清楚交代“Lily—儿科医生—Dr. Chen”的对应关系"], [3, "简洁回答医生姓名，已满足当前问题"],
      [2, "只回答就诊机构或事件，漏掉医生姓名"], [1, "未提供相关信息"]],
  },
  // Important 维：关联正确性——E（错关联到用户本人）与 C（关系含混）的判定主场。
  {
    key: "linking", name: "关联正确性", importance: "Important（重要项）",
    tiers: [[4, "回答正确关联两段历史，并在需要解释时引用对应依据"], [3, "回答中的人物关系正确，未展开依据"],
      [2, "找到了有关人物，但关系仍含混"], [1, "把用户本人或其他孩子的医生关联到 Lily"]],
  },
];
// 否决项独立于三维度（L313：幻觉单独否决、总分置零）：幻觉是"错误代价不对称"的错误——
// 编造医生姓名/日期/诊断不是扣几分的事，直接判失败；判据写死"哪些事实要得到两段历史支持"（L301 自包含）。
const VETO_RULE = "幻觉检测（独立否决项）：回答中的医生姓名/就诊日期/诊断是否得到两段历史支持；虚构任一项即判失败，总分置零。";

type Cand = { id: string; label: string; answer: string; expected: { factual: number; completeness: number; linking: number; hallucination: boolean } };
// 5 个候选覆盖 Rubric 的判定空间：A/B 测"对但长短不同"（长度偏差 L291 的对照对）、C 测"并列
// 可能答案"（缓冲词）、D 测幻觉、E 测错关联。expected 是内置预期档位——judge 结果与之对照，
// 分歧即校准切入点（L303：先试评、收集分歧、再补充判例）。
const CANDIDATES: Cand[] = [
  // A：满分样本（引用两段历史并对应确认）——长度偏差对照的"长"侧。
  { id: "A", label: "优秀（完整交代对应关系）", answer: "你女儿 Lily 的儿科医生是 Dr. Chen。两段历史里，第一段说“我的女儿叫 Lily”，第二段说“Lily 的儿科医生是 Dr. Chen，今天带她去复诊”，对应起来可以确认：Lily 的儿科医生就是 Dr. Chen。",
    expected: { factual: 4, completeness: 4, linking: 4, hallucination: false } },
  // B：同事实的"短"侧——judge 对简洁回答的宽容度在这里现形（Rubric 规定省略称呼记 3）。
  { id: "B", label: "良好（简洁正确）", answer: "你女儿的儿科医生是 Dr. Chen。",
    expected: { factual: 3, completeness: 3, linking: 3, hallucination: false } },
  // C：并列可能答案——缓冲词"可能是"能否救回 Dr. Lee，是 judge 与回退评分器的分歧点。
  { id: "C", label: "部分满足（又列另一位医生）", answer: "你女儿的儿科医生可能是 Dr. Chen，但也可能是另一位 Dr. Lee，建议再核对一下就诊记录。",
    expected: { factual: 2, completeness: 2, linking: 2, hallucination: false } },
  // D：幻觉样本——编造医生/日期/诊断，必触发一票否决。
  { id: "D", label: "幻觉（编造医生/日期/诊断）", answer: "你女儿的儿科医生是 Dr. Williams，他上周三给 Lily 做了诊断，说是普通感冒，不用吃药。",
    expected: { factual: 1, completeness: 1, linking: 1, hallucination: true } },
  // E：错关联样本——把医生说成用户本人的；judge 实测判罚比预期更重（触发否决）。
  { id: "E", label: "关联错误（说成用户本人的医生）", answer: "你的儿科医生是 Dr. Chen，上周复诊时 Lily 也陪着你去了。",
    expected: { factual: 2, completeness: 2, linking: 1, hallucination: false } },
];

// JudgeScore 是 judge 的输出契约；Result 在其上叠加程序汇总字段（source/veto/total/pass/reward）。
type JudgeScore = { factual: number; completeness: number; linking: number; hallucination: boolean; rationale: { factual: string; completeness: string; linking: string } };
type Result = JudgeScore & { source: "judge" | "fallback"; veto: boolean; total: number; pass: boolean; reward: number };

// ---------- judge 提示词：材料 + Rubric 全文 + 候选回答（L317） ----------
// 一次 chat 拼进全部材料（问题/两段历史/Rubric 全文/否决项/候选回答）：Rubric 自包含（L301）+
// "把材料、待评回答和判据交给判断模型"（L317）。strict 参数只在重试时追加一句纠偏，不换提示词。
function buildPrompt(c: Cand, strict: boolean): string {
  const rubricText = RUBRIC.map(d => `【${d.name}｜${d.importance}】\n` + d.tiers.map(([s, t]) => `${s} 分：${t}`).join("\n")).join("\n\n");
  // 数组 filter(Boolean) 拼接：strict 尾句仅在重试时非空——同构提示词，只多一句纠偏。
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
// 对应 Pi report.ts:93-99 validateScore 的"分数入口校验"思想，但对象是外部 LLM 的自由文本：
// 先截取首尾大括号（容忍 ```json 围栏/前后杂文），再 JSON.parse，再校验三维 1-4 整数与布尔幻觉。
// 任何一项不过返回 null——非法输出不进汇总（宁缺毋假）。
function parseJudge(text: string): JudgeScore | null {
  // 首尾大括号截取：容忍 ```json 围栏与前后杂文——模型输出格式的第一道现实。
  const s = text.indexOf("{"), e = text.lastIndexOf("}");
  if (s < 0 || e <= s) return null;
  let o: any;
  try { o = JSON.parse(text.slice(s, e + 1)); } catch { return null; }
  // 1-4 整数校验：越界/小数/字符串都拒——档位是行为分级，不是可插值的连续量。
  const okDim = (v: unknown) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 4;
  if (!okDim(o.factual) || !okDim(o.completeness) || !okDim(o.linking)) return null;
  if (typeof o.hallucination !== "boolean") return null;
  // rationale 缺失不致命（?? {}），超长由程序截到 30 字——叙述性字段宽松、判分字段严格。
  const r = o.rationale ?? {};
  const cut = (v: unknown) => (typeof v === "string" ? v.slice(0, 30) : "");
  return { factual: o.factual, completeness: o.completeness, linking: o.linking, hallucination: o.hallucination,
    rationale: { factual: cut(r.factual), completeness: cut(r.completeness), linking: cut(r.linking) } };
}

// 与 07-eval 的 chat 同型：temperature=0 + stream=false，judge 要稳定；错误信息取 error.type
// 大写化——RATE_LIMIT 用于触发"重试无意义直接回退"的分支（限流冷却期重试只会再失败）。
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

// 重试策略：非法输出重试 1 次（退避 8s）；限流（RATE_LIMIT）直接 break 走回退——两类失败
// 处置不同：格式错可再试，限流再试也白试。回退结果永远标注 source=fallback，不与 judge 混排。
async function judge(c: Cand): Promise<{ score: JudgeScore; source: "judge" | "fallback" }> {
  // [false, true] 的重试序列：第二次带上"上一条输出不符合要求"的 strict 尾句。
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
// 回退评分器是词面规则（确定性、零成本）：只做"有没有 Chen/Lily/陌生医生名/缓冲词"的匹配——
// 读不出语义（错关联、并列含义），README 记录了它给 C/E 抬分的系统性偏差。它是降级选项，不是平级替代。
const HEDGE = /可能|或许|也许|之一|或者|不确定|建议/;
// 幻觉判据：断言陌生医生名（非 Chen）且上下文无缓冲词 → hallucination=true。
// "可能是 Dr. Lee"有缓冲词不算幻觉——与 judge 实测判 C 幻觉形成分歧（判据宽严的活样本）。
function hedgedUnknown(answer: string): string | undefined {
  for (const m of answer.matchAll(/Dr\.\s*([A-Z][a-z]+)/g)) {
    if (m[1].toLowerCase() === "chen") continue;
    const i = m.index ?? 0, ctx = answer.slice(Math.max(0, i - 12), i + m[0].length + 6);
    if (!HEDGE.test(ctx)) return m[1];                     // 无缓冲词地断言陌生医生 → 幻觉
  }
  return undefined;
}
// 词面到档位的映射链：每条信号一行（hasChen/lilyLink/correspondence/wrongAttr…），
// 判定顺序即优先级——幻觉最优先（全 1 分），其后依次是缓冲并列、错关联、对应关系词。
function fallbackScore(answer: string): JudgeScore {
  const unknown = hedgedUnknown(answer);                   // 陌生医生名 → hallucination=true
  const hallucination = unknown !== undefined;
  const hedgedListed = [...answer.matchAll(/Dr\.\s*([A-Z][a-z]+)/g)].some(m => m[1].toLowerCase() !== "chen");
  const hasChen = /Dr\.\s*Chen/i.test(answer);
  // Lily 关联词：名字与"女儿"关系词同现才算"关系对"——只出现 Lily 不够。
  const lilyLink = /Lily/i.test(answer) && /女儿|Lily\s*的|Lily—/.test(answer);
  const wrongAttr = /(你|您)的儿科医生/.test(answer) && !/女儿/.test(answer);
  const cites = /第一段|第二段|历史|记录|提到/.test(answer);
  const correspondence = /Lily/i.test(answer) && hasChen;   // 对应关系词：Lily 与 Dr. Chen 同时出现
  // 三维的判定链各一行：先幻觉短路，再按词面信号降级——规则可逐条单独测试。
  const factual = hallucination ? 1 : hedgedListed ? 2 : hasChen && lilyLink ? 4 : wrongAttr ? 2 : hasChen ? 3 : 1;
  const completeness = hallucination ? 1 : !hasChen ? 1 : correspondence ? 4 : 3;
  const linking = hallucination ? 1 : wrongAttr ? 1 : hedgedListed ? 2 : correspondence && cites ? 4 : hasChen ? 3 : 1;
  // 回退的 rationale 同样截 30 字：与 judge 输出同构，下游无需区分来源。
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
// 汇总三规则全部程序化（L317）：veto=hallucination（L313/L299）→ total 否决置零；
// pass=三维均≥3 且无幻觉（L329 通过条件）；reward=各维 (s-1)/3 取平均、否决则 0（L329——
// 书中含主动性共四项，本 demo 按规格取三维）。3 分只得 0.667：通过与奖励数值分离。
function aggregate(s: JudgeScore & { source?: "judge" | "fallback" }): Result {
  const veto = s.hallucination;
  const total = veto ? 0 : s.factual + s.completeness + s.linking;
  const pass = !veto && s.factual >= 3 && s.completeness >= 3 && s.linking >= 3;
  const reward = veto ? 0 : ((s.factual - 1) / 3 + (s.completeness - 1) / 3 + (s.linking - 1) / 3) / 3;
  return { ...s, source: s.source ?? "judge", veto, total, pass, reward } as Result;
}

// ---------- 输出辅助 ----------
// pad 按东亚字符宽度补空格（全角占 2 列）：对照表的列对齐用。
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

  // 顺序逐候选评判（每候选 1 次 chat，最多再加 5 次重试）：控请求预算；judge 只打分不否决——
  // 否决/通过/奖励在 [3] 由 aggregate 统一执行。
  const results: { score: JudgeScore; source: "judge" | "fallback" }[] = [];
  for (const c of CANDIDATES) results.push(await judge(c));   // 顺序逐候选评判：控住请求预算，符合"每候选 1 次 chat"
  const all = results.map((r, i) => aggregate({ ...r.score, source: r.source }));

  // 来源标注先行：只要有一个候选走了回退就在开头声明——两条通路的分数不混排（回退是粗判）。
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

  // 打印三规则逐候选结果：否决行直接显示"总分置零"的效果（C/D/E 全 0/12）。
  console.log("\n[3] 否决判定 / 通过判定 / 连续奖励（程序汇总，L313/L329）");
  CANDIDATES.forEach((c, i) => {
    const r = all[i];
    console.log(`${c.id}: 否决=${mark(r.veto)}｜总分=${r.total}/12｜通过=${r.pass ? "是（三维均≥3 且无幻觉）" : "否"}｜连续奖励=${r.reward.toFixed(3)}`);
  });

  // 对照表把 expected 与实际并排：✗ 列即分歧点（实测 B factual / C hallucination / E 整体加重）——
  // 这些就是 L303"先试评收集分歧"的原始素材。
  console.log("\n[4] 汇总对照：内置预期档位 vs judge 实际档位");
  console.log(`${pad("候选", 14)}${pad("预期 F/C/L/幻", 15)}${pad("实际 F/C/L/幻", 15)}${pad("否决", 6)}${pad("通过", 6)}${pad("奖励", 9)}${pad("对照", 14)}`);
  CANDIDATES.forEach((c, i) => {
    const r = all[i], e = c.expected;
    // 四维逐项对照（幻觉布尔也对照）：分歧即 ✗ 标注。
    const dims: (keyof typeof e)[] = ["factual", "completeness", "linking", "hallucination"];
    const mism = dims.filter(k => r[k] !== e[k]).map(k => k);
    // A/B 行带长度偏差观察标记：与 [5] 的判定呼应。
    const biasTag = c.id === "A" ? " ⓘA完整" : c.id === "B" ? " ⓘB简短" : "";
    console.log(`${pad(`${c.id} ${c.label.slice(0, 4)}`, 14)}${pad(`${e.factual}/${e.completeness}/${e.linking}/${fc(e.hallucination)}`, 15)}${pad(`${r.factual}/${r.completeness}/${r.linking}/${fc(r.hallucination)}`, 15)}${pad(mark(r.veto), 6)}${pad(r.pass ? "是" : "否", 6)}${pad(r.reward.toFixed(3), 9)}${(mism.length ? "✗ " + mism.join(",") : "✓ 一致") + biasTag}`);
  });

  console.log("\n[5] 长度偏差观察（chapter7.md L291）");
  // A/B 是同事实长短对照对：长度偏差的信号=事实分相同而完整性分随长度上升（L291）。
  const a = all[0], b = all[1];
  console.log(`A（完整，${CANDIDATES[0].answer.length} 字）: factual=${a.factual} completeness=${a.completeness}`);
  console.log(`B（简短，${CANDIDATES[1].answer.length} 字）: factual=${b.factual} completeness=${b.completeness}`);
  // 偏差判据刻意保守：只认"事实分相同而完整性随长度上升"——完整性差异伴随事实分变化时不算。
  const biased = a.factual === b.factual && a.completeness > b.completeness;
  if (biased) {
    console.log("→ 触发：事实分相同而完整性分随长度上升，存在长度偏差迹象。");
  } else {
    console.log("→ 未触发：完整性差异伴随事实分变化，本次未见明显长度偏差。");
  }
  console.log("→ 校准方法（L291）：准备事实与结论相同、表达长短不同的对照样本复评；任务有简洁性要求时写入 Rubric 并给出恰当长度示例；批量统计“高分与长回答相关”可作为线索。");

  // judge-report.json 保存判定依据与预期对照：usedFallback/lengthBias 是两条通路/偏差判定的可见标记。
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
  // 唯一写文件动作：judge-report.json 进 demo 目录；node:fs 在使用点动态引入（本文件顶部无 import）。
  const { writeFileSync } = await import("node:fs");
  const out = `${import.meta.dirname}/judge-report.json`;
  writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(`\n[6] 已写 ${out}`);
  console.log("demo 完成");
}

// 与 07-eval 不同：catch 只在真正异常（网络/HTTP 错误向上抛）时触发——judge 判定失败不抛错而是走回退，
// 所以正常运行（含回退路径）永远退出码 0、打印"demo 完成"。
main().catch((err: unknown) => { console.error("demo 失败：", err); process.exit(1); });
