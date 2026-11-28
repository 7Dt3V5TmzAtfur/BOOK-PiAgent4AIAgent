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

// ---------- 机制地图 ----------
// ① 四种存储格式 = 信息密度与提取/维护成本的四档权衡（书 chapter3.md:100-108）；
// ② 每轮把"当前记忆库 + 新消息"交给 LLM，由它输出 ADD/UPDATE/DELETE/NOOP——冲突判断发生在写入时（书 chapter3.md:229-233）；
// ③ UPDATE 旧值整体入 history、DELETE 仅标记：旧证据即刻退出活跃库，这是写入时方案的代价（书 chapter3.md:233、实验 3-2 :116-118）；
// ④ 观察区用程序启发式检测"两人经历被合并"的失败模式（书 chapter3.md:237），并给出 Mem0 v3 读取时方案的对照。

const BASE_URL = "http://127.0.0.1:3065/v1";
const API_KEY = "123456789";
const MODEL = "sn-deepseek-v4-1-flash-1017";

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// 端点三行常量放在文件顶部：换本地网关只改这里。sandbox/ 是本 demo 唯一的写入口，
// 记忆库落盘成 JSON 便于运行后人工查看 history 与删除标记；不写 demo 目录之外的任何路径。
const SANDBOX = join(import.meta.dirname, "sandbox");
const STORE_PATH = join(SANDBOX, "memory.json");
const p = (s = "") => console.log(s);

// ---------- 类型：书 L100-106 四种存储格式 ----------
// 四档格式的取舍（书 chapter3.md:100-108）：simple_note 单键单值、按稳定键定位 O(1)，但拆分过细会丢失关系；
// enhanced_note 整段保留事实与背景，更新时却要找齐相关段落、防新旧并存；json_card 类别-键值对适合局部更新；
// advanced_json_card 再加 person/relationship/backstory/timestamp——"张医生是牙医还是你父亲的心脏科医生"
// 这类主体混淆靠这四个字段消解（书 chapter3.md:106）。
const FORMATS = ["simple_note", "enhanced_note", "json_card", "advanced_json_card"] as const;
type Format = (typeof FORMATS)[number];
type Payload =
  | { key: string; text: string }                                          // simple_note：单条简短事实
  | { paragraph: string }                                                  // enhanced_note：整段事实+背景
  | { category: string; subcategory: string; key: string; value: string }  // json_card：类别-子类别-键值对
  | { category: string; key: string; value: string; backstory: string;     // advanced_json_card：
      person: string; relationship: string; timestamp: string };           //   +来源背景/主体/关系/时间戳
// history 是 Mem0 v2"保存更新依据，以便发现错误后回查"的最小实现（书 chapter3.md:233）；
// 关键边界：它只留档、不参与查询——这正是"写入时解决冲突"与"读取时再判断"（v3）的分界线。
interface HistoryItem { round: number; op: "UPDATE" | "DELETE"; payload: Payload } // 被覆盖的旧值（书 L233）
interface MemoryEntry { id: string; format: Format; payload: Payload; history: HistoryItem[]; deleted: boolean; updatedAt: string }
type Store = MemoryEntry[];
// MemOp 是写入时冲突解决的操作面（书 chapter3.md:229-233）：模型每轮对比新事实与已有记忆后输出其中一种；
// reason 仅用于 NOOP 说明"这轮为什么不写"，教学时便于核对模型的提取判断是否合理。
interface MemOp { op: "ADD" | "UPDATE" | "DELETE" | "NOOP"; format?: Format; targetId?: string; payload?: Payload; reason?: string }

// ---------- 固定系统提示词（规则对齐书 L41 选择性提取 + L108 格式路由 + L233 操作集） ----------
// 提示词把三条书规则固化成可执行判据：①选择性提取——"搜索返回了三个选项"这类一次性信息不进记忆库（书 chapter3.md:41）；
// ②操作判据——冲突才 UPDATE、作废才 DELETE、无冲突才 ADD，"该不该覆盖旧值"被显式交给模型在写入时裁决（书 chapter3.md:229-233）；
// ③格式路由——人物关系/需背景的事实走 advanced_json_card，单值事实走 simple_note（书 chapter3.md:108）。
// 输出限定为裸 JSON 数组：解析与审计需要稳定协议；但规则写进提示词不保证被遵守（README 记录过全部条目路由成 simple_note 的运行）。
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
// 脚本刻意覆盖四类写入场景：t1 无冲突 ADD（建立基线）；t2 矛盾信息触发 UPDATE（北京→上海）；
// t3 新偏好 ADD；t4 引入第三方主体（父亲），考 advanced_json_card 的 person/relationship 是否被用上；
// t5 一句话里同时更正过敏原并交换主体——书 chapter3.md:237 的失败模式诱饵（误把两个人的经历合并）。
const TURNS = [
  "我住在北京，订机票喜欢靠窗座位",
  "我搬到上海了",
  "以后家庭出行都先问我",
  "我爸对花生过敏，订餐时要注意",
  "上次说的花生过敏其实是我自己新查出来的，我爸是海鲜过敏",
];

// ---------- 文件记忆库 memory.json ----------
// 读写对称地走同一份 JSON 文件；main() 里每次先 saveStore([]) 清库——教学演示要保证"从空库起步、可复现"。
// loadStore 保留读路径，是为了让读者运行后直接打开 memory.json 对照 history 与 deleted 标记的结构。
function loadStore(): Store {
  try { return JSON.parse(readFileSync(STORE_PATH, "utf8")) as Store } catch { return [] }
}
function saveStore(store: Store): void {
  writeFileSync(STORE_PATH, JSON.stringify(store, null, 2) + "\n");
}

// ---------- LLM 调用（非流式；流式增量里的 reasoning_content 不参与解析） ----------
// temperature=0 压低采样随机性，让同一脚本的操作序列尽量可复现（但提示词约束不等于被遵守，运行间仍有波动）。
// 本 demo 无确定性回退：写入时冲突解决的核心判断就是模型判断，没有可替代的确定性版本——LLM 不可用即失败退出。
// 这与 03-rag 系列"检索可离线、生成可回退"的结构不同——各自的回退策略由各自验证的机制决定（规格约定，见 README）。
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
// 三层防御式解析：先剥 markdown 代码围栏，再截取首个 [ 到末个 ] 的区间，最后逐条校验 op 枚举与 ADD 的 payload 完整性。
// 设计取向是"教学流程不中断"：模型偶发输出非法 JSON 时按 NOOP 走完 5 轮并打印原文，而不是让整场演示崩掉；
// 单条不合格直接 continue（而非整体拒绝），保证一条坏操作不拖累同批其余合法操作。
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
// lifecycle 是纯教学观测设施（每条目的创建/更新/删除轮次，供时间线打印），不参与记忆语义；
// nextId 自增发号——模型给出的 targetId 只有命中这里发出的 id 才会被执行，防止模型指鹿为马。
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
  // 先取旧值整体入档、再覆盖：UPDATE/DELETE 共用这一步（书 chapter3.md:233"保存更新依据"）。
  // 旧值留档使 [4]③ 能把"被覆盖旧值"完整列出来——写入时方案里这些旧证据已退出活跃库，仅 history 可回查。
  e.history.push({ round, op: o.op, payload: e.payload }); // 旧值留档（书 L233 "保存更新依据"）
  const lc = lifecycle.get(e.id);
  if (o.op === "UPDATE") {
    // UPDATE 允许连格式一起换（如 simple_note 升级为 advanced_json_card）：字段更全的格式承载更完整的主体/来源信息。
    if (o.format && FORMATS.includes(o.format)) e.format = o.format;
    e.payload = o.payload as Payload;
    e.updatedAt = now();
    lc?.updates.push(round);
    return `~${e.id} UPDATE(${e.format})`;
  }
  // DELETE 同样先入 history（上方公共步骤）再软删除：被作废的事实仍可回查，
  // 观察区才能把"删除@第几轮"画进生命周期时间线；物理清除会让旧证据彻底蒸发。
  e.deleted = true;
  e.updatedAt = now();
  if (lc) lc.deletedRound = round;
  return `×${e.id} DELETE`;
}

// ---------- 打印辅助 ----------
// fmtCounts 只统计活跃条目并分格式计数：读者用它核对"格式分布是否随轮次合理演变"，即路由规则有没有被遵守。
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

// ---------- 主流程：跑 5 轮 → 演变时间线 → 三段冲突观察 ----------
// main 的结构就是本 demo 的论证结构：先复现操作集（[1][2]），再展开演变过程（[3]），
// 最后用三份确定性证据评估写入时方案——收益（①）、失败模式（②）、代价（③），全部由程序判定、不依赖模型自评。
async function main(): Promise<void> {
  mkdirSync(SANDBOX, { recursive: true });
  saveStore([]); // 每次运行从空库开始，保证可复现（loadStore 演示了读路径）
  p(`[1] 记忆库已初始化（空库起步，每次运行重置）：sandbox/memory.json`);
  p(`[2] 运行 5 轮脚本对话，每轮一次 LLM 调用（模型 ${MODEL}）\n`);
  const store: Store = [];
  const roundDiffs: string[] = [];

  // 每轮的 user content = 当前活跃记忆库快照 + 新消息——这就是"写入时冲突解决"的实现方式：
  // 模型必须先看到已有记忆，才能判断新事实该 ADD 还是 UPDATE/DELETE（对应书 chapter3.md:229-233 的"检索相近的已有记忆"）。
  // 快照只含活跃条目（已滤掉 deleted）并精简到 {id,format,payload}：给模型的上下文要小而准，id 是模型回指 targetId 的依据。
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
    // 解析失败 → 按 NOOP 继续（README 约定的行为）：轮次流程可完整观察，非法原文截断打印供排查。
    const parsed = parseOps(raw);
    if (!parsed) {
      p(`  → ⚠ LLM 返回非法 JSON，按 NOOP 继续走完流程。原文：\n  ${raw.trim().slice(0, 600) || "（空）"}`);
      roundDiffs.push(`第${r}轮: NOOP（非法 JSON）`);
    } else {
      const list: MemOp[] = parsed.ops.length ? parsed.ops : [{ op: "NOOP", reason: "模型返回空数组" }];
      p(`  → 操作列表（${list.length} 条）：`);
      const parts: string[] = [];
      // applyOp 返回的 diff（+m1/~m1/×m1/⚠）让"模型说了什么"与"库变成了什么"逐条对齐，
      // 这是逐轮 diff 的原始素材，[3] 的演变时间线由此拼出。
      list.forEach((o, i) => {
        const diff = applyOp(store, o, r);
        const what = o.payload ? JSON.stringify(o.payload) : (o.reason ?? "");
        p(`    ${i + 1}. ${o.op}${o.format ? ` ${o.format}` : ""}${o.targetId ? ` → ${o.targetId}` : ""}${what ? `  ${what}` : ""}  ⇒ ${diff}`);
        parts.push(diff);
      });
      roundDiffs.push(`第${r}轮: ${parts.join("  ")}`);
    }
    // 每轮落盘一次：运行中途打开 memory.json 能看到半程状态，结束后文件里就是终态 + 全部 history。
    saveStore(store);
    p(`  → 应用后记忆库：${fmtCounts(store)}`);
    listStore(store);
    p();
  }

  // ---------- 演变时间线 ----------
  // 逐轮 diff 与条目生命周期把"记忆库如何一步步变成现在这样"展开成时间轴——
  // 写入时方案必须靠这样的额外观测设施才能回看演变；追加式方案（v3）里日志本身就是时间轴。
  p("[3] 演变时间线（逐轮 store diff）");
  for (const d of roundDiffs) p(`  ${d}`);
  p("  条目生命周期：");
  for (const [id, lc] of lifecycle) {
    const path = [`创建@第${lc.created}轮`, ...lc.updates.map(u => `更新@第${u}轮`), lc.deletedRound ? `删除@第${lc.deletedRound}轮` : "现存"].join(" → ");
    p(`    ${id}: ${path}`);
  }

  // ---------- 冲突观察 ----------
  // 观察区把写入时方案的收益与代价各摆一份证据，全部由确定性程序判定、不依赖模型自评。
  p("\n[4] 冲突观察");
  // ① 收益面：矛盾信息被 UPDATE 正确覆盖后，活跃库只留现值、查询侧无需再仲裁（书 chapter3.md:233 的收益）。
  //   若全程无 UPDATE，说明冲突解决根本没发生，旧值是否残留要看逐轮记录。
  p("\n① 居住地（北京→上海）的 UPDATE 轨迹（旧值 → 现值）：");
  // 关键词粗滤定位居住地条目；一条都没找到，本身就说明选择性提取把该记的事实滤掉了（提取失败的信号）。
  const res = store.filter(e => /北京|上海|居住|搬家|城市|city/i.test(JSON.stringify(e.payload)));
  if (!res.length) p("  （未找到居住地相关条目——这本身就是一次提取失败）");
  for (const e of res)
    p(`  [${e.id}|${e.format}${e.deleted ? "|已删除" : ""}] ${[...e.history.map(h => JSON.stringify(h.payload)), JSON.stringify(e.payload)].join(" → ")}`);
  if (!roundDiffs.some(d => d.includes("UPDATE")))
    p("  ⚠ 全程未发生 UPDATE：写入时冲突解决没有发生，旧值是否残留请看上方逐条记录。");

  // ② 失败模式检测：t5 一句话更正两人两条过敏记录，看活跃库是否仍能区分主体（书 chapter3.md:237）。
  //   advanced_json_card 的 person/relationship 正是为减少这类混淆而设（书 chapter3.md:106）；
  //   simple_note/json_card 没有主体字段，只能靠原文字面区分——这是格式路由取舍的观察点。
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

  // ③ 代价面：每一条 UPDATE/DELETE 都让旧值立刻退出活跃记忆库（实验 3-2 :118 里订阅记录逐轮消失即此机理）。
  p("\n③ 被 UPDATE/DELETE 覆盖掉的旧值清单（写入时冲突的代价）：");
  // 遍历全部条目的 history（含已删除条目）：被覆盖旧值的完整 payload 原样打印、不截断——
  // 读者能逐字段看到"覆盖前的世界"，这正是与 v3 追加式"新旧证据并存"（书 chapter3.md:235-237）对照的直观素材。
  let covered = 0;
  for (const e of store) for (const h of e.history) {
    covered++;
    p(`  第${h.round}轮 ${h.op} ${e.id}（${e.format}）旧值: ${JSON.stringify(h.payload)}`);
  }
  if (!covered) p("  （无——全程没有覆盖任何旧值）");
  p(`  合计 ${covered} 条旧值退出活跃记忆库：查询时已取不到，仅 history 留档可回查（书 L233）。`);
  p("  Mem0 v3 改为只 ADD、新旧证据并存、读取时再判断（书 L235-237）；实验 3-2 L118 中订阅记录逐轮消失，正是写入时覆盖的代价。");

  // Pi 对照：Pi 没有用户记忆系统，也不做逐条事实的 ADD/UPDATE——它把 AGENTS.md 类上下文文件"整体注入"
  // （pi/packages/coding-agent/src/core/resource-loader.ts:214-233 loadContextFileFromDir 按固定文件名候选整读一个文件；
  //  :269-303 loadProjectContextFiles 从全局目录到 cwd 逐级收集后原样返回全部内容），冲突处理只有去重与 worktree 遮蔽。
  // 差异本质：本 demo 处理可字段级更新的原子事实，Pi 处理人可审阅、可撤回的整篇文档（书 chapter3.md:544 文件系统范式）。
  p(`\n[5] 记忆库已写入 ${STORE_PATH}（UPDATE 旧值在 history、DELETE 仅标记不物理清除）`);
  p("demo 完成");
}

main().catch(err => { console.error(err); process.exit(1); });
