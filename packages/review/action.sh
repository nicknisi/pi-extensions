#!/usr/bin/env bash
# Runs pi-review on the checked-out pull request and keeps one comment with the result up to date.
set -euo pipefail

: "${PR:?this action runs on pull_request events}"
: "${BASE:?no base to compare against}"

state="${STATE_DIR:-$HOME/.cache/pi-review}/$GITHUB_REPOSITORY"
mkdir -p "$state"
body="$(mktemp)"
# Marks the comment as this action's, so the next run updates it instead of adding another.
marker='<!-- pi-review -->'

args=(--base "$BASE" --state "$state/pr-$PR.json" --comment)
[ -z "${MODEL:-}" ] || args+=(--model "$MODEL")
[ -z "${MIN_SCORE:-}" ] || args+=(--min-score "$MIN_SCORE")

echo "$marker" > "$body"
status=0
# COMMAND is split on spaces on purpose: it is a command line written in the workflow file.
$COMMAND "${args[@]}" >> "$body" || status=$?
# 1 means the score is under min-score, which still gets posted. Anything higher means the review did not run.
[ "$status" -le 1 ] || exit "$status"

comments="repos/$GITHUB_REPOSITORY/issues/$PR/comments"
# Only a comment the workflow token wrote: anyone can post one that starts with the marker.
mine=".[] | select(.user.login == \"github-actions[bot]\" and (.body | startswith(\"$marker\"))) | .id"
id="$(gh api "$comments" --paginate --jq "$mine" | tail -n 1)"
if [ -n "$id" ]; then
  gh api -X PATCH "repos/$GITHUB_REPOSITORY/issues/comments/$id" -F body=@"$body" > /dev/null
else
  gh api -X POST "$comments" -F body=@"$body" > /dev/null
fi
exit "$status"
