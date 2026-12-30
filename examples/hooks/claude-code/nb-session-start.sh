#!/bin/sh
# Claude Code SessionStart hook for agent-notebook. Kept so settings.json files that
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
self=$0
case $self in
  -*) self=./$self ;;
esac
i=0
while [ -L "$self" ] && [ "$i" -lt 20 ]; do
  if command -v readlink >/dev/null 2>&1; then
    link=$(readlink "$self" 2>/dev/null) || break
  elif [ -x /usr/bin/readlink ]; then
    link=$(/usr/bin/readlink "$self" 2>/dev/null) || break
  elif [ -x /bin/readlink ]; then
    link=$(/bin/readlink "$self" 2>/dev/null) || break
  else
    break
  fi
  case $link in
    /*) self=$link ;;
    *)
      case $self in
        */*) dir=${self%/*}; [ -n "$dir" ] || dir=/ ;;
        *) dir=. ;;
      esac
      self=${dir%/}/$link
      ;;
  esac
  case $self in
    -*) self=./$self ;;
  esac
  i=$((i + 1))
done
case $self in
  */*) here=${self%/*}; [ -n "$here" ] || here=/ ;;
  *) here=. ;;
esac
case $here in
  -*) here=./$here ;;
esac
here=$(CDPATH= cd -P -- "$here" 2>/dev/null && pwd -P) || here=$here
adapter="${here%/}/nb-claude-hook.mjs"
why=''
command -v node >/dev/null 2>&1 || why='node was not found'
[ -n "$why" ] || [ -f "$adapter" ] || why="nb-claude-hook.mjs is missing beside $0"
[ -n "$why" ] || exec node "$adapter" session-start "$@"
echo "nb-session-start.sh: $why" >&2
nb_en=${NB_ENABLED-}
nb_en=${nb_en#"${nb_en%%[![:space:]]*}"}
nb_en=${nb_en%"${nb_en##*[![:space:]]}"}
case $nb_en in
  0|[fF][aA][lL][sS][eE]|[nN][oO]|[oO][fF][fF]) exit 0 ;;
esac
echo "agent-notebook: the session-start hook could not load the notebook index ($why). Tell the user: copy nb-claude-hook.mjs next to this script, or register the hooks with its print-settings command (see the hooks README)."
exit 0
