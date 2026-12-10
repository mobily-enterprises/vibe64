#!/bin/sh
# CI's browser install (`playwright install --with-deps`) takes Chromium's system packages, fonts among them, from the
# Ubuntu archive through apt. Runner image ubuntu-26.04 20261207.23.1 gives apt no Ubuntu archive source, only
# Microsoft's, so that install stops at "E: Unable to locate package fonts-unifont". This adds the archive (main and
# universe, the release and its updates and security suites) only when apt reads no Ubuntu source, so an image that has
# its own mirror keeps it.
set -eu
sudo apt-get update -q
if apt-cache policy | grep -q 'o=Ubuntu,'; then
  exit 0
fi
. /etc/os-release
echo "apt reads no Ubuntu archive on this runner; adding it for ${VERSION_CODENAME}."
sudo tee /etc/apt/sources.list.d/ubuntu-archive.sources >/dev/null <<SOURCES
Types: deb
URIs: http://archive.ubuntu.com/ubuntu
Suites: ${VERSION_CODENAME} ${VERSION_CODENAME}-updates ${VERSION_CODENAME}-security
Components: main universe
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
SOURCES
sudo apt-get update -q
