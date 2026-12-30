# Pictures from `present_media` do not show in the Happy app on omp 19

Written 2026-12-29, about 19:30 PST. Updated 19:55 PST: option 1 below is built on branch `vance/present-media-omp-19` and passes its tests. It has not been seen on a phone yet.

## What the user sees

An agent calls `present_media` with a picture. The phone shows a "Terminal" line and a line with the file path. No image appears.

The agent is told "Presented N file(s) to the user in the Happy app", so it reports success.

## Cause

The app draws a picture only for a tool call whose name is `present_media`.

- `packages/happy-app/sources/components/tools/views/PresentMediaView.tsx` reads `tool.result.details.media` (a list of `ref`, `name`, `mimeType`, `size`) and draws each entry.
- `packages/happy-app/sources/components/tools/views/_all.tsx:58` maps the name `present_media` to that view.

The Happy CLI gives the app that name in one case only. `unwrapXdevToolEvent` in `packages/happy-cli/src/omp/runOmp.ts:251` takes a `write` tool call to `xd://present_media` and renames it to `present_media`, with the inner result as `details`.

omp 19 no longer offers that form. It lists `present_media` as a command to run inside the `bash` tool, and it can also be reached from `eval` as `tool.present_media(...)`. The app then receives a `bash` or `eval` tool call and draws that tool's normal card.

The upload itself still works. The bridge extension sends the `present_media` frame, `handleBridgeFrame` (`runOmp.ts:1879`) uploads the files and replies with the attachment references.

## Evidence

Observed on this Mac on 2026-12-29:

- A `write` to `xd://present_media` on omp 19.9.0 fails with: `Unknown URI-like write target 'xd://present_media'`.
- `present_media --paths <file>` run inside `bash` exits 0 and prints "Presented 10 file(s) to the user in the Happy app". The phone showed a Terminal card (user's screenshot).
- `tool.present_media({paths: [...]})` from `eval` returned a reference of the form `sessions/<id>/attachments/<uuid>.enc`, `image/jpeg`, 86 KB.
- Binaries in `~/.local/bin`:

| File | Version | In use until | `xd://` strings |
|---|---|---|---|
| `omp.1798496602105.16171.0.bak` | 18.8.7 | Dec 28, about 14:23 | 49 |
| `omp.1798585154846.47125.0.bak` | 19.8.15 | Dec 29, 14:59 | none |
| `omp` | 19.9.0 | current | none |

Inferred, not confirmed: pictures worked until the move from 18.8.7 to 19.8.15 on Dec 28. The old binaries were not run. The string count could miss a compressed binary; the rejected write on 19.9.0 is the direct evidence.

The 10 commits pulled into this repo on Dec 29 (`2e9c95f4` to `06c21597`) do not touch picture sending.

## Fix

Change the Happy CLI so the app gets a `present_media` tool call on omp 19. Two ways:

1. **Send the call from where the upload finishes.** `handleBridgeFrame` already has the result (`media`, `errors`) and the frame's `id`. After the upload, send the app a `tool-call` named `present_media` and its result with `details: { media, errors }`. This does not depend on how omp reports the outer call.
   - The same code must not send a second card on an omp that still uses the `xd://` form. Track the call ids already sent to the app as `present_media` and skip those.
   - Not yet known: whether the frame `id` on omp 19 equals the id of the outer `bash` call. If it does, the Terminal card and the picture card would share an id and the app's reducer may merge or drop one.
2. **Rename the outer call**, as `unwrapXdevToolEvent` does today, by spotting a `bash` command or `eval` code that ran `present_media`. This needs the shape of the `tool_execution_end` result for those calls, which has not been captured. A command that does other things besides `present_media` makes this ambiguous.

Option 1 is the better starting point.

## What was built

`handleBridgeFrame` in `runOmp.ts` now sends the app a `present_media` tool call and result, under a new call id, once the upload finishes. It skips this when the request comes from the root session while a call already named `present_media` is open (the `xd://` form on an older omp). Requests from subagents always get the card, because subagent tool calls reach the app without results.

The new call id is never the shell call's id, so the id question below no longer matters. The Terminal card stays and the picture card appears after it.

Test: `runOmp.test.ts`, "gives a present_media upload its own card unless the app already shows the call as present_media".

## Notes from before the fix

- Capture one `tool_execution_start` and `tool_execution_end` pair for a `bash` call running `present_media` on omp 19, and the `present_media` frame's `id`, to settle the id question above.
- Check `packages/happy-app/sources/sync/reducer/reducer.spec.ts` for how the reducer treats two tool calls close together.

## How to test

- `packages/happy-cli/src/omp/presentMedia.test.ts` and `scripts/omp-happy-bridge.test.ts` cover the upload and the bridge. Add a case in the `runOmp` tests: a `present_media` frame with no matching `xd://` call results in one `present_media` tool call with the uploaded references; a frame that follows an `xd://` call results in no extra call.
- Build without deleting `dist` while sessions are running: `pnpm exec tsc --noEmit && pnpm exec pkgroll` in `packages/happy-cli`. `pnpm build` starts by removing `dist`, which running sessions and the daemon load from.
- Restart the daemon with `scripts/.restart-daemon-gui.sh` opened in Terminal, so it runs in the desktop session and reads `HAPPY_SERVER_URL` from `.zshrc`. Started from a detached tmux it tried `127.0.0.1:40004` and never connected.
- Start a new session, present one small JPEG, and confirm the image appears on the phone.

## Other way out

Put `omp.1798496602105.16171.0.bak` (18.8.7) back as `~/.local/bin/omp`. Pictures return for new sessions and everything from omp 19 is lost.

## State of this checkout

- Branch `main` at `06c21597`, CLI built Dec 29 18:16, daemon PID 44473 running that build.
- Untracked and untouched: `scripts/.restart-daemon-gui.sh`, two older files in `session_docs/`, and this file.
