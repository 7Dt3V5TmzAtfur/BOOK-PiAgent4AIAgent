// 03-rag —— 结构感知分块 + 手写 BM25（对齐书手算自检）+ 标识精确匹配两路 RRF 融合 + 引用标注作答
// 机制出处：ai-agent-book/book/chapter3.md
//   BM25 公式 L403-405；IDF L415；评分权重下限 1e-6 L417；手算表 L423-433；
//   结构感知分块建议 L314、chunk 元数据 L320；混合检索 L437-457（RRF L449-451、两文档数例 L453）；
//   退款两条目 L294-297；XR-7003 与相近型号 XR-7001 L439-441；文件系统范式 L544（见 README 的 Pi 对照）
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const BASE_URL = "http://127.0.0.1:3065/v1";
const API_KEY = "123456789";
const MODEL = "sn-deepseek-v4-1-flash-1017";

const K1 = 1.5;          // 书 L407：k1 控制词频饱和
const B = 0.75;          // 书 L407：b 控制长度归一化
const IDF_FLOOR = 1e-6;  // 书 L417：实际评分权重下限（原始 IDF 保留供检查）
const RRF_K = 60;        // 书 L451：RRF 平滑常数常取 60
const NO_LLM = process.argv.includes("--no-llm");

// ---------- BM25 核心（Part A / Part B 共用） ----------
type Indexed = { id: string; len: number; tf: Map<string, number> };
type BMIndex = { n: number; avgdl: number; docs: Indexed[]; df: Map<string, number> };

function buildIndex(entries: Array<{ id: string; tokens: string[] }>): BMIndex {
  const df = new Map<string, number>();
  const docs = entries.map((e) => {
    const tf = new Map<string, number>();
    for (const t of e.tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
    for (const t of tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
    return { id: e.id, len: e.tokens.length, tf };
  });
  const total = docs.reduce((s, d) => s + d.len, 0);
  return { n: docs.length, avgdl: total / docs.length, docs, df };
}

// 书 L415：IDF = ln((N-DF+0.5)/(DF+0.5))；L417：超过半数文档含该词时为负，评分权重下限 1e-6
function idfOf(idx: BMIndex, term: string): { df: number; raw: number; weight: number } {
  const df = idx.df.get(term) ?? 0;
  const raw = Math.log((idx.n - df + 0.5) / (df + 0.5));
  return { df, raw, weight: Math.max(raw, IDF_FLOOR) };
}

// 书 L403-405：单个查询词对单个文档的 BM25 贡献
function contribution(idfWeight: number, tf: number, len: number, avgdl: number): number {
  return (idfWeight * tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * len) / avgdl));
}

function rankTop(idx: BMIndex, queryTerms: string[], topK: number): Array<{ id: string; score: number }> {
  return idx.docs
    .map((d) => ({
      id: d.id,
      score: queryTerms.reduce((s, q) => {
        const tf = d.tf.get(q) ?? 0;
        return tf > 0 ? s + contribution(idfOf(idx, q).weight, tf, d.len, idx.avgdl) : s;
      }, 0),
    }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);
}

// ---------- Part A：BM25 手算自检（统计设定精确复刻书 L423-433） ----------
const A_SPEC: Array<[string, number, Record<string, number>]> = [
  // [文档, token 数, {查询词: 词频}]：N=10、总 token 2500（avgdl=250）；其余 6 篇为不含两词的填充文档
  ["doc_1", 200, { "模型": 5, "蒸馏": 3 }],
  ["doc_2", 233, {}],
  ["doc_3", 500, { "模型": 2 }],
  ["doc_4", 234, {}],
  ["doc_5", 250, { "蒸馏": 1 }],
  ["doc_6", 233, {}],
  ["doc_7", 150, { "模型": 8 }],
  ["doc_8", 234, {}],
  ["doc_9", 233, {}],
  ["doc_10", 233, {}],
];
const A_BOOK = [
  { w: "模型", d: "doc_1", tf: 5, len: 200, v: 1.52 },
  { w: "模型", d: "doc_3", tf: 2, len: 500, v: 0.82 },
  { w: "模型", d: "doc_7", tf: 8, len: 150, v: 1.68 },
  { w: "蒸馏", d: "doc_1", tf: 3, len: 200, v: 2.15 },
  { w: "蒸馏", d: "doc_5", tf: 1, len: 250, v: 1.22 },
];

function partA(): boolean {
  const FILL = ["数据", "缓存", "配置", "日志", "服务", "节点", "队列", "界面", "巡检", "报表"];
  const corpus = A_SPEC.map(([id, len, words]) => {
    const tokens: string[] = Array.from({ length: len }, (_, i) => FILL[i % FILL.length]);
    const specials = Object.entries(words);
    const slots = specials.reduce((s, [, tf]) => s + tf, 0);
    let j = 0;
    for (const [w, tf] of specials)
      for (let i = 0; i < tf; i++, j++) tokens[Math.floor((len * (j + 0.5)) / slots)] = w;
    return { id, tokens };
  });
  const idx = buildIndex(corpus);
  const totalTokens = idx.docs.reduce((s, d) => s + d.len, 0);
  const q = ["模型", "蒸馏"];
  console.log("[1] Part A：BM25 手算自检（公式对齐书 L403-417；语料统计对齐 L423-433）");
  console.log(`    语料 N=${idx.n}、总 token=${totalTokens}（avgdl=${idx.avgdl.toFixed(1)}）；查询词「${q.join(" ")}」；k1=${K1}、b=${B}`);
  let pass = true;
  for (const w of q) {
    const { df, raw } = idfOf(idx, w);
    const book = w === "模型" ? 0.762 : 1.224;
    const ok = Math.abs(raw - book) <= 0.001;
    pass = pass && ok;
    console.log(`    IDF(${w})：DF=${df} → ln((10-${df}+0.5)/(${df}+0.5)) = ${raw.toFixed(4)}（书 L423 ≈${book}）${ok ? "✓" : "✗"}`);
  }
  console.log("    查询词  文档    TF  长度  计算贡献   书值");
  for (const row of A_BOOK) {
    const doc = idx.docs.find((d) => d.id === row.d)!;
    const tf = doc.tf.get(row.w) ?? 0;
    const c = contribution(idfOf(idx, row.w).weight, tf, doc.len, idx.avgdl);
    const ok = Math.abs(c - row.v) <= 0.005 && tf === row.tf && doc.len === row.len;
    pass = pass && ok;
    console.log(`    ${row.w}     ${row.d}  ${tf}   ${doc.len}   ${c.toFixed(4)}    ${row.v.toFixed(2)} ${ok ? "✓" : "✗"}`);
  }
  const totals = idx.docs
    .map((d) => ({ id: d.id, s: q.reduce((s, w) => s + contribution(idfOf(idx, w).weight, d.tf.get(w) ?? 0, d.len, idx.avgdl), 0) }))
    .filter((t) => t.s > 0)
    .sort((a, b) => b.s - a.s);
  const expect: Array<[string, number]> = [["doc_1", 3.67], ["doc_7", 1.68], ["doc_5", 1.22], ["doc_3", 0.82]];
  const rankOk = totals.length === expect.length && expect.every(([id, v], i) => totals[i].id === id && Math.abs(totals[i].s - v) <= 0.005);
  pass = pass && rankOk;
  console.log(`    总分排序：${totals.map((t) => `${t.id}(${t.s.toFixed(2)})`).join(" > ")}`);
  console.log(`    （书 L433：doc_1 3.67 > doc_7 1.68 > doc_5 1.22 > doc_3 0.82）`);
  const neg = idfOf({ n: 10, avgdl: 250, docs: [], df: new Map([["常见词", 8]]) }, "常见词");
  console.log(`    下限检查（书 L417）：DF=8/N=10 → 原始 IDF=${neg.raw.toFixed(4)} <0 → 评分权重取下限 ${neg.weight}`);
  console.log(pass ? "    [PASS] 贡献表与总分排序逐值对齐书 L423-433" : "    [FAIL] 与书手算表不一致");
  return pass;
}

// ---------- Part B：混合检索管道 ----------
// 10 篇原创 Markdown：两条退款条目对应书 L294-297，XR-7003 规格页与相近型号 XR-7001 页对应书 L439
const DOCS: Array<{ file: string; md: string }> = [
  { file: "售后政策.md", md: "# 退款政策\n订单签收后 7 天内可申请全额退款，需提供订单号。退款将在 3–5 个工作日内到账，退回原支付账户。\n# 退款操作\n进入“我的订单”，选择订单，点击“申请退款”，填写原因后提交，客服会在 1 个工作日内审核。\n" },
  { file: "XR-7003 产品页.md", md: "# XR-7003 规格与保修\nXR-7003 是 16 英寸便携显示器，整机保修期为 24 个月（自签收日起算），电源适配器保修 12 个月。保修期内非人为损坏可免费维修。\n" },
  { file: "XR-7001 产品页.md", md: "# XR-7001 规格一览\nXR-7001 是 15.6 英寸便携显示器，重量约 1.1 千克，标配一个 USB-C 接口与可折叠保护套。\n" },
  { file: "XR 系列产品线.md", md: "# XR 系列产品线总览\nXR 系列覆盖从入门到旗舰的多款便携显示器，各型号的详细参数与选购建议见对应规格页。\n" },
  { file: "会员与积分.md", md: "# 积分与优惠券\n会员积分在订单完成后 3 天内到账，可在下次下单时抵扣；优惠券自动匹配可用商品。\n" },
  { file: "发票说明.md", md: "# 发票开具\n订单完成后可在“我的订单”页申请开具电子发票，发票在 1 个工作日内开出。\n" },
  { file: "物流与配送.md", md: "# 配送时效\n下单后 48 小时内发货，默认快递 3 天左右送达，偏远地区 5 天内送达。\n" },
  { file: "维修服务.md", md: "# 维修与寄修\n整机保修期外的设备可申请付费维修。在“我的订单”提交维修单，按提示寄出设备即可。\n" },
  { file: "联系客服.md", md: "# 联系客服\n工作日 9–18 点可提交在线工单，提供订单号与问题描述，客服会在 24 小时内回复。\n" },
  { file: "常见问题.md", md: "# 保修常见问题\n保修凭证为电子发票或订单记录，过保维修的收费标准见维修服务页。\n" },
];
const QUERIES = ["XR-7003 的保修期是多久", "退款多久到账", "怎样申请退款"];

type Chunk = { id: string; docId: string; docTitle: string; title: string; body: string; alnum: Set<string> };
type Partial = { docId: string; docTitle: string; title: string; body: string };

// 结构感知分块（书 L314：优先沿章节标题等自然边界划分；L320：标题等元数据随片段保存）
function chunkMarkdown(docId: string, docTitle: string, md: string): Partial[] {
  const out: Partial[] = [];
  let title = "", body: string[] = [];
  const flush = () => {
    const text = body.join("\n").trim();
    if (title || text) out.push({ docId, docTitle, title: title || docTitle, body: text });
  };
  for (const line of md.split("\n")) {
    const m = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (m) { flush(); title = m[1]; body = []; } else body.push(line);
  }
  flush();
  return out;
}

// 固定 tokenizer（规格约定）：小写化；连续字母数字为一个词；CJK 相邻二字组 bigram
function tokenize(text: string): string[] {
  const runs = text.toLowerCase().match(/[a-z0-9]+|[\u4e00-\u9fff]+/g) ?? [];
  const out: string[] = [];
  for (const r of runs) {
    if (/^[a-z0-9]+$/.test(r) || r.length === 1) out.push(r);
    else for (let i = 0; i < r.length - 1; i++) out.push(r.slice(i, i + 2));
  }
  return out;
}

// 精确匹配路：查询中的字母数字词与 chunk 标题/正文标识词精确相等 → 每词 1 分；并列按文档顺序
function exactRank(chunks: Chunk[], query: string, topK: number): Array<{ id: string; score: number }> {
  const words = [...new Set(tokenize(query).filter((t) => /^[a-z0-9]+$/.test(t)))];
  if (words.length === 0) return [];
  return chunks
    .map((c) => ({ id: c.id, score: words.filter((w) => c.alnum.has(w)).length }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score) // Array#sort 稳定 → 并列保持文档（索引）顺序
    .slice(0, topK);
}

// RRF（书 L449-451）：score(d)=Σ 1/(k+rank)；未入某路贡献为零；并列先看单路最好名次再看文档顺序
function rrfFuse(lists: Array<Array<{ id: string }>>, order: Map<string, number>): Array<{ id: string; score: number; hits: string[] }> {
  const acc = new Map<string, { id: string; score: number; best: number; idx: number; hits: string[] }>();
  lists.forEach((list, li) =>
    list.forEach((r, i) => {
      const rank = i + 1;
      const e = acc.get(r.id) ?? { id: r.id, score: 0, best: Number.MAX_SAFE_INTEGER, idx: order.get(r.id) ?? 0, hits: [] };
      e.score += 1 / (RRF_K + rank);
      e.best = Math.min(e.best, rank);
      e.hits.push(`${li === 0 ? "bm25" : "exact"}#${rank}`);
      acc.set(r.id, e);
    }));
  return [...acc.values()]
    .sort((a, b) => b.score - a.score || a.best - b.best || a.idx - b.idx)
    .map((e) => ({ id: e.id, score: e.score, hits: e.hits }));
}

function pick(chunks: Chunk[], id: string): Chunk {
  return chunks[Number(id.slice(1)) - 1];
}

async function chat(messages: Array<{ role: string; content: string }>): Promise<string> {
  const res = await fetch(`${BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({ model: MODEL, temperature: 0.1, messages }),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  const content = data.choices?.[0]?.message?.content?.trim();
  if (!content) throw new Error("空响应");
  return content;
}

async function runQuery(stepNo: number, query: string, chunks: Chunk[], idx: BMIndex): Promise<void> {
  const order = new Map(chunks.map((c, i) => [c.id, i]));
  console.log(`\n[${stepNo}] 查询 ${stepNo - 3}/3：「${query}」`);
  const bm = rankTop(idx, tokenize(query), 5);
  const ex = exactRank(chunks, query, 5);
  const fused = rrfFuse([bm, ex], order);
  console.log("  ① BM25 路 top5（书 L403-405）：");
  bm.forEach((r, i) => console.log(`     ${i + 1}. ${pick(chunks, r.id).docId}《${pick(chunks, r.id).docTitle}》｜「${pick(chunks, r.id).title}」 score=${r.score.toFixed(4)}`));
  console.log("  ② 标题/标识精确匹配路 top5（查询字母数字词与标题/正文标识精确相等 → 每词 1 分）：");
  if (ex.length === 0) console.log("     （空：查询不含字母数字词或无精确命中 → 该路贡献为零，书 L451）");
  else ex.forEach((r, i) => console.log(`     ${i + 1}. ${pick(chunks, r.id).docId}《${pick(chunks, r.id).docTitle}》｜「${pick(chunks, r.id).title}」 score=${r.score}`));
  console.log(`  ③ RRF 融合 top5（k=${RRF_K}，书 L449-451）：`);
  fused.forEach((r, i) => console.log(`     ${i + 1}. ${pick(chunks, r.id).docId}《${pick(chunks, r.id).docTitle}》｜「${pick(chunks, r.id).title}」 rrf=${r.score.toFixed(4)}（${r.hits.join(" + ")}）`));
  const b3 = bm.slice(0, 3).map((r) => r.id);
  const f3 = fused.slice(0, 3).map((r) => r.id);
  console.log(`  ④ 前三对比：纯 BM25 [${b3.join(" ")}] vs 融合 [${f3.join(" ")}] → ${b3.join(",") === f3.join(",") ? "一致" : "不同（RRF 改变了前三成员）"}`);
  console.log("  ⑤ 引用映射（编号 → chunk → 文档标题）：");
  f3.forEach((id, i) => {
    const c = pick(chunks, id);
    console.log(`     [${i + 1}] ← ${id}｜《${c.docTitle}》｜「${c.title}」｜${c.body.slice(0, 26)}…`);
  });
  if (NO_LLM) {
    console.log("  ⑥ --no-llm：跳过生成回答（回退模式：只输出两路检索与 RRF 融合结果）");
    return;
  }
  try {
    const ctx = f3.map((id, i) => {
      const c = pick(chunks, id);
      return `[${i + 1}]（来源：《${c.docTitle}》／「${c.title}」）${c.body}`;
    }).join("\n");
    const answer = await chat([
      { role: "system", content: "你是售后客服助手。只依据给定的资料片段回答；每个陈述句末尾用 [编号] 标注所依据的片段；资料不足时明确说明。" },
      { role: "user", content: `客户问题：${query}\n\n资料片段：\n${ctx}\n\n请回答，并逐句标注 [n] 引用编号。` },
    ]);
    console.log("  ⑥ 带标注回答：");
    for (const line of answer.split("\n")) console.log(`     ${line}`);
  } catch (err) {
    console.log(`  ⑥ [回退] LLM API 不可用（${(err as Error).message}）→ 不生成回答，仅输出检索与融合结果`);
  }
}

async function main(): Promise<void> {
  partA();
  const jia = 1 / (RRF_K + 1);
  const yi = 2 / (RRF_K + 2);
  console.log(`\n[2] RRF 融合数例（书 L453，k=${RRF_K}）：甲=仅关键词路第 1 名；乙=两路各第 2 名`);
  console.log(`    甲 = 1/${RRF_K + 1} = ${jia.toFixed(4)}；乙 = 1/${RRF_K + 2} + 1/${RRF_K + 2} = ${yi.toFixed(4)} → ${yi > jia ? "乙排在甲前（两条路径都找到乙，名次贡献叠加）" : "异常"}`);

  const corpusDir = join(import.meta.dirname, "corpus");
  mkdirSync(corpusDir, { recursive: true });
  for (const d of DOCS) writeFileSync(join(corpusDir, d.file), d.md);
  const chunks: Chunk[] = [];
  DOCS.forEach((d, di) => {
    const md = readFileSync(join(corpusDir, d.file), "utf-8");
    for (const p of chunkMarkdown(`d${String(di + 1).padStart(2, "0")}`, d.file, md))
      chunks.push({ ...p, id: "", alnum: new Set<string>() });
  });
  chunks.forEach((c, i) => {
    c.id = `c${i + 1}`;
    c.alnum = new Set(tokenize(`${c.title} ${c.body}`).filter((t) => /^[a-z0-9]+$/.test(t)));
  });
  const idx = buildIndex(chunks.map((c) => ({ id: c.id, tokens: tokenize(`${c.title} ${c.body}`) })));
  console.log(`\n[3] 语料：${DOCS.length} 篇 Markdown（写入 ${corpusDir}）→ 结构感知分块（按 # 标题切块，chunk 携带 {docId,title}，书 L314/L320）→ ${chunks.length} 个 chunk；BM25 索引 N=${idx.n}、avgdl=${idx.avgdl.toFixed(1)}`);
  for (const c of chunks) console.log(`     ${c.id}  ${c.docId}《${c.docTitle}》｜「${c.title}」`);

  for (let i = 0; i < QUERIES.length; i++) await runQuery(4 + i, QUERIES[i], chunks, idx);
  console.log("\ndemo 完成");
}

await main();
