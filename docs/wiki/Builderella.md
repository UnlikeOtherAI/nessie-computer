## Builderella in Dev

To use **Dev → Builderella**, connect Nessie Computer on the machine that runs the
Builderella controller. Sign in locally with `bella login` using pinned HTTPS.
The controller must listen on IPv4 loopback at the login's port. Allow Builderella
under **All installed apps** or name `bella` or `builderella` in the team's local
apps. Windows service-only connections do not inspect a person's login.

Only the owner of a private connection can open this dashboard. Choose the
Computer and sign in to that fleet with your own Builderella token. Changing
Computers closes the previous dashboard. The Computer checks its own login
only for local discovery. It never sends that login to Nessie. Each dashboard
request uses the person's Builderella permissions. Pausing the connection
withdraws the dashboard. A worker or a CLI connected to a remote controller
does not advertise a dashboard.
