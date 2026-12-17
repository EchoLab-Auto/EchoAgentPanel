#!/usr/bin/env bash
set -Eeuo pipefail

PROJECT_ROOT=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
DATA_HOME=${XDG_DATA_HOME:-"$HOME/.local/share"}
STATE_HOME=${XDG_STATE_HOME:-"$HOME/.local/state"}
PREFIX=${ECHO_PREFIX:-"$HOME/.local"}

# Defaults mirror install.sh's installed layout, so a bare `scripts/update.sh`
# rebuilds and replaces the running installation. `--source` prefers this
# checkout when it has a Cargo.toml (covers dev worktrees with uncommitted
# changes), falling back to the managed source checkout.
DEFAULT_BINARY="$PREFIX/libexec/echo-agent-panel/echo-agent-panel-bin"
DEFAULT_STATIC_DIR="$PREFIX/libexec/echo-agent-panel/web"
DEFAULT_STATUS_FILE="$STATE_HOME/echo-agent-panel/update-status"
DEFAULT_SOURCE_DIR="$DATA_HOME/echo-agent-panel/source"

# ── 服务作用域 ──────────────────────────────────────────────────────────
# 本脚本最后要 `systemctl restart` 正在运行的 Panel；unit 在哪个作用域决定了
# 该敲 `systemctl` 还是 `systemctl --user`——两者是**两套互不可见的 manager**，
# 敲错不报权限错误，只报"查无此单元"，于是重启静默失败、状态写 failed，看着
# 像构建出错。
#
# 取值顺序：ECHO_SERVICE_SCOPE（install.sh 写进单元，唯一可信来源）>
# 单元文件探测（手工在 shell 里跑本脚本时没有 env）> user（历史默认）。
# 探测用**文件存在**而不是 is-active：服务停着时两个作用域都是 inactive。
resolve_service_scope() {
    case "${ECHO_SERVICE_SCOPE:-}" in
        system) echo system; return ;;
        user) echo user; return ;;
    esac
    if [[ -e /etc/systemd/system/echo-agent-panel.service ]]; then
        echo system
    else
        echo user
    fi
}
SERVICE_SCOPE=$(resolve_service_scope)
if [[ "$SERVICE_SCOPE" == system ]]; then
    SYSTEMCTL=(systemctl)
else
    SYSTEMCTL=(systemctl --user)
fi

SOURCE_DIR=""
BINARY=""
STATUS_FILE=""
STATIC_DIR=""
UPDATE_MODE=local

# 模块 UI 扩展工具的解析（`deploy-extensions.sh`）。
#
# 三个候选，按"这份脚本离真相有多近"排序：源码仓里的（随部署更新）、与本脚本
# 同级的（安装目录里复制过来的）、`redeploy-extensions.sh`（2026-12 之前手工
# 放在安装目录里的老脚本，仍兼容）。都没有时**什么都不做**并返回 0——这让
# "没装带界面的模块"的部署不受影响。
EXTENSIONS_TOOL=""
resolve_extensions_tool() {
    local candidate
    for candidate in \
        "$SOURCE_DIR/scripts/deploy-extensions.sh" \
        "$(dirname -- "${BASH_SOURCE[0]}")/deploy-extensions.sh" \
        "$(dirname -- "${BASH_SOURCE[0]}")/redeploy-extensions.sh"; do
        if [[ -f "$candidate" && -x "$candidate" ]]; then
            EXTENSIONS_TOOL="$candidate"
            return 0
        fi
    done
    EXTENSIONS_TOOL=""
    return 1
}

# 调用扩展工具；工具不存在时按"无事可做"成功返回。
run_extension_tool() {
    resolve_extensions_tool || return 0
    EXTENSIONS_DIR=$(dirname -- "$STATIC_DIR")/panel-extensions \
        "$EXTENSIONS_TOOL" "$@"
}
# 安装目录里保留多少个历史备份（`<binary>.bak-*` / `<binary>.rollback*` /
# `<static-dir>*.bak-*` 目录）。每次安装/更新都会留下一版旧的二进制与静态
# 目录，无人修剪时会持续堆积（实测 Core 侧一天内堆到 12 个 / 308 MiB）。
# 默认保留最近 4 个；可用 ECHO_KEEP_BACKUPS 覆盖（0 = 只留本次的 rollback）。
KEEP_BACKUPS=${ECHO_KEEP_BACKUPS:-4}

usage() {
    cat <<'EOF'
Usage: scripts/update.sh [options]

Rebuild EchoAgentPanel (Rust backend + Vue 3 frontend) and atomically replace
the installed binary and static frontend directory, then restart the Panel
service if it is running.

Options:
  --source <dir>      Source tree to build. Default: this checkout when it
                      contains Cargo.toml, else $HOME/.local/share/echo-agent-panel/source
  --binary <path>     Installed binary to replace. Default:
                      $HOME/.local/libexec/echo-agent-panel/echo-agent-panel-bin
  --static-dir <dir>  Installed frontend directory to replace. Default:
                      $HOME/.local/libexec/echo-agent-panel/web
  --status <path>     Update status file. Default:
                      $HOME/.local/state/echo-agent-panel/update-status
  --local             Build the source tree as-is, including uncommitted changes
                      (default). No fetch or merge is performed.
  --remote            Fetch and fast-forward the clean managed checkout before
                      building (requires network access and a clean checkout).
  -h, --help          Show this help
EOF
}

# 原始命令行：`--remote` 合并到含新脚本的版本后要重入（见下面 re-exec 段），
# 而解析循环按位置 shift 掉了，所以先留一份。
ORIGINAL_ARGS=("$@")

while (($#)); do
    case "$1" in
        --source)
            SOURCE_DIR=${2:-}
            shift 2
            ;;
        --binary)
            BINARY=${2:-}
            shift 2
            ;;
        --status)
            STATUS_FILE=${2:-}
            shift 2
            ;;
        --static-dir)
            STATIC_DIR=${2:-}
            shift 2
            ;;
        --local)
            UPDATE_MODE=local
            shift
            ;;
        --remote)
            UPDATE_MODE=remote
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            echo "error: unknown option: $1" >&2
            usage >&2
            exit 2
            ;;
    esac
done

if [[ -z "$SOURCE_DIR" ]]; then
    if [[ -f "$PROJECT_ROOT/Cargo.toml" ]]; then
        SOURCE_DIR="$PROJECT_ROOT"
    elif [[ -f "$DEFAULT_SOURCE_DIR/Cargo.toml" ]]; then
        SOURCE_DIR="$DEFAULT_SOURCE_DIR"
    else
        echo "error: --source is required (no Cargo.toml in $PROJECT_ROOT or $DEFAULT_SOURCE_DIR)" >&2
        usage >&2
        exit 2
    fi
fi
[[ -n "$BINARY" ]] || BINARY="$DEFAULT_BINARY"
[[ -n "$STATIC_DIR" ]] || STATIC_DIR="$DEFAULT_STATIC_DIR"
[[ -n "$STATUS_FILE" ]] || STATUS_FILE="$DEFAULT_STATUS_FILE"

STATE_DIR=$(dirname -- "$STATUS_FILE")
REVISION_FILE="$STATE_DIR/installed-revision"
LOCK_FILE="$STATE_DIR/update.lock"
PHASE=initializing
TARGET=unknown
ROLLBACK_ACTIVE=0
BIN_REPLACED=0
UPDATER_REPLACED=0
STATIC_REPLACED=0
ROLLBACK_BINARY=""
ROLLBACK_UPDATER=""
ROLLBACK_STATIC=""
temporary=""
FINALIZED=0

write_status() {
    local state=$1 message=$2 revision=${3:-unknown}
    local temporary="$STATUS_FILE.tmp"
    {
        printf 'state=%s\n' "$state"
        printf 'revision=%s\n' "$revision"
        printf 'message=%s\n' "$message"
        printf 'pid=%s\n' "$$"
        printf 'updated_at=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    } >"$temporary"
    mv -f "$temporary" "$STATUS_FILE"
}

# Restore the previous binary / updater / static dir / revision and restart the
# Panel service if it was active before this update. Best-effort.
# Keep only the N most recent backups in the install directory.
#
# Covers both kinds that accumulate next to the installed binary:
#   <binary>.bak-*          ← 手工部署/历史安装留下的二进制副本
#   <binary>.rollback*      ← 失败运行留下的回滚副本
#   <static-dir>.bak-*      ← 静态前端目录的历史副本（目录，按 du 计入）
# Retention default = 4 (env ECHO_KEEP_BACKUPS)。本次运行仍在使用的回滚副本
# （$ROLLBACK_BINARY / $ROLLBACK_STATIC）一律不动——失败时要靠它还原。
prune_backups() {
    local keep=$KEEP_BACKUPS
    if ! [[ "$keep" =~ ^[0-9]+$ ]]; then
        keep=4
    fi
    local dir
    dir=$(dirname -- "$BINARY")
    [[ -d "$dir" ]] || return 0
    local -a candidates=()
    local f
    shopt -s nullglob
    # 覆盖五类残留（都实测过会堆积）：
    #   <binary>.bak-*        手工部署/历史安装留下的二进制副本
    #   <binary>.rollback*    失败运行留下的回滚副本
    #   <binary>.old          更早期的命名习惯（不在 bak/rollback 之列，
    #                         2026-10 实测残留 4.8 MiB 未被任何规则覆盖）
    #   <static-dir>.bak-*    静态前端目录的历史副本
    #   <static-dir>.rollback* 被中断的更新留下的回滚目录
    #                         （`mktemp -d web.rollback.XXXXXX`，实测两份残留 2.2 MiB）
    for f in "$BINARY".bak-* "$BINARY".rollback* "$BINARY".old \
             "$STATIC_DIR".bak-* "$STATIC_DIR".rollback*; do
        if [[ -n "${ROLLBACK_BINARY:-}" && "$f" == "$ROLLBACK_BINARY" ]]; then
            continue
        fi
        if [[ -n "${ROLLBACK_STATIC:-}" && "$f" == "$ROLLBACK_STATIC" ]]; then
            continue
        fi
        candidates+=("$f")
    done
    shopt -u nullglob
    (( ${#candidates[@]} > keep )) || return 0
    local -a sorted=()
    # `ls -1t` 按 mtime 新→旧（时间戳后缀保证同秒内可比）。
    mapfile -t sorted < <(ls -1dt -- "${candidates[@]}" 2>/dev/null || true)
    local removed=0
    local i
    for (( i = keep; i < ${#sorted[@]}; i++ )); do
        rm -rf -- "${sorted[$i]}" && removed=$((removed + 1))
    done
    if (( removed > 0 )); then
        echo "pruned $removed old backup(s); kept $keep (ECHO_KEEP_BACKUPS)"
    fi
}

rollback_installation() {
    if [[ -n "$ROLLBACK_BINARY" && -x "$ROLLBACK_BINARY" ]]; then
        mv -f "$ROLLBACK_BINARY" "$BINARY" || true
    elif ((BIN_REPLACED)); then
        rm -f "$BINARY" || true
    fi
    if [[ -n "$ROLLBACK_UPDATER" && -f "$ROLLBACK_UPDATER" ]]; then
        mv -f "$ROLLBACK_UPDATER" "$(dirname -- "$BINARY")/update.sh" || true
    elif ((UPDATER_REPLACED)); then
        rm -f "$(dirname -- "$BINARY")/update.sh" || true
    fi
    if [[ -n "$ROLLBACK_STATIC" && -d "$ROLLBACK_STATIC" ]]; then
        rm -rf "$STATIC_DIR" || true
        mv -f "$ROLLBACK_STATIC" "$STATIC_DIR" || true
    elif ((STATIC_REPLACED)); then
        rm -rf "$STATIC_DIR" || true
    fi
    if [[ -n "${installed:-}" ]]; then
        revision_restore="${REVISION_FILE}.restore.$$"
        printf '%s\n' "$installed" >"$revision_restore"
        mv -f "$revision_restore" "$REVISION_FILE" || true
    else
        rm -f "$REVISION_FILE" || true
    fi
    if (( ${panel_was_active:-0} )); then
        "${SYSTEMCTL[@]}" restart echo-agent-panel.service >/dev/null 2>&1 || true
    fi
}

# Record a definitive failure state: roll back when something was already
# replaced, otherwise just mark the run as failed. Idempotent.
finalize_failure() {
    local code=$1 reason=$2
    if ((FINALIZED == 1)); then
        return
    fi
    FINALIZED=1
    trap - ERR EXIT
    set +e
    if ((BIN_REPLACED || UPDATER_REPLACED || STATIC_REPLACED)); then
        ROLLBACK_ACTIVE=1
        rollback_installation
        write_status rolled_back "$reason; restored previous installation" "${installed:-unknown}" || true
    else
        write_status failed "$reason" "${TARGET:-unknown}" || true
    fi
}

on_error() {
    local code=$?
    finalize_failure "$code" "update failed during $PHASE"
    exit "$code"
}
trap on_error ERR

on_exit() {
    local code=$?
    trap - EXIT ERR
    if [[ -n "$temporary" ]]; then
        rm -f "$temporary" 2>/dev/null || true
    fi
    if ((FINALIZED == 0)) && ((code != 0)); then
        set +e
        if ((BIN_REPLACED || UPDATER_REPLACED || STATIC_REPLACED)); then
            ROLLBACK_ACTIVE=1
            rollback_installation
            write_status rolled_back "update interrupted (exit $code) during $PHASE; restored previous installation" "${installed:-unknown}" || true
        else
            write_status failed "update interrupted (exit $code) during $PHASE" "${TARGET:-unknown}" || true
        fi
    fi
}
trap on_exit EXIT

install -d -m 755 "$STATE_DIR" "$(dirname -- "$BINARY")" "$(dirname -- "$STATIC_DIR")"
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
    write_status busy "another update is already running"
    FINALIZED=1
    exit 0
fi
# 例外：本进程是上一轮 `exec` 交棒来的（`ECHO_UPDATER_REEXEC=1`，同一个 PID、
# 同一把锁），那条 running 是**本次尝试自己**刚写的，不是中断残留。
if [[ "${ECHO_UPDATER_REEXEC:-0}" != 1 ]] \
    && [[ -f "$STATUS_FILE" ]] && grep -q '^state=running' "$STATUS_FILE" 2>/dev/null; then
    write_status interrupted "previous update was interrupted; starting a new attempt" "$(cat "$REVISION_FILE" 2>/dev/null || true)"
fi
installed=$(cat "$REVISION_FILE" 2>/dev/null || true)
panel_was_active=0
if "${SYSTEMCTL[@]}" is-active --quiet echo-agent-panel.service 2>/dev/null; then
    panel_was_active=1
fi

for command in cargo git install systemctl npm node; do
    command -v "$command" >/dev/null 2>&1 || {
        write_status failed "required command not found: $command"
        FINALIZED=1
        exit 1
    }
done
if [[ ! -f "$SOURCE_DIR/Cargo.toml" ]]; then
    write_status failed "source Cargo.toml is missing"
    FINALIZED=1
    exit 1
fi
current=$(git -C "$SOURCE_DIR" rev-parse HEAD 2>/dev/null || echo unknown)
if [[ "$UPDATE_MODE" == local ]]; then
    TARGET="local:$current"
    if ! git -C "$SOURCE_DIR" diff --quiet 2>/dev/null \
        || ! git -C "$SOURCE_DIR" diff --cached --quiet 2>/dev/null \
        || [[ -n "$(git -C "$SOURCE_DIR" ls-files --others --exclude-standard 2>/dev/null)" ]]; then
        TARGET+="+dirty"
    fi
    write_status running "building local source tree" "$TARGET"
else
    if [[ ! -d "$SOURCE_DIR/.git" ]]; then
        write_status failed "managed source checkout is missing"
        FINALIZED=1
        exit 1
    fi
    if ! git -C "$SOURCE_DIR" diff --quiet || ! git -C "$SOURCE_DIR" diff --cached --quiet; then
        write_status failed "managed source has tracked local changes; refusing to overwrite"
        FINALIZED=1
        exit 1
    fi

    branch=$(git -C "$SOURCE_DIR" branch --show-current)
    if [[ -z "$branch" ]]; then
        write_status failed "managed source is on a detached HEAD"
        FINALIZED=1
        exit 1
    fi

    PHASE=fetching
    write_status running "fetching origin/$branch" "$current"
    git -C "$SOURCE_DIR" fetch --prune origin "$branch"
    TARGET=$(git -C "$SOURCE_DIR" rev-parse FETCH_HEAD)
    if ! git -C "$SOURCE_DIR" merge-base --is-ancestor "$current" "$TARGET"; then
        write_status failed "origin/$branch is not a fast-forward" "$current"
        FINALIZED=1
        exit 1
    fi
    git -C "$SOURCE_DIR" merge --ff-only "$TARGET"

    # ── 自交棒：本次合并可能改到本脚本自身 ──────────────────────────────
    # bash 启动时把整份脚本读进内存；`git merge` 之后磁盘上是新脚本，但继续
    # 执行的是**旧逻辑**。升级那一版引入的新步骤（新产物 / 新校验 / 新落点）
    # 一条都不会跑，且全程不报错——部署看起来成功。
    #
    # 所以合并后先看本脚本是否在本轮变更；是就用新脚本重跑同一批参数。
    # `exec` 而不是子进程：fd 9 的锁随 PID 一起交出去，新脚本重开 fd 9 时旧锁
    # 自然释放，不存在"父进程攥着锁、子进程 flock -n 报 busy 直接退出"。
    # 守卫变量保证只交棒一次（两版对同一差异判读不一致时不会无限重入）。
    if [[ "${ECHO_UPDATER_REEXEC:-0}" != 1 ]] \
        && ! git -C "$SOURCE_DIR" diff --quiet "$current" "$TARGET" -- scripts/update.sh 2>/dev/null; then
        export ECHO_UPDATER_REEXEC=1
        write_status running "scripts/update.sh changed by this revision; re-executing the new updater" "$TARGET"
        echo "==> scripts/update.sh changed in this update; handing over to the new version" >&2
        exec bash "$SOURCE_DIR/scripts/update.sh" "${ORIGINAL_ARGS[@]}"
    fi

    # 快路径：修订号一致还不够——二进制或静态目录可能缺失（安装被中断 / 手工
    # 删过）。那种部署看起来"已是最新"，实际跑的仍是旧产物；不修就一直修不好。
    if [[ "$installed" == "$TARGET" && -x "$BINARY" ]]; then
        missing_installed=""
        [[ -f "$STATIC_DIR/index.html" ]] || missing_installed="static"
        # 模块 UI 扩展：**只**在「有清单、却缺产物」时判坏。
        #
        # 没装任何带界面的模块的部署本来就没有扩展目录（清单也不存在），
        # 那种情况 `--check` 直接返回 0，不会让每次更新都白跑一遍完整构建。
        # 而"有清单、产物却没就位"正是 2026-12 那两次事故的形状：面板说
        # 已是最新、界面上扩展全红。
        if [[ -z "$missing_installed" ]]; then
            if ! run_extension_tool --check >/dev/null 2>&1; then
                missing_installed="module-ui extensions"
            fi
        fi
        if [[ -z "$missing_installed" ]]; then
            write_status current "already up to date" "$TARGET"
            FINALIZED=1
            exit 0
        fi
        echo "==> revision matches but the installed $missing_installed frontend is missing; repairing" >&2
    fi
fi

PHASE=building
write_status running "building revision $TARGET" "$TARGET"
cargo build --release --locked -p echo-web-server --manifest-path "$SOURCE_DIR/Cargo.toml"
# UI 扩展**不在构建期注入**（2026-11 起）：模块自己 `npm run build` 出 ES
# bundle，`mount` 时向 Core 登记，Panel 启动后从 `<static_dir>/panel-extensions/`
# 加载。所以这里既不读 `PANEL_UI_EXTENSIONS`，也不写它。
(
    cd "$SOURCE_DIR/web"
    # npm 12 的 allow-scripts 政策（npm/rfcs#868）：user .npmrc 里的
    # `allow-scripts` 会被导出成 npm_config_allow_scripts 传给「git 依赖准备」
    # 用的内层 npm。内层是 project-scoped install，在 cli/env 层看到这个配置
    # 会直接 EALLOWSCRIPTS 退出（2026-12 实测：这里 `npm ci` 报
    # "git dep preparation failed"，整个更新卡在构建阶段；原因是 ~/.npmrc 有
    # allow-scripts=@parcel/watcher，而 ui-frame 是 git 依赖）。
    # 给这次安装一份去掉了 allow-scripts 的 userconfig（其余配置保留）即可；
    # 项目 package.json 的 allowScripts 照常生效。
    npmrc_src="${NPM_CONFIG_USERCONFIG:-$HOME/.npmrc}"
    npmrc_clean=$(mktemp)
    if [[ -f "$npmrc_src" ]]; then
        grep -vE '^[[:space:]]*allow-scripts([[:space:]]*=|[[:space:]]*$)' "$npmrc_src" \
            >"$npmrc_clean" || true
    fi
    if [[ -f package-lock.json ]]; then
        NPM_CONFIG_USERCONFIG="$npmrc_clean" npm ci
    else
        NPM_CONFIG_USERCONFIG="$npmrc_clean" npm install
    fi
    rm -f "$npmrc_clean"
    npm run build
)

PHASE=installing
temporary=$(mktemp "${BINARY}.new.XXXXXX")
install -m 755 "$SOURCE_DIR/target/release/echo-agent-panel" "$temporary"
rollback="${BINARY}.rollback"
ROLLBACK_BINARY="$rollback"
if [[ -x "$BINARY" ]]; then
    rollback_temporary=$(mktemp "${rollback}.new.XXXXXX")
    install -m 755 "$BINARY" "$rollback_temporary"
    mv -f "$rollback_temporary" "$rollback"
fi
mv -f "$temporary" "$BINARY"
BIN_REPLACED=1
temporary=""

if [[ -d "$STATIC_DIR" ]]; then
    static_rollback="$(mktemp -d "$(dirname -- "$STATIC_DIR")/web.rollback.XXXXXX")"
    cp -a "$STATIC_DIR/." "$static_rollback/"
    ROLLBACK_STATIC="$static_rollback"
fi
# 面板前端 → 原子替换。扩展产物**不在**这个目录里（2026-12 起是兄弟目录
# `panel-extensions`，见 `echo-web-server` 的 `[server] extensions_dir`），
# 所以这一步永远碰不到模块界面。
#
# 这里调 `deploy-web.sh` 而不是内联一遍 cp/rm：替换静态目录是**发布面板的唯一
# 写入口**，散落在 update.sh / install.sh / 手工命令里各写一份，就是"某一条路
# 少做了一步"的来源（2026-12 两次丢扩展都是手工整目录替换）。
if [[ -x "$SOURCE_DIR/scripts/deploy-web.sh" ]]; then
    ECHO_PANEL_STATIC_DIR="$STATIC_DIR" \
        "$SOURCE_DIR/scripts/deploy-web.sh" --source "$SOURCE_DIR" --static-dir "$STATIC_DIR"
elif [[ -x "$(dirname -- "${BASH_SOURCE[0]}")/deploy-web.sh" ]]; then
    "$(dirname -- "${BASH_SOURCE[0]}")/deploy-web.sh" --source "$SOURCE_DIR" --static-dir "$STATIC_DIR"
else
    # 兜底：老部署（安装目录里还没有 deploy-web.sh）。搬走扩展再替换，行为与
    # 2026-12 之前一致；下一次更新会把脚本补齐。
    if [[ -d "$STATIC_DIR/panel-extensions" ]]; then
        legacy_extensions="$(mktemp -d "$(dirname -- "$STATIC_DIR")/web.extensions.XXXXXX")"
        cp -a "$STATIC_DIR/panel-extensions/." "$legacy_extensions/"
        rm -rf "$STATIC_DIR"
        cp -a "$SOURCE_DIR/web/dist" "$STATIC_DIR"
        mkdir -p "$STATIC_DIR/panel-extensions"
        cp -a "$legacy_extensions/." "$STATIC_DIR/panel-extensions/"
        rm -rf "$legacy_extensions"
    else
        rm -rf "$STATIC_DIR"
        cp -a "$SOURCE_DIR/web/dist" "$STATIC_DIR"
    fi
fi
STATIC_REPLACED=1

# 模块 UI 扩展就位（幂等；没有清单时是无操作）。这一步是**自愈**：即使扩展
# 产物被别的东西删了，一次更新也能补回来——判据与快路径里那个 `--check` 同源。
if run_extension_tool; then
    :
else
    echo "⚠ 模块 UI 扩展部署失败（界面可能显示「全部 N 个扩展加载失败」）" >&2
    echo "   手工修：bash $(dirname -- "${BASH_SOURCE[0]}")/deploy-extensions.sh" >&2
fi
# 替换完成后立即修剪历史备份（保留最近 N 个，见 prune_backups）。
prune_backups || true

if ((panel_was_active)); then
    PHASE=restarting
    restart_failed=0
    if ! "${SYSTEMCTL[@]}" restart echo-agent-panel.service; then
        restart_failed=1
    else
        healthy_checks=0
        for _ in {1..15}; do
            sleep 1
            if "${SYSTEMCTL[@]}" is-active --quiet echo-agent-panel.service; then
                ((healthy_checks += 1))
                if ((healthy_checks >= 3)); then
                    restart_failed=0
                    break
                fi
            else
                healthy_checks=0
            fi
        done
    fi
    if ((restart_failed)); then
        false
    fi
fi

if [[ -f "$SOURCE_DIR/scripts/update.sh" ]]; then
    PHASE=refreshing_updater
    updater="$(dirname -- "$BINARY")/update.sh"
    updater_temporary=$(mktemp "${updater}.new.XXXXXX")
    if [[ -f "$updater" ]]; then
        ROLLBACK_UPDATER="${updater}.rollback"
        updater_rollback_temporary=$(mktemp "${ROLLBACK_UPDATER}.new.XXXXXX")
        install -m 755 "$updater" "$updater_rollback_temporary"
        mv -f "$updater_rollback_temporary" "$ROLLBACK_UPDATER"
    fi
    install -m 755 "$SOURCE_DIR/scripts/update.sh" "$updater_temporary"
    mv -f "$updater_temporary" "$updater"
    UPDATER_REPLACED=1
    # 发布工具一起刷到安装目录：`update.sh` 会在源码树不可用时退回调用同级副本
    # （见 `resolve_extensions_tool`）。漏了这一步，装完第一件事就是调用失败。
    for helper in deploy-web.sh deploy-extensions.sh; do
        if [[ -f "$SOURCE_DIR/scripts/$helper" ]]; then
            helper_target="$(dirname -- "$BINARY")/$helper"
            helper_temporary=$(mktemp "${helper_target}.new.XXXXXX")
            install -m 755 "$SOURCE_DIR/scripts/$helper" "$helper_temporary"
            mv -f "$helper_temporary" "$helper_target"
        fi
    done
fi

PHASE=committing
revision_temporary=$(mktemp "${REVISION_FILE}.new.XXXXXX")
printf '%s\n' "$TARGET" >"$revision_temporary"
mv -f "$revision_temporary" "$REVISION_FILE"
if [[ "$UPDATE_MODE" == local ]]; then
    write_status updated "installed successfully from local source" "$TARGET"
else
    write_status updated "updated successfully" "$TARGET"
fi
FINALIZED=1
BIN_REPLACED=0
UPDATER_REPLACED=0
STATIC_REPLACED=0
rm -f "$rollback" "$ROLLBACK_UPDATER" || true
if [[ -n "$ROLLBACK_STATIC" ]]; then
    rm -rf "$ROLLBACK_STATIC" || true
fi
# 本次回滚副本已清理，再修剪一次让名额回滚给更早的备份。
ROLLBACK_BINARY=""
ROLLBACK_UPDATER=""
ROLLBACK_STATIC=""
prune_backups || true
