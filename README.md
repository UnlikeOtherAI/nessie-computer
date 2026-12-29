# Nessie Computer

Nessie Computer lets the agents in your Nessie team work on your own computer.
They can read the folders you share, run the programs you allow and use the
apps installed there. You decide what they can use, on the computer itself,
and you can pause them at any time.

It runs on Mac, Windows and Linux. On a Mac it lives in the menu bar; on
Windows, in the notification area beside the clock; on Linux, as a service you
control from the command line.

**Full guides:** [Nessie Computer guides](https://github.com/UnlikeOtherAI/nessie-computer/blob/main/docs/wiki/Home.md)

## Get started

1. **Install it** on the computer the agents should use. Download the latest
   package from [Releases](https://github.com/UnlikeOtherAI/nessie-computer/releases):

   | Computer | Download | Needs |
   |---|---|---|
   | Mac | [Download for Apple silicon](https://github.com/UnlikeOtherAI/nessie-computer/releases/latest/download/Nessie-Computer-macOS-Apple-Silicon.dmg) | Apple silicon (M1 or newer), macOS 15 or later |
   | Windows | [Download for Windows x64](https://github.com/UnlikeOtherAI/nessie-computer/releases/latest/download/Nessie-Computer-Windows-x64.msi) | Windows 10 or 11, 64-bit |
   | Linux | [Debian / Ubuntu (.deb)](https://github.com/UnlikeOtherAI/nessie-computer/releases/latest/download/Nessie-Computer-Linux-x64.deb) · [Fedora (.rpm)](https://github.com/UnlikeOtherAI/nessie-computer/releases/latest/download/Nessie-Computer-Linux-x64.rpm) | x86-64 |

   Every computer needs its own copy. [Install guide](https://github.com/UnlikeOtherAI/nessie-computer/blob/main/docs/wiki/Install-Nessie-Computer.md)

   On an Intel Mac running macOS Monterey 12 or later, use the [command line](CONTRIBUTING.md#intel-mac-command-line).

2. **Add a team.** Open Nessie Computer. It
   shows an 8-digit pairing code. In Nessie, open **Computers**, choose
   **Add a computer** and enter the code. Nessie shows this computer's name;
   choose **Connect**. [Step by step](https://github.com/UnlikeOtherAI/nessie-computer/blob/main/docs/wiki/Add-a-team.md)

3. **Check what the team can use.** Pick the team in the **Team** list at the top
   and open **Access**.

## What a new team can use

| | By default | You can |
|---|---|---|
| **Folders** | A *Nessie* folder in your home folder | Add or remove folders |
| **Programs** | Apps from UnlikeOtherAI, Claude Code, Codex and T3 Code | Allow more, block some, or allow none |
| **Other programs** | Agents ask first. You choose **Allow once**, **Always allow** or **Don't allow** | Answer on the computer |
| **Local apps** | Every app on this computer that agents can talk to (MCP servers) | Switch any off |
| **Claude Code and Codex** | Available if installed and signed in on this computer | Switch either off in **AI** |
| **Websites** | None | Add the sites the agents' browser may open |

Programs run under your account, so a program you allow can open any file you
can. Allow programs you trust. [How access works](https://github.com/UnlikeOtherAI/nessie-computer/blob/main/docs/wiki/What-agents-can-use.md)

If you allow T3 Code under **Programs** and **Local apps** (all installed apps,
or `t3-code` on your list), Nessie Computer can suggest the address of a running T3 Connect tunnel when
you connect T3 Code. It shares only the public hostname with your private
pairing. Pausing the computer or blocking T3 stops discovery. You still approve
the connection in T3 Code.

When a ticket session or its reviewer needs input, Nessie Computer can alert
the ticket agent without opening the Dev page. The signed alert names only
the ticket session Nessie asked it to watch. Commands, answers and reviewer
identities stay on the computer. The alert grants no permissions. If you pause
the computer, disable T3 Code in Local apps or deny T3 in Programs, alerts stop
as soon as the computer applies your change, even while Nessie is reconnecting.

For a T3 session you can control from Nessie on your phone, the model picker
shows the models and options available on the computer. You can change the
session's model, options such as reasoning effort, and access mode. Starring or
unstarring a model saves the change in T3 Code's settings on the computer.

If you allow **t3-code** in **Local apps**, an agent can also list sessions
and read recent messages on computers linked in T3 Code. Ask the agent to
include linked computers. It can tell you which ones it couldn't check.
Starting a thread or sending a message stays local to this computer.
[How session access works](docs/t3-code-mcp.md)

Open **Dev → Sessions** or **Computers → your computer → Sessions** in Nessie.
With the default settings, your private pairing lists local sessions while
T3 Code v2 is running. Open a session to read earlier messages, inspect work,
send instructions, answer requests or stop a run. You don't need a tunnel,
a separate sign-in or a grant for each session. The list contains titles and
activity. Opening a session requests its history from your computer.

Turn off **Show T3 sessions** to remove the list and stop local session access.
On Windows, use a connection from the Nessie Computer tray. The Windows service
runs under a separate account and cannot read your profile.

## Everyday tasks

- **Pause.** Choose **Pause** in the menu bar or notification-area menu. Agents
  start nothing new until you choose **Resume**, even after a restart.
  [Pausing](https://github.com/UnlikeOtherAI/nessie-computer/blob/main/docs/wiki/Pause-and-resume.md)
- **Windows command timeouts.** Update Nessie Computer if adding a team or
  loading a tab times out. Completed-command records from older versions recover
  automatically; team connections and permissions are kept. The Windows installer
  also retires proven stale process locks for active Windows accounts.
  [Troubleshooting](docs/wiki/Troubleshooting.md#windows-says-the-command-line-tool-did-not-answer-in-time)
- **Coding sessions.** Claude Code and Codex sessions stay available between tool calls.
  On Mac, sessions use the provider already signed in on the computer and report when the working folder is inaccessible.
  Nessie reads the model and thinking-effort choices from the signed-in CLI
  and applies the computer owner’s reviewed limits.
  A Windows app update or team-connection shutdown can interrupt them; history is kept.
  [Session recovery](docs/wiki/Troubleshooting.md#a-coding-session-stops-while-idle-on-windows)
  Agents pick the model and thinking effort from the ones you allow.
  [Model and thinking effort](docs/wiki/What-agents-can-use.md#model-and-thinking-effort)
- **Several teams.** Add each one. In the window, pick a team from the
  **Team** list, then change its access, documents and AI.
  [Several teams](https://github.com/UnlikeOtherAI/nessie-computer/blob/main/docs/wiki/Several-teams-on-one-computer.md)
- **Keep your documents on the computer.** Open **Documents**, turn on
  **Keep a copy of {team}'s documents on this computer** and pick a folder.
  Every document you can read in that team syncs both ways.
  Nessie Computer reads the saved sync status at startup, even if the folder is unavailable.
  [Documents](https://github.com/UnlikeOtherAI/nessie-computer/blob/main/docs/wiki/Documents.md)
- **Use your ChatGPT plan.** Open **AI**, choose **Add a ChatGPT plan** and sign
  in with ChatGPT. On Windows, the first plan connects the service to your team
  with a pairing code. Approve service access if Windows asks. Give each connection a name you recognise. The computer opens OpenAI’s personal-agent OAuth sign-in and sends requests
  to OpenAI itself, including when connected to hosted Nessie. A blocked
  sign-in shows a red message with the next step. Choose the connection’s model
  in Nessie under **Connected accounts** → **AI plans**. On a Mac, idle team
  connections briefly reconnect for sign-in. If the browser attempt expires,
  start sign-in again from **AI**; your name is kept.
  [AI](https://github.com/UnlikeOtherAI/nessie-computer/blob/main/docs/wiki/AI.md)
- **Update on a Mac.** Nessie Computer replaces its runtime after its work ends.
  Stale records from an ended runtime do not require restarting macOS.
  [Settings and updates](https://github.com/UnlikeOtherAI/nessie-computer/blob/main/docs/wiki/Settings-and-updates.md)
- **Disconnect a team.** Pick it in the **Team** list, open **Settings**, choose **Disconnect…**.
  [Disconnect or uninstall](https://github.com/UnlikeOtherAI/nessie-computer/blob/main/docs/wiki/Disconnect-or-uninstall.md)

## Command line

Everything the app does, the `nessie-computer` command does too, with the same
words. (`nessie-executor` is the same command under its older name.)

```sh
nessie-computer status                      # what each team is doing
nessie-computer add                         # add a team: get a code
nessie-computer pause                       # pause every team
nessie-computer resume --team "Sales · Acme"
nessie-computer access show --team "Sales · Acme"
nessie-computer access programs allow "npm *" --team "Sales · Acme"
nessie-computer requests list               # programs waiting for your answer
nessie-computer help access                 # help for any command
```

Add `--json` to any command for scripts. [Command line guide](https://github.com/UnlikeOtherAI/nessie-computer/blob/main/docs/wiki/Command-line.md)
· [Command reference](https://github.com/UnlikeOtherAI/nessie-computer/blob/main/docs/wiki/Command-reference.md)

## Help

- [Troubleshooting](https://github.com/UnlikeOtherAI/nessie-computer/blob/main/docs/wiki/Troubleshooting.md)
- [What leaves your computer](https://github.com/UnlikeOtherAI/nessie-computer/blob/main/docs/wiki/What-leaves-your-computer.md)
- [Report a problem](https://github.com/UnlikeOtherAI/nessie-computer/issues)
- [Security model](SECURITY.md) · [Build from source](CONTRIBUTING.md)

## Licence

[FSL-1.1-ALv2](LICENSE): fair source. You may use, inspect, change and share it
for permitted purposes, including internal commercial use; competing commercial
offerings are restricted. Each version becomes available under Apache 2.0 two
years after its release. Bundled third-party components keep their own licences.

Error and crash reporting uses the standard Sentry SDKs; see [configuration and verification](docs/error-reporting.md).

Nessie Computer checks its signed GitHub update feed. In **Settings → Software
updates**, review **Show release notes** before accepting an offered update.
It downloads, waits for current work and restarts; your teams and settings stay
on the computer. Fresh installations ask first. Existing automatic-update
preferences are preserved. See [Settings and updates](docs/wiki/Settings-and-updates.md)
for reminders and automatic installation. A published package becomes an offered
update only after its signed catalogue is published; the current stable rollout
limits are recorded in [automatic updates](docs/automatic-updates.md).

## Builderella in Dev

To use **Dev → Builderella**, connect Nessie Computer on the machine that runs the
Builderella controller. Sign in locally with `bella login` using pinned HTTPS.
Nessie Computer checks the login's port on loopback and on this machine's own
IPv4 and IPv6 addresses. A local name such as `builder.local` works even without
mDNS. If the port or certificate changes, sign in again. Allow Builderella
under **All installed apps** or name `bella` or `builderella` in the team's local
apps. Windows service-only connections do not inspect a person's login.

From **Dev → Builderella**, you can inspect fleet capacity and manage external
machine reservations (list, create, renew and release whole-machine or partial
capacity reservations). Each request authenticates directly with your own
Builderella token and permissions. [Builderella guide](docs/wiki/Builderella.md)

Only the owner of a private connection can open this dashboard. Choose the
Computer and sign in to that fleet with your own Builderella token. Changing
Computers closes the previous dashboard. The Computer checks its own login
only for local discovery. It never sends that login to Nessie. Each dashboard
request uses the person's Builderella permissions. Pausing the connection
withdraws the dashboard. A worker or a CLI connected to a remote controller
does not advertise a dashboard.
