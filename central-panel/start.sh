#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
# Also find a user-installed standalone Chrome when a desktop launcher omits
# ~/.local/bin from PATH. An explicit browser setting always takes precedence.
if [ -z "${PANEL_BROWSER_EXECUTABLE:-}" ] && [ -x "$HOME/.local/bin/google-chrome" ]; then
  export PANEL_BROWSER_EXECUTABLE="$HOME/.local/bin/google-chrome"
fi
panel_python="${PANEL_PYTHON:-.venv/bin/python}"
if [ ! -x "$panel_python" ]; then
  echo 'Set up the Python environment first; see central-panel/README.md.' >&2
  exit 1
fi
if [ -z "${PANEL_NODE:-}" ]; then
  panel_node="$(command -v node || true)"
  if [ -z "$panel_node" ]; then
    echo 'Node.js is not on PATH. Set PANEL_NODE to its executable.' >&2
    exit 1
  fi
  export PANEL_NODE="$panel_node"
fi
"$panel_python" manage.py migrate --noinput
"$panel_python" manage.py bootstrap_panel
panel_worker_pid=''
panel_web_pid=''
cleanup() {
  trap - EXIT INT TERM
  if [ -n "$panel_worker_pid" ]; then kill -TERM "$panel_worker_pid" 2>/dev/null || true; fi
  if [ -n "$panel_web_pid" ]; then kill -TERM "$panel_web_pid" 2>/dev/null || true; fi
  wait || true
}
trap cleanup EXIT INT TERM
"$panel_python" manage.py runworker &
panel_worker_pid=$!
"$panel_python" manage.py runserver "${PANEL_BIND:-127.0.0.1:8000}" --noreload &
panel_web_pid=$!
wait -n "$panel_worker_pid" "$panel_web_pid"
