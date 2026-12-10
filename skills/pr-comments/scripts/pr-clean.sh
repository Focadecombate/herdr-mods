#!/usr/bin/env bash
# One-line verdict on whether a PR is clean on its current head. Read-only.
# Usage: pr-clean.sh <owner/repo> <N>
# Kept so running workers keep working; the logic lives in pr_clean.py.
exec "$(dirname "$0")/pr_clean.py" "$@"
