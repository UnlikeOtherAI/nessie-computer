use sentry::{
    integrations::panic::PanicIntegration,
    protocol::{Event, Exception, Frame, Level, Mechanism, Stacktrace},
    types::Dsn,
};
use std::{
    borrow::Cow,
    cell::Cell,
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const SEND_TIMEOUT: Duration = Duration::from_secs(2);
const DEDUPE_WINDOW: Duration = Duration::from_secs(300);
const RATE_WINDOW: Duration = Duration::from_secs(60);
const RATE_LIMIT: usize = 12;
const PANIC_RATE_LIMIT: usize = 4;
const MAX_KEYS: usize = 64;

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum Component {
    WindowsService,
    WindowsTray,
    NativeHelper,
    HypervBridge,
}

impl Component {
    fn name(self) -> &'static str {
        match self {
            Self::WindowsService => "executor-windows-service",
            Self::WindowsTray => "executor-windows-tray",
            Self::NativeHelper => "executor-native-helper",
            Self::HypervBridge => "executor-hyperv-bridge",
        }
    }
}

#[derive(Clone, Copy)]
struct Fault {
    component: Component,
    stage: &'static str,
    code: &'static str,
    os_code: Option<i32>,
}

type PanicSite = (&'static str, u64);

struct Limiter<K> {
    last_sent: HashMap<K, Instant>,
}

impl<K> Default for Limiter<K> {
    fn default() -> Self {
        Self {
            last_sent: HashMap::new(),
        }
    }
}

impl<K: Eq + std::hash::Hash> Limiter<K> {
    fn allow(&mut self, key: K, now: Instant, rate: usize) -> bool {
        self.last_sent
            .retain(|_, sent| now.duration_since(*sent) < DEDUPE_WINDOW);
        if self.last_sent.contains_key(&key)
            || self.last_sent.len() >= MAX_KEYS
            || self
                .last_sent
                .values()
                .filter(|sent| now.duration_since(**sent) < RATE_WINDOW)
                .count()
                >= rate
        {
            return false;
        }
        self.last_sent.insert(key, now);
        true
    }
}

thread_local! {
    // Capture and before_send run synchronously on the same thread. This is
    // the only source of fault fields; Sentry scopes and input events are untrusted.
    static PANIC_SITE: Cell<Option<PanicSite>> = const { Cell::new(None) };
    static FAULT: Cell<Option<Fault>> = const { Cell::new(None) };
}

fn dsn(runtime: Option<&str>, compiled: Option<&str>) -> Option<Dsn> {
    let dsn = runtime.or(compiled)?.trim();
    if !dsn.starts_with("https://") {
        return None;
    }
    let url = reqwest::Url::parse(dsn).ok()?;
    let authority = dsn
        .strip_prefix("https://")?
        .split(['/', '?', '#'])
        .next()?;
    if url.password().is_some() || authority.rsplit_once('@')?.0.contains(':') {
        return None;
    }
    let parsed: Dsn = dsn.parse().ok()?;
    parsed.secret_key().is_none().then_some(parsed)
}

/// A missing or invalid dedicated DSN leaves the SDK and its transport uninitialized.
pub fn init(component: Component, release: &'static str) -> Option<sentry::ClientInitGuard> {
    let runtime = std::env::var_os("NESSIE_EXECUTOR_SENTRY_DSN")
        .or_else(|| std::env::var_os("NESSIE_COMPUTER_SENTRY_DSN"));
    let dsn = dsn(
        runtime.as_deref().map(|value| value.to_str().unwrap_or("")),
        option_env!("NESSIE_EXECUTOR_SENTRY_DSN").or(option_env!("NESSIE_COMPUTER_SENTRY_DSN")),
    )?;
    // Own the HTTP policy so diagnostic traffic cannot be redirected to a
    // different origin or inherit TLS overrides from the ambient environment.
    let http = reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .timeout(Duration::from_secs(3))
        .build()
        .ok()?;
    let transport = move |options: &sentry::ClientOptions| -> Arc<dyn sentry::Transport> {
        let transport_options = sentry::TransportOptions::try_from_client_options(options)
            .expect("diagnostic transport requires a validated DSN");
        Arc::new(
            sentry::transports::ReqwestHttpTransportOptions::from(transport_options)
                .with_client(http.clone())
                .build(),
        )
    };
    let faults = Mutex::new(Limiter::default());
    let panics = Mutex::new(Limiter::default());
    let mut options = sentry::ClientOptions::new();
    options.dsn = Some(dsn);
    let guard = sentry::init(
        options
            .default_integrations(false)
            .send_default_pii(false)
            .shutdown_timeout(SEND_TIMEOUT)
            .max_breadcrumbs(0)
            .transport(transport)
            .before_send(move |event| {
                let panic = event
                    .exception
                    .values
                    .iter()
                    .any(|exception| exception.ty == "panic");
                let fault = if panic {
                    Some(Fault {
                        component,
                        stage: if std::thread::current().name() == Some("executor-recovery") {
                            "recovery_thread"
                        } else {
                            "panic"
                        },
                        code: "rust_panic",
                        os_code: None,
                    })
                } else {
                    FAULT.with(Cell::get)
                }?;
                let now = Instant::now();
                let (stack, site) = if panic {
                    let stack = allowlisted_stacktrace(&event);
                    let site = PANIC_SITE.with(Cell::get).or_else(|| {
                        let frame = stack.as_ref()?.frames.last()?;
                        Some((
                            source_file(frame.filename.as_deref()?, None)?,
                            frame.lineno?,
                        ))
                    });
                    if !panics.lock().ok()?.allow(site, now, PANIC_RATE_LIMIT) {
                        return None;
                    }
                    (stack, site)
                } else {
                    let key = (fault.component, fault.stage, fault.code);
                    if fault.component != component
                        || !faults.lock().ok()?.allow(key, now, RATE_LIMIT)
                    {
                        return None;
                    }
                    (None, None)
                };
                Some(allowlisted_event(event, release, fault, panic, stack, site))
            })
            .add_integration(PanicIntegration::new()),
    );
    let hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let site = info.location().and_then(|location| {
            Some((
                source_file(location.file(), Some(component))?,
                u64::from(location.line()),
            ))
        });
        PANIC_SITE.with(|slot| slot.set(site));
        hook(info);
        PANIC_SITE.with(|slot| slot.set(None));
    }));
    Some(guard)
}

fn allowlisted_event(
    event: Event<'static>,
    release: &'static str,
    fault: Fault,
    panic: bool,
    stack: Option<Stacktrace>,
    site: Option<PanicSite>,
) -> Event<'static> {
    let component = fault.component.name();
    let mut clean = Event {
        event_id: event.event_id,
        timestamp: event.timestamp,
        platform: "native".into(),
        release: Some(format!("{component}@{release}").into()),
        message: Some(fault.code.into()),
        level: if panic { Level::Fatal } else { Level::Error },
        fingerprint: Cow::Owned(vec![
            component.into(),
            fault.stage.into(),
            fault.code.into(),
        ]),
        ..Default::default()
    };
    clean.tags.insert("component".into(), component.into());
    clean.tags.insert("stage".into(), fault.stage.into());
    clean.tags.insert("fault_code".into(), fault.code.into());
    if let Some(code) = fault.os_code {
        clean.tags.insert("os_code".into(), code.to_string());
    }
    if panic {
        if let Some((file, line)) = site {
            clean
                .fingerprint
                .to_mut()
                .push(format!("{file}:{line}").into());
        }
        clean.exception = vec![Exception {
            ty: "RustPanic".into(),
            stacktrace: stack,
            mechanism: Some(Mechanism {
                ty: "panic".into(),
                handled: Some(false),
                ..Default::default()
            }),
            ..Default::default()
        }]
        .into();
    }
    clean
}

// Only files present in the executor source tree at build time can enter an event.
const SOURCES: &[&str] = include!(concat!(env!("OUT_DIR"), "/source-files.rs"));

fn source_file(file: &str, component: Option<Component>) -> Option<&'static str> {
    let file = file.replace('\\', "/");
    let manifest = env!("CARGO_MANIFEST_DIR").replace('\\', "/");
    let root = manifest.strip_suffix("/telemetry-rs")?;
    let file = file.strip_prefix("//?/").unwrap_or(&file);
    let root = root.strip_prefix("//?/").unwrap_or(root);
    let absolute_prefix = format!("{root}/");
    let relative = if let Some(path) = file.strip_prefix(&absolute_prefix) {
        format!("executor/{path}")
    } else if file.starts_with("src/") {
        let directory = match component? {
            Component::WindowsService => "service-windows",
            Component::WindowsTray => "tray-windows/src-tauri",
            Component::NativeHelper => "native",
            Component::HypervBridge => "hyperv-bridge",
        };
        format!("executor/{directory}/{file}")
    } else {
        file.to_owned()
    };
    SOURCES.iter().copied().find(|source| *source == relative)
}

fn allowlisted_stacktrace(event: &Event<'_>) -> Option<Stacktrace> {
    let stack = event
        .exception
        .values
        .iter()
        .find(|exception| exception.ty == "panic")?
        .stacktrace
        .as_ref()?;
    let frames: Vec<_> = stack
        .frames
        .iter()
        .filter_map(|frame| {
            let filename = [frame.abs_path.as_deref(), frame.filename.as_deref()]
                .into_iter()
                .flatten()
                .find_map(|path| source_file(path, None))?;
            Some(Frame {
                filename: Some(filename.into()),
                lineno: frame.lineno,
                in_app: Some(true),
                ..Default::default()
            })
        })
        .take(32)
        .collect();
    (!frames.is_empty()).then(|| Stacktrace {
        frames,
        ..Default::default()
    })
}

/// Stage and code are source constants. Never pass formatted errors, paths or output.
pub fn capture_fault(
    component: Component,
    stage: &'static str,
    fault_code: &'static str,
    os_code: Option<i32>,
) {
    if !sentry::Hub::current()
        .client()
        .is_some_and(|client| client.is_enabled())
    {
        return;
    }
    FAULT.with(|slot| {
        let previous = slot.replace(Some(Fault {
            component,
            stage,
            code: fault_code,
            os_code,
        }));
        sentry::capture_event(Event::default());
        slot.set(previous);
    });
}

/// Normal returns drain via the init guard. Explicit exit bypasses Rust destructors.
pub fn flush() {
    if let Some(client) = sentry::Hub::current().client() {
        client.flush(Some(SEND_TIMEOUT));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fault(code: &'static str) -> Fault {
        Fault {
            component: Component::NativeHelper,
            stage: "job_assign",
            code,
            os_code: Some(5),
        }
    }

    #[test]
    fn reconstructs_events_without_paths_usernames_or_secrets() {
        let dirty: Event<'static> = serde_json::from_value(serde_json::json!({
            "message": "C:\\Users\\alice\\source \\\\nas\\share /Users/alice /home/alice",
            "server_name": "private-hostname",
            "user": { "username": "alice", "id": "S-1-5-21-42" },
            "request": { "headers": { "Authorization": "Bearer private-token" } },
            "extra": { "argv": ["private-argv"], "env": "private-env", "stdout": "private-output" },
            "breadcrumbs": { "values": [{ "message": "private-stderr" }] },
            "exception": { "values": [{
                "type": "panic", "value": "private-panic",
                "stacktrace": { "frames": [
                    { "abs_path": "/home/alice/private.rs" },
                    { "filename": "C:\\Users\\alice\\job_run.rs", "lineno": 11 },
                    { "filename": "executor/native/src/job_run.rs", "lineno": 42, "function": "private-function" }
                ] }
            }] }
        }))
        .unwrap();
        let stack = allowlisted_stacktrace(&dirty);
        let site = Some(("executor/native/src/job_run.rs", 42));
        let clean = allowlisted_event(
            dirty,
            "1.2.3",
            fault("assignment_failed"),
            true,
            stack,
            site,
        );
        let serialized = serde_json::to_string(&clean).unwrap();
        for forbidden in [
            "alice", "nas", "share", "private", "Users", "S-1-5-21", "argv", "stdout", "stderr",
        ] {
            assert!(!serialized.contains(forbidden), "leaked {forbidden}");
        }
        assert_eq!(clean.tags["os_code"], "5");
        assert_eq!(clean.tags["stage"], "job_assign");
        let exception = &clean.exception.values[0];
        assert_eq!(exception.ty, "RustPanic");
        let frames = &exception.stacktrace.as_ref().unwrap().frames;
        assert_eq!(frames.len(), 1);
        assert_eq!(
            frames[0].filename.as_deref(),
            Some("executor/native/src/job_run.rs")
        );
        assert_eq!(frames[0].lineno, Some(42));
    }

    #[test]
    fn requires_a_valid_dedicated_https_opt_in() {
        let valid = "https://public@example.invalid/123";
        assert!(dsn(None, None).is_none());
        assert!(dsn(Some("not a dsn"), None).is_none());
        assert!(dsn(Some("http://public@example.invalid/123"), None).is_none());
        assert!(dsn(Some(""), Some(valid)).is_none());
        assert!(dsn(Some("https://public:secret@example.invalid/123"), None).is_none());
        assert!(dsn(Some("https://public:@example.invalid/123"), None).is_none());
        assert!(dsn(None, Some(valid)).is_some());
        assert!(dsn(Some(valid), None).is_some());
    }

    #[test]
    fn dedupes_codes_across_os_errors_and_bounds_new_faults() {
        let mut limiter = Limiter::default();
        let now = Instant::now();
        assert!(limiter.allow("first", now, RATE_LIMIT));
        assert!(!limiter.allow("first", now, RATE_LIMIT));
        for (index, code) in ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l"]
            .into_iter()
            .enumerate()
        {
            assert_eq!(limiter.allow(code, now, RATE_LIMIT), index < RATE_LIMIT - 1);
        }
        let mut panics = Limiter::default();
        assert!(panics.allow(
            Some(("executor/native/src/main.rs", 42)),
            now,
            PANIC_RATE_LIMIT
        ));
        assert!(panics.allow(
            Some(("executor/native/src/main.rs", 43)),
            now,
            PANIC_RATE_LIMIT
        ));
        assert!(!panics.allow(
            Some(("executor/native/src/main.rs", 42)),
            now,
            PANIC_RATE_LIMIT
        ));
        assert!(limiter.allow("later", now + RATE_WINDOW, RATE_LIMIT));
        assert!(!limiter.allow("first", now + RATE_WINDOW, RATE_LIMIT));
        assert!(limiter.allow("first", now + DEDUPE_WINDOW, RATE_LIMIT));
    }
}
