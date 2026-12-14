# Isolated agent host

The agent this bridge talks to can run arbitrary shell commands, so don't
point it at your daily driver. Run `opencode serve` on a separate
machine — a VM, a spare box, a VPS — and keep the bridge on your own host.
The bridge only needs HTTP access to the serve port; file attachments move
over an SSH relay key that can do nothing else.

## 1. Agent host

Pick anything that runs Linux: KVM/VirtualBox/VMware VM, cloud VPS, spare
machine. Give it enough disk for the repos it will work in.

```bash
# on the agent host, as a dedicated user (never root)
curl -fsSL https://opencode.ai/install | bash
mkdir -p ~/.config/opencode
```

Minimal `~/.config/opencode/opencode.json` — any OpenAI-compatible
endpoint works as the model provider:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "model": "island/my-model",
  "providers": {
    "island": {
      "name": "Island Gateway",
      "env": ["ISLAND_API_KEY"],
      "package": "@opencode-ai/providers/openai-compatible",
      "settings": { "baseURL": "https://your-provider.example.com/v1" },
      "models": {
        "my-model": {
          "name": "My Model",
          "limit": { "context": 200000, "output": 32000 }
        }
      }
    }
  },
  "instructions": ["MEMORY.md", "USER.md"]
}
```

Optional but recommended: put long-lived notes in
`~/.config/opencode/MEMORY.md` / `USER.md` (the `instructions` above load
them every session), and symlink shared skills into `~/.agents/skills/`.

Start the server with a password, bound to localhost, and reach it over an
SSH tunnel or a private VPN (Tailscale/WireGuard) — never expose the serve
port to the public internet unauthenticated:

```bash
opencode serve --port 4096 --password "$(cat ~/.config/opencode/servepw)"
```

Run it under systemd so it survives reboots (`systemctl --user enable`).

## 2. Bridge host

On the machine that runs this bridge:

1. `ssh-keygen -t ed25519 -f ~/.ssh/opencode-relay` (no passphrase).
2. Copy the public key to the agent host's agent user. Optionally restrict
   it in `authorized_keys` (`command="..."` / `restrict`).
3. Set in the bridge `.env`:

```env
BRIDGE_SSH_HOST=agent-host-or-ip
BRIDGE_SSH_USER=opencode
BRIDGE_SSH_KEY=/home/you/.ssh/opencode-relay
```

With these set, inbound Discord attachments are staged to
`~/.bridge-uploads/<thread>/` on the agent host for the agent to read,
and `<discord-attach>/abs/path</discord-attach>` tags in agent replies are
fetched back and sent as real Discord attachments. Without them the bridge
still works — attachments are referenced by URL only.

## 3. Wire them together

```bash
bun bot add-channel --channel-id <discord-channel-id> \
  --server-url http://<agent-host>:4096 \
  --directory /home/opencode/project \
  --password <serve-password>
```

Mention the bot in that channel → new thread + new session. Everything
after that stays in the thread.
