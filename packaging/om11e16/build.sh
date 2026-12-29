#!/bin/bash
set -euo pipefail
umask 022
export LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=1798416000
cd "$(dirname "$0")/../.."
out="$(realpath -m "${1:-build/om16-deb}")"
mkdir -p "$out"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
root="$work/deb"
app="$root/opt/obs-master-rc8-lab"
mkdir -p "$root/DEBIAN" "$app" "$root/usr/bin" "$root/usr/share/applications"
cp -a desktop-app/node_modules/electron/dist/. "$app/"
mv "$app/electron" "$app/obs-master"
echo "fc96d460c1647efaaf98726eb8e2c28aef58c1bc57055bb83571819bac6c1c11  $app/obs-master" | sha256sum -c -
rm -f "$app/resources/default_app.asar" "$app/chrome-sandbox"
ln -s /opt/obs-master/chrome-sandbox "$app/chrome-sandbox"
node packaging/om11e16/asar.mjs "$work/staged" "$app/resources/app.asar"
python3 - "$app/lab.pyz" <<'PY'
import zipfile,sys,pathlib
src=pathlib.Path('packaging/om11e16/launcher')
with zipfile.ZipFile(sys.argv[1],'w') as z:
    for p in sorted(src.rglob('*')):
        if not p.is_file() or p.suffix=='.pyc' or '__pycache__' in p.parts:continue
        info=zipfile.ZipInfo(p.relative_to(src).as_posix(),(2026,12,28,0,0,0))
        info.external_attr=0o100644<<16
        z.writestr(info,p.read_bytes(),compress_type=zipfile.ZIP_DEFLATED,compresslevel=9)
PY
for test in test_launcher.py test_first_launch.py ws_local.py; do
    python3 -I -S "packaging/om11e16/qa/$test" "$app/lab.pyz"
done
cat > "$root/usr/bin/obs-master-rc8-lab" <<'EOF'
#!/bin/sh
exec /usr/bin/python3 -I -S /opt/obs-master-rc8-lab/lab.pyz "$@"
EOF
chmod 755 "$root/usr/bin/obs-master-rc8-lab"
install -Dm644 desktop-app/assets/icon.png "$root/usr/share/icons/hicolor/512x512/apps/obs-master-rc8-lab.png"
cat > "$root/usr/share/applications/obs-master-rc8-lab.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=OBS Master RC.8 LAB
Exec=/usr/bin/obs-master-rc8-lab --iniciar
Icon=obs-master-rc8-lab
Terminal=true
Categories=AudioVideo;Video;
EOF
find "$root" -type d -exec chmod 0755 {} +
cat > "$root/DEBIAN/control" <<EOF
Package: obs-master-rc8-lab
Version: 4.2.0~rc8+om11e16.3
Architecture: amd64
Section: video
Priority: optional
Maintainer: STDQ LAB <lab@stdq.invalid>
Installed-Size: $(du -sk --apparent-size "$root" | cut -f1)
Depends: obs-master, python3 (>= 3.11), procps, iproute2, libgtk-3-0t64 | libgtk-3-0, libnotify4, libnss3, libxss1, libxtst6, xdg-utils, libatspi2.0-0t64 | libatspi2.0-0, libuuid1, libsecret-1-0, libasound2t64 | libasound2
Description: STDQ OBS Master RC.8 isolated recording lab for broadcast
 Requires the existing RC.7 sandbox, OBS Studio and validated R3 lab profile.
EOF
(cd "$root"; find opt usr -type f -print0 | sort -z | xargs -0 md5sum > DEBIAN/md5sums)
find "$root" -exec touch -h -d "@$SOURCE_DATE_EPOCH" {} +
file="$out/OM11G5_RC8_LAB_amd64.deb"
dpkg-deb --build --root-owner-group --threads-max=1 -Zzstd -z12 "$root" "$file"
sha256sum "$file"
