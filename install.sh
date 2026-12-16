#!/bin/sh
# One-line installer for waitfor (https://github.com/vectrasys/waitfor)
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/vectrasys/waitfor/main/install.sh | sh
#   curl -fsSL https://raw.githubusercontent.com/vectrasys/waitfor/main/install.sh | sh -s -- --uninstall
# Options:
#   --version <tag>     Install a specific release tag (e.g. v0.1.0); default: latest release or main
#   --source            Force source install (Node >= 22 or Bun) instead of prebuilt binary
#   --dir <path>        Install directory (default: ~/.local/share/waitfor)
#   --bin-dir <path>    Symlink/binary directory (default: ~/.local/bin)
#   --uninstall         Remove waitfor binary and install directory
#   --help              Show this message

set -eu

REPO="vectrasys/waitfor"
INSTALL_DIR="${WAITFOR_INSTALL_DIR:-$HOME/.local/share/waitfor}"
BIN_DIR="${WAITFOR_BIN_DIR:-$HOME/.local/bin}"
VERSION="${WAITFOR_VERSION:-}"
FORCE_SOURCE=0
UNINSTALL=0

say() {
  printf '%s\n' "$*"
}

err() {
  printf 'waitfor install: %s\n' "$*" >&2
  exit 1
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version)
      [ "$#" -ge 2 ] || err "--version requires a value"
      VERSION="$2"
      shift 2
      ;;
    --dir)
      [ "$#" -ge 2 ] || err "--dir requires a value"
      INSTALL_DIR="$2"
      shift 2
      ;;
    --bin-dir)
      [ "$#" -ge 2 ] || err "--bin-dir requires a value"
      BIN_DIR="$2"
      shift 2
      ;;
    --source)
      FORCE_SOURCE=1
      shift
      ;;
    --uninstall)
      UNINSTALL=1
      shift
      ;;
    -h|--help)
      sed -n '2,12p' "$0" 2>/dev/null || say "Install waitfor into $BIN_DIR"
      exit 0
      ;;
    *)
      err "unknown option: $1"
      ;;
  esac
done

if [ "$UNINSTALL" -eq 1 ]; then
  rm -f "$BIN_DIR/waitfor"
  rm -rf "$INSTALL_DIR"
  say "Removed waitfor from $BIN_DIR/waitfor and $INSTALL_DIR"
  exit 0
fi

command -v curl >/dev/null 2>&1 || err "curl is required"

detect_platform() {
  os="$(uname -s | tr '[:upper:]' '[:lower:]')"
  arch="$(uname -m)"
  case "$os" in
    darwin) os="darwin" ;;
    linux) os="linux" ;;
    *) os="" ;;
  esac
  case "$arch" in
    x86_64|amd64) arch="x64" ;;
    arm64|aarch64) arch="arm64" ;;
    *) arch="" ;;
  esac
  if [ -n "$os" ] && [ -n "$arch" ]; then
    printf '%s-%s' "$os" "$arch"
  fi
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    printf ''
  fi
}

fetch_latest_tag() {
  curl -fsSL "https://api.github.com/repos/$REPO/releases/latest" 2>/dev/null \
    | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
    | head -n 1 || true
}

install_binary() {
  tag="$1"
  platform="$2"
  asset="waitfor-${platform}"
  base_url="https://github.com/$REPO/releases/download/$tag"
  tmp_dir="$(mktemp -d)"
  trap 'rm -rf "$tmp_dir"' EXIT INT TERM

  say "Downloading prebuilt binary $asset ($tag)..."
  if ! curl -fsSL "$base_url/$asset" -o "$tmp_dir/$asset" 2>/dev/null; then
    rm -rf "$tmp_dir"
    trap - EXIT INT TERM
    return 1
  fi

  if curl -fsSL "$base_url/SHA256SUMS" -o "$tmp_dir/SHA256SUMS" 2>/dev/null; then
    expected="$(awk -v f="$asset" '$2 == f || $2 == ("*" f) {print $1; exit}' "$tmp_dir/SHA256SUMS")"
    actual="$(sha256_file "$tmp_dir/$asset")"
    if [ -n "$expected" ] && [ -n "$actual" ]; then
      [ "$expected" = "$actual" ] || err "SHA-256 mismatch for $asset (expected $expected, got $actual)"
      say "Verified SHA-256 checksum."
    fi
  fi

  mkdir -p "$INSTALL_DIR/bin" "$BIN_DIR"
  chmod +x "$tmp_dir/$asset"
  mv "$tmp_dir/$asset" "$INSTALL_DIR/bin/waitfor"
  ln -sf "$INSTALL_DIR/bin/waitfor" "$BIN_DIR/waitfor"
  rm -rf "$tmp_dir"
  trap - EXIT INT TERM
  return 0
}

check_runtime() {
  if command -v node >/dev/null 2>&1; then
    major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || printf '0')"
    if [ "$major" -ge 22 ] 2>/dev/null; then
      return 0
    fi
  fi
  if command -v bun >/dev/null 2>&1; then
    return 0
  fi
  err "Node.js >= 22 or Bun is required for source installation (no prebuilt binary available yet)."
}

install_source() {
  ref="${1:-main}"
  check_runtime
  command -v tar >/dev/null 2>&1 || err "tar is required for source installation"

  tmp_dir="$(mktemp -d)"
  trap 'rm -rf "$tmp_dir"' EXIT INT TERM

  if [ -n "${WAITFOR_SOURCE_TARBALL:-}" ] && [ -f "$WAITFOR_SOURCE_TARBALL" ]; then
    tar -xzf "$WAITFOR_SOURCE_TARBALL" -C "$tmp_dir"
  else
    tar_url="https://github.com/$REPO/archive/refs/heads/$ref.tar.gz"
    case "$ref" in
      v*) tar_url="https://github.com/$REPO/archive/refs/tags/$ref.tar.gz" ;;
    esac
    say "Downloading waitfor source ($ref)..."
    curl -fsSL "$tar_url" | tar -xz -C "$tmp_dir"
  fi

  extracted="$(find "$tmp_dir" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  [ -n "$extracted" ] || err "failed to unpack archive"

  rm -rf "$INSTALL_DIR"
  mkdir -p "$(dirname "$INSTALL_DIR")" "$BIN_DIR"
  mv "$extracted" "$INSTALL_DIR"
  chmod +x "$INSTALL_DIR/bin/waitfor.js"

  if ! command -v node >/dev/null 2>&1 && command -v bun >/dev/null 2>&1; then
    cat > "$BIN_DIR/waitfor" <<EOF
#!/bin/sh
exec bun "$INSTALL_DIR/bin/waitfor.js" "\$@"
EOF
    chmod +x "$BIN_DIR/waitfor"
  else
    ln -sf "$INSTALL_DIR/bin/waitfor.js" "$BIN_DIR/waitfor"
  fi

  rm -rf "$tmp_dir"
  trap - EXIT INT TERM
}

INSTALLED_MODE="source"
PLATFORM="$(detect_platform)"

if [ "$FORCE_SOURCE" -eq 0 ] && [ -n "$PLATFORM" ]; then
  TARGET_TAG="$VERSION"
  if [ -z "$TARGET_TAG" ]; then
    TARGET_TAG="$(fetch_latest_tag)"
  fi
  if [ -n "$TARGET_TAG" ] && install_binary "$TARGET_TAG" "$PLATFORM"; then
    INSTALLED_MODE="binary ($TARGET_TAG, $PLATFORM)"
  else
    install_source "${VERSION:-main}"
    INSTALLED_MODE="source (${VERSION:-main})"
  fi
else
  install_source "${VERSION:-main}"
  INSTALLED_MODE="source (${VERSION:-main})"
fi

say "Installed waitfor [$INSTALLED_MODE] -> $BIN_DIR/waitfor"

case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    say ""
    say "Add $BIN_DIR to your PATH if not already set:"
    say "  export PATH=\"$BIN_DIR:\$PATH\""
    ;;
esac

if "$BIN_DIR/waitfor" --version >/dev/null 2>&1; then
  say "Verified: waitfor v$("$BIN_DIR/waitfor" --version)"
fi
