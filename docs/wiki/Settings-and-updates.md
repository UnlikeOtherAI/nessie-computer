# Settings and updates

**Settings** holds what applies to the whole computer, for every team.

| Setting | What it does | Default |
|---|---|---|
| **Open Nessie Computer when I log in** | Starts it when you sign in to the computer. On Windows and on a Mac it also reopens Nessie Computer about a minute after it closes while you're signed in, unless you chose **Quit**. On a Mac, macOS may tell you once that Nessie Computer added a background item; that is this check. | On |
| **Restart a team if it stops** | If a team's connection stops without you stopping it, Nessie Computer starts it again. A paused team stays paused. | On |
| **Notifications** | Lets Nessie Computer tell you when an agent asks to run a program or something needs you | Asked the first time it's needed |
| **Software updates** | See below | |
| **Help** | Version, **Open logs folder**, and where to find the command line | |

## Software updates

Settings shows the **Installed version** and whether a newer one is available.
A team shows **Connecting…** while it starts. On a Mac, it also shows
**Connecting…** if it loses contact with Nessie. When Nessie answers again,
the team returns to **Working**. If the update catalogue is
unreachable, the update helper checks again automatically.

- **Install updates automatically:** when on, updates install by themselves.
  They wait for agents' work to finish first. Your teams, access and sign-ins
  stay as they are. While an update waits, new work can't start for up to an
  hour. If work is still running after that, teams carry on and the update
  tries again about six hours later.
- When it's off, Nessie Computer tells you when an update is ready. Choose
  **Update to {version}** or **Remind me in 24 hours**.
- **Check for updates** checks now.

On a Mac, the idle updater watches for requests and changes to the installed
release. It can pick up **Check for updates** on its next three-second poll.

On a Mac, updates need Nessie Computer's background helper. If Settings shows
**Set up updates**, choose it and switch the helper on in System Settings.

If the window or Settings says **Allow Nessie Computer in System Settings to
finish updating**, macOS is waiting for you to allow the helper. Choose **Open
Login Items** and switch Nessie Computer on there; updates then finish by
themselves.

If the window or Settings says **Updates can't start:** followed by a reason,
macOS refused to register the update helper, so it isn't running yet. Nessie
Computer asks macOS again by itself: after 15 seconds, then less often, at
least every 15 minutes, for as long as it takes. **Try again** asks at once. If
macOS still refuses, Login Items opens: switch Nessie Computer on there.

If the window or Settings says **Updates are stuck — teams can't start**, the
helper isn't answering. Nessie Computer restarts it by itself, and again later
while it stays stuck: after 15 minutes, then less often, at least every four
hours. While the Mac is waiting for the helper to report the installed version,
Settings shows that it is waiting. The app retries a failed status read automatically.
A team that is already working can keep running during this check.
**Restart updates** asks the app to restart the helper now. Your teams, access and sign-ins stay
on the computer. When you install a newer Nessie Computer on a Mac, it restarts
the helper by itself, so the helper picks up the new version.

On a Mac, the helper swaps in the new version's runtime only once no other
Nessie app could start the old one. An older Nessie desktop app keeps it
waiting until you quit that app; the helper finishes by itself once you do.
An ended Nessie runtime's old local-app records no longer require restarting
macOS. The helper verifies that the runtime has ended and keeps its history
while replacing it. Your other Mac apps stay open.

If you installed with a package manager (such as `apt` or `dnf`), update with
that tool; Settings says so.

## On the command line

```sh
nessie-computer settings login on               # open Nessie Computer when I log in
nessie-computer settings auto-restart on
nessie-computer settings updates            # version and update status
nessie-computer settings updates check
nessie-computer settings updates automatic off
nessie-computer settings logs               # where the logs are
```

`login` and `auto-restart` change the same two switches as this tab. On Linux,
and on a Mac without the app, `auto-restart` sets each team's command-line
service instead.

### Read changes before updating

Open **Settings → Software updates** and choose **Update to…**, or use the
notification when a new version is available. **Show release notes** lists what
changed in Nessie Computer since your installed version. **Load more** reads
older releases; **Retry** tries a failed request again. Notes are written in English.

Choose **Update to…** in the dialog to download the update. Nessie Computer waits
for current work to finish, installs it and restarts. **Remind me in 24 hours**
keeps your current version. New installations ask first; you can enable
**Install updates automatically** in the same section. An existing saved choice
is kept when you upgrade.
