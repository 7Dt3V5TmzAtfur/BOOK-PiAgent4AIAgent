// 03-contextual-retrieval —— 上下文感知检索（Contextual Retrieval）
// 索引期为片段补背景前缀，让实体/时间进入 BM25 词项，目标片段名次前移
// 对照 ai-agent-book/book/chapter3.md：L649-655（定义/前缀内容）、L657（与压缩配合）、
// L661-671（实验 3-10：BM25 recall@1 0.60→0.80）、L673（建议）

const BASE_URL = "http://127.0.0.1:3065/v1";
const API_KEY = "123456789";
const MODEL = "sn-deepseek-v4-1-flash-1017";

const NO_LLM = process.argv.includes("--no-llm");
const CALL_TIMEOUT_MS = 30_000;

// ---------- 语料：3 篇带 # 主标题 / ## 章节标题的虚构文档（刻意制造“切片丢失主语”，书 L318/L651/L667） ----------
const DOCS = [
  {
    tag: "A", short: "ACME·Q2报告", md: `# ACME 公司 2025 年第二季度业绩报告
## 第一节 报告说明
ACME 公司是一家办公协作软件企业，本报告覆盖 2025 年第二季度（4 月至 6 月）经营情况，财务数据未经审计。
## 第二节 关键指标
该公司收入增长了 3%，毛利率提升至 41%，经营现金流为正。
## 第三节 业务展望
展望 2025 年下半年，公司管理层计划继续投入产品研发与市场推广，预计收入保持增长，费用增速放缓。`,
  },
  {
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

type Chunk = { id: string; doc: string; short: string; section: string; body: string };
const CHUNKS: Chunk[] = [];
for (const d of DOCS) {
  const lines = d.md.split("\n");
  const docTitle = lines[0].replace(/^#\s*/, "");
  let n = 0;
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].startsWith("## ")) continue;
    const section = lines[i].replace(/^##\s*/, "");
    const body: string[] = [];
    for (let j = i + 1; j < lines.length && !lines[j].startsWith("## "); j++) body.push(lines[j]);
    CHUNKS.push({ id: `${d.tag}${++n}`, doc: docTitle, short: d.short, section, body: body.join("").trim() });
  }
}
const byId = (id: string): Chunk => CHUNKS.find((c) => c.id === id)!;

// ---------- 固定 4 查询（含预设目标 chunk） ----------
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
function tokenize(text: string): string[] {
  const t = text.toLowerCase();
  const toks = [...t.matchAll(/[a-z0-9]+/g)].map((m) => m[0]);
  for (const seg of t.split(/[^一-鿿]+/)) {
    if (seg.length === 1) toks.push(seg);
    for (let i = 0; i + 1 < seg.length; i++) toks.push(seg.slice(i, i + 2));
  }
  return toks;
}
type Entry = { chunk: Chunk; text: string; tf: Map<string, number>; len: number };
function buildIndex(entries: Array<{ chunk: Chunk; text: string }>) {
  const docs: Entry[] = entries.map((e) => {
    const tf = new Map<string, number>();
    for (const t of tokenize(e.text)) tf.set(t, (tf.get(t) ?? 0) + 1);
    return { chunk: e.chunk, text: e.text, tf, len: [...tf.values()].reduce((a, b) => a + b, 0) };
  });
  const df = new Map<string, number>();
  for (const d of docs) for (const t of d.tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  const avgdl = docs.reduce((a, d) => a + d.len, 0) / docs.length;
  return {
    search(query: string): Array<{ chunk: Chunk; score: number }> {
      const qTf = new Map<string, number>();
      for (const t of tokenize(query)) qTf.set(t, (qTf.get(t) ?? 0) + 1);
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
const FALLBACK_PREFIX: Record<string, string> = {
  A1: "本段来自《ACME 公司 2025 年第二季度业绩报告》第一节报告说明，交代报告主体 ACME 公司与覆盖期间 2025 年第二季度。",
  A2: "本段来自《ACME 公司 2025 年第二季度业绩报告》第二节关键指标，讨论 ACME 公司 2025 年第二季度的收入增长与盈利情况。",
  A3: "本段来自《ACME 公司 2025 年第二季度业绩报告》第三节业务展望，讨论 ACME 公司 2025 年下半年的经营计划。",
  B1: "本段来自《青云开源社区理事会议事规则》第一条总则，说明规则适用于青云开源社区发展理事会全体成员。",
  B2: "本段来自《青云开源社区理事会议事规则》第二条，规定理事会会议的召开、出席人数与表决要求。",
  B3: "本段来自《青云开源社区理事会议事规则》第三条，列举理事会的职权第（一）至（四）项。",
  B4: "本段来自《青云开源社区理事会议事规则》第四条，列举理事会的职权第（五）至（八）项。",
  C1: "本段来自《北望精密制造股份有限公司 2025 年第三季度业绩报告》第一节报告说明，交代报告主体北望精密制造与覆盖期间。",
  C2: "本段来自《北望精密制造股份有限公司 2025 年第三季度业绩报告》第二节关键指标，讨论北望精密制造 2025 年第三季度的收入与毛利率表现。",
  C3: "本段来自《北望精密制造股份有限公司 2025 年第三季度业绩报告》第三节研发与专利，讨论北望精密制造本季度的研发投入。",
  C4: "本段来自《北望精密制造股份有限公司 2025 年第三季度业绩报告》第四节治理与会议，说明北望精密制造的董事会与监事会安排。",
  C5: "本段来自《北望精密制造股份有限公司 2025 年第三季度业绩报告》第五节客户与订单，讨论北望精密制造的客户与收入结构。",
};
const PREFIX_SYS =
  "你是检索系统索引期的背景前缀生成器。规则：只补充片段中指代、时间与章节的出处信息；片段里的指代（如“该公司”“本季度”）必须还原为文档标题中的具体主体或期间；不得新增片段没有依据的事实；只输出一句话（不超过 60 字），不要解释。";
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
function sanitizePrefix(raw: string): string | null {
  let line = raw.trim().replace(/^```[a-z]*\s*/i, "").replace(/```$/, "").replace(/^前缀[：:]/, "");
  line = line.replace(/\s+/g, "");
  const i = line.indexOf("本段来自");
  if (i < 0) return null;
  let p = line.slice(i).split("。")[0] + "。";
  p = p.replace(/[「」『』“”"']/g, "");
  return p.length >= 15 && p.length <= 150 && p.includes("《") && p.includes("》") ? p : null;
}
type Prefix = { prefix: string; via: "llm" | "fallback"; reason?: string };
async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    for (;;) { const i = next++; if (i >= items.length) return; out[i] = await fn(items[i]); }
  }));
  return out;
}
async function genPrefixes(docMd: Record<string, string>): Promise<{ map: Map<string, Prefix>; ms: number }> {
  const t0 = Date.now();
  const list = NO_LLM
    ? CHUNKS.map((c): Prefix => ({ prefix: FALLBACK_PREFIX[c.id], via: "fallback" }))
    : await pool(CHUNKS, 3, async (c): Promise<Prefix> => {
        try {
          const p = sanitizePrefix(await chatOnce([
            { role: "system", content: PREFIX_SYS },
            { role: "user", content: prefixUser(c, docMd[c.id[0]]) },
          ]));
          return p ? { prefix: p, via: "llm" } : { prefix: FALLBACK_PREFIX[c.id], via: "fallback", reason: "格式不合格" };
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          const reason = /timeout/i.test(msg) ? "超时" : /HTTP/.test(msg) ? `API ${msg}` : msg === "empty content" ? "空响应" : "异常";
          return { prefix: FALLBACK_PREFIX[c.id], via: "fallback", reason };
        }
      });
  return { map: new Map(CHUNKS.map((c, i) => [c.id, list[i]])), ms: Date.now() - t0 };
}

// ---------- 展示辅助 ----------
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
async function main() {
  const docMd: Record<string, string> = {};
  for (const d of DOCS) docMd[d.tag] = d.md;

  console.log(`[1] 语料与切块：3 篇虚构文档（# 主标题 + ## 章节）→ ${CHUNKS.length} 个 chunk，建两套 BM25 索引`);
  console.log(`    raw 索引文本 = 章节标题 + 正文（朴素切分，文档主标题不进索引文本）`);
  console.log(`    contextual 索引文本 = 背景前缀 + 章节标题 + 正文（chapter3.md L651/L655）`);
  console.log(`    孤儿片段 A2「${byId("A2").body}」（无 ACME/2025 字样）；孤儿片段 B3 职权清单无主语`);

  console.log(`\n[2] 索引期背景前缀（每 chunk 一次 chat；--no-llm 或 API 失败时回退内置预写前缀）`);
  const { map, ms } = await genPrefixes(docMd);
  const llmN = [...map.values()].filter((p) => p.via === "llm").length;
  if (NO_LLM) console.log(`    模式：回退（--no-llm）—— 使用内置预写前缀，全流程确定性运行`);
  else if (llmN === CHUNKS.length) console.log(`    模式：LLM 生成 ${llmN}/${CHUNKS.length}，耗时 ${(ms / 1000).toFixed(1)}s`);
  else console.log(`    模式：LLM 生成 ${llmN}/${CHUNKS.length}，其余回退（${[...new Set(CHUNKS.map((c) => map.get(c.id)!).filter((p) => p.via === "fallback").map((p) => p.reason))].join("/")}）`);
  for (const c of CHUNKS) {
    const p = map.get(c.id)!;
    console.log(`    ${c.id} [${p.via === "llm" ? "LLM" : NO_LLM ? "内置回退" : `回退·${p.reason ?? "未知"}`}] ${p.prefix}`);
  }

  const rawIdx = buildIndex(CHUNKS.map((c) => ({ chunk: c, text: `${c.section} ${c.body}` })));
  const ctxIdx = buildIndex(CHUNKS.map((c) => ({ chunk: c, text: `${map.get(c.id)!.prefix} ${c.section} ${c.body}` })));

  console.log(`\n[3] 检索对比：同一查询分别在 raw / contextual 两套索引上检索（top-5 + 目标名次）`);
  const results: Array<{ q: (typeof QUERIES)[number]; rawRank: number; ctxRank: number }> = [];
  let qi = 0;
  for (const item of QUERIES) {
    qi++;
    console.log(`  ${item.id}「${item.q}」目标 ${item.target} —— ${item.why}`);
    console.log(`    raw:`);
    const rawRank = printRank(rawIdx.search(item.q), item.target);
    console.log(`    contextual:`);
    const ctxRank = printRank(ctxIdx.search(item.q), item.target);
    results.push({ q: item, rawRank, ctxRank });
    console.log(`    目标名次：raw 第 ${rawRank} 名 → contextual 第 ${ctxRank} 名`);
    if (qi < QUERIES.length) console.log("");
  }

  const r1 = (f: (r: { rawRank: number; ctxRank: number }) => number, k: number) =>
    results.filter((r) => f(r) <= k).length / results.length;
  const rawR1 = r1((r) => r.rawRank, 1), ctxR1 = r1((r) => r.ctxRank, 1);
  const rawR3 = r1((r) => r.rawRank, 3), ctxR3 = r1((r) => r.ctxRank, 3);

  console.log(`\n[4] recall 汇总（对齐实验 3-10：BM25 recall@1 0.60→0.80，chapter3.md L667）`);
  console.log(`    查询   目标   raw名次   contextual名次   recall@1(raw→ctx)   recall@3(raw→ctx)`);
  for (const r of results) {
    const a = (k: number) => (r.rawRank <= k ? "✓" : "✗") + "→" + (r.ctxRank <= k ? "✓" : "✗");
    console.log(`    ${r.q.id}     ${r.q.target}     ${String(r.rawRank).padEnd(7)} ${String(r.ctxRank).padEnd(14)} ${a(1)}              ${a(3)}`);
  }
  console.log(`    recall@1：raw ${rawR1.toFixed(2)} → contextual ${ctxR1.toFixed(2)}；recall@3：raw ${rawR3.toFixed(2)} → contextual ${ctxR3.toFixed(2)}`);
  const regressed = results.filter((r) => r.ctxRank > r.rawRank);
  console.log(regressed.length === 0
    ? `    回归检查：所有查询 contextual 名次均未劣于 raw ✓`
    : `    回归检查：${regressed.map((r) => r.q.id).join("/")} 名次变差（前缀把其他片段推高了）——见书 L685 前缀组也会丢分`);

  console.log(`\n[5] 一行结论：补背景前缀让实体与时间进入 BM25 词项、目标片段名次前移；对需反复查询、内容稳定的资料库，优先在建索引时补背景，一次成本服务后续多次查询（chapter3.md L669/L673）。`);
  console.log(`\ndemo 完成`);
}

main().catch((e) => {
  console.error(`demo 失败：${e?.message ?? e}`);
  process.exit(1);
});
