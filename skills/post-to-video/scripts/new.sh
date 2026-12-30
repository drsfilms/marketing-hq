#!/bin/bash
# Claim a new post video project and stage everything the build needs.
# Usage: [BRAND=path/to/brand.json] new.sh <slug> <ProjectName> <music-track> [videos-dir]
#   music-track: one of assets/music/*.mp3 (name without .mp3), e.g. minimal-emotion
#   BRAND: default <videos-dir>/brand.json. No file: a video without logo, CTA and footer.
#   {"name": "Acme", "logo": "logo.png", "accent": "#2563EB", "cta": "try it free", "url": "acme.com"}
#   all keys are optional; logo is a square PNG, path relative to brand.json
set -euo pipefail
SLUG="${1:?slug}"; NAME="${2:?ProjectName (CamelCase, used for .tsrct/.mp4)}"; TRACK="${3:?music track}"
SKILL="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VIDEOS="${4:-$PWD/videos}"
DIR="$VIDEOS/$SLUG"
mkdir "$DIR" || { echo "refusing: $DIR already exists"; exit 1; }   # atomic claim, never merge into old work
mkdir -p "$DIR/assets/fonts" "$DIR/assets/sfx" "$DIR/.tesseract-work/checks" "$DIR/Previews" "$DIR/Versions"
cp "$SKILL"/assets/fonts/*.ttf "$DIR/assets/fonts/"
cp "$SKILL"/assets/sfx/*.wav "$DIR/assets/sfx/"
BRAND="${BRAND:-$VIDEOS/brand.json}"
if [ -f "$BRAND" ]; then
  cp "$BRAND" "$DIR/.tesseract-work/brand.json"
  LOGO="$(python3 -c 'import json,os,sys; b=json.load(open(sys.argv[1])); print(os.path.join(os.path.dirname(os.path.abspath(sys.argv[1])), b["logo"]) if b.get("logo") else "")' "$BRAND")"
  if [ -n "$LOGO" ]; then cp "$LOGO" "$DIR/assets/brand-logo.png"; fi
fi
cp "$SKILL/assets/music/$TRACK.mp3" "$DIR/assets/music.mp3"
sed -e "s#__SKILL_LIB__#$SKILL/lib#" -e "s#__NAME__#$NAME#g" "$SKILL/templates/build.py" > "$DIR/.tesseract-work/build.py"
sed -e "s#__NAME__#$NAME#g" -e "s#__SKILL__#$SKILL#g" "$SKILL/templates/rebuild.sh" > "$DIR/.tesseract-work/rebuild.sh"
chmod +x "$DIR/.tesseract-work/rebuild.sh"
echo "$DIR"
