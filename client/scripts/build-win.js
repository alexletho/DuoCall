// Windows installer from Linux without Wine.
// electron-builder makes the NSIS uninstaller by running the installer stub once — under Wine
// on Linux. On macOS it instead cuts the uninstaller out of the stub with a pure-JavaScript
// reader (UninstallerReader). This script switches that path on here too, so a broken or
// missing Wine doesn't matter. (The exe's icon/version are set in build/afterPack.js.)
const macosVersion = require('app-builder-lib/out/util/macosVersion');
macosVersion.isMacOsCatalina = () => true;
const { build, Platform } = require('electron-builder');

build({ targets: Platform.WINDOWS.createTarget() })
  .then((files) => console.log('built', files.filter((f) => f.endsWith('.exe')).join(', ')))
  .catch((e) => { console.error(e); process.exit(1); });
