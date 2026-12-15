# Error reporting

Nessie Computer reports CLI and daemon faults through Sentry Node and Windows
tray, service and helper faults through Sentry Rust. The macOS menu bar also
sends classified launcher and WebView faults. CLI reporting excludes product
analytics, process sessions and performance sampling.

Official release jobs supply NESSIE_COMPUTER_SENTRY_DSN from GitHub Secrets.
The Node runtime embeds that ingestion identifier during packaging; native
Windows builds use it at compilation, and the macOS bundle expands it into
NessieSentryDSN. Source runs may supply the same environment variable. The Node
and Rust applications also accept NESSIE_EXECUTOR_SENTRY_DSN as an explicit
override.
SENTRY_RELEASE identifies source runs; packaged Node reports use their exact
Computer version and source commit.

The Node and Rust reporters send allowlisted diagnostics such as error codes,
component and release. They exclude raw error messages, command arguments,
environment values, user and team identifiers, and credentials. Rust panic
stacks include allowlisted source paths and line numbers.
Privileged Sentry access/upload tokens must never be embedded in an app or
committed. A DSN is a public ingestion identifier and is extractable from a
distributed binary even when injected through Secrets.

The CLI reports unexpected command failures and fatal JavaScript errors, and
flushes for up to 1.5 seconds. Expected cancellations and usage errors stay
local. Rust reports panics and classified startup or runtime faults. The
macOS app also retains its native exception reporter.

SIGKILL, forced Windows termination, power loss and some OOM exits cannot run a
reporter. The Rust SDK does not install Crashpad for access violations or
segmentation faults. Installed native crash delivery and readable symbols must
be proved on the actual OS without a debugger before calling a release verified.

For source verification, run the focused public Turbo reporting gate and use the
real CLI's success and failure paths against a local collector. A collector
accepting a test envelope is not evidence that the production Sentry project,
release credentials, installed crash delivery or symbol uploads are configured.
