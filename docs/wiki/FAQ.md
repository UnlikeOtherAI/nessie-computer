# FAQ

**Can agents see everything on my computer?**
They can read the folders you share and use the programs, websites and local
apps you allow. A program you allow runs as you, so it can open anything you
can — allow programs you trust. See [What agents can use](What-agents-can-use.md).

**Can someone in Nessie change what my computer allows?**
No. Folders, programs, websites and local apps are set only on the computer.
Nessie decides *who* may send work here, never *what* the computer allows.

**Can anyone connect into my computer?**
No. The computer connects out to Nessie; nothing connects in.

**How do I stop everything right now?**
Choose **Pause** in the menu bar or notification-area menu. Work already
running finishes; to stop that too, quit Nessie Computer.

**Does it keep working when I close the window?**
Yes. Closing the window leaves Nessie Computer running in the menu bar or
notification area. **Quit** closes it. On Windows and on a Mac, if it closes
any other way (a crash, or an installer that closed it), it reopens by itself
in about a minute.

**Does it run when I'm logged out?**
On Linux, yes: a connected team runs at boot. On a Mac, it runs while you're
logged in. On Windows, teams the background service runs keep going; teams
connected under your account run while you're logged in. See
[Who runs your teams](Command-line.md#who-runs-your-teams).

**Can one computer work for several teams?**
Yes. Connect each team. Each has its own access, documents and AI. See
[Several teams on one computer](Several-teams-on-one-computer.md).

**Why does an agent wait for me before running something?**
Because that program isn't on the team's list. Answer the request, or add the
program. See [Programs](Programs.md#when-an-agent-asks-to-run-a-program).

**Can I use a company ChatGPT plan?**
Yes. Add as many ChatGPT plans as you have, personal or company. See
[AI](AI.md).

**Which documents does Documents sync?**
All the documents you can read in that team. You only choose the folder. See
[Documents](Documents.md).

**I sync documents for several teams. Do they get mixed up?**
No. Each team has its own subfolder (organisation, then team) inside the main
folder, and its own switch. See [Documents → Several teams](Documents.md#several-teams).

**What happened to "Nessie Executor"?**
It's the same software, now called Nessie Computer. The `nessie-executor`
command still works.

**Is it open source?**
It is fair source under [FSL-1.1-ALv2](https://github.com/UnlikeOtherAI/nessie-computer/blob/main/LICENSE):
you can read, change and share it for permitted purposes; each version becomes
Apache 2.0 two years after release.
