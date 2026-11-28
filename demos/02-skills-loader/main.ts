// agent-lab demo 02-skills-loader —— Skill 三层渐进披露装载器
// 对齐 ai-agent-book/book/chapter2.md L796-813（三层：元数据→核心流程→详细资料）
// 与 L840-848（目录常驻、正文选中后加载、引用文件按需读取的上下文位置）。
// 零依赖单文件 ESM；Node >= 22.6 直接 node main.ts 运行；禁止 npm install。

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";

const BASE_URL = "http://127.0.0.1:3065/v1";
const API_KEY = "123456789";
const MODEL = "sn-deepseek-v4-1-flash-1017";

const SKILLS_DIR = join(import.meta.dirname, "skills");
const QUERY = "帮我对比这两家店的含运费到手价"; // 书 L800：跨商家比价场景
const DEEP = process.argv.includes("--deep");
const est = (chars: number) => Math.round(chars / 4); // 估算 token ≈ chars/4

interface Skill {
  name: string;
  description: string;
  dir: string;
  raw: string; // SKILL.md 全文（frontmatter + 正文），层2 加载量
  body: string; // frontmatter 之后的正文，层3 引用在此扫描
}

// ---------- 步骤 1：扫描 skills/，自写 frontmatter 解析（对齐书 L802：--- 分隔的 name+description） ----------
function parseFrontmatter(text: string): { meta: Record<string, string>; body: string } {
  const meta: Record<string, string> = {};
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return { meta, body: text };
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const key = line.slice(0, i).trim();
    if (key) meta[key] = line.slice(i + 1).trim().replace(/^['"]|['"]$/g, "");
  }
  return { meta, body: text.slice(m[0].length) };
}

function loadSkills(): Skill[] {
  const out: Skill[] = [];
  for (const ent of readdirSync(SKILLS_DIR, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue; // 书 L802/SKILL.md 约定：子目录即技能，只认 SKILL.md
    const p = join(SKILLS_DIR, ent.name, "SKILL.md");
    if (!existsSync(p)) continue;
    const raw = readFileSync(p, "utf8");
    const { meta, body } = parseFrontmatter(raw);
    out.push({
      name: String(meta.name ?? ent.name),
      description: String(meta.description ?? ""),
      dir: join(SKILLS_DIR, ent.name),
      raw,
      body,
    });
  }
  return out;
}

// 校验规则对齐 pi/packages/coding-agent/src/core/skills.ts:92-127（name 正则、description 必填且 ≤1024）
function validate(s: Skill): string[] {
  const errs: string[] = [];
  if (!/^[a-z0-9]+$/.test(s.name.replace(/-/g, "")) || s.name.startsWith("-") || s.name.endsWith("-"))
    errs.push("name 不符合小写字母数字连字符规范");
  if (!s.description.trim()) errs.push("description 为空");
  else if (s.description.length > 1024) errs.push(`description 超过 1024 字符（${s.description.length}）`);
  return errs;
}

// ---------- 层1 目录：只装 name+description（对齐 pi skills.ts:358-383 的 <available_skills> 形态） ----------
function renderCatalog(skills: Skill[]): string {
  const lines = [
    "以下技能提供特定任务的专业流程。任务匹配某技能的描述时，先读取该技能的 SKILL.md 再执行；都不匹配则不加载。",
    "<available_skills>",
  ];
  for (const s of skills) {
    lines.push("  <skill>", `    <name>${s.name}</name>`, `    <description>${s.description}</description>`, "  </skill>");
  }
  lines.push("</available_skills>");
  return lines.join("\n");
}

// ---------- 路由：单次 chat；LLM 失败或非合法 JSON → 固定关键词规则回退 ----------
async function chatJSON(system: string, user: string): Promise<{ text: string; reasoning: boolean }> {
  const res = await fetch(`${BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
      temperature: 0,
    }),
    signal: AbortSignal.timeout(45000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data: any = await res.json();
  const msg = data?.choices?.[0]?.message ?? {};
  return { text: String(msg.content ?? "").trim(), reasoning: Boolean(msg.reasoning_content) };
}

function extractSkill(text: string, names: string[]): string | null | undefined {
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const s = fence ? fence[1] : text;
  const a = s.indexOf("{");
  const b = s.lastIndexOf("}");
  if (a < 0 || b <= a) return undefined;
  try {
    const skill = JSON.parse(s.slice(a, b + 1))?.skill;
    if (skill === "none") return null;
    if (typeof skill === "string" && names.includes(skill)) return skill;
    return undefined;
  } catch {
    return undefined;
  }
}

// [fallback] 固定关键词规则：适用词/排除词须落在描述的对应分句里（书 L804：何时适用→何时跳过→能做什么）
const APPLY_WORDS = ["比价", "对比", "到手价"];
const SKIP_WORDS = ["浏览", "看看"];

function clauseOf(desc: string, from: string, to: string): string {
  const a = desc.indexOf(from);
  if (a < 0) return "";
  const b = to ? desc.indexOf(to, a + from.length) : -1;
  return b < 0 ? desc.slice(a) : desc.slice(a, b);
}

function routeByRule(query: string, skills: Skill[]): { name: string | null; trace: string[] } {
  let best: { name: string; hits: string[] } | null = null;
  const trace: string[] = [];
  for (const s of skills) {
    const applySeg = clauseOf(s.description, "何时适用", "何时跳过");
    const skipSeg = clauseOf(s.description, "何时跳过", "能做什么");
    const veto = SKIP_WORDS.filter((w) => query.includes(w) && skipSeg.includes(w)); // 查询命中该技能的排除场景
    const hits = APPLY_WORDS.filter((w) => query.includes(w) && applySeg.includes(w));
    trace.push(`${s.name}: 适用词命中[${hits.join("/") || "无"}] 排除词命中[${veto.join("/") || "无"}]`);
    if (veto.length === 0 && hits.length > (best ? best.hits.length : -1)) best = { name: s.name, hits };
  }
  return { name: best ? best.name : null, trace };
}

// ---------- 层3：扫描正文里的 references/ 路径与 markdown 链接 ----------
function findReferences(body: string): string[] {
  const found = new Set<string>();
  for (const m of body.matchAll(/references\/[\w.\-/]+/g)) found.add(m[0]);
  for (const m of body.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
    if (!/^(https?:|mailto:|#)/.test(m[1])) found.add(m[1].replace(/^\.\//, ""));
  }
  return [...found];
}

async function main() {
  console.log("demo 02-skills-loader —— Skill 三层渐进披露：目录常驻、正文按选中加载、引用文件按需读取");
  console.log(`    出处 chapter2.md L796-813 / L840-848；LLM: ${MODEL} @ ${BASE_URL}${DEEP ? "；--deep：额外读第一个引用文件前 20 行" : ""}`);

  const skills = loadSkills();
  console.log(`\n[1] 扫描 ${SKILLS_DIR}：发现 ${skills.length} 个技能；frontmatter 用 ≤20 行自写解析器（--- 之间按行拆 key: value），不 import Pi`);
  for (const s of skills) {
    const errs = validate(s);
    console.log(`    - ${s.name}：description ${s.description.length} 字符，校验${errs.length ? "失败：" + errs.join("；") : "通过（name 规则 + ≤1024，对齐 pi skills.ts:92-127）"}`);
  }
  if (skills.length === 0) {
    console.error("skills/ 下没有任何技能，退出");
    process.exit(1);
  }

  const catalog = renderCatalog(skills);
  console.log("\n[2] 【层1 目录】常驻上下文的只有 name+description：");
  for (const s of skills) console.log(`    - ${s.name}：${s.description}`);
  console.log(`    目录合计 ${catalog.length} 字符 ≈ ${est(catalog.length)} token（chars/4）——这是所有任务都要付的固定成本`);

  const sys = '你是路由器，只输出 JSON {"skill":"<name>|none"}，name 必须来自目录，否则输出 none。不要输出任何解释。';
  const user = `用户请求：${QUERY}\n\n技能目录：\n${catalog}`;
  console.log(`\n[3] 路由（单次 chat）：user = 固定查询「${QUERY}」+ 目录全文，共 ${user.length} 字符 ≈ ${est(user.length)} token`);
  let picked: string | null | undefined;
  let viaFallback = false;
  try {
    const { text, reasoning } = await chatJSON(sys, user);
    const head = text.length > 140 ? text.slice(0, 140) + "…" : text || "(空 content)";
    console.log(`    模型返回${reasoning ? "（含 reasoning_content，取 content）" : ""}：${head}`);
    picked = extractSkill(text, skills.map((s) => s.name));
    if (picked === undefined) throw new Error("content 不是合法的 {\"skill\":…} JSON，或技能名不在目录中");
  } catch (e: any) {
    console.log(`    [fallback] LLM 路由不可用（${String(e?.message ?? e)}）→ 改用固定关键词规则：适用词[${APPLY_WORDS.join("/")}]、排除词[${SKIP_WORDS.join("/")}]，须命中描述对应分句`);
    const rule = routeByRule(QUERY, skills);
    picked = rule.name;
    viaFallback = true;
    for (const t of rule.trace) console.log(`      规则明细 ${t}`);
  }
  if (picked === null) {
    console.log(`    路由结果：none（不加载任何正文）${viaFallback ? " [fallback]" : ""}——目录仍常驻，正文零增量`);
  } else {
    console.log(`    路由结果：${picked}${viaFallback ? " [fallback]" : ""}`);
  }

  const sel = skills.find((s) => s.name === picked);
  let layer2Chars = 0;
  console.log("\n[4] 【层2 正文】选中后才把 SKILL.md 全文送入上下文：");
  if (!sel) {
    console.log("    （路由为 none，跳过层2/层3——渐进披露允许「不加载任何正文」这一结果）");
  } else {
    layer2Chars = sel.raw.length;
    const firstLine = sel.body.split(/\r?\n/).find((l) => l.trim()) ?? "";
    console.log(`    ${sel.name}/SKILL.md 全文 ${sel.raw.length} 字符 ≈ ${est(sel.raw.length)} token，是目录（${est(catalog.length)} token）的 ${(sel.raw.length / catalog.length).toFixed(1)} 倍`);
    console.log(`    正文开头：${firstLine}`);
  }

  let layer3Chars = 0;
  let refCount = 0;
  console.log("\n[5] 【层3 引用】扫描正文中出现的 references/ 路径与 markdown 链接，仅列清单不自动加载：");
  if (!sel) {
    console.log("    （无选中技能，跳过）");
  } else {
    const refs = findReferences(sel.body);
    const rows = refs.map((rel) => {
      const abs = resolve(sel.dir, rel);
      let chars = 0;
      let exists = existsSync(abs);
      if (exists) chars = readFileSync(abs, "utf8").length;
      return { rel, chars, exists };
    });
    for (const r of rows) {
      console.log(`    - ${r.rel}：${r.exists ? `${r.chars} 字符 ≈ ${est(r.chars)} token` : "文件缺失!"}`);
      if (r.exists) {
        layer3Chars += r.chars;
        refCount += 1;
      }
    }
    console.log(`    引用合计 ${refCount} 个文件 ${layer3Chars} 字符 ≈ ${est(layer3Chars)} token（只有执行到对应步骤才读取）`);
    if (DEEP) {
      const first = rows.find((r) => r.exists);
      if (first) {
        const head20 = readFileSync(resolve(sel.dir, first.rel), "utf8").split(/\r?\n/).slice(0, 20).join("\n");
        console.log(`    [--deep] ${first.rel} 前 20 行：${head20.length} 字符 ≈ ${est(head20.length)} token（全文 ${first.chars} 字符）`);
      }
    }
  }

  console.log("\n[6] 三层加载量对比（估算 token = 字符/4）：");
  const t1 = est(catalog.length);
  const t2 = est(layer2Chars);
  const t3 = est(layer3Chars);
  const parts = [`层1 目录 ≈${t1} token`, sel ? `层2 正文 ≈${t2} token（${(t2 / t1).toFixed(1)}× 目录）` : "层2 正文 未加载", sel ? `层3 全部引用 ≈${t3} token（${(t3 / t1).toFixed(1)}× 目录）` : "层3 引用 未加载"];
  console.log(`    ${parts.join(" ｜ ")}`);
  if (sel) {
    const all = catalog.length + layer2Chars + layer3Chars;
    console.log(`    结论：目录 ≪ 正文 ≪ 全部引用；若三层全部常驻 ≈ ${est(all)} token，本方案把常驻量压到 ${((catalog.length / all) * 100).toFixed(0)}%（书 L840：成本 = 目录 + 选中正文两部分）`);
  }
  console.log("\ndemo 完成");
}

main().catch((e) => {
  console.error(`demo 异常退出：${e?.stack ?? e}`);
  process.exit(1);
});
