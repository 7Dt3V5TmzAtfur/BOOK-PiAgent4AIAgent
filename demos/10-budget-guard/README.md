# 10-budget-guard —— 循环失控护栏：预算账本、取消传播与双强度终止

## 30 秒版本

**定理**：花钱先记账，触线先请停；超期不 ack 才强杀，杀完查残留。

```mermaid
stateDiagram-v2
    [*] --> RUNNING: spawn 后在跑，spend 逐笔记账
    state "RUNNING 运行中" as RUNNING
    RUNNING --> STOPPING: 账本触达 400/400，取消沿任务树下传
    state "STOPPING 优雅取消期（500ms）" as STOPPING
    STOPPING --> ACKED: 安全点查到信号：checkpoint + ack
    state "ACKED 优雅终止（可恢复）" as ACKED
    STOPPING --> KILLED: 超期未 ack，forceSweep 强制终止
    state "KILLED 强制终止（查残留）" as KILLED
    STOPPING --> CANCELLED: 排队任务未启动即取消
    state "CANCELLED 未开始即取消（0 消耗）" as CANCELLED
    ACKED --> [*]: 进度在 checkpoint
    KILLED --> [*]: 未保存写入丢失，需补偿
    CANCELLED --> [*]: 只剩账本行
```

**开始前你需要知道的 3 件事**

- 执行终止分优雅/强制两强度；取消信号沿任务树向下传播，在安全点检查（chapter10.md L201/L203）。
- 循环失控的机理：停止条件缺失时"成员数量与调用轮数相互放大"（chapter10.md L592）。
- 达到限制后保存进度、取消未完成分支并收集确认、交付当前结果与剩余事项；失败与取消前已发生的消耗也要记账（chapter10.md L594）。

## 先做什么

- **Node ≥ 23.6**（类型擦除直跑 `.ts`，Node v26.4.0 实测；22.18–23.5 加 `--experimental-strip-types`，分界口径与本仓其余 demo README 一致）。
- 不需要本地 LLM 服务（`needsLLM=false`，所有"成员"都是确定性异步函数，无网络调用）；不需要安装依赖（只用 `node:fs`/`node:path`）。

## 后做什么

```bash
cd /Users/a/Downloads/agent-book/agent-lab/demos/10-budget-guard
node main.ts
```

- 可选参数：无。非交互，全自动跑完三个场景，总时长约 2 秒。
- 安全点文件写在 `sandbox/checkpoints/{a,b,c}/`（每次运行前清空重建），一切写入都限制在该 sandbox 内。

## 会得到什么结果

```text
# 输出要点节选（「← [x]」为本 README 标注，非 demo 输出）
[1] 护栏配置：totalBudget=400 / maxDepth=3 / maxConcurrent=4 / maxCreated=12 /
    perTaskTimeout=2000ms / gracefulDeadline=500ms
[2] 场景A（无护栏对照）：13/13 全部完成；总创建数 13；总 token 1040；并发峰值 13   ← [a]
    外推第 4/5 层派生：40/121 成员，3200/9680 token
[3] 场景B（护栏启用）：@约310ms gc-3 第 1 次 spend(40) 落地，总额触达 400/400
    → [!] 护栏触发：totalBudget                                   ← [b]
    child-3、gc-1、gc-2 在安全点优雅终止并返回 ack（各有 phase-1 + graceful-stop 两份 checkpoint）← [c]
    stubborn 分支 gc-3 忽略优雅取消，第 2 次 spend 被拒后继续写未保存产物，
    超 500ms 优雅期限被 [kill] 强制终止                            ← [d]
    [resid] 残留检查：2 处未保存写入（丢失，需补偿）
    gc-4…gc-9 六个排队任务未开始即取消
    账本合计 400/400 ✓：root/child-1/child-2 各 80，
    child-3/gc-1/gc-2/gc-3 各 40（被取消分支消耗照记）             ← [e]
    交付清单：已完成 3 / 优雅终止可恢复 3 / 强制终止 1 / 未开始 6；
    剩余事项=6 个未派工分支 + 4 个半途分支的第 2 段；预算 0，
    恢复需换独立凭据（书 L596）                                    ← [f]
    其余护栏 armed 未触发：maxDepth 3 / maxCreated 12 / maxConcurrent 峰值 4 /
    perTaskTimeout 最长 ~504ms——预算最先触达                        ← [h]
[4] 场景C：[warn] bg-1 无父级监控；@约123ms 显式取消 p1
    [skip] bg-1 为独立生命周期上下文任务，父级取消不传播            ← [g]
    p1 安全点优雅终止（40 token）；bg-1 无关跑完（80 token）；总账 120
[5] demo 完成（退出码 0）
```

数字稳定性：@Nms 是相对 runtime 起点的墙钟毫秒数，输出顺序确定、绝对值逐次浮动（约310/约123/约504 只是本轮示例）；忽略 @Nms 后其余输出逐字节一致。

## 观察什么

- 看输出 [a][b]：同一棵树只差护栏开关——A 烧完 1040、13 个全跑完，B 在 400 停机（chapter10.md L592）；并发额度是"超额排队"而非"超额拒绝"（main.ts:99），A 峰值 13、B 压到 4，排队分支零消耗。
- 看输出 [e]：账本两条不变量——合计恰好 400（触达即停，最后一步 spend 已落地）；被取消/被杀分支的消耗不抹去，gc-3 status=killed 但 40 照记（chapter10.md L207/L594）。
- 看输出 [c][d]：同一信号三种命运——三个分支安全点停下留档，gc-3 装聋被杀，排队六个未开始即取消（0 消耗）；杀掉的代价不是 40 token（已记账），是未落 checkpoint 的进度丢失加残留补偿（chapter10.md L201）。
- 看输出 [f]：交付"当前结果与剩余事项"——已完成 3，剩余=6 个未派工分支加 4 个半途分支的第 2 段；预算 0，恢复需换独立凭据（chapter10.md L594/L596）。
- 看输出 [g]：取消沿创建树向下，但独立生命周期分支不传播——父死它照跑、80 token 无人审批照记，这正是"避免无人管理的 Agent 继续消耗预算"要防的洞（chapter10.md L203）。
- 看输出 [h]：护栏触发时机对参数敏感——本树恰是 totalBudget 先触达，预算调大就轮到 maxCreated/perTaskTimeout；B 只交付 3 个完整分支，半途恢复依赖 checkpoint 质量。

## 学习到了什么

| 机制 | 本 demo | Pi 的做法 | 为什么不同 |
| --- | --- | --- | --- |
| 预算账本 | runtime spend 记账、触达即停（chapter10.md L207；main.ts:156-170） | 无内置额度系统，以启动者的用户与进程权限运行（pi/README.md:90-92） | 额度扣减属应用层，harness 不预设 |
| 强制终止 | 超期未 ack 才动用，改状态字段 + 残留检查（main.ts:213/:225-238） | 外层边界四模式：Gondolin extension / Plain Docker / OpenShell + Docker Sandboxes（pi/README.md:92-96） | 真正杀进程、撤凭据要靠容器化外层，demo 只能模拟 |
| 取消传播 | requestCancel 沿 parent.children 递归（main.ts:215-223） | 无内置 sub-agent 任务树（pi/README.md:19） | 任务树是编排层概念，Pi 默认只有单 Agent |
| 整场实验两问（chapter10.md L598） | 单进程账本 + 双强度终止答"花了多少、何时停" | 外层容器答"能访问什么、能否一次断电"（pi/README.md:92-96） | 两层各答一半，只看单个子任务是否按时结束回答不了 |

权衡：创建类护栏"将超额即拒绝"、预算"触达即停"——已发出的调用无法收回，未启动的 spawn 可以不批，不对称是有意的。边界：账本是应用层同步扣减，真实系统要调用前后各记一次并持久化；优雅取消依赖任务愿意在安全点检查，gc-3 证明前提可被打破，强制强度+残留检查是兜底而非可选项；perTaskTimeout 本树永不触发（最长 ~504ms < 2000ms），防的是单分支卡死；调度用单事件循环 FIFO（main.ts:83-100），固定树使输出顺序确定（规格注记见 main.ts:19-22）。

出处：书 `ai-agent-book/book/chapter10.md` L199-207（L201/L203/L205-207）、L590-600（L592/L594/L596/L598）；demo `main.ts:19-22、:83-100、:99、:156-170、:190-197、:213、:215-223、:225-238、:323-330`；Pi `pi/README.md:90-92、:92-96`（containerization.md 方法表另含 Docker Sandboxes，共四模式）。
