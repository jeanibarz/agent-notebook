#!/bin/sh
# Claude Code SubagentStart hook for agent-notebook. Kept so settings.json files that
# name this script keep working: it runs nb-claude-hook.mjs, which must sit in
# the same folder (issue #538). Register that file directly if you can:
#   node "$(npm root -g)/agent-notebook/examples/hooks/claude-code/nb-claude-hook.mjs" print-settings
set -f
p=
IFS=:
for d in $PATH; do
  case $d in
    /*) p=${p:+$p:}$d ;;
  esac
done
unset IFS
PATH=${p:-/nonexistent}
set +f
export PATH
case $0 in
  */*) here=${0%/*}; [ -n "$here" ] || here=/ ;;
  *) here=. ;;
esac
case $here in
  -*) here=./$here ;;
esac
adapter="${here%/}/nb-claude-hook.mjs"
why=''
command -v node >/dev/null 2>&1 || why='node was not found'
[ -n "$why" ] || [ -f "$adapter" ] || why="nb-claude-hook.mjs is missing beside $0"
[ -n "$why" ] || exec node "$adapter" subagent-start "$@"
echo "nb-subagent-start.sh: $why" >&2
:
exit 0
