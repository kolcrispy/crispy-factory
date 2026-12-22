#!/usr/bin/env sh
set -eu

VERSION="${CRISPY_VERSION:-latest}"
while [ $# -gt 0 ]; do
  case "$1" in
    --version)
      VERSION="$2"
      shift 2
      ;;
    --version=*)
      VERSION="${1#*=}"
      shift
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

INSTALL_DIR="${CRISPY_INSTALL_DIR:-$HOME/.crispy-factory}"
CRISPY_HOME="${CRISPY_HOME:-$HOME/.crispy-factory}"
BASE_URL="${CRISPY_RELEASE_BASE_URL:-https://github.com/kolcrispy/crispy-factory}"
BASE_URL="${BASE_URL%/}"
SKIP_PATH_EDIT="${CRISPY_SKIP_PATH_EDIT:-0}"
SKIP_AUTOSTART="${CRISPY_SKIP_AUTOSTART:-0}"
SKIP_START="${CRISPY_SKIP_START:-0}"

if ! command -v bun >/dev/null 2>&1; then
  echo "Installing Bun..."
  curl -fsSL https://bun.sh/install | bash
  export PATH="$HOME/.bun/bin:$PATH"
  if ! command -v bun >/dev/null 2>&1; then
    echo "Bun installation finished, but 'bun' is still not on PATH." >&2
    exit 1
  fi
fi

normalize_tag() {
  raw="$1"
  case "$raw" in
    v[0-9]*.[0-9]*.[0-9]*) echo "$raw" ;;
    [0-9]*.[0-9]*.[0-9]*) echo "v$raw" ;;
    *) echo "Invalid version tag: $raw" >&2; exit 2 ;;
  esac
}

resolve_latest() {
  headers=$(curl -fsSI "$BASE_URL/releases/latest")
  loc=$(printf '%s\n' "$headers" | awk 'tolower($1)=="location:" {print $2}' | tail -n 1 | tr -d '\r')
  tag=$(printf '%s\n' "$loc" | sed -n 's|.*/releases/tag/\([^/?#]*\).*|\1|p')
  if [ -z "$tag" ]; then
    echo "Could not determine latest release from $BASE_URL/releases/latest" >&2
    exit 1
  fi
  normalize_tag "$tag"
}

verify_sha256() {
  file="$1"
  sums="$2"
  name="$3"
  expected=$(awk -v target="$name" '{
    hash=$1; fname=$2; sub(/^\*/, "", fname); sub(/^\.\//, "", fname);
    if (fname == target) { print tolower(hash); exit }
  }' "$sums")
  if [ -z "$expected" ]; then
    echo "Checksum entry for $name not found in SHA256SUMS.txt" >&2
    exit 1
  fi
  if command -v sha256sum >/dev/null 2>&1; then
    actual=$(sha256sum "$file" | awk '{print tolower($1)}')
  elif command -v shasum >/dev/null 2>&1; then
    actual=$(shasum -a 256 "$file" | awk '{print tolower($1)}')
  else
    echo "Neither sha256sum nor shasum is available to verify SHA256." >&2
    exit 1
  fi
  if [ "$actual" != "$expected" ]; then
    echo "SHA256 mismatch for $name: expected $expected, got $actual" >&2
    exit 1
  fi
}

stop_daemon() {
  DAEMON_STOPPED=0
  DAEMON_MANUAL=0
  DAEMON_PORT=""
  server_file="$CRISPY_HOME/server.json"
  [ -f "$server_file" ] || return 0
  url=$(bun -e 'const d = JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(d.url || "");' "$server_file" 2>/dev/null || true)
  token=$(bun -e 'const d = JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(d.token || "");' "$server_file" 2>/dev/null || true)
  [ -n "$url" ] && [ -n "$token" ] || return 0
  DAEMON_PORT=$(bun -e 'const u = new URL(process.argv[1]); console.log(u.port || "");' "$url" 2>/dev/null || true)
  curl -fsS --max-time 2 "${url%/}/health" >/dev/null 2>&1 || return 0
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST -H "Authorization: Bearer $token" "${url%/}/api/shutdown" || echo "000")
  if [ "$code" = "404" ]; then
    DAEMON_MANUAL=1
    return 0
  fi
  if [ "$code" -lt 200 ] || [ "$code" -ge 300 ]; then
    echo "Failed to stop running daemon (status $code). Stop it manually with 'crispy stop' and retry." >&2
    exit 1
  fi
  i=0
  while [ "$i" -lt 100 ]; do
    if [ ! -f "$server_file" ] && ! curl -fsS --max-time 1 "${url%/}/health" >/dev/null 2>&1; then
      DAEMON_STOPPED=1
      return 0
    fi
    sleep 0.1
    i=$((i + 1))
  done
  echo "Daemon did not stop within 10 seconds. Stop it manually with 'crispy stop' and retry." >&2
  exit 1
}

if [ "$VERSION" = "latest" ] || [ -z "$VERSION" ]; then
  TAG=$(resolve_latest)
else
  TAG=$(normalize_tag "$VERSION")
fi

CURRENT_FILE="$INSTALL_DIR/current"
EXISTING_TAG=""
[ -f "$CURRENT_FILE" ] && EXISTING_TAG=$(tr -d '\r\n' < "$CURRENT_FILE")

VERSIONS_DIR="$INSTALL_DIR/versions"
TARGET_DIR="$VERSIONS_DIR/$TAG"
ARCHIVE_NAME="crispy-factory-${TAG}.tar.gz"
DOWNLOAD_BASE="$BASE_URL/releases/download/$TAG"

mkdir -p "$VERSIONS_DIR"
STAGING_NAME=".staging-${TAG}-$(date +%s)-$$"
STAGING_DIR="$VERSIONS_DIR/$STAGING_NAME"
EXTRACT_DIR="$STAGING_DIR/extract"
ARCHIVE_PATH="$STAGING_DIR/$ARCHIVE_NAME"
SUMS_PATH="$STAGING_DIR/SHA256SUMS.txt"
mkdir -p "$EXTRACT_DIR"
trap 'rm -rf "$STAGING_DIR"' EXIT

echo "Downloading crispy-factory $TAG..."
curl -fsSL "$DOWNLOAD_BASE/$ARCHIVE_NAME" -o "$ARCHIVE_PATH"
curl -fsSL "$DOWNLOAD_BASE/SHA256SUMS.txt" -o "$SUMS_PATH"
verify_sha256 "$ARCHIVE_PATH" "$SUMS_PATH" "$ARCHIVE_NAME"

tar -xzf "$ARCHIVE_PATH" -C "$EXTRACT_DIR" --strip-components=1
(
  cd "$EXTRACT_DIR"
  bun install --frozen-lockfile
  bun run postinstall
)

stop_daemon

BACKUP_DIR=""
if [ -d "$TARGET_DIR" ]; then
  BACKUP_DIR="$VERSIONS_DIR/.old-${TAG}-$$"
  mv "$TARGET_DIR" "$BACKUP_DIR"
fi
if ! mv "$EXTRACT_DIR" "$TARGET_DIR"; then
  [ -n "$BACKUP_DIR" ] && [ -d "$BACKUP_DIR" ] && mv "$BACKUP_DIR" "$TARGET_DIR"
  exit 1
fi
[ -n "$BACKUP_DIR" ] && [ -d "$BACKUP_DIR" ] && rm -rf "$BACKUP_DIR"

CURRENT_TMP="$INSTALL_DIR/current.tmp.$$"
printf '%s' "$TAG" > "$CURRENT_TMP"
mv "$CURRENT_TMP" "$CURRENT_FILE"

BIN_DIR="$INSTALL_DIR/bin"
mkdir -p "$BIN_DIR"
cat > "$BIN_DIR/crispy" <<'SHIM'
#!/usr/bin/env sh
set -eu
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
INSTALL_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
if [ ! -f "$INSTALL_DIR/current" ]; then
  echo "crispy-factory is not installed: missing $INSTALL_DIR/current" >&2
  exit 1
fi
TAG=$(tr -d '\r\n' < "$INSTALL_DIR/current")
exec bun "$INSTALL_DIR/versions/$TAG/apps/cli/src/index.ts" "$@"
SHIM
chmod 755 "$BIN_DIR/crispy"

for dir in "$VERSIONS_DIR"/*; do
  [ -d "$dir" ] || continue
  name=$(basename "$dir")
  if [ "$name" = "$TAG" ] || [ "$name" = "$EXISTING_TAG" ] || [ "$name" = "$STAGING_NAME" ]; then
    continue
  fi
  rm -rf "$dir" || true
done

if [ "$SKIP_PATH_EDIT" != "1" ]; then
  LINE="export PATH=\"$BIN_DIR:\$PATH\" # crispy-factory"
  case "${SHELL:-}" in
    */zsh) RC="$HOME/.zshrc" ;;
    */bash) RC="$HOME/.bashrc" ;;
    *) RC="$HOME/.profile" ;;
  esac
  if [ ! -f "$RC" ] || ! grep -q "# crispy-factory" "$RC"; then
    printf '\n%s\n' "$LINE" >> "$RC"
  fi
fi

CLI_ENTRY="$TARGET_DIR/apps/cli/src/index.ts"
if [ "$SKIP_AUTOSTART" != "1" ]; then
  if ! bun "$CLI_ENTRY" autostart enable; then
    echo "Warning: could not enable login auto-start automatically. Run 'crispy autostart enable' later." >&2
  fi
fi

echo "Installed crispy-factory $TAG to $INSTALL_DIR"
if [ "$DAEMON_STOPPED" = "1" ] && [ "$SKIP_START" != "1" ]; then
  if [ -n "$DAEMON_PORT" ]; then
    if bun "$CLI_ENTRY" start --port "$DAEMON_PORT"; then
      echo "Restarted the daemon on $TAG."
    else
      echo "Warning: stopped the previous daemon, but could not restart on $TAG. Run 'crispy start' manually." >&2
    fi
  else
    if bun "$CLI_ENTRY" start; then
      echo "Restarted the daemon on $TAG."
    else
      echo "Warning: stopped the previous daemon, but could not restart on $TAG. Run 'crispy start' manually." >&2
    fi
  fi
elif [ "$DAEMON_STOPPED" = "1" ]; then
  echo "Stopped the running daemon. Start it again with 'crispy start'."
elif [ "$DAEMON_MANUAL" = "1" ]; then
  echo "Warning: running daemon does not support auto-stop. Restart it manually with 'crispy start'." >&2
elif [ -z "$EXISTING_TAG" ] && [ "$SKIP_START" != "1" ]; then
  if ! bun "$CLI_ENTRY" start; then
    echo "Warning: could not start daemon automatically. Run 'crispy start' manually." >&2
  fi
fi
echo "Next: run 'crispy doctor' to verify git, gh, and agent providers (agy / omp)."
