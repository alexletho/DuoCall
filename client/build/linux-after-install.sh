#!/bin/bash
# DuoCall .deb post-install.

# command-line launcher
if type update-alternatives >/dev/null 2>&1; then
  if [ -L '/usr/bin/duocall' ] && [ -e '/usr/bin/duocall' ] && [ "$(readlink '/usr/bin/duocall')" != '/etc/alternatives/duocall' ]; then
    rm -f '/usr/bin/duocall'
  fi
  update-alternatives --install '/usr/bin/duocall' 'duocall' '/opt/DuoCall/duocall' 100 || ln -sf '/opt/DuoCall/duocall' '/usr/bin/duocall'
else
  ln -sf '/opt/DuoCall/duocall' '/usr/bin/duocall'
fi

# Chromium sandbox: the setuid-root helper works everywhere, including systems that restrict
# unprivileged user namespaces (Ubuntu 24.04 / Linux Mint 22), so DuoCall never has to run
# with --no-sandbox when installed from the .deb. This is how Google Chrome is packaged too.
chown root:root '/opt/DuoCall/chrome-sandbox' || true
chmod 4755 '/opt/DuoCall/chrome-sandbox' || true

if hash update-mime-database 2>/dev/null; then update-mime-database /usr/share/mime || true; fi
if hash update-desktop-database 2>/dev/null; then update-desktop-database /usr/share/applications || true; fi
