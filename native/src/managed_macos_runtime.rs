//! Fixed signed release creation. Public journals outlive uncertain tree closure.
use crate::{managed_release, managed_runtime_context, macos_processes, protocol::NativeError};
use crate::managed_macos_closure::{reconcile, unresolved_host};
use serde::{Deserialize, Serialize};
use std::{collections::{BTreeMap, HashMap}, ffi::CString, fs::{self, File, OpenOptions}, io::{Read, Write},
    os::{fd::AsRawFd, unix::{ffi::OsStrExt, fs::{OpenOptionsExt, PermissionsExt}, net::UnixStream}},
    path::Path, sync::atomic::{AtomicI32, Ordering}, time::{Duration, Instant}};

fn refused() -> NativeError { NativeError::new("EXECUTOR_MANAGED_LAUNCH_REJECTED") }
static CHILD: AtomicI32 = AtomicI32::new(0);
const TREE_POLL: Duration = Duration::from_secs(1);
const DRAIN_POLL: Duration = Duration::from_millis(25);
extern "C" fn forward(signal: i32) {
    let pid = CHILD.load(Ordering::Relaxed);
    if pid > 0 { unsafe { libc::kill(-pid, signal); } }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Record {
    pub protocol_version: u32, pub boot_id: String, pub guard_version: u32,
    pub supervisor_pid: i32, pub supervisor_started_at: String,
    pub child_pid: i32, pub child_started_at: String, pub release_digest: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub activity: Option<String>,
}

fn publish(path: &Path, record: &Record) -> Result<(), NativeError> {
    let draft = path.with_extension("draft");
    let mode = if unsafe { libc::getuid() } == 0 { 0o644 } else { 0o600 };
    let mut file = OpenOptions::new().write(true).create_new(true).mode(mode)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC).open(&draft).map_err(|_| refused())?;
    file.set_permissions(fs::Permissions::from_mode(mode)).map_err(|_| refused())?;
    file.write_all(&serde_json::to_vec(record).map_err(|_| refused())?).map_err(|_| refused())?;
    file.sync_all().map_err(|_| refused())?;
    fs::rename(&draft, path).map_err(|_| refused())?;
    File::open(path.parent().ok_or_else(refused)?).map_err(|_| refused())?.sync_all().map_err(|_| refused())
}

pub fn peer(stream: &UnixStream) -> Result<i32, NativeError> {
    let mut uid = 0; let mut gid = 0; let mut pid = 0_i32;
    let mut size = std::mem::size_of::<i32>() as libc::socklen_t;
    if unsafe { libc::getpeereid(stream.as_raw_fd(), &mut uid, &mut gid) } != 0
        || uid != unsafe { libc::getuid() }
        || unsafe { libc::getsockopt(stream.as_raw_fd(), 0, 2, (&mut pid as *mut i32).cast(), &mut size) } != 0
        || size as usize != std::mem::size_of::<i32>() || pid <= 0 { return Err(refused()); }
    Ok(pid)
}

fn probe(mut stream: UnixStream, record: &Record) -> Result<(), NativeError> {
    if !crate::updates::unix_health::authorize_probe(&stream) { return Err(refused()); }
    stream.set_read_timeout(Some(Duration::from_millis(250))).map_err(|_| refused())?;
    stream.set_write_timeout(Some(Duration::from_millis(250))).map_err(|_| refused())?;
    let mut nonce = [0_u8; 65];
    stream.read_exact(&mut nonce).map_err(|_| refused())?;
    if nonce[64] != b'\n' || !nonce[..64].iter().all(|byte| byte.is_ascii_hexdigit()) { return Err(refused()); }
    let nonce = std::str::from_utf8(&nonce[..64]).map_err(|_| refused())?;
    stream.write_all(&serde_json::to_vec(&serde_json::json!({"nonce":nonce,"record":record}))
        .map_err(|_| refused())?).map_err(|_| refused())
}

fn gated_child(release: &managed_release::Release, home: &Path, arguments: &[String]) -> Result<(i32, i32), NativeError> {
    // macOS has no fexecve. Resolve the pathname from the retained verified
    // kernel file description, rather than reopening an environment path.
    let mut path = [0_i8; 4096];
    if unsafe { libc::fcntl(release.node.as_raw_fd(), libc::F_GETPATH, path.as_mut_ptr()) } != 0 {
        return Err(refused());
    }
    let executable = unsafe { std::ffi::CStr::from_ptr(path.as_ptr()) }.to_owned();
    let mut arguments_vec = vec![executable.clone()];
    if executable.as_bytes().ends_with(b"/nessie-executor-runtime") {
        arguments_vec.push(CString::new("--max-semi-space-size=2").map_err(|_| refused())?);
        arguments_vec.push(CString::new("--optimize-for-size").map_err(|_| refused())?);
    }
    arguments_vec.push(CString::new(release.directory.join("nessie-executor.cjs").as_os_str().as_bytes())
        .map_err(|_| refused())?);
    for value in arguments {
        arguments_vec.push(CString::new(value.as_bytes()).map_err(|_| refused())?);
    }
    let arguments = arguments_vec;
    let mut argv = arguments.iter().map(|value| value.as_ptr()).collect::<Vec<_>>(); argv.push(std::ptr::null());
    let environment = managed_release::environment(home).into_iter().map(|(key, value)| {
        let mut bytes = key.as_bytes().to_vec(); bytes.push(b'='); bytes.extend_from_slice(value.as_bytes());
        CString::new(bytes).map_err(|_| refused())
    }).collect::<Result<Vec<_>, _>>()?;
    let mut envp = environment.iter().map(|value| value.as_ptr()).collect::<Vec<_>>(); envp.push(std::ptr::null());
    let gate = crate::unix_kernel::cloexec_pipe()?;
    let pid = unsafe { libc::fork() };
    if pid == 0 {
        unsafe {
            libc::close(gate[1]);
            if libc::setpgid(0, 0) != 0 { libc::_exit(125); }
            let mut byte = 0_u8;
            if libc::read(gate[0], (&mut byte as *mut u8).cast(), 1) != 1 || byte != 1 { libc::_exit(125); }
            libc::close(gate[0]);
            libc::execve(executable.as_ptr(), argv.as_ptr(), envp.as_ptr()); libc::_exit(125);
        }
    }
    unsafe { libc::close(gate[0]); }
    if pid < 0 { unsafe { libc::close(gate[1]); } return Err(refused()); }
    Ok((pid, gate[1]))
}

pub fn run(arguments: &[String]) -> Result<i32, NativeError> {
    let release = managed_release::load()?;
    let _retained_release = (&release.node, &release.node_digest, &release.handles);
    let barrier = managed_runtime_context::Barrier::acquire()?;
    managed_release::require_selected(&release)?;
    crate::updates::admission_unix::admit(&release, arguments)?;
    barrier.check_protection()?;
    let directory = barrier.root.join("managed-runtimes");
    let supervisor = unsafe { libc::getpid() };
    let boot = managed_runtime_context::boot_id()?;
    reconcile(&directory, &boot)?;
    let start = managed_runtime_context::birth(supervisor)?;
    let stem = format!("{}_{supervisor}-{start}", &boot[..8]);
    let socket_name = format!("{stem}.sock");
    let listener = crate::managed_socket::bind(&directory, &socket_name)?;
    fs::set_permissions(directory.join(&socket_name), fs::Permissions::from_mode(0o600)).map_err(|_| refused())?;
    listener.set_nonblocking(true).map_err(|_| refused())?;
    let (pid, gate) = gated_child(&release, &managed_runtime_context::home()?, arguments)?;
    let journal = directory.join(format!("{stem}.json"));
    let creation = (|| {
        let record = Record { protocol_version: 1, boot_id: boot, guard_version: managed_release::GUARD_VERSION,
            supervisor_pid: supervisor, supervisor_started_at: start, child_pid: pid,
            child_started_at: managed_runtime_context::birth(pid)?, release_digest: release.digest.clone(),
            activity: crate::updates::unix_clearance::activity(arguments) };
        publish(&journal, &record)?;
        CHILD.store(pid, Ordering::Relaxed);
        unsafe {
            for signal in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] { libc::signal(signal, forward as *const () as libc::sighandler_t); }
            let byte = 1_u8;
            if libc::write(gate, (&byte as *const u8).cast(), 1) != 1 { return Err(refused()); }
        }
        Ok(record)
    })();
    unsafe { libc::close(gate); }
    drop(barrier);
    let record = match creation { Ok(record) => record, Err(error) => {
        unsafe { libc::kill(-pid, libc::SIGKILL); libc::kill(pid, libc::SIGKILL); libc::waitpid(pid, std::ptr::null_mut(), 0); }
        return Err(error);
    } };
    let waiter = macos_processes::SupervisorWaiter::new(pid, listener.as_raw_fd()).ok();
    let mut tree = RuntimeTree::new(pid, &record.child_started_at);
    let mut draining = false;
    let mut exited = None;
    let mut settling = Settling::default();
    let mut last_tree: Option<Instant> = None;
    loop {
        // A snapshot this account cannot verify proves nothing either way, so
        // it never ends supervision: the next one is taken as usual. Ending
        // here left the daemon unsupervised and its journal held for good; on
        // dictator a helper another app started and ended many times a second
        // did that to the team's daemon seconds after every start.
        if !draining && exit_pending(pid)? {
            // Keep the leader waitable. Until it is reaped neither its PID
            // nor its group number can be reused, even across a failed look.
            CHILD.store(0, Ordering::Relaxed);
            draining = true;
        }
        if draining || last_tree.is_none_or(|at| at.elapsed() >= TREE_POLL) {
            last_tree = Some(Instant::now());
            let snapshot = macos_processes::tree_for(pid, tree.group_ended, &tree.members);
            settling.looked(snapshot.is_ok());
            let tree_live = snapshot.as_ref().is_ok_and(|processes| tree.observe(processes));
            if draining {
                let ended: Result<Drain, NativeError> = (|| {
                    let processes = snapshot?;
                    if !tree.group_ended && processes.iter().any(|p| !p.zombie && p.group == pid) {
                        return Ok(Drain::Waiting);
                    }
                    if exited.is_some() && tree_live { return Ok(Drain::Waiting); }
                    // A member invisible to this account may still occupy the
                    // group. Only a complete all-account look can release the pin.
                    let groups = macos_processes::live_groups()?;
                    if exited.is_none() {
                        if groups.contains(&pid) { return Ok(Drain::Waiting); }
                        exited = Some(reap(pid)?);
                        tree.end_group();
                    }
                    if tree_live { return Ok(Drain::Waiting); }
                    let root = directory.parent().ok_or_else(refused)?;
                    // An unresolved host admission keeps its journal. A gap in
                    // ancestry likewise leaves clearance to ended_creation.
                    if unresolved_host(root, &record, &groups)? { return Ok(Drain::Refused); }
                    if settling.followed() { drop_journal(&directory, &journal, &socket_name)?; }
                    Ok(Drain::Finished(exited.ok_or_else(refused)?))
                })();
                match ended {
                    Ok(Drain::Finished(exit)) => return Ok(exit),
                    Ok(Drain::Refused) => return Err(refused()),
                    Ok(Drain::Waiting) => settling.progressed(),
                    Err(error) => if settling.exhausted(Instant::now()) { return Err(error); },
                }
            }
        }
        if !draining {
            while let Ok((stream, _)) = listener.accept() { let _ = probe(stream, &record); }
            if let Some(waiter) = &waiter {
                let remaining = last_tree.map_or(Duration::ZERO, |at| TREE_POLL.saturating_sub(at.elapsed()));
                if !remaining.is_zero() { waiter.wait(remaining); }
            } else {
                std::thread::sleep(DRAIN_POLL);
            }
        } else {
            std::thread::sleep(DRAIN_POLL);
        }
    }
}

enum Drain { Waiting, Refused, Finished(i32) }

/// Observe an exit without releasing the group leader's PID. The direct
/// child cannot be substituted between this call and the group census.
fn exit_pending(pid: i32) -> Result<bool, NativeError> {
    let mut info = unsafe { std::mem::zeroed::<libc::siginfo_t>() };
    let rc = unsafe { libc::waitid(libc::P_PID, pid as _, &mut info,
        libc::WEXITED | libc::WNOHANG | libc::WNOWAIT) };
    if rc == 0 { return Ok(info.si_pid == pid); }
    if std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted { return Ok(false); }
    Err(refused())
}

fn reap(pid: i32) -> Result<i32, NativeError> {
    let mut status = 0;
    if unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) } != pid { return Err(refused()); }
    Ok(if libc::WIFEXITED(status) { libc::WEXITSTATUS(status) }
        else if libc::WIFSIGNALED(status) { 128 + libc::WTERMSIG(status) } else { 125 })
}

/// Follow a managed child and descendants that may have left its group.
/// Keep each process generation, including when an observed parent is later
/// reparented. A numeric PID by itself can outlive its owner many times over.
struct RuntimeTree<'a> {
    child: i32,
    started_at: &'a str,
    group_ended: bool,
    members: BTreeMap<i32, String>,
}

impl<'a> RuntimeTree<'a> {
    fn new(child: i32, started_at: &'a str) -> Self {
        Self { child, started_at, group_ended: false, members: BTreeMap::new() }
    }

    fn end_group(&mut self) {
        self.group_ended = true;
        self.members.remove(&self.child);
    }

    /// Returns whether any live member remains in this successful snapshot.
    fn observe(&mut self, processes: &[macos_processes::Process]) -> bool {
        let by_pid: HashMap<_, _> = processes.iter().map(|p| (p.pid, p)).collect();
        // As in process_group_ended, XNU cannot reuse the leader's PID
        // until its original group has ended. A replacement group can
        // survive its own leader too, so remember this across snapshots.
        if !self.group_ended && by_pid.get(&self.child).is_some_and(|p| p.started_at != self.started_at) {
            self.end_group();
        }
        let mut live = false;
        for process in processes.iter().filter(|p| !p.zombie) {
            let mut current = process;
            for _ in 0..processes.len() {
                let original_group = !self.group_ended
                    && (current.pid == self.child || current.group == self.child);
                // A parent can exit mid-snapshot. The previous successful
                // snapshot bridges this edge exactly once.
                let parent = current.parent_pid;
                let missing_parent = parent > 1 && !by_pid.contains_key(&parent)
                    && ((!self.group_ended && parent == self.child) || self.members.contains_key(&parent));
                if original_group || missing_parent || self.members.get(&current.pid) == Some(&current.started_at) {
                    if self.members.get(&process.pid) != Some(&process.started_at) {
                        self.members.insert(process.pid, process.started_at.clone());
                    }
                    live = true;
                    break;
                }
                if parent <= 1 { break; }
                let Some(ancestor) = by_pid.get(&parent) else { break; };
                current = ancestor;
            }
        }
        // A missing parent from an older snapshot may now be unrelated.
        // Preserve matching zombies only while the kernel still lists them.
        self.members.retain(|pid, start| by_pid.get(pid).is_some_and(|p| p.started_at == *start));
        live
    }
}

fn drop_journal(directory: &Path, journal: &Path, socket_name: &str) -> Result<(), NativeError> {
    let barrier = managed_runtime_context::Barrier::acquire()?;
    fs::remove_file(journal).map_err(|_| refused())?;
    fs::remove_file(directory.join(socket_name)).map_err(|_| refused())?;
    File::open(directory).map_err(|_| refused())?.sync_all().map_err(|_| refused())?;
    drop(barrier);
    Ok(())
}

/// How long an exited runtime may keep failing to verify that its tree ended,
/// or to take the barrier that drops its journal, before it stops and leaves
/// the journal in place. A tree that is still running is waited for as long
/// as it runs; only failures to look count.
const SETTLE_LIMIT: Duration = Duration::from_secs(60);

#[derive(Default)]
struct Settling { failing_since: Option<std::time::Instant>, unfollowed: bool }
impl Settling {
    /// Records one snapshot. A descendant that left the child's group while
    /// a snapshot failed is never observed, and no later one recovers it.
    fn looked(&mut self, verified: bool) { self.unfollowed |= !verified; }
    /// Whether every snapshot so far was verified, so tree closure holds.
    fn followed(&self) -> bool { !self.unfollowed }
    fn progressed(&mut self) { self.failing_since = None; }
    fn exhausted(&mut self, now: std::time::Instant) -> bool {
        now.duration_since(*self.failing_since.get_or_insert(now)) >= SETTLE_LIMIT
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn creation_record_rejects_unknown_fields() {
        assert!(serde_json::from_value::<Record>(serde_json::json!({"pid":1,"trusted":true})).is_err());
    }

    fn process(pid: i32, parent: i32, group: i32) -> macos_processes::Process {
        macos_processes::Process { pid, parent_pid: parent, group, uid: 501, started_at: pid.to_string(),
            executable: "/bin/sh".into(), zombie: false }
    }

    #[test]
    fn the_tree_is_followed_out_of_its_group_until_its_last_member_ends() {
        let mut tree = RuntimeTree::new(10, "10");
        assert!(tree.observe(&[process(12, 11, 12), process(11, 10, 11), process(10, 1, 10),
            process(20, 1, 20)]));
        assert_eq!(tree.members.keys().copied().collect::<Vec<_>>(), [10, 11, 12]);
        assert!(tree.observe(&[process(12, 1, 12), process(20, 1, 20)]));
        assert!(tree.observe(&[process(30, 1, 10)]), "a member of the child's group");
        let mut zombie = process(30, 1, 10);
        zombie.zombie = true;
        assert!(!tree.observe(&[zombie, process(20, 1, 20)]));
        let mut reused = process(12, 1, 12);
        reused.started_at = "later".into();
        assert!(!tree.observe(&[reused]), "another process now holds the pid");
    }

    #[test]
    fn a_reused_parent_cannot_add_its_children_to_the_old_tree() {
        let mut tree = RuntimeTree::new(10, "10");
        assert!(tree.observe(&[process(10, 1, 10), process(11, 10, 11), process(12, 11, 12)]));
        let mut unrelated = process(11, 1, 11);
        unrelated.started_at = "other".into();
        // The escaped child is still ours and can itself launch new work.
        assert!(tree.observe(&[process(14, 12, 14), process(13, 11, 13), unrelated, process(12, 1, 12)]));
        assert!(tree.observe(&[process(13, 1, 13), process(14, 1, 14)]));
        assert!(!tree.observe(&[process(13, 1, 13)]));
        assert!(!tree.members.contains_key(&13));
    }

    #[test]
    fn reuse_ends_the_original_group_even_after_the_replacement_leader_exits() {
        let mut tree = RuntimeTree::new(10, "10");
        assert!(tree.observe(&[process(10, 1, 10), process(11, 10, 11)]));
        let mut replacement = process(10, 1, 10);
        replacement.started_at = "other".into();
        assert!(tree.observe(&[process(20, 1, 10), process(21, 10, 21), replacement, process(11, 1, 11)]));
        assert!(!tree.observe(&[process(20, 1, 10), process(21, 1, 21), process(22, 20, 10)]));
        assert!(!tree.members.contains_key(&10));
        assert!(tree.members.is_empty());
    }

    #[test]
    fn a_missing_parent_keeps_the_hold_until_the_child_ends() {
        let mut tree = RuntimeTree::new(10, "10");
        assert!(tree.observe(&[process(11, 10, 11)]));
        assert!(tree.observe(&[process(12, 11, 12)]));
        assert!(tree.observe(&[process(12, 1, 12)]));
        assert!(!tree.observe(&[]));
    }

    #[test]
    fn a_parent_absent_for_a_whole_snapshot_cannot_adopt_a_later_child() {
        let mut tree = RuntimeTree::new(10, "10");
        assert!(tree.observe(&[process(10, 1, 10), process(11, 10, 11)]));
        assert!(tree.observe(&[process(10, 1, 10)]));
        assert!(!tree.members.contains_key(&11));
        assert!(!tree.observe(&[process(13, 11, 13)]));
    }

    #[test]
    fn leader_gone_between_looks_does_not_reopen_the_drained_group() {
        let mut tree = RuntimeTree::new(10, "10");
        assert!(tree.observe(&[process(10, 1, 10), process(11, 10, 11)]));
        tree.end_group(); // all-account absence proved before reaping
        assert!(tree.observe(&[process(20, 1, 10), process(21, 10, 21), process(11, 1, 11)]));
        assert_eq!(tree.members.keys().copied().collect::<Vec<_>>(), [11]);
        assert!(!tree.observe(&[process(20, 1, 10), process(21, 1, 21)]));
    }

    #[test]
    fn cycles_and_zombies_require_an_original_generation() {
        let mut tree = RuntimeTree::new(10, "10");
        assert!(!tree.observe(&[process(12, 13, 12), process(13, 12, 13)]));
        assert!(tree.observe(&[process(11, 10, 11)]));
        let mut parent = process(11, 1, 11);
        parent.zombie = true;
        assert!(tree.observe(&[process(12, 11, 12), parent.clone()]));
        parent.started_at = "other".into();
        assert!(!tree.observe(&[process(13, 11, 13), parent]));
        assert!(tree.members.is_empty());
    }

    #[test]
    fn the_kernel_keeps_the_leader_waitable_until_the_group_check() {
        let (directory, release) = fixture();
        let (pid, gate) = gated_child(&release, directory.path(), &[]).unwrap();
        assert!(!exit_pending(pid).unwrap());
        unsafe { libc::close(gate); }
        let start = std::time::Instant::now();
        while !exit_pending(pid).unwrap() {
            assert!(start.elapsed() < Duration::from_secs(10));
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(exit_pending(pid).unwrap());
        assert!(!macos_processes::live_groups().unwrap().contains(&pid));
        assert_eq!(reap(pid).unwrap(), 125);
    }

    /// Only a minute of failing to look ends an exited runtime's supervision;
    /// any look that saw its tree starts the minute again.
    #[test]
    fn only_a_minute_of_failures_to_look_ends_settling() {
        let start = std::time::Instant::now();
        let mut settling = Settling::default();
        assert!(!settling.exhausted(start));
        assert!(!settling.exhausted(start + SETTLE_LIMIT - Duration::from_millis(1)));
        settling.progressed();
        assert!(!settling.exhausted(start + SETTLE_LIMIT));
        assert!(settling.exhausted(start + SETTLE_LIMIT * 2));
    }

    /// One failed snapshot keeps the journal for good; later ones that
    /// succeed cannot recover the ancestry it missed.
    #[test]
    fn a_failed_snapshot_keeps_the_journal() {
        let mut settling = Settling::default();
        settling.looked(true);
        assert!(settling.followed());
        settling.looked(false);
        settling.looked(true);
        assert!(!settling.followed());
    }
    #[test]
    fn unsigned_process_never_creates_a_managed_child() {
        assert!(run(&["describe".into()]).is_err());
    }
    fn fixture() -> (tempfile::TempDir, managed_release::Release) {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("nessie-executor.cjs"), "printf started > \"$1\"\n").unwrap();
        let release = managed_release::Release { directory: directory.path().into(), digest: "a".repeat(64),
            node: File::open("/bin/sh").unwrap(), node_digest: "b".repeat(64), handles: Vec::new(),
            version: None, source_commit: None };
        (directory, release)
    }
    #[test]
    fn actual_child_cannot_execute_before_publication_and_eof_refuses_it() {
        let (directory, release) = fixture();
        let marker = directory.path().join("not-started");
        let (pid, gate) = gated_child(&release, directory.path(), &[marker.display().to_string()]).unwrap();
        assert!(!managed_runtime_context::birth(pid).unwrap().is_empty());
        assert!(!marker.exists());
        unsafe { libc::close(gate); }
        let mut status = 0;
        assert_eq!(unsafe { libc::waitpid(pid, &mut status, 0) }, pid);
        assert!(libc::WIFEXITED(status)); assert_eq!(libc::WEXITSTATUS(status), 125);
        assert!(!marker.exists());
    }
    #[test]
    fn actual_child_runs_only_after_creation_gate() {
        let (directory, release) = fixture();
        let marker = directory.path().join("started");
        let (pid, gate) = gated_child(&release, directory.path(), &[marker.display().to_string()]).unwrap();
        assert!(!marker.exists());
        unsafe { let byte = 1_u8; assert_eq!(libc::write(gate, (&byte as *const u8).cast(), 1), 1); libc::close(gate); }
        let mut status = 0;
        assert_eq!(unsafe { libc::waitpid(pid, &mut status, 0) }, pid);
        assert!(libc::WIFEXITED(status)); assert_eq!(libc::WEXITSTATUS(status), 0);
        assert_eq!(fs::read_to_string(marker).unwrap(), "started");
    }
}
