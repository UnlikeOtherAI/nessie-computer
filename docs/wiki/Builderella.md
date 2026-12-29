## Builderella in Dev

To use **Dev → Builderella**, connect Nessie Computer on the machine that runs the
Builderella controller. Sign in locally with `bella login` using pinned HTTPS.
Nessie Computer checks the login's port on loopback and on this machine's own
IPv4 and IPv6 addresses. A local name such as `builder.local` works even without
mDNS. If the port or certificate changes, sign in again. Allow Builderella
under **All installed apps** or name `bella` or `builderella` in the team's local
apps. Windows service-only connections do not inspect a person's login.

Only the owner of a private connection can open this dashboard. Choose the
Computer and sign in to that fleet with your own Builderella token. Changing
Computers closes the previous dashboard. The Computer checks its own login
only for local discovery. It never sends that login to Nessie. Each dashboard
request uses the person's Builderella permissions. Pausing the connection
withdraws the dashboard. A worker or a CLI connected to a remote controller
does not advertise a dashboard.

### External machine reservations

In **Dev → Builderella**, you can view baseline foreground reserves and active
external reservations across the fleet, and create, renew or release external
reservations on a machine (whole-machine, percentage share, or explicit CPU,
memory and scratch disk allocations).

The proxy forwards only the dashboard's closed set of reservation endpoints
(`GET /reservations`, `GET /reservations/{id}`,
`POST /machines/{id}/reservations`, `POST /reservations/{id}/renew`, and
`DELETE /reservations/{id}`). Every request still verifies your Builderella
token via `/whoami` against the connected fleet before forwarding, so
Builderella enforces your role and reservation ownership rules (creating
reservations requires developer or admin access; renewing or releasing requires
owning the reservation or being an admin).
