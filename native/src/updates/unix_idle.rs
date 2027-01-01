//! Idle scheduling for the Unix (Linux and macOS) update service and worker.
//! These observations schedule work only. Every launch, replacement and status
//! request still uses the native installer's independent verification.
use nessie_executor_updater::{catalog::UpdateResult, storage::Store};
use std::{
    fs, io,
    os::unix::fs::MetadataExt,
    path::Path,
    time::{Duration, Instant},
};

const RECHECK: Duration = Duration::from_secs(300);

#[cfg(target_os = "linux")]
const CURRENT: &str = "/usr/lib/nessie-executor/current";
#[cfg(target_os = "macos")]
const CURRENT: &str = "/Library/Application Support/Nessie Executor/current";

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Stamp(u64, u64, i64, i64);

fn stamp(path: &Path) -> io::Result<Stamp> {
    // State is replaced by rename. lstat observes the selection link itself.
    let metadata = fs::symlink_metadata(path)?;
    Ok(Stamp(
        metadata.dev(),
        metadata.ino(),
        metadata.ctime(),
        metadata.ctime_nsec(),
    ))
}

pub(super) fn selection() -> io::Result<Stamp> {
    stamp(Path::new(CURRENT))
}

pub(super) struct Poll<T>(Option<(T, Instant)>);

impl<T> Default for Poll<T> {
    fn default() -> Self {
        Self(None)
    }
}

impl<T: PartialEq> Poll<T> {
    pub(super) fn due(&mut self, observed: io::Result<T>) -> bool {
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

    pub(super) fn sync(&mut self, observed: io::Result<T>) {
        self.0 = observed.ok().map(|inputs| (inputs, Instant::now()));
    }
}

type WorkerInputs = (Stamp, [Option<Stamp>; 3]);

fn worker_inputs(root: &Path, selected: io::Result<Stamp>) -> io::Result<WorkerInputs> {
    let optional = |name: &str| match stamp(&root.join(name)) {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    };
    Ok((
        selected?,
        [
            optional("journal.json")?,
            optional("preferences.json")?,
            optional("maintenance.json")?,
        ],
    ))
}

pub(super) fn worker_due(
    poll: &mut Poll<WorkerInputs>,
    store: &Store,
    now: u64,
) -> UpdateResult<bool> {
    due(poll, store, selection(), now)
}

pub(super) fn sync_worker(poll: &mut Poll<WorkerInputs>, store: &Store) {
    poll.sync(worker_inputs(store.root(), selection()));
}

fn due(
    poll: &mut Poll<WorkerInputs>,
    store: &Store,
    selected: io::Result<Stamp>,
    now: u64,
) -> UpdateResult<bool> {
    // Observe before the pass. A control request racing the worker therefore
    // changes the next poll, including a preference written during a tick.
    let changed = poll.due(worker_inputs(store.root(), selected));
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
    fn idle_polls_wake_for_replaced_inputs_deadlines_and_periodic_reconciliation() {
        let directory = tempfile::tempdir().unwrap();
        let store = Store::new(directory.path().into());
        let link = directory.path().join("current");
        std::os::unix::fs::symlink("release-a", &link).unwrap();
        let mut poll = Poll::default();
        let run = |poll: &mut Poll<_>, now| due(poll, &store, stamp(&link), now).unwrap();
        store
            .mutate_journal(|j| {
                j.next_check_at = 100;
                Ok(())
            })
            .unwrap();
        assert!(run(&mut poll, 1));
        assert!(!run(&mut poll, 4));
        store.mutate_journal(|_| Ok(())).unwrap();
        assert!(!run(&mut poll, 7));
        store
            .mutate_preferences(|p| {
                p.automatic = true;
                Ok(())
            })
            .unwrap();
        assert!(run(&mut poll, 10));
        assert!(!run(&mut poll, 13));
        let replacement = directory.path().join("replacement");
        std::os::unix::fs::symlink("release-b", &replacement).unwrap();
        fs::rename(replacement, &link).unwrap();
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
        fs::remove_file(&link).unwrap();
        assert!(run(&mut poll, 26));
        assert!(run(&mut poll, 27));
    }
}
