//! Root-only socket broker and a detached native installation worker.
use super::{channel::SOCKET, host::{self, Host}, unix_runtime};
use nessie_executor_updater::{coordinator::{Coordinator, Installer}, network::Network, protocol::Request, storage::Store};
use std::{fs, io::{BufRead, BufReader, Read, Write}, os::{fd::AsRawFd, unix::{fs::{FileTypeExt, MetadataExt, PermissionsExt},
    net::{UnixListener, UnixStream}, process::CommandExt}}, process::{Child, Command, Stdio},
    sync::{atomic::{AtomicUsize, Ordering}, Arc, Condvar, Mutex}, time::{Duration, Instant, SystemTime, UNIX_EPOCH}};

type WorkerWake = Arc<(Mutex<bool>, Condvar)>;

const ERROR: &str = "update.coordinator_unavailable";
fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}
fn spawn_worker() -> Result<Child, String> {
    let store = Store::new(host::root().map_err(str::to_owned)?);
    if !store.installation_enabled().map_err(str::to_owned)? { return Err("update.installation_removed".into()); }
    let lease = store.runner().map_err(str::to_owned)?;
    drop(lease);
    let image = unix_runtime::worker_image().map_err(str::to_owned)?;
    let mut command = Command::new(image);
    command.arg("update-worker").env_clear().env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
        .current_dir(host::root().map_err(str::to_owned)?)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    unsafe { command.pre_exec(|| if libc::setsid() < 0 { Err(std::io::Error::last_os_error()) } else { Ok(()) }); }
    command.spawn().map_err(|_| ERROR.into())
}
fn connection(stream: UnixStream, wake: &WorkerWake) -> Result<(), String> {
    let _ = super::unix_health::observe(&stream);
    #[cfg(target_os = "macos")]
    let _ = super::macos_applications::observe(&stream);
    stream.set_read_timeout(Some(Duration::from_secs(5))).map_err(|_| ERROR)?;
    stream.set_write_timeout(Some(Duration::from_secs(5))).map_err(|_| ERROR)?;
    let mut bytes = Vec::new();
    let mut reader = BufReader::new(stream.take(16_385));
    reader.read_until(b'\n', &mut bytes).map_err(|_| ERROR)?;
    if bytes.len() > 16_384 || !bytes.ends_with(b"\n") { return Err(ERROR.into()); }
    let response = (|| {
        #[cfg(target_os = "macos")]
        {
            let value: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| ERROR.to_owned())?;
            if value["operation"] == "application_wait" && value.as_object().is_some_and(|value| value.len() == 1) {
                return super::macos_applications::wait(reader.get_ref().get_ref()).map_err(str::to_owned);
            }
        }
        let request: Request = serde_json::from_slice(&bytes).map_err(|_| ERROR.to_owned())?;
        let mutating = !matches!(request, Request::Status);
        let store = Store::new(host::root().map_err(str::to_owned)?);
        let network = Network::default();
        let installer = Host;
        let outcome = Coordinator { store: &store, network: &network, installer: &installer }.control(request, now())
            .map(|value| serde_json::to_value(value).unwrap()).map_err(str::to_owned);
        if mutating && outcome.is_ok() {
            if let Ok(mut pending) = wake.0.lock() {
                *pending = true;
                wake.1.notify_one();
            }
        }
        outcome
    })();
    let response = response.unwrap_or_else(|code| serde_json::json!({"error":code}));
    let mut bytes = serde_json::to_vec(&response).map_err(|_| ERROR)?;
    bytes.push(b'\n');
    let mut stream = reader.into_inner().into_inner();
    stream.write_all(&bytes).map_err(|_| ERROR.into())
}

pub(super) fn run() -> Result<(), String> {
    unix_runtime::verify_worker().map_err(str::to_owned)?;
    let store = Store::new(host::root().map_err(str::to_owned)?);
    let _broker = store.broker().map_err(str::to_owned)?;
    // The recovered exclusive broker lease proves a prior endpoint is stale.
    // Keep every accepted transaction; replace only the dead process's socket.
    match fs::symlink_metadata(SOCKET) {
        Ok(entry) => {
            if !entry.file_type().is_socket() || entry.uid() != 0 { return Err(ERROR.into()); }
            fs::remove_file(SOCKET).map_err(|_| ERROR)?;
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {},
        Err(_) => return Err(ERROR.into()),
    }
    let listener = UnixListener::bind(SOCKET).map_err(|_| ERROR)?;
    fs::set_permissions(SOCKET, fs::Permissions::from_mode(0o666)).map_err(|_| ERROR)?;
    listener.set_nonblocking(true).map_err(|_| ERROR)?;
    let active = Arc::new(AtomicUsize::new(0));
    let wake: WorkerWake = Arc::new((Mutex::new(false), Condvar::new()));
    // Signature/hash verification and worker startup can take seconds. They
    // must not stop the listener accepting bounded local control requests.
    let supervisor_wake = Arc::clone(&wake);
    let supervisor = std::thread::spawn(move || supervise(supervisor_wake));
    loop {
        if supervisor.is_finished() {
            return supervisor.join().unwrap_or_else(|_| Err(ERROR.into()));
        }
        // Leave connections queued until a handler is available. Closing an
        // accepted socket here made overload look like a dead broker.
        if active.load(Ordering::Acquire) >= 16 {
            std::thread::sleep(Duration::from_millis(50));
            continue;
        }
        match listener.accept() {
            Ok((stream, _)) => {
                active.fetch_add(1, Ordering::AcqRel);
                let count = Arc::clone(&active);
                let conn_wake = Arc::clone(&wake);
                std::thread::spawn(move || { let _ = connection(stream, &conn_wake); count.fetch_sub(1, Ordering::AcqRel); });
            },
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                let mut fds = [libc::pollfd { fd: listener.as_raw_fd(), events: libc::POLLIN, revents: 0 }];
                let _ = unsafe { libc::poll(fds.as_mut_ptr(), 1, 1000) };
            },
            Err(_) => return Err(ERROR.into()),
        }
    }
}

fn supervise(wake: WorkerWake) -> Result<(), String> {
    let store = Store::new(host::root().map_err(str::to_owned)?);
    if store.installation_enabled().unwrap_or(false) {
        let started_at = now();
        let _ = store.mutate_journal(|journal| {
            if journal.check_failures == 0
                && journal.last_check_attempt_at.saturating_add(60_000) <= started_at
            {
                journal.check_requested_at = Some(started_at);
            }
            Ok(())
        });
    }
    let mut worker: Option<Child> = None;
    let mut last_worker_exit: Option<Instant> = None;
    let mut selection = super::unix_idle::Poll::default();
    let mut worker_poll = super::unix_idle::Poll::default();
    loop {
        let check_image = store.journal().map_err(str::to_owned)?.pending.is_none()
            && selection.due(super::unix_idle::selection());
        if check_image {
            let image = unix_runtime::worker_image().map_err(str::to_owned)?;
            if std::env::current_exe().map_err(|_| ERROR)? != image {
                // Exec only the verified protected image. The accepted worker
                // survives; service/socket ownership is reacquired.
                let error = Command::new(image).arg("update-service").env_clear()
                    .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin").current_dir("/").exec();
                return Err(error.to_string());
            }
        }
        if worker.as_mut().is_some_and(|child| child.try_wait().ok().flatten().is_some()) {
            worker = None;
            last_worker_exit = Some(Instant::now());
            super::unix_idle::sync_worker(&mut worker_poll, &store);
        }
        let woken = wake.0.lock().map(|mut pending| std::mem::take(&mut *pending)).unwrap_or(false);
        if worker.is_none() && store.installation_enabled().unwrap_or(false) {
            let due = woken
                || (last_worker_exit.is_none_or(|at| at.elapsed() >= Duration::from_secs(15))
                    && super::unix_idle::worker_due(&mut worker_poll, &store, now()).unwrap_or(true));
            if due {
                worker = spawn_worker().ok();
                if worker.is_some() {
                    last_worker_exit = None;
                } else {
                    last_worker_exit = Some(Instant::now());
                }
            }
        }
        let wait_for = if worker.is_some() { Duration::from_secs(1) } else { Duration::from_secs(5) };
        if let Ok(guard) = wake.0.lock() {
            if !*guard {
                let _ = wake.1.wait_timeout(guard, wait_for);
            }
        } else {
            std::thread::sleep(wait_for);
        }
    }
}

pub(super) fn worker() -> Result<(), String> {
    unix_runtime::verify_worker().map_err(str::to_owned)?;
    let store = Store::new(host::root().map_err(str::to_owned)?);
    let _runner = store.runner().map_err(str::to_owned)?;
    if !store.installation_enabled().map_err(str::to_owned)? { return Ok(()); }
    let network = Network::default();
    let installer = Host;
    let coordinator = Coordinator { store: &store, network: &network, installer: &installer };
    let mut idle = super::unix_idle::Poll::default();
    loop {
        if !store.installation_enabled().map_err(str::to_owned)? { return Ok(()); }
        if !super::unix_idle::worker_due(&mut idle, &store, now()).map_err(str::to_owned)? {
            return Ok(());
        }
        match super::unix_legacy::bootstrap() {
            Ok(true) => {
                store.mutate_journal(|journal| {
                    if journal.check_code.as_deref() == Some("update.bootstrap_required") { journal.check_code = None; }
                    Ok(())
                }).map_err(str::to_owned)?;
            },
            result => {
                let code = result.err().unwrap_or("update.bootstrap_required");
                store.mutate_journal(|journal| { journal.check_code = Some(code.into()); Ok(()) }).map_err(str::to_owned)?;
                return Ok(());
            },
        }
        coordinator.tick(now()).map_err(str::to_owned)?;
        let pending = store.journal().map_err(str::to_owned)?.pending.is_some();
        if !pending
            && installer.installed().map_err(str::to_owned)?.source_commit != env!("NESSIE_EXECUTOR_SOURCE_COMMIT")
            && std::env::current_exe().ok().as_deref() != unix_runtime::worker_image().ok().as_deref() {
            return Ok(());
        }
        if pending {
            std::thread::sleep(Duration::from_secs(3));
        }
    }
}
