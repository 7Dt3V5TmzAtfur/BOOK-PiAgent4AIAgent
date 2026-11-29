# 05-coding-tools —— 四工具 Coding Agent：最小循环 + 截断 + 持久化

## 30 秒版本

**定理**：最小循环加四个工具就是 Coding Agent；长输出截断留关键端，全文落盘。

```mermaid
flowchart TB
    A["发消息给模型"] --> B{"回复含 tool_calls？"}
    B -- "无" --> Z["结束：输出最终答复"]
    B -- "有" --> C["执行 read / write / edit / bash"]
    C --> D["read：每行附实际行号，offset 续读"]
    C --> E["bash：cwd=sandbox，先打印再执行"]
    C --> F["edit：old/new 唯一匹配才落盘"]
    D --> G["超阈值截断：read 保头，bash 留头尾+省略数"]
    E --> G
    G --> H["完整输出落 sandbox/.output/ 供检索"]
    H --> I["结果作 tool 消息回填，进入下一轮"]
    I --> A
```

**开始前你需要知道的 3 件事**

- 书列七工具，教学收敛为四个：read/write/edit/bash（chapter5.md L17-27）。
- read 按行范围返回并为每行附实际行号，模型才能准确引用某行内容（chapter5.md L248）。
- bash 长输出返回开头、结尾和省略数量，完整输出保存供按需检索（chapter5.md L250）。

## 先做什么

- **Node ≥ 23.6** 直接运行 `.ts`（本 demo 在 v26.4.0 实测）；22.6–23.5 加 `--experimental-strip-types`。零依赖，禁止 `npm install`。
- 本地 LLM：`http://127.0.0.1:3065/v1`（OpenAI 兼容、需支持 tool_calls），由 lab 环境统一提供，可 `curl /v1/models` 探活。
- 本 demo 无回退：API 不可达（含 429 冷却）时如实打印失败原因并以非 0 退出。

## 后做什么

```bash
cd agent-lab/demos/05-coding-tools && node main.ts
```

- 每次运行先把 `sandbox/` 重置为夹具：`notes.txt`（三条 TODO-i）与校验脚本 `check.mjs`。
- 文件操作与子进程都限制在 demo 目录 `sandbox/` 内；bash 命令先打印（`$ ...`）再执行；无可选参数。

## 会得到什么结果

```text
# 输出要点节选（2026-11-28 真实运行，34.9s，退出码 0；「← [x]」为本 README 标注，非 demo 输出）
[1] sandbox 重置并预置 notes.txt / check.mjs
[2] 第 1 轮 read notes.txt → 1| # 退货核对 TODO 清单 … 4| TODO-3 复核 SKU-8817 的异常退货记录   ← [a]
    模型另用 bash ls -la 确认目录
[3] 第 2 轮 bash：$ node check.mjs → 输出 2616 字符触发截断
    [... omitted 2216 chars of 2616 ...]                                                       ← [b]
    MISSING: DONE-1, DONE-2, DONE-3 + [exit code: 1]
    Full output: sandbox/.output/call-3.txt                                                    ← [c]
[4] 第 3 轮 edit×3：TODO-i → DONE-i，各返回 Successfully replaced 1 block(s)                    ← [d]
[5] 第 4 轮 bash：node check.mjs 2>&1 | tail -20 → 第二次截断，尾部见 CHECK PASSED 3/3 + [exit code: 0]
    Full output: sandbox/.output/call-7.txt                                                    ← [e]
[6] 第 5 轮 read 复核三条 DONE-i；第 6 轮给最终答复（确认 CHECK PASSED 3/3）
[7] 统计：轮数 6（上限 12）｜tool call 共 8 次｜截断触发 2 次                                    ← [f]
[8] demo 完成
```

数字稳定性：以上是真实模型运行的实测值。轮数与截断次数逐次略有波动——模型先跑 check 失败、改完再重跑，截断恰为 2 次；若一次通过则为 1 次。

## 观察什么

- 看输出 [a]：read 每行带 `行号|` 前缀。模型据此在第 3 轮用对应行内容作 old_string 精准编辑（chapter5.md L248）。
- 看输出 [b]：截断丢掉中段 2216 字符，尾部 MISSING 与 `[exit code: 1]` 完整保留。失败信号恰在结尾，"留尾"押对了。
- 看输出 [c]：上下文里只留一行索引 `Full output: …`，全文落盘。检索代价转移到模型主动 read 时（chapter5.md L250）。
- 看输出 [d]：标题行还有一个 "TODO" 字样，裸 `"TODO"` 会命中 4 处被拒、文件不动（文案见 edit-diff.ts:307-311；0 处见 edit-diff.ts:296-301）。真实运行直接选了 TODO-i。
- 看输出 [e]：两次截断尾部各自保留本轮需要的信号（第一次 MISSING，第二次 CHECK PASSED）。截断策略押注"哪一端更有价值"。
- 看输出 [f]：截断计数会波动。若模型先 read check.mjs 源码（886 字节 > 500）还会多一次保头截断——统计块如实记录真实计数。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 截断阈值 | 40 行 / 500 字节教学值，一次运行必现 | truncate.ts:11-12 生产默认 2000 行 / 50KB | 教学值让机制一次可见 |
| 截断方向 | read 保头；bash 留头+尾+省略数 | truncate.ts:82-164 保头、truncate.ts:172-250 只保尾 | 错误位置不同，押注不同端 |
| 行号与续读 | `行号|` 前缀 + `Use offset=` 提示逐字沿用 | read.ts:298-299 转 0-indexed 再切片；文案 read.ts:323-332；offset 1-indexed 见 read.ts:14-18 | 同一转换保证行号引用真实 |
| edit 消歧 | old/new 全文唯一匹配，0 处/多处不写盘 | edit.ts:18-38 精确唯一匹配，文案取自 edit-diff.ts:296-316 | 用确定性换掉模糊匹配 |
| bash 持久化 | 全文落 sandbox/.output/ 供打开 | bash.ts:288 同款行为，落系统临时目录（output-files.ts:19 拼 tmpdir 随机名） | demo 让学习者直接打开对照 |
| 执行边界 | cwd=sandbox，`../` 拒绝 | bash.ts:301 注入受控前缀 commandPrefix | 教学路径护栏 vs 生产权限治理 |

边界：write 为覆盖写+自动建父目录（write.ts:52）；Pi 另有渲染层、并发调度、abort 与权限体系，demo 串行执行只留主干；cwd=sandbox 不是安全边界，真边界治理见 04-guardrails demo。

出处：书 `chapter5.md` L17-27、L248、L250；Pi `pi/packages/coding-agent/src/core/tools/truncate.ts:11-12、:82-164、:172-250`、`read.ts:14-18、:298-299、:323-332`、`edit.ts:18-38`、`edit-diff.ts:296-316`（:296-301、:307-311）、`write.ts:52`、`bash.ts:288、:301`、`pi/packages/coding-agent/src/utils/output-files.ts:19`。
