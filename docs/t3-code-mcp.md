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
   `nextCursor`. There is no global total. Pass the next cursor back as
   `cursor` on the same tool with the same filters until it is null.
4. Pass a row's `ref` unchanged as `threadId` to `t3_thread_show`, for example
   `{"threadId":"t3:workstation:mcp:example","messages":5}`. A plain ID
   selects the local CLI unless you supply an `environmentId`. If supplied
   alongside a reference it must match. A mismatch returns `invalid_arguments`.

Omitting `environmentId` preserves local selection. The session tool uses
the sidebar snapshot (up to 1,000 rows or 512 KiB). The thread tool uses
`t3 thread list` with a project ID or path (defaulting to the current directory). These local
lists omit subagents. Use an explicit environment ID or `"all"` to ask the
server for children and to continue beyond a partial sidebar snapshot.

Rows include the source `environmentId` and `label`, project, title, status,
`activityAt`, `kind` (`standalone` or `delegated`) and a stable reference
`t3:<environmentId>:<threadId>`. Keep the `#child` suffix on delegated
references. It distinguishes a failed child read even after a link disappears.
Native thread IDs may include colons. Delegated rows include the parent ID
when provided by T3 and the parent environment for cross-computer delegation.
The server supplies project IDs. The adapter looks up names for the first
100 projects per source. The sidebar supplies project names.

## Coverage and continuation

Each coverage entry contains only the environment ID, label and state.

| State | Meaning |
| --- | --- |
| `complete` | This source's matching list has been exhausted. |
| `partial` | More matches or pages remain, or the local snapshot hit a limit. |
| `unreachable` | The source timed out, was offline or returned an unusable response. |
| `restricted` | T3 denied access or the requested link no longer exists. |
| `expired` | T3 reported an expired link or its expiry time has passed. |

Only a page with every source complete sets `complete: true`. Inaccessible
sources expose no counts, titles or messages. A null cursor can accompany
incomplete coverage. Retry unavailable computers separately. If T3 cannot
verify the source directory, the entire request fails.

Pages order matching rows by newest activity, then descending thread and
environment IDs. Set `limit` from 1 to 200 (default 12). The opaque cursor
remembers each source's last emitted boundary and checks for shifted offsets
on continuation. A returning source resumes behind its previous boundary.
Start a fresh list to pick up newer activity. This is a live list. A changed
filter or modified cursor returns `invalid_arguments`. Only an owner-private
encryption key in `~/.local/state/nessie-t3-reader/cursor.key` persists across
adapter restarts. Removing the key invalidates existing cursors.

`t3_thread_show` returns the latest messages in chronological order
(`messages` from 1 to 100, default 10). Its `complete` flag applies to that
window. Dropped messages or shortened text set `truncated: true`. Shortened
bodies end in `… [truncated]`. Failed reads return
`t3_delegated_child_read_unavailable` or `t3_thread_read_unavailable`.

## Access and limits

The local adapter verifies the runtime's owner, files, process and loopback
listener. It uses a fresh one-minute `mcp-client` session limited to
`orchestration:read` at the local server's `/mcp` endpoint and requests
revocation on close. Each page and linked read checks `t3_environment_links`.
T3 forwards `t3_project_list`, `t3_thread_list` and `t3_thread_read` for the
selected environment using its own link credentials. A reachable link,
reference or cursor grants no access. A failed peer read never falls back
to a local thread. Start and send stay local and send rejects references.

The adapter checks up to three computers concurrently, allows 6.5 seconds
and up to five thread pages per source, and reserves cleanup time within a
25-second call budget. It limits JSON text to both 10,000 UTF-16 code units
and 10,000 UTF-8 bytes to leave room for quoting in the 12,000-character
worker presentation. The serialized MCP result also stays within 48 KiB of
the 65,536-byte allowance. If metadata alone leaves too little space, select
one environment and retry.
