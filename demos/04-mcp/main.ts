// 04-mcp —— MCP stdio 最小客户端：三次 JSON-RPC 往复（initialize → tools/list → tools/call）。
// 握手顺序照 pi/packages/mcp/src/client.ts:205-251；tools/call 照 client.ts:379-385；
// 新行分隔帧与关闭序列照 pi/packages/mcp/src/transports/stdio.ts:147-154、170-183；
// 工具命名规则照 pi/packages/mcp/src/naming.ts:23。
// 零依赖（仅 Node 内置模块），全程无 LLM，输出确定性（重跑逐字节一致）。
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { join } from "node:path";

const PROTOCOL_VERSION = "2025-06-18";
const CLOSE_GRACE_MS = 3000; // end stdin 后未退出则 SIGTERM（stdio.ts:180-181）
const WATCHDOG_MS = 30_000;

type JsonRpcResponse = {
  jsonrpc: string;
  id: number | string | null;
  result?: unknown;
  error?: { code: number; message: string };
};
type Pending = { resolve: (value: JsonRpcResponse) => void };

let nextId = 1;
const pending = new Map<number, Pending>();
let child: ReturnType<typeof spawn> | undefined;
let stderrText = "";

function send(message: object): void {
  // 新行分隔帧：JSON.stringify(message) + "\n"（stdio.ts:147-154）
  if (!child?.stdin?.writable) throw new Error("服务器 stdin 已关闭");
  child.stdin.write(JSON.stringify(message) + "\n");
}

function printJson(label: string, value: object): void {
  console.log(label);
  console.log(JSON.stringify(value, null, 2));
}

// 客户端核心：写请求帧，按 id 匹配响应（与本文件底部 readline 分发对应）。
function request(method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse> {
  const id = nextId++;
  const message: Record<string, unknown> = { jsonrpc: "2.0", id, method };
  if (params !== undefined) message.params = params;
  printJson("── 请求 ──", message); // 先打印报文，再真正写入 stdin
  const promise = new Promise<JsonRpcResponse>((resolve) => pending.set(id, { resolve }));
  send(message);
  return promise;
}

async function roundTrip(method: string, params?: Record<string, unknown>): Promise<unknown> {
  const response = await request(method, params);
  printJson("── 响应 ──", response);
  if (response.error !== undefined) {
    throw new Error(`服务器返回 JSON-RPC error: ${JSON.stringify(response.error)}`);
  }
  return response.result;
}

function createMcpToolName(server: string, tool: string): string {
  // naming.ts:23 —— `mcp__${server}__${tool}`，非 [A-Za-z0-9_] 全部替换为 _。
  return `mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_]/g, "_");
}

async function main(): Promise<void> {
  // [1] 启动夹具 MCP 服务器（stdio 本地子进程传输，chapter4.md L132）
  const serverPath = join(import.meta.dirname, "server.mjs");
  console.log(`[1] 启动夹具 MCP 服务器: spawn("node", [server.mjs], { stdio: ["pipe", "pipe", "pipe"] })`);
  child = spawn("node", [serverPath], { stdio: ["pipe", "pipe", "pipe"] });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrText += chunk.toString(); // 仅在失败时打印（内含 pid，不进确定性输出）
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child!.once("exit", (code, signal) => resolve({ code, signal }));
  });

  // 响应按 id 路由（请求 id 与响应 id 一一对应）
  const rl = createInterface({ input: child.stdout, terminal: false });
  rl.on("line", (line: string) => {
    const text = line.trim();
    if (text === "") return;
    const response = JSON.parse(text) as JsonRpcResponse;
    const entry = pending.get(Number(response.id));
    if (entry === undefined) {
      console.error(`收到无法匹配 id 的响应: ${text}`);
      child?.kill("SIGKILL");
      process.exit(1);
    }
    pending.delete(Number(response.id));
    entry.resolve(response);
  });

  // [2] 第 1 次往复：initialize 握手（照 client.ts:205-251）
  console.log(`\n[2] 第 1 次往复: initialize 握手与版本协商（chapter4.md L126）`);
  const init = (await roundTrip("initialize", {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "demo-client", version: "1.0.0" },
  })) as {
    protocolVersion: string;
    capabilities: Record<string, unknown>;
    serverInfo: { name: string; version: string };
  };
  if (init.protocolVersion !== PROTOCOL_VERSION) {
    // 照 client.ts:236-238：版本不一致直接失败
    throw new Error(`MCP server selected unsupported protocol version ${init.protocolVersion}`);
  }
  const serverName = init.serverInfo.name;
  console.log(`  协议版本校验通过: ${init.protocolVersion}；serverInfo.name = "${serverName}"（后续命名要用）`);
  const initializedNotification = { jsonrpc: "2.0", method: "notifications/initialized" };
  printJson("── 请求（通知，无 id、无响应）──", initializedNotification);
  send(initializedNotification); // client.ts:244

  // [3] 第 2 次往复：tools/list 拿清单并注册（照 client.ts:297-299）
  console.log(`\n[3] 第 2 次往复: tools/list 获取工具清单（chapter4.md L124：名称 + 描述 + inputSchema）`);
  const listResult = (await roundTrip("tools/list", {})) as {
    tools: Array<{ name: string; description: string; inputSchema: object }>;
  };
  const tool = listResult.tools[0];
  console.log(`  清单返回 ${listResult.tools.length} 个工具: ${tool.name} —— ${tool.description}`);
  console.log(`  inputSchema: ${JSON.stringify(tool.inputSchema)}`);
  const registeredName = createMcpToolName(serverName, tool.name);
  console.log(`  命名规则（naming.ts:23）: \`mcp__\$\{server\}__\$\{tool\}\` = \`mcp__\$\{${serverName}\}__\$\{${tool.name}\}\` → ${registeredName}`);
  console.log(`  替换规则演示（假设工具名为 "get-weather 2"）: ${createMcpToolName(serverName, "get-weather 2")}`);
  console.log(`  注册工具名: ${registeredName}`);

  // [4] 第 3 次往复：tools/call（照 client.ts:379-385，协议名用服务器侧的名字）
  console.log(`\n[4] 第 3 次往复: tools/call（协议名用服务器侧的 "${tool.name}"，非注册名）`);
  const callResult = (await roundTrip("tools/call", {
    name: tool.name,
    arguments: { message: "hello mcp" },
  })) as { content: Array<{ type: string; text: string }>; isError: boolean };
  const text = callResult.content[0].text;
  console.log(`  [${registeredName}] -> ${JSON.stringify(text)}`);
  if (callResult.isError !== false || text !== "echo: hello mcp") {
    throw new Error(`echo 结果不符合预期: isError=${callResult.isError}, text=${JSON.stringify(text)}`);
  }
  console.log(`  自检通过: isError=false，回显文本与期望一致`);

  // [5] 关闭序列（照 stdio.ts:170-183）：end stdin → 等子进程退出，超时才 SIGTERM
  console.log(`\n[5] 关闭序列: child.stdin.end() → 等待子进程自行退出（${CLOSE_GRACE_MS}ms 兜底 SIGTERM）`);
  const grace = setTimeout(() => child?.kill("SIGTERM"), CLOSE_GRACE_MS);
  grace.unref();
  child.stdin?.end();
  const exit = await exited;
  clearTimeout(grace);
  if (exit.signal !== null) throw new Error(`子进程被信号终止而非自行退出: ${exit.signal}`);
  console.log(`  子进程退出码: ${exit.code}`);
  if (exit.code !== 0) {
    console.error(`  服务器 stderr:\n${stderrText}`);
    throw new Error(`子进程非零退出: ${exit.code}`);
  }

  console.log("\ndemo 完成");
}

const watchdog = setTimeout(() => {
  child?.kill("SIGKILL");
  console.error("demo 超时（30s），已强制终止子进程");
  process.exit(1);
}, WATCHDOG_MS);
watchdog.unref();

main().catch((error: unknown) => {
  console.error(`demo 失败: ${error instanceof Error ? error.message : String(error)}`);
  child?.kill("SIGKILL");
  process.exit(1);
});
