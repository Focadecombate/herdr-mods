#!/usr/bin/env sh
# Installs these mods into the Herdr app: copies mods/ (Herdr reloads them on save),
# adds layouts that aren't there yet, and merges keys.json (keys already bound to
# something else are reported and left alone).
#
# It copies instead of symlinking: Herdr's live reload doesn't follow a symlinked
# mod folder, so edits through a symlink would never load.
#
#   ./install.sh            install once
#   ./install.sh --layouts  also overwrite layouts the app already has
set -eu

here=$(cd "$(dirname "$0")" && pwd)
app=${HERDR_APP_HOME:-$HOME/.config/herdr-app}
force_layouts=${1:-}

for mod in "$here"/mods/*/; do
  name=$(basename "$mod")
  # The app writes gpui-kit.d.ts and jsconfig.json into each mod; keep them.
  rsync -a --delete --exclude gpui-kit.d.ts --exclude jsconfig.json --exclude '.*' "$mod" "$app/mods/$name/"
  herdr-app check "$app/mods/$name"
done

for layout in "$here"/layouts/*.json; do
  target="$app/layouts/$(basename "$layout")"
  if [ ! -e "$target" ] || [ "$force_layouts" = "--layouts" ]; then
    cp "$layout" "$target"
    echo "layout: $(basename "$layout")"
  fi
done

python3 - "$here/keys.json" "$app/keys.json" <<'EOF'
import json, sys
ours, path = json.load(open(sys.argv[1])), sys.argv[2]
theirs = json.load(open(path))
for section, keys in ours.items():
    bound = theirs.setdefault(section, {})
    for key, action in keys.items():
        if key in bound and bound[key] != action:
            print(f"keys: {section} {key} is already {bound[key]!r}, left alone")
        else:
            bound[key] = action
with open(path, "w") as f:
    json.dump(theirs, f, indent=2)
    f.write("\n")
EOF
