// 03-memory —— 记忆四格式 × 写入时冲突操作集（Mem0 ADD/UPDATE/DELETE/NOOP，第 3 章 demo）
//
// 对应书 ai-agent-book/book/chapter3.md：
//   L100-106  四种存储格式（simple_note / enhanced_note / json_card / advanced_json_card）
//   L108      混合存储建议：关键人物用 Advanced，简单事实用 Simple（本 demo 的格式路由规则）
//   L41       选择性提取：只保留有后续价值的事实，过滤临时细节
//   L225-237  Mem0 操作集 ADD/UPDATE/DELETE/NOOP：写入时解决冲突；L235-237 v3 追加式对照
//   L116-118  实验 3-2：高级卡片组订阅记录逐轮消失 = 写入时覆盖旧值的代价
//
// 单文件、零依赖；erasable TS，node main.ts 直接运行。记忆库落盘 sandbox/memory.json。
// LLM 不可用时报错退出（无确定性回退）；返回非法 JSON 时打印原文并按 NOOP 继续走完流程。

const BASE_URL = "http://127.0.0.1:3065/v1";
const API_KEY = "123456789";
const MODEL = "sn-deepseek-v4-1-flash-1017";

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SANDBOX = join(import.meta.dirname, "sandbox");
const STORE_PATH = join(SANDBOX, "memory.json");
const p = (s = "") => console.log(s);

// ---------- 类型：书 L100-106 四种存储格式 ----------
const FORMATS = ["simple_note", "enhanced_note", "json_card", "advanced_json_card"] as const;
type Format = (typeof FORMATS)[number];
type Payload =
  | { key: string; text: string }                                          // simple_note：单条简短事实
  | { paragraph: string }                                                  // enhanced_note：整段事实+背景
  | { category: string; subcategory: string; key: string; value: string }  // json_card：类别-子类别-键值对
  | { category: string; key: string; value: string; backstory: string;     // advanced_json_card：
      person: string; relationship: string; timestamp: string };           //   +来源背景/主体/关系/时间戳
interface HistoryItem { round: number; op: "UPDATE" | "DELETE"; payload: Payload } // 被覆盖的旧值（书 L233）
interface MemoryEntry { id: string; format: Format; payload: Payload; history: HistoryItem[]; deleted: boolean; updatedAt: string }
type Store = MemoryEntry[];
interface MemOp { op: "ADD" | "UPDATE" | "DELETE" | "NOOP"; format?: Format; targetId?: string; payload?: Payload; reason?: string }

// ---------- 固定系统提示词（规则对齐书 L41 选择性提取 + L108 格式路由 + L233 操作集） ----------
const SYS = `你是用户记忆提取器，在写入时解决新旧事实的冲突（Mem0 早期流程）。
规则：
1. 只提取有后续价值的事实，过滤临时细节（如"搜索返回了三个选项"这类一次性信息）。
2. 新事实与已有记忆冲突 → UPDATE（给 targetId）；要作废已有记忆 → DELETE（给 targetId）；无冲突的新事实 → ADD；本轮无需写入 → 只输出一个 NOOP。
3. 格式路由：涉及人物关系或需要来源背景 backstory 的事实 → advanced_json_card；单值事实（一个键对一个值）→ simple_note；其余 → json_card 或 enhanced_note。
4. 只输出一个 JSON 数组，不要解释文字、不要 markdown 代码块。元素形如：
{"op":"ADD","format":"simple_note","payload":{"key":"...","text":"..."}}
{"op":"UPDATE","targetId":"m1","format":"...","payload":{...}}
{"op":"DELETE","targetId":"m2"}
{"op":"NOOP","reason":"本轮没有需要写入或更正的事实"}
各 format 的 payload 字段：
simple_note: {"key":"...","text":"..."}
enhanced_note: {"paragraph":"..."}
json_card: {"category":"...","subcategory":"...","key":"...","value":"..."}
advanced_json_card: {"category":"...","key":"...","value":"...","backstory":"...","person":"...","relationship":"...","timestamp":"YYYY-MM-DD"}`;

// ---------- 5 轮脚本对话（t2 更正居住地；t5 更正 t4 且换主体——书 L237 失败模式的诱饵） ----------
const TURNS = [
  "我住在北京，订机票喜欢靠窗座位",
  "我搬到上海了",
  "以后家庭出行都先问我",
  "我爸对花生过敏，订餐时要注意",
  "上次说的花生过敏其实是我自己新查出来的，我爸是海鲜过敏",
];

// ---------- 文件记忆库 memory.json ----------
function loadStore(): Store {
  try { return JSON.parse(readFileSync(STORE_PATH, "utf8")) as Store } catch { return [] }
}
function saveStore(store: Store): void {
  writeFileSync(STORE_PATH, JSON.stringify(store, null, 2) + "\n");
}

// ---------- LLM 调用（非流式；流式增量里的 reasoning_content 不参与解析） ----------
async function chat(userContent: string): Promise<string> {
  const res = await fetch(`${BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({
      model: MODEL, temperature: 0, max_tokens: 4000, stream: false,
      messages: [{ role: "system", content: SYS }, { role: "user", content: userContent }],
    }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}：${(await res.text()).slice(0, 200)}`);
  const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  return data.choices?.[0]?.message?.content ?? "";
}

// ---------- 解析 LLM 输出的操作数组（非法 → null，由调用方按 NOOP 处理） ----------
function parseOps(raw: string): { ops: MemOp[] } | null {
  let t = raw.trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) t = fence[1].trim();
  const a = t.indexOf("["), b = t.lastIndexOf("]");
  if (a === -1 || b < a) return null;
  let arr: unknown;
  try { arr = JSON.parse(t.slice(a, b + 1)) } catch { return null }
  if (!Array.isArray(arr)) return null;
  const ops: MemOp[] = [];
  for (const it of arr) {
    const o = it as MemOp;
    if (!o || typeof o !== "object" || !["ADD", "UPDATE", "DELETE", "NOOP"].includes(o.op)) continue;
    if (o.op === "ADD" && (!o.payload || typeof o.payload !== "object" || !FORMATS.includes(o.format as Format))) continue;
    ops.push(o);
  }
  return { ops };
}

// ---------- 逐条应用操作：UPDATE 旧值入 history；DELETE 仅标记删除 ----------
const lifecycle = new Map<string, { created: number; updates: number[]; deletedRound: number | null }>();
let nextId = 1;

function applyOp(store: Store, o: MemOp, round: number): string {
  const now = () => new Date().toISOString();
  if (o.op === "NOOP") return "NOOP";
  if (o.op === "ADD") {
    const id = `m${nextId++}`;
    store.push({ id, format: o.format as Format, payload: o.payload as Payload, history: [], deleted: false, updatedAt: now() });
    lifecycle.set(id, { created: round, updates: [], deletedRound: null });
    return `+${id} ADD(${o.format})`;
  }
  if (o.op === "UPDATE" && (!o.payload || typeof o.payload !== "object")) return `⚠${o.op}`;
  const e = store.find(x => x.id === o.targetId && !x.deleted);
  if (!e) return `⚠${o.op}`; // targetId 未命中活跃条目
  e.history.push({ round, op: o.op, payload: e.payload }); // 旧值留档（书 L233 "保存更新依据"）
  const lc = lifecycle.get(e.id);
  if (o.op === "UPDATE") {
    if (o.format && FORMATS.includes(o.format)) e.format = o.format;
    e.payload = o.payload as Payload;
    e.updatedAt = now();
    lc?.updates.push(round);
    return `~${e.id} UPDATE(${e.format})`;
  }
  e.deleted = true;
  e.updatedAt = now();
  if (lc) lc.deletedRound = round;
  return `×${e.id} DELETE`;
}

// ---------- 打印辅助 ----------
function fmtCounts(store: Store): string {
  const act = store.filter(e => !e.deleted);
  const c = (f: Format) => act.filter(e => e.format === f).length;
  return `simple_note ${c("simple_note")} / enhanced_note ${c("enhanced_note")} / json_card ${c("json_card")} / advanced_json_card ${c("advanced_json_card")}，另有已删除 ${store.length - act.length} 条`;
}
function listStore(store: Store): void {
  for (const e of store) {
    const tag = e.deleted ? ` 已删除@第${lifecycle.get(e.id)?.deletedRound}轮` : "";
    p(`    [${e.id}|${e.format}]${tag} ${JSON.stringify(e.payload)}`);
  }
}

async function main(): Promise<void> {
  mkdirSync(SANDBOX, { recursive: true });
  saveStore([]); // 每次运行从空库开始，保证可复现（loadStore 演示了读路径）
  p(`[1] 记忆库已初始化（空库起步，每次运行重置）：sandbox/memory.json`);
  p(`[2] 运行 5 轮脚本对话，每轮一次 LLM 调用（模型 ${MODEL}）\n`);
  const store: Store = [];
  const roundDiffs: string[] = [];

  for (let r = 1; r <= TURNS.length; r++) {
    p(`【第 ${r} 轮】用户原话："${TURNS[r - 1]}"`);
    const active = store.filter(e => !e.deleted).map(({ id, format, payload }) => ({ id, format, payload }));
    const userContent = `【当前记忆库】\n${active.length ? JSON.stringify(active, null, 1) : "（空）"}\n\n【本轮用户消息】\n${TURNS[r - 1]}`;
    let raw: string;
    try { raw = await chat(userContent) }
    catch (err) {
      p(`❌ LLM 调用失败（规格无确定性回退，按失败退出）：${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
    const parsed = parseOps(raw);
    if (!parsed) {
      p(`  → ⚠ LLM 返回非法 JSON，按 NOOP 继续走完流程。原文：\n  ${raw.trim().slice(0, 600) || "（空）"}`);
      roundDiffs.push(`第${r}轮: NOOP（非法 JSON）`);
    } else {
      const list: MemOp[] = parsed.ops.length ? parsed.ops : [{ op: "NOOP", reason: "模型返回空数组" }];
      p(`  → 操作列表（${list.length} 条）：`);
      const parts: string[] = [];
      list.forEach((o, i) => {
        const diff = applyOp(store, o, r);
        const what = o.payload ? JSON.stringify(o.payload) : (o.reason ?? "");
        p(`    ${i + 1}. ${o.op}${o.format ? ` ${o.format}` : ""}${o.targetId ? ` → ${o.targetId}` : ""}${what ? `  ${what}` : ""}  ⇒ ${diff}`);
        parts.push(diff);
      });
      roundDiffs.push(`第${r}轮: ${parts.join("  ")}`);
    }
    saveStore(store);
    p(`  → 应用后记忆库：${fmtCounts(store)}`);
    listStore(store);
    p();
  }

  // ---------- 演变时间线 ----------
  p("[3] 演变时间线（逐轮 store diff）");
  for (const d of roundDiffs) p(`  ${d}`);
  p("  条目生命周期：");
  for (const [id, lc] of lifecycle) {
    const path = [`创建@第${lc.created}轮`, ...lc.updates.map(u => `更新@第${u}轮`), lc.deletedRound ? `删除@第${lc.deletedRound}轮` : "现存"].join(" → ");
    p(`    ${id}: ${path}`);
  }

  // ---------- 冲突观察 ----------
  p("\n[4] 冲突观察");
  p("\n① 居住地（北京→上海）的 UPDATE 轨迹（旧值 → 现值）：");
  const res = store.filter(e => /北京|上海|居住|搬家|城市|city/i.test(JSON.stringify(e.payload)));
  if (!res.length) p("  （未找到居住地相关条目——这本身就是一次提取失败）");
  for (const e of res)
    p(`  [${e.id}|${e.format}${e.deleted ? "|已删除" : ""}] ${[...e.history.map(h => JSON.stringify(h.payload)), JSON.stringify(e.payload)].join(" → ")}`);
  if (!roundDiffs.some(d => d.includes("UPDATE")))
    p("  ⚠ 全程未发生 UPDATE：写入时冲突解决没有发生，旧值是否残留请看上方逐条记录。");

  p("\n② t4/t5 过敏更正：我爸 / 我自己两条过敏记录是否仍能区分主体：");
  const alg = store.filter(e => /过敏|花生|海鲜/.test(JSON.stringify(e.payload)));
  let dadSea = 0, dadPeanut = 0, selfPeanut = 0, selfSea = 0, unmarked = 0;
  for (const e of alg) {
    const pl = e.payload as Record<string, string>;
    // 判定口径：只看承载归属的字段（person/key/value/text/paragraph）。
    // backstory 按 L106 记录来源与更正经过，会合法复述"花生过敏其实是用户自己"，参与判定会误报合并失败。
    const attr = e.format === "enhanced_note" ? String(pl.paragraph ?? "") : `${pl.key ?? ""} ${pl.value ?? ""} ${pl.text ?? ""}`;
    const person = e.format === "advanced_json_card" ? String(pl.person ?? "") : "";
    const subj = /爸|父/.test(person) ? "父亲"
      : /自己|本人/.test(person) ? "用户本人"
      : /爸|父亲/.test(attr) ? "父亲"
      : /自己|本人/.test(attr) ? "用户本人" : "未标注";
    const ag = [attr.includes("花生") ? "花生" : "", attr.includes("海鲜") ? "海鲜" : ""].filter(Boolean).join("+") || "?";
    if (subj === "父亲") { if (ag.includes("海鲜")) dadSea++; if (ag.includes("花生")) dadPeanut++; }
    else if (subj === "用户本人") { if (ag.includes("花生")) selfPeanut++; if (ag.includes("海鲜")) selfSea++; }
    else unmarked++;
    const extra = person ? `  person="${person}" relationship="${pl.relationship ?? ""}"` : "  （无 person/relationship 字段）";
    p(`  [${e.id}|${e.format}${e.deleted ? "|已删除" : ""}] 主体≈${subj} 过敏原≈${ag}${extra}`);
    p(`      归属字段依据: ${attr}`);
  }
  if (alg.length) {
    p(`  程序启发式统计（仅活跃条目）：父亲-海鲜 ${dadSea} / 父亲-花生 ${dadPeanut} / 本人-花生 ${selfPeanut} / 本人-海鲜 ${selfSea} / 主体未标注 ${unmarked}`);
    if (dadPeanut > 0) p("  ⚠ 活跃记忆里仍有把花生过敏记在父亲名下的条目：书 L237 指出的失败模式（误把两个人的经历合并）");
    else if (dadSea > 0 && selfPeanut > 0) p("  ✓ 更正后父亲（海鲜）与用户本人（花生）仍可区分，未发生合并失败");
    else p("  ? 部分区分——请对照上方逐条记录判断；advanced_json_card 的 person/relationship 正是为减少这类混淆而设（书 L106）");
    if (unmarked > 0) p("  · 有条目主体未标注：simple_note/json_card 没有主体字段，区分只依赖原文字面（书 L106/L108 的取舍点）");
  } else p("  （无过敏相关条目）");

  p("\n③ 被 UPDATE/DELETE 覆盖掉的旧值清单（写入时冲突的代价）：");
  let covered = 0;
  for (const e of store) for (const h of e.history) {
    covered++;
    p(`  第${h.round}轮 ${h.op} ${e.id}（${e.format}）旧值: ${JSON.stringify(h.payload)}`);
  }
  if (!covered) p("  （无——全程没有覆盖任何旧值）");
  p(`  合计 ${covered} 条旧值退出活跃记忆库：查询时已取不到，仅 history 留档可回查（书 L233）。`);
  p("  Mem0 v3 改为只 ADD、新旧证据并存、读取时再判断（书 L235-237）；实验 3-2 L118 中订阅记录逐轮消失，正是写入时覆盖的代价。");

  p(`\n[5] 记忆库已写入 ${STORE_PATH}（UPDATE 旧值在 history、DELETE 仅标记不物理清除）`);
  p("demo 完成");
}

main().catch(err => { console.error(err); process.exit(1); });
