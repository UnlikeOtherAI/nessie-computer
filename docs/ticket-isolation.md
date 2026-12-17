# Isolated ticket roots

This is a machine-only deployment contract. The existing coding session start runs Codex in
a Linux mount and PID namespace for a reviewed root with an `isolationId` UUID. The caller
must send a sealed ticket profile for that exact UUID, root name and reviewed configuration
digest. Stock roots cannot accept profiles. Windows, macOS, Claude, terminals, host-side
session review and personal account profiles cannot supply this boundary.

Use a dedicated, unprivileged, credential-free OS account for this Computer. Give it no
general command or terminal access, existing-session imports, personal profiles or other
host tools. Each Computer has exactly one isolated project and one root. Use a bound
pairing with current effect permits. Local unbound pairings cannot launch isolated work.
Close and interrupt discard pending execution before recovery. Only static Codex choices are supported. Do not
run other programs as this account. A same-account process outside the sandbox can read
the private recipient keys and process data. The OS account and runtime are trusted.
Configure a clean standalone clone whose final directory name is
the UUID. Keep every parent directory under trusted operator control. Use a dedicated
filesystem without nested mounts, sockets, hard links to other data, or other repositories.
The checkout is a live mount. A host process adding a hard link or socket after the
pre-launch walk would expose it inside. Keep every other host writer out of this checkout,
including processes running under the same account.
Linked worktrees require shared Git metadata and are refused. Review the root as usual.
Generate an X25519 key with `openssl genpkey -algorithm X25519` under umask 077.
Store the private PEM in the coding session state directory as `<isolationId>.pem`,
owned by the Computer user. Give the provisioning operator only its SPKI DER public
key in base64. Rotate the UUID and recipient key together.

Install /usr/bin/bwrap with unprivileged user namespaces, --bind-fd and --disable-userns.
The launch passes a verified directory descriptor. Before starting the provider, the
runtime rejects nested mounts, multiply linked files and special files in the checkout.
Provide an immutable, credential-free root filesystem at /var/lib/nessie/ticket-runtime
with /work, /proc, /dev, /tmp and /run mount points, /bin/sh, grep, mkdir, Git,
CA roots, /usr/bin/python3 with its standard library, /usr/bin/codex and the toolchain.
SSH needs /usr/bin/ssh, /usr/bin/nc with Unix socket support and pinned system host keys.
Disable swap or use encrypted swap and disable core dumps.

The private network namespace cannot reach host loopback or abstract Unix sockets.
Provision two operator-owned Unix stream sockets under /run/nessie/ticket-egress/<isolationId>/.
Each accepted stream must connect only to its fixed, independently verified destination.
Use forge.sock for the approved Git host on port 443 (22 for SSH), and model.sock for
api.openai.com on port 443. Keep sockets and parents outside the Computer user's write
authority. Never expose a general proxy or a management socket. The namespace mounts only
these sockets. The internal HTTPS CONNECT bridge routes by exact authority. SSH uses the
forge socket directly. Missing sockets or namespace support prevent launch. Additional
forge API hosts and package registries are unavailable.

Use an ordinary clone with exactly one origin, in HTTPS form ending in .git for a token or
git@host:owner/repo.git for SSH. Custom Git config, helpers, URL rewriting and includes
are refused. Check out the exact `nessie/<ticket>/<work>` branch before starting. The
launcher checks the symbolic ref inside the namespace before Codex receives access.
HOME, model and Git configuration are temporary. Interruptions that destroy
the provider process also discard its local history. Close that session before restarting.
Remote permissions must restrict the credential to this repository and the issued branch.
No local Git setting can establish those permissions. Treat the Git token (GH_TOKEN or
FJ_TOKEN), deploy key and model key as visible to all code inside the session, including
subprocesses reading /proc/1/environ and temporary authentication files. Use dedicated,
client-scoped, revocable model and writer credentials with short lifetimes and quota limits.
Revoke both at the issuer before retiring the profile.
