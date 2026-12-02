# Nessie Computer for macOS

The menu bar app that lets agents in a Nessie team use this Mac. It is a UI
for the bundled CLI: it reads every team through `describe`,
changes them through the CLI's own verbs, and never opens executor state files
itself. The window is the shared console in `packages/executor-console`. The
contract it implements is
[the Nessie Computer redesign](../docs/plans/2026-11-08-nessie-computer.md).

## Name and bundle

People see **Nessie Computer** in Finder, Spotlight, Launchpad, the window,
the menu, notifications, permission prompts and Login Items. The bundle on disk
stays `Nessie Executor.app`, with identifier
`com.unlikeotherai.nessie.executor.menubar`: the updater, the protected runtime
and the native custody checks verify `/Applications/Nessie Executor.app` and
`/Library/Application Support/Nessie Executor`, and state directories keep
their paths so an update strands no pairing.

The visible name comes from `LSHasLocalizedDisplayName` and
`Sources/App/Localization/<language>.lproj/InfoPlist.strings`. Finder shows a
localized name only while the bundle's file name matches the non-localized
`CFBundleDisplayName`, so `Info.plist` keeps "Nessie Executor" there. The same
files translate the folder, removable-drive, network-drive and local-network
usage strings. The DMG's volume is named "Nessie Computer"; its file name keeps
`NessieExecutor_<version>_<arch>.dmg`, which the update catalogue publishes.

Verified on an unsigned build: LaunchServices names the bundle "Nessie
Computer" and it carries all seven localizations. Login Items, notification
and permission-prompt wording are not checked on an installed, signed app.

## Menu

The menu speaks about every team at once (`ComputerMenuModel`); no team is
selected. From the top:

- a disabled status sentence ("Working for 2 teams · 1 paused", "Paused",
  "Not connected — open Nessie Computer");
- one "Needs you" line when something needs the owner, which opens its exact
  place (the window with the team — its Needs you strip shows on every tab —
  or Documents for a documents problem);
- **Pause** / **Resume**: one line for one team; with several, a submenu with
  "All teams" and then each team's label, checked while paused;
- **Open Nessie Computer…** (the window, on the tab last used), **Add another
  team…** (the window, straight onto a new pairing code, as the dropdown's
  **＋ Add another team** does) and **Open Nessie** (the paired server's
  Computers page);
- **Quit Nessie Computer**, which adds "— agents stop until you open it again"
  while any team is working.

Team labels are `{team} · {organisation}`, from the label saved in each team's
folder ([team names](../docs/team-names.md)); two equal labels get the server's
host. The app asks Nessie for every team's names in one `team-names` call at
launch and every hour; a team keeps its name while Nessie can't be reached.

The icon is idle (nothing connected, everything paused, connecting, stopping),
working, or needs you. Needs you means a program request, documents that need
the owner, a failure no automatic restart will retry, or a broken install.
Starting, stopping and connecting are never amber.

## Teams, Pause and restarts

Every paired team's daemon runs while the app does; there is no Stop. Pause
and Resume call `pause` / `resume --state-dir`, which save the owner's choice
in the team's state directory; the daemon stays connected and refuses new
work. Because the daemon enforces it, a pause survives launch, automatic
restart and the app being reopened after an update — this app never resumes a
team on its own.

A team that an earlier version had stopped (the old
`executor.connection.running.<directory>` default set to false) is paused
through the CLI before its daemon first starts; the old switch is forgotten
only once that pause is saved.

"Restart a team if it stops" (on by default) restarts a daemon that exited on
its own, and retries a start that failed for a reason that can heal (a timeout,
or a refusal this app does not recognise, such as a network not up yet at
login), from 5 seconds doubling to 5 minutes. A fenced connection, a rejected
key or a stale revision is never retried: it waits for the owner's remedy.

The app's lifecycle preflight reads the daemon's versioned process generation,
including its kernel birth and boot identity. A dead daemon or a reused PID
does not block a later start. Unknown identity and unreadable records remain
busy; the CLI still owns atomic acquisition and final disconnection. Legacy
PID-only records cannot prove a birth and remain conservative while that PID
exists. Recovery adds no sign-in or confirmation screen.

While it is installed the app owns every team on this Mac, one owner per team.
Every 5 seconds it looks in its state folders again (`ExecutorConnections.adoptNewTeams`)
and starts any finished team it does not run yet, such as one `nessie-computer
add` paired into `~/.local/state/nessie-executor`. The command line therefore
never sets up a launch agent when this app is in `/Applications` or
`~/Applications`: it opens the app instead, and removes the launch agents it had
set up for earlier teams so the app can run them.

`Nessie Executor --login-item status|on|off` is the command line's `settings
login`: run as the app's own executable, it changes `SMAppService.mainApp`
(`LoginItemCommand`), prints `{"enabled":…}` or `{"error":"needsApproval"|"failed"}`
and exits before any status item, window or daemon exists.

## Staying open

A person's teams run inside this app, so a closed app is a Mac Nessie shows as
offline, and macOS opens the app only at login. While **Open Nessie Computer
when I log in** is on, the app keeps one launch agent of the person's own,
`~/Library/LaunchAgents/com.unlikeotherai.nessie.executor.app-keeper.plist`
(`AppKeeper`, `AppKeeperAgent`), which runs the app's signed helper once a
minute: `nessie-executor-native update-application-keep-open`
(`native/src/updates/macos_app_keeper.rs`).

- The helper opens `/Applications/Nessie Executor.app` once it has been missing
  for 60 seconds, without bringing it forward. A copy nested in Nessie Desktop
  counts as the app running: a second launch would only show its window. After an attempt it waits 1
  minute before the next, doubling to 15. It opens only that app, and only
  after verifying its publisher.
- It waits while an update is draining or not yet confirmed. The 60 seconds
  start again when that ends.
- For 10 minutes after a login it leaves the app to macOS, which opens it from
  the login item. Opening it a second time would show its window.
- **Quit Nessie Computer** removes the launch agent before the app ends, so the
  app stays closed, and moving the app to the Trash after a Quit leaves nothing
  behind. Starting the app puts the agent back. Switching the login setting
  off removes it too.
- Each run ends within a moment. What it remembers between runs is in
  `~/Library/Application Support/Nessie Executor/app-keeper.json`, and each
  attempt writes one line to `~/Library/Logs/Nessie Computer/app-keeper.log`:
  `<time> app_presence.opened`, or `<time> app_presence.not_opened
  reason=<code>`.

It is the person's own launch agent rather than one registered from the bundle
because macOS unloads a bundle's registered items when the bundle is replaced:
an install by hand that never reopened the app is the case this exists for. A
development build, the helper nested in Nessie Desktop and an app outside
`/Applications` keep no agent. macOS may announce the agent once as a
background item.

Each daemon's output goes to `~/Library/Logs/Nessie Computer/<team-directory>.log`
(owner-only). A log over 5 MB becomes `.previous.log` at the next start.
Settings → Help → open logs folder opens that folder.

## Bridge commands

The console calls these through `window.webkit.messageHandlers.executor`
(contract §5.1). Every team command names its team with `executorId`.

| Command | Does |
|---|---|
| `executor_view` | `{ kind: 'reachable', executors: [{ executorId, daemonStatus, paused, pendingProgramRequests, failure?: { code?, message }, names?: { organizationName, teamName, apiBaseUrl } }] }`; `names` is the team's saved label |
| `executor_set_paused` | `{ executorId \| null, paused }`; `null` is every team; answers the view |
| `executor_apply_remedy` | `{ executorId, remedy }` with `reProposePolicy`, `openNessie` or `restartExecutor`; answers the view |
| `executor_program_requests` | `{ executorId? }`; `[{ executorId, id, program, args, agentName?, requestedAt, expiresAt }]` |
| `executor_answer_program_request` | `{ executorId, id, answer: once \| always \| deny }`; answers every team's open requests |
| `executor_sessions` | `{ executorId? }`; every team's (or one team's) `sessions --json` with `executorId` on each session ([sessions](../docs/sessions-and-concurrency.md#local-shapes-the-apps-read)) |
| `executor_stop_session` | `{ executorId, sessionId }`; `session stop` for that team, then every team's sessions |
| `executor_configure` | `configure --configuration-input-stdin`, with the daemon left running; answers `describe` |
| `executor_open_logs` | opens the logs folder |
| `executor_open_nessie` | `{ executorId? }`: that team's Nessie; while a code is showing, `/admin/computers?create=1&code=<code>` on the attempt's server |
| `executor_pairing_start` | `{ apiBaseUrl? }`, defaulting to the hosted Nessie; there is no other option |

`failure.message` is the CLI's own sentence; `failure.code` is set when
`FailureClassifier` recognises it. The console translates both. Removed:
`executor_set_running`, `executor_hide_status`, `executor_reconnect` and
`executor_notify` (saves never post notifications). Section events are
`tray://section/<access|documents|ai|settings>` and `tray://open` (the window
as it was) with an optional `{ executorId }`, and `tray://connect` opens Add
another team.

## Program requests

When a team has `pendingProgramRequests`, the app reads
`program-requests --json` and posts one notification per request with **Allow
once**, **Always allow {program}** and **Don't allow**. The actions need an
unlocked Mac. Notification permission is asked the first time a request needs
one. Answered or expired requests are withdrawn. Clicking the notification
opens the window with the team; the request waits in its Needs you strip.

## Links

`nessie-computer://open[?section=<access|documents|ai|settings>][&team=<executorId>]`
and `nessie-computer://connect` only navigate the window. Anything else —
another host, a path, an unknown parameter, a team that is not a UUID — is
ignored. When a link launches a second copy of the app (the standalone install
beside the copy inside Nessie Desktop), that copy takes the link, hands it to
the running copy in its "show window" notification and exits; the running copy
parses it again and follows it.

## Building and testing

```sh
scripts/test-app.sh             # unit tests (menu model, icon, pause, links, words)
scripts/build-app.sh            # unsigned app; the packaging pipeline signs it
```

Native strings live in `Sources/Core/Words*.swift`, one exhaustive `switch`
per language (en-GB and en-US share English, then cs, de, es, fr, it), so a new
word does not compile until every language has it. An Xcode build registers
the built app with LaunchServices; unregister a development build
(`lsregister -u <app>`) so it never becomes the `nessie-computer://` handler.
