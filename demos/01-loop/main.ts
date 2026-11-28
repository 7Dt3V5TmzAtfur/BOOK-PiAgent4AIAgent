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

const BASE_URL = process.env.AGENT_LLM_BASE_URL ?? "http://127.0.0.1:3065/v1";
const API_KEY = process.env.AGENT_LLM_API_KEY ?? "123456789";
const MODEL = process.env.AGENT_LLM_MODEL ?? "sn-deepseek-v4-1-flash-1017";
const MAX_ROUNDS = 10; // 书 L210：以模型停止请求工具作为结束条件；轮数上限只是兜底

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
const FIXED_TIME: Record<string, unknown> = {
  datetime: "2026-11-28 10:00:00",
  timezone: "Asia/Shanghai",
};
const WEATHER_TABLE: Record<string, Record<string, unknown>> = {
  北京: { temp: 28, sky: "晴" },
  上海: { temp: 22, sky: "多云" },
};

function toolGetWeather(args: Record<string, unknown>): Record<string, unknown> {
  const city = args.city;
  if (typeof city !== "string" || city.length === 0) return { error: "缺少参数 city" }; // 书 L224 Harness.validate
  return WEATHER_TABLE[city] ?? { error: "未知城市" };
}

function dispatch(name: string, args: Record<string, unknown>): Record<string, unknown> {
  // 书 L225 Harness.dispatch：demo 中即查表执行本地函数
  if (name === "get_current_time") return FIXED_TIME;
  if (name === "get_weather") return toolGetWeather(args);
  return { error: `未知工具 ${name}` };
}

// ---------- 最小 chat 客户端（内联，OpenAI 兼容 /chat/completions，非流式） ----------
let modelCalls = 0;

async function chat(messages: Msg[]): Promise<Msg> {
  modelCalls++;
  let res: Response;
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
  const messages: Msg[] = [
    { role: "system", content: "你是助手，用中文回答，可用工具查询时间和天气" },
    { role: "user", content: "现在几点？北京和上海今天天气怎么样？该穿什么？" },
  ];
  console.log(`[2] 任务: 「${String(messages[1]?.content)}」`);
  console.log(
    `    工具: ${tools.map((t) => t.function.name).join("、")} | tool_choice=auto | 上限 ${MAX_ROUNDS} 轮`,
  );

  let rounds = 0;
  let toolCallCount = 0;
  let stopped = false;

  for (let round = 1; round <= MAX_ROUNDS; round++) {
    // 书 L215 repeat:
    console.log(`[轮${round}] messages=${messages.length}条 → 请求模型`);
    // 书 L216-217: context = stable_prefix + history; decision = Model(context)
    const assistant = await chat(messages);
    rounds = round;
    messages.push(assistant); // 书 L218: history.append(decision)（assistant 消息原样回填，含 reasoning_content）
    if (assistant.reasoning_content) {
      console.log(`模型思考: ${oneLine(assistant.reasoning_content)}`); // 书 L198 reasoning 字段
    }
    if (assistant.content) console.log(`模型文本: ${assistant.content}`);

    const calls = assistant.tool_calls ?? [];
    if (calls.length === 0) {
      // 书 L220-221: if decision has no tool call: return decision.answer —— 停止条件
      console.log("[停止] 模型未请求工具");
      console.log(`最终回答: ${assistant.content ?? "(空)"}`);
      stopped = true;
      break;
    }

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

  if (!stopped) console.log("[上限] 达到最大轮数");
  console.log(`[3] 统计: 总轮数=${rounds} | 模型调用次数=${modelCalls} | 工具调用次数=${toolCallCount}`);
  console.log("demo 完成");
}

main().catch((err: unknown) => {
  // 规格约定：API 失败（网络/鉴权）→ stderr + 非零退出码，不做任何模拟回退
  console.error(`[错误] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
