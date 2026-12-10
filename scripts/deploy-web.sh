#!/usr/bin/env bash
# 发布面板前端产物：把构建好的 `web/dist` 原子替换到 `static_dir`。
#
# ## 为什么需要它（而不是 `rm -rf web && cp -a dist web`）
#
# 面板前端与模块 UI 扩展曾经住在同一个目录里：
#
#     <static_dir>/index.html、assets/…        ← 面板自己的产物
#     <static_dir>/panel-extensions/<id>/…     ← **各模块自己的产物**
#
# 发布面板的唯一动作是整目录替换，于是每发一次面板就顺手删光全部模块界面。
# 界面上只表现成「全部 N 个扩展加载失败」，而 Core 里模块一切正常（清单照发、
# 日志无异常）——排查方向会被引到版本握手/import map 上。2026-12-07 与
# 2026-12-10 各踩一次。
#
# 现在扩展住在 `static_dir` 的**兄弟目录**（`extensions_dir`，见
# `echo-web-server` 的 `[server] extensions_dir`），本脚本负责：
#
#   1. 把旧布局里的 `<static_dir>/panel-extensions` 搬去新根（一次性迁移）；
#   2. 只替换面板产物，**绝不**删 `extensions_dir`；
#   3. 原子替换：先落到同级的临时目录，再两次 rename，中途失败可回滚。
#
# ## 用法
#
#     scripts/deploy-web.sh [--static-dir DIR] [--extensions-dir DIR] [--source DIR]
#                           [--dry-run]
#
# 缺省值与安装布局一致：`$HOME/.local/libexec/echo-agent-panel/{web,panel-extensions}`。
# 装到别处时用参数或环境变量（`ECHO_PANEL_STATIC_DIR` / `ECHO_PANEL_EXTENSIONS_DIR`）。

set -Eeuo pipefail

PREFIX=${ECHO_PREFIX:-"$HOME/.local"}
STATIC_DIR=${ECHO_PANEL_STATIC_DIR:-"$PREFIX/libexec/echo-agent-panel/web"}
EXTENSIONS_DIR=${ECHO_PANEL_EXTENSIONS_DIR:-"$(dirname -- "$STATIC_DIR")/panel-extensions"}
SOURCE_DIR="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
DRY_RUN=0
KEEP_BACKUPS=${ECHO_KEEP_BACKUPS:-2}

usage() {
    cat <<'EOF'
Usage: scripts/deploy-web.sh [options]

Atomically replace the Panel frontend (web/dist) at --static-dir, without
touching module UI extensions (--extensions-dir, a SIBLING of static-dir).

Options:
  --static-dir DIR       Where the Panel frontend is served from.
                         Default: $ECHO_PANEL_STATIC_DIR or
                         ~/.local/libexec/echo-agent-panel/web
  --extensions-dir DIR   Where module UI extensions live. Default: sibling
                         directory "panel-extensions" of --static-dir.
  --source DIR           Source checkout (reads DIR/web/dist). Default: repo root
                         of this script.
  --dry-run              Print the plan, change nothing.
  -h, --help             Show this help
EOF
}

while (($#)); do
    case "$1" in
        --static-dir)
            STATIC_DIR=${2:?--static-dir needs a value}
            EXTENSIONS_DIR="$(dirname -- "$STATIC_DIR")/panel-extensions"
            shift 2
            ;;
        --extensions-dir)
            EXTENSIONS_DIR=${2:?--extensions-dir needs a value}
            shift 2
            ;;
        --source)
            SOURCE_DIR=${2:?--source needs a value}
            shift 2
            ;;
        --dry-run)
            DRY_RUN=1
            shift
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

DIST_DIR="$SOURCE_DIR/web/dist"
if [[ ! -f "$DIST_DIR/index.html" ]]; then
    echo "✗ 构建产物缺失：$DIST_DIR/index.html（先在 $SOURCE_DIR/web 跑 npm run build）" >&2
    exit 1
fi

echo "==> 面板前端 → $STATIC_DIR"
echo "==> 模块扩展根 → $EXTENSIONS_DIR（本脚本不写它）"

# ── ① 旧布局迁移（一次性，且**不删**旧副本） ───────────────────────────
#
# 旧部署把扩展放在 `<static_dir>/panel-extensions/`。搬去兄弟目录之后，替换
# `static_dir` 就再也碰不到它。已有新根时**合并**而不是覆盖：新根里的同名目录
# 优先保留（它更新），旧根里多出来的补进去。
#
# 旧副本在替换后**会补一份回去**（见步骤 ③）：正在运行的那个二进制可能还是
# 老版本（只认旧布局），而"发布静态产物"与"换二进制"往往不是同一动作——不补的
# 话，老进程的界面会立刻全红而新进程根本没启动（实测踩过一次：只跑本脚本，
# 当前面板的 4 个扩展一起 404）。
LEGACY="$STATIC_DIR/panel-extensions"
if [[ -d "$LEGACY" ]]; then
    echo "==> 迁移旧布局扩展：$LEGACY → $EXTENSIONS_DIR"
    if ((DRY_RUN)); then
        echo "    （dry-run：跳过）"
    else
        mkdir -p "$EXTENSIONS_DIR"
        # `cp -an`：不覆盖已存在（新）的同名文件；`-p` 保时间戳（ETag 用得到）。
        cp -a -n "$LEGACY/." "$EXTENSIONS_DIR/" 2>/dev/null || cp -a "$LEGACY/." "$EXTENSIONS_DIR/"
    fi
fi

# ── ② 原子替换面板产物 ───────────────────────────────────────────────────
#
# 三步：落到临时目录 → 旧目录改名成备份 → 新目录改名到位。中间任何一步失败，
# 旧目录都还在（只是名字变了），下面 `trap` 会把它改回来。
parent_dir=$(dirname -- "$STATIC_DIR")
mkdir -p "$parent_dir"
staging=""
backup=""

cleanup() {
    local rc=$?
    if [[ -n "$staging" && -d "$staging" ]]; then
        rm -rf "$staging"
    fi
    # 失败且已把旧目录挪走 → 复原，避免"面板目录不存在"这种更坏的状态。
    if ((rc != 0)) && [[ -n "$backup" && -d "$backup" && ! -d "$STATIC_DIR" ]]; then
        mv -- "$backup" "$STATIC_DIR" || true
        echo "↩  已回滚面板前端目录" >&2
    fi
    exit $rc
}
trap cleanup EXIT

if ((DRY_RUN)); then
    echo "    （dry-run：将替换 $STATIC_DIR，保留 $EXTENSIONS_DIR）"
    exit 0
fi

staging=$(mktemp -d "$parent_dir/web.staging.XXXXXX")
cp -a "$DIST_DIR/." "$staging/"

if [[ -d "$STATIC_DIR" ]]; then
    backup="$parent_dir/web.rollback.$$"
    mv -- "$STATIC_DIR" "$backup"
fi
mv -- "$staging" "$STATIC_DIR"
staging=""

# 替换成功：清掉本次的备份，只保留最近 N 份历史（面板是只读产物，回滚靠版本
# 管理而不是这些目录——留几份只是给"刚发完发现不对"留一条手边的路）。
if [[ -n "$backup" ]]; then
    rm -rf "$backup"
    backup=""
fi
mapfile -t old_backups < <(find "$parent_dir" -maxdepth 1 -type d -name 'web.bak-*' -printf '%T@ %p\n' 2>/dev/null |
    sort -rn | awk '{print $2}')
if ((${#old_backups[@]} > KEEP_BACKUPS)); then
    for stale in "${old_backups[@]:KEEP_BACKUPS}"; do
        rm -rf -- "$stale"
    done
fi

# ── ③ 旧布局兜底副本（给尚未重启的老进程） ─────────────────────────────
#
# 新二进制读 `extensions_dir`；老二进制（升级前那个进程）只读
# `static_dir/panel-extensions`。刚替换完 static_dir，那份副本已经没了——把它
# 从新根补回去，两个版本就都能服务，发布静态产物不再打断正在跑的面板。
#
# 代价是磁盘上多一份（几 MB）。确认升级完成（重启过 Core）之后删掉即可，本脚本
# 下次发布还会再补一份——直到你不再需要它。
if [[ -d "$EXTENSIONS_DIR" ]]; then
    mkdir -p "$STATIC_DIR/panel-extensions"
    cp -a -n "$EXTENSIONS_DIR/." "$STATIC_DIR/panel-extensions/" 2>/dev/null || true
fi

# ── ④ 落地自检：面板壳在，扩展根没被动过 ────────────────────────────────
if [[ ! -f "$STATIC_DIR/index.html" ]]; then
    echo "✗ 替换后 $STATIC_DIR/index.html 不存在" >&2
    exit 1
fi
ready=0
broken=()
if [[ -d "$EXTENSIONS_DIR" ]]; then
    while IFS= read -r dir; do
        if [[ -f "$dir/index.js" ]]; then
            ready=$((ready + 1))
        else
            broken+=("$(basename -- "$dir")")
        fi
    done < <(find "$EXTENSIONS_DIR" -mindepth 1 -maxdepth 1 -type d)
fi
echo "✓ 面板前端已更新：$STATIC_DIR"
echo "✓ 模块扩展完好：$ready 个（$EXTENSIONS_DIR）"
if ((${#broken[@]})); then
    echo "⚠ 以下扩展目录缺少 index.js（界面会显示加载失败）：${broken[*]}" >&2
    echo "   补部署：bash $(dirname -- "${BASH_SOURCE[0]}")/deploy-extensions.sh" >&2
fi
echo
echo "面板是静态服务、逐请求读盘，**不需要重启**；浏览器强刷或设置页「重新加载扩展」即可。"
