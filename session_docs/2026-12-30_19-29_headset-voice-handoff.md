# Handoff: headset voice control for Happy

## Goal

Hold an AirPods stem, speak, and the words go to the right OMP chat. Replies are read aloud. The user wants to run all of it without access to the phone's screen.

## Where it stands (2026-12-30, 19:29)

Everything in use is committed and pushed to `main`. The phone has the build of commit `e94c900c` (installed 18:37). The service on this computer runs `be0cad46`, the latest code commit. The microphone change under "Open work" is set aside at the user's request and was never installed.

| What | State |
|---|---|
| Hold, speak, message sent | Works with the real AirPods, also over mobile data |
| "Play last message" | Works with the real AirPods |
| "What's currently happening?" | Works by voice from the phone |
| Answering a chat's question by voice | Works, tested on real chats through the test client |
| Hold, then squeeze once | One request arrived that was either this or holding twice. The log cannot tell them apart |
| Hold, then squeeze twice (overview) | Never seen from the real AirPods |
| Hold with the phone locked | Tested on the emulator only |
| Bose QC Ultra 2 Earbuds | Never tested. The user must set Shortcut to voice assistant in the Bose app |

## Open work

### Microphone change: set aside, resume only if the user asks

At 19:30 the user said he had disconnected hands-free calls and still had Android Auto, and asked to go back to the version from before this change. The phone already runs that version. Whether voice works that way is not known yet: ask him before resuming this.

Using a Bluetooth microphone makes Android report a phone call to every connected hands-free device. `VoiceAudio.begin(withMicrophone = true)` sets `MODE_IN_COMMUNICATION` and opens the headset's microphone, and AOSP `HeadsetService.phoneStateChanged` passes that on to all of them (`doForEachConnectedStateMachine`). The user sees a call each time while the phone is connected to Android Auto, and he reports that audio does not come through.

The missing sound has no confirmed cause. Replies use `USAGE_ASSISTANT`, and Home Assistant has the same report for Android Auto (issue 5432 in `home-assistant/android`).

Subagent `CarMicrophoneFix` was stopped before its first build (transcript: `history://CarMicrophoneFix`). Its unfinished, unbuilt changes to 19 files are in the git stash named "headset voice: phone microphone while a car is connected (unfinished, 2026-12-30)". Restore them with `git stash apply`. Its specification:

- Record with the phone's built-in microphone and stay in `MODE_NORMAL` when a car is connected, or when a new switch "Always use the phone's microphone" is on.
- A car counts as connected when a hands-free device has the Bluetooth class car audio or hands-free, or when the provider `content://androidx.car.app.connection` reports `CarConnectionState` 1 or 2.
- With a car connected, play tones and speech as `USAGE_MEDIA`, the path his music takes.
- Settings row, translations in all 11 text files, one README sentence.

Steps:

1. Restore the stash and compare it with the specification above.
2. Run `pnpm -s typecheck` in `packages/happy-app`. Build in `packages/happy-app/android` with `EXPO_PUBLIC_HAPPY_SERVER_URL=http://192.168.0.215:40004 ANDROID_HOME=$HOME/Android/Sdk ./gradlew assembleRelease --console=plain`. Run the emulator check from `rule://omp-happy-cli-dev`, section "Headset voice".
3. Commit and push to `main`.
4. Install when `adb devices -l` lists `Pixel_9_Pro`. The phone was out of reach at 19:29. Reconnect steps are in `rule://omp-companion-android-deploy`. Install with `adb -t <id> install -r packages/happy-app/android/app/build/outputs/apk/release/app-release.apk`. An install stops voice until the user opens Happy once, so tell him, and do not install while he has no access to the screen.
5. Ask the user to try it with Android Auto. No call should appear, and replies should come out of the speakers. The emulator cannot test the detection or that sound path.

### Voice choice

- The user asked for the custom voice **Happy deep** (`voice_6b35bcb23468819181dd0b18db6413ec`). The phone still uses `ash`. He has to tap it once in Happy under Settings > Headset Voice > Voice. It cannot be set from here.
- **Happy easygoing** (`voice_6b35bcc518108191b406fe439ec106cb`) is the other custom voice. Both are saved in his OpenAI account.

### Mac

- The Mac shows up in the computer switch, but runs an older commit. It needs `be0cad46` or newer for the OpenAI voices, the overview and answering questions.
- NEVER SSH into the Mac. The user pulls and builds there himself. The steps are in `rule://omp-happy-cli-dev`, section "Updating the Mac".
- Its OpenAI key is already in `~/.omp-happy/openai.key`.

## Known gaps

- Switching between computers needs the screen or the notification button.
- The notification buttons "Last response" and "Overview" are ignored while Happy is speaking (`VoiceSession.onCommand` returns unless the phase is `IDLE`).
- Replies that have not been heard, and the list of chats that owe one, live in the daemon's memory. A daemon restart loses them.
- OMP ends a chat's question after 300 seconds.
- The phrase test misses "Make the light on the metronome green" and "Try again" in most runs. The last run had 41 of 43 right.
- The phone's log buffer is 256 KB, so `HeadsetVoice` lines disappear within minutes. Read them right after a try.

## Rules for this work

- Any `vitest` run in `packages/happy-cli` rebuilds `dist` and restarts the service. Avoid it while the user is using voice away from the desk.
- Post answers as normal chat messages. Writing to `out://` failed in this chat and showed the user an error.
- Replies to spoken messages are read aloud, so keep them short and put the result first.
- Test the service without the phone with `HAPPY_HOME_DIR=~/.omp-happy pnpm exec tsx src/voice/evals/phone.ts` in `packages/happy-cli` (`say`, `answer`, `commit`, `events`, `command overview`, `speak <voice> "<text>"`). Test replies are also spoken on the user's phone, so mark them heard or stop the test chats.

## Where things are

- Service: `packages/happy-cli/src/voice/`. `voiceService.ts` holds the conversation logic, `router.ts` picks the chat, `questions.ts` handles questions, `activity.ts` feeds the overview, `speech.ts` and `liveSpeech.ts` make the voices.
- Phone: `packages/happy-app/modules/headset-voice/android/`. `VoiceSession.kt` runs a conversation, `VoiceAudio.kt` records and plays, `AirPodsLink.kt` hears the stem, `HeadsetVoiceService.kt` owns the notification and the connections.
- Settings screen: `packages/happy-app/sources/app/(app)/settings/headset.tsx`.
- Setup and commands: `README.md`, section "Headset voice". Procedures and test steps: `rule://omp-happy-cli-dev`.
