//! Idle scheduling for the Windows update worker, mirroring `unix_idle.rs`.
//!
//! These observations schedule work only. Every launch, replacement and status
//! request still uses the native installer's independent verification.
use nessie_executor_updater::{catalog::UpdateResult, storage::Store};
use nessie_windows_common::{update_admission::known_folder, INSTALL_DIRECTORY_NAME};
use std::{
    fs, io,
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const RECHECK: Duration = Duration::from_secs(300);

#[derive(Debug, PartialEq, Eq)]
pub(in crate::updates) struct Stamp(u64, u128, u128);

fn nanos(time: io::Result<SystemTime>) -> u128 {
    time.ok()
        .and_then(|value| value.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |duration| duration.as_nanos())
}

fn stamp(path: &Path) -> io::Result<Stamp> {
    let metadata = fs::symlink_metadata(path)?;
    Ok(Stamp(
        metadata.len(),
        nanos(metadata.modified()),
        nanos(metadata.created()),
    ))
}

fn optional_stamp(path: &Path) -> io::Result<Option<Stamp>> {
    match stamp(path) {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

pub(in crate::updates) struct Poll<T>(Option<(T, Instant)>);

impl<T> Default for Poll<T> {
    fn default() -> Self {
        Self(None)
    }
}

impl<T: PartialEq> Poll<T> {
    pub(in crate::updates) fn due(&mut self, observed: io::Result<T>) -> bool {
        let Ok(inputs) = observed else {
            self.0 = None;
            return true;
        };
        if self
            .0
            .as_ref()
            .is_some_and(|(previous, at)| previous == &inputs && at.elapsed() < RECHECK)
        {
            return false;
        }
        self.0 = Some((inputs, Instant::now()));
        true
    }

    pub(in crate::updates) fn sync(&mut self, observed: io::Result<T>) {
        self.0 = observed.ok().map(|inputs| (inputs, Instant::now()));
    }
}

pub(in crate::updates) type WorkerInputs = ([Option<Stamp>; 2], [Option<Stamp>; 4]);

fn install_root() -> io::Result<PathBuf> {
    known_folder(&windows_sys::Win32::UI::Shell::FOLDERID_ProgramFiles)
        .map(|folder| folder.join(INSTALL_DIRECTORY_NAME))
        .map_err(|_| io::Error::other("program files unavailable"))
}

fn worker_inputs(root: &Path, installed: &Path) -> io::Result<WorkerInputs> {
    Ok((
        [
            optional_stamp(&installed.join("manifest.json"))?,
            optional_stamp(&installed.join("nessie-executor-native.exe"))?,
        ],
        [
            optional_stamp(&root.join("journal.json"))?,
            optional_stamp(&root.join("preferences.json"))?,
            optional_stamp(&root.join("maintenance.json"))?,
            optional_stamp(&root.join("worker.json"))?,
        ],
    ))
}

pub(in crate::updates) fn worker_due(
    poll: &mut Poll<WorkerInputs>,
    store: &Store,
    now: u64,
) -> UpdateResult<bool> {
    let observed = install_root().and_then(|installed| worker_inputs(store.root(), &installed));
    due(poll, store, observed, now)
}

pub(in crate::updates) fn sync_worker(poll: &mut Poll<WorkerInputs>, store: &Store) {
    let observed = install_root().and_then(|installed| worker_inputs(store.root(), &installed));
    poll.sync(observed);
}

fn due(
    poll: &mut Poll<WorkerInputs>,
    store: &Store,
    observed: io::Result<WorkerInputs>,
    now: u64,
) -> UpdateResult<bool> {
    // Observe before the pass. A control request racing the worker therefore
    // changes the next poll, including a preference written during a tick.
    let changed = poll.due(observed);
    let journal = store.journal()?;
    Ok(changed
        || journal.pending.is_some()
        || journal.next_check_at <= now
        || journal
            .check_requested_at
            .is_some_and(|at| at > journal.last_check_attempt_at)
        || (journal.next_install_attempt_at != 0 && journal.next_install_attempt_at <= now))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idle_polls_wake_for_changed_files_deadlines_and_periodic_reconciliation() {
        let state = tempfile::tempdir().unwrap();
        let installed = tempfile::tempdir().unwrap();
        fs::write(installed.path().join("manifest.json"), b"{\"format\":1}").unwrap();
        fs::write(installed.path().join("nessie-executor-native.exe"), b"v1").unwrap();
        let store = Store::new(state.path().into());
        let mut poll = Poll::default();
        let run = |poll: &mut Poll<_>, now| {
            let observed = worker_inputs(store.root(), installed.path());
            due(poll, &store, observed, now).unwrap()
        };
        store
            .mutate_journal(|j| {
                j.next_check_at = 100;
                Ok(())
            })
            .unwrap();
        assert!(run(&mut poll, 1));
        assert!(!run(&mut poll, 4));
        assert!(!run(&mut poll, 7));
        store
            .mutate_preferences(|p| {
                p.automatic = true;
                Ok(())
            })
            .unwrap();
        assert!(run(&mut poll, 10));
        assert!(!run(&mut poll, 13));
        fs::write(installed.path().join("manifest.json"), b"{\"format\":1,\"v\":2}").unwrap();
        assert!(run(&mut poll, 16));
        assert!(!run(&mut poll, 19));
        poll.0.as_mut().unwrap().1 -= RECHECK;
        assert!(run(&mut poll, 22));
        assert!(run(&mut poll, 100));
        store
            .mutate_journal(|j| {
                j.next_install_attempt_at = 30;
                Ok(())
            })
            .unwrap();
        assert!(run(&mut poll, 25));
        assert!(!run(&mut poll, 28));
        assert!(run(&mut poll, 30));
    }
}
