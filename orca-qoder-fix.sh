#!/usr/bin/env bash
set -euo pipefail

QODER_DIR="$HOME/.qoder"
QODER_PROJECTS_LINK="$QODER_DIR/projects"
QODER_CN_PROJECTS="${QODERCN_CONFIG_DIR:-$HOME/.qoder-cn}/projects"
BIN_DIR="$HOME/.local/bin"
QODERCLI_WRAPPER="$BIN_DIR/qodercli"
QODERCLICN_BIN="${QODERCLICN_BIN:-$HOME/.local/bin/qoderclicn}"

usage() {
  cat <<'EOF'
orca-qoder-fix.sh — Zero-modification Orca compatibility helper for qoderclicn (qoder-cn)

Maps ~/.qoder/projects -> ~/.qoder-cn/projects and adds a ~/.local/bin/qodercli
wrapper forwarding to qoderclicn, so stock Orca displays and resumes qoder-cn
history sessions without modifying orcad-server.js.

Usage:
  ./orca-qoder-fix.sh setup      Enable symlink & qodercli wrapper
  ./orca-qoder-fix.sh restore    Remove symlink & qodercli wrapper (keeps ~/.qoder-cn intact)
  ./orca-qoder-fix.sh status     Inspect current setup status
  ./orca-qoder-fix.sh --help     Show this help message
EOF
}

resolve_qoderclicn() {
  if [ -x "$QODERCLICN_BIN" ]; then
    echo "$QODERCLICN_BIN"
    return 0
  fi
  if command -v qoderclicn >/dev/null 2>&1; then
    command -v qoderclicn
    return 0
  fi
  return 1
}

cmd_setup() {
  local target_bin
  if ! target_bin="$(resolve_qoderclicn)"; then
    echo "Error: qoderclicn not found in \$HOME/.local/bin or PATH." >&2
    exit 1
  fi

  if [ ! -d "$QODER_CN_PROJECTS" ]; then
    echo "Warning: $QODER_CN_PROJECTS does not exist yet; creating it."
    mkdir -p "$QODER_CN_PROJECTS"
  fi

  if [ -e "$QODER_PROJECTS_LINK" ] && [ ! -L "$QODER_PROJECTS_LINK" ]; then
    echo "Error: $QODER_PROJECTS_LINK already exists and is not a symlink. Refusing to overwrite." >&2
    exit 1
  fi

  mkdir -p "$QODER_DIR" "$BIN_DIR"
  ln -sfn "$QODER_CN_PROJECTS" "$QODER_PROJECTS_LINK"

  cat <<EOF > "$QODERCLI_WRAPPER"
#!/usr/bin/env bash
exec "$target_bin" "\$@"
EOF
  chmod +x "$QODERCLI_WRAPPER"

  echo "Setup complete:"
  ls -la "$QODER_PROJECTS_LINK" "$QODERCLI_WRAPPER"
  echo -n "qodercli --version: "
  "$QODERCLI_WRAPPER" --version
}

cmd_restore() {
  if [ -f "$QODERCLI_WRAPPER" ] || [ -L "$QODERCLI_WRAPPER" ]; then
    rm -f "$QODERCLI_WRAPPER"
    echo "Removed $QODERCLI_WRAPPER"
  else
    echo "Not present: $QODERCLI_WRAPPER"
  fi

  if [ -L "$QODER_PROJECTS_LINK" ]; then
    rm -f "$QODER_PROJECTS_LINK"
    echo "Removed symlink $QODER_PROJECTS_LINK"
  elif [ -e "$QODER_PROJECTS_LINK" ]; then
    echo "Skipped $QODER_PROJECTS_LINK (not a symlink; left untouched)"
  else
    echo "Not present: $QODER_PROJECTS_LINK"
  fi

  if [ -d "$QODER_DIR" ] && [ -z "$(ls -A "$QODER_DIR")" ]; then
    rmdir "$QODER_DIR"
    echo "Removed empty directory $QODER_DIR"
  fi

  echo "Restore complete (~/.qoder-cn untouched)."
}

cmd_status() {
  echo "qoder-cn projects : $QODER_CN_PROJECTS ($([ -d "$QODER_CN_PROJECTS" ] && echo "exists" || echo "missing"))"
  if [ -L "$QODER_PROJECTS_LINK" ]; then
    echo "qoder symlink     : $QODER_PROJECTS_LINK -> $(readlink "$QODER_PROJECTS_LINK")"
  elif [ -e "$QODER_PROJECTS_LINK" ]; then
    echo "qoder symlink     : $QODER_PROJECTS_LINK (WARNING: exists, not a symlink)"
  else
    echo "qoder symlink     : not configured"
  fi

  if [ -x "$QODERCLI_WRAPPER" ]; then
    echo "qodercli wrapper  : $QODERCLI_WRAPPER (version: $("$QODERCLI_WRAPPER" --version 2>/dev/null || echo "unknown"))"
  else
    echo "qodercli wrapper  : not configured"
  fi
}

case "${1:-}" in
  setup|apply)
    cmd_setup
    ;;
  restore|uninstall)
    cmd_restore
    ;;
  status)
    cmd_status
    ;;
  -h|--help|"")
    usage
    ;;
  *)
    echo "Unknown command: $1" >&2
    usage >&2
    exit 1
    ;;
esac
