//! Keeps the Windows app open for the people signed in.
//!
//! A person's teams run inside the Windows app in their own session, so a
//! closed app is a computer Nessie shows as offline. The app used to open only
//! at sign-in. A failed install, an install started by hand, an update that
//! could not reopen it or a crash left it closed until the next sign-in, and a
//! computer that stays signed in for weeks stayed offline for weeks.
//!
//! The updater service runs as SYSTEM for as long as the computer is on. Every
//! few seconds it reads the facts below and opens the app again in each
//! signed-in session where it should be open: the person keeps "Open at
//! sign-in" on and did not choose Quit. It waits while an installer or an
//! update holds the app closed, and for [`SETTLE`] after that. For
//! [`SIGN_IN_GRACE`] after a sign-in it leaves the app to Windows, which opens
//! it then in its own time.
//!
//! The decision is portable and tested on any host. The facts are Win32.

use std::{
    collections::BTreeMap,
    time::{Duration, Instant},
};

/// The key under a person's own registry hive that holds this app's settings.
pub const SETTINGS_KEY: &str = r"Software\UnlikeOtherAI\Nessie Executor";

/// `"1"` once the person chose Quit. The app removes it when it starts.
pub const CLOSED_BY_PERSON: &str = "ClosedByPerson";

/// How long the app must be missing, with nothing holding it closed, before it
/// is opened.
pub const SETTLE: Duration = Duration::from_secs(60);

/// How long after a sign-in the app is left to Windows. Windows opens the
/// apps set to open at sign-in in its own time: on 2 December 2026 a busy
/// computer opened this one five minutes after its person signed in. Opening
/// it first would make Windows' launch the second copy, which raises the
/// window.
pub const SIGN_IN_GRACE: Duration = Duration::from_secs(600);

/// The wait after an attempt before the next one. It doubles up to the longest
/// wait, so an app that cannot stay open is not started every minute.
const RETRY_INITIAL: Duration = Duration::from_secs(60);
const RETRY_MAX: Duration = Duration::from_secs(900);

/// One signed-in session and the SID of the person signed in there.
pub type Seat = (u32, String);

/// What is true of the app for one seat.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Presence {
    /// The person's "Open at sign-in" entry names the installed app.
    pub opens_at_sign_in: bool,
    /// The person chose Quit and has not opened the app since.
    pub closed_by_person: bool,
    /// The person has the app open in that session.
    pub running: bool,
    /// The person signed in less than [`SIGN_IN_GRACE`] ago.
    pub just_signed_in: bool,
}

impl Presence {
    /// Whether the person expects the app to be open.
    pub fn wanted(&self) -> bool {
        self.opens_at_sign_in && !self.closed_by_person
    }
}

#[derive(Default)]
struct Seen {
    missing_since: Option<Instant>,
    not_before: Option<Instant>,
    wait: Option<Duration>,
    attempted_at: Option<Instant>,
}

/// What the keeper remembers between two looks at the seats.
#[derive(Default)]
pub struct Watch {
    seats: BTreeMap<Seat, Seen>,
}

impl Watch {
    /// The seats whose app is opened now. `held` is true while an installer or
    /// an update holds the app closed; the settle period starts again when it
    /// ends, so the app never opens between an installer closing it and that
    /// installer replacing its files.
    pub fn due(&mut self, observed: &[(Seat, Presence)], held: bool, now: Instant) -> Vec<Seat> {
        // A person who signed out, or whose facts could not be read, starts over.
        self.seats.retain(|seat, _| observed.iter().any(|(seen, _)| seen == seat));
        let mut due = Vec::new();
        for (seat, presence) in observed {
            let seen = self.seats.entry(seat.clone()).or_default();
            if presence.running {
                // An app that stayed open for the longest wait starts over at the shortest.
                let settled = seen
                    .attempted_at
                    .is_none_or(|at| now.saturating_duration_since(at) >= RETRY_MAX);
                if settled {
                    *seen = Seen::default();
                }
                seen.missing_since = None;
                continue;
            }
            if held || !presence.wanted() || presence.just_signed_in {
                seen.missing_since = None;
                continue;
            }
            let since = *seen.missing_since.get_or_insert(now);
            if now.saturating_duration_since(since) < SETTLE
                || seen.not_before.is_some_and(|at| now < at)
            {
                continue;
            }
            due.push(seat.clone());
        }
        due
    }

    /// Records an attempt to open the app, whether or not it started.
    pub fn attempted(&mut self, seat: &Seat, now: Instant) {
        let seen = self.seats.entry(seat.clone()).or_default();
        let wait = seen.wait.unwrap_or(RETRY_INITIAL);
        seen.not_before = Some(now + wait);
        seen.wait = Some(wait.saturating_mul(2).min(RETRY_MAX));
        seen.attempted_at = Some(now);
        seen.missing_since = None;
    }
}

#[cfg(windows)]
mod facts {
    use super::{Presence, Seat, CLOSED_BY_PERSON, SETTINGS_KEY, SIGN_IN_GRACE};
    use crate::{
        install_handover::{install_signalled, TRAY},
        installed::executable,
        interactive_profiles, is_sid_string,
        process::{self, Owned, Process},
        registry::{read_launch_string, read_string},
    };
    use std::path::Path;
    use windows_sys::Win32::{
        Foundation::{GetLastError, ERROR_FILE_NOT_FOUND, HANDLE},
        System::{
            Registry::HKEY_USERS, RemoteDesktop::ProcessIdToSessionId, Threading::OpenMutexW,
        },
    };

    const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
    const RUN_VALUE: &str = "NessieExecutorTray";

    /// Windows Installer owns this for as long as it runs an installation.
    const INSTALLER_MUTEX: &str = r"Global\_MSIExecute";

    /// `MUTANT_QUERY_STATE`: read a mutex's state without the right to take it.
    const QUERY_STATE: u32 = 0x0001;

    /// Each active login. Empty unless this process is SYSTEM.
    pub fn seats() -> Vec<Seat> {
        interactive_profiles::sessions()
    }

    /// Whether the person's own "Open at sign-in" entry names this app.
    fn opens_at_sign_in(sid: &str, app: &Path) -> Option<bool> {
        let command =
            read_launch_string(HKEY_USERS, &format!(r"{sid}\{RUN_KEY}"), Some(RUN_VALUE), 0).ok()?;
        Some(command.is_some_and(|command| {
            executable(&command, TRAY)
                .is_ok_and(|path| path.as_os_str().eq_ignore_ascii_case(app.as_os_str()))
        }))
    }

    fn closed_by_person(sid: &str) -> Option<bool> {
        let value =
            read_string(HKEY_USERS, &format!(r"{sid}\{SETTINGS_KEY}"), Some(CLOSED_BY_PERSON)).ok()?;
        Some(value.as_deref() == Some("1"))
    }

    /// Whether the person has the app open in that session, from any folder: a
    /// second copy would only raise the first one's window.
    fn running(session: u32, sid: &str) -> Option<bool> {
        for entry in process::snapshot().ok()? {
            if !entry.name.eq_ignore_ascii_case(TRAY) {
                continue;
            }
            let mut found = 0;
            if unsafe { ProcessIdToSessionId(entry.pid, &mut found) } == 0 || found != session {
                continue;
            }
            let candidate = Process::open(entry.pid).ok()?;
            if candidate.alive() && candidate.sid == sid {
                return Some(true);
            }
        }
        Some(false)
    }

    /// What is true for one seat, or `None` when any of it could not be read:
    /// the keeper then leaves that seat alone until it can.
    pub fn presence(seat: &Seat, app: &Path) -> Option<Presence> {
        let (session, sid) = seat;
        if !is_sid_string(sid) {
            return None;
        }
        Some(Presence {
            opens_at_sign_in: opens_at_sign_in(sid, app)?,
            closed_by_person: closed_by_person(sid)?,
            running: running(*session, sid)?,
            // A sign-in time Windows does not report is not a recent one: the
            // cost of being wrong is a raised window, not an offline computer.
            just_signed_in: interactive_profiles::signed_in_for(*session)
                .is_some_and(|elapsed| elapsed < SIGN_IN_GRACE),
        })
    }

    /// Whether a thread owns the named mutex now. The state is read and never
    /// taken: holding the installer's mutex, even for an instant, could refuse
    /// an installation that starts in that instant. A mutex that exists and
    /// cannot be read counts as owned.
    pub(super) fn mutex_owned(name: &str) -> bool {
        #[repr(C)]
        struct Basic {
            current_count: i32,
            _owned_by_caller: u8,
            _abandoned: u8,
        }
        #[link(name = "ntdll")]
        extern "system" {
            fn NtQueryMutant(
                mutex: HANDLE,
                class: u32,
                value: *mut std::ffi::c_void,
                length: u32,
                returned: *mut u32,
            ) -> i32;
        }
        let name: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
        let handle = unsafe { OpenMutexW(QUERY_STATE, 0, name.as_ptr()) };
        if handle.is_null() {
            return unsafe { GetLastError() } != ERROR_FILE_NOT_FOUND;
        }
        let handle = Owned(handle);
        let mut basic = Basic { current_count: 0, _owned_by_caller: 0, _abandoned: 0 };
        let status = unsafe {
            NtQueryMutant(
                handle.0,
                0,
                (&mut basic as *mut Basic).cast(),
                std::mem::size_of::<Basic>() as u32,
                std::ptr::null_mut(),
            )
        };
        // The count is one while nobody owns the mutex.
        status != 0 || basic.current_count <= 0
    }

    /// Whether an installer holds the app closed: this product's own, from
    /// closing the app until it has replaced the files, or any other Windows
    /// Installer run.
    pub fn installer_running() -> bool {
        install_signalled() || mutex_owned(INSTALLER_MUTEX)
    }
}

#[cfg(windows)]
pub use facts::{installer_running, presence, seats};

#[cfg(test)]
mod tests {
    use super::{Presence, Seat, Watch, RETRY_INITIAL, RETRY_MAX, SETTLE};
    use std::time::{Duration, Instant};

    const MISSING: Presence = Presence {
        opens_at_sign_in: true,
        closed_by_person: false,
        running: false,
        just_signed_in: false,
    };
    const OPEN: Presence = Presence { running: true, ..MISSING };

    fn seat() -> Seat {
        (1, "S-1-5-21-1004336348-1177238915-682003330-1001".to_owned())
    }

    fn look(watch: &mut Watch, presence: Presence, held: bool, now: Instant) -> bool {
        !watch.due(&[(seat(), presence)], held, now).is_empty()
    }

    #[test]
    fn a_missing_app_is_opened_once_it_has_been_missing_for_the_settle_period() {
        let (mut watch, start) = (Watch::default(), Instant::now());
        assert!(!look(&mut watch, MISSING, false, start));
        assert!(!look(&mut watch, MISSING, false, start + SETTLE - Duration::from_secs(1)));
        assert!(look(&mut watch, MISSING, false, start + SETTLE));
    }

    #[test]
    fn an_app_the_person_quit_or_does_not_open_at_sign_in_stays_closed() {
        let (mut watch, start) = (Watch::default(), Instant::now());
        let later = start + SETTLE * 10;
        for presence in [
            Presence { closed_by_person: true, ..MISSING },
            Presence { opens_at_sign_in: false, ..MISSING },
        ] {
            assert!(!presence.wanted());
            assert!(!look(&mut watch, presence, false, start));
            assert!(!look(&mut watch, presence, false, later));
        }
        assert!(!look(&mut watch, OPEN, false, later));
    }

    /// An installer closes the app, then replaces its files. The app must not
    /// open in between, however long it had been missing before.
    #[test]
    fn the_settle_period_starts_again_when_an_installer_or_update_lets_go() {
        let (mut watch, start) = (Watch::default(), Instant::now());
        assert!(!look(&mut watch, MISSING, false, start));
        let held = start + SETTLE * 5;
        assert!(!look(&mut watch, MISSING, true, held));
        let released = held + Duration::from_secs(10);
        assert!(!look(&mut watch, MISSING, false, released));
        assert!(!look(&mut watch, MISSING, false, released + SETTLE - Duration::from_secs(1)));
        assert!(look(&mut watch, MISSING, false, released + SETTLE));
    }

    /// Windows opens the app after a sign-in, sometimes minutes later. Until
    /// the grace is over the keeper does not, and the settle period follows it.
    #[test]
    fn the_app_is_left_to_windows_while_the_person_has_just_signed_in() {
        let (mut watch, start) = (Watch::default(), Instant::now());
        let arriving = Presence { just_signed_in: true, ..MISSING };
        assert!(!look(&mut watch, arriving, false, start));
        assert!(!look(&mut watch, arriving, false, start + SETTLE * 5));
        // Windows never opened it: once the grace ends, the settle period starts.
        let over = start + SETTLE * 10;
        assert!(!look(&mut watch, MISSING, false, over));
        assert!(!look(&mut watch, MISSING, false, over + SETTLE - Duration::from_secs(1)));
        assert!(look(&mut watch, MISSING, false, over + SETTLE));
    }

    #[test]
    fn an_app_that_cannot_stay_open_is_tried_less_and_less_often() {
        let (mut watch, mut now) = (Watch::default(), Instant::now());
        let mut waits = Vec::new();
        for _ in 0..6 {
            let from = now;
            while !look(&mut watch, MISSING, false, now) {
                now += Duration::from_secs(5);
            }
            waits.push(now.duration_since(from));
            watch.attempted(&seat(), now);
        }
        assert_eq!(waits[0], SETTLE);
        assert_eq!(waits[1], RETRY_INITIAL.max(SETTLE));
        assert!(waits.windows(2).all(|pair| pair[0] <= pair[1]), "{waits:?}");
        assert_eq!(*waits.last().unwrap(), RETRY_MAX);
    }

    #[test]
    fn an_app_that_stayed_open_is_tried_promptly_the_next_time_it_closes() {
        let (mut watch, start) = (Watch::default(), Instant::now());
        for _ in 0..4 {
            watch.attempted(&seat(), start);
        }
        // It closed again soon after: the longer wait still applies.
        let soon = start + SETTLE;
        assert!(!look(&mut watch, OPEN, false, soon));
        assert!(!look(&mut watch, MISSING, false, soon + Duration::from_secs(1)));
        assert!(!look(&mut watch, MISSING, false, soon + Duration::from_secs(1) + SETTLE));
        // It stayed open for the longest wait: the next closure waits only the settle period.
        let stayed = start + RETRY_MAX * 2;
        assert!(!look(&mut watch, OPEN, false, stayed));
        assert!(!look(&mut watch, MISSING, false, stayed + Duration::from_secs(1)));
        assert!(look(&mut watch, MISSING, false, stayed + Duration::from_secs(1) + SETTLE));
    }

    #[test]
    fn a_person_who_signed_out_and_in_again_starts_over() {
        let (mut watch, start) = (Watch::default(), Instant::now());
        assert!(!look(&mut watch, MISSING, false, start));
        assert!(watch.due(&[], false, start + SETTLE).is_empty());
        assert!(!look(&mut watch, MISSING, false, start + SETTLE * 2));
    }

    #[cfg(windows)]
    #[test]
    fn a_mutex_is_read_as_owned_only_while_a_thread_holds_it() {
        use super::facts::mutex_owned;
        use windows_sys::Win32::{
            Foundation::CloseHandle,
            System::Threading::{CreateMutexW, ReleaseMutex},
        };
        let name = format!("NessieAppPresenceTest-{}", std::process::id());
        assert!(!mutex_owned(&name), "an absent mutex is not owned");
        let wide: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
        let handle = unsafe { CreateMutexW(std::ptr::null(), 1, wide.as_ptr()) };
        assert!(!handle.is_null());
        assert!(mutex_owned(&name));
        assert_ne!(unsafe { ReleaseMutex(handle) }, 0);
        assert!(!mutex_owned(&name), "reading the state must not take the mutex");
        // Still free for the next owner: the read above did not keep it.
        let other = name.clone();
        let taken = std::thread::spawn(move || {
            use windows_sys::Win32::System::Threading::{OpenMutexW, WaitForSingleObject};
            let wide: Vec<u16> = other.encode_utf16().chain(Some(0)).collect();
            let handle = unsafe { OpenMutexW(0x0010_0001, 0, wide.as_ptr()) };
            let waited = unsafe { WaitForSingleObject(handle, 0) };
            let owned = mutex_owned(&other);
            unsafe {
                ReleaseMutex(handle);
                CloseHandle(handle);
            }
            (waited, owned)
        })
        .join()
        .unwrap();
        assert_eq!(taken, (0, true));
        unsafe { CloseHandle(handle) };
    }
}
