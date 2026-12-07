#!/usr/bin/env sh
# Build a release OpsPilot and install it for the current user, so it shows up
# in the desktop's application search (XFCE, GNOME, KDE: any freedesktop menu).
#
#   npm run desktop:install            build, then install
#   npm run desktop:install -- --skip-build    install the existing release binary
#   npm run desktop:install -- --uninstall
#
# Installs to ~/.local only: no sudo, nothing outside the user's home.
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
data=${XDG_DATA_HOME:-$HOME/.local/share}
bin_dir=$HOME/.local/bin
# File names for the launcher and icon. Not the bundle identifier
# (io.opspilot.desktop): that already ends in .desktop.
app_id=opspilot
desktop_file=$data/applications/$app_id.desktop

refresh() {
  command -v update-desktop-database >/dev/null && update-desktop-database -q "$data/applications" || true
  command -v gtk-update-icon-cache >/dev/null && gtk-update-icon-cache -q -t "$data/icons/hicolor" || true
}

if [ "${1:-}" = "--uninstall" ]; then
  rm -f "$bin_dir/opspilot" "$desktop_file"
  for size in 32 64 128 256 512; do
    rm -f "$data/icons/hicolor/${size}x${size}/apps/$app_id.png"
  done
  refresh
  echo "removed OpsPilot from $HOME/.local"
  exit 0
fi

if [ "${1:-}" != "--skip-build" ]; then
  # A plain `cargo build` binary loads the page from the vite dev server; only
  # `tauri build` embeds the frontend, so this is the one that runs on its own.
  (cd "$root" && npx tauri build --no-bundle)
fi

binary=$root/target/release/opspilot
[ -x "$binary" ] || { echo "no release binary at $binary: run without --skip-build" >&2; exit 1; }

mkdir -p "$bin_dir" "$data/applications"
# Copy, not link: a later `cargo build --release` must not swap the binary
# under a running app. Write beside the target, then rename over it.
cp "$binary" "$bin_dir/.opspilot.new"
mv -f "$bin_dir/.opspilot.new" "$bin_dir/opspilot"

icons=$root/src-tauri/icons
install_icon() { # size source
  mkdir -p "$data/icons/hicolor/${1}x${1}/apps"
  cp "$2" "$data/icons/hicolor/${1}x${1}/apps/$app_id.png"
}
install_icon 32 "$icons/32x32.png"
install_icon 64 "$icons/64x64.png"
install_icon 128 "$icons/128x128.png"
install_icon 256 "$icons/128x128@2x.png"
install_icon 512 "$icons/icon.png"

# Exec is absolute: ~/.local/bin is often not on the PATH a desktop session
# starts launchers with.
cat >"$desktop_file.new" <<EOF
[Desktop Entry]
Type=Application
Name=OpsPilot
GenericName=SSH Client
Comment=SSH, SFTP, tunnels and terminals in one workspace
Exec=$bin_dir/opspilot
Icon=$app_id
Terminal=false
Categories=Network;RemoteAccess;
Keywords=ssh;sftp;terminal;tunnel;docker;kubernetes;database;remote;
StartupWMClass=Opspilot
StartupNotify=true
EOF
mv -f "$desktop_file.new" "$desktop_file"

refresh
echo "installed: $bin_dir/opspilot"
echo "launcher:  $desktop_file (search \"OpsPilot\" in the application menu)"
