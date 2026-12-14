#!/usr/bin/env bash
# discord-opencode-island installer: deps, config, optional systemd service.
set -euo pipefail
cd "$(dirname "$0")"

have() { command -v "$1" >/dev/null 2>&1; }

if ! have bun; then
  echo "Bun not found — installing (https://bun.sh)..."
  curl -fsSL https://bun.sh/install | bash
  export PATH="$HOME/.bun/bin:$PATH"
fi
echo "bun: $(bun --version)"

echo "Installing dependencies..."
bun install

if [ ! -f .env ]; then
  cp .env.example .env
  echo "Created .env — edit it and set DISCORD_TOKEN (and SSH relay vars if used)."
else
  echo ".env already exists — leaving it alone."
fi

if [ "${1:-}" = "--systemd" ]; then
  UNIT="$HOME/.config/systemd/user/discord-opencode-bridge.service"
  mkdir -p "$(dirname "$UNIT")"
  sed "s|__WORKDIR__|$(pwd)|g; s|__BUN__|$(command -v bun)|g" bridge.service.example > "$UNIT"
  systemctl --user daemon-reload
  systemctl --user enable --now discord-opencode-bridge.service
  echo "systemd user service installed and started."
fi

cat <<'EOF'

Next steps:
  1. Edit .env and set DISCORD_TOKEN (Discord Developer Portal → Bot → token,
     with the Message Content intent enabled).
  2. Invite the bot:  bun bot invite
  3. Link a channel:  bun bot add-channel --channel-id <id> \
                         --server-url http://<agent-host>:4096 \
                         --directory /path/to/project
  4. Start the bot:   bun bot run   (or ./install.sh --systemd)

See docs/isolated-vm.md to run the agent on an isolated machine/VM.
EOF
