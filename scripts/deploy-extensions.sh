#!/usr/bin/env bash
# 部署模块 UI 扩展 bundle：各模块 `panel-ui/dist` → `<extensions_dir>/<模块 id>/`。
#
# ## 为什么需要它
#
# Panel 的扩展是**运行期**加载的：模块 mount 时向 Core 登记一个 bundle 路径
# （`panel-extensions/<id>/index.js`），面板启动后按这个路径 `import()`。路径是
# 编译期常量，磁盘上那个文件就是全部真相——所以"面板看起来正常、只是某几个
# 模块的入口没了"这种故障，Core 侧完全无感（清单照发、日志无异常），只有浏览器
# 里一个 404。
#
# 本脚本是**唯一**把模块产物放上去的地方，`--check` 是"有没有丢"的判据，
# 供 `update.sh` 的快路径与自检复用。
#
# ## 扩展清单从哪来
#
# 不猜、不扫描源码树：每台机器的模块装在哪儿只有它自己知道。清单是一个纯文本
# 文件，每行 `模块 id=/path/to/module-repo`（`#` 开头为注释）：
#
#     echo-agent.workspace=/root/src/agent-module-workspace
#     echo-agent.prodoc=/root/work/agent-module-prodoc
#
# 位置：`$ECHO_PANEL_EXTENSIONS_FILE`，或
# `$HOME/.config/echo-agent-panel/extensions.list`。
#
# 清单**不存在**是合法状态（没装任何带界面的模块）：脚本返回 0，不做事。
#
# ## 用法
#
#     scripts/deploy-extensions.sh [--check] [--extensions-dir DIR] [--file LIST]
#
# 退出码：0 = 全部就位（或无事可做）；1 = 有缺失/过旧（`--check` 下即"需要修"）。

set -Eeuo pipefail

PREFIX=${ECHO_PREFIX:-"$HOME/.local"}
EXTENSIONS_DIR=${ECHO_PANEL_EXTENSIONS_DIR:-"$PREFIX/libexec/echo-agent-panel/panel-extensions"}
LIST_FILE=${ECHO_PANEL_EXTENSIONS_FILE:-"$HOME/.config/echo-agent-panel/extensions.list"}
CHECK_ONLY=0

usage() {
    cat <<'EOF'
Usage: scripts/deploy-extensions.sh [options]

Copy each module's `panel-ui/dist` into `<extensions-dir>/<module id>/`.

Options:
  --check                Compare instead of copying; exit 1 if anything is
                         missing or stale ("needs repair").
  --extensions-dir DIR   Target root. Default: $ECHO_PANEL_EXTENSIONS_DIR or
                         ~/.local/libexec/echo-agent-panel/panel-extensions
  --file LIST            Extension list (one `id=/path/to/repo` per line).
                         Default: $ECHO_PANEL_EXTENSIONS_FILE or
                         ~/.config/echo-agent-panel/extensions.list
  -h, --help             Show this help
EOF
}

while (($#)); do
    case "$1" in
        --check)
            CHECK_ONLY=1
            shift
            ;;
        --extensions-dir)
            EXTENSIONS_DIR=${2:?--extensions-dir needs a value}
            shift 2
            ;;
        --file)
            LIST_FILE=${2:?--file needs a value}
            shift 2
            ;;
        -h | --help)
            usage
            exit 0
            ;;
        *)
            echo "unknown option: $1" >&2
            usage >&2
            exit 2
            ;;
    esac
done

if [[ ! -f "$LIST_FILE" ]]; then
    # 合法状态：这个部署没装带界面的模块。`--check` 也返回 0 —— 否则
    # `update.sh` 每次都判"需要修复"，白跑一遍完整构建。
    if ((CHECK_ONLY)); then
        exit 0
    fi
    echo "==> 未找到扩展清单（$LIST_FILE），跳过（没有带界面的模块）"
    exit 0
fi

rc=0
deployed=0
missing=0
stale=0

while IFS= read -r line || [[ -n "$line" ]]; do
    line=${line%%#*}
    line=$(echo "$line" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
    [[ -z "$line" ]] && continue
    if [[ "$line" != *=* ]]; then
        echo "⚠  忽略格式不对的行（应为 id=/path）：$line" >&2
        continue
    fi
    id=${line%%=*}
    repo=${line#*=}
    id=$(echo "$id" | sed -e 's/[[:space:]]//g')
    repo=$(echo "$repo" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
    # id 直接当目录名用：含 `/` 或 `..` 会把产物写到 extensions_dir 之外。
    if [[ -z "$id" || "$id" == */* || "$id" == *..* ]]; then
        echo "✗  模块 id 非法：$id" >&2
        rc=1
        continue
    fi
    src="$repo/panel-ui/dist/index.js"
    dst="$EXTENSIONS_DIR/$id/index.js"

    if [[ ! -f "$src" ]]; then
        echo "⚠  $id：源码产物缺失（$src）——先在 $repo/panel-ui 跑 npm run build" >&2
        missing=$((missing + 1))
        rc=1
        continue
    fi

    if ((CHECK_ONLY)); then
        if [[ ! -f "$dst" ]]; then
            echo "✗  $id：未部署（$dst 不存在）"
            missing=$((missing + 1))
            rc=1
        elif ! cmp -s "$src" "$dst"; then
            echo "✗  $id：已部署的是旧产物（sha 不同）"
            stale=$((stale + 1))
            rc=1
        else
            echo "✓  $id"
            deployed=$((deployed + 1))
        fi
        continue
    fi

    mkdir -p "$EXTENSIONS_DIR/$id"
    cp -a "$repo/panel-ui/dist/." "$EXTENSIONS_DIR/$id/"
    echo "✓  $id → $EXTENSIONS_DIR/$id"
    deployed=$((deployed + 1))
done <"$LIST_FILE"

if ((CHECK_ONLY)); then
    if ((rc == 0)); then
        echo "扩展产物就位（$deployed 个）"
    else
        echo "扩展产物需要修复：缺 $missing，过旧 $stale" >&2
        echo "  修复：bash $(dirname -- "${BASH_SOURCE[0]}")/deploy-extensions.sh" >&2
    fi
    exit $rc
fi

echo
echo "已部署 $deployed 个扩展 → $EXTENSIONS_DIR"
echo "面板**不需要重启**：设置 → 概览 →「重新加载扩展」，或整页刷新。"
echo "逐个自检：curl -s -o /dev/null -w '%{http_code}\\n' http://127.0.0.1:8080/panel-extensions/<id>/index.js"
exit $rc
