#!/usr/bin/env bash
# Helper for the gitlab-issues skill. Requires: glab (authenticated), jq.
#
# Usage:
#   gl-issue.sh list [hostname] [state]   # issues assigned to me (default state: opened)
#   gl-issue.sh detail <issue-url>        # full detail of one issue: metadata, notes, related MRs, links
set -euo pipefail

die() { echo "error: $*" >&2; exit 1; }
command -v glab >/dev/null || die "glab not installed"
command -v jq   >/dev/null || die "jq not installed"

urlenc() { jq -rn --arg s "$1" '$s|@uri'; }

cmd_list() {
  local host="${1:-gitlab.com}" state="${2:-opened}"
  glab api --hostname "$host" --paginate --output ndjson \
    "issues?scope=assigned_to_me&state=${state}&per_page=100&order_by=updated_at" \
  | jq -s '
      map({
        ref: .references.full,
        title, state, web_url,
        labels, milestone: .milestone.title,
        due_date, updated_at, created_at,
        author: .author.username,
        assignees: [.assignees[].username],
        user_notes_count,
        description: ((.description // "") | if length > 1500 then .[0:1500] + "…[truncated]" else . end)
      })'
}

cmd_detail() {
  local url="$1"
  # Accept: https://host/group/sub/project/-/issues/123  (also /-/work_items/123, query/hash stripped)
  url="${url%%[?#]*}"
  [[ "$url" =~ ^https?://([^/]+)/(.+)/-/(issues|work_items)/([0-9]+) ]] \
    || die "unrecognized issue URL: $1"
  local host="${BASH_REMATCH[1]}" path="${BASH_REMATCH[2]}" iid="${BASH_REMATCH[4]}"
  local base="projects/$(urlenc "$path")/issues/$iid"

  local issue notes mrs links
  issue=$(glab api --hostname "$host" "$base")
  notes=$(glab api --hostname "$host" --paginate --output ndjson "$base/notes?sort=asc&order_by=created_at&per_page=100" | jq -s '.')
  mrs=$(glab api --hostname "$host" "$base/related_merge_requests" 2>/dev/null || echo '[]')
  links=$(glab api --hostname "$host" "$base/links" 2>/dev/null || echo '[]')

  jq -n --argjson i "$issue" --argjson n "$notes" --argjson m "$mrs" --argjson l "$links" '{
    ref: $i.references.full, title: $i.title, state: $i.state, web_url: $i.web_url,
    author: $i.author.username, assignees: [$i.assignees[].username],
    labels: $i.labels, milestone: $i.milestone.title, due_date: $i.due_date,
    weight: $i.weight, time_stats: $i.time_stats,
    created_at: $i.created_at, updated_at: $i.updated_at, closed_at: $i.closed_at,
    task_completion: $i.task_completion_status,
    description: $i.description,
    comments: [ $n[] | select(.system | not) | {author: .author.username, at: .created_at, body} ],
    activity: [ $n[] | select(.system) | {author: .author.username, at: .created_at, body} ],
    related_mrs: [ $m[] | {ref: .references.full, title, state, web_url, author: .author.username} ],
    linked_issues: [ $l[] | {ref: .references.full, title, state, link_type, web_url} ]
  }'
}

case "${1:-}" in
  list)   shift; cmd_list "$@" ;;
  detail) shift; [[ $# -ge 1 ]] || die "detail needs an issue URL"; cmd_detail "$1" ;;
  *) sed -n '2,6p' "$0"; exit 1 ;;
esac
