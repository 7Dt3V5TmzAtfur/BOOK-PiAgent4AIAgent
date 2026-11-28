// 04-mcp —— MCP stdio 最小客户端：三次 JSON-RPC 往复（initialize → tools/list → tools/call）。
// 握手顺序照 pi/packages/mcp/src/client.ts:205-251；tools/call 照 client.ts:379-385；
// 新行分隔帧与关闭序列照 pi/packages/mcp/src/transports/stdio.ts:147-154、170-183；
// 工具命名规则照 pi/packages/mcp/src/naming.ts:23。
// 零依赖（仅 Node 内置模块），全程无 LLM，输出确定性（重跑逐字节一致）。
// 机制地图：[1] spawn 夹具服务器（stdio 本地子进程传输，chapter4.md L132）→ [2] initialize 握手：版本协商 + initialized 通知
// → [3] tools/list 拿清单并按 naming 规则注册 → [4] tools/call 用协议名调用并自检 → [5] end stdin 等子进程自行退出；
// 另有 30s watchdog 与顶层 catch 两个兜底。请求/响应/关闭各环节的行号对照见各段注释。
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { join } from "node:path";

// 协议版本取 2025-06-18（「握手协商」路径）：版本在 initialize 时一次性谈妥、不一致即失败——
// 书中 L126 同时提到 2026-07-28 起逐请求携带版本的新路径，但 pi 的 mcp 包走的也是握手协商（README「握手顺序」条）。
const PROTOCOL_VERSION = "2025-06-18";
const CLOSE_GRACE_MS = 3000; // end stdin 后未退出则 SIGTERM（stdio.ts:180-181）
const WATCHDOG_MS = 30_000;

// JSON-RPC 信封：id 是路由键（请求/响应一一配对），error 与 result 互斥——协议层错误走 error（-32601/-32700 等），
// 工具层失败按 MCP 约定放在 result.isError 里（见 server.mjs），客户端对两者分轨处理（roundTrip 抛错 vs 检查 result）。
type JsonRpcResponse = {
  jsonrpc: string;
  id: number | string | null;
  result?: unknown;
  error?: { code: number; message: string };
};
// Pending 表只存 resolve 不存 reject：最小客户端没有超时重试/部分恢复路径——协议失败直接抛错退出，
// 挂起请求由 watchdog 兜底杀掉（demo 的边界：追求协议机制清晰，不追求健壮性）。
type Pending = { resolve: (value: JsonRpcResponse) => void };

let nextId = 1;
const pending = new Map<number, Pending>();
let child: ReturnType<typeof spawn> | undefined;
let stderrText = "";

// 发送端纪律：每帧 JSON.stringify + 恰好一个换行（stdio.ts:147-154）——stdio 字节流上没有帧边界可依赖，
// 新行分隔就是全部的成帧协议。写前检查 stdin 可写：服务器若已退出，写入会炸出未处理的错误事件。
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
// 先打印报文再写入：demo 的输出即协议轨迹，读者先看到「发了什么」再看到「回了什么」；
// promise 必须在发送之前登记进 pending——readline 是异步回调，响应可能在 send 返回前就已到达。
function request(method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse> {
  const id = nextId++;
  const message: Record<string, unknown> = { jsonrpc: "2.0", id, method };
  if (params !== undefined) message.params = params;
  printJson("── 请求 ──", message); // 先打印报文，再真正写入 stdin
  const promise = new Promise<JsonRpcResponse>((resolve) => pending.set(id, { resolve }));
  send(message);
  return promise;
}

// roundTrip = 请求 + 等响应 + 打印 + 协议错误即抛：JSON-RPC error 视为致命错误直接终止 demo——
// 握手/发现/调用任何一步协议失败，后续步骤都失去意义（协议层失败没有「带病继续」的价值）。
async function roundTrip(method: string, params?: Record<string, unknown>): Promise<unknown> {
  const response = await request(method, params);
  printJson("── 响应 ──", response);
  if (response.error !== undefined) {
    throw new Error(`服务器返回 JSON-RPC error: ${JSON.stringify(response.error)}`);
  }
  return response.result;
}

// 两层命名的绑定点：协议名（服务器认识）与注册名（模型看到）在此分叉——宿主保留「服务器身份+工具名」
// 绑定正是同名工具混淆的防线（chapter4.md L146）。工业实现另有 64 字符上限与净化后碰撞加哈希后缀
// （naming.ts:9-10, 24-26），demo 只实现替换规则这一条（README「命名替换规则」条）。
function createMcpToolName(server: string, tool: string): string {
  // naming.ts:23 —— `mcp__${server}__${tool}`，非 [A-Za-z0-9_] 全部替换为 _。
  return `mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_]/g, "_");
}

async function main(): Promise<void> {
  // [1] 启动夹具 MCP 服务器（stdio 本地子进程传输，chapter4.md L132）
  const serverPath = join(import.meta.dirname, "server.mjs");
  console.log(`[1] 启动夹具 MCP 服务器: spawn("node", [server.mjs], { stdio: ["pipe", "pipe", "pipe"] })`);
  // stdio 传输 = 本地子进程（chapter4.md L132）：stdout 承载 JSON-RPC 帧、stderr 承载诊断——
  // pid 等非确定性信息只进 stderr 缓冲、失败时才打印，stdout 的逐字节确定性由此保住（README「确定性」条）。
  child = spawn("node", [serverPath], { stdio: ["pipe", "pipe", "pipe"] });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrText += chunk.toString(); // 仅在失败时打印（内含 pid，不进确定性输出）
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child!.once("exit", (code, signal) => resolve({ code, signal }));
  });

  // 响应按 id 路由（请求 id 与响应 id 一一对应）
  // 响应到达即查 pending 表并 resolve：id 配对是客户端路由的全部依据；
  // 通知没有 id，永远不占路由位（README「id 配对」条）。
  const rl = createInterface({ input: child.stdout, terminal: false });
  rl.on("line", (line: string) => {
    const text = line.trim();
    if (text === "") return;
    const response = JSON.parse(text) as JsonRpcResponse;
    const entry = pending.get(Number(response.id));
    // 收到无法匹配 id 的响应 = 协议错乱：SIGKILL + 退出 1。带病继续会把后续错误越搅越浑，
    // 不如当场暴露——最小客户端的「如实失败」也是一种协议纪律。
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
  // 握手顺序照 pi client.ts:205-251：启动传输（上面 [1]）→ 发 initialize（带本方版本/能力/客户端信息）
  // → 校验响应版本 → 记录 serverInfo/capabilities → 发 initialized 通知 → 置 connected。
  // 权衡：版本与能力在握手一次性谈妥，之后每条消息不必再携带版本元数据；代价是握手失败即整条连接不可用。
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
  // 握手收尾：notifications/initialized 通知（client.ts:244）——无 id、无响应，语义是「我方握手完毕」，
  // 服务器收到后才视为连接建立；serverInfo.name 留作命名空间（下面 [3] 的 mcp__<server>__<tool>）。
  const initializedNotification = { jsonrpc: "2.0", method: "notifications/initialized" };
  printJson("── 请求（通知，无 id、无响应）──", initializedNotification);
  send(initializedNotification); // client.ts:244

  // [3] 第 2 次往复：tools/list 拿清单并注册（照 client.ts:297-299）
  console.log(`\n[3] 第 2 次往复: tools/list 获取工具清单（chapter4.md L124：名称 + 描述 + inputSchema）`);
  // 工具发现：tools/list 返回 name + description + inputSchema 三件套，宿主据此向模型声明工具。
  // demo 单工具单页；pi 的 listTools 还带 nextCursor 分页与重复游标检测（client.ts:297-299、365-377）——
  // 工具多到一页装不下时，客户端必须读完分页清单才算发现完整（L124「清单可以分页返回」、L130）。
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
  // 工具调用：params.name 放协议名 echo（服务器侧命名空间），arguments 展开为工具入参（照 client.ts:379-385）。
  // 结果校验手写为 isError===false 且文本匹配：工具失败按 MCP 约定是 isError:true 的**正常响应**，
  // 不走 error 通道——客户端拿到的永远是「工具的答复」，包括「它失败了」这件事本身。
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
  // 关闭三级阶梯（stdin end → SIGTERM → SIGKILL，stdio.ts:170-183）只用到前两级：end stdin 后服务器
  // 读到 EOF 自行 exit(0)，3 秒不退才 SIGTERM。干净夹具用不上 SIGKILL——那是给「不肯退出的真实服务器」的。
  // signal !== null 即说明走了信号路径，视为失败：demo 要验证的正是「规范关闭序列」本身。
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

// 进程级 watchdog：任何一步挂死（子进程不回包、管道卡住）都在 30s 内强制退出 1——
// 最小客户端没有重连/恢复逻辑，超时即失败是最诚实的行为（也防止 demo 本身挂死运行器）。
const watchdog = setTimeout(() => {
  child?.kill("SIGKILL");
  console.error("demo 超时（30s），已强制终止子进程");
  process.exit(1);
}, WATCHDOG_MS);
watchdog.unref();

// 顶层兜底：打印错误、SIGKILL 子进程、退出 1——确保夹具服务器不因主进程异常而泄漏成孤儿进程。
main().catch((error: unknown) => {
  console.error(`demo 失败: ${error instanceof Error ? error.message : String(error)}`);
  child?.kill("SIGKILL");
  process.exit(1);
});
