#!/usr/bin/env sh
# Fails when a staged file contains a word from .git/info/blocked-words (one
# case-insensitive regex per line; # starts a comment). The list stays in .git so
# the words themselves are never committed. No list, no check.
set -eu
list="$(git rev-parse --git-dir)/info/blocked-words"
[ -s "$list" ] || exit 0
pattern=$(grep -v -e '^#' -e '^$' "$list" | paste -sd '|')
[ -n "$pattern" ] || exit 0
found=$(grep -n -i -E -H -- "$pattern" "$@" || true)
[ -z "$found" ] && exit 0
echo "blocked words found (see $list):" >&2
echo "$found" >&2
exit 1
