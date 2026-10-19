#!/bin/sh
# Renders every app icon (iOS, Android, PWA, favicon) from resources/icon.svg.
# Requires Google Chrome (headless SVG renderer) and ImageMagick.
set -eu

cd "$(dirname "$0")/.."
SRC=resources/icon.svg
OUT=$(mktemp -d)
trap 'rm -rf "$OUT"' EXIT
CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

render() { # svg png
  "$CHROME" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=1 \
    --default-background-color=00000000 --window-size=1024,1024 \
    --screenshot="$2" "file://$1" >/dev/null 2>&1
}

# Dark: transparent background (iOS draws its own), mark filled with the brand gradient.
perl -0pe '
  s{<g id="background">.*?</g>}{}s;
  s{<g id="mark" filter="url\(#shadow\)">}{<g id="mark">};
  s{<stop offset="0" stop-color="#ffffff"/>\s*<stop offset="1" stop-color="#e7ebff"/>}{<stop offset="0" stop-color="#9db4ff"/><stop offset="1" stop-color="#a86bff"/>}s;
' "$SRC" > "$OUT/dark.svg"

# Tinted: grayscale mark on black; iOS applies the user's tint.
perl -0pe '
  s{<g id="background">.*?</g>}{<rect width="1024" height="1024" fill="#000"/>}s;
  s{<g id="mark" filter="url\(#shadow\)">}{<g id="mark">};
  s{<stop offset="0" stop-color="#ffffff"/>\s*<stop offset="1" stop-color="#e7ebff"/>}{<stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#cfcfcf"/>}s;
' "$SRC" > "$OUT/tinted.svg"

# Android adaptive foreground: mark shrunk into the 66/108 safe zone.
perl -0pe 's{<g id="mark" filter="url\(#shadow\)">}{<g id="mark" filter="url(#shadow)" transform="translate(512 512) scale(0.8) translate(-512 -512)">}' \
  "$SRC" > "$OUT/android.svg"

# Favicon: same art inside a rounded square.
perl -0pe '
  s{<defs>}{<defs>\n    <clipPath id="squircle"><rect width="1024" height="1024" rx="230"/></clipPath>};
  s{(<g id="background">.*?</g>\s*<g id="mark".*?</g>\s*</g>)}{<g clip-path="url(#squircle)">\n$1\n</g>}s;
' "$SRC" > "$OUT/favicon.svg"

cp "$SRC" "$OUT/light.svg"
for v in light dark tinted android; do render "$OUT/$v.svg" "$OUT/$v.png"; done

# iOS (1024, light/tinted must be opaque)
IOS=ios/App/App/Assets.xcassets/AppIcon.appiconset
magick "$OUT/light.png" -alpha off "$IOS/AppIcon-512@2x.png"
magick "$OUT/dark.png" "$IOS/AppIcon-Dark.png"
magick "$OUT/tinted.png" -alpha off -colorspace Gray "$IOS/AppIcon-Tinted.png"

# PWA / web
for dir in public server/public; do
  [ -d "$dir" ] || continue
  magick "$OUT/light.png" -alpha off -resize 512x512 "$dir/icon-512.png"
  magick "$OUT/light.png" -alpha off -resize 192x192 "$dir/icon-192.png"
  magick "$OUT/light.png" -alpha off -resize 180x180 "$dir/apple-touch-icon.png"
  cp "$OUT/favicon.svg" "$dir/favicon.svg"
done

# Android: legacy square + round launcher, and adaptive foreground at 108dp.
RES=android/app/src/main/res
for pair in mdpi:48 hdpi:72 xhdpi:96 xxhdpi:144 xxxhdpi:192; do
  d=${pair%%:*}; s=${pair##*:}; fg=$((s * 108 / 48))
  magick "$OUT/light.png" -alpha off -resize "${s}x${s}" "$RES/mipmap-$d/ic_launcher.png"
  magick "$OUT/light.png" -resize "${s}x${s}" \
    \( +clone -alpha extract -fill black -colorize 100 -fill white \
       -draw "circle $((s / 2)),$((s / 2)) $((s / 2)),0" \) \
    -alpha off -compose CopyOpacity -composite "$RES/mipmap-$d/ic_launcher_round.png"
  magick "$OUT/android.png" -alpha off -resize "${fg}x${fg}" "$RES/mipmap-$d/ic_launcher_foreground.png"
done

echo "Icons written."
