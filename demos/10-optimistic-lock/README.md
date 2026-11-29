# 10-optimistic-lock —— 乐观锁防丢更新与跨文件语义冲突检测

## 30 秒版本

**定理**：后写会覆盖先写；提交时校验版本，对不上就拒绝并重读合并。

```mermaid
sequenceDiagram
    participant A as 甲
    participant B as 乙
    participant F as glossary.json
    Note over A,F: 场景1：甲、乙都基于 v7
    A->>F: commitArtifact 提交，升 v8
    B->>F: 绕过锁整份 writeFileSync 写回
    Note over A,F: 场景2：重置 v7 后同序重跑
    A->>F: 同样提交，升 v8
    B->>F: 以 baseVersion=7 提交
    F-->>B: 拒绝：当前 v8，你基于 v7
    B->>F: 重读 v8，叠加修改，以 baseVersion=8 提交
    F-->>B: 成功升 v9，两处修改都在
```

**开始前你需要知道的 3 件事**

- 失败模式一：共享文件系统的并发冲突——后一次写入覆盖前一次结果（chapter10.md L560）。
- 乐观锁：提交时版本检查与写入是一个原子操作，版本已变就拒绝、重读合并（chapter10.md L564）。
- 语义冲突：改不同文件、无文本冲突，跨文件关联却失效（chapter10.md L562）。

## 先做什么

- **Node ≥ 23.6**（直跑 `.ts`，v26.4.0 实测；22.6–23.5 加 `--experimental-strip-types`）。无需 LLM（`needsLLM=false`，甲/乙/重排者都是确定性脚本）、无网络、零依赖（只用 `node:fs`/`node:path`）。

## 后做什么

```bash
cd /Users/a/Downloads/agent-book/agent-lab/demos/10-optimistic-lock
node main.ts
```

- 可选参数：无。运行创建 `sandbox/shared/`（glossary.json / images.md / chapter.md），三场景各自重置回 v7。全程 <1 秒，非交互。

## 会得到什么结果

```text
# 输出要点节选（「← [x]」为本 README 标注，非 demo 输出）
[1] 初始化共享区：glossary.json / images.md / chapter.md 均为 v7
[2] 场景1：都读到 v7；甲 commitArtifact 升 v8；乙整份写回 → 后写覆盖前写，无报错
    diff：- "term": "Worktree"（甲新增行被删）        ← [a]
    "version": 8 被回退成 "version": 7                ← [b]
[3] 场景2（乐观锁）：重置 v7 后同序重跑
    ✗ 提交拒绝：当前版本 v8，你基于 v7                ← [c]
    拒绝 → 重读 → 合并 → 提交成功（升 v9）            ← [d]
    终态校验：甲的 Worktree 与乙的 Tool 修改都在       ← [e]
[4] 场景3：重排者 img-12→img-15（v8）；乙在 chapter.md 仍引用 img-12（v8）
    ✱ 语义冲突：chapter.md 引用 img-12，但 images.md 已无此编号（现为 img-15）   ← [f]
[5] demo 完成（退出码 0）
```

输出为确定性脚本产物，不含时间戳与随机量，重跑一致。

## 观察什么

- 看输出 [a][b]：丢的是**别人**的更新且静默无报错——甲的 Worktree 消失，version 被写回成 7（chapter10.md L560）。
- 看输出 [c][d][e]：拒绝不是失败，是合并提示（chapter10.md L564）——与场景1 只差"提交前查版本"一步，结果从丢更新变成两处修改都保留。
- 看输出 [f]：两个提交都成功、无文本冲突，失效的是图文对应；检查器只查已编码关联（img-* ↔ 编号表），未建模的关联查不出（chapter10.md L562）。
- 看输出 [d]：乐观锁用"拒绝+重试"换一致性——读多写少时代价低，写冲突频繁时合并成本上升；跨文件检查后置到合并点，并行度换检查职责（chapter10.md L564/L566）。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 防丢更新 | 先比版本，temp 文件+rename 原子替换（main.ts:98） | 无内置权限系统，以启动者的用户与进程权限运行（pi/README.md:90-92） | harness 不兜底，约定只能做在应用层 |
| 边界位置 | 纯 `fs` 摊开几十行 | 外层边界=容器化/沙箱（pi/README.md:92） | 隔离与约定分层；工业实现下沉到版本控制/存储事务 |
| 版本存放 | JSON 的 version 字段、md 首行 `<!-- version: N -->` | 无内置实现（pi/README.md:90-92） | 跨 Agent 乐观锁不是 harness 功能 |
| 跨文件检查 | 合并点解析 img-* 引用对照编号表（main.ts:194） | 无内置实现（pi/README.md:90-92） | 语义关联须先被建模才能检查 |

边界：真多进程并发下 rename 只保证"写入"原子，"检查+写入"整体原子还需文件锁或单文件 CAS（main.ts:104 注释只写了 temp+rename 这半边）；检查器只覆盖被建模的关联，重排者的"原 img-12"标记供检查器映射新旧编号。

出处：书 `ai-agent-book/book/chapter10.md` L556-566（L560/L562/L564/L566）；demo `main.ts:98、:104、:194`；Pi `pi/README.md:90-92`。
