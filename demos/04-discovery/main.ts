// 04-discovery — 工具发现对比实验（chapter4.md §工具太多怎么办：层次化组织与主动工具发现）
// 模式 A：一次请求全量声明 24 个完整工具定义（对应 pi exposure:"direct"）
// 模式 B：系统提示词只放 24 行目录 + 唯一工具 select_tool，按需追加单个定义（对应 pi exposure:"deferred" + tool_search 思路）
// 机制地图：[1] 构建 24 个电商假工具（1 个任务相关 + 23 个干扰）→ [2] 模式 A 全量声明跑 agent 循环
// → [3] 模式 B 目录进系统提示词、select_tool 按需加载定义（追加进历史与 tools 尾部，前缀稳定）
// → [4] 对照 prompt_tokens 总量与节省百分比 → [5] 产物写 sandbox/（orders.jsonl、run-log.json）。
// 对照实验变量控制：两模式共用同一循环骨架与逐字一致的行为指令，唯一差别是「声明什么、系统提示词说什么」。
import { mkdirSync, appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const BASE_URL = "http://127.0.0.1:3065/v1";
const API_KEY = "123456789";
const MODEL = "sn-deepseek-v4-1-flash-1017";

// 任务与产物：订单 #123 出货是唯一任务；sandbox/orders.jsonl 是「真实执行过」的证据（每次发货追加一行），
// 「任务完成」的判定标准是发货被实际执行（order_id 含 "123"），不是模型口头宣称完成。
const TASK = "把订单 #123 标记为已发货。";
const SANDBOX = join(import.meta.dirname, "sandbox");
mkdirSync(SANDBOX, { recursive: true });

// 运行器对单进程有 240s 硬超时：全流程（含限流等待）必须在 ~225s 内诚实结束
const T0 = Date.now();
const RUN_DEADLINE_MS = 225_000;
const RESERVE_MS = 75_000; // 429 等待之后还要留给剩余请求与收尾
// 限流退避必须服从运行窗口：本地服务 429 后在响应体里声明 reset_at，demo 只做「传输层等满后重发同一请求」，
// 不伪造结果；等待可能很长，所以每次都先算「等完还来得及跑完剩余流程吗」——来不及就快速失败并报告恢复时间。
setTimeout(() => {
  console.error(`[超时] 达到单次运行 ${RUN_DEADLINE_MS / 1000}s 上限（运行器硬超时 240s），如实退出 1。服务可能仍处限流冷却，请查看此前输出的恢复时间后重跑`);
  process.exit(1);
}, RUN_DEADLINE_MS).unref?.();

// ---------- 24 个电商域假工具（每个 3-5 字段完整 JSON Schema） ----------
type FieldType = "string" | "number" | "boolean";
interface Field { name: string; type: FieldType; desc: string; required?: boolean }
interface FakeTool { name: string; description: string; fields: Field[] }
const F = (name: string, type: FieldType, desc: string, required = false): Field => ({ name, type, desc, required });
const T = (name: string, description: string, fields: Field[]): FakeTool => ({ name, description, fields });

// 假工具用「字段表」紧凑定义（F/T 两个小构造器），再统一编译成 JSON Schema——24 个工具若手写完整 schema
// 会淹没重点；字段表让「相近名称制造选择难度」的干扰项设计（mark_order_cancelled/delivered/returned、
// mark_refund_shipped、query_shipment_status……对应 L165「名称和用途相近的工具越多，模型就越容易选错」）一眼可读。
const FAKE_TOOLS: FakeTool[] = [
  T("mark_order_shipped", "将指定订单标记为已发货，登记承运方与运单号", [
    F("order_id", "string", "订单编号，例如 \"123\"", true),
    F("carrier", "string", "承运快递公司编码，例如 sf-express"),
    F("tracking_number", "string", "物流运单号"),
    F("shipped_at", "string", "发货时间，ISO 8601 格式"),
  ]),
  T("mark_order_cancelled", "取消指定订单并记录取消原因", [F("order_id","string","订单编号",true), F("reason","string","取消原因",true), F("refund_expected","boolean","是否期望退款")]),
  T("mark_order_delivered", "将指定订单标记为已签收", [F("order_id","string","订单编号",true), F("signed_by","string","签收人"), F("delivered_at","string","签收时间，ISO 8601")]),
  T("mark_order_returned", "登记指定订单的退货", [F("order_id","string","订单编号",true), F("return_reason","string","退货原因",true), F("restock","boolean","是否重新入库")]),
  T("mark_refund_shipped", "将退款退货包裹标记为已寄回仓库", [F("refund_id","string","退款单编号",true), F("carrier","string","承运快递公司"), F("tracking_number","string","退货运单号")]),
  T("query_order_status", "查询订单当前状态", [F("order_id","string","订单编号",true), F("include_history","boolean","是否包含状态流转历史")]),
  T("query_order_logistics", "查询订单物流轨迹", [F("order_id","string","订单编号",true), F("carrier","string","承运快递公司")]),
  T("list_orders", "按客户与状态列出订单", [F("customer_id","string","客户编号"), F("status","string","订单状态过滤"), F("limit","number","返回条数上限")]),
  T("get_order_detail", "读取订单完整明细", [F("order_id","string","订单编号",true), F("include_items","boolean","是否包含商品行")]),
  T("update_order_address", "修改订单收货地址", [F("order_id","string","订单编号",true), F("province","string","省份",true), F("city","string","城市",true), F("street","string","街道门牌",true)]),
  T("add_order_note", "为订单追加备注", [F("order_id","string","订单编号",true), F("note","string","备注内容",true), F("internal","boolean","是否仅内部可见")]),
  T("create_shipment_label", "为订单生成快递面单", [F("order_id","string","订单编号",true), F("carrier","string","承运快递公司",true), F("package_count","number","包裹数量")]),
  T("query_shipment_status", "按运单号查询包裹状态", [F("tracking_number","string","运单号",true), F("carrier","string","承运快递公司")]),
  T("refund_order", "对订单发起退款", [F("order_id","string","订单编号",true), F("amount","number","退款金额",true), F("reason","string","退款原因",true)]),
  T("approve_refund", "审批一笔退款单", [F("refund_id","string","退款单编号",true), F("approver","string","审批人",true), F("comment","string","审批意见")]),
  T("list_coupons", "列出营销活动下的优惠券", [F("campaign_id","string","活动编号"), F("active_only","boolean","仅未过期"), F("limit","number","返回条数上限")]),
  T("create_coupon", "创建一张优惠券", [F("name","string","券名",true), F("discount_percent","number","折扣百分比",true), F("valid_days","number","有效天数")]),
  T("apply_coupon_code", "对订单使用优惠码", [F("order_id","string","订单编号",true), F("coupon_code","string","优惠码",true)]),
  T("search_products", "按关键词搜索商品", [F("keyword","string","关键词",true), F("category","string","类目过滤"), F("limit","number","返回条数上限")]),
  T("get_product_detail", "读取商品详情", [F("product_id","string","商品编号",true), F("include_reviews","boolean","是否包含评价")]),
  T("update_product_stock", "调整商品库存", [F("product_id","string","商品编号",true), F("warehouse","string","仓库编号",true), F("delta","number","库存增减量",true)]),
  T("weather_query", "查询城市天气（与本任务无关的干扰工具）", [F("city","string","城市名",true), F("date","string","日期，YYYY-MM-DD"), F("units","string","单位制，metric 或 imperial")]),
  T("translate_text", "翻译文本（与本任务无关的干扰工具）", [F("text","string","原文",true), F("target_lang","string","目标语言",true), F("style","string","译文风格")]),
  T("send_customer_message", "向客户发送站内信或短信", [F("customer_id","string","客户编号",true), F("channel","string","发送渠道：inbox 或 sms",true), F("body","string","消息正文",true)]),
];

// 字段表 → JSON Schema：required 由字段标记导出，additionalProperties:false 收紧入参形状——
// 「结构化工具调用用 JSON Schema 描述输入」的最小实现（chapter4.md:63）。
function jsonSchema(t: FakeTool) {
  const properties: Record<string, object> = {};
  for (const f of t.fields) properties[f.name] = { type: f.type, description: f.desc };
  return { type: "object", properties, required: t.fields.filter((f) => f.required).map((f) => f.name), additionalProperties: false };
}
// toOpenAI 包一层 OpenAI 的 function 格式：{type:"function", function:{name, description, parameters}}——
// 协议外壳与 schema 内容分离，24 个工具与 select_tool 走同一条序列化路径。
function toOpenAI(t: FakeTool) {
  return { type: "function", function: { name: t.name, description: t.description, parameters: jsonSchema(t) } };
}
// 渐进式披露第一步（L239）：目录只含「名称 — 一句话描述」。目录与完整定义的体量差
// （794 vs 8163 字节，约 10.3 倍）是模式 B 省 token 的物理来源，也是按需加载机制的交换比。
const CATALOG = FAKE_TOOLS.map((t) => `- ${t.name} — ${t.description}`).join("\n"); // 渐进式披露第一步：简介（L239）
// select_tool 是 pi tool_search 的退化版（tool.ts:306-320 的 searchAndLoad 做 BM25 检索，这里由模型按目录逐字点名）：
// 不做检索，回避「检索质量」这个混杂变量——对照实验只隔离「加载方式」一个变量（L188 的检索取舍归笔记）。
const SELECT_TOOL: FakeTool = T("select_tool", "从可用工具目录中选择任务所需工具；选中后其完整定义将作为消息加入对话，之后才能调用它", [F("name", "string", "目录中的工具名称，逐字一致", true)]);

// ---------- LLM 与消息 ----------
// 消息数组即上下文：system（系统提示词）/ user（任务）/ assistant（模型回复）/ tool（工具结果）四角色轮转；
// 模式 B 的机制全部发生在「往这个数组追加什么」上——定义追加进历史而不是改写 system，前缀才稳定。
interface ChatMessage { role: "system" | "user" | "assistant" | "tool"; content: string | null; tool_calls?: any[]; tool_call_id?: string }

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
// 等待统计的口径：次数与毫秒数如实计入运行时长并汇总打印，绝不混进 token 统计。
let waitCount = 0, waitTotalMs = 0; // 限流等待统计（如实计入运行时长并打印）

// 请求函数：把 429 当作一等公民处理——本地服务有路由限流（routing_cooldown），服务端在响应体声明 reset_at，
// demo 解析后等到恢复点再重发**同一请求**（传输层重试，非结果回退，README 已声明该行为）。
// 网络层瞬时失败退避重试 2 次；429 重试 6 次、每次先核对运行窗口；缺 usage.prompt_tokens 立即报错（规格：不猜数）。
async function chat(messages: ChatMessage[], tools: FakeTool[]): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(`${BASE_URL}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY}` },
        body: JSON.stringify({ model: MODEL, messages, tools: tools.map(toOpenAI) }),
        signal: AbortSignal.timeout(90_000),
      });
    } catch (e) { // 网络层瞬时失败：短暂退避重试，仍失败则如实抛出
      if (attempt >= 2) throw e;
      console.log(`    [网络] 请求失败（${e instanceof Error ? e.message : e}），5s 后重试`);
      await sleep(5000);
      continue;
    }
    const bodyText = res.ok ? "" : await res.text();
    if (res.status === 429 && attempt < 6) { // 限流：等到服务端声明的 reset_at 再重发同一请求（传输层重试，非结果回退）
      const m = bodyText.match(/"reset_at":(\d+)/);
      // 服务端在 429 响应体声明 reset_at；解析不到才退回递增估计值——优先相信服务端的时钟。
      const resetAt = m ? Number(m[1]) : Date.now() + 20_000 * (attempt + 1);
      const waitMs = Math.max(1000, resetAt + 2000 - Date.now());
      if (Date.now() + waitMs + RESERVE_MS > T0 + RUN_DEADLINE_MS) { // 恢复点超出运行窗口：几秒内快速如实失败，不空耗到被运行器杀掉
        throw new Error(`429 冷却至 ${new Date(resetAt).toLocaleTimeString()}（约 ${Math.ceil(waitMs / 1000)}s），超出单次运行窗口 ${(RUN_DEADLINE_MS / 1000) | 0}s（运行器硬超时 240s），无法在窗口内完成；请在该时间后重跑`);
      }
      // 统计口径：本次等待计入次数与时长；token 统计不受影响——这条请求没有成功响应。
      waitCount++; waitTotalMs += waitMs;
      console.log(`    [限流] HTTP 429 routing_cooldown，等待 ${Math.ceil(waitMs / 1000)}s 至服务端 reset_at=${new Date(resetAt).toLocaleTimeString()} 后重试（第 ${waitCount} 次）`);
      await sleep(waitMs);
      continue;
    }
    // 其余非 2xx 一律视为环境故障抛出：对比实验的数据必须来自真实请求，不做结果层面的降级。
    if (!res.ok) throw new Error(`LLM HTTP ${res.status}：${bodyText.slice(0, 200)}`);
    const data: any = await res.json();
    // usage.prompt_tokens 是本实验的主指标（两模式的 tokens 总量与节省百分比），缺它说明服务不符合
    // 实验前提——按规格立即报错退出，而不是记 0 继续跑出假对照。
    if (typeof data?.usage?.prompt_tokens !== "number") throw new Error("响应缺 usage.prompt_tokens，按规格立即报错退出（不猜数）");
    return data;
  }
}

// argsOf 容错解析模型参数（坏 JSON 记空对象返回）；indent 给多行定义文本统一缩进，方便日志阅读。
function argsOf(call: any): Record<string, unknown> {
  try { return JSON.parse(call.function?.arguments ?? "{}"); } catch { return {}; }
}
const indent = (s: string) => s.split("\n").map((l) => "      " + l).join("\n");

// 工具执行是模拟的，但副作用是真的：mark_order_shipped 真写 sandbox/orders.jsonl 一行 JSON——
// 用「可检查的产物」而非模型自述来锚定「任务完成」（对应 chapter4.md「测试+任务清单判断完成度」的思路）。
function executeFakeTool(call: any): string {
  const name = String(call.function?.name ?? "");
  const args = argsOf(call);
  console.log(`    ↳ 先打印后执行：${name}(${JSON.stringify(args)})`);
  if (name === "mark_order_shipped") {
    appendFileSync(join(SANDBOX, "orders.jsonl"), JSON.stringify({ order_id: args.order_id, state: "shipped", carrier: args.carrier ?? null, tracking_number: args.tracking_number ?? null, at: new Date().toISOString() }) + "\n");
    return JSON.stringify({ status: "ok", order_id: args.order_id, state: "shipped" });
  }
  return JSON.stringify({ status: "ok", simulated: true, tool: name, args });
}

// ---------- 两种模式共用同一 agent 循环骨架 ----------
interface ModeResult {
  label: "A" | "B"; rounds: number; promptTokens: number; completionTokens: number;
  completed: boolean; systemPrefixStable: boolean; loadedDefs: string[]; notes: string[];
}

// ---------- 两种模式共用同一 agent 循环骨架 ----------
// 这是对照实验的实验组设计：模式 A 把 24 个完整定义全量放进请求 tools（pi exposure:"direct"，
// mcp-servers.ts:61 四模式之一）；模式 B 只声明 select_tool、系统提示词放目录（对应 exposure:"deferred"
// ——工具经 tool_search 加载后才声明给模型，extensions/mcp/index.ts:9-14）。
async function runMode(label: "A" | "B"): Promise<ModeResult> {
  // 行为指令在两种模式间逐字一致（控制变量：避免把"先查询确认"的探索行为混入对比，参照 chapter4.md L229 对混杂变量的讨论）
  const ACT = "直接执行用户要求的操作（不要先查询订单状态，也不要向用户求确认），完成后用一句话向用户确认结果。";
  const systemA = `你是电商客服 Agent。${ACT}`;
  const systemB = `你是电商客服 Agent。当前唯一可调用的工具是 select_tool：先阅读下方目录，选出完成任务所需的工具并调用 select_tool；选中后该工具的完整定义会作为消息追加进对话，之后才能调用它。${ACT}\n\n可用工具目录（渐进式披露第一步：仅名称与简介）：\n${CATALOG}`;
  const system = label === "A" ? systemA : systemB;
  const declared: FakeTool[] = label === "A" ? [...FAKE_TOOLS] : [SELECT_TOOL];
  // 两种模式的初始消息形状相同（system + user），差别只在 system 内容与 declared 集合——
  // 消息位置也逐字一致，排除 L229 讨论的「连指令、消息位置都不同就说不清差异来自哪个变量」的混杂。
  const messages: ChatMessage[] = [{ role: "system", content: system }, { role: "user", content: TASK }];
  // B 的轮数上限更高（8 vs 6）：多出的预算给「select_tool → 真调用」的额外一跳——
  // 这正是 L188 权衡的延迟代价：按需加载省 token，但可能多一轮请求。
  const maxRounds = label === "A" ? 6 : 8;
  // ModeResult 收齐判定所需的一切：轮数/tokens/完成标志/系统前缀稳定性/追加定义清单/备注。
  const result: ModeResult = { label, rounds: 0, promptTokens: 0, completionTokens: 0, completed: false, systemPrefixStable: true, loadedDefs: [], notes: [] };
  // selectDone 只用于关闭 B 的兜底提示；nudged 保证兜底最多发一次——不无限纠缠模型。
  let selectDone = false, nudged = false;

  for (let i = 0; i < maxRounds; i++) {
    if (messages[0].content !== system) result.systemPrefixStable = false; // 系统提示词逐字节稳定（L207）
    // declared 是本模式当前声明的工具集：A 固定 24 个；B 从 select_tool 起、命中后尾部追加——
    // 它直接决定每次请求序列化出的 tools 前缀（前缀稳定的观察点之一）。
    const data = await chat(messages, declared);
    result.rounds++;
    // 只累加成功请求的 usage：限流等待期间没有成功响应，不产生任何 token 计入。
    result.promptTokens += data.usage.prompt_tokens;
    result.completionTokens += data.usage.completion_tokens ?? 0;
    const msg = data.choices?.[0]?.message ?? {};
    const calls: any[] = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    const tag = `${label}-轮${result.rounds}`;
    const summary = calls.length ? calls.map((c) => `${c.function?.name}(${c.function?.arguments})`).join("、") : `文本："${String(msg.content ?? "").slice(0, 60)}"`;
    console.log(`    [${tag}] prompt_tokens=${data.usage.prompt_tokens}（累计=${result.promptTokens}）输出=${summary}`);

    if (calls.length === 0) {
      // B 的兜底只重试一次、只提示不代劳：「模型没选工具」如实记进 notes——
      // 若在此代为选择，两种模式的对比就混入了 Harness 干预（L229 的实验设计原则）。
      if (label === "B" && !selectDone) { // 兜底：第一轮未输出 select_tool，重试一次
        if (!nudged) {
          nudged = true;
          messages.push({ role: "assistant", content: String(msg.content ?? "") });
          messages.push({ role: "user", content: "请用 select_tool 从目录中选择任务所需工具，不要直接回答。" });
          result.notes.push(`轮${result.rounds} 未用 select_tool，按兜底重试一次`);
          continue;
        }
        result.notes.push(`轮${result.rounds} 兜底重试仍未用 select_tool，记为完成=false`);
        break;
      }
      break; // 结束语
    }

    // 先把 assistant 消息（含 tool_calls）原样入史，再逐个回填 tool 结果——
    // tool_call_id 的问与答配对靠这个顺序维持，与 04-tool-pipe 的循环同构。
    messages.push({ role: "assistant", content: msg.content ?? null, tool_calls: calls });
    for (const call of calls) {
      const name = String(call.function?.name ?? "");
      const callId = String(call.id ?? `call_${label}_${result.rounds}`);
      // 按需加载的核心分支（渐进式披露第二步，L239）：命中目录 → 完整定义以 tool 消息**追加**进历史（不推进历史前部），
      // 同时 tools 数组**尾部**追加——两者都只增不改（L207-211），系统提示词与既有定义的序列化前缀保持逐字节稳定，
      // KV Cache 才能复用到首个变化位置；工业实现由 provider 原语承担注入（tool_search/tool_reference，L211），
      // demo 用「追加 tool 消息 + tools 尾部追加」模拟，机制同构（README「定义注入方式」条）。
      if (name === "select_tool") {
        const want = String(argsOf(call).name ?? "");
        // 逐字匹配目录名；找不到就回 tool 结果让模型重选——选择错误留在对话里，不改判不代劳。
        const found = FAKE_TOOLS.find((t) => t.name === want);
        if (!found) {
          messages.push({ role: "tool", tool_call_id: callId, content: `目录中没有工具「${want}」，请从目录逐字选择后再调用 select_tool。` });
        } else if (!declared.some((t) => t.name === found.name)) {
          declared.push(found); // 新定义追加到请求尾部，保留已有定义位置（L207-211）
          const defText = `已加载工具 ${found.name} 的完整定义（追加进对话历史，不改系统提示词）：\n${JSON.stringify(toOpenAI(found), null, 2)}`;
          result.loadedDefs.push(found.name);
          console.log(`    [${tag}] 追加消息携带完整定义 ↓\n${indent(defText)}`);
          messages.push({ role: "tool", tool_call_id: callId, content: defText });
        } else {
          messages.push({ role: "tool", tool_call_id: callId, content: `${found.name} 的完整定义已在对话中，可直接调用。` });
        }
        selectDone = true;
        continue;
      }
      // 未加载就想调用：不静默执行也不报协议错，而是回一条「先 select」的 tool 结果——
      // 让模型在对话内学到「目录 → 选择 → 调用」的流程纪律，这正是 deferred 模式的运行方式。
      if (!declared.some((t) => t.name === name)) { // B 中未加载就想调用
        messages.push({ role: "tool", tool_call_id: callId, content: `工具 ${name} 尚未加载，请先调用 select_tool 加载它的完整定义。` });
        continue;
      }
      const out = executeFakeTool(call);
      messages.push({ role: "tool", tool_call_id: callId, content: out });
      if (name === "mark_order_shipped" && String(argsOf(call).order_id ?? "").includes("123")) result.completed = true;
    }
  }
  // 触顶未完成也如实返回：notes 记一句，[4] 的判定行会打出 ✗——不硬凑成功。
  if (result.rounds >= maxRounds && !result.completed) result.notes.push(`达到轮数上限 ${maxRounds}`);
  return result;
}

// ---------- 主流程 ----------
// 输出分段编号 [1]-[5] 与 README「会得到什么结果」逐条对应；每段先打印再执行，输出即实验记录。
async function main() {
  console.log("[1] 构建 24 个电商域假工具：mark_order_shipped 是唯一任务相关者，其余 23 个为干扰项（含 mark_order_cancelled / mark_refund_shipped / query_shipment_status 等相近名称制造选择难度）");
  // 体量对比先打印：完整定义 vs 目录的字节差是后面节省百分比的物理来源；目录在 B 的每一轮
  // 都重复计入 prompt_tokens（轮 2、轮 3 各多付目录对应的 token）——按需加载不是免费的（README「轮数差」条）。
  const defBytes = FAKE_TOOLS.reduce((n, t) => n + JSON.stringify(toOpenAI(t)).length, 0);
  console.log(`    任务：${TASK}；完整定义序列化 ${defBytes} 字节 vs 目录 ${CATALOG.length} 字节（约 ${(defBytes / CATALOG.length).toFixed(1)} 倍）`);

  // 跑序：先 A 后 B，两次都从零消息开始——模式间不共享任何历史，保证对照独立。
  console.log("[2] 模式 A：一次请求全量声明 24 个完整定义（pi exposure:\"direct\"）");
  const a = await runMode("A");

  console.log("[3] 模式 B：系统提示词只放 24 行目录，唯一可用工具 select_tool（pi exposure:\"deferred\" + tool_search 思路）");
  const b = await runMode("B");
  console.log(`    系统提示词在 B 全部 ${b.rounds} 轮逐字节不变=${b.systemPrefixStable}；B 追加载入的定义：${b.loadedDefs.join("、") || "无"}（chapter4.md L207-211）`);

  console.log("[4] 对照结果");
  // 节省百分比 (A-B)/A 是主指标，与书中 Cursor A/B 的 46.9%（L171）同量级对照；
  // 同时打印轮数差——token 的省是用多一轮请求的延迟换的，两个数要一起读（L188 权衡）。
  const pct = a.promptTokens > 0 ? ((a.promptTokens - b.promptTokens) / a.promptTokens) * 100 : 0;
  // 完成判定用同一把尺：目标工具被实际调用且参数 order_id 含 "123"——两种模式同标准，对照才成立。
  const mark = (r: ModeResult) => (r.completed ? "✓（mark_order_shipped 被实际调用且 order_id 含 \"123\"）" : "✗");
  console.log(`    模式 A（全量声明）   ：请求轮数=${a.rounds}  prompt_tokens 总量=${a.promptTokens}  completion_tokens=${a.completionTokens}  任务完成=${mark(a)}${a.notes.length ? `  备注：${a.notes.join("；")}` : ""}`);
  console.log(`    模式 B（目录按需加载）：请求轮数=${b.rounds}  prompt_tokens 总量=${b.promptTokens}  completion_tokens=${b.completionTokens}  任务完成=${mark(b)}${b.notes.length ? `  备注：${b.notes.join("；")}` : ""}`);
  console.log(`    节省百分比 (A-B)/A = ${pct.toFixed(1)}%（B 比 A 少 ${a.promptTokens - b.promptTokens} prompt_tokens，多 ${b.rounds - a.rounds} 轮请求）`);
  if (waitCount > 0) console.log(`    [限流] 本次运行共触发 ${waitCount} 次限流等待重试，累计等待 ${Math.round(waitTotalMs / 1000)}s（不影响统计口径：prompt_tokens 只计成功请求）`);

  console.log("[5] 运行日志与发货记录写入 demo 目录 sandbox/ 下");
  // 产物落盘供重跑对比：run-log.json 记两种模式的轮数/tokens/完成标志/追加定义清单与限流等待统计；
  // 限流等待只计入时长、不计入 tokens（prompt_tokens 只累加成功请求，README「等待期间不计入任何 token 统计」）。
  writeFileSync(join(SANDBOX, "run-log.json"), JSON.stringify({ model: MODEL, task: TASK, modeA: { rounds: a.rounds, promptTokens: a.promptTokens, completed: a.completed }, modeB: { rounds: b.rounds, promptTokens: b.promptTokens, completed: b.completed, loadedDefs: b.loadedDefs }, savingsPercent: Number(pct.toFixed(1)), rateLimitWaits: waitCount, waitedMs: waitTotalMs, at: new Date().toISOString() }, null, 2));
  console.log("demo 完成");
}

main().catch((err: unknown) => {
  console.error(`[错误] 本地 LLM 服务不可用或响应异常，demo 无法运行（规格约定：无 LLM 回退）：${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
