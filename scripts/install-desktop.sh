#!/usr/bin/env sh
# Build a release OpsPilot and install it for the current user, so it shows up
# in the desktop's application search (XFCE, GNOME, KDE: any freedesktop menu).
#
#   npm run desktop:install            build, then install
#   npm run desktop:install -- --skip-build    install the existing release binary
#   npm run desktop:install -- --uninstall
#   npm run desktop:install -- --dry-run       say what would happen, change nothing
#
# Installs to ~/.local only. Before installing (and on --uninstall) it also
# removes earlier installs, so the menu shows one OpsPilot:
#   - the `ops-pilot` system package that `tauri build` bundles (.deb/.rpm),
#     via sudo, which asks for the password. With no terminal to ask in, it
#     prints the command instead;
#   - any other OpsPilot launcher in ~/.local/share/applications.
# A running installed OpsPilot is asked to quit first and is started again
# afterwards. A dev build (target/...) is never touched.
set -eu

# Under `set -e`, a loop or function whose last command is a false
# `[ ... ] && x` ends the script (dash), so tests here are written as `if`.
dry=0
mode=install
for a in "$@"; do
  case "$a" in
    --uninstall) mode=uninstall ;;
    --skip-build) mode=skip-build ;;
    --dry-run) dry=1 ;;
    *) echo "unknown option: $a" >&2; exit 2 ;;
  esac
done
run() { # print, and run unless --dry-run
  echo "+ $*"
  if [ "$dry" = 0 ]; then "$@"; fi
}

root=$(cd "$(dirname "$0")/.." && pwd)
data=${XDG_DATA_HOME:-$HOME/.local/share}
bin_dir=$HOME/.local/bin
# File names for the launcher and icon. Not the bundle identifier
# (io.opspilot.desktop): that already ends in .desktop.
app_id=opspilot
desktop_file=$data/applications/$app_id.desktop

refresh() {
  if [ "$dry" = 1 ]; then return 0; fi
  command -v update-desktop-database >/dev/null && update-desktop-database -q "$data/applications" || true
  command -v gtk-update-icon-cache >/dev/null && gtk-update-icon-cache -q -t "$data/icons/hicolor" || true
}

# Binaries that count as "the installed app": ours and the system package's.
installed_bins="$bin_dir/opspilot /usr/bin/opspilot"

# PIDs of running OpsPilots started from an installed binary. Matched by exact
# process name and then by /proc/<pid>/exe, never by a command-line pattern
# (pkill -f would also match this shell, CLAUDE.md §18.26). A binary replaced
# since it started reads as "<path> (deleted)".
running_installed() {
  for pid in $(pgrep -x opspilot 2>/dev/null || true); do
    exe=$(readlink "/proc/$pid/exe" 2>/dev/null || true)
    exe=${exe% (deleted)}
    for b in $installed_bins; do
      if [ "$exe" = "$b" ]; then echo "$pid"; fi
    done
  done
  return 0
}

stopped=""
stop_running() {
  pids=$(running_installed)
  if [ -z "$pids" ]; then return 0; fi
  echo "OpsPilot is running (pid $(echo $pids)): asking it to quit"
  stopped=1
  if [ "$dry" = 1 ]; then return 0; fi
  kill $pids 2>/dev/null || true
  i=0
  while [ -n "$(running_installed)" ] && [ $i -lt 50 ]; do sleep 0.1; i=$((i + 1)); done
  left=$(running_installed)
  if [ -n "$left" ]; then
    echo "still running after 5 s: stopping pid $(echo $left)"
    kill -9 $left 2>/dev/null || true
  fi
}

# The package `tauri build` bundles is named after productName: ops-pilot.
remove_system_package() {
  pkg=""
  if command -v dpkg-query >/dev/null && dpkg-query -W -f='${Status}' ops-pilot 2>/dev/null | grep -q "install ok installed"; then
    pkg=dpkg
  elif command -v rpm >/dev/null && rpm -q ops-pilot >/dev/null 2>&1; then
    pkg=rpm
  fi
  if [ -z "$pkg" ]; then return 0; fi
  if [ "$pkg" = dpkg ]; then cmd="sudo dpkg -r ops-pilot"; else cmd="sudo rpm -e ops-pilot"; fi
  echo "an earlier OpsPilot is installed system-wide (package ops-pilot)"
  if [ "$dry" = 1 ]; then
    echo "+ $cmd"
  elif [ -t 0 ]; then
    # shellcheck disable=SC2086
    $cmd || echo "could not remove it; run: $cmd" >&2
  else
    echo "no terminal to ask for the sudo password; remove it with: $cmd" >&2
  fi
}

# Other OpsPilot launchers in the user's menu (an older name or install).
remove_stray_launchers() {
  for f in "$data"/applications/*.desktop; do
    if [ -f "$f" ] && [ "$f" != "$desktop_file" ] && grep -qx "Name=OpsPilot" "$f"; then
      run rm -f "$f"
    fi
  done
  return 0
}

remove_previous() {
  remove_system_package
  remove_stray_launchers
}

if [ "$mode" = uninstall ]; then
  stop_running
  remove_previous
  run rm -f "$bin_dir/opspilot" "$desktop_file"
  for size in 32 64 128 256 512; do
    run rm -f "$data/icons/hicolor/${size}x${size}/apps/$app_id.png"
  done
  refresh
  echo "removed OpsPilot"
  exit 0
fi

if [ "$mode" = install ] && [ "$dry" = 0 ]; then
  # A plain `cargo build` binary loads the page from the vite dev server; only
  # `tauri build` embeds the frontend, so this is the one that runs on its own.
  (cd "$root" && npx tauri build --no-bundle)
fi

binary=$root/target/release/opspilot
[ -x "$binary" ] || [ "$dry" = 1 ] || { echo "no release binary at $binary: run without --skip-build" >&2; exit 1; }

stop_running
remove_previous
if [ "$dry" = 1 ]; then
  echo "+ install $binary as $bin_dir/opspilot, with $desktop_file and icons"
  if [ -n "$stopped" ]; then echo "+ start $bin_dir/opspilot again"; fi
  exit 0
fi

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
if [ -n "$stopped" ]; then
  # Started detached from this shell, as the launcher would start it.
  nohup "$bin_dir/opspilot" >/dev/null 2>&1 &
  echo "restarted: OpsPilot was running, so the new version was started"
fi
