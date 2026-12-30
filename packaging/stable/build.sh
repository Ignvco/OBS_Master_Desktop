#!/bin/bash
set -euo pipefail
umask 022
export LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=1798502400
cd "$(dirname "$0")/../.."
out=$(realpath -m "${1:-build/stable}")
mkdir -p "$out"
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
root="$tmp/deb"
app="$root/opt/obs-master-stdq"
mkdir -p "$root/DEBIAN" "$app" "$root/usr/bin" "$root/usr/share/applications"
cp -a desktop-app/node_modules/electron/dist/. "$app/"
mv "$app/electron" "$app/obs-master"
rm -f "$app/resources/default_app.asar"
test -f "$app/chrome-sandbox" && ! test -L "$app/chrome-sandbox" || exit 1
echo "fc96d460c1647efaaf98726eb8e2c28aef58c1bc57055bb83571819bac6c1c11  $app/obs-master" | sha256sum -c -
echo "f16e2562837856845cfc8ebf4aa7f78b57fdadc6b69130509b1db87ce5d2f869  $app/chrome-sandbox" | sha256sum -c -
node -e 'for (const file of ["./package.json", "./desktop-app/package.json"]) if (require(file).version !== "4.2.0") throw Error(file)'
node packaging/stable/asar.mjs "$tmp/stage" "$app/resources/app.asar"
python3 -I -S - "$app/station.pyz" <<'PY'
import zipfile,sys,pathlib
src=pathlib.Path('packaging/om11e16/launcher')
files={p.relative_to(src).as_posix():p for p in src.rglob('*')
       if p.is_file() and p.suffix!='.pyc' and '__pycache__' not in p.parts}
files['station.py']=files.pop('__main__.py')
files['__main__.py']=pathlib.Path('packaging/stable/launcher.py')
with zipfile.ZipFile(sys.argv[1],'w') as z:
    for name,p in sorted(files.items()):
        info=zipfile.ZipInfo(name,(2026,12,29,0,0,0))
        info.external_attr=0o100644<<16
        z.writestr(info,p.read_bytes(),compress_type=zipfile.ZIP_DEFLATED,compresslevel=9)
PY
cat > "$root/usr/bin/obs-master-stdq" <<'SH'
#!/bin/sh
export PATH=/usr/bin:/bin
exec /usr/bin/python3 -I -S /opt/obs-master-stdq/station.pyz "$@"
SH
chmod 755 "$root/usr/bin/obs-master-stdq"
install -Dm644 desktop-app/assets/icon.png "$root/usr/share/icons/hicolor/512x512/apps/obs-master-stdq.png"
cat > "$root/usr/share/applications/obs-master-stdq.desktop" <<'DESKTOP'
[Desktop Entry]
Type=Application
Name=OBS Master 4.2.0
Exec=/usr/bin/obs-master-stdq --iniciar
Icon=obs-master-stdq
Terminal=true
Categories=AudioVideo;Video;
DESKTOP
find "$root" -type d -exec chmod 0755 {} +
find "$app" -type f -exec chmod go-w {} +
chmod 4755 "$app/chrome-sandbox"
cat > "$root/DEBIAN/control" <<CONTROL
Package: obs-master-stdq
Version: 4.2.0-1
Architecture: amd64
Section: video
Priority: optional
Maintainer: STDQ Broadcast Studio <broadcast@localhost>
Installed-Size: $(du -sk --apparent-size "$root" | cut -f1)
Depends: python3 (>= 3.11), procps, iproute2, libgtk-3-0t64 | libgtk-3-0, libnotify4, libnss3, libxss1, libxtst6, xdg-utils, libatspi2.0-0t64 | libatspi2.0-0, libuuid1, libsecret-1-0, libasound2t64 | libasound2, libgbm1, libxkbcommon0, libdrm2
Suggests: obs-studio
Description: STDQ OBS Master 4.2.0 for Linux
 Standalone application with a private profile and optional RC.8 import.
CONTROL
(cd "$root"; find opt usr -type f -print0 | sort -z | xargs -0 md5sum > DEBIAN/md5sums)
find "$root" -exec touch -h -d "@$SOURCE_DATE_EPOCH" {} +
file="$out/obs-master-stdq_4.2.0-1_amd64.deb"
dpkg-deb --build --root-owner-group --threads-max=1 -Zzstd -z8 "$root" "$file"
sha256sum "$file"
