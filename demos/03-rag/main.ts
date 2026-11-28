// 03-rag —— 结构感知分块 + 手写 BM25（对齐书手算自检）+ 标识精确匹配两路 RRF 融合 + 引用标注作答
// 机制出处：ai-agent-book/book/chapter3.md
//   BM25 公式 L403-405；IDF L415；评分权重下限 1e-6 L417；手算表 L423-433；
//   结构感知分块建议 L314、chunk 元数据 L320；混合检索 L437-457（RRF L449-451、两文档数例 L453）；
//   退款两条目 L294-297；XR-7003 与相近型号 XR-7001 L439-441；文件系统范式 L544（见 README 的 Pi 对照）
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

// ---------- 机制地图：RAG 管道的四步 ----------
// ① 分块定检索单元：结构感知切分让"一块文字自含条件"（书 chapter3.md:302 退款政策/操作两条目缺一不可；:314）；
// ② BM25 稀疏评分：词频饱和 + 长度归一化 + IDF 修正 TF-IDF 的两类失效（书 chapter3.md:403-417），Part A 用手算表逐值自检（:423-433）；
// ③ 混合检索：RRF 用名次倒数融合两路，绕开"分数尺度不可比、直接相加大路通吃"（书 chapter3.md:447、:449-451）；
// ④ 带引用作答：每个陈述句标注 [n] 出处，答案可回溯到 chunk（书 chapter3.md:285-302）。

const BASE_URL = "http://127.0.0.1:3065/v1";
const API_KEY = "123456789";
const MODEL = "sn-deepseek-v4-1-flash-1017";

// 参数与书手算完全同值（k1=1.5、b=0.75、IDF 下限 1e-6、RRF k=60），Part A 才能与书 L423-433 逐值对齐——
// "先对齐可验证基线、再上真实语料"的顺序；教学时可改参数观察敏感性，但改了就不再对齐书值。
const K1 = 1.5;          // 书 L407：k1 控制词频饱和
const B = 0.75;          // 书 L407：b 控制长度归一化
const IDF_FLOOR = 1e-6;  // 书 L417：实际评分权重下限（原始 IDF 保留供检查）
const RRF_K = 60;        // 书 L451：RRF 平滑常数常取 60
// --no-llm 让实验主体（自检/分块/检索/融合）在无端点环境也可复跑——生成回答是唯一依赖 LLM 的环节。
const NO_LLM = process.argv.includes("--no-llm");

// ---------- BM25 核心（Part A / Part B 共用） ----------
// 倒排索引的最小版（书实验 3-5）：按词记录出现在哪些文档及词频，查询时只碰命中词、不逐篇扫全文。
// df 与 tf 在同一次遍历里统计；avgdl 是长度归一化的基准（书 chapter3.md:405 公式里的平均文档长度）。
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
// 分子"不含该词的文档数"、分母"含该词的文档数"各加 0.5 平滑（书 chapter3.md:417）：DF=0 或 DF=N 仍可计算；
// 稀有词权重高，DF 过半时原始 IDF 为负——负权重会给含常见词的文档倒扣分，故评分权重取 1e-6 下限（趋近零而非翻转符号）；
// raw 原始值保留返回，供 Part A 的下限检查展示。
function idfOf(idx: BMIndex, term: string): { df: number; raw: number; weight: number } {
  const df = idx.df.get(term) ?? 0;
  const raw = Math.log((idx.n - df + 0.5) / (df + 0.5));
  return { df, raw, weight: Math.max(raw, IDF_FLOOR) };
}

// 书 L403-405：单个查询词对单个文档的 BM25 贡献
// 逐项读公式：分子 tf*(k1+1)——tf→∞ 时该项饱和到 idf*(k1+1)（书 chapter3.md:411 的词频饱和：第二次 +0.43、第三次只 +0.24）；
// 分母 tf + k1*(1-b+b*len/avgdl)——文档越长分母越大，长文档里的词被压低（长度归一化；b=0 即关闭校正）。
// 三项相乘才是"这个词对这篇文档"的贡献；查询总分是各查询词贡献之和（书 chapter3.md:405）。
function contribution(idfWeight: number, tf: number, len: number, avgdl: number): number {
  return (idfWeight * tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * len) / avgdl));
}

// 只对 tf>0 的查询词累加（未命中的词贡献为 0）；score>0 过滤 = 至少命中一个查询词才进候选——
// "词表不相交"时（书 chapter3.md:435 的 cat/kitten 例）这里就是空列表：词频权重调得再高也救不回词项缺失。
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
// 为什么先手算自检：BM25 公式多项互乘，抄错一项就全错——先在 10 篇固定语料上逐值对齐书 L423-433，
// 确认实现与书的口径一致，再让同一套代码跑真实语料（Part B）。这是"可验证基线先行"的评估习惯。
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
// 书 L425-431 手算表的转录：每个 (词, 文档, tf, len, 书值) 都要逐一对上——tf/len 不匹配直接判 FAIL，防止"凑数字"。
const A_BOOK = [
  { w: "模型", d: "doc_1", tf: 5, len: 200, v: 1.52 },
  { w: "模型", d: "doc_3", tf: 2, len: 500, v: 0.82 },
  { w: "模型", d: "doc_7", tf: 8, len: 150, v: 1.68 },
  { w: "蒸馏", d: "doc_1", tf: 3, len: 200, v: 2.15 },
  { w: "蒸馏", d: "doc_5", tf: 1, len: 250, v: 1.22 },
];

// partA 返回布尔值供断言（本 demo 未在退出码上强制，输出 [PASS]/[FAIL] 供肉眼与脚本核验）。
function partA(): boolean {
  // 构造语料的技巧：先用填充词把每篇撑到规格 token 数（len 与 avgdl=250 精确可控），再把查询词按等距槽位埋入——
  // 词频、文档长度、DF（模型=3、蒸馏=2）全部与书 L423-433 的手算设定一致；这是验证数值实现的"合成可控语料"手法。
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
  // 合成语料建索引：与 Part B 共用同一个 buildIndex——自检通过即证明"公式实现"正确，与语料无关。
  const idx = buildIndex(corpus);
  const totalTokens = idx.docs.reduce((s, d) => s + d.len, 0);
  // 查询词固定为书例的「模型 蒸馏」：两词 DF 不同（3 vs 2），正好演示稀有度差异（书 chapter3.md:433）。
  const q = ["模型", "蒸馏"];
  console.log("[1] Part A：BM25 手算自检（公式对齐书 L403-417；语料统计对齐 L423-433）");
  console.log(`    语料 N=${idx.n}、总 token=${totalTokens}（avgdl=${idx.avgdl.toFixed(1)}）；查询词「${q.join(" ")}」；k1=${K1}、b=${B}`);
  // IDF 先单独对齐（书 chapter3.md:423：模型 0.762、蒸馏 1.224），再对齐逐条贡献——分层核对便于定位错在哪一层。
  let pass = true;
  for (const w of q) {
    const { df, raw } = idfOf(idx, w);
    const book = w === "模型" ? 0.762 : 1.224;
    const ok = Math.abs(raw - book) <= 0.001;
    pass = pass && ok;
    console.log(`    IDF(${w})：DF=${df} → ln((10-${df}+0.5)/(${df}+0.5)) = ${raw.toFixed(4)}（书 L423 ≈${book}）${ok ? "✓" : "✗"}`);
  }
  // 逐行打印"计算贡献 vs 书值"：每个数字都应能手算复现——读者可拿书 L423-433 自己核一遍。
  console.log("    查询词  文档    TF  长度  计算贡献   书值");
  for (const row of A_BOOK) {
    // 取回对应文档，先核对 tf/len 与书表一致（防语料构造错位），再算贡献——口径错位在这一步就会被抓住。
    const doc = idx.docs.find((d) => d.id === row.d)!;
    const tf = doc.tf.get(row.w) ?? 0;
    const c = contribution(idfOf(idx, row.w).weight, tf, doc.len, idx.avgdl);
    const ok = Math.abs(c - row.v) <= 0.005 && tf === row.tf && doc.len === row.len;
    pass = pass && ok;
    console.log(`    ${row.w}     ${row.d}  ${tf}   ${doc.len}   ${c.toFixed(4)}    ${row.v.toFixed(2)} ${ok ? "✓" : "✗"}`);
  }
  // 总分 = 各查询词贡献之和；四个名次各演示一个机制因子：doc_1 双词齐中、doc_7 靠 tf、doc_5 靠稀有词 IDF、doc_3 被 b 压低。
  const totals = idx.docs
    .map((d) => ({ id: d.id, s: q.reduce((s, w) => s + contribution(idfOf(idx, w).weight, d.tf.get(w) ?? 0, d.len, idx.avgdl), 0) }))
    .filter((t) => t.s > 0)
    .sort((a, b) => b.s - a.s);
  const expect: Array<[string, number]> = [["doc_1", 3.67], ["doc_7", 1.68], ["doc_5", 1.22], ["doc_3", 0.82]];
  const rankOk = totals.length === expect.length && expect.every(([id, v], i) => totals[i].id === id && Math.abs(totals[i].s - v) <= 0.005);
  pass = pass && rankOk;
  console.log(`    总分排序：${totals.map((t) => `${t.id}(${t.s.toFixed(2)})`).join(" > ")}`);
  console.log(`    （书 L433：doc_1 3.67 > doc_7 1.68 > doc_5 1.22 > doc_3 0.82）`);
  // 下限检查用假索引单独构造 DF=8/N=10 的极端情形：验证"负 IDF 不翻转成负贡献"这一实现决策（书 chapter3.md:417）。
  const neg = idfOf({ n: 10, avgdl: 250, docs: [], df: new Map([["常见词", 8]]) }, "常见词");
  console.log(`    下限检查（书 L417）：DF=8/N=10 → 原始 IDF=${neg.raw.toFixed(4)} <0 → 评分权重取下限 ${neg.weight}`);
  // 汇总判定：任何一行 ✗ 都会传导进 pass——[FAIL] 时应回书手算表定位是哪一项口径不一致。
  console.log(pass ? "    [PASS] 贡献表与总分排序逐值对齐书 L423-433" : "    [FAIL] 与书手算表不一致");
  return pass;
}

// ---------- Part B：混合检索管道 ----------
// 10 篇原创 Markdown：两条退款条目对应书 L294-297，XR-7003 规格页与相近型号 XR-7001 页对应书 L439
// 语料编排的考题意图：d01 一篇两块（政策=条件、操作=步骤）复刻书 chapter3.md:295-296 的两条目——
// 少任何一块，"退款多久到账"或"怎样申请退款"就答不全（书 chapter3.md:302）；
// d02 XR-7003 与 d03 相近型号 XR-7001 复刻书 chapter3.md:439 的型号考题：标识词要精确命中、相近型号不能混；
// 其余 7 篇提供干扰与多样性，让 IDF 真正起作用（各词项在 10 篇中的稀有程度不同）。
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
// 三条查询各有考题：①型号+属性（精确路与 BM25 路同时起作用、RRF 改变前三成员）；②"到账"一词多义（退款到账 vs 积分到账，
// 书 chapter3.md:453 末句的问答陷阱）；③操作步骤类（多个片段按步骤拼答案、逐步骤引用）。
const QUERIES = ["XR-7003 的保修期是多久", "退款多久到账", "怎样申请退款"];

// Chunk 在分块产物（Partial）之上补 id 与 alnum：id 供引用编号回指，alnum 供精确匹配路查表。
type Chunk = { id: string; docId: string; docTitle: string; title: string; body: string; alnum: Set<string> };
type Partial = { docId: string; docTitle: string; title: string; body: string };

// 结构感知分块（书 L314：优先沿章节标题等自然边界划分；L320：标题等元数据随片段保存）
// 为什么按标题切：固定大小切分的切点可能落在段落/表格中间（书 chapter3.md:312 一带），标题边界保住"一块自含一个主题"；
// flush 在遇到下一个标题或文末时把上一节落袋；docTitle/title 随 chunk 保存（书 chapter3.md:320），供引用标注与展示。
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
// 为什么中文用 bigram：不训练分词器也能让"保修""退款"稳定成词项；ASCII 连续段必须整词保留——
// XR-7003 若被切成 "xr"/"7003" 两半，与 XR-7001 的区分度就没了，型号考题依赖整词。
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
// 这一路是稠密向量路的"代理"（教学简化，书原场景为向量检索）：型号/编号类查询的关键词路信号弱且易被泛词稀释，
// 精确命中标识词是高精度信号（书 chapter3.md:439-441）；查询无字母数字词时该路为空 → 融合退化成纯 BM25（书 chapter3.md:451）。
function exactRank(chunks: Chunk[], query: string, topK: number): Array<{ id: string; score: number }> {
  // 去重后只留字母数字词；空词表直接返回空列表，让融合层看到"该路缺席"而不是一个假名次。
  const words = [...new Set(tokenize(query).filter((t) => /^[a-z0-9]+$/.test(t)))];
  if (words.length === 0) return [];
  return chunks
    .map((c) => ({ id: c.id, score: words.filter((w) => c.alnum.has(w)).length }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score) // Array#sort 稳定 → 并列保持文档（索引）顺序
    .slice(0, topK);
}

// RRF（书 L449-451）：score(d)=Σ 1/(k+rank)；未入某路贡献为零；并列先看单路最好名次再看文档顺序
// 为什么用名次倒数而不是原始分：余弦与 BM25 的数值尺度不可比、直接相加大路通吃（书 chapter3.md:447）；
// 名次是无量纲的，两路都命中时贡献自动叠加（书 chapter3.md:453 甲乙数例：0.0164 < 0.0323）。
// RRF 只保留名次、丢弃原始分数强弱（书 chapter3.md:451 末句）——需要更强区分要靠重排（:455-457，本 demo 未做）。
function rrfFuse(lists: Array<Array<{ id: string }>>, order: Map<string, number>): Array<{ id: string; score: number; hits: string[] }> {
  // hits 记录每路名次（如 bm25#1 + exact#1）：打印融合分时把"这份分是怎么凑出来的"亮出来，教学可读性优先。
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

// chunk id（c3）与数组下标的映射：id 从 1 起、数组从 0 起，差 1 对齐；打印与上下文拼接都靠它取回 chunk 本体。
function pick(chunks: Chunk[], id: string): Chunk {
  return chunks[Number(id.slice(1)) - 1];
}

// 生成侧只在 runQuery 末尾被调用（可选环节）；temperature=0.1 压低随机性——教学要看"给定片段能答成什么样"。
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

// 检索与生成两段分开打印：先看"融合改了什么"（①-④），再看"生成用了什么"（⑤⑥）——排查链（分块→检索→融合→生成）
// 的每一环都独立可见；引用映射表把 [n] 编号绑定回 chunk，是带引用作答的前置。
async function runQuery(stepNo: number, query: string, chunks: Chunk[], idx: BMIndex): Promise<void> {
  // order 记录文档顺序：RRF 并列时的破平规则需要稳定次序，让相同分数的输出可复现。
  const order = new Map(chunks.map((c, i) => [c.id, i]));
  console.log(`\n[${stepNo}] 查询 ${stepNo - 3}/3：「${query}」`);
  // 两条检索路在同一查询上并行执行（书 chapter3.md:445"并行检索"阶段的极简版）：BM25 走索引、精确路走标识词表。
  const bm = rankTop(idx, tokenize(query), 5);
  const ex = exactRank(chunks, query, 5);
  // 两路各取 top5 再融合：进入融合的是"每路的局部强者"，名次之外的原始分不再参与（书 chapter3.md:451）。
  const fused = rrfFuse([bm, ex], order);
  // ① BM25 路：分数是各查询词贡献之和，打印 top5 备融合与对比。
  console.log("  ① BM25 路 top5（书 L403-405）：");
  bm.forEach((r, i) => console.log(`     ${i + 1}. ${pick(chunks, r.id).docId}《${pick(chunks, r.id).docTitle}》｜「${pick(chunks, r.id).title}」 score=${r.score.toFixed(4)}`));
  // ② 精确路：分数=命中的标识词个数，量纲与 BM25 完全不同——所以融合绝不能直接加分（书 chapter3.md:447）。
  console.log("  ② 标题/标识精确匹配路 top5（查询字母数字词与标题/正文标识精确相等 → 每词 1 分）：");
  // 精确路缺席时融合自动退化为 BM25 名次：对照 ②③ 能看到"融合=单路"的退化形态（书 chapter3.md:451）。
  if (ex.length === 0) console.log("     （空：查询不含字母数字词或无精确命中 → 该路贡献为零，书 L451）");
  else ex.forEach((r, i) => console.log(`     ${i + 1}. ${pick(chunks, r.id).docId}《${pick(chunks, r.id).docTitle}》｜「${pick(chunks, r.id).title}」 score=${r.score}`));
  console.log(`  ③ RRF 融合 top5（k=${RRF_K}，书 L449-451）：`);
  fused.forEach((r, i) => console.log(`     ${i + 1}. ${pick(chunks, r.id).docId}《${pick(chunks, r.id).docTitle}》｜「${pick(chunks, r.id).title}」 rrf=${r.score.toFixed(4)}（${r.hits.join(" + ")}）`));
  // 前三对比是"融合有没有实际改变结果"的快检：查询 1 不同（泛"保修"页让位给"型号"页）、查询 2/3 一致（精确路为空）。
  const b3 = bm.slice(0, 3).map((r) => r.id);
  const f3 = fused.slice(0, 3).map((r) => r.id);
  console.log(`  ④ 前三对比：纯 BM25 [${b3.join(" ")}] vs 融合 [${f3.join(" ")}] → ${b3.join(",") === f3.join(",") ? "一致" : "不同（RRF 改变了前三成员）"}`);
  // ⑤ 引用映射：融合前三按顺序编号 [1][2][3]——编号是生成提示词与引用标注之间的"路由表"。
  console.log("  ⑤ 引用映射（编号 → chunk → 文档标题）：");
  f3.forEach((id, i) => {
    const c = pick(chunks, id);
    console.log(`     [${i + 1}] ← ${id}｜《${c.docTitle}》｜「${c.title}」｜${c.body.slice(0, 26)}…`);
  });
  // 回退设计：检索/自检/融合全部离线可跑，只有"生成回答"依赖 LLM——API 不可用只砍掉 ⑥，实验主体照常。
  if (NO_LLM) {
    console.log("  ⑥ --no-llm：跳过生成回答（回退模式：只输出两路检索与 RRF 融合结果）");
    return;
  }
  // system 提示词把增强生成的契约写死：只依据片段回答、逐句标注 [编号]、资料不足明确说明（书 chapter3.md:285-302）；
  // 引用编号来自 ⑤ 的映射表，答案的每个陈述句都能回溯到具体 chunk。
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
    // 逐行缩进打印回答：[n] 标注在句尾，读者可直接对照 ⑤ 的映射表验证引用是否用对（书 chapter3.md:302）。
    for (const line of answer.split("\n")) console.log(`     ${line}`);
  // 运行中 API 失败也不退出：检索与融合结果已打印，回退说明注明原因，退出码仍为 0（README 约定）。
  } catch (err) {
    console.log(`  ⑥ [回退] LLM API 不可用（${(err as Error).message}）→ 不生成回答，仅输出检索与融合结果`);
  }
}

// 主流程顺序即论证顺序：Part A 数值自检 → RRF 数例 → 真实语料分块索引 → 三条查询跑通两路融合与引用作答。
async function main(): Promise<void> {
  partA();
  // 甲乙数例（书 chapter3.md:453）：甲只在一路排第 1，乙在两路各排第 2——乙的反超演示"两路命中叠加"这一 RRF 核心行为；
  // 书同时提醒：这只能说明两路都找到了乙，它是否真回答了问题还要看内容（:453 末句）。
  const jia = 1 / (RRF_K + 1);
  const yi = 2 / (RRF_K + 2);
  console.log(`\n[2] RRF 融合数例（书 L453，k=${RRF_K}）：甲=仅关键词路第 1 名；乙=两路各第 2 名`);
  console.log(`    甲 = 1/${RRF_K + 1} = ${jia.toFixed(4)}；乙 = 1/${RRF_K + 2} + 1/${RRF_K + 2} = ${yi.toFixed(4)} → ${yi > jia ? "乙排在甲前（两条路径都找到乙，名次贡献叠加）" : "异常"}`);

  // 语料先写盘再读回分块：让读者可以直接打开 corpus/ 对照"分块前的文档长什么样"（重复运行覆盖）。
  const corpusDir = join(import.meta.dirname, "corpus");
  mkdirSync(corpusDir, { recursive: true });
  for (const d of DOCS) writeFileSync(join(corpusDir, d.file), d.md);
  const chunks: Chunk[] = [];
  DOCS.forEach((d, di) => {
    const md = readFileSync(join(corpusDir, d.file), "utf-8");
    for (const p of chunkMarkdown(`d${String(di + 1).padStart(2, "0")}`, d.file, md))
      chunks.push({ ...p, id: "", alnum: new Set<string>() });
  });
  // alnum 集合是精确匹配路的"标识词表"；id 顺序编号 c1..cN，输出与 README 的记录才能对得上。
  chunks.forEach((c, i) => {
    c.id = `c${i + 1}`;
    c.alnum = new Set(tokenize(`${c.title} ${c.body}`).filter((t) => /^[a-z0-9]+$/.test(t)));
  });
  // 索引文本 = 标题 + 正文：索引文本的范围决定"检索器能看到什么"，这里刻意让标题参与稀疏匹配。
  const idx = buildIndex(chunks.map((c) => ({ id: c.id, tokens: tokenize(`${c.title} ${c.body}`) })));
  console.log(`\n[3] 语料：${DOCS.length} 篇 Markdown（写入 ${corpusDir}）→ 结构感知分块（按 # 标题切块，chunk 携带 {docId,title}，书 L314/L320）→ ${chunks.length} 个 chunk；BM25 索引 N=${idx.n}、avgdl=${idx.avgdl.toFixed(1)}`);
  for (const c of chunks) console.log(`     ${c.id}  ${c.docId}《${c.docTitle}》｜「${c.title}」`);

  for (let i = 0; i < QUERIES.length; i++) await runQuery(4 + i, QUERIES[i], chunks, idx);
  // Pi 对照：Pi 的知识获取 = 文件系统约定 + 整文件注入（pi/packages/coding-agent/src/core/resource-loader.ts:214-233
  // 按固定文件名候选整读目录内上下文文件；:269-303 从全局目录到 cwd 逐级收集）——没有索引、没有分块、没有评分排序，
  // 对应书 chapter3.md:544 的"文件系统范式"。工业 RAG 与 Pi 是"上下文预算"光谱的两端：RAG 换来可评分、可排序、可引用的
  // chunk，代价是维护分块/索引/融合策略；Pi 靠目录结构控制预算、天然携带来源，但没有相关性排序。
  console.log("\ndemo 完成");
}

// 顶层 await：erasable TS + Node 23.6+ 直接运行，无构建步骤。
await main();
