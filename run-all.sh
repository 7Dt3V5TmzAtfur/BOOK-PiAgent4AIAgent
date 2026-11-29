#!/usr/bin/env bash
#
# run-all.sh —— agent-lab 一键回归：依次运行 demo，逐项打印 退出码/耗时/末行，结尾汇总「通过 N/M」。
#
# 用法
#   ./run-all.sh                只跑确定性 demo（不依赖本地 LLM；GitHub Actions CI 用这份）
#   ./run-all.sh --include-llm  连 LLM demo 一起跑（需本地 OpenAI 兼容端点 127.0.0.1:3065/v1）
#   ./run-all.sh --help         显示帮助
#
# 名单判定依据（显式写死在下方数组里，便于人审）
#   来源：仓库根 README.md「目录」表的「是否需 LLM」列 + 各 demo 自己 README 的「后做什么」段（核对参数名）。
#   「否」  = 纯本地确定性，不发网络请求          → 默认跑，无参数。
#   「可选」= 默认离线确定性运行                  → 默认跑；带离线参数的用参数（见下方注释）：
#             · 03-rag         --no-llm     （--no-llm 时只出检索，秒级）
#             · 03-agentic-rag --scripted   （完全离线：内置固定查询序列与固定回答重放）
#             · 02-ablation / 03-harness-loop / 06-events / 06-async-compat
#               默认即脚本模式（LLM 由 --live 或 AGENT_LLM_API_KEY 环境变量另开），不加参数。
#   「是」  = 默认调用本地 LLM                    → 默认跳过，--include-llm 时按默认（真模型）模式纳入。
#             注：其中四个自带离线开关，按目录表口径仍归 LLM 类，此处仅备查——
#             02-state-bar --dry-run、03-contextual-retrieval --no-llm、
#             09-trajectory-verifier --no-llm、09-retry-policy --replay。
#   99-capstone 不在目录表内：main.ts 硬编码 127.0.0.1:3065 端点，属 LLM 类（目录不存在时自动跳过）。
#
# 环境要求与实现说明
#   Node ≥ 23.6（起可直跑 .ts，脚本开头检查并给出友好报错）；perl（macOS/Linux 自带，
#   用于高精度计时与 90 秒软超时：到点 SIGTERM，宽限 5 秒后 SIGKILL，超时按失败计，退出码 124）。
#   每个 demo 的完整输出写入临时日志目录（结尾打印路径），本脚本只打印紧凑表格。

set -u
cd "$(dirname "$0")" || { echo "错误: 无法进入脚本所在目录" >&2; exit 1; }

TIMEOUT_SECS=90
INCLUDE_LLM=0

usage() {
  cat <<'EOF'
用法: ./run-all.sh [--include-llm] [--help]

  （无参数）      只跑确定性 demo —— 纯本地、不发网络请求，CI 用这份
  --include-llm   连 LLM demo 一起跑 —— 需本地 OpenAI 兼容端点 127.0.0.1:3065/v1
  --help          显示本帮助

名单与口径见脚本头部注释（依据 README 目录表「是否需 LLM」列 + 各 demo README「后做什么」段）。
EOF
}

for arg in "$@"; do
  case "$arg" in
    --include-llm) INCLUDE_LLM=1 ;;
    -h|--help)     usage; exit 0 ;;
    *)             echo "错误: 未知参数 $arg" >&2; usage >&2; exit 2 ;;
  esac
done

# ---------- Node ≥ 23.6 检查（.ts 直跑能力） ----------
NODE_MIN_MAJOR=23
NODE_MIN_MINOR=6
if ! command -v node >/dev/null 2>&1; then
  echo "错误: 未找到 node。本实验场所有 demo 都是零 npm 依赖、用 node 直接运行的 TypeScript，" >&2
  echo "      请先安装 Node.js ≥ ${NODE_MIN_MAJOR}.${NODE_MIN_MINOR}（Node 23.6 起可直跑 .ts）。" >&2
  exit 1
fi
NODE_VER=$(node -p 'process.versions.node' 2>/dev/null) || \
  { echo "错误: node 存在但无法执行（读取 process.versions.node 失败），请检查 node 安装是否完好。" >&2; exit 1; }
NODE_VER=${NODE_VER#v}   # 容错：兼容带 v 前缀的输出
case "$NODE_VER" in
  [0-9]*.[0-9]*.[0-9]*) ;;   # 形如 x.y.z
  *) echo "错误: 无法解析 node 版本号「${NODE_VER}」，请检查 node 安装是否完好。" >&2; exit 1 ;;
esac
NODE_MAJOR=${NODE_VER%%.*}
NODE_MINOR=${NODE_VER#*.}; NODE_MINOR=${NODE_MINOR%%.*}
if [ "$NODE_MAJOR" -lt "$NODE_MIN_MAJOR" ] || \
   { [ "$NODE_MAJOR" -eq "$NODE_MIN_MAJOR" ] && [ "$NODE_MINOR" -lt "$NODE_MIN_MINOR" ]; }; then
  echo "错误: 当前 Node ${NODE_VER} 过旧 —— 本实验场要求 Node ≥ ${NODE_MIN_MAJOR}.${NODE_MIN_MINOR}（原生 type stripping 直跑 .ts）。" >&2
  echo "      请升级后再跑，例如：nvm install 24 && nvm use 24（或 fnm/frankenstein 等价命令）。" >&2
  exit 1
fi

# ---------- demo 名单（entry 格式 "目录名|额外参数"，参数为空则不加） ----------
# 每行注释 = README 目录表「是否需 LLM」列的原文，供人审对照。顺序 = 目录表章节顺序。

# 确定性 demo：默认与 CI 都跑
DETERMINISTIC=(
  "02-ablation|"                # 可选（默认脚本模型）
  "03-harness-loop|"            # 可选（默认脚本模型）
  "04-guardrails|"              # 否
  "05-orchestration|"           # 否（常量仅备查，代码不调用）
  "03-executable-memory|"       # 否
  "03-rag|--no-llm"             # 可选（--no-llm 时只出检索）
  "03-agentic-rag|--scripted"   # 可选（服务未启动也能跑；README「后做什么」：--scripted 完全离线）
  "04-mcp|"                     # 否
  "04-idempotency|"             # 否
  "04-delegate|"                # 否（确定性裁判）
  "05-edit-routes|"             # 否
  "05-guardrails|"              # 否
  "05-error-recovery|"          # 否
  "06-events|"                  # 可选（--live 才用 LLM；默认全脚本化）
  "06-ingress|"                 # 否
  "06-backlog|"                 # 否
  "06-async-compat|"            # 可选（--live 才用 LLM；默认 t0–t6 全自动）
  "06-recovery|"                # 否
  "07-env-reset|"               # 否
  "07-paired-stats|"            # 否（常量仅备查，未使用）
  "07-attrib-prefix|"           # 否
  "08-sft-export|"              # 否
  "08-loss-mask|"               # 否
  "08-task-verify|"             # 否
  "08-preference-pair|"         # 否
  "09-knowledge-distillation|"  # 否（main.ts 转发 distill.ts）
  "09-memory-versioning|"       # 否
  "10-multi|"                   # 否
  "10-optimistic-lock|"         # 否
  "10-review-loop|"             # 否
  "10-budget-guard|"            # 否（常量仅备查，未使用）
  "10-handoff-chain|"           # 否
)

# LLM demo：默认跳过，--include-llm 时按默认（真模型）模式纳入
LLM=(
  "01-loop|"                    # 是（无回退）
  "02-kv-cache|"                # 是（无回退，透明重试）
  "02-skills-loader|"           # 是（带回退）
  "02-compactor|"               # 是（带回退）
  "02-state-bar|"               # 是（--dry-run 可离线，但默认调用 LLM）
  "02-injection-boundary|"      # 是（带回退）
  "03-memory|"                  # 是（无回退）
  "03-contextual-retrieval|"    # 是（--no-llm 可离线，但默认调用 LLM）
  "04-tool-pipe|"               # 是（阶段二需要；不可达时阶段一照常）
  "04-discovery|"               # 是（无回退）
  "05-coding-tools|"            # 是（无回退）
  "05-codemode|"                # 是（带回退）
  "07-eval|"                    # 是（无回退）
  "07-rubric-judge|"            # 是（带回退）
  "09-skill-evolution|"         # 是（无回退）
  "09-trajectory-verifier|"     # 是（--no-llm 可离线；带回退）
  "09-retry-policy|"            # 是（带回退；--replay 强制回放）
  "99-capstone|"                # 不在目录表；硬编码 127.0.0.1:3065，属 LLM 类
)

if [ "$INCLUDE_LLM" -eq 1 ]; then
  ALL=("${DETERMINISTIC[@]}" "${LLM[@]}")
else
  ALL=("${DETERMINISTIC[@]}")
fi
TOTAL=${#ALL[@]}

# ---------- 计时与软超时 ----------
now() { perl -MTime::HiRes=time -e 'printf "%.3f", time'; }

# run_with_timeout <秒数> <命令...>：软超时包裹。到点 SIGTERM，宽限 5 秒后 SIGKILL，退出码 124。
run_with_timeout() {
  perl -e '
    use POSIX qw(:sys_wait_h);
    my $limit = shift @ARGV;
    defined(my $pid = fork()) or die "fork: $!";
    if ($pid == 0) { exec(@ARGV) or die "exec $ARGV[0]: $!"; }
    local $SIG{ALRM} = sub {
      kill "TERM", $pid;
      my $waited = 0;
      while ($waited < 5 && waitpid($pid, WNOHANG) == 0) {
        select(undef, undef, undef, 0.1); $waited += 0.1;
      }
      if (waitpid($pid, WNOHANG) == 0) { kill "KILL", $pid; waitpid($pid, 0); }
      print STDERR "\n[run-all] 超过 ${limit}s 软超时，进程已终止\n";
      exit 124;
    };
    alarm $limit;
    waitpid($pid, 0);
    exit(128 + ($? & 127)) if ($? & 127);   # 被信号终止（非超时路径）
    exit($? >> 8);
  ' "$@"
}

# ---------- 逐个运行 ----------
LOGDIR=$(mktemp -d "${TMPDIR:-/tmp}/agent-lab-run.XXXXXX")
T_START=$(now)
i=0; pass=0; fail=0; skip=0
FAILED_ROWS=""

echo "════ agent-lab 一键回归 ════"
if [ "$INCLUDE_LLM" -eq 1 ]; then
  echo "模式: 确定性 ${#DETERMINISTIC[@]} + LLM ${#LLM[@]} = ${TOTAL} 个（LLM demo 按真模型模式跑，需端点 127.0.0.1:3065/v1）"
else
  echo "模式: 仅确定性 demo ×${TOTAL}（LLM demo ${#LLM[@]} 个跳过；加 --include-llm 可纳入）"
fi
echo "Node: ${NODE_VER}   超时: ${TIMEOUT_SECS}s/demo   日志目录: ${LOGDIR}"
echo

for entry in "${ALL[@]}"; do
  dir=${entry%%|*}
  args=${entry#*|}
  i=$((i + 1))

  if [ ! -f "demos/$dir/main.ts" ]; then
    printf '[%2d/%2d] 跳过   %-26s demos/%s/main.ts 不存在\n' "$i" "$TOTAL" "$dir" "$dir"
    skip=$((skip + 1))
    continue
  fi

  LOG="$LOGDIR/$dir.log"
  t0=$(now)
  if [ -n "$args" ]; then
    run_with_timeout "$TIMEOUT_SECS" node "demos/$dir/main.ts" "$args" >"$LOG" 2>&1
  else
    run_with_timeout "$TIMEOUT_SECS" node "demos/$dir/main.ts" >"$LOG" 2>&1
  fi
  rc=$?
  t1=$(now)
  dur=$(perl -e 'printf "%.1f", $ARGV[1] - $ARGV[0]' "$t0" "$t1")

  if [ "$rc" -eq 124 ]; then status="超时"; label="退出码124"
  elif [ "$rc" -eq 0 ];    then status="ok";   label="退出码 0 "
  else                          status="失败"; label="退出码 $rc"
  fi

  last_line=$(grep -v '^[[:space:]]*$' "$LOG" 2>/dev/null | tail -n 1)
  if [ -n "$last_line" ]; then
    last_show=$(perl -CSDA -e '
      my $s = shift @ARGV;
      $s =~ s/\s+/ /g; $s =~ s/^\s|\s$//g;
      $s = substr($s, 0, 64) . "…" if length($s) > 64;
      print $s;
    ' "$last_line")
  else
    last_show="(无输出)"
  fi

  name="$dir"
  [ -n "$args" ] && name="$dir $args"
  printf '[%2d/%2d] %-4s %-26s %-8s %6ss  末行: %s\n' "$i" "$TOTAL" "$status" "$name" "$label" "$dur" "$last_show"

  if [ "$rc" -eq 0 ]; then
    pass=$((pass + 1))
  else
    fail=$((fail + 1))
    FAILED_ROWS="${FAILED_ROWS}  ${name}  ${label}  日志 ${LOG}"$'\n'
  fi
done

# ---------- 汇总 ----------
T_TOTAL=$(perl -e 'printf "%.1f", $ARGV[1] - $ARGV[0]' "$T_START" "$(now)")
ATTEMPTED=$((TOTAL - skip))
echo
echo "──── 汇总 ────"
if [ "$fail" -gt 0 ]; then
  echo "失败清单:"
  printf '%s' "$FAILED_ROWS"
  echo
fi
echo "通过 ${pass}/${ATTEMPTED}（失败 ${fail}，跳过 ${skip}）   总耗时 ${T_TOTAL}s   完整日志 ${LOGDIR}"

if [ "$fail" -gt 0 ]; then
  exit 1
fi
exit 0
