#!/usr/bin/env bash
# One-time setup: publish all packages to npm (creating them), then attach
# a GitHub Actions trusted publisher to each via `npm trust`.
#
# Prereqs:
#   Interactive terminal with `script` (macOS or Linux util-linux)
#   npm >= 11.15.0
#   npm login --registry=https://registry.npmjs.org   (interactive, account 2FA on)
#
# The first `npm trust` call prompts for 2FA — choose the "skip for 5 minutes"
# option on the npm website and the remaining packages go through unattended.
set -euo pipefail

REGISTRY="https://registry.npmjs.org"
REPO="nicknisi/pi-extensions"
WORKFLOW="release.yml"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ ! -t 0 || ! -t 1 ]] || ! command -v script >/dev/null; then
  echo 'Run this setup in an interactive terminal with the script utility installed (needed for npm 2FA).' >&2
  exit 1
fi

npm whoami --registry="$REGISTRY" >/dev/null 2>&1 || {
  echo "not logged in: run  npm login --registry=$REGISTRY" >&2
  exit 1
}

# Phase 1: publish packages that don't exist on npm yet.
# `pnpm publish` (not npm) so workspace:* ranges rewrite to real versions.
publish_pkg() {
  local dir="$1" name version encoded
  name="$(node -p "require('$ROOT/packages/$dir/package.json').name")"
  version="$(node -p "require('$ROOT/packages/$dir/package.json').version")"
  encoded="${name//\//%2f}"
  # Check package existence (not exact version): existing packages are published
  # by CI, and newly published versions stay 404 on /<pkg>/<version> for 1-3 min
  # in npm's validation queue, causing 409 'previously staged' if we retry them.
  if curl -sfI "$REGISTRY/$encoded" >/dev/null 2>&1; then
    echo "== $name already on npm, skipping publish"
  else
    echo "== publishing $name@$version"
    if ! (cd "$ROOT/packages/$dir" && pnpm publish --access public --no-git-checks --registry="$REGISTRY"); then
      # A brand-new publish that landed (409 'previously staged' or 403) can lag
      # on read replicas; poll package existence (includes 0.0.0-stage) and version.
      local found=""
      for _ in 1 2 3 4 5 6; do
        if curl -sfI "$REGISTRY/$encoded" >/dev/null 2>&1 || curl -sfI "$REGISTRY/$encoded/$version" >/dev/null 2>&1; then
          found=1
          break
        fi
        sleep 5
      done
      if [ -n "$found" ]; then
        echo "== $name showed up after the failed publish (replica lag) - continuing"
      else
        echo "!! publish of $name failed for real" >&2
        exit 1
      fi
    fi
    sleep 2
  fi
}

# shared first — six packages depend on it
publish_pkg shared
for dir in "$ROOT"/packages/*/; do
  [ -f "$dir/package.json" ] || continue
  dir="$(basename "$dir")"
  [ "$dir" = "shared" ] && continue
  publish_pkg "$dir"
done

# npm only prompts for 2FA when stdin and stdout are both TTYs. Use a PTY
# to show prompts live and inspect the result without logging auth URLs to disk.
trust() {
  local args=(npm trust "$@" --registry="$REGISTRY")
  local cmd
  if [[ $OSTYPE == linux* ]]; then
    printf -v cmd '%q ' "${args[@]}"
    SHELL=/bin/bash script -qec "$cmd" /dev/null
  else
    script -q /dev/null "${args[@]}"
  fi | tee /dev/tty
}

# Phase 2: attach the trusted publisher to each package.
for dir in "$ROOT"/packages/*/; do
  [ -f "$dir/package.json" ] || continue
  dir="$(basename "$dir")"
  name="$(node -p "require('$ROOT/packages/$dir/package.json').name")"
  if ! result=$(trust list "$name"); then
    echo "!! failed to list trusted publishers for $name" >&2
    exit 1
  fi
  if [[ $result == *"$WORKFLOW"* ]]; then
    echo "== $name already trusts $REPO/$WORKFLOW, skipping"
    continue
  fi
  echo "== trusting $name -> $REPO ($WORKFLOW)"
  if ! result=$(trust github "$name" --file "$WORKFLOW" --repo "$REPO" --allow-publish --yes); then
    if [[ $result == *E409* || $result == *'409 Conflict'* ]]; then
      echo "== $name already has a trusted publisher (409), verify it's $REPO/$WORKFLOW in the npm UI"
    else
      echo "!! trust failed for $name" >&2
      exit 1
    fi
  fi
  sleep 2
done

echo "done: checked publishing and trust for all packages"
