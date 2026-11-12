// Linux: wrap the binary in a small launcher script.
//  - --gtk-version=3: avoids the GTK 3/4 mix crash ("GTK 2/3 symbols detected") on Linux Mint.
//  - Chromium's sandbox stays ON whenever it can work: with a setuid-root chrome-sandbox (the
//    .deb sets that up, see linux-after-install.sh) or with unprivileged user namespaces.
//    Only an AppImage on a system that restricts user namespaces (Ubuntu 24.04+ AppArmor
//    policy) — or running as root — falls back to --no-sandbox.
const fs = require('fs');
const path = require('path');

const LAUNCHER = (bin) => `#!/bin/sh
DIR="$(dirname "$(readlink -f "$0")")"
SANDBOX=""
userns_ok() {
  [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)" = "1" ] && return 1
  [ "$(cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null)" = "0" ] && return 1
  [ "$(cat /proc/sys/user/max_user_namespaces 2>/dev/null)" = "0" ] && return 1
  unshare --user true 2>/dev/null
}
if [ "$(id -u)" = "0" ]; then
  SANDBOX="--no-sandbox"                     # Chromium refuses to run as root with the sandbox
elif [ -u "$DIR/chrome-sandbox" ] && [ "$(stat -c %u "$DIR/chrome-sandbox" 2>/dev/null)" = "0" ]; then
  :                                          # setuid sandbox helper (.deb)
elif userns_ok; then
  :                                          # user-namespace sandbox
else
  SANDBOX="--no-sandbox"
  echo "DuoCall: no usable Chromium sandbox here (AppImage + restricted user namespaces); running without it. Install the .deb to keep it." >&2
fi
exec "$DIR/${bin}" --gtk-version=3 $SANDBOX "$@"
`;

// Windows: put DuoCall's icon and name/version into DuoCall.exe. electron-builder would do this
// with rcedit, which needs Wine on Linux; resedit is plain JavaScript (win.signAndEditExecutable
// is off in package.json, the builds aren't code-signed anyway).
function windowsResources(ctx) {
  const ResEdit = require('resedit');
  const exe = path.join(ctx.appOutDir, `${ctx.packager.appInfo.productFilename}.exe`);
  const ne = ResEdit.NtExecutable.from(fs.readFileSync(exe), { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(ne);
  const icons = ResEdit.Data.IconFile.from(fs.readFileSync(path.join(__dirname, 'icon.ico'))).icons.map((i) => i.data);
  const group = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries)[0];
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, group ? group.id : 1, group ? group.lang : 1033, icons);
  const vi = ResEdit.Resource.VersionInfo.fromEntries(res.entries)[0] || ResEdit.Resource.VersionInfo.createEmpty();
  const [a, b, c] = ctx.packager.appInfo.version.split('.').map((x) => parseInt(x, 10) || 0);
  const langs = vi.getAllLanguagesForStringValues();
  const lang = langs[0] || { lang: 1033, codepage: 1200 };
  vi.setFileVersion(a, b, c, 0, lang.lang);
  vi.setProductVersion(a, b, c, 0, lang.lang);
  vi.setStringValues(lang, {
    ProductName: 'DuoCall', FileDescription: 'DuoCall', CompanyName: 'DuoCall', InternalName: 'DuoCall',
    OriginalFilename: 'DuoCall.exe', LegalCopyright: '', FileVersion: `${a}.${b}.${c}`, ProductVersion: `${a}.${b}.${c}`,
  });
  vi.outputToResourceEntries(res.entries);
  res.outputResource(ne);
  fs.writeFileSync(exe, Buffer.from(ne.generate()));
}

exports.default = async (ctx) => {
  if (ctx.electronPlatformName === 'win32') return windowsResources(ctx);
  if (ctx.electronPlatformName !== 'linux') return;
  const name = ctx.packager.executableName;
  const exe = path.join(ctx.appOutDir, name);
  fs.renameSync(exe, exe + '-bin');
  fs.writeFileSync(exe, LAUNCHER(name + '-bin'), { mode: 0o755 });
};
