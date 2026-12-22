#!/usr/bin/env bash
# Builds a two-commit git repository from the checked-in fixture:
# the first commit is fixtures/basic/base, the second is fixtures/basic/head.
#
# The destination must be absent or empty; anything else is refused before
# git config or files are touched.
#
# usage: scripts/fixture-repo.sh <destination>
set -euo pipefail

if [ "$#" -ne 1 ]; then
  echo "usage: $0 <destination>" >&2
  exit 2
fi

destination="$1"
root="$(cd "$(dirname "$0")/.." && pwd)"

if [ -e "$destination" ] && [ ! -d "$destination" ]; then
  echo "destination exists and is not a directory: $destination" >&2
  exit 1
fi
if [ -d "$destination" ] && [ -n "$(ls -A "$destination" 2>/dev/null)" ]; then
  echo "destination is not empty: $destination" >&2
  exit 1
fi

mkdir -p "$destination"
cd "$destination"

git init -q -b main
git config user.name "Fixture"
git config user.email "fixture"

cp -R "$root/fixtures/basic/base/." .
git add -A
git commit -qm "base"

cp -R "$root/fixtures/basic/head/." .
git add -A
git commit -qm "head"
