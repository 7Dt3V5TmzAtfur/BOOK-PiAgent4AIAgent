// 01-loop —— 用真实 LLM 跑通 ReAct 核心循环（第 1 章 demo）
//
// 对应书 ai-agent-book/book/chapter1.md：
//   L120/L208  tool_call_id 将工具返回值与调用请求关联起来
//   L198       ReAct：推理与行动交替，根据观测调整计划
//   L204       每轮上下文 = 相对稳定的前缀 + 累积的消息历史
//   L210-227   运行循环伪代码（本文件 for 循环逐行对应，注释标出对应行号）
//   L223       相互独立的调用可并行执行
//
// 单文件、零依赖；erasable TS，node main.ts 直接运行（Node >= 23.6）。
//
// 机制地图（按 [1]-[4] 顺序读码）：
//   [1] 常量与消息类型：API 视角的五类信息（system/tools/user/assistant/tool）在此定型（chapter1.md:166-172）
//   [2] 工具定义 + 假数据工具：与系统提示词一起构成"稳定前缀"；执行侧是本地查表，无真实环境效应
//   [3] chat()：最小客户端——每轮都把"稳定前缀 + 全量历史"整体重发（chapter1.md:174）
//   [4] main()：for 循环逐行对应书 L213-227 伪代码——组装 → 请求 → 回填决策 → 执行回填观测 → 停止判断

const BASE_URL = process.env.AGENT_LLM_BASE_URL ?? "http://127.0.0.1:3065/v1";
const API_KEY = process.env.AGENT_LLM_API_KEY ?? "123456789";
const MODEL = process.env.AGENT_LLM_MODEL ?? "sn-deepseek-v4-1-flash-1017";
const MAX_ROUNDS = 10; // 书 L210：以模型停止请求工具作为结束条件；轮数上限只是兜底
//
// 为什么停止条件只看"有无 tool_calls"、不看"任务是否真正完成"？——这是刻意保留的最小骨架：
// 书 L210 原文即注明"生产系统的验证与退出机制将在后文展开"（对照 03-harness-loop 的完成验证器）。
// MAX_ROUNDS 是防模型循环兜底，不是退出机制（README"观察什么"第 3 条）。

// 消息类型对应 API 视角的五类信息（chapter1.md:166-172）：system/user 走 content 文本，
// assistant 走 content/tool_calls/reasoning_content，tool 走 tool_call_id+content。
// 索引签名让服务附加字段得以透传——assistant 消息"原样回填"时信息不丢失（书 L218）。
interface ToolCall {
  id: string;
  type?: string;
  function: { name: string; arguments: string };
}
interface ToolDef {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}
interface Msg {
  role: string;
  content?: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  reasoning_content?: string | null;
  [k: string]: unknown;
}

// ---------- 工具定义：与系统提示词一起构成"相对稳定的前缀"（书 L169、L204） ----------
// 名称/描述/JSON Schema 参数是模型选择工具、构造参数的全部依据（书 L169）。
// 把边界直接写进描述（"仅支持 北京/上海"）——误用处的约束落在接口上，模型不必试错才知道
//（ACI"误用处加可执行约束"，chapter1.md:421-429）。定义逐轮不变地放在请求前部，前缀才谈得上"稳定"。
const tools: ToolDef[] = [
  {
    type: "function",
    function: {
      name: "get_current_time",
      description: "获取当前日期时间和时区（演示用固定数据）",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function",
    function: {
      name: "get_weather",
      description: "查询城市天气（演示用固定数据，仅支持 北京/上海）",
      parameters: {
        type: "object",
        properties: { city: { type: "string", description: "城市名，例如 北京" } },
        required: ["city"],
      },
    },
  },
];

// ---------- 假数据工具：固定返回，规格指定 ----------
// 查表函数：没有真实环境效应、没有不确定性（README"边界"条目）。观测永远一致、行为可复现，
// 读者注意力得以集中在"上下文如何流动"这一主题上——这正是教学 demo 用假数据的原因。
const FIXED_TIME: Record<string, unknown> = {
  datetime: "2026-11-28 10:00:00",
  timezone: "Asia/Shanghai",
};
const WEATHER_TABLE: Record<string, Record<string, unknown>> = {
  北京: { temp: 28, sky: "晴" },
  上海: { temp: 22, sky: "多云" },
};

// 参数校验放在工具侧（书 L224 Harness.validate）：缺参数/未知城市都返回结构化错误对象而非抛异常，
// 让"错误观测"与正常观测走同一条 tool 消息回灌通道——模型下一轮拿到的是可读 JSON，
// 可以据此调整计划（README 失败注入实验：换成"广州"观察模型反应）。
function toolGetWeather(args: Record<string, unknown>): Record<string, unknown> {
  const city = args.city;
  if (typeof city !== "string" || city.length === 0) return { error: "缺少参数 city" }; // 书 L224 Harness.validate
  return WEATHER_TABLE[city] ?? { error: "未知城市" };
}

// dispatch 是 Harness 与环境的分界（书 L225 Harness.dispatch）：demo 中即查表执行本地函数。
// 未知工具也返回错误对象——边界内的失败以观测形式回灌，不逃逸成宿主崩溃。
function dispatch(name: string, args: Record<string, unknown>): Record<string, unknown> {
  // 书 L225 Harness.dispatch：demo 中即查表执行本地函数
  if (name === "get_current_time") return FIXED_TIME;
  if (name === "get_weather") return toolGetWeather(args);
  return { error: `未知工具 ${name}` };
}

// ---------- 最小 chat 客户端（内联，OpenAI 兼容 /chat/completions，非流式） ----------
// 每次调用都把完整 messages（含全部历史）+ tools 一起发出（书 L174："每次调用模型，Harness 都要
// 把相对稳定的前缀和不断增长的消息历史一起发给模型"）。这是完整性最高、实现最简单的策略；
// 代价是 token 成本随轮数增长、受窗口限制（书 L166），长会话的截断/压缩留给后续章节（README 权衡条目）。
// tool_choice:"auto"：是否调用工具由模型自行决定——停止条件因此成立，不调用即视为最终回答。
let modelCalls = 0;

async function chat(messages: Msg[]): Promise<Msg> {
  modelCalls++;
  let res: Response;
  // 三类失败（网络/超时、HTTP 非 2xx、响应缺字段）都如实抛出并区分原因：
  // 本 demo 无模拟回退，API 不可达就以退出码 1 结束（README"先做什么"第 3 条）。
  try {
    res = await fetch(`${BASE_URL}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${API_KEY}` },
      body: JSON.stringify({ model: MODEL, messages, tools, tool_choice: "auto" }),
      signal: AbortSignal.timeout(60_000),
    });
  } catch (err) {
    throw new Error(`LLM API 请求失败（网络/超时）: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    const kind = res.status === 401 || res.status === 403 ? "鉴权失败" : "非 2xx";
    throw new Error(`LLM API 返回 HTTP ${res.status}（${kind}）: ${oneLine(body, 200)}`);
  }
  const data = (await res.json()) as { choices?: { message?: Msg }[] };
  const message = data.choices?.[0]?.message;
  if (!message || typeof message !== "object") throw new Error("LLM API 响应缺少 choices[0].message");
  return message;
}

function oneLine(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

// ---------- 主循环：逐行对应书 chapter1.md L213-227 伪代码 ----------
async function main(): Promise<void> {
  console.log(
    "[1] 机制：ReAct 循环（chapter1.md L210-227）—— 每轮上下文 = 稳定前缀(系统提示词+工具定义) + 累积消息历史（L204）；模型回复不含 tool_calls 即为停止条件（L220-221）",
  );

  // 书 L213: history = [user_request]；system + 工具定义构成稳定前缀（书 L204/L169）
  // system 消息注入身份与行为边界（chapter1.md:166-172 五类信息之一）；注意"真实权限由 Harness
  // 与环境访问控制执行"——提示词说"可用工具"不等于授权，执行侧另有校验（toolGetWeather）。
  const messages: Msg[] = [
    { role: "system", content: "你是助手，用中文回答，可用工具查询时间和天气" },
    { role: "user", content: "现在几点？北京和上海今天天气怎么样？该穿什么？" },
  ];
  console.log(`[2] 任务: 「${String(messages[1]?.content)}」`);
  console.log(
    `    工具: ${tools.map((t) => t.function.name).join("、")} | tool_choice=auto | 上限 ${MAX_ROUNDS} 轮`,
  );

  // 三个计数器/标志是循环的"可观测面"：轮数应恒等于模型调用次数（每轮恰好一次请求），
  // 若二者出现偏差说明循环骨架被改动过。
  let rounds = 0;
  let toolCallCount = 0;
  let stopped = false;

  for (let round = 1; round <= MAX_ROUNDS; round++) {
    // 书 L215 repeat:
    console.log(`[轮${round}] messages=${messages.length}条 → 请求模型`);
    // 书 L216-217: context = stable_prefix + history; decision = Model(context)
    const assistant = await chat(messages);
    rounds = round;
    // 回填顺序与书一致：decision 先入历史（L218），停止判断在后（L220）——所以最后一轮的
    // assistant 消息也会进入历史（messages 增至 7 条），只是不再发出下一次请求（README 观察条目 1）。
    messages.push(assistant); // 书 L218: history.append(decision)（assistant 消息原样回填，含 reasoning_content）
    if (assistant.reasoning_content) {
      console.log(`模型思考: ${oneLine(assistant.reasoning_content)}`); // 书 L198 reasoning 字段
    }
    if (assistant.content) console.log(`模型文本: ${assistant.content}`);

    // 停止判断 = pi 的 hasMoreToolCalls 翻转（pi/packages/agent/src/agent-loop.ts:271、:281）。
    // 与 pi 的差异：pi 还把 stopReason（error/aborted/length）与排队消息纳入循环控制
    //（agent-loop.ts:254/:276-281；how-pi-works.md:11"工具结果或排队消息需要时才开下一轮"），
    // 本 demo 无中途消息注入、工具必成功，条件可简化成这一条。
    const calls = assistant.tool_calls ?? [];
    if (calls.length === 0) {
      // 书 L220-221: if decision has no tool call: return decision.answer —— 停止条件
      console.log("[停止] 模型未请求工具");
      console.log(`最终回答: ${assistant.content ?? "(空)"}`);
      stopped = true;
      break;
    }

    // 顺序执行让"调用→结果→回填"一一对应、便于阅读；工业 Harness 会并行调度独立调用
    //（pi/packages/agent/src/agent-loop.ts:529-532 executeToolCalls 的两个分支）。但无论串行还是并行，
    // 每条结果都必须带着原 call.id 回填——模型靠 tool_call_id 而非顺序对上号（书 L120/L208）。
    for (const call of calls) {
      // 书 L223: for call in decision.tool_calls —— 相互独立的调用可并行执行（demo 顺序执行以便阅读）
      let args: Record<string, unknown> = {};
      if (call.function.arguments) {
        try {
          args = JSON.parse(call.function.arguments) as Record<string, unknown>;
        } catch {
          // 参数不是合法 JSON：交给工具侧校验返回错误（书 L224 Harness.validate）
        }
      }
      const result = dispatch(call.function.name, args); // 书 L225 Harness.dispatch
      toolCallCount++;
      const content = JSON.stringify(result);
      console.log(`执行 ${call.function.name}(${call.function.arguments}) → ${content}`);
      // 书 L226: history.append(observation)；L120/L208 用同一 tool_call_id 关联调用与结果
      messages.push({ role: "tool", tool_call_id: call.id, content });
    }
  }

  // 兜底触发 = 10 轮内模型每轮都在请求工具：最小循环对此无计可施，只能报上限。
  // 生产系统在这里需要更明确的失败归因与退出机制（书 L210；对照 03-harness-loop 的
  // report_incomplete 与完成验证器）。
  if (!stopped) console.log("[上限] 达到最大轮数");
  console.log(`[3] 统计: 总轮数=${rounds} | 模型调用次数=${modelCalls} | 工具调用次数=${toolCallCount}`);
  console.log("demo 完成");
}

// 失败路径本身也是教学素材（README：把 AGENT_LLM_BASE_URL 指向不存在的端口可观察失败行为）：
// 不做模拟回退，保证"循环跑通"的结论只可能来自真实 LLM 响应。
main().catch((err: unknown) => {
  // 规格约定：API 失败（网络/鉴权）→ stderr + 非零退出码，不做任何模拟回退
  console.error(`[错误] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
