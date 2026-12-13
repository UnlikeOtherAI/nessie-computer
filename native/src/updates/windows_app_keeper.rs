//! Opens the Windows app again for each signed-in person who should have it
//! open (`nessie_windows_common::app_presence`). The app runs that person's
//! teams, so a closed app is a computer Nessie shows as offline.
use super::runtime::{runtime, system, PIN};
use crate::updates::host::root;
use nessie_executor_updater::storage::Store;
use nessie_windows_common::{
    app_presence::{self, Watch},
    install_handover::TRAY,
    session_launch::launch_app,
    update_admission::{known_folder, Maintenance},
    INSTALL_DIRECTORY_NAME,
};
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

/// How often the seats are read. A look starts nothing and writes nothing.
const LOOK: Duration = Duration::from_secs(10);

/// The Application event log source each attempt is written under.
const EVENT_SOURCE: &str = "Nessie Computer";
const LAUNCH_REFUSED: &str = "app_presence.launch_refused";

/// Whether an installer or an update holds the app closed. A fact that cannot
/// be read counts as held; the next look reads it again.
fn held() -> bool {
    app_presence::installer_running()
        || Maintenance::peek().map_or(true, |maintenance| maintenance.holds())
        || !root()
            .and_then(|root| Store::new(root).installation_enabled())
            .unwrap_or(false)
}

fn installed_app() -> Option<PathBuf> {
    known_folder(&windows_sys::Win32::UI::Shell::FOLDERID_ProgramFiles)
        .ok()
        .map(|folder| folder.join(INSTALL_DIRECTORY_NAME).join(TRAY))
}

fn look(watch: &mut Watch) {
    let Some(app) = installed_app() else { return };
    let observed: Vec<_> = app_presence::seats()
        .into_iter()
        .filter_map(|seat| app_presence::presence(&seat, &app).map(|presence| (seat, presence)))
        .collect();
    let due = watch.due(&observed, held(), Instant::now());
    if due.is_empty() {
        return;
    }
    // Verified only when there is an app to open: it hashes the installed release.
    let release = runtime();
    for seat in due {
        let outcome = match &release {
            // Read again: an installer may have started since this look began.
            Ok(_) if held() => return,
            Ok(release) => launch_app(&seat.1, seat.0, &release.runtime.root.join(TRAY), PIN)
                .map(|_| ())
                .map_err(|_| LAUNCH_REFUSED),
            Err(code) => Err(*code),
        };
        watch.attempted(&seat, Instant::now());
        report(seat.0, outcome);
    }
}

/// Runs for as long as the updater service does.
pub(in crate::updates) fn serve(stopped: Arc<AtomicBool>) {
    if system().is_err() {
        return;
    }
    let mut watch = Watch::default();
    let mut next = Instant::now();
    while !stopped.load(Ordering::Acquire) {
        if Instant::now() >= next {
            look(&mut watch);
            next = Instant::now() + LOOK;
        }
        std::thread::sleep(Duration::from_secs(1));
    }
}

/// `app_presence.opened session=1`, or `app_presence.not_opened session=1
/// reason=<code>`: a code and the session number, never an account or a path.
fn line(session: u32, outcome: Result<(), &'static str>) -> String {
    match outcome {
        Ok(()) => format!("app_presence.opened session={session}"),
        Err(code) => format!("app_presence.not_opened session={session} reason={code}"),
    }
}

/// One line per attempt in the Application event log. An event log that cannot
/// be written changes nothing: the app was opened or it was not.
fn report(session: u32, outcome: Result<(), &'static str>) {
    use std::{ffi::OsStr, os::windows::ffi::OsStrExt};
    use windows_sys::Win32::System::EventLog::{
        DeregisterEventSource, RegisterEventSourceW, ReportEventW, EVENTLOG_INFORMATION_TYPE,
        EVENTLOG_WARNING_TYPE,
    };
    let wide = |value: &str| OsStr::new(value).encode_wide().chain(Some(0)).collect::<Vec<u16>>();
    let kind = if outcome.is_ok() { EVENTLOG_INFORMATION_TYPE } else { EVENTLOG_WARNING_TYPE };
    let source = wide(EVENT_SOURCE);
    let text = wide(&line(session, outcome));
    let handle = unsafe { RegisterEventSourceW(std::ptr::null(), source.as_ptr()) };
    if handle.is_null() {
        return;
    }
    let strings = [text.as_ptr()];
    unsafe {
        ReportEventW(
            handle,
            kind,
            0,
            2,
            std::ptr::null_mut(),
            1,
            0,
            strings.as_ptr(),
            std::ptr::null(),
        );
        DeregisterEventSource(handle);
    }
}

#[cfg(test)]
mod tests {
    use super::{line, LAUNCH_REFUSED};

    #[test]
    fn an_attempt_is_reported_as_a_code_and_a_session_number() {
        assert_eq!(line(1, Ok(())), "app_presence.opened session=1");
        assert_eq!(
            line(3, Err(LAUNCH_REFUSED)),
            "app_presence.not_opened session=3 reason=app_presence.launch_refused",
        );
        assert_eq!(
            line(2, Err("update.installed_tray_unverified")),
            "app_presence.not_opened session=2 reason=update.installed_tray_unverified",
        );
    }
}
