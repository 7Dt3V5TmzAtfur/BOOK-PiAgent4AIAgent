// 夹具 MCP 服务器：stdin 按行读 JSON-RPC 请求，stdout 按行写响应（新行分隔帧）。
// 帧格式照 pi/packages/mcp/src/transports/stdio.ts:147-154 —— `JSON.stringify(message) + "\n"`。
// 零依赖、确定性；stdin 关闭后以退出码 0 干净退出。
// 夹具定位：它模拟了 MCP stdio 服务器的**协议骨架**——按行读请求/按行写响应、initialize 应答（版本/能力/serverInfo）、
// notifications/initialized 静默不回包、tools/list 清单、tools/call 执行与 isError 结果、-32700/-32601 协议错误、EOF 干净退出。
// 与真实 MCP server 的差距：单工具、清单无分页游标、无 resources/prompts 原语、能力协商只有固定 {tools:{}}、
// 无鉴权与 $/progress 进度通知、inputSchema 不做服务端强校验（只按 message 类型演示 isError 一条分支）。
import { createInterface } from "node:readline";

const PROTOCOL_VERSION = "2025-06-18";

// 工具清单里的唯一工具：inputSchema 用 JSON Schema 描述入参（chapter4.md L124：tools/list 返回名称+描述+inputSchema）。
// echo 选得极简：行为可预测，客户端自检只需比对回显文本——demo 的逐字节确定性由此而来。
const ECHO_TOOL = {
  name: "echo",
  description: "原样返回输入文本",
  inputSchema: {
    type: "object",
    properties: { message: { type: "string" } },
    required: ["message"],
  },
};

// 三个帧构造器：respond 走 result、respondError 走 error（两者互斥是 JSON-RPC 的信封约定）；
// id 原样回带（含 null），客户端全靠它配对路由。帧格式与客户端 send 一致：JSON + 恰好一个换行。
function writeLine(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function respond(id, result) {
  writeLine({ jsonrpc: "2.0", id, result });
}

function respondError(id, code, message) {
  writeLine({ jsonrpc: "2.0", id, error: { code, message } });
}

// 一次性启动信息走 stderr，避免混入 stdout 的 JSON-RPC 帧。
process.stderr.write(`[demo-server] pid=${process.pid} stdio 传输就绪，等待 JSON-RPC 行\n`);

// 主循环：stdin 每行一帧。坏 JSON 回 -32700 Parse error 且 id 为 null——连请求都没解析出来，无从配对。
// 边界：不校验 jsonrpc 字段与 id 合法性，夹具只覆盖「坏 JSON」「未知方法」两个协议错误分支（README「tools/call 形状」条）。
const rl = createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
  const text = line.trim();
  if (text === "") return;
  let req;
  try {
    req = JSON.parse(text);
  } catch {
    respondError(null, -32700, "Parse error");
    return;
  }
  const { id, method, params } = req;

  // 方法分派：initialize / notifications/initialized / tools/list / tools/call 四个方法名
  // 就是本夹具模拟的协议面全部——真实服务器的分派表还会挂 resources/*、prompts/* 等原语。
  switch (method) {
    case "initialize":
      // 旧式握手：返回双方一致的协议版本、能力与服务器信息。
      respond(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "demo", version: "1.0.0" },
      });
      return;
    case "notifications/initialized":
      // 通知（无 id）永不回包。
      return;
    case "tools/list":
      respond(id, { tools: [ECHO_TOOL] });
      return;
    case "tools/call": {
      // 服务端对入参的失败分两档：类型不符 → isError:true 的正常结果（工具级失败，模型可读、可改参重试）；
      // 协议层问题（坏 JSON、未知方法）才走 error 通道。两层错误的分流是 MCP 对 JSON-RPC 的关键约定。
      const message = params?.arguments?.message;
      if (typeof message !== "string") {
        // 工具级校验失败按 MCP 约定用 isError:true 的结果表达，而非 JSON-RPC error。
        respond(id, {
          content: [{ type: "text", text: `arguments.message 必须是字符串，收到 ${typeof message}` }],
          isError: true,
        });
        return;
      }
      respond(id, { content: [{ type: "text", text: `echo: ${message}` }], isError: false });
      return;
    }
    default:
      // 未知方法 → -32601 Method not found：握手前调任何方法、或方法名拼错，都落在这里让客户端发现协议错位。
      respondError(id ?? null, -32601, `Method not found: ${method}`);
  }
});

// EOF 即关闭信号：客户端 end stdin 后 readline 触发 close，进程 exit(0)——关闭阶梯的第一级就够。
// 边界：夹具没有需要清理的资源，不做收尾动作；真实服务器在此还可能 flush 日志、关闭连接池、给 in-flight 请求收尾。
rl.on("close", () => {
  // 客户端 end stdin 是关闭信号；干净退出，退出码 0。
  process.exit(0);
});
