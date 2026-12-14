# opencode-island

Run an AI coding agent on an isolated machine and talk to it from chat.
Chat threads map 1:1 to [OpenCode](https://opencode.ai) sessions; the agent
lives on its own host (a VM, spare box, or VPS) while this bridge relays
messages, tool progress, and file attachments both ways.

Ported from [dtinth/discord-opencode-bridge](https://github.com/dtinth/discord-opencode-bridge)
to the OpenCode v2 API, plus everything needed for the isolated-host setup.

## Features

- **Thread-per-session** — mentioning the bot in a linked channel opens a
  thread backed by a fresh agent session; thread replies keep feeding it.
- **Slash commands** — `/new` (fresh thread+session), `/reset` (fresh
  session, same thread), `/stop`, `/status`. Management stays in chat.
- **Live tool progress** — tool calls stream back as they run
  (`💻 command…`, `📖 Reading file…`), not just the final answer.
- **Attachments both ways** — chat uploads are staged onto the agent host
  for the agent to read; the agent shares files back with
  `<discord-attach>/abs/path</discord-attach>`.
- **Clean long-message splits** — replies break on paragraph/sentence/word
  boundaries, never mid-word.
- **Provider-agnostic** — works with any OpenAI-compatible endpoint the
  agent host is configured with. No lock-in to any specific model proxy.

## Quickstart

```bash
git clone https://github.com/evangit2/opencode-island
cd opencode-island
./install.sh
```

Then:

1. Edit `.env` — set `DISCORD_TOKEN` (Developer Portal → Bot, with the
   **Message Content** intent). Add the `BRIDGE_SSH_*` vars if your agent
   runs on a separate host (see below).
2. Invite the bot: `bun bot invite`
3. Link a channel: `bun bot add-channel --channel-id <id> \
     --server-url http://<agent-host>:4096 --directory /path/to/project`
4. Start: `bun bot run` (or `./install.sh --systemd` for a user service)

CLI extras: `list-channels`, `remove-channel`, `list-sessions`,
`link-thread`, `unlink-thread`, `get-session`.

## Isolated agent host

The agent can run shell commands — keep it off your daily driver. Full
guide: [docs/isolated-vm.md](docs/isolated-vm.md). Short version: a
separate Linux host runs `opencode serve` (password-protected, reachable
over SSH tunnel/VPN only), the bridge reaches it over HTTP, and an SSH
relay key stages attachments back and forth.

## Environment

| Variable | Required | Purpose |
| -------- | -------- | ------- |
| `DISCORD_TOKEN` | yes | Bot token |
| `DATABASE_PATH` | no | SQLite path (default `./bridge.db`) |
| `BRIDGE_SSH_HOST` | no | Agent host for file relay (unset = relay off) |
| `BRIDGE_SSH_USER` | no | SSH user (default `opencode`) |
| `BRIDGE_SSH_KEY` | no | Relay private key path |
| `BRIDGE_SSH_KNOWN_HOSTS` | no | Known-hosts file |
| `BRIDGE_UPLOAD_ROOT` | no | Remote dropbox dir (default `.bridge-uploads`) |
| `DEBUG_EVENTS_PATH` | no | Append raw SSE events to a file |

## How it works

- Channel mentions → new thread + `POST /api/session` + initial prompt
  wrapped in a `<discord-harness>` block (user metadata, attachment paths).
- Thread replies are collected since the last cursor and forwarded with
  `prompt_async`; the bot needs no re-mention inside its threads.
- Responses stream back over `/api/event` SSE; tool events resolve names
  via message parts (v2 omits them) and render natively.
- Agent file replies via `<discord-attach>` tags are fetched over the SSH
  relay and re-sent as chat attachments (10 MB cap; 25 MB inbound cap).

## Notes

- Permission/question prompts are not interactive — the bot tells you to
  handle them in OpenCode directly. Run the agent sandboxed with
  permissions set to `allow`/`deny` (never `ask`), and deny the `question`
  tool so the model asks in plain text.
