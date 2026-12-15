#!/usr/bin/env bash
# Install the QA skills into ~/.claude/skills (or $CLAUDE_SKILLS_DIR).
#   ./install.sh            symlink each skill (a later `git pull` updates them)
#   ./install.sh --copy     copy instead of symlinking
#   ./install.sh --force    move an existing skill folder of the same name to <name>.bak-<time> first
#   ./install.sh --uninstall  remove the symlinks this repo created
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/skills"
DEST="${CLAUDE_SKILLS_DIR:-$HOME/.claude/skills}"
mode=link force=0
for arg in "$@"; do
  case "$arg" in
    --copy) mode=copy ;;
    --force) force=1 ;;
    --uninstall) mode=uninstall ;;
    -h|--help) sed -n '2,7p' "$0"; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

mkdir -p "$DEST"
for dir in "$SRC"/*/; do
  name="$(basename "$dir")" target="$DEST/$name"
  if [ "$mode" = uninstall ]; then
    if [ -L "$target" ] && [ "$(readlink "$target")" = "${dir%/}" ]; then rm "$target"; echo "removed  $name"; fi
    continue
  fi
  if [ -L "$target" ] && [ "$(readlink "$target")" = "${dir%/}" ] && [ "$mode" = link ]; then
    echo "ok       $name (already linked)"; continue
  fi
  if [ -e "$target" ] || [ -L "$target" ]; then
    if [ "$force" = 0 ]; then echo "skip     $name: $target exists (use --force to back it up and replace)" >&2; continue; fi
    mv "$target" "$target.bak-$(date +%Y%m%d%H%M%S)"
  fi
  if [ "$mode" = copy ]; then cp -R "${dir%/}" "$target"; else ln -s "${dir%/}" "$target"; fi
  [ "$mode" = copy ] && echo "copied   $name" || echo "linked   $name"
done
[ "$mode" = uninstall ] && exit 0

# Prerequisite check: warn only, the skills still install.
need() { command -v "$1" >/dev/null 2>&1 || echo "missing: $1 ($2)" >&2; }
need bun "required for all scripts: https://bun.sh"
need curl "required by qa-api"
need jq "required by qa-api and gitlab-issues"
need playwright-cli "needed by qa-ui: npm install -g @playwright/cli@latest"
need glab "needed by qa-plan / gitlab-issues / qa-report posting: https://gitlab.com/gitlab-org/cli"
if command -v bun >/dev/null 2>&1; then
  bun -e 'if (!Bun.YAML) process.exit(1)' 2>/dev/null || echo "bun is too old (needs Bun.YAML, 1.2.21+): run 'bun upgrade'" >&2
fi
echo "Done. Restart Claude Code, then try: /qa-plan <issue URL or feature description>"
