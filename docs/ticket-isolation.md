# Isolated ticket roots

This is a machine-only deployment contract. The existing coding session start runs Codex in
a Linux mount and PID namespace for a reviewed root with an `isolationId` UUID. The caller
must send a sealed ticket profile for that exact UUID, root name and reviewed configuration
digest. Stock roots cannot accept profiles. Windows, macOS, Claude, terminals, host-side
session review and personal account profiles cannot supply this boundary.

Use a dedicated, unprivileged Computer account. Give it no general command or terminal
access for ticket agents. Configure a clean standalone clone whose final directory name is
the UUID. Keep every parent directory under trusted operator control. Use a dedicated
filesystem without nested mounts, sockets, hard links to other data, or other repositories.
Linked worktrees require shared Git metadata and are refused. Review the root as usual.
Generate an X25519 key with `openssl genpkey -algorithm X25519` under umask 077.
Store the private PEM in the coding session state directory as `<isolationId>.pem`,
owned by the Computer user. Give the provisioning operator only its SPKI DER public
key in base64. Rotate the UUID and recipient key together.

Install a trusted /usr/bin/bwrap with unprivileged user namespaces and --disable-userns.
Provide an immutable, credential-free root filesystem at /var/lib/nessie/ticket-runtime
with /work, /proc, /dev, /tmp and /run mount points, /bin/sh, grep, mkdir, Git,
CA roots, DNS, /usr/bin/codex and the required toolchain. SSH needs /usr/bin/ssh
and operator-pinned system host keys. Use a dedicated network with egress restricted to
the approved forge and model endpoints. Network access is shared. Hide host services,
including local proxies. Disable swap or use encrypted swap and disable core dumps.

Use an ordinary clone with exactly one origin, in HTTPS form ending in .git for a token or
git@host:owner/repo.git for SSH. Custom Git config, helpers, URL rewriting and includes
are refused. Check out the exact `nessie/<ticket>/<work>` branch before starting. The
launcher checks the symbolic ref inside the namespace before Codex receives access.
HOME, model and Git configuration are temporary. Interruptions that destroy
the provider process also discard its local history. Close that session before restarting.
Remote permissions must restrict the credential to this repository and the issued branch.
No local Git setting can establish those permissions. A process with a token can read it.
Only give this environment a dedicated, restricted model key and a short-lived writer credential.
Revoke both at the issuer before retiring the profile.
