# Reading T3 sessions across computers

Use the team's existing **t3-code** connection in **Local apps** on the
computer running T3 Code. Ask the agent to include linked computers and say
which ones it couldn't check. This is a tool interface. The **Show T3
sessions** list in Nessie remains local and contains no messages.

## List and read

1. Call `t3_list_sessions` with `{"environmentId":"all"}` to include this
   computer, its linked computers and delegated children. Pass a specific
   environment ID to check one computer. To filter, set `section` to `all`,
   `pinned`, `active`, `working`, `snoozed` or `settled`.
2. Use `t3_thread_list` with the same source options to filter by `project`
   (a project ID). Omit the project for all projects on the selected sources.
3. Check `complete` and `coverage`. Read `rows` from `t3_list_sessions` or
   `threads` from `t3_thread_list`. Both return a page object with
   `nextCursor`. A complete local sidebar snapshot includes its filtered
   `total` even when the page holds fewer rows. Partial snapshots and
   cross-computer lists omit counts.
   Pass the next cursor back as
   `cursor` on the same tool with the same filters until it is null.
4. Pass a row's `ref` unchanged as `threadId` to `t3_thread_show`, for example
   `{"threadId":"t3:workstation:mcp:example","messages":5}`. A plain ID
   selects the local CLI unless you supply an `environmentId`. If supplied
   alongside a reference it must match. A mismatch returns `invalid_arguments`.

Omitting `environmentId` preserves local selection. The session tool uses
the sidebar snapshot (up to 1,000 rows or 512 KiB). The thread tool uses
`t3 thread list` with a project ID or path (defaulting to the current
directory). These local lists omit subagents. Use an explicit environment ID or `"all"` to ask the
server for children and to continue beyond a partial sidebar snapshot.

**Compatibility.** The old `t3_thread_list` returned a bare array. That array
could exceed 100 KiB and cause the daemon to reject the entire result. Read
the `threads` field of each page now, even when using the default local
selection. A computer without the requested project contributes no matches.

Rows include the source `environmentId` and `label`, project, title, status,
`activityAt`, `kind` (`standalone` or `delegated`) and a stable reference
`t3:<environmentId>:<threadId>`. Keep the `#child` suffix on delegated
references. It distinguishes a failed child read even after a link disappears.
Native thread IDs may include colons. Delegated rows include the parent ID
when provided by T3 and the parent environment for cross-computer delegation.
The server supplies project IDs. Unfiltered lists look up names for the
first 100 projects per source. With a project filter the adapter follows
the catalog until it finds that ID or reaches the end, within the source's
time limit. The sidebar supplies project names.

## Coverage and continuation

Each coverage entry contains the environment ID, label and state. A
`partial` entry can include a `reason`.

| State | Meaning |
| --- | --- |
| `complete` | This source's matching list has been exhausted. |
| `partial` | More pages remain, or the snapshot, scan or history hit a limit. |
| `unreachable` | The source timed out, was offline or returned an unusable response. |
| `restricted` | T3 denied access or the requested link no longer exists. |
| `expired` | T3 reported an expired link or its expiry time has passed. |

Only a page with every source complete sets `complete: true`. Inaccessible
sources expose no counts, titles or messages. A null cursor can accompany
incomplete coverage. Retry unavailable computers separately. If T3 cannot
verify the source directory, the entire request fails.

Pages order matching rows by newest activity, then descending thread and
environment IDs. Set `limit` from 1 to 200 (default 50). Fewer rows can fit
once the adapter includes coverage and continuation data. A filtered page
can be empty while the adapter looks for a computer's first matching row.
If `coverageContinues` is true, further coverage entries follow on the next
page. Coverage follows computer IDs even when the directory changes order.
Keep the latest state for each ID. A previously reported computer appears
again if its state changes, including `restricted` after unlinking. Follow
every non-null cursor, including on empty pages. A computer that ran out
of time before it got a full slot keeps priority over earlier timeouts.
The adapter rotates these computers on subsequent pages. A fast failure
is `unreachable`. A computer that finishes or stalls for the first time
counts as progress even if it had no matches. After three consecutive
rounds without progress, the adapter ends the scan with a null cursor.
Computers still waiting for a full slot are `partial` with
`reason: "deadline"`. If the final page cannot fit all remaining
coverage, the overall reason is `coverage_limit`.
Retry those computers separately.

The cursor remembers emitted IDs by fingerprint. Each native thread or
project page must overlap at the exact saved offset. Before completing a
multi-page list, the adapter rechecks the thread count, first thread ID
and update time. For project filters it rechecks the first catalog page.
T3 Code v0.1.16 exposes live offsets without a snapshot or list revision.
For a live scan, **complete means no change was detected**. Compensating
changes between native pages can leave the same count, head and boundary
rows while moving a match past an offset.

The adapter retries a shifted thread scan once within its deadline. A
detected change leaves that computer `partial` with
`reason: "changed_during_scan"`, even if the retry returns matches. Start
a fresh list once activity settles. The adapter checks current links on
each page and skips further data requests to exhausted computers.

After reporting a removed computer as restricted, the adapter discards its
position. Opaque row fingerprints prevent duplicates if it gets linked
again. That scan stays incomplete. A fresh list verifies current coverage.
If link churn leaves more than two directories of undelivered coverage
or the continuation cannot fit even after trimming history, the adapter
ends with `complete: false`, `reason: "coverage_limit"` and a null cursor.
Retry with one environment ID or restart after the directory settles.

Continuations expire one hour after the first request. Changed filters,
expired or modified cursors return `invalid_arguments`. Ordinary cursors
contain their own encrypted positions. If the history cannot fit, a short
handle points to encrypted positions and fingerprints stored alongside
`~/.local/state/nessie-t3-reader/cursor.key` in an owner-private directory.
The adapter keeps up to 128 such files of up to 512 KiB each, pruning
expired and older files when writing another. A local SQLite writer lock
serializes pruning and publication across processes. The adapter prepares
the encrypted file and eviction plan first. It checks lock ownership and
permissions before opening the lock and rechecks page names under the lock.
If another writer published a page, the adapter releases the lock to
replan. Cancelling a pending write leaves the stored pages intact. The
lock stores no session data. The continuation files contain no messages,
titles or credentials.
An evicted handle returns `invalid_arguments`. A corrupt key or inaccessible
directory returns `t3_cursor_storage_unavailable`. Removing the key
invalidates existing cursors.

If the exact history exceeds 512 KiB, the page reports
`reason: "history_limit"` and affected sources stay `partial`. Continue
with `nextCursor` from the last ordering boundary. The adapter keeps the
latest 64 fingerprints per affected source at that boundary. If a previously
returned thread moves to an older position, it can reappear after this
limit. Deduplicate by `ref` when collecting such a long live list.

`t3_thread_show` returns the latest messages in chronological order
(`messages` from 1 to 100, default 10). Its `complete` flag applies to that
window. A short reply with older messages still available, dropped messages
or shortened text sets `truncated: true`. Shortened bodies end in
`… [truncated]`. Plain local reads retain safe thread state and the CLI's
redacted `error` field, including bounded `thread.linkedPullRequest` details
when available. Failed reads distinguish delegated children from
standalone threads. A stopped server or oversized response has its own error.

## Access and limits

The local adapter verifies the runtime's owner, files and process. Before
sending a bearer it requires that process to listen explicitly on
`127.0.0.1` and connects directly without proxies or redirects. It uses
a fresh one-minute `mcp-client` session limited to
`orchestration:read` at the local server's `/mcp` endpoint and requests
revocation on close. Each page and linked read checks `t3_environment_links`.
T3 forwards `t3_project_list`, `t3_thread_list` and `t3_thread_read` for the
selected environment using its own link credentials. A reachable link,
reference or cursor grants no access. A failed peer read never falls back
to a local thread. Start and send stay local and send rejects references.
They return compact receipts. Send preserves the CLI's `link` and optional
boolean `read` when present. If T3 exited successfully but its receipt
could not be parsed, the result includes `ok: true` and `receiptUnparsed: true`.
Check the thread before retrying to avoid duplicating a write.

The adapter checks up to three computers concurrently and allows 6.5 seconds
per source. It reads up to five native thread pages, or seven when a saved
boundary moved, plus a one-row head check. Within 25 seconds, the adapter
reserves 2.5 seconds for cursor publication and 2 seconds for cleanup.
Both ownership checks, session issuance and connection share a 13-second
setup deadline. Link discovery gets one second plus unused setup time,
up to 6.5 seconds. This leaves a full first source slot. Linked lists and
reads identify a failed setup stage as `verify`, `issue` or `connect`
without forwarding CLI output. The adapter limits
JSON text to both 10,000 UTF-16 code units and 10,000 UTF-8 bytes to leave
room for quoting in the 12,000-character worker presentation. The serialized
MCP result stays below 48 KiB within the 65,536-byte allowance.
A cancelled request closes its own HTTP connection
before another source can use its slot. Revocation can take up to 1.7 seconds.
The adapter waits at most 1.8 seconds for cleanup within the daemon's
two-second shutdown grace period. T3's one-minute expiry covers a failed revoke.

**Known worker limitation.** The Nessie worker scans serialized tool
output for secrets. A URL and an email address in separate fields or on
separate lines can make that scanner remove JSON punctuation. Even an
intact response within the size limit can then appear malformed in chat.
Treat that result as incomplete.
