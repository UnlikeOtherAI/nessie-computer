# What agents can use

The **Access** tab decides what a team's agents may use on this computer. Each
team has its own access: pick the team from the **Team** list at the top of
the tab first.

Access has five parts:

| Part | What it means | New team gets |
|---|---|---|
| [Folders](#folders) | Folders agents can read, and prepare changes to | The *Nessie* folder |
| [Programs](Programs.md) | Programs agents can start | Apps from UnlikeOtherAI, Claude Code, Codex, T3 Code |
| [Websites](#websites) | Sites the agents' own browser may open | None |
| [Local apps](#local-apps) | Apps on this computer agents can talk to (MCP servers) | All of them |
| [Coding assistants](#coding-assistants) | Your existing Claude Code and Codex conversations | As set when you connected |

Changes take effect straight away. Agents already working keep going under the
new rules; nothing restarts.

## The one thing to know

**Programs run as you.** A program an agent starts runs under your account on
this computer, with your access. A program you allow can open any file you can
open, not only the shared folders. The folder list limits what agents read
*directly*; the program list limits what they can *run*. Allow programs you
trust, and let agents ask for the rest.

## Folders

Agents can read the files in these folders and prepare changes to them. A
change to a real file is shown to you for approval first.

- **Add folder…** opens the folder picker. The folder is shared with the
  selected team only.
- **Remove** stops sharing a folder. The folder and its files stay where they are.
- Each row shows the name agents use for the folder (for example `nessie` or
  `projects`), so you can recognise it in an agent's message.

Agents' own browser, sandboxed commands and Codex sessions work with exactly
one folder. With two or more, those refuse to start until you remove the
extras. Reading files, terminals and local apps keep working.

Folders are not the same as [Documents](Documents.md). Folders are your files,
shared with agents. Documents is a copy of your team's Nessie documents kept on
this computer.

## Websites

Agents have their own browser, separate from yours, which opens only the sites
you list here.

- **Add website…** and enter an address starting with `https://`, for example
  `https://github.com`. The whole site is allowed.
- **Remove** takes a site off the list.

If the agents' browser isn't set up on this computer yet, the list is kept and
used once it is.

## Local apps

Local apps are programs on this computer that agents can talk to directly, such
as Kelpie. (Developers call them MCP servers.) Nessie Computer finds the ones
that are installed, including those set up for Claude Code and Codex on this
computer, and lets agents use all of them.

On Mac, Nessie Computer can find the T3 Code launcher in `~/.t3/bin` even
when you start Nessie Computer from the menu bar.

When **t3-code** is on, agents can list sessions and read recent messages.
Ask for linked computers to include sessions on other computers that T3 Code
can reach. Each read needs current access through T3 Code. Agents can tell you
which computers they couldn't check. They can start threads and send messages
only on this computer. The **Show T3 sessions** switch controls your separate
session list in Nessie. That list, and the T3 Connect address Nessie Computer
suggests, also need **t3-code** on: switch it off, or take it off a team's list
of apps, and both stop. On Windows, run T3 Code without administrator rights;
Nessie Computer can't confirm who owns an elevated T3 Code and skips it.

Each app has a switch. Switch one off and agents stop using it; install a new
one and it appears, switched on. The details of how an app starts stay on this
computer; Nessie only learns its name. An app that keeps failing to start is
tried again less and less often, up to every 30 minutes (see
[Troubleshooting](Troubleshooting.md)).

## Coding assistants

Under **For developers**:

- **Let agents read and message your Claude Code and Codex conversations.** When
  on, agents in this team can read the Claude Code and Codex conversations
  running on this computer and send them messages. Turning it off leaves those
  conversations running.
- **Set up Claude Code to receive messages from Nessie** shows the two steps to
  run Claude Code so Nessie can message it. Claude Code still asks for your
  permission as usual.

### Coding sessions on Mac

When a ticket starts a new session, Claude Code or Codex uses its own sign-in on
your Mac. If the session reports a sign-in error, open that provider on the Mac
and check its account. If Nessie Computer cannot enter the folder, check that
the folder is available and that the app has access in **System Settings →
Privacy & Security → Files and Folders**.

### Model and thinking effort

When an agent starts Claude Code or Codex for work, such as a ticket, it can
pick the model and the thinking effort. It picks only from what this team's
coding-session settings allow: `codingSessions.agents.claude` and
`codingSessions.agents.codex`, saved with `configure` (see the
[Command reference](Command-reference.md#plumbing)).

- `model` is the model a session uses when the agent picks none.
- `models` lists further models the agent may pick. Leave it out, or empty, to
  allow only `model` under the existing choice rules. `model` and `models`
  together name at most 16 models.
- Set `discoverModels: true` and leave `models` out to let the agent choose
  from the signed-in CLI’s current model list. The list is discovered either
  way, and the computer marks which advertised choices the team may launch.
- `efforts` lists the efforts the agent may pick: `low`, `medium`, `high`,
  `xhigh` or `max` for Claude Code, and `minimal`, `low`, `medium`, `high` or
  `xhigh` for Codex. Leave it out to allow `low`, `medium` and `high`. An empty
  list allows no choice, so the program uses its own default.
- If your own `args` already pass `--model` or `--effort`, that setting is
  fixed and agents can't change it.

Open **Dev → Computers → New session** to see the same model choices when the
computer reports them. Nessie Computer checks the list again before starting
work. A CLI may serve a cached list or require additional account access when
a turn begins. A failed or missing catalog leaves availability unknown.

To use several existing sign-ins for the same coding agent, set its optional
`accountProfiles` to an ordered list of up to four absolute CLI profile
directories in the same local `configure` file. Use already signed-in Codex
homes or Claude configuration directories. Saving this setting changes the
configuration digest the owner reviews. Computers with no list keep their
configured sign-in.

At start, the computer checks which profiles offer the requested model and
effort. It compares fresh provider-reported remaining percentages when the
plan and allowance windows match for the same confirmed model and effort.
A CLI default that the launch leaves to the profile or project yields an unknown comparison.
A profile must have at least as much left
in every window to win. Ties and unknown comparisons use the first eligible
profile in the owner's order. The session keeps its chosen profile on
follow-ups and resume. A missing quota reading leaves the comparison unknown.
Connections the provider explicitly blocks are excluded. The computer checks
the account in the coding process before forwarding work. If it cannot verify
the original login, it stops the send. When enabling profiles for an older
session, include the original profile directory. If the session predates
account verification, restore the original reviewed configuration to continue
it, or start a new session with the reviewed profiles. Paths, account names
and balances stay local.

## Who decides what

| Decided on this computer (Nessie Computer) | Decided in Nessie |
|---|---|
| Folders, programs, websites, local apps, coding assistants | Which agents, people and projects may send work here |
| Pause and resume | Turning the computer off in Nessie, sharing it |

Nessie can't widen what you allow here. See
the computer's page in Nessie.
