#!/usr/bin/env bash
# build-rojo-plugin.sh - produit le plugin Rojo patche (RpmBridge) range dans worker/rojo-bridge/, que les Workers copient dans Studio.
#
# Usage:
#   ./bin/build-rojo-plugin.sh 7.7.1              # telecharge Rojo.rbxm de la release officielle 7.7.1 et le patche
#   ./bin/build-rojo-plugin.sh chemin/Rojo.rbxm   # patche un plugin Rojo deja present (ex. %LOCALAPPDATA%/Roblox/Plugins/RojoManagedPlugin.rbxm)
#
# A refaire pour chaque nouvelle version de Rojo, ou quand worker/rojo-bridge/RpmBridge.luau change. Demande Lune (aftman add --global lune-org/lune).
# Seul le resultat (RojoRPM-<version>.rbxm) est utilise par les Workers : ils n'ont besoin ni de Lune ni de telecharger quoi que ce soit.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIR="$ROOT/worker/rojo-bridge"
SRC="${1:-}"
[[ -n "$SRC" ]] || { sed -n '2,10p' "$0"; exit 1; }
command -v lune >/dev/null || { echo "Lune est introuvable : aftman add --global lune-org/lune" >&2; exit 1; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

if [[ -f "$SRC" ]]; then
  cp "$SRC" "$TMP/Rojo.rbxm"
elif [[ "$SRC" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.]+)?$ ]]; then
  echo "Telechargement de Rojo.rbxm (release officielle v$SRC)..."
  curl -fsSL -o "$TMP/Rojo.rbxm" "https://github.com/rojo-rbx/rojo/releases/download/v$SRC/Rojo.rbxm"
else
  echo "Argument invalide: '$SRC' (attendu: une version comme 7.7.1, ou le chemin d'un Rojo.rbxm)" >&2; exit 1
fi

# la version vient du plugin lui-meme (StringValue Rojo.Version)
cat > "$TMP/version.luau" <<'LUAU'
local fs = require("@lune/fs")
local roblox = require("@lune/roblox")
local process = require("@lune/process")
local root = roblox.deserializeModel(fs.readFile(process.args[1]))[1]
local v = root and root:FindFirstChild("Version")
if not (v and v:IsA("StringValue")) then error("Plugin Rojo non reconnu : Rojo.Version introuvable", 0) end
print(v.Value)
LUAU
VERSION="$(lune run "$TMP/version.luau" "$TMP/Rojo.rbxm" | tr -d '\r\n')"
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]] || { echo "Version de Rojo illisible: '$VERSION'" >&2; exit 1; }

OUT="$DIR/RojoRPM-$VERSION.rbxm"
lune run "$DIR/patch-rojo-plugin.luau" "$TMP/Rojo.rbxm" "$DIR/RpmBridge.luau" "$OUT"
# un seul plugin dans le depot : celui-ci remplace les autres versions
for f in "$DIR"/RojoRPM-*.rbxm; do [[ "$f" == "$OUT" ]] || rm -f "$f"; done
echo "OK : $OUT (Rojo $VERSION + RpmBridge)"
