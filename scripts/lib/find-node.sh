# Sourced (". find-node.sh") by the entry files in scripts/. POSIX sh, no bashisms (macOS /bin/sh is bash 3.2).
#
# Why this exists: in a non-interactive ssh command and under launchd the PATH is only
# /usr/bin:/bin:/usr/sbin:/sbin, so `#!/usr/bin/env node` finds nothing. The entry files are sh files
# that look for node themselves and then hand over to a Node module.
#
# fd_find_node sets FD_NODE (absolute path) and returns 0, or prints a Korean message to stderr and returns 1.
# Order: env FLEET_DASH_NODE (an explicit choice is never silently replaced), `command -v node`,
# $HOME/.nodejs/bin/node, then common places. Needs node >= 22.13.

FD_NODE_MIN_TEXT="22.13"

# fd_node_version PATH -> prints the version (for example "24.18.0"); nothing when it cannot run.
fd_node_version() {
  [ -x "$1" ] || return 1
  "$1" -p 'process.versions.node' 2>/dev/null
}

# fd_version_ok VERSION -> 0 when VERSION >= 22.13
fd_version_ok() {
  _fd_major=${1%%.*}
  _fd_rest=${1#*.}
  _fd_minor=${_fd_rest%%.*}
  case $_fd_major$_fd_minor in
    ''|*[!0-9]*) return 1 ;;
  esac
  [ "$_fd_major" -gt 22 ] && return 0
  [ "$_fd_major" -eq 22 ] && [ "$_fd_minor" -ge 13 ] && return 0
  return 1
}

fd_find_node() {
  FD_NODE=""
  if [ -n "${FLEET_DASH_NODE:-}" ]; then
    _fd_v=$(fd_node_version "$FLEET_DASH_NODE") || _fd_v=""
    if [ -z "$_fd_v" ]; then
      echo "FLEET_DASH_NODE 로 지정한 node 를 실행할 수 없습니다: $FLEET_DASH_NODE" >&2
      return 1
    fi
    if ! fd_version_ok "$_fd_v"; then
      echo "FLEET_DASH_NODE 로 지정한 node 의 버전이 낮습니다: v$_fd_v ($FLEET_DASH_NODE). $FD_NODE_MIN_TEXT 이상이 필요합니다." >&2
      return 1
    fi
    FD_NODE=$FLEET_DASH_NODE
    return 0
  fi
  _fd_tooold=""
  _fd_onpath=$(command -v node 2>/dev/null) || _fd_onpath=""
  # FLEET_DASH_NODE_COMMON replaces the list of fixed places (space separated; for tests on machines that have node there).
  _fd_common=${FLEET_DASH_NODE_COMMON-/opt/homebrew/bin/node /usr/local/bin/node}
  # shellcheck disable=SC2086
  for _fd_c in "$_fd_onpath" "${HOME:-}/.nodejs/bin/node" "${HOME:-}/.local/bin/node" $_fd_common; do
    [ -n "$_fd_c" ] || continue
    _fd_v=$(fd_node_version "$_fd_c") || _fd_v=""
    [ -n "$_fd_v" ] || continue
    if fd_version_ok "$_fd_v"; then
      FD_NODE=$_fd_c
      return 0
    fi
    _fd_tooold="$_fd_tooold $_fd_c(v$_fd_v)"
  done
  echo "node $FD_NODE_MIN_TEXT 이상을 찾지 못했습니다." >&2
  [ -z "$_fd_tooold" ] || echo "찾았지만 버전이 낮은 것:$_fd_tooold" >&2
  echo "node 가 있는 경로를 FLEET_DASH_NODE=/경로/node 로 알려 주세요. (예: FLEET_DASH_NODE=\$HOME/.nodejs/bin/node)" >&2
  return 1
}
