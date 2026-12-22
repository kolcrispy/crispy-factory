#!/usr/bin/env sh
set -eu

PURGE=0
for arg in "$@"; do
  case "$arg" in
    --purge) PURGE=1 ;;
    *) echo "Unknown option: $arg" >&2; exit 2 ;;
  esac
done

INSTALL_DIR="${CRISPY_INSTALL_DIR:-$HOME/.crispy-factory}"
CRISPY_HOME="${CRISPY_HOME:-$HOME/.crispy-factory}"
SKIP_PATH_EDIT="${CRISPY_SKIP_PATH_EDIT:-0}"
SKIP_AUTOSTART="${CRISPY_SKIP_AUTOSTART:-0}"

server_file="$CRISPY_HOME/server.json"
if [ -f "$server_file" ] && command -v bun >/dev/null 2>&1; then
  url=$(bun -e 'const d = JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(d.url || "");' "$server_file" 2>/dev/null || true)
  token=$(bun -e 'const d = JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(d.token || "");' "$server_file" 2>/dev/null || true)
  if [ -n "$url" ] && [ -n "$token" ]; then
    curl -fsS --max-time 5 -X POST -H "Authorization: Bearer $token" "${url%/}/api/shutdown" >/dev/null 2>&1 || true
    i=0
    while [ "$i" -lt 100 ] && [ -f "$server_file" ]; do
      sleep 0.1
      i=$((i + 1))
    done
  fi
fi

if [ "$SKIP_AUTOSTART" != "1" ]; then
  case "$(uname -s)" in
    Darwin)
      plist="$HOME/Library/LaunchAgents/com.crispy-factory.daemon.plist"
      launchctl bootout "gui/$(id -u)" "$plist" >/dev/null 2>&1 || launchctl unload "$plist" >/dev/null 2>&1 || true
      rm -f "$plist"
      ;;
    Linux)
      unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
      systemctl --user disable crispy-factory.service >/dev/null 2>&1 || true
      rm -f "$unit_dir/default.target.wants/crispy-factory.service" "$unit_dir/crispy-factory.service"
      systemctl --user daemon-reload >/dev/null 2>&1 || true
      ;;
  esac
fi

rm -rf "$INSTALL_DIR/bin" "$INSTALL_DIR/versions" "$INSTALL_DIR/current"

if [ "$SKIP_PATH_EDIT" != "1" ]; then
  for rc in "$HOME/.zshrc" "$HOME/.bashrc" "$HOME/.profile"; do
    [ -f "$rc" ] || continue
    tmp="${rc}.crispy.tmp.$$"
    grep -v "# crispy-factory" "$rc" > "$tmp" || true
    mv "$tmp" "$rc"
  done
fi

if [ "$PURGE" = "1" ]; then
  rm -rf "$CRISPY_HOME"
  [ "$INSTALL_DIR" != "$CRISPY_HOME" ] && rm -rf "$INSTALL_DIR"
  echo "Uninstalled crispy-factory and purged user data at $CRISPY_HOME."
else
  echo "Uninstalled crispy-factory from $INSTALL_DIR. User data preserved at $CRISPY_HOME."
fi
