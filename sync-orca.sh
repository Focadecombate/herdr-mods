#!/usr/bin/env sh
# Copies the repos registered in Orca into the Projects tree, with Orca's project groups
# as folders. Safe to rerun: projects are keyed by path and folders matched by name, so
# a second run adds what is new in Orca and changes nothing else. It never removes a
# project or a folder, and a folder renamed in Herdr comes back under Orca's name.
#
# Repos on another Orca host are skipped: Herdr names machines its own way.
#
#   ./sync-orca.sh
set -eu

app=${HERDR_APP_HOME:-$HOME/.config/herdr-app}
db=${ORCA_PROFILE_DB:-$HOME/.config/orca/profiles/local-default/profile-state.db}
file="$app/projects-import.json"

[ -e "$file" ] && { echo "sync-orca: $file is waiting to be imported; run 'herdr-app do projects.import' or delete it" >&2; exit 1; }

orca repo list --json | python3 -c '
import json, sqlite3, sys
db, out = sys.argv[1], sys.argv[2]
repos = json.load(sys.stdin)["result"]["repos"]

# Group names are not in the CLI output; read them from Orca state, read-only.
con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
row = con.execute("select payload from profile_state_documents where domain = ?", ("projectGroups",)).fetchone()
groups = {g["id"]: g["name"] for g in json.loads(row[0] if row else "[]")}

projects, skipped = [], []
for r in sorted(repos, key=lambda r: (r.get("projectGroupId") or "~", r.get("projectGroupOrder") or 0)):
    if r.get("executionHostId") not in (None, "local"):  # "local" is this machine (orca host list)
        skipped.append(r["path"])
        continue
    p = {"on": None, "main": r["path"]}
    if groups.get(r.get("projectGroupId")):
        p["folder"] = groups[r["projectGroupId"]]
    projects.append(p)

used = sorted({p["folder"] for p in projects if "folder" in p})
with open(out, "w") as f:
    json.dump({"folders": [{"name": n} for n in used], "projects": projects}, f, indent=2)
print("sync-orca:", len(projects), "projects, folders:", ", ".join(used) or "none")
for s in skipped:
    print(f"sync-orca: skipped {s} (on another Orca host)")
' "$db" "$file"

herdr-app do projects.import 2>/dev/null | grep -q '"ok": true' || {
  echo "sync-orca: Herdr did not take the import (is the app open with the projects mod?); $file is left for the next try" >&2
  exit 1
}
