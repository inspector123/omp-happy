# January 1 — Antigravity chats

- Choose antigravity for a new chat to use Google's Antigravity CLI. It replaces gemini in the list. Answers appear while they are written, and commands, file edits and web searches show as cards with their details.
- The model picker in an Antigravity chat lists the models of your account.
- Images can be sent to Antigravity chats, and a closed one can be resumed.

# November 9 — Fork an OMP chat with another model

- OMP chats can be forked into a new chat from the composer's settings menu or the chat's info screen. You pick the model the new chat uses; the original chat is not changed, and a back arrow in the forked chat's header returns to it.
- The forked chat shows the copied conversation and a notice naming the original chat and the model. Its title starts with `Fork:`.
- Replies no longer repeat their last lines, and reasoning no longer spills into the next turn, when the agent starts another turn right after answering (for example after a todo reminder).

# November 6 — Mention uploaded files

- Files picked with the file button are now mentioned in the message box (for example `@.happy-uploads/report.pdf`) instead of being listed in a Success dialog, so sending the message hands them to the agent. Failed files are still reported in an alert.
- Typing `@` lists recent uploads first, and suggested paths that contain spaces are quoted so OMP reads them correctly.
- The CLI stores picked files in a hidden, git-ignored `.happy-uploads/` folder in the session's working directory instead of the folder's top level.

# October 20 — Archive swipe kills the session

- Swiping a session row to archive it now kills the running session process. When the session's runner can't be reached directly, the app asks the daemon on the session's machine to stop the tracked process, then deactivates the session server-side so the row always leaves the active list.
- The Archive action in the session info screen and the long-press menu follow the same steps.
- The session list gains a search field and a machine filter row beneath the archived toggle. Searching matches session names, paths, and machine names, and surfaces archived matches even while archived sessions are hidden.

# August 17 — Lower background battery use

- The mobile app now closes its live sync connection while backgrounded and reconnects on return, while desktop and web clients keep their existing connection behavior.
- Failed network requests now retry on randomized exponential delays instead of synchronized fixed intervals.
- File previews stop checking for external changes while the app is backgrounded, and repeating animations release their native loops when removed.
- An unused duplicate camera runtime, the unused location runtime and permissions, and unnecessary iOS remote-notification background mode were removed.

# August 14 — Accurate session status

- Sessions whose heartbeat expired no longer reappear as active after restarting the app.
- Resuming an OMP session now launches the native OMP transcript from its saved project directory.
- Checking the local CLI version no longer creates an empty, non-resumable session.

# August 12 — Inline terminal authentication

- Interactive OMP commands now surface sudo password requests inside the running tool card and forward the hidden response directly to the PTY.

# August 7 — Cleaner equations

- Display equations now render as formatted LaTeX, including fractions, instead of exposing delimiters and commands.
- Inline equations now read normally in prose and lists instead of showing `\(...\)` and escaped symbols.

# August 2 — Better remote session controls

- Remote OMP sessions now load the selected machine's model catalog before launch.
- The fixed OMP label is now a searchable model picker that matches both model selectors and display names.
- OMP settings now expose every native Goal action: set, show, pause, resume, and drop.
- Goal commands sent from the composer now execute through the native terminal command path instead of becoming ordinary prompts.

# July 25 — Safer queued-message editing

- Pull back offline text-only messages for editing before transmission starts.
- Attachment sends and messages with an uncertain POST result remain queued but cannot be edited or accidentally resubmitted.
- A newer composer draft is preserved unless replacement is explicitly confirmed, and queued slash commands remain visible.

# July 23 — Hidden folders

- Hide exact folder paths from session lists, history, launch suggestions, and the command palette using an app-local setting.

# July 18 — Rename OMP sessions

- Rename an active OMP session directly from its session-list quick actions.
- Renamed titles now stay synchronized between Happy and the underlying OMP session.

# June 22 — Goals and cleaner commands

Agent goals and slash commands are easier to follow, with steadier remote sessions.

- Active goals appear above the composer for supported Claude and Codex sessions.
- `/goal` and skill commands render cleanly in chat instead of showing raw command internals.
- Codex skills now appear in the slash-command menu.
- Remote sessions handle first messages and resumed transcripts more reliably.

# May 15 — Cleaner, steadier chat

Less clutter in the conversation, fewer stuck states, smoother scrolling.

- Slash commands render as a clean chip — no more raw command markup or duplicated text.
- Skill runs no longer dump a wall of raw instructions into the chat.
- Chats pick up their real title instead of staying stuck on "New chat".
- The view stays put while the agent streams — no more scroll jumps when you've scrolled up to read.
- "Permission required" prompts clear properly after a session is interrupted.
- Resumed sessions no longer replay your whole history as duplicate messages.
- Slash-command and file autocomplete shows more results and keeps the highlighted item in view.

# May 13 — Faster long chats

Long sessions open instantly. Messages load latest-first with older history streaming in on scroll.

- Parallel decryption — no more freezing on sessions with thousands of messages.
- Backward pagination — scroll up to load history on demand.

# May 7 — Session retention, new sidebar, code editor, session branching

Desktop got a full refresh with a file browser, built-in editor, and zen mode. Sessions can now be branched or rewound.

**Session retention: 2 months.** Older sessions are cleaned up automatically to keep storage costs manageable.

## Features and fixes

- Thinking effort selection bug fixed.
- Smarter push notifications — suppressed when you're already in the app.
- Unread dots persist on sessions until you open them.
- Redesigned sidebar with file browser, code editor, and zen mode.
- Fixed stale sessions refusing to load, blank screen on launch, dual cursors in remote mode, `claude --resume` not finding Happy sessions.

## Experimental

Enable in Settings → Features:

- File diffs sidebar — see git changes next to chat on desktop.
- Session fork & rewind — branch off any session or roll back to any message.

# April 26 — Voice fixes, diffs, scroll

Voice actually works reliably now, plus better content rendering.

- Voice calls no longer break on second session.
- Tables and code blocks scroll horizontally.
- New diff viewer with syntax highlighting and unified/split toggle.
- Model and effort choices persist on mobile.
- Permission prompts no longer get lost.
- Settings stop randomly resetting during sync.
- Scroll-to-bottom button in chat.
- Delete machines from settings.

# April 8 — Gemini models, voice onboarding, CLI fixes

New models, smoother onboarding, fewer CLI hangs.

- Latest Gemini models in the picker.
- Better voice onboarding — clearer first-run prompts.
- CLI plan approval buttons actually show up now.
- CLI background tasks and Codex turns no longer hang.

# March 19 — New session screen, git worktrees, more agents

Completely new way to start sessions, plus worktree support and more agents.

- New session composer — pick machine, worktree, draft persists.
- Git worktree management from the app. Auto-cleanup on delete.
- Auto plan mode when your agent enters planning.
- OpenClaw as a selectable agent.
- Session quick actions, resume, delete from info screen.
- "Bypass" renamed to "yolo".

# December 22 — Agent updates, voice changes, tables

Agent config changes and voice pricing heads-up.

- Gemini support coming via ACP.
- Model config removed from app — use CLI defaults.
- Voice going subscription after 3 free trials.
- Markdown tables render properly now.

# September 12 — Codex, daemon mode, one-tap launch

Sessions start instantly now. No more manual CLI startup.

- Codex support for code completion and generation.
- Daemon mode — sessions start instantly without manual CLI startup.
- One-tap launch from mobile.
- Connect Anthropic and GPT accounts.

# August 29 — GitHub integration

Your GitHub identity in Happy.

- Connect your GitHub account via OAuth.
- Avatar, name, and bio sync to the app.
- Encrypted token storage.

# June 26 — QR login, dark mode, voice

Link devices instantly, look good doing it.

- QR code auth for instant device linking.
- Dark theme with system preference detection.
- Faster voice responses.
- Modified file indicators in session list.
- 15+ languages for voice.

# May 12 — Hello world

First release. Everything is new.

- E2E encrypted sessions.
- Voice assistant.
- File manager with syntax highlighting.
- Real-time sync across devices.
