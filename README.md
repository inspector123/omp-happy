# How the OMP companion talks to native OMP

This repository connects the native OMP terminal application to the OMP companion app. OMP still runs on the user's computer, inside the selected project directory, with its normal model credentials and tools. The companion app displays and controls that same process through an encrypted relay session.

**Demo:** [vance.sereda.club](https://vance.sereda.club/) has a recording of the phone app driving an OMP session on a local Qwen model, with notes on how it works.

**How OMP is connected, in one paragraph:** OMP sessions use an OMP extension, `packages/happy-cli/scripts/omp-happy-bridge.mjs`, that is loaded into the real OMP terminal application. The extension reports what OMP does and accepts commands from the companion. OMP sessions do not use the Agent Client Protocol (ACP) and do not use OMP's RPC mode. Earlier attempts with both are still in the repository but nothing starts them; see [Which OMP integration is in use](#which-omp-integration-is-in-use).

To set up a new computer, follow [`OMP-HAPPY-SETUP.md`](OMP-HAPPY-SETUP.md) from top to bottom; its "Checklist for a new OMP computer" lists every step in order. This document explains how the pieces work once they are installed.

## Mental model

The companion is a remote interface, not a remote OMP runtime:

```text
OMP companion app
        |
        | encrypted Happy session protocol
        v
Happy-compatible relay
        |
        | encrypted Happy session protocol
        v
forked CLI wrapper: packages/happy-cli/src/omp/runOmp.ts
        |                                      |
        | PTY bytes                            | JSON lines over a private Unix socket
        v                                      v
native OMP terminal UI <----------> Pi extension: omp-happy-bridge.mjs
        |
        v
model provider, tools, and project files on the computer
```

There are three distinct communication layers:

1. **App to wrapper:** encrypted session messages pass through the Happy-compatible relay.
2. **Wrapper to OMP terminal:** a pseudoterminal carries terminal input, rendering, resize events, and exceptional interactive prompts.
3. **Wrapper to Pi extension:** a private Unix socket carries structured events and commands.

The wrapper does not scrape terminal output to reconstruct normal assistant messages or tool calls. The bundled Pi extension receives those as structured OMP events and publishes them to the wrapper.

## Names inherited from Happy

This fork retains internal names such as `happy.mjs`, `HAPPY_SERVER_URL`, `HAPPY_HOME_DIR`, and `happy-omp`. They come from the upstream Happy transport and CLI. An OMP user normally enters through the OMP launcher or companion app; they do not need to treat upstream `happy claude` as part of the OMP workflow.

## Do `happy X` commands run inside OMP?

No. There are three different command namespaces:

```text
shell command:  happy daemon start     -> controls the inherited companion CLI
shell command:  omp --model ...        -> starts or configures native OMP
OMP command:    /goal show              -> runs in OMP's interactive command parser
```

The Pi extension does not register a general `happy` command or `/happy` command inside OMP. The optional OMP launcher only translates an ordinary interactive `omp ...` process launch into the internal equivalent of `happy omp -- ...`; it does not make every inherited Happy subcommand an OMP feature.

In a development checkout, `pnpm cli X` and `node packages/happy-cli/bin/happy.mjs X` are the equivalents of a globally installed `happy X`.

| Inherited CLI command | Relationship to native OMP |
|---|---|
| `happy auth ...` | Works outside OMP. It manages the companion/relay login used by OMP sessions. It does not manage OMP's model-provider credentials. |
| `happy daemon ...` | Works outside OMP. The daemon can start native OMP sessions from the companion. |
| `happy omp` | The native extension-bridge entry point documented here. |
| `happy omp attach [id]` | Attaches to an active, daemon-started OMP session (herdr pane or tmux window). |
| `happy doctor` | Runs inherited CLI/daemon diagnostics. It is not an OMP self-test, so some checks and wording may concern upstream Happy behavior. |
| `happy notify` | Sends a companion notification independently of OMP. |
| `happy server` | Runs the self-hosted relay/server independently of OMP. |
| `happy connect` | Manages inherited AI-vendor connection settings. Native OMP continues to use its own provider configuration. |
| `happy sandbox` | Manages inherited Happy sandbox settings. The native bridge currently launches the OMP PTY directly; do not assume this command wraps native OMP in a sandbox. |
| `happy resume <happy-session-id>` | Resumes an OMP session through the native extension bridge by running `happy omp --yolo -- --resume <omp-session-id>`. |
| `happy acp omp ...` | Starts the first, abandoned ACP attempt. It is unused and does not load the extension. |
| `happy omp-rpc` | Starts an abandoned prototype that drives OMP through its RPC mode. It is unused and does not load the extension. |
| `happy`, `happy claude`, `happy codex`, `happy openclaw` | Start their respective inherited backends. They do not run within an OMP session. |
| `happy gemini`, `happy antigravity --conversation <id or title>` | Start a Gemini chat on Google's Antigravity CLI, or continue a saved Antigravity conversation. See [Gemini chats](OMP-HAPPY-SETUP.md#gemini-chats-antigravity-cli). |

Arguments intended for native OMP must follow `--` when the internal native bridge command is invoked directly:

```bash
node packages/happy-cli/bin/happy.mjs omp -- --model claude-sonnet
```

The OMP launcher handles this forwarding automatically:

```bash
packages/happy-cli/scripts/omp-happy-launcher.sh --model claude-sonnet
```

Inside a running OMP TUI, use OMP's own slash commands. The bridge currently drives `/advisor`, `/compact snapcompact`, and `/goal` on behalf of app controls, but those remain OMP commands rather than inherited Happy CLI commands.

The relevant paths are:

| Path | Responsibility |
|---|---|
| `packages/happy-cli/scripts/omp-happy-launcher.sh` | Optional user-facing wrapper around ordinary `omp` invocations. |
| `packages/happy-cli/src/index.ts` | Internal `omp` and `omp attach` command dispatch. |
| `packages/happy-cli/src/omp/runOmp.ts` | Relay session, PTY, socket server, event translation, and cleanup. |
| `packages/happy-cli/scripts/omp-happy-bridge.mjs` | Pi extension loaded inside native OMP. |
| `packages/happy-cli/src/voice/` | Headset voice control: transcription, routing to a chat, and spoken replies. |
| `packages/happy-app/modules/headset-voice/` | Android service that catches headset holds, records, and speaks. |
| `packages/happy-cli/scripts/omp-happy-config.overlay.yml` | Forces a fresh OMP transcript unless an explicit resume is requested. |
| `scripts/omp-daemon.sh` | Convenience script for phone-initiated sessions. |
| `packages/happy-cli/src/daemon/run.ts` | Remote process creation and herdr/tmux integration. |
| `packages/happy-cli/src/utils/herdr.ts` | Herdr server/pane management, agent shim, and attach. |
| `packages/happy-cli/src/utils/tmux.ts` | Tmux session/window creation and target formatting (fallback). |
| `packages/happy-app/sources/sync/reducer/reducer.ts` | Reduces synchronized events into app state. |
| `packages/happy-app/sources/components/tools/knownTools.tsx` | Renders known OMP tool payloads in the app. |

## Headset voice

Hold a headset control, speak after the tone, and the message goes to the matching OMP chat. Android 12 or newer. AirPods also need a phone whose Bluetooth stack accepts their control channel (Android 17, or a Pixel on a 2026 Android 16 update).

Turn it on in the app under Settings, Headset Voice. That starts the voice server inside the Happy daemon on port 40010 and hands the phone its encryption key through the existing encrypted connection. The phone tries the computer's home network address first, then its Tailscale address.

Every online computer that runs this version of the Happy daemon is listed there with its login and host name. New messages go to the current one. Tap another computer to switch, or use the button on the voice notification. Replies are read out from all of them, while chat names and "read it" apply to the current one. The same screen sets the voice and the speaking speed.

Transcription uses OpenAI `gpt-transcribe`, and the built-in voices come from `gpt-realtime-2.1-mini`. Put an API key in `~/.omp-happy/openai.key` on each computer, or set `openaiKeyFile` in `~/.omp-happy/voice.json` to a file that contains an `OPENAI_API_KEY=` line. When a voice is not available, the phone's own text-to-speech reads instead. Routing uses the models OMP is logged in to; `HAPPY_VOICE_ROUTER_MODEL` picks another one.

Voices made from a description in the OpenAI account (`POST /v1/audio/voices` with `"type": "prompt"`) also appear in the voice list. They run on `gpt-live-1.1`, which bills $0.05 per minute and sends speech as fast as it is spoken, so the phone plays it while it arrives.

| Say | Result |
|---|---|
| "The tap tempo is still jumpy" | Goes to the chat about it, or continues the current one |
| "New chat, look up brake pads" | Starts a chat |
| "Fork this with Opus and try a darker layout" | Forks, on the same model unless one is named |
| "Switch to Haiku" | Changes this chat's model. "Make it my default" also changes OMP's default |
| "Go back to the original" | Returns to the chat a fork came from |
| "Read it", "What did the brakes chat say?" | Reads a reply |
| "Play last message", "Say that again" | Plays the last response again. Also: hold, then squeeze the AirPods stem once, or hold twice without speaking |
| "What are you working on?", "How far is the brakes chat?" | Says what the chats are doing now and what they just finished, also while they work. Also: hold, then squeeze twice |
| An answer to a question a chat asked | Chooses that option, or passes on your own words. The question and its options are read aloud. OMP waits about 5 minutes for an answer. Password prompts still have to be typed |
| "What's open?" | Lists the latest chats |

Each choice is spoken before it is sent. Say "no" or name another chat within the next 2.5 seconds to change it. A chat that is working gets the message when its run ends, unless you ask to interrupt it. Replies to voice messages are read aloud when nothing is playing; otherwise a chime plays and "read it" fetches them. The voice notification has buttons for the last response and the overview, for headsets that only report a hold.

- AirPods accept one controlling app, so LibrePods and CAPod must be disconnected.
- After a phone restart, open Happy once. Android withholds the microphone from a service that started in the background.
- While a car is connected over Bluetooth hands-free or Android Auto, Happy records with the phone's microphone and plays its audio as media, because a Bluetooth microphone makes Android report a phone call to the car. The setting "Always use the phone's microphone" uses the phone's microphone without a car as well.
- If another assistant opens on a Bose or similar headset, clear its "Open by default" setting and choose Happy the next time Android asks.

Test without a phone, from `packages/happy-cli`:

```bash
HAPPY_HOME_DIR=~/.omp-happy pnpm exec tsx src/voice/evals/phone.ts say "new chat, what is two plus two"
pnpm exec tsx src/voice/evals/phrases.ts            # spoken commands
pnpm exec tsx src/voice/evals/replay.ts --days 30   # your own past prompts
```

## Prerequisites

- Node.js 20.19 or newer and pnpm 10. With Node installed, `corepack enable` provides the pnpm version pinned in `package.json`.
- A working native `omp` installation.
- OMP's model-provider credentials configured on the computer.
- An OMP companion app connected to a Happy-compatible relay.
- This fork's CLI built locally.
- herdr (recommended) or tmux if phone-started sessions must remain attachable from a desktop terminal. Install herdr with `curl -fsSL https://herdr.dev/install.sh | sh` (it installs to `~/.local/bin`), then run `herdr integration install omp` so herdr can report OMP's working/blocked/idle state.
- `bun` on `PATH` for the cross-session thread-memory extension (`curl -fsSL https://bun.sh/install | bash`). Put `~/.bun/bin` and `~/.local/bin` on `PATH` in a file that non-interactive shells also read (for zsh, `~/.zshenv`), and in the daemon's systemd unit, so agents and SSH commands can run `omp-threads`.

Build the repository:

```bash
pnpm install
pnpm -C packages/happy-cli build
```

The wrapper resolves the native OMP executable in this order:

1. `OMP_HAPPY_REAL_BIN`, when set.
2. `~/.local/bin/omp`, when present.
3. `omp` from `PATH`.

The native OMP installation and the companion transport have separate authentication:

- OMP authenticates with the configured model provider.
- The forked CLI authenticates with the Happy-compatible relay.

## One-time companion login

Use an isolated CLI home so this fork does not share credentials or state with an unrelated upstream Happy installation:

```bash
cd /path/to/omp-happy

export HAPPY_HOME_DIR="$HOME/.omp-happy"
export HAPPY_SERVER_URL="https://your-relay.example"

pnpm cli auth login
```

Choose **Mobile Authentication**, then approve the displayed QR code in the companion app connected to the same relay. Pressing `1` selects Mobile Authentication directly and `2` selects the web flow. That is useful under tmux or when an agent drives the login, where the selector can stay blank until the first key press.

The CLI currently writes `$HAPPY_HOME_DIR/access.key` readable by other local users. Restrict it after logging in:

```bash
chmod 700 "$HAPPY_HOME_DIR"
chmod 600 "$HAPPY_HOME_DIR"/access.key "$HAPPY_HOME_DIR"/settings.json
```

The native OMP command also calls the automatic authentication/setup path when credentials are missing, but explicit login is easier to diagnose. There is no dedicated `login.sh` in this repository.

Verify the link:

```bash
pnpm cli auth status
```

Keep `HAPPY_HOME_DIR` and `HAPPY_SERVER_URL` identical when logging in, starting the daemon, launching OMP, and starting any desktop client. Relay identities and encrypted records are server-specific.

Give the relay a stable address. A LAN IP handed out by the router can change, and the Android app bundles the server URL at build time, so a changed IP means rebuilding the app as well as editing every shell and service. Reserve the server's IP in the router (DHCP reservation) or use a hostname that keeps pointing at it.

## Starting a native mirrored session

### Direct development command

From the repository:

```bash
HAPPY_HOME_DIR="$HOME/.omp-happy" \
HAPPY_SERVER_URL="https://your-relay.example" \
node packages/happy-cli/bin/happy.mjs omp
```

Useful forms:

```bash
# Show bridge diagnostics.
node packages/happy-cli/bin/happy.mjs omp --verbose

# Auto-approve native OMP tool calls.
node packages/happy-cli/bin/happy.mjs omp --yolo

# Forward native OMP arguments after `--`.
node packages/happy-cli/bin/happy.mjs omp -- --model claude-sonnet

# Show the wrapper command's help.
node packages/happy-cli/bin/happy.mjs omp --help
```

`--yolo` and `--dangerously-skip-permissions` both add OMP's auto-approval option. Phone-started sessions use auto-approval because an inaccessible terminal approval prompt would otherwise block remote work.

### OMP launcher

`packages/happy-cli/scripts/omp-happy-launcher.sh` makes the bridge usable as the normal `omp` entry point. It routes interactive OMP runs through the native extension bridge while bypassing the bridge for:

- `omp acp`
- `omp update`
- RPC and RPC-UI modes
- help and version requests

Invoke it directly, or export the companion settings once and define a shell function that survives native OMP updates. Every bridged launch and the daemon must use the same values, so define them in one place rather than repeating the URL inside the function:

```bash
export OMP_HAPPY_REPO="$HOME/src/omp-happy"
export HAPPY_HOME_DIR="$HOME/.omp-happy"
export HAPPY_SERVER_URL="https://your-relay.example"
export HAPPY_WEBAPP_URL="$HAPPY_SERVER_URL"

omp() {
  local real_omp="$HOME/.bun/bin/omp"
  [[ -x "$real_omp" ]] || real_omp="$HOME/.local/bin/omp"

  OMP_HAPPY_REAL_BIN="$real_omp" \
    HAPPY_OMP_CLI="$OMP_HAPPY_REPO/packages/happy-cli/bin/happy.mjs" \
    "$OMP_HAPPY_REPO/packages/happy-cli/scripts/omp-happy-launcher.sh" "$@"
}
```

Replace the repository path and relay URL with the actual values, and use the same URL in the daemon's systemd unit. Do not overwrite the native OMP binary with this launcher: `omp update` owns that binary path.

## Native launch sequence

A direct or launcher-driven session follows this sequence:

```text
User starts bridged OMP
|
|-- index.ts
|   |-- authenticates the companion transport if necessary
|   |-- ensures a machine ID exists
|   |-- ensures the local daemon is running
|   `-- calls runOmp(...)
|
|-- runOmp.ts
|   |-- registers the machine with the relay
|   |-- creates one encrypted relay session with flavor: "omp"
|   |-- reports the session to the daemon
|   |-- creates /tmp/happy-omp-<random>/bridge.sock
|   |-- starts a Unix socket server
|   `-- starts native OMP in a PTY
|
`-- native OMP is launched with
    |-- --extension <repo>/packages/happy-cli/scripts/omp-happy-bridge.mjs
    |-- --config <repo>/packages/happy-cli/scripts/omp-happy-config.overlay.yml
    |-- OMP_HAPPY_BRIDGE_SOCKET=<temporary socket path>
    `-- OMP_HAPPY_CONTROL_MODE=remote
```

The wrapper passes the configuration overlay after user arguments. Its `autoResume: false` prevents a global OMP setting from making multiple new companion chats reuse the same OMP transcript. Explicit `--resume` still works through OMP's resume handling.

The wrapper waits up to 15 seconds for the extension's `ready` frame. If OMP exits first or the extension never connects, startup fails rather than publishing an apparently functional but unbridged session.

## The two local channels

### PTY channel

The wrapper starts OMP with `node-pty`. This preserves the real terminal application.

The PTY carries:

- terminal rendering from OMP to local stdout;
- local keyboard bytes to OMP;
- terminal resize events;
- Enter for slash commands that currently require OMP's TUI command parser;
- responses to detected password prompts;
- process signals and exit status.

PTY output is displayed locally. Except for password-prompt detection, it is not used as the source of mirrored assistant and tool events.

### Extension socket channel

The wrapper listens on a Unix-domain socket in a newly created temporary directory. The extension reads its location from `OMP_HAPPY_BRIDGE_SOCKET` and connects with `node:net`.

Both directions use newline-delimited JSON:

```text
{"type":"ready",...}\n
{"type":"agent_event","event":{...}}\n
{"type":"prompt","text":"..."}\n
```

The socket is local to the computer; the mobile app and relay never connect to it directly. If the connection closes unexpectedly, the extension retries after 250 ms. Frames produced before connection are queued. The wrapper also queues outbound commands until the primary extension connection is known.

On shutdown, the wrapper closes all socket connections and recursively removes the temporary bridge directory.

## Extension initialization

Native OMP imports `omp-happy-bridge.mjs` through `--extension` and calls its default export with the Pi extension API:

```js
export default function happyBridgeExtension(pi) {
  // Subscribe to Pi events, register tools, and accept commands.
}
```

If `OMP_HAPPY_BRIDGE_SOCKET` is absent, the extension returns without activating. When OMP emits `session_start`, the extension publishes:

```ts
type ReadyFrame = {
  type: "ready";
  protocolVersion: 1;
  sessionId: string;
  sessionFile?: string;
  cwd?: string;
  models?: Array<{
    code: string;          // "provider/model-id"
    value: string;
    description?: string;
  }>;
  currentModel?: string;
  thoughtLevels?: Array<{
    code: string;
    value: string;
    description?: string;
  }>;
  currentThoughtLevel?: string;
  title?: string;
};
```

The wrapper stores the native session ID as `ompSessionId` in relay metadata and publishes model, thinking-level, advisor, and title state to the app. A session switch or successful model/thinking-level change publishes a fresh snapshot.

## OMP to companion: structured event mirroring

The extension subscribes to Pi lifecycle events, including:

```text
agent_start                    tool_execution_start
agent_end                      tool_execution_update
turn_start                     tool_execution_end
turn_end                       tool_approval_requested
message_start                  tool_approval_resolved
message_update                 session.compacting
message_end                    session_compact
session_switch                 session_branch
session_shutdown               session_tree
goal_updated
```

It forwards each event as:

```ts
type AgentEventFrame = {
  type: "agent_event";
  event: PiEvent;
};
```

`runOmp.ts` translates the relevant events into the app's established agent-message format:

| Pi event | Companion result |
|---|---|
| `agent_start` | Marks the session busy and emits `task_started`. |
| `message_update` with `text_delta` | Appends streamed assistant output. |
| `message_update` with `thinking_delta` | Appends streamed thinking output. |
| `message_update` with an error | Displays the error as output. |
| `message_end` | Flushes fallback full text and structured advisor notes. |
| `tool_execution_start` | Emits a normalized tool-call card. |
| `tool_execution_update` | Updates delegated-task progress. |
| `tool_execution_end` | Emits the tool result and error state. |
| `agent_end` | Flushes output, emits `task_complete`, and marks the session ready. |
| `session_shutdown` | Releases delegated-task bindings. |

Small output and thinking deltas are coalesced for 150 ms before transmission. This reduces relay traffic while retaining streaming behavior. Switching between output and thinking flushes the previous stream immediately.

### Tool normalization

Native OMP tool names and input fields are normalized to identities already understood by the app. Examples include:

| Native OMP tool | Companion tool identity |
|---|---|
| `bash` or `shell` | `execute` |
| `grep` | `Grep` |
| `glob` | `Glob` |
| `write` | `Write` |
| `todo` | `TodoWrite` |
| `task` | `delegate_task` |
| `browser` | `fetch` |

Some input fields are also normalized where the app's compact tool card expects a different established name. Unknown tools retain their native name and still produce generic call/result events.

Todo results are converted into a normalized list of pending, in-progress, and completed entries. Duplicate snapshots are suppressed.

### Subagents and delegated tasks

The extension also listens for `task:subagent:lifecycle` and forwards child lifecycle frames. Child OMP sessions can connect to the same socket. The wrapper:

1. treats the first session ID as the primary bridge;
2. identifies child connections from their OMP session-file registry names;
3. binds each child to the corresponding `delegate_task` call;
4. buffers early child events until the binding is unambiguous;
5. namespaces child tool-call IDs;
6. mirrors child output, thinking, tools, and completion inside the parent task view.

Buffers and deduplication sets are bounded. Ambiguous, duplicate, or unbound child sockets are ignored rather than attached to the wrong delegated task.

#### Choosing a subagent model

OMP 18.3.5 selects task models through agent definitions. Its native `task` schema does not expose a per-call `model` field; passing that extra field can silently leave the worker on another model.

This repository includes [the `gpt-5.5` agent](.omp/agents/gpt-5.5.md), whose frontmatter selects `openai-codex/gpt-5.5`. OMP discovers it when running in this checkout. To make it available from other working directories, link it into the user agent directory:

```bash
mkdir -p ~/.omp/agent/agents
ln -s ~/projects/omp-happy/.omp/agents/gpt-5.5.md ~/.omp/agent/agents/gpt-5.5.md
```

Choose it through the existing native `task` tool:

```json
{
  "context": "The assignment's shared context.",
  "tasks": [{
    "agent": "gpt-5.5",
    "task": "Complete the requested assignment.",
    "solutionSpace": "Describe the decisions the assignment leaves open."
  }]
}
```

For another model, add a uniquely named `.omp/agents/*.md` definition with `name`, `description`, and the desired `provider/model` in `model`, then select that agent name. Live task dispatch rediscovers these files without restarting the chat. An existing `task.agentModelOverrides` entry takes precedence over frontmatter, so check the child's recorded model when verifying a selection. This does not change the parent chat model or replace native task scheduling, steering, or result handling.

The native terminal composer also supports typing `^` to choose a model for a task. Submitted model tags create session-local agent names such as `m1`; this terminal interaction is separate from the companion's chat-model picker.

## Companion to OMP: prompts and controls

The relay client in `runOmp.ts` receives app messages and converts them into socket commands.

### Text and image prompts

```text
User submits a prompt in the companion
|
|-- encrypted message reaches ApiSessionClient
|-- attachments are downloaded and decrypted locally
|-- binary images are encoded as base64 bridge payloads
|-- wrapper sends a prompt command through bridge.sock
`-- extension calls pi.sendUserMessage(...)
```

The command shape is:

```ts
type PromptCommand = {
  type: "prompt";
  text: string;
  images?: Array<{
    data: string;      // base64
    mimeType: string;
  }>;
  deliverAs?: "steer" | "followUp";
};
```

The extension filters malformed image entries and supplies Pi with either a plain string or multimodal content. If an OMP turn is already active, the wrapper uses `deliverAs: "steer"`; otherwise it submits a normal user message.

When a phone prompt specifies a model or effort level for a new turn, the wrapper sends those changes before the prompt. Model selection is also persisted through native OMP's configuration command runner.

### Abort behavior

The app's abort RPC becomes:

```ts
{ type: "abort" }
```

The extension calls `ctx.abort()` and returns `{ type: "aborted" }`. Prompts arriving while an abort is in progress are queued by the wrapper and released after OMP reports completion, preventing them from racing the cancelled turn.

### Model, thinking level, and title

The bridge supports:

```ts
{ type: "set_model"; spec: string }
{ type: "set_thinking_level"; level: string }
{ type: "set_title"; title: string }
```

The extension resolves a model by canonical `provider/id`, or by an unambiguous short ID/name, then calls `pi.setModel()`. It changes thinking through `pi.setThinkingLevel()` and the session title through `pi.setSessionName()` or the session manager fallback.

A successful state change publishes a new `ready` snapshot. Invalid requests return a `bridge_error` frame for diagnostics.

### Ask questions in the companion

The extension registers a Pi tool named `happy_ask`. This is an app-backed question tool and remains active whether the latest prompt came from the terminal or companion.

```text
OMP calls happy_ask
|
|-- extension stores a pending Promise by tool-call ID
|-- extension sends { type: "ask_request", id, questions }
|-- wrapper publishes a companion question/permission card
|-- user answers in the app
|-- wrapper sends { type: "ask_response", id, answers }
|-- extension resolves the pending tool execution
`-- OMP continues with the formatted answers
```

Cancelling the app question resolves it with an empty answer map so the OMP tool call is not left pending forever. Aborting the OMP tool rejects the pending Promise.

### Slash-command controls

Advisor, compact, and goal actions currently need OMP's interactive slash-command parser. The extension converts app RPCs to commands such as:

```text
/advisor on
/compact snapcompact
/goal set <objective>
/goal show
/goal pause
/goal resume
/goal drop
```

For these operations only:

1. the extension saves the current TUI editor text;
2. it places the slash command in the editor;
3. it sends `tui_command_ready` to the wrapper;
4. the wrapper writes Enter to the PTY;
5. the extension restores the previous editor text when it sees the command input event.

Ordinary remote prompts do not simulate keyboard input; they use `pi.sendUserMessage()`.

### Password prompts from terminal tools

A command running inside OMP may open a real password prompt, such as `sudo`. That prompt exists in PTY output rather than the structured Pi event stream.

While an interactive native `bash` tool call is active, the wrapper scans a bounded trailing PTY buffer for explicit or terminal-ending password prompts. It publishes a secret-input question to the companion. An approved response is written back to the PTY followed by Enter; cancellation sends Ctrl-C.

This is the main intentional exception to the rule that mirrored behavior comes from structured extension events.

## Local terminal input

When the wrapper is attached to a terminal, it enables raw mode and forwards local keystrokes directly to OMP's PTY. OMP remains the actual terminal UI, so normal navigation and editing continue to work.

Phone prompts and local keystrokes can both reach the same native OMP process. The current implementation initializes relay state as `remote` and does not toggle that state merely because local keys were pressed. The mode field is used for session presence/compatibility and extension setup; it is not a lock that excludes one input source.

## Starting sessions from the companion

The daemon lets the app create OMP sessions without someone first opening a project terminal.

Start it with the same relay and isolated home used during login:

```bash
cd /path/to/omp-happy
export HAPPY_HOME_DIR="$HOME/.omp-happy"
export HAPPY_SERVER_URL="https://your-relay.example"

scripts/omp-daemon.sh start
```

Other daemon operations:

```bash
scripts/omp-daemon.sh status
scripts/omp-daemon.sh restart
scripts/omp-daemon.sh stop
```

The script is a convenience wrapper around the repository's internal daemon command. The daemon inherits its server URL, credentials home, provider variables, and `PATH` from the environment in which it starts. Restart it after changing environment variables or rebuilding the CLI.

### Phone-started launch flow

```text
User creates an OMP session in the companion
|
|-- relay delivers a spawn request to the local daemon
|-- daemon validates and expands requested environment variables
|-- daemon selects the requested project directory
|-- daemon checks whether herdr is available
|
|-- with herdr (preferred)
|   |-- ensures the herdr server is running
|   |-- creates a workspace labeled "happy-<timestamp>-omp"
|   |-- runs the internal CLI omp --yolo --started-by daemon in a new pane
|   |   (through a node binary named "omp" so herdr detects the agent)
|   |-- records PID and the pane id (e.g. "w2:p1")
|
|-- without herdr, with tmux
|   |-- creates/uses session "happy-omp"
|   |-- creates window "happy-<timestamp>-omp"
|   `-- records PID and exact session:window target
|
`-- without herdr or tmux
    `-- starts the same internal CLI as a regular child process
```

The daemon waits up to 15 seconds for the new wrapper to report its encrypted companion session ID. This correlates the process/terminal (herdr pane or tmux window) with the chat visible in the app.

Resuming an OMP chat from the companion (`resume-happy-session`) starts `happy omp --yolo -- --resume <omp-session-id>` in a new herdr pane the same way, and falls back to a regular child process when herdr is unavailable. If a herdr server process is running but does not answer on its socket, the daemon falls back instead of starting a second herdr server.

## Herdr and desktop attach

Herdr (herdr.dev) is a terminal multiplexer for AI coding agents. It hosts the
bridge in a persistent pane, not as part of its protocol:

```text
herdr workspace: happy-<timestamp>-omp
`-- pane: e.g. "w2:p1"
    `-- forked CLI wrapper (node binary named "omp")
        |-- native OMP PTY
        |   `-- Pi extension
        `-- private Unix socket
```
Herdr also detects the OMP agent in the pane (via the `herdr integration install omp`
extension) and reports its live state (working / blocked / idle) in its UI. When the
agent sets the session title (the same `change_title` mechanism that names the chat
in the companion app), the daemon renames the herdr workspace to match, so sessions
appear in the herdr TUI under their real title instead of the spawn-time label.

Attach to the only active phone-started OMP session:

```bash
node packages/happy-cli/bin/happy.mjs omp attach
```

If more than one is active, use the beginning of the companion session ID (or the
pane id for herdr sessions):

```bash
node packages/happy-cli/bin/happy.mjs omp attach <session-id-prefix>
```

The launcher also routes `omp attach ...` to this internal attach command. Internally,
attach resolves the daemon-recorded target and calls:

```bash
herdr agent attach <pane-id>      # herdr sessions
tmux attach-session -t <session:window>   # legacy tmux sessions
```

This opens the same native OMP process. It does not create or resume a second
conversation. Detach without stopping it using herdr's detach keybinding or tmux's
default `Ctrl-b d` binding.

Without herdr or tmux, phone-started OMP still runs and remains controllable from
the app, but native desktop attach is unavailable.

## Relay session and encryption boundary

`runOmp.ts` creates a relay machine/session using the fork's existing encrypted session protocol. The relay carries encrypted records between the wrapper and companion clients. The private bridge socket never leaves the computer.

The practical trust boundaries are:

- **Native OMP and wrapper:** can access the selected project and local tools according to the user's OS permissions.
- **Companion client:** holds account/session key material needed to display and control sessions.
- **Relay:** routes and stores encrypted synchronization records but does not connect to OMP's local socket.
- **Herdr / tmux:** retains the local terminal process; it does not handle relay encryption or structured event conversion.

Do not share `$HAPPY_HOME_DIR/access.key`, `$HAPPY_HOME_DIR/agent.key`, model-provider credentials, or relay server secrets.

## Keepalive, reconnection, and lifecycle

- The wrapper sends relay keepalives every two seconds with thinking and mode state.
- Relay reconnection can replace the active `ApiSessionClient` while preserving the native process.
- The extension reconnects its Unix socket after a local disconnect.
- The extension republishes `ready` after reconnecting once it has session context.
- A normal native OMP exit flushes pending text, marks the relay session dead/inactive, and leaves it in history.
- Explicit app termination sets the relay session lifecycle to archived, terminates the PTY child, and closes the session.
- If OMP exits during an active turn, the wrapper emits `turn_aborted`.
- Relay flush and close each have a five-second shutdown bound.
- The wrapper terminates the child, closes the socket server, and removes the temporary directory in `finally` cleanup.

## Protocol summary

### Extension to wrapper

```ts
type ExtensionFrame =
  | ReadyFrame
  | { type: "agent_event"; event: PiEvent }
  | { type: "subagent_lifecycle"; payload: SubagentLifecycle }
  | { type: "input"; text: string; source: "interactive" | "rpc" | "extension" }
  | { type: "ask_request"; id: string; questions: Question[] }
  | { type: "change_title"; title: string }
  | { type: "tui_command_ready"; command: string }
  | { type: "aborted" }
  | { type: "bridge_error"; message: string };
```

### Wrapper to extension

```ts
type WrapperCommand =
  | PromptCommand
  | { type: "set_control_mode"; mode: "local" | "remote" }
  | { type: "abort" }
  | { type: "set_model"; spec: string }
  | { type: "set_thinking_level"; level: string }
  | { type: "set_title"; title: string }
  | { type: "set_advisor"; enabled: boolean }
  | { type: "compact_snapcompact" }
  | { type: "goal_command"; action: "set" | "show" | "pause" | "resume" | "drop"; objective?: string }
  | { type: "ask_response"; id: string; answers: Record<string, string | string[]> };
```

These are internal, versioned implementation shapes, not a public network API. Protocol version 1 is currently reported in the `ready` frame.

## Troubleshooting

### The app cannot see the computer

Check that login and daemon startup use the same values:

```bash
echo "$HAPPY_HOME_DIR"
echo "$HAPPY_SERVER_URL"
pnpm cli auth status
scripts/omp-daemon.sh status
```

A daemon does not automatically inherit variables later exported in another terminal. Restart it from the correctly configured environment.

### Native OMP does not start

First verify OMP independently of the bridge:

```bash
"${OMP_HAPPY_REAL_BIN:-$HOME/.local/bin/omp}" --version
```

If OMP lives elsewhere, set `OMP_HAPPY_REAL_BIN` to its absolute path. OMP's provider authentication must already work locally.

### Startup times out waiting for the extension

Run the native bridge with diagnostics:

```bash
HAPPY_HOME_DIR="$HOME/.omp-happy" \
HAPPY_SERVER_URL="https://your-relay.example" \
node packages/happy-cli/bin/happy.mjs omp --verbose
```

A timeout means native OMP did not load the bundled extension and publish `ready` within 15 seconds. Check the native binary path, extension compatibility, repository build, and diagnostic output.

### Phone prompts arrive but tools block

Phone-started daemon sessions include `--yolo`. A manually started session does not unless requested. Use:

```bash
node packages/happy-cli/bin/happy.mjs omp --yolo
```

Only enable automatic approval when the machine and relay account are trusted, because OMP tools execute with the local user's permissions.

### Desktop attach finds no session

Attach only applies to active OMP sessions started by the daemon and tracked with a herdr pane id or tmux target. Check:

```bash
scripts/omp-daemon.sh status
node packages/happy-cli/bin/happy.mjs daemon list
herdr workspace list
```

A locally started bridged terminal is already attached, and a daemon session started without herdr or tmux has no attach target.

### The wrong OMP session resumes

New companion chats receive the bundled `autoResume: false` overlay. Do not remove or reorder that overlay. Use an explicit OMP resume argument only when resuming is intended.

## Which OMP integration is in use

Only the extension bridge is in use. The daemon, the launcher, `happy omp`, `happy resume`, and phone-started sessions all start OMP the same way: the real OMP terminal application with `--extension omp-happy-bridge.mjs`.

| Integration | Entry point | Status | Local terminal UI |
|---|---|---|---|
| Extension bridge | `happy omp`, `packages/happy-cli/scripts/omp-happy-launcher.sh` | In use for every OMP session | Yes |
| ACP | `happy acp omp`, `scripts/omp-run.sh` | First attempt, abandoned, unused | No |
| RPC mode | `happy omp-rpc` | Prototype, abandoned, unused | No |

### Why ACP was abandoned

With ACP, the wrapper starts `omp acp` as a background subprocess and is its only client. There is no OMP terminal UI on the computer, so the companion app becomes the only way to see or drive the session. ACP also carries less than OMP produces natively, so real-time details were missing in the app. Loading an extension into the normal OMP terminal application keeps the local client and gives the wrapper OMP's own events.

### Why the code and messages still say "acp"

- `packages/happy-cli/src/agent/acp/` is the generic ACP runner inherited from Happy. It still serves `happy acp <agent>` for other agents such as Gemini and OpenCode. Its `omp` entry and `scripts/omp-run.sh` are leftovers from the first attempt.
- Messages sent to the app are tagged `content.type: 'acp'`. This is a legacy wire-format name that the app expects for every agent. The extension bridge uses the same tag, and it does not mean ACP is running.
- The launcher passes `omp acp` straight to the real OMP binary. That keeps OMP's own ACP server usable from editors and has nothing to do with the companion.

To check a running session, look at its process arguments: an extension-bridge session contains `--extension` followed by the path to `omp-happy-bridge.mjs`. Do not use the ACP or RPC entry points to validate bridge behavior, because they never load the extension.

## Current limitations

- Desktop attach requires herdr (or tmux as a fallback) and only covers active daemon-started sessions recorded by the running daemon.
- Phone-started sessions use automatic tool approval.
- Some app actions use TUI slash-command injection because Pi does not expose the required operation directly through the extension API used here.
- Password prompt forwarding depends on bounded PTY prompt detection and only runs while a native interactive bash tool is active.
- The launcher is a convenience script, not an installer; its paths and relay URL must be configured.
- Delegated-task activity renders within tool views rather than a separate jobs panel.
- Internal source and environment names still use Happy terminology inherited from the upstream transport.

## Focused verification

The native command exposes its bridge help with:

```bash
node packages/happy-cli/bin/happy.mjs omp --help
```

Relevant focused checks are:

```bash
pnpm -C packages/happy-cli build
pnpm -C packages/happy-cli exec vitest run \
  src/omp/runOmp.test.ts \
  scripts/omp-happy-bridge.test.ts
```

A full end-to-end check additionally requires a configured relay, companion client, native OMP provider credentials, and—when desktop attach is being tested—herdr (or tmux).

## Upstream

See [`OMP-HAPPY-SETUP.md`](OMP-HAPPY-SETUP.md) for clean-machine installation, [`SETUP.md`](SETUP.md) for self-hosted relay and client setup, and [`LICENSE`](LICENSE) for licensing.
