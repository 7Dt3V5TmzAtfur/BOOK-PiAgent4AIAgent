# 05-coding-tools —— 四工具 Coding Agent：最小循环上的 read/bash/edit/write 与输出截断持久化

## 目标是什么

验证第 5 章 Coding Agent 的最小工具循环与"截断 + 持久化"输出机制：单文件 `main.ts` 内联最小 agent 循环（`chat.completions` + `tools=[read,write,edit,bash]`），read 每行附实际行号并支持 offset 续读，bash 长输出按"开头 + 结尾 + 省略数量"截断并把完整输出持久化到 `sandbox/.output/` 供按需检索。
出处：`ai-agent-book/book/chapter5.md` L17-27（七工具清单，教学收敛为四工具）、L248（读取按行范围并为每行附实际行号）、L250（"返回开头、结尾和省略数量，保存完整输出供按需检索"）。

## 先做什么

- **Node ≥ 23.6**（`node` 可直接运行 `.ts` 文件；本 demo 在 Node v26.4.0 实测通过）。22.6–23.5 可用 `node --experimental-strip-types main.ts`；22.0–22.5 及更早版本不支持，直接运行会报 `Unknown file extension ".ts"`。无任何第三方依赖（禁止 `npm install`）。
- 本地 LLM 服务：`http://127.0.0.1:3065/v1`（OpenAI 兼容），模型 `sn-deepseek-v4-1-flash-1017`，需支持 `tool_calls`。由 lab 环境统一提供；可用下面命令探活：

  ```bash
  curl -s http://127.0.0.1:3065/v1/models -H "Authorization: Bearer 123456789" | head -c 300
  ```

- 本 demo **无回退**：API 不可达（含路由冷却 429）时如实打印失败原因并以非 0 退出，不会伪造成功。

## 后做什么

```bash
cd demos/05-coding-tools && node main.ts
```

- 无可选参数。每次运行先把 `sandbox/` 重置为预置夹具：`notes.txt`（三条 `TODO-i` 记录）与 `check.mjs`（读取 notes.txt，逐条打印约 60 行校验明细，全部 `DONE-i` 且 exit 0 时末行打印 `CHECK PASSED 3/3`，否则列出缺失项并 exit 1）。
- 一切文件操作与子进程都被限制在 demo 目录的 `sandbox/` 内；模型生成的 bash 命令先打印（`$ ...`）再执行。

## 会得到什么结果

（以下为 2026-11-28 18:34 真实运行 `node main.ts` 的输出要点，总耗时 34.9s，退出码 0）

- `[1]` sandbox 重置并预置 notes.txt / check.mjs。
- `[2]` Agent 循环（真实轨迹）：
  - 第 1 轮：`[tool call #1] read {"path":"notes.txt"}`，结果带实际行号前缀 `1| # 退货核对 TODO 清单`…`4| TODO-3 复核 SKU-8817 的异常退货记录`；模型还顺手 bash `ls -la` 确认了目录。
  - 第 2 轮：`[tool call #3] bash {"command":"node check.mjs"}`，先打印 `$ node check.mjs` 再执行；输出 2616 字符 > 500 触发截断：

    ```
      [item 1] 明细 05
    [... omitted 2216 chars of 2616 ...]
      [item 3] 未找到以 "DONE-3" 开头的状态行
    MISSING: DONE-1, DONE-2, DONE-3 —— notes.txt 对应行完成后应以 DONE-i 开头
    [exit code: 1]
    Full output: /…/sandbox/.output/call-3.txt
    ```

  - 第 3 轮：模型按 MISSING 提示连续三次 edit，`{"old_string":"TODO-1","new_string":"DONE-1"}` 等，各返回 `Successfully replaced 1 block(s)`。
  - 第 4 轮：`bash {"command":"node check.mjs 2>&1 | tail -20"}`（842 字符 > 500，第二次截断），截断尾部可见 `CHECK PASSED 3/3` 与 `[exit code: 0]`，完整输出持久化到 `call-7.txt`。
  - 第 5 轮：read notes.txt 复核，三条均为 `DONE-i`；第 6 轮给出最终回复（引用行号格式复述结果并确认 CHECK PASSED 3/3）。
- `[3]` 统计块（真实值）：轮数 6（上限 12）；tool call 总数 8；截断触发次数 2；最后一次 `node check.mjs` 退出码 0；`CHECK PASSED 3/3` 出现：是；截断完整输出持久化：`sandbox/.output/call-3.txt, sandbox/.output/call-7.txt`；最后打印 `demo 完成`。
- `sandbox/notes.txt` 终态：三条 `DONE-i` 条目、无残留 `TODO-i`（首行标题中的 "TODO" 字样保留，见"观察什么"）；`sandbox/.output/call-3.txt`（4314B，含 `[exit code: 1]`）与 `call-7.txt`（1376B，含 `[exit code: 0]`）可直接打开对照。

## 观察什么

- **模型多步规划**：最短路径是 read → edit×3 → bash（≥4 次 tool call、三类工具）。真实运行出现了更有教学价值的轨迹：模型**先跑 check 看到失败**（`MISSING: DONE-1, …` + `[exit code: 1]`），再按提示逐条 edit，然后重跑直到通过——spec 预期的"截断恰触发一次"因此变成真实运行中的 2 次（失败一次、通过一次，每次 check 输出都 >500 字符）；若模型一次通过，则为 1 次。统计块如实记录真实计数。
- **截断的两个触发源**：bash 跑 `check.mjs`（输出 2616 字符）必然触发一次"开头+结尾+省略数量"截断并持久化 `Full output`；而 read `check.mjs`（源文件 886 字节 > 500 字节教学阈值）会触发一次 truncateHead 截断并给出 `[Showing lines 1-K of M. Use offset=K+1 to continue.]` 续读提示。本次运行的模型听从系统提示"check.mjs 无需阅读，直接运行"，未触发 read 截断；换一个爱读源码的模型，截断计数会 +1——正好对比两种策略。
- **截断换来的关键信息不丢**：两次截断的尾部都完整保留了模型需要的信号——第一次尾部有 `MISSING: …` 与 `[exit code: 1]`，第二次尾部有 `CHECK PASSED 3/3` 与 `[exit code: 0]`。这正是"保留结尾"押注的价值所在。
- **截断策略取舍**（对应书中权衡句）：read 保开头（truncateHead，文件开头信息密度高）；本 demo 的 bash 按书 L250 保"开头+结尾+省略数量"；Pi 生产版 bash 用 truncateTail 只保结尾（`truncate.ts:172-250`），因为错误信息在输出的最后。三种策略各押注"哪一端更有价值"。
- **edit 的唯一性约束**：预置标题行 `# 退货核对 TODO 清单` 里还有一个 "TODO" 字样，因此用裸 `"TODO"` 当 old_string 会有 4 处匹配——懒模型会收到逐字对齐 `edit-diff.ts:307-311` 的 `Found 4 occurrences of the text in notes.txt. The text must be unique. Please provide more context to make it unique.`，观察它下一轮是否改用 `TODO-1` 这类更长且唯一的上下文（真实运行的模型直接选对了）；匹配 0 处则收到 `edit-diff.ts:296-301` 的文案，且文件不被写入。
- **行号引用**：read 返回的 `行号| 内容` 前缀让模型能在 edit 时引用"第 2 行"内容作 old_string——对应书 L248"模型由此可以准确引用第 142 行"。
- **边界说明**：bash 的 `cwd=sandbox` 只是教学最小限制，命令本身仍可写绝对路径逃逸；真正的边界治理在 guardrails demo（本仓库 `demos/04-guardrails`）。Pi 的做法是在命令前注入受控前缀（commandPrefix，`bash.ts:301`），并声明截断到末尾 N 行、完整输出落临时文件（`bash.ts:288`）。

## 学习到了什么

- **机制**：Coding Agent 的本体只是一个 `while 轮数 < 12` 的循环——发消息 → 无 tool_calls 则结束、有则逐个执行工具 → 截断后的结果作为 tool 消息回填 → 再发。四个工具（read/write/edit/bash）+ 一个截断器就构成了第 5 章"以 Coding Agent 为执行核心"的最小可运行内核（chapter5.md L17-27）。
- **权衡**：上下文里放多少工具输出是核心矛盾。全量放：2616 字符（4314 字节）的校验明细会挤占上下文并稀释关键信息；全丢：模型看不到 `[exit code: 1]`、`MISSING` 与结尾的 `CHECK PASSED`。L250 的答案是"开头 + 结尾 + 省略数量"三件套，外加完整输出持久化供按需检索——上下文里只留索引（`Full output: …`），检索代价转移到了模型主动 read 的时候。
- **边界**：read 与 bash 的截断方向不同（head vs middle/tail），因为错误位置不同；edit 的唯一性检查把"模糊匹配"拒之门外，换取确定性（0 处不写、多处不写，只有恰好 1 处才落盘）；`cwd=sandbox` 不是安全边界，只是教学上的路径护栏（`../` 会被拒绝），生产环境需要 guardrails 层的命令前缀注入与权限判断（`bash.ts:301`）。
- **Pi 对照**：
  - `pi/packages/coding-agent/src/core/tools/truncate.ts:11-12` 生产默认 2000 行 / 50KB，本 demo 用教学值 40 行 / 500 字节让截断在一次运行内必然可见；`truncate.ts:82-164`（truncateHead）与 `truncate.ts:172-250`（truncateTail）两策略本 demo 都实现（read 用 head，bash 用书 L250 的中段省略）。
  - `read.ts:14-18` offset 为 1-indexed、`read.ts:298-299` 转 0-indexed 再切片，行号前缀即基于转换后的实际行号；`read.ts:323-332` 的 `[Showing lines X-Y of Z. Use offset=N to continue.]` 文案被逐字沿用（本 demo 从第 1 行起读时与规格模板 `Use offset=K+1` 完全一致）。
  - `edit.ts:18-38` 精确唯一匹配（Pi 的 schema 支持一次多段 edits[]，本 demo 收敛为单段 old_string/new_string）；错误文案逐字取自 `edit-diff.ts:296-316`。
  - `write.ts:52` 的"覆盖写 + 自动创建父目录"语义与成功返回一致；`bash.ts:288` 描述了与本书同款的"截断 + 完整输出落盘"行为——工业实现把截断文件放在系统临时目录（`pi/packages/coding-agent/src/utils/output-files.ts:19` 以 `tmpdir()` 拼 `<prefix>-<随机 hex>` 文件名；仓内未见随会话清理这些文件的逻辑），demo 放在 `sandbox/.output/` 让学习者直接打开查看。
  - 与工业实现的差异：Pi 还有渲染层、并发调度、abort 信号与权限体系；本 demo 串行执行 tool call，只保留"循环 + 截断 + 持久化"这条主干，便于观察每一轮的消息流。
