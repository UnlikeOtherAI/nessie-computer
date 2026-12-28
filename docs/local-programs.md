# Programs, local apps and websites

This is what a team may use on a computer before the owner changes anything,
and how the computer decides each case. These rules are local: they live in
the team's owner-only state file, never in a descriptor or a server response,
and nothing Nessie grants can widen them (see [`SECURITY.md`](../SECURITY.md)).
The contract is [the Nessie Computer plan](plans/2026-11-08-nessie-computer.md)
§4.3 to §4.7 and §6.2.

## Programs

`LocalCommandPolicy` (`src/command-policy.ts`) holds the owner's rules:

- `mode`: `all` runs any program; `allowlist` runs only what the rules below admit.
- `allowlist` and `denylist`: owner patterns such as `git *` or `npm run *`.
- `trusted`: the four built-in entries in `src/program-trust.ts`.

### What a new team may start

A team connected with a pairing code, or with the older enrollment `pair`
command, starts with `mode: 'allowlist'`, no patterns, and all four built-in
entries on. Anything else waits for the owner.

| Built-in entry | Admits | Decided by |
|---|---|---|
| Apps from UnlikeOtherAI (`unlikeotherai`) | Programs whose code signature names UnlikeOtherAI | The operating system's signature check |
| Claude Code (`claudeCode`) | `claude` | The name, found through PATH |
| Codex (`codex`) | `codex` | The name, found through PATH |
| T3 Code (`t3Code`) | `t3` | The name, found through PATH |

The three named programs are the tools most people add a computer for. Each is
matched exactly like an owner's `claude *` rule: a bare name with any
arguments, compared case-insensitively and without `.exe` on macOS and
Windows. The terminal session finds it through the absolute entries of the
person's PATH when it starts. A path such as `/tmp/x/claude` is refused in
`allowlist` mode, as it is for owner rules, because a permitted tool could
leave an executable of that name anywhere.

T3 Code's command is `t3`. Its macOS app writes `~/.t3/bin/t3`, a script that
runs the app's bundled CLI, and its npm package installs the same name. The
app bundle path (`T3 Code (Beta).app` on the beta) changes between channels,
so the name is the rule.

### Apps from UnlikeOtherAI

A file name never qualifies. A program counts only when the operating system
verifies its signature and the signature names UnlikeOtherAI
(`src/program-trust-signature.ts`):

- **macOS.** `codesign --verify --strict` against a requirement for an
  Apple-anchored chain, Apple's Developer ID intermediate, a Developer ID
  Application leaf certificate, and team `23B7GTLBN7` (UnlikeOtherAI s.r.o.).
  An executable inside an app bundle is verified as that bundle, so a
  `com.unlikeotherai.*` app's own binary qualifies and the same binary copied
  out of its bundle does not. Mac App Store, Apple Development and ad-hoc
  signatures fail, from any team.
- **Windows.** Windows PowerShell's `Get-AuthenticodeSignature` must return
  `Valid` with the exact subject
  `CN=UnlikeOtherAI s.r.o., O=UnlikeOtherAI s.r.o., L=Mnichovice, S=Central Bohemia, C=CZ`.
  The path is passed in an environment variable, never inside the script.
- **Linux.** Not covered. An ordinary Linux executable has no signature the
  operating system verifies, so this entry admits nothing there and `describe`
  reports it with `available: false`. The owner adds such programs themselves.

Unsigned scripts are not covered on any platform. The signature is checked
only for a program the name rules have not already admitted, and only after
the denylist. A bare name is resolved through the absolute PATH entries first;
a symbolic link is followed once. The session then starts the exact file that
was verified, as an absolute path, rather than looking the name up again.

### How a launch is decided

1. The denylist, matched on the program's name however it is spelled. It
   always wins, over owner patterns, trusted names and signatures.
2. `mode: 'all'`: any program runs.
3. An owner allowlist pattern.
4. A trusted name (`claude`, `codex`, `t3`).
5. A verified UnlikeOtherAI signature (host terminal sessions on macOS and Windows).
6. Otherwise refused: `not_allowlisted`, or `path_needs_allow_all` for an
   absolute path. These are the refusals a program request (tranche A2) turns
   into a question for the owner; `denied` and `invalid_program` are not.

An allowlist with no patterns and nothing trusted is the enforced **No
programs** state. `configure` accepts it with `command.run` enabled: every
command is refused, or asked about once program requests exist.

`command.run` runs in the guest VM, which is Linux. There the trusted names
count as above, and the UnlikeOtherAI entry admits nothing, because the host
cannot verify a signature on a guest executable. Host terminal sessions
(`coding-session/terminal-launch.ts`) apply all five steps through
`localTerminalCommandDecision`.

### Existing teams

Claim responses without a valid pairing reference clear that optional field.
They never introduce an `undefined` value that would prevent canonical state
comparison and stop the daemon applying later policy changes.

A team paired before these defaults keeps its saved rules. One with no saved
rules reads as `mode: 'all'` with nothing trusted, which is what it always
meant. `trusted` absent means none.

## Local apps (MCP servers)

`mcpPolicy` (`src/mcp-policy.ts`) is `{ mode: 'installed' | 'listed', disabled: string[] }`.

- **`installed`**, written for every new team: every local app installed on
  the computer, plus the owner's own entries, minus the discovered ones in
  `disabled`. The MCP operations `mcp.tools` and `mcp.call` are on exactly
  while there is an app to reach.
- **`listed`**, what a team with no saved policy reads as: only the servers the
  owner named, as before. Its reviewed set never grows by itself.

Discovery (`src/local-app-discovery.ts`) finds:

1. UnlikeOtherAI's Kelpie, as `kelpie mcp`, when `kelpie` is on PATH (on
   Windows also as npm's `kelpie.cmd`).
2. The built-in [T3 Code adapter](t3-code-mcp.md), launched with
   `serve-t3-code-mcp` when the `t3` launcher is available.
3. The user-scope stdio servers in Claude Code's `~/.claude.json`
   (`$CLAUDE_CONFIG_DIR/.claude.json` when set). A repository's `.mcp.json`
   and per-project entries belong to that repository, not to the person.
4. The stdio servers in Codex's `~/.codex/config.toml` (`$CODEX_HOME` when
   set), except `enabled = false` ones.

T3 Code's linked computers share the local `t3-code` entry.

The T3 session list and T3 Connect discovery (`src/t3-connect-heartbeat.ts`)
need T3 Code as a local app: under `installed` unless `t3-code` (or `t3`) is in
`disabled`, and under `listed` only while the owner named `t3-code` or `t3`.
Removing it stops both at once. The command rules must also allow
`t3 thread list --json` and `t3 status --json`. On Windows the T3 server must
run under the owner's account. It may run elevated, as it does from a scheduled
task with an S4U logon for an administrator account. Windows hides the owner of
such a process from an ordinary one, just as it hides the owner of another
person's process. The computer then requires three things instead:

- T3's `userdata` folder is inside the owner's profile, as it is by default.
- Only the owner, the administrators or Windows itself can change that folder,
  its parent and T3's files.
- The process was created before the `startedAt` in `server-runtime.json`, so it
  has held its id since T3 wrote that file. A `startedAt` in the future doesn't
  count.

Otherwise the server is skipped.

On macOS and Linux, T3's `userdata` folder and files must belong to the owner,
and nobody else may write to that folder. A file that the owner's group or
others may write to is accepted only when the folder is closed to them (`0700`)
and the file has no second name. Ubuntu needs this: its default umask of `0002`
makes T3's `environment-id` group-writable.

Remote (`url`, `http`, `sse`) servers are
not local apps. A name is fitted to the server grammar (`node_repl` becomes
`node-repl`) or the server is left out; the first source to claim a name keeps
it, and none may take `coding-sessions`. On macOS, local app discovery checks
the owner's executable `~/.t3/bin/t3` if PATH doesn't contain `t3`. This lookup
applies only to that command and leaves the team's access policy unchanged.
A program found during discovery is stored as
its absolute path; one found nowhere is listed as not installed and never
started. On Windows a Store app's execution alias under `WindowsApps` counts as
installed, because CreateProcess starts it although `stat` cannot open it. At most eight servers fit a descriptor; owner entries come first and
`describe` marks the discovered apps past the limit with `reason: 'limit'`.

The launch specs, environments included, stay in the owner-only state file.
Only the names reach Nessie, in the signed descriptor. A change in the
discovered set is a new revision: `localAppsRevision` and `refreshLocalApps`
(`src/local-mcp-apps.ts`) produce and save it, and the daemon applies it live.

### Starting and stopping a local app

The daemon starts a local app when a command or the two-minute local-app
report first needs it (`src/mcp-session-manager.ts`). The team's Access rules
decide whether it may start. Signing in to a ChatGPT plan does not take that
permission away.

On packaged Windows a local app starts inside the job helper's Job Object
(`job-run`, as coding agents do), so its whole tree ends with the helper.
The program is resolved first through `PATH` and `PATHEXT`; a missing program
is reported as `not_installed`. The coding-sessions bridge keeps its existing
managed lifetime because its session hosts can outlive the bridge.

Windows no longer creates a service-wide host-execution lease for each job or
terminal. Those leases belonged to the retired program/ChatGPT exclusion
policy. They checked the whole daemon job when a command ended, so a persistent
Codex app-server could retain thousands of unrelated completed commands and
delay pairing, Documents and AI checks behind reconciliation.

On the next verified service request, ended legacy controllers are identified
by their kernel process generation and archived before their leases leave the
active journal. Live controllers, credential fences, runtime creation records
and Job Object containment remain enforced. The archive and crash recovery
contract are in [Windows admission recovery](windows-admission-recovery.md).

A local app that keeps failing to start is retried later and later
(`src/mcp-start-backoff.ts`): the first two failures in a row are retried at
once, then it waits a minute, then twice as long after each further failure,
up to 30 minutes. A start that works forgets them. The running daemon saves the
failing apps to `local-apps-status.json` in the team's folder
(`src/local-app-start-status.ts`) on every change and empties it when it starts
and stops; `describe` reads it.

## Websites

`configure` takes `allowedOrigins` (HTTPS origins, `[]` for none). Once the
guest browser is set up they are stored in its configuration, exactly where
`configure-browser` stores them. Before that they are stored on the state
itself, so choosing websites never waits for the browser; `configure-browser`
then takes its own list and the earlier one goes. `describe.reach.allowedOrigins`
is the effective list and `sandbox.browserConfigured` says whether the browser
can open them yet.

The folders affect websites. A new pairing gets one folder, `nessie`, because
a guest VM mounts exactly one. Once the owner adds a second,
`describe.reach.guestSessions` is `refused_multiple_folders` and
`browser.open`, guest `command.run` and `coding.launch` refuse with
`EXECUTOR_GUEST_SINGLE_FOLDER_REQUIRED`. Host terminal sessions, local apps and
the workspace file operations are not affected.

## What `describe` reports

- `commandPolicy`, including `trusted` when the team has it.
- `programDefaults`: the four built-in entries with `id`, `verifiedBy`
  (`name` or `signature`), `program` for the named three, and `available`.
- `mcpPolicy` and `localApps`: `{ name, source, enabled, installed, reason? }`,
  where `source` is `configured` (owner-named), `unlikeotherai`,
  `claude-code` or `codex`, and `reason` says why a discovered app is off
  (`switched_off`, `not_installed`, `limit`, `listed_only`). An owner-named app
  reads `installed: true`; whether it starts is the MCP report's answer. An
  enabled app whose last starts failed carries `start: { failures, reason,
  retryAt? }`: failed starts in a row, the last reason (`not_installed`,
  `launch_failed`, `handshake_failed`) and, while it waits, when it is tried
  again.
- `reach.allowedOrigins` and `reach.mcpServers` (each with its `source`).

## Verification

`test/program-trust.test.ts`, `test/local-app-discovery.test.ts`,
`test/local-mcp-apps.test.ts` and `test/command-policy.test.ts`
cover these rules; `test/mcp-session-admission.test.ts` covers the admission on
every exit path, the backoff and (on Windows with the job helper) a real Job
Object start, and `test/local-app-start-status.test.ts` the `describe` field.
The first four include a file named like an UnlikeOtherAI program that must
not count. The signature checks are exercised with injected checkers;
the macOS requirement was checked by hand against installed apps (it accepts
the Developer ID-signed Nessie Executor app and rejects T3 Code's Developer ID
and a copied-out binary). A real Windows Authenticode check against an
UnlikeOtherAI-signed file is not part of the unit tests.

### Delayed session acknowledgements

The bridge retains an immutable acknowledgement of the exact selection admitted
for a call, separately from its short execution lease. A slow host start can
return that acknowledgement after the execution lease expires. This does not
extend permission to execute, read, or publish: the daemon and server still
require fresh matching publication authority. Missing preparation, changed owner,
connection or selection, and expired publication authority continue to withhold
the result. A delayed failure carries the same acknowledgement and its private
details are removed at the publication boundary. Previously withheld output is
not adopted or released by this change.
