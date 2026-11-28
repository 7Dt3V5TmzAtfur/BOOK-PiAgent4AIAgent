// 03-contextual-retrieval —— 上下文感知检索（Contextual Retrieval）
// 索引期为片段补背景前缀，让实体/时间进入 BM25 词项，目标片段名次前移
// 对照 ai-agent-book/book/chapter3.md：L649-655（定义/前缀内容）、L657（与压缩配合）、
// L661-671（实验 3-10：BM25 recall@1 0.60→0.80）、L673（建议）

// ---------- 机制地图 ----------
// ① 孤儿片段问题：切片把公司名/年份/主语留在别的块，查询词项对不上（书 chapter3.md:318"该公司收入增长了 3%"）；
// ② 索引期修复：为每个片段生成一句背景前缀、与原文一起进索引文本（书 chapter3.md:651/:655）——实体与时间由此参与 BM25 词项匹配；
// ③ 对照实验：同一语料建 raw / contextual 两套 BM25 索引、4 条固定查询比名次与 recall（书实验 3-10 :661-671）；
// ④ 成本定位：前缀生成是索引期一次性开销，换来此后每次查询零额外调用（书 chapter3.md:669/:673）。

const BASE_URL = "http://127.0.0.1:3065/v1";
const API_KEY = "123456789";
const MODEL = "sn-deepseek-v4-1-flash-1017";

// --no-llm 用内置预写前缀跑全确定性基线；30s 调用超时是"逐条回退"的上限——单个 chunk 生成失败不影响整体实验。
const NO_LLM = process.argv.includes("--no-llm");
const CALL_TIMEOUT_MS = 30_000;

// ---------- 语料：3 篇带 # 主标题 / ## 章节标题的虚构文档（刻意制造“切片丢失主语”，书 L318/L651/L667） ----------
const DOCS = [
  {
    // 文档 A（孤儿片段来源）：A2"该公司收入增长了 3%"——公司名与年份都只出现在主标题里，正文是标准的孤儿片段
    // （书 chapter3.md:318/L651 的原话场景）；A1/A3 是同文档的普通片段。
    tag: "A", short: "ACME·Q2报告", md: `# ACME 公司 2025 年第二季度业绩报告
## 第一节 报告说明
ACME 公司是一家办公协作软件企业，本报告覆盖 2025 年第二季度（4 月至 6 月）经营情况，财务数据未经审计。
## 第二节 关键指标
该公司收入增长了 3%，毛利率提升至 41%，经营现金流为正。
## 第三节 业务展望
展望 2025 年下半年，公司管理层计划继续投入产品研发与市场推广，预计收入保持增长，费用增速放缓。`,
  },
  {
    // 文档 B（职权清单跨节）：B3/B4 把同一份职权清单切成两段、条目编号连续（（一）～（四）/（五）～（八））——
    // 复现书 chapter3.md:667"要列全职权得把两段接起来"的完整性问题；B3 首段无主语，B4 末项自带"职权"二字（Q2 里压 B3 的原因）。
    tag: "B", short: "理事会·议事规则", md: `# 青云开源社区理事会议事规则
## 第一条 总则
为规范青云开源社区发展理事会的议事程序，依据《青云开源社区章程》制定本规则，适用于理事会全体成员及列席人员。
## 第二条 会议的召开与表决
理事会会议每季度至少召开一次，由理事长召集并主持；会议须有三分之二以上理事出席方可举行，表决议案须经出席理事过半数同意。
## 第三条
（一）制定和修改社区章程及各项管理制度；（二）选举和罢免理事；（三）审议年度工作报告与预算方案；（四）决定副秘书长人选。
## 第四条
（五）决定设立或撤销各工作组；（六）批准成员的加入与退出；（七）解释社区章程；（八）章程赋予的其他职权。`,
  },
  {
    // 文档 C（干扰项）：与 A 同构的"关键指标"节 + 相近的行业措辞——Q1/Q3 里抢走词项的就是它；两家公司名是唯一强区分词。
    tag: "C", short: "北望·Q3报告", md: `# 北望精密制造股份有限公司 2025 年第三季度业绩报告
## 第一节 报告说明
北望精密制造股份有限公司主营工业机器人核心部件，本报告覆盖 2025 年第三季度（7 月至 9 月）经营情况。
## 第二节 关键指标
公司收入连续三个季度保持增长，本季度收入增长了 9%，毛利率提升至 38%，经营现金流净流入 4.2 亿元。
## 第三节 研发与专利
本季度研发费用 1.8 亿元，占收入比例 14%；新增授权专利 12 项，其中 3 项涉及谐波减速器工艺。
## 第四节 治理与会议
公司治理方面，董事会会议每季度召开一次，审议年度预算、利润分配与重大投资方案；监事会负责监督财务与高管履职情况。
## 第五节 客户与订单
报告期内新增客户 23 家，在手订单金额 12.6 亿元；海外业务收入增长较快，占公司收入的比重提升至 19%。`,
  },
];

// 切块与元数据：文档标题/章节标题存进 Chunk（书 chapter3.md:320 元数据随片段保存）；
// 关键设计：raw 索引文本后面只拼"章节标题+正文"、刻意不含文档主标题——否则文档名提前进索引会部分缓解孤儿问题，对比失效。
type Chunk = { id: string; doc: string; short: string; section: string; body: string };
const CHUNKS: Chunk[] = [];
// 朴素切分：按 "## " 章节边界切块、节内正文归一块——切分本身不做任何增强，增强全部留给前缀环节（这是对照实验的 raw 侧）。
for (const d of DOCS) {
  const lines = d.md.split("\n");
  const docTitle = lines[0].replace(/^#\s*/, "");
  let n = 0;
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].startsWith("## ")) continue;
    const section = lines[i].replace(/^##\s*/, "");
    const body: string[] = [];
    for (let j = i + 1; j < lines.length && !lines[j].startsWith("## "); j++) body.push(lines[j]);
    // id = 文档 tag + 节内序号（A2 即 A 文档第 2 节）：查询目标标注与输出清单的可读性都靠它。
    CHUNKS.push({ id: `${d.tag}${++n}`, doc: docTitle, short: d.short, section, body: body.join("").trim() });
  }
}
// byId 便于按 id 取 chunk（[1] 打印孤儿片段 A2/B3 原文用）。
const byId = (id: string): Chunk => CHUNKS.find((c) => c.id === id)!;

// ---------- 固定 4 查询（含预设目标 chunk） ----------
// 四条查询的实验设计：Q1/Q2 考孤儿片段（目标正文缺查询词项）；Q3 考干扰文档（同构"关键指标"节，仅公司名可区分）；
// Q4 是对照查询——正文含全部检索词、raw 本就第 1，用它验证"加前缀不伤害本就可检索的片段"
// （书 chapter3.md:685 提醒前缀组也会丢分，所以回归检查必做，见 [4]）。
const QUERIES = [
  { id: "Q1", q: "ACME 公司最近的收入增长情况", target: "A2",
    why: "目标 A2 正文无 ACME/2025 字样（书 L318/L651 的“该公司收入增长了 3%”）" },
  { id: "Q2", q: "理事会有哪些职权", target: "B3",
    why: "目标 B3 职权清单首段无主语（书 L667 的职权列举示例）" },
  { id: "Q3", q: "北望精密制造本季度的毛利率是多少", target: "C2",
    why: "干扰文档：A2/C2 是同构的“关键指标”节，仅靠公司名可区分" },
  { id: "Q4", q: "理事会会议的出席与表决要求", target: "B2",
    why: "对照查询：正文含全部检索词，raw 应已命中，验证前缀不伤害检索" },
];

// ---------- 精简 BM25（中文 bigram + ASCII 词，与 03-rag 系 demo 相同 tokenizer，内联实现） ----------
// idf 取 ln(...+1) 保证非负、饱和/长度系数为近似设定：本 demo 关注"词项有没有进入索引文本"，不需要 03-rag Part A
// 那套手算级对齐；search() 返回全量排序而非截断 top-k——目标名次（第几名）是核心观测量，需要完整序列。
function tokenize(text: string): string[] {
  const t = text.toLowerCase();
  const toks = [...t.matchAll(/[a-z0-9]+/g)].map((m) => m[0]);
  for (const seg of t.split(/[^一-鿿]+/)) {
    if (seg.length === 1) toks.push(seg);
    for (let i = 0; i + 1 < seg.length; i++) toks.push(seg.slice(i, i + 2));
  }
  return toks;
}
// Entry 保留原始索引文本（text）便于调试对照；tf/len 参与评分。
type Entry = { chunk: Chunk; text: string; tf: Map<string, number>; len: number };
// 两套索引共用这一个工厂：唯一差异在调用方传入的 text（raw=章节标题+正文；contextual=前缀+章节标题+正文）——
// 控制变量法：查询、分块、评分公式全同，唯一变量是索引文本里有没有前缀（书 chapter3.md:651"前缀与原文一起用于检索"）。
function buildIndex(entries: Array<{ chunk: Chunk; text: string }>) {
  const docs: Entry[] = entries.map((e) => {
    const tf = new Map<string, number>();
    for (const t of tokenize(e.text)) tf.set(t, (tf.get(t) ?? 0) + 1);
    return { chunk: e.chunk, text: e.text, tf, len: [...tf.values()].reduce((a, b) => a + b, 0) };
  });
  // df 在两套索引上分别统计：前缀引入新词项后 DF 分布改变（如 acme 从 df=1 变 df=3）——这是名次变化的机制根源。
  const df = new Map<string, number>();
  for (const d of docs) for (const t of d.tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  // avgdl 参与长度归一化：前缀加长索引文本后该基准随之变化——其他片段名次可能轻微移动，回归检查针对的正是这类副作用。
  const avgdl = docs.reduce((a, d) => a + d.len, 0) / docs.length;
  return {
    // 检索闭包持有本套索引的 docs/df/avgdl：两套索引互不干扰，同一查询可各自检索。
    search(query: string): Array<{ chunk: Chunk; score: number }> {
      const qTf = new Map<string, number>();
      for (const t of tokenize(query)) qTf.set(t, (qTf.get(t) ?? 0) + 1);
      // 逐文档累加各查询词贡献（与 03-agentic-rag 同款变体实现）。
      const scored = docs.map((d) => {
        let s = 0;
        for (const [q] of qTf) {
          const tf = d.tf.get(q);
          if (!tf) continue;
          const idf = Math.log((docs.length - df.get(q)! + 0.5) / (df.get(q)! + 0.5) + 1);
          s += idf * ((tf * 2.5) / (tf + 1.5 * (0.75 + 0.25 * d.len / avgdl)));
        }
        return { chunk: d.chunk, score: s };
      });
      return scored.sort((a, b) => b.score - a.score);
    },
  };
}

// ---------- 索引期背景前缀：LLM 生成，回退 = --no-llm / API 失败时用内置预写前缀（与生成效果同构） ----------
// 回退前缀按同一固定句式预写（"本段来自《文档》章节，讨论主题"）：--no-llm 下实验完全确定、可复现精确名次（README）；
// 内容上与 LLM 生成的目标同构——把实体与期间还原成可匹配词，而不是泛泛的"讨论相关内容"。
const FALLBACK_PREFIX: Record<string, string> = {
  // A 组：把"ACME 公司 / 2025 年第二季度"写进每条前缀——A2 的孤儿词项问题由此解决（A2 正文两个字样都没有）。
  A1: "本段来自《ACME 公司 2025 年第二季度业绩报告》第一节报告说明，交代报告主体 ACME 公司与覆盖期间 2025 年第二季度。",
  A2: "本段来自《ACME 公司 2025 年第二季度业绩报告》第二节关键指标，讨论 ACME 公司 2025 年第二季度的收入增长与盈利情况。",
  A3: "本段来自《ACME 公司 2025 年第二季度业绩报告》第三节业务展望，讨论 ACME 公司 2025 年下半年的经营计划。",
  // B 组：把"青云开源社区发展理事会"写进前缀——B3 无主语的职权清单获得主语；B4 仍能靠主语词与 B3 区分归属。
  B1: "本段来自《青云开源社区理事会议事规则》第一条总则，说明规则适用于青云开源社区发展理事会全体成员。",
  B2: "本段来自《青云开源社区理事会议事规则》第二条，规定理事会会议的召开、出席人数与表决要求。",
  B3: "本段来自《青云开源社区理事会议事规则》第三条，列举理事会的职权第（一）至（四）项。",
  B4: "本段来自《青云开源社区理事会议事规则》第四条，列举理事会的职权第（五）至（八）项。",
  // C 组：把"北望精密制造 / 2025 年第三季度"写进前缀——干扰文档的各片段被公司名词明确锚定到 C，不再与 A 混淆。
  C1: "本段来自《北望精密制造股份有限公司 2025 年第三季度业绩报告》第一节报告说明，交代报告主体北望精密制造与覆盖期间。",
  C2: "本段来自《北望精密制造股份有限公司 2025 年第三季度业绩报告》第二节关键指标，讨论北望精密制造 2025 年第三季度的收入与毛利率表现。",
  C3: "本段来自《北望精密制造股份有限公司 2025 年第三季度业绩报告》第三节研发与专利，讨论北望精密制造本季度的研发投入。",
  C4: "本段来自《北望精密制造股份有限公司 2025 年第三季度业绩报告》第四节治理与会议，说明北望精密制造的董事会与监事会安排。",
  C5: "本段来自《北望精密制造股份有限公司 2025 年第三季度业绩报告》第五节客户与订单，讨论北望精密制造的客户与收入结构。",
};
// 生成前缀的关键不是"多写一句话"，而是把指代解析成可匹配的具体词（README 观察：未要求还原时模型写"讨论该公司"，
// A2 只到第 2 名）；"不得新增事实"对应书 chapter3.md:655"补充确有依据的指代、时间和章节信息"——前缀只补出处、不补内容；
// 60 字上限防前缀喧宾夺主：它是索引元数据，不是第二篇正文。
const PREFIX_SYS =
  "你是检索系统索引期的背景前缀生成器。规则：只补充片段中指代、时间与章节的出处信息；片段里的指代（如“该公司”“本季度”）必须还原为文档标题中的具体主体或期间；不得新增片段没有依据的事实；只输出一句话（不超过 60 字），不要解释。";
// 生成输入 = 文档标题 + 章节标题 + 文档全文 + 片段正文：书 chapter3.md:655"生成时同时提供原文和目标块"——
// 指代还原需要文档级语境；末两行把输出格式钉死成模板，降低 sanitize 的拒绝率。
function prefixUser(c: Chunk, docText: string): string {
  return [
    `文档标题：《${c.doc}》`,
    `章节标题：${c.section}`,
    `文档全文：\n${docText}`,
    `待补背景的片段正文：\n${c.body}`,
    `请按固定格式输出一句话背景前缀：本段来自《${c.doc}》${c.section}，讨论{主题}。`,
    `主题短语需概括片段正文，并把“该公司”等指代还原为文档标题中的具体名称；只补充指代、时间与章节信息，不得新增事实。`,
  ].join("\n");
}
// 最小 chat 封装：超时与空响应都按失败抛出，交给 genPrefixes 逐条回退——单个 chunk 失败不污染整体实验。
async function chatOnce(messages: Array<{ role: string; content: string }>): Promise<string> {
  const r = await fetch(`${BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({ model: MODEL, messages, temperature: 0.2, max_tokens: 2048 }),
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const msg = (await r.json() as any).choices?.[0]?.message;
  const out = typeof msg?.content === "string" ? msg.content : "";
  if (!out.trim()) throw new Error("empty content");
  return out;
}
// 格式门禁：剥围栏/引号/空白后必须以"本段来自"开头、含《》书名号、长度 15-150——不合格即视为本次生成失败、走回退。
// 它保证格式、保证不了"无新增事实"（README 边界：生产系统应加事实核查环节）。
function sanitizePrefix(raw: string): string | null {
  let line = raw.trim().replace(/^```[a-z]*\s*/i, "").replace(/```$/, "").replace(/^前缀[：:]/, "");
  line = line.replace(/\s+/g, "");
  // 从首个"本段来自"截到第一个句号：只保留固定句式那一句话，围栏/序言/尾部解释一律丢弃。
  const i = line.indexOf("本段来自");
  if (i < 0) return null;
  let p = line.slice(i).split("。")[0] + "。";
  p = p.replace(/[「」『』“”"']/g, "");
  return p.length >= 15 && p.length <= 150 && p.includes("《") && p.includes("》") ? p : null;
}
// Prefix 记录前缀正文 + 来源（llm/fallback）+ 失败原因：[2] 清单里的来源标注让每条前缀可审计。
type Prefix = { prefix: string; via: "llm" | "fallback"; reason?: string };
// 定长 worker 池：并发 3 路、结果按下标回填且顺序与 CHUNKS 一致——12 次 chat 的索引期一次性成本被压到约 1/3
// （书 chapter3.md:669：索引期调用是一次性开销，大库还可复用文档前缀缓存进一步摊薄）。
async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    // 工作窃取循环：next 取号领任务、按下标回填——乱序完成也不影响结果与输入同序。
    for (;;) { const i = next++; if (i >= items.length) return; out[i] = await fn(items[i]); }
  }));
  return out;
}
// 逐 chunk 生成 + 逐条 try/catch：超时/HTTP 错误/空响应/格式不合格四类失败分别记录原因后回退内置前缀——
// "部分降级"优于"整体失败"：实验流程照常，输出注明每条前缀的真实来源（LLM 或 回退·原因）。
async function genPrefixes(docMd: Record<string, string>): Promise<{ map: Map<string, Prefix>; ms: number }> {
  const t0 = Date.now();
  const list = NO_LLM
    ? CHUNKS.map((c): Prefix => ({ prefix: FALLBACK_PREFIX[c.id], via: "fallback" }))
    // llm 分支：3 路并发逐 chunk 生成，每个 chunk 独立 try/catch、互不拖累。
    : await pool(CHUNKS, 3, async (c): Promise<Prefix> => {
        try {
          const p = sanitizePrefix(await chatOnce([
            { role: "system", content: PREFIX_SYS },
            { role: "user", content: prefixUser(c, docMd[c.id[0]]) },
          ]));
          return p ? { prefix: p, via: "llm" } : { prefix: FALLBACK_PREFIX[c.id], via: "fallback", reason: "格式不合格" };
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          // 失败原因分四类记录：教学输出要能回答"这个前缀为什么是兜底的"。
          const reason = /timeout/i.test(msg) ? "超时" : /HTTP/.test(msg) ? `API ${msg}` : msg === "empty content" ? "空响应" : "异常";
          return { prefix: FALLBACK_PREFIX[c.id], via: "fallback", reason };
        }
      });
  return { map: new Map(CHUNKS.map((c, i) => [c.id, list[i]])), ms: Date.now() - t0 };
}

// ---------- 展示辅助 ----------
// printRank 打 top5 并用 ←目标 标记目标；目标掉出前 5 时单独补印一行——只看前五会把"排在第 6"误读成"没检索到"。
const label = (c: Chunk) => `${c.short}·${c.section}`;
function printRank(ranked: Array<{ chunk: Chunk; score: number }>, target: string): number {
  const tRank = ranked.findIndex((h) => h.chunk.id === target) + 1;
  const rows = ranked.slice(0, 5);
  if (tRank > 5) rows.push(ranked[tRank - 1]);
  for (let i = 0; i < rows.length; i++) {
    const h = rows[i];
    const mark = h.chunk.id === target ? "  ←目标" : "";
    console.log(`    #${i + 1} [${h.chunk.id}] ${label(h.chunk)}  ${h.score.toFixed(2)}${mark}`);
  }
  return tRank;
}

// ---------- 主流程 ----------
// 实验顺序即因果链：切块（[1]）→ 补前缀（[2]）→ 双索引检索对比（[3]）→ recall 汇总与回归检查（[4]）→ 结论（[5]）。
// 每步产物完整打印，读者可在任何一步暂停核对；名次是唯一跨索引可比的量（分数随索引文本变长普遍上抬，README）。
async function main() {
  const docMd: Record<string, string> = {};
  // 按 tag 建文档全文索引：生成前缀时把"文档全文"交给模型（书 chapter3.md:655），指代还原需要文档级语境。
  for (const d of DOCS) docMd[d.tag] = d.md;

  console.log(`[1] 语料与切块：3 篇虚构文档（# 主标题 + ## 章节）→ ${CHUNKS.length} 个 chunk，建两套 BM25 索引`);
  console.log(`    raw 索引文本 = 章节标题 + 正文（朴素切分，文档主标题不进索引文本）`);
  console.log(`    contextual 索引文本 = 背景前缀 + 章节标题 + 正文（chapter3.md L651/L655）`);
  console.log(`    孤儿片段 A2「${byId("A2").body}」（无 ACME/2025 字样）；孤儿片段 B3 职权清单无主语`);

  console.log(`\n[2] 索引期背景前缀（每 chunk 一次 chat；--no-llm 或 API 失败时回退内置预写前缀）`);
  // 生成完即打印清单：via（llm/fallback）与 reason 让"哪些前缀是模型写的、哪些是兜底"一目了然——前缀质量本身是观察点。
  const { map, ms } = await genPrefixes(docMd);
  const llmN = [...map.values()].filter((p) => p.via === "llm").length;
  // 三种模式文案：全回退 / 全 LLM / 混合——混合时把去重后的失败原因列出来。
  if (NO_LLM) console.log(`    模式：回退（--no-llm）—— 使用内置预写前缀，全流程确定性运行`);
  else if (llmN === CHUNKS.length) console.log(`    模式：LLM 生成 ${llmN}/${CHUNKS.length}，耗时 ${(ms / 1000).toFixed(1)}s`);
  else console.log(`    模式：LLM 生成 ${llmN}/${CHUNKS.length}，其余回退（${[...new Set(CHUNKS.map((c) => map.get(c.id)!).filter((p) => p.via === "fallback").map((p) => p.reason))].join("/")}）`);
  // 逐条打印前缀正文：读者可直接检查"指代是否还原、有没有编造"——本 demo 靠提示词约束加人工抽查（README 边界）。
  for (const c of CHUNKS) {
    const p = map.get(c.id)!;
    console.log(`    ${c.id} [${p.via === "llm" ? "LLM" : NO_LLM ? "内置回退" : `回退·${p.reason ?? "未知"}`}] ${p.prefix}`);
  }

  // 两套索引在同一份 CHUNKS 上构建：唯一差别是 contextual 版的索引文本拼上了背景前缀（书 chapter3.md:651）。
  const rawIdx = buildIndex(CHUNKS.map((c) => ({ chunk: c, text: `${c.section} ${c.body}` })));
  const ctxIdx = buildIndex(CHUNKS.map((c) => ({ chunk: c, text: `${map.get(c.id)!.prefix} ${c.section} ${c.body}` })));

  console.log(`\n[3] 检索对比：同一查询分别在 raw / contextual 两套索引上检索（top-5 + 目标名次）`);
  // 每条查询先 raw 后 contextual 各检索一次并打印双榜：读榜时盯住"谁压着目标"，缺哪个词一目了然（README）。
  const results: Array<{ q: (typeof QUERIES)[number]; rawRank: number; ctxRank: number }> = [];
  let qi = 0;
  // results 聚合每条查询的双榜名次供 [4] 汇总；先 raw 后 contextual 的固定顺序让两榜可直接逐行对照。
  for (const item of QUERIES) {
    qi++;
    // why 字段把"这条查询考什么"印进输出：读者不回源码也能理解实验设计意图。
    console.log(`  ${item.id}「${item.q}」目标 ${item.target} —— ${item.why}`);
    // 同一查询的两榜并列打印：目标行的名次差就是"前缀贡献"的直接读数。
    console.log(`    raw:`);
    const rawRank = printRank(rawIdx.search(item.q), item.target);
    console.log(`    contextual:`);
    const ctxRank = printRank(ctxIdx.search(item.q), item.target);
    results.push({ q: item, rawRank, ctxRank });
    console.log(`    目标名次：raw 第 ${rawRank} 名 → contextual 第 ${ctxRank} 名`);
    if (qi < QUERIES.length) console.log("");
  }

  // recall@k = 目标名次 ≤ k 的查询占比；每题仅一个目标片段时命中率等于平均召回率（书 chapter3.md:463-471 表 3-3 口径）。
  const r1 = (f: (r: { rawRank: number; ctxRank: number }) => number, k: number) =>
    results.filter((r) => f(r) <= k).length / results.length;
  const rawR1 = r1((r) => r.rawRank, 1), ctxR1 = r1((r) => r.ctxRank, 1);
  const rawR3 = r1((r) => r.rawRank, 3), ctxR3 = r1((r) => r.ctxRank, 3);

  // [4] 汇总表 + 回归检查一起出：前者对应书 chapter3.md:667 的 recall 提升（BM25 recall@1 0.60→0.80），
  // 后者对应 :685"前缀组也丢了原先答对的题"——换语料/换前缀模型后必须重跑回归，确认前缀没把可检索片段推后。
  console.log(`\n[4] recall 汇总（对齐实验 3-10：BM25 recall@1 0.60→0.80，chapter3.md L667）`);
  console.log(`    查询   目标   raw名次   contextual名次   recall@1(raw→ctx)   recall@3(raw→ctx)`);
  for (const r of results) {
    // 逐查询打"raw→contextual"的 ✓/✗ 变化：recall@1 与 recall@3 分开列，看提升发生在哪个截断深度。
    const a = (k: number) => (r.rawRank <= k ? "✓" : "✗") + "→" + (r.ctxRank <= k ? "✓" : "✗");
    console.log(`    ${r.q.id}     ${r.q.target}     ${String(r.rawRank).padEnd(7)} ${String(r.ctxRank).padEnd(14)} ${a(1)}              ${a(3)}`);
  }
  console.log(`    recall@1：raw ${rawR1.toFixed(2)} → contextual ${ctxR1.toFixed(2)}；recall@3：raw ${rawR3.toFixed(2)} → contextual ${ctxR3.toFixed(2)}`);
  // 回归判定：contextual 名次 > raw 名次即回归——书 chapter3.md:685 的前缀组就丢过 3 题，这一行是"不伤害"的证明。
  const regressed = results.filter((r) => r.ctxRank > r.rawRank);
  console.log(regressed.length === 0
    ? `    回归检查：所有查询 contextual 名次均未劣于 raw ✓`
    : `    回归检查：${regressed.map((r) => r.q.id).join("/")} 名次变差（前缀把其他片段推高了）——见书 L685 前缀组也会丢分`);

  // 结论的适用判据（书 chapter3.md:673）：资料库"反复查询、内容稳定"才优先索引期补背景——库越常查，一次性成本摊得越薄；
  // 与运行期手段（压缩/实时补写）的分工见书 chapter3.md:657：索引期管可检索性，运行期管当前输入长度。
  console.log(`\n[5] 一行结论：补背景前缀让实体与时间进入 BM25 词项、目标片段名次前移；对需反复查询、内容稳定的资料库，优先在建索引时补背景，一次成本服务后续多次查询（chapter3.md L669/L673）。`);
  // Pi 对照：Pi 把 AGENTS.md/CLAUDE.md 整文件读入并整文件注入（pi/packages/coding-agent/src/core/resource-loader.ts:214-233
  // stripBom+readFileSync 整读一个文件；:269-303 沿全局目录到 cwd 逐级收集）——没有 chunk 就没有"片段缺上下文"的问题，
  // 但也没有"只取所需段落"的检索或裁剪机制（压缩只作用于会话消息历史，见 pi/packages/coding-agent/docs/how-pi-works.md:31）。
  // 两条路线的适用分野正是书 chapter3.md:673（可检索资料库→索引期补背景）与 :687（需主动在场的规则→常驻上下文）。
  console.log(`\ndemo 完成`);
}

// 顶层 catch 只兜"初始化即失败"的异常路径：实验主体内的失败都已逐条回退，正常不该走到这里。
main().catch((e) => {
  console.error(`demo 失败：${e?.message ?? e}`);
  process.exit(1);
});
