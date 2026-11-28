// 夹具 MCP 服务器：stdin 按行读 JSON-RPC 请求，stdout 按行写响应（新行分隔帧）。
// 帧格式照 pi/packages/mcp/src/transports/stdio.ts:147-154 —— `JSON.stringify(message) + "\n"`。
// 零依赖、确定性；stdin 关闭后以退出码 0 干净退出。
import { createInterface } from "node:readline";

const PROTOCOL_VERSION = "2025-06-18";

const ECHO_TOOL = {
  name: "echo",
  description: "原样返回输入文本",
  inputSchema: {
    type: "object",
    properties: { message: { type: "string" } },
    required: ["message"],
  },
};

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
      respondError(id ?? null, -32601, `Method not found: ${method}`);
  }
});

rl.on("close", () => {
  // 客户端 end stdin 是关闭信号；干净退出，退出码 0。
  process.exit(0);
});
