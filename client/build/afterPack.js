// Linux: wrap the binary so it starts with --no-sandbox. Ubuntu 24.04+ blocks Chromium's
// sandbox for apps outside /opt with AppArmor, which makes AppImages crash on launch.
// --gtk-version=3: avoids the GTK 3/4 mix crash ("GTK 2/3 symbols detected") on Linux Mint.
const fs = require('fs');
const path = require('path');

exports.default = async (ctx) => {
  if (ctx.electronPlatformName !== 'linux') return;
  const name = ctx.packager.executableName;
  const exe = path.join(ctx.appOutDir, name);
  fs.renameSync(exe, exe + '-bin');
  fs.writeFileSync(exe,
    '#!/bin/sh\n' +
    `exec "$(dirname "$(readlink -f "$0")")/${name}-bin" --no-sandbox --gtk-version=3 "$@"\n`, { mode: 0o755 });
};
