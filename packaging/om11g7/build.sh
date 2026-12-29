#!/bin/bash
set -euo pipefail
umask 022
export LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=1798416000
cd "$(dirname "$0")/../.."
out=$(realpath -m "${1:-build/om11g7}")
mkdir -p "$out"
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
root="$tmp/deb"
app="$root/opt/obs-master-rc8"
mkdir -p "$root/DEBIAN" "$app" "$root/usr/bin" "$root/usr/share/applications"
cp -a desktop-app/node_modules/electron/dist/. "$app/"
mv "$app/electron" "$app/obs-master"
rm -f "$app/resources/default_app.asar"
test -f "$app/chrome-sandbox" && ! test -L "$app/chrome-sandbox" || exit 1
echo "fc96d460c1647efaaf98726eb8e2c28aef58c1bc57055bb83571819bac6c1c11  $app/obs-master" | sha256sum -c -
echo "f16e2562837856845cfc8ebf4aa7f78b57fdadc6b69130509b1db87ce5d2f869  $app/chrome-sandbox" | sha256sum -c -
node packaging/om11e16/asar.mjs "$tmp/stage" "$app/resources/app.asar"
python3 -I -S - "$app/rc8.pyz" <<'PY'
import zipfile,sys,pathlib
src=pathlib.Path('packaging/om11e16/launcher')
files={p.relative_to(src).as_posix():p for p in src.rglob('*')
       if p.is_file() and p.suffix!='.pyc' and '__pycache__' not in p.parts}
files['station.py']=files.pop('__main__.py')
files['__main__.py']=pathlib.Path('packaging/om11g7/rc8.py')
with zipfile.ZipFile(sys.argv[1],'w') as z:
    for name,p in sorted(files.items()):
        info=zipfile.ZipInfo(name,(2026,12,28,0,0,0))
        info.external_attr=0o100644<<16
        z.writestr(info,p.read_bytes(),compress_type=zipfile.ZIP_DEFLATED,compresslevel=9)
PY
cat > "$root/usr/bin/obs-master-rc8" <<'SH'
#!/bin/sh
export PATH=/usr/bin:/bin
exec /usr/bin/python3 -I -S /opt/obs-master-rc8/rc8.pyz "$@"
SH
chmod 755 "$root/usr/bin/obs-master-rc8"
install -Dm644 desktop-app/assets/icon.png "$root/usr/share/icons/hicolor/512x512/apps/obs-master-rc8.png"
cat > "$root/usr/share/applications/obs-master-rc8.desktop" <<'DESKTOP'
[Desktop Entry]
Type=Application
Name=OBS Master RC.8
Exec=/usr/bin/obs-master-rc8 --iniciar
Icon=obs-master-rc8
Terminal=true
Categories=AudioVideo;Video;
DESKTOP
find "$root" -type d -exec chmod 0755 {} +
find "$app" -type f -exec chmod go-w {} +
chmod 4755 "$app/chrome-sandbox"
cat > "$root/DEBIAN/control" <<CONTROL
Package: obs-master-rc8
Version: 4.2.0~rc8+om11g7.2
Architecture: amd64
Section: video
Priority: optional
Maintainer: STDQ Broadcast Studio <broadcast@localhost>
Installed-Size: $(du -sk --apparent-size "$root" | cut -f1)
Depends: python3 (>= 3.11), procps, iproute2, libgtk-3-0t64 | libgtk-3-0, libnotify4, libnss3, libxss1, libxtst6, xdg-utils, libatspi2.0-0t64 | libatspi2.0-0, libuuid1, libsecret-1-0, libasound2t64 | libasound2, libgbm1, libxkbcommon0, libdrm2
Suggests: obs-studio
Description: STDQ OBS Master RC.8 for Linux
 Standalone application with a private profile and optional OM-11E.16 import.
CONTROL
(cd "$root"; find opt usr -type f -print0 | sort -z | xargs -0 md5sum > DEBIAN/md5sums)
find "$root" -exec touch -h -d "@$SOURCE_DATE_EPOCH" {} +
file="$out/OM11G7_2_RC8_amd64.deb"
dpkg-deb --build --root-owner-group --threads-max=1 -Zzstd -z8 "$root" "$file"
sha256sum "$file"
