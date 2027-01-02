# Computer readings and conversations

The paired computer reports real host readings and locally discovered provider
accounts. Nessie's Computers dashboard owns their display; its sidebar opens
each computer and its individual sessions. Older installed executors report no
readings until upgraded through the normal signed package workflow.

## Measurement and quota sources

The [provider quota catalogue](provider-quotas.md) lists all supported T3 readers,
additional SysMon sources, local configuration, identity rules and hard bounds.

The executor keeps a timestamped rolling minute locally, sampling every three
seconds without sending that history to Nessie. An entitled person opening the
computer monitor renews one aggregate 15-second viewing request. A database
notification wakes the computer's existing authenticated doorbell immediately;
without a doorbell, the next normal heartbeat discovers the request.

The signed heartbeat opts in with `monitorVersion: 1` and receives a bounded
`monitorRequest` deadline. The first requested upload uses the already sampled
minute, followed by snapshots every five seconds while demand remains live.
Renewals do not restart sampling or create another stream. Without a request,
heartbeats keep their normal 20-second presence cadence and omit statistics.
The executor bounds deadlines locally and clears demand on connection failure.
Closing, covering or hiding the browser monitor stops renewals; no explicit
disconnect message is needed for an abandoned view to expire.

Nessie discards unsolicited or expired monitor uploads before encrypting or
storing them, including reports from older installed executors. Older heartbeat
clients keep their original response shape. Deploy the API/migration before the
new executor packages; old servers do not accept the new signed opt-in field.
An executor that started less than a minute ago sends only readings it has
actually collected. Sleep and failed counters never produce fabricated points.

The daemon samples host CPU deltas, available RAM, home-volume capacity, uptime,
top process names/usage and available GPU counters independently of heartbeats.
Missing counters remain null. The history contains actual timestamps over the
last minute; there is no generated series. Process arguments are never reported.

Installed provider CLIs use the current configured user environment, including
CODEX_HOME and CLAUDE_CONFIG_DIR. We do not search unrelated users' profiles or
copy credentials. Codex account/read and account/rateLimits/read return account,
plan and quota windows. Claude's stream-JSON initialize and get_usage control
requests return account and quota data, with skip_behaviors enabled and no user
prompt. Probes run at most once per minute while somebody is watching,
independently from host sampling and heartbeat delivery.
The existing local coding-session discovery switch also disables account probes.

Host metadata includes hostname, first external IPv4, logical core count and
POSIX load where available. NVIDIA memory sums all readable cards while GPU
utilization uses the busiest card; missing counters remain null. These optional
fields keep older collectors readable. Never infer GPU usage from an allocation.
Linux Intel hardware can report utilization through measured RC6 idle-counter
deltas when a direct busy counter is absent. Counter resets remain unknown.

### Account identity and additional SysMon sources

Claude and Codex follow T3 Code's read-only control requests:
[Claude](https://github.com/pingdotgg/t3code/blob/main/apps/server/src/provider/claudeUsageLimits.ts),
[Codex](https://github.com/pingdotgg/t3code/blob/main/apps/server/src/provider/codexUsageLimits.ts).
Codex's workspace is the rate-limit response's `accountId`. Claude's is
`oauthAccount.organizationUuid` in the CLI-owned `.claude.json`, respecting
`CLAUDE_CONFIG_DIR`. Only that metadata field is projected from the bounded file;
no raw file, credentials or provider workspace identifier travels. Domain-separated
SHA-256 keys allow client-side pooling by provider/account/workspace. Missing
identity never means all accounts of a provider are the same account. Claude's
spend amounts are compared only with matching currency and decimal scale.

Kimi reads an existing local coding OAuth credential, configured official API key
or native configuration, then GETs only `https://api.kimi.com/coding/v1/usages`.
It never refreshes or writes credentials. Expired/unauthorized credentials remain
signed out. Native weekly `usage` is authoritative; detailed windows and legacy
short-window readings retain the stricter limit. Missing values never become
zero usage. An opaque subject or credential fingerprint supports deduplication
when no email is reported; rotating an unidentified credential can therefore
produce a separate account, rather than an unsafe guessed merge.

Grok uses an existing SysMon installation's authenticated read-only `get_accounts`
MCP call at the fixed local `127.0.0.1:7738/mcp` endpoint. Only Grok's derived
windows are projected; no cookies, browser profile, token or other SysMon machine
rows travel. SysMon owns browser sign-in. Without its local token there is no
fabricated Grok card. SysMon currently reports no stable Grok account identity,
so separate unknown installations cannot be safely merged. Kimi/Grok parsing
follows [SysMon](https://github.com/rafiki270/SysMon)'s native sources.

Provider HTTP reads have an eight-second deadline, a 256 KiB body bound and no
redirects. Kimi uses the pinned public transport; SysMon admits only its literal
loopback endpoint. Local credential/metadata reads have explicit size bounds.

GitHub CI is read through the selected team's GitHub app in Nessie. Computer
monitoring never invokes the GitHub CLI or collects repository names, pull request
titles or check results. The optional legacy CI wire field remains readable so
older installed computers can send their otherwise valid monitor snapshots;
Nessie discards that field and never renders it as CI data.

Remaining percentages come from provider utilization or remaining-percent fields;
missing, unsupported and signed-out states never become a guessed allowance.
Duration distinguishes Codex session/weekly/monthly windows; model-specific and
Claude extra-usage windows remain separate. Provider credentials and raw responses
never leave the process. Only the paired owner may see personal account summaries
in Nessie; ordinary computer access does not disclose them.

## Discovery and observation

Native session summaries use the fixed 'existing' root category. A provider's
working-directory name is display metadata, not a reviewed workspace-root
identifier: uppercase, spaces, Unicode and long folder names must never reject
an inventory page or hide managed sessions beside them. The category survives
prose redaction unchanged; folder names do not become authority or new grants.

Claude saved project transcripts join the active registry, including retained
old and empty files. Ambiguous transcript paths refuse detail selection. The
shared summary facade remains bounded; the separately admitted
[Claude source adapter](native-claude-history.md) adds full supported inventory
and finite history paging with explicit completeness and current binding limits.
Codex pages its native state-backed
thread list without resuming threads. Stable identities include provider profile
and native ID. Discovery does not imply a thread is running: unknown stays unknown.
The full inventory travels in stable 32-row batches. Only a completed batch can
close an absent open session; retries and late batches cannot overwrite newer ones.
A provider discovery failure leaves its batch incomplete, preserving previously
reported work until a successful inventory reconciles it.

On viewer demand, the executor projects at most 200 recent messages from a bounded
native transcript tail, including text, reasoning summaries and tool calls/results.
It confines files to the discovered provider history root, checks native IDs and
ownership where supported, and handles Windows long-path prefixes without widening
that root. Transcripts pass through the existing secret/path projection. Managed
history reads the projected log independently; it never advances the agent cursor
or starts a host. When a managed session host reopens its transcript after an
interruption, it removes any unfinished final line and resumes after the last
complete event. Native history remains on the computer. Conversation writers explicitly negotiate conversationVersion=1 before the API
offers human actions; older strict relays keep the original requests-only response.
Browser conversation reads opt in with view?conversation=1 and include the
receiving executor label; original view reads retain their strict screen-only
contract. Deploy the API before new executor packages.
The API holds encrypted
conversation snapshots for the existing 30-second viewer-demand lifetime.

Only the verified built-in bridge's daemon-only session_conversation response has
a separate 1 MiB transport budget. Ordinary MCP command results retain their
existing maximum and command-journal contract.

## Human input

The paired owner can send to a managed coding session, request an interrupt, or
answer what the session waits on — an approval, a question or a secret — as
[live coding sessions](live-coding-sessions.md) describes.
Native Codex supports Queue only when its experimental queue is advertised.
Native Claude supports Push only with the existing explicitly enabled channel.
Saved history without an active input capability remains readable. No operation
silently resumes or takes ownership of the original client. Shared viewers receive
no control authority. Raw terminal viewing remains read-only.

The server admits input inside the selected team against fresh session capabilities,
captures stable human-authority references, encrypts pending text and rechecks live
standing before dispatch. Requests expire after 60 seconds. UUIDs bind the same
request across network retries; local delivery journals prevent duplicate provider
writes and preserve unknown outcomes without replaying them. An unexpected
exception after native dispatch stays unknown; only definite refusals report
failure. Expiry without confirmation is not proof of non-delivery. The API clears text
on a receipt/expiry and retains reconciliation metadata for at most one day while
the daemon connects. Native queue/channel acceptance is not consumption. All local
permission, reviewed-configuration and personal-custody checks still apply.

## Checks

Use pnpm exec turbo run test:computer-data from Nessie with an isolated DATABASE_URL.
For the public checkout use pnpm exec turbo run //#test:computer-data
--root-turbo-json=scripts/turbo.public.json. The ordinary public suite also includes
these tests. Browser checks stay local and headless in Nessie's test:e2e:dev.

Reference behavior: pingdotgg/t3code at 6577c6b6185167c0e502fa01f9e8e8f2dee6ff25
(MIT, T3 Tools Inc.); see the third-party notice. This does not bundle the T3 app.

### Dev machine checks

A Dev capacity check takes a short lease on the existing signed monitor
heartbeat. When the server advertises support, the Computer can send the
number of active T3 runs and availability of a fixed set of executables. The
count comes from the running user's local T3 projection and includes active
child threads. It sends no T3 titles, project paths, executable paths, process
arguments or credentials in these fields. A stopped, inaccessible or unfamiliar
local T3 projection leaves the count unknown. Each reading has its own capture
time.

### Account choice for ticket work

During a Dev capacity check a signed-in Computer can read cached T3 limits
with `t3 usage limits`. This runs only on a current connection that supports
the field, with T3 and the command allowed locally and existing sessions
enabled. It does not spend reset credits or change the active sign-in.
Pausing the connection, disabling T3 or ending the monitoring lease stops
reporting. A Windows service without the signed-in user's desktop skips it.

The signed Dev sample contains a lookup key for the local provider instance,
a comparison group valid for that sample, the lowest remaining percentage
across its general windows and the observation and expiry times. Names, email
addresses, plan labels, remote accounts and reset credits stay on the Computer.
The reading expires at the first reset or after five minutes, whichever comes
first. A window without a reset still expires after five minutes. When a plan
has rolling windows, extra credits and model-specific limits do not count
towards its general allowance. Nessie compares only matching plans with the
same known window durations. An older Nessie server continues to receive the
ordinary monitor sample.

### Token usage of ticket sessions

Nessie can ask a paired computer what the T3 threads linked to its tickets have
used. The heartbeat response names at most four threads of one T3 environment.
The computer reads only those threads from the local T3 app and answers in its
next signed heartbeat. For each named thread it may also list up to 50 newest
app-owned delegated child thread references (and linked remote environment IDs)
discovered inside that thread so Nessie can authorize and request them on later
heartbeats. It does not answer while paused, or when T3 Code or its thread
commands are switched off.

Each finished run carries the canonical T3 provider driver slug (never a user
instance label) and T3's own counters for input, cache reads, cache writes and
output, with native subagents and compaction counted apart. Input includes the
cache counters. A counter the provider did not report is null, never zero, and a
run whose work is only partly reported says so. No text, title, path, account or
balance is sent. When T3 returns only recent runs, Nessie Computer can recover
older counters from the same installation’s read-only SQLite projection. It
checks the session and latest finished run against the authenticated response
before reading up to 32 runs per request, within the 100-run report limit.
A run listed without its attempts can be filled in place, even on a full
report, when its ID, number and status still match. Repeated requests page
backwards and Nessie counts a run only once.
Deleted history, an unavailable projection, oversized runs or a session
with no recent finished run can leave gaps. A full report leaves no room for
additional runs. No transcript or command history is read from SQLite.
