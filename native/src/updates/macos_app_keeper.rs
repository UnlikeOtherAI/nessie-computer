//! Opens the Mac app again when it closed without its person quitting it.
//!
//! A person's teams run inside the menu bar app, so a closed app is a computer
//! Nessie shows as offline. macOS opens the app only at login. A crash, an
//! install by hand or a script that quit it left it closed until the next
//! login, and a Mac that stays logged in for weeks stayed offline for weeks.
//!
//! While "Open Nessie Computer when I log in" is on, the app keeps a launch
//! agent of its own that runs this once a minute. It opens the app when it has
//! been missing for [`SETTLE`], unless an update holds the app closed or the
//! person logged in less than [`LOGIN_GRACE`] ago, when macOS is still opening
//! it itself. Quit removes the launch agent, so after a Quit this never runs.
//! Each run ends within a moment, so it never holds the files an update is
//! waiting to replace.
//!
//! The decision is plain arithmetic over seconds and is tested on any Mac. The
//! facts are read from the kernel, the login record and the update's state.
use super::{admission_unix, macos_bundle::APPLICATIONS};
use serde::{Deserialize, Serialize};
use std::{
    ffi::CStr,
    fs,
    io::Write,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{SystemTime, UNIX_EPOCH},
};

/// The one app this keeper opens. The copies nested in Nessie Desktop are
/// opened by that app, and only count here as the app already running.
const APPLICATION: &str = APPLICATIONS[0];

/// The app's own folder under the person's home.
const FOLDER: &str = "Library/Application Support/Nessie Executor";
/// What this keeper remembers between two runs, kept in that folder.
const MEMORY: &str = "app-keeper.json";

/// How long the app must be missing, with nothing holding it closed, before it
/// is opened.
const SETTLE: u64 = 60;
/// How long after a login the app is left to macOS, which opens it then.
/// Opening it a second time would show its window.
const LOGIN_GRACE: u64 = 600;
/// The wait after an attempt before the next one. It doubles up to the longest
/// wait, so an app that cannot stay open is not started every minute.
const RETRY_INITIAL: u64 = 60;
const RETRY_MAX: u64 = 900;

/// What is true of the app for the person logged in at this Mac.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Facts {
    running: bool,
    /// An update holds the app closed, or its state could not be read.
    held: bool,
    /// The person logged in less than [`LOGIN_GRACE`] ago.
    just_logged_in: bool,
}

/// What the keeper remembers between two runs, in seconds since 1970.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Seen {
    missing_since: Option<u64>,
    attempts: u32,
    attempted_at: Option<u64>,
}

fn wait(attempts: u32) -> u64 {
    RETRY_INITIAL
        .saturating_mul(1 << attempts.saturating_sub(1).min(8))
        .min(RETRY_MAX)
}

/// Whether the app is opened now. The settle period starts again when a hold
/// ends, so the app never opens between an update closing it and that update
/// replacing its files.
fn due(seen: &mut Seen, facts: Facts, now: u64) -> bool {
    if facts.running {
        // An app that stayed open for the longest wait starts over at the shortest.
        if seen.attempted_at.is_none_or(|at| now.saturating_sub(at) >= RETRY_MAX) {
            *seen = Seen::default();
        }
        seen.missing_since = None;
        return false;
    }
    if facts.held || facts.just_logged_in {
        seen.missing_since = None;
        return false;
    }
    let since = *seen.missing_since.get_or_insert(now);
    now.saturating_sub(since) >= SETTLE
        && seen
            .attempted_at
            .is_none_or(|at| now >= at.saturating_add(wait(seen.attempts)))
}

/// Records an attempt to open the app, whether or not it started.
fn attempted(seen: &mut Seen, now: u64) {
    seen.attempts = seen.attempts.saturating_add(1);
    seen.attempted_at = Some(now);
    seen.missing_since = None;
}

/// The login name and home folder of this process's account, from the
/// directory service and never from `HOME` or `USER`.
fn account(uid: u32) -> Option<(String, PathBuf)> {
    let mut entry = std::mem::MaybeUninit::<libc::passwd>::uninit();
    let mut buffer = vec![0_u8; 64 * 1024];
    let mut found = std::ptr::null_mut();
    if unsafe {
        libc::getpwuid_r(
            uid,
            entry.as_mut_ptr(),
            buffer.as_mut_ptr().cast(),
            buffer.len(),
            &mut found,
        )
    } != 0
        || found.is_null()
    {
        return None;
    }
    let name = unsafe { CStr::from_ptr((*found).pw_name) }.to_str().ok()?.to_owned();
    let home = PathBuf::from(unsafe { CStr::from_ptr((*found).pw_dir) }.to_str().ok()?);
    home.is_absolute().then_some((name, home))
}

fn text(field: &[libc::c_char]) -> &str {
    let bytes = unsafe { std::slice::from_raw_parts(field.as_ptr().cast::<u8>(), field.len()) };
    let end = bytes.iter().position(|byte| *byte == 0).unwrap_or(bytes.len());
    std::str::from_utf8(&bytes[..end]).unwrap_or("")
}

/// When the person logged in at this Mac's screen, from the login record.
/// `None` when macOS keeps no such record.
fn logged_in_at(name: &str) -> Option<u64> {
    let mut newest = None;
    unsafe {
        libc::setutxent();
        loop {
            let entry = libc::getutxent();
            if entry.is_null() {
                break;
            }
            let entry = &*entry;
            if entry.ut_type == libc::USER_PROCESS
                && text(&entry.ut_user) == name
                && text(&entry.ut_line) == "console"
            {
                let at = u64::try_from(entry.ut_tv.tv_sec).unwrap_or(0);
                newest = Some(newest.map_or(at, |known: u64| known.max(at)));
            }
        }
        libc::endutxent();
    }
    newest
}

/// The person's own folder for this app: a real directory they own.
fn folder(home: &Path, uid: u32) -> Option<PathBuf> {
    let path = home.join(FOLDER);
    let entry = fs::symlink_metadata(&path).ok()?;
    (entry.is_dir() && !entry.file_type().is_symlink() && entry.uid() == uid).then_some(path)
}

fn remembered(folder: &Path) -> Seen {
    fs::read(folder.join(MEMORY))
        .ok()
        .filter(|bytes| bytes.len() <= 4096)
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

/// Written beside its final name and renamed over it, so a run that is cut
/// short leaves the previous memory in place.
fn remember(folder: &Path, seen: &Seen) {
    let Ok(bytes) = serde_json::to_vec(seen) else { return };
    let draft = folder.join(format!("{MEMORY}.draft"));
    let written = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(&draft)
        .and_then(|mut file| file.write_all(&bytes));
    if written.is_ok() {
        let _ = fs::rename(&draft, folder.join(MEMORY));
    }
}

/// Whether `image` is the menu bar app, from any place it is installed: the
/// app itself or the copy nested in Nessie Desktop. One copy runs per person
/// and a second launch only shows the first one's window, so a running nested
/// copy must never read as a missing app.
fn menu_app(image: &Path) -> bool {
    APPLICATIONS.iter().any(|app| {
        Path::new(app)
            .join("Contents/MacOS/Nessie Executor")
            .as_os_str()
            .eq_ignore_ascii_case(image.as_os_str())
    })
}

fn facts(uid: u32, name: &str, now: u64) -> Option<Facts> {
    let running = crate::macos_processes::images_of(uid)
        .ok()?
        .iter()
        .any(|image| menu_app(image));
    Some(Facts {
        running,
        // A state that cannot be read counts as held; the next run reads it again.
        held: admission_unix::read()
            .map_or(true, |maintenance| maintenance.draining || maintenance.target.is_some()),
        // A login macOS does not record is not a recent one: the cost of being
        // wrong is a shown window, not an offline computer.
        just_logged_in: logged_in_at(name)
            .is_some_and(|at| now.saturating_sub(at) < LOGIN_GRACE),
    })
}

/// Opens the installed app without bringing it forward. Only the fixed,
/// publisher-verified app is ever opened.
fn open() -> Result<(), &'static str> {
    crate::macos_provenance::require_independent_app(Path::new(APPLICATION))
        .map_err(|_| "app_presence.app_unverified")?;
    let opened = Command::new("/usr/bin/open")
        .args(["-g", "-a", APPLICATION])
        .env_clear()
        .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
        .current_dir("/")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|_| "app_presence.launch_refused")?;
    if opened.success() {
        Ok(())
    } else {
        Err("app_presence.launch_refused")
    }
}

/// `app_presence.opened`, or `app_presence.not_opened reason=<code>`: a code
/// and the time, never an account or a path.
fn line(now: u64, outcome: Result<(), &'static str>) -> String {
    match outcome {
        Ok(()) => format!("{now} app_presence.opened"),
        Err(code) => format!("{now} app_presence.not_opened reason={code}"),
    }
}

/// One look. Anyone but the person logged in at this Mac's screen has no menu
/// bar to open the app in, so for them this does nothing.
pub(super) fn keep_open() {
    let uid = unsafe { libc::getuid() };
    if uid == 0 || uid != unsafe { libc::geteuid() } {
        return;
    }
    let at_the_screen = fs::symlink_metadata("/dev/console").is_ok_and(|console| console.uid() == uid);
    let Some((name, home)) = account(uid).filter(|_| at_the_screen) else { return };
    let Some(folder) = folder(&home, uid) else { return };
    let Ok(now) = SystemTime::now().duration_since(UNIX_EPOCH).map(|elapsed| elapsed.as_secs()) else {
        return;
    };
    let Some(facts) = facts(uid, &name, now) else { return };
    let before = remembered(&folder);
    let mut seen = before.clone();
    if due(&mut seen, facts, now) {
        let outcome = open();
        attempted(&mut seen, now);
        // The launch agent keeps what is written here in the app's log folder.
        eprintln!("{}", line(now, outcome));
    }
    if seen != before {
        remember(&folder, &seen);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MISSING: Facts = Facts { running: false, held: false, just_logged_in: false };
    const OPEN: Facts = Facts { running: true, ..MISSING };
    const START: u64 = 1_800_000_000;

    #[test]
    fn a_missing_app_is_opened_once_it_has_been_missing_for_the_settle_period() {
        let mut seen = Seen::default();
        assert!(!due(&mut seen, MISSING, START));
        assert!(!due(&mut seen, MISSING, START + SETTLE - 1));
        assert!(due(&mut seen, MISSING, START + SETTLE));
    }

    #[test]
    fn the_settle_period_starts_again_when_an_update_stops_holding_the_app() {
        let mut seen = Seen::default();
        let held = Facts { held: true, ..MISSING };
        assert!(!due(&mut seen, MISSING, START));
        assert!(!due(&mut seen, held, START + SETTLE));
        assert!(!due(&mut seen, MISSING, START + SETTLE + 1));
        assert!(!due(&mut seen, MISSING, START + SETTLE * 2));
        assert!(due(&mut seen, MISSING, START + SETTLE * 2 + 1));
    }

    #[test]
    fn the_app_is_left_to_macos_just_after_a_login() {
        let mut seen = Seen::default();
        let fresh = Facts { just_logged_in: true, ..MISSING };
        assert!(!due(&mut seen, fresh, START));
        assert!(!due(&mut seen, fresh, START + SETTLE * 5));
        assert!(!due(&mut seen, MISSING, START + SETTLE * 5 + 1));
        assert!(due(&mut seen, MISSING, START + SETTLE * 6 + 1));
    }

    #[test]
    fn each_failed_attempt_waits_twice_as_long_up_to_the_longest_wait() {
        let mut seen = Seen::default();
        let mut now = START;
        let mut waits = Vec::new();
        for _ in 0..6 {
            let begun = now;
            while !due(&mut seen, MISSING, now) {
                now += 1;
            }
            waits.push(now - begun);
            attempted(&mut seen, now);
        }
        assert_eq!(waits, [SETTLE, SETTLE, 120, 240, 480, RETRY_MAX]);
    }

    #[test]
    fn an_app_that_stayed_open_starts_over_at_the_shortest_wait() {
        let mut seen = Seen::default();
        attempted(&mut seen, START);
        attempted(&mut seen, START + 120);
        // Seen running soon after an attempt: the waits are kept.
        assert!(!due(&mut seen, OPEN, START + 130));
        assert_eq!(seen.attempts, 2);
        // Still running once the longest wait has passed: forgotten.
        assert!(!due(&mut seen, OPEN, START + 120 + RETRY_MAX));
        assert_eq!(seen, Seen::default());
    }

    #[test]
    fn a_copy_nested_in_nessie_desktop_counts_as_the_app_running() {
        for image in [
            "/Applications/Nessie Executor.app/Contents/MacOS/Nessie Executor",
            "/Applications/Nessie.app/Contents/Library/LoginItems/Nessie Executor.app/Contents/MacOS/Nessie Executor",
            "/Applications/Nessie Desktop.app/Contents/Library/LoginItems/Nessie Executor.app/Contents/MacOS/Nessie Executor",
            "/applications/nessie executor.app/contents/macos/nessie executor",
        ] {
            assert!(menu_app(Path::new(image)), "{image}");
        }
        for image in [
            "/Users/ada/Downloads/Nessie Executor.app/Contents/MacOS/Nessie Executor",
            "/Applications/Nessie Executor.app/Contents/Resources/executor-runtime/nessie-executor-native",
            "/Applications/Nessie.app/Contents/MacOS/nessie-desktop",
            "",
        ] {
            assert!(!menu_app(Path::new(image)), "{image}");
        }
        assert_eq!(APPLICATION, "/Applications/Nessie Executor.app");
    }

    #[test]
    fn what_is_remembered_survives_a_round_trip_through_its_file() {
        let directory = tempfile::tempdir().unwrap();
        assert_eq!(remembered(directory.path()), Seen::default());
        let seen = Seen { missing_since: Some(START), attempts: 3, attempted_at: Some(START - 5) };
        remember(directory.path(), &seen);
        assert_eq!(remembered(directory.path()), seen);
        fs::write(directory.path().join(MEMORY), b"not json").unwrap();
        assert_eq!(remembered(directory.path()), Seen::default());
    }

    #[test]
    fn an_attempt_is_reported_as_a_code_and_a_time() {
        assert_eq!(line(START, Ok(())), "1800000000 app_presence.opened");
        assert_eq!(
            line(START, Err("app_presence.app_unverified")),
            "1800000000 app_presence.not_opened reason=app_presence.app_unverified",
        );
    }

    #[test]
    fn this_account_runs_the_test_that_reads_its_processes() {
        // Both spellings are resolved: a build folder may be reached through a link.
        let own = fs::canonicalize(std::env::current_exe().unwrap()).unwrap();
        let images = crate::macos_processes::images_of(unsafe { libc::getuid() }).unwrap();
        assert!(
            images.iter().any(|image| fs::canonicalize(image).is_ok_and(|image| image == own)),
            "{own:?} not among {} images",
            images.len()
        );
    }

    #[test]
    fn this_account_has_a_name_and_a_home_folder() {
        let (name, home) = account(unsafe { libc::getuid() }).unwrap();
        assert!(!name.is_empty());
        assert!(home.is_absolute());
        // A login that was never recorded, or one long ago, is not a recent one.
        assert!(logged_in_at("no-such-account-nessie").is_none());
    }
}
