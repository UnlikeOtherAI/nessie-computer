//! Independent libproc generations and retained kernel exit observations.
use crate::{kernel_context, protocol::NativeError};
use std::{ffi::CStr, fs::File, os::fd::{AsRawFd, FromRawFd}, path::PathBuf};

extern "C" {
    fn proc_listpids(kind: u32, info: u32, buffer: *mut libc::c_void, size: i32) -> i32;
    fn proc_pidpath(pid: i32, buffer: *mut libc::c_void, size: u32) -> i32;
}
fn refused() -> NativeError { NativeError::new("EXECUTOR_MACOS_PROCESS_UNVERIFIED") }

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Process {
    pub pid: i32,
    pub parent_pid: i32,
    pub group: i32,
    pub uid: u32,
    pub started_at: String,
    pub executable: PathBuf,
    pub zombie: bool,
}

/// How long an ending process may take to read as a zombie or as gone.
const ENDING_READS: u32 = 100;

/// The full kernel record; `None` once the process is gone.
fn record(pid: i32) -> Result<Option<libc::proc_bsdinfo>, NativeError> {
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as i32;
    if unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, info.as_mut_ptr().cast(), size) } != size {
        return if std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) { Ok(None) }
            else { Err(refused()) };
    }
    let info = unsafe { info.assume_init() };
    if info.pbi_pid != pid as u32 { return Err(refused()); }
    Ok(Some(info))
}

/// The image path, or the errno that refused it.
fn image(pid: i32) -> Result<PathBuf, Option<i32>> {
    let mut path = vec![0_i8; 4096]; // PROC_PIDPATHINFO_MAXSIZE
    let read = unsafe { proc_pidpath(pid, path.as_mut_ptr().cast(), path.len() as u32) };
    if read <= 0 { return Err(std::io::Error::last_os_error().raw_os_error()); }
    unsafe { CStr::from_ptr(path.as_ptr()) }.to_str().map(PathBuf::from).map_err(|_| None)
}

pub fn information(pid: i32) -> Result<Option<Process>, NativeError> {
    if pid <= 0 { return Err(refused()); }
    let mut reads = 0;
    loop {
        let Some(info) = record(pid)? else { return Ok(None) };
        let zombie = info.pbi_status == 5; // sys/proc.h SZOMB
        let executable = if zombie { PathBuf::new() } else {
            match image(pid) {
                Ok(path) => path,
                // XNU releases an ending process's image before it marks the
                // process a zombie, answering ESRCH in between, and a process
                // in exec has no image path for a moment (ENOENT). Read the
                // record again until it is a zombie, gone or its new image:
                // helpers that other apps start and end many times a second
                // otherwise refused every snapshot, and a refusal ended the
                // runtime that took it, as did every command a runtime started.
                Err(Some(errno)) if reads < ENDING_READS && (errno == libc::ESRCH
                    || errno == libc::ENOENT && product_name(command(&info.pbi_comm)?)) => {
                    reads += 1;
                    std::thread::sleep(std::time::Duration::from_millis(1));
                    continue;
                }
                // A live process whose image was replaced on disk (a browser
                // helper after its app updated) has no path. It cannot be a
                // product process, so it stays in the tree with no executable
                // rather than hiding it.
                Err(Some(libc::ENOENT)) if !product_name(command(&info.pbi_comm)?) => PathBuf::new(),
                Err(_) => return Err(refused()),
            }
        };
        if !zombie && !executable.as_os_str().is_empty() && !executable.is_absolute() { return Err(refused()); }
        return Ok(Some(Process { pid, parent_pid: info.pbi_ppid as i32, group: info.pbi_pgid as i32,
            uid: info.pbi_uid, started_at: kernel_context::started(&info)?, executable, zombie }));
    }
}

/// The kernel's command name. A name of `MAXCOMLEN` characters fills the
/// record's field with no terminator, as `nessie-executor-native` does
/// (`nessie-executor-`), so the whole field is then the name.
fn command(name: &[libc::c_char]) -> Result<&str, NativeError> {
    let bytes = unsafe { std::slice::from_raw_parts(name.as_ptr().cast::<u8>(), name.len()) };
    let end = bytes.iter().position(|byte| *byte == 0).unwrap_or(bytes.len());
    std::str::from_utf8(&bytes[..end]).map_err(|_| refused())
}

/// Names a Node or product process may carry. Such a process is observed in
/// full or the snapshot is refused.
fn product_name(name: &str) -> bool {
    ["node", "nodejs", "Nessie", "nessie", "Nessie Executor"].contains(&name) || name.starts_with("nessie-executor")
}

/// Every process id, refusing a filled buffer: a truncated list cannot establish absence.
fn pids() -> Result<Vec<i32>, NativeError> {
    let mut pids = vec![0_i32; 65_536];
    let capacity = (pids.len() * std::mem::size_of::<i32>()) as i32;
    let bytes = unsafe { proc_listpids(1, 0, pids.as_mut_ptr().cast(), capacity) };
    if bytes <= 0 || bytes >= capacity || bytes % 4 != 0 { return Err(refused()); }
    Ok(pids.into_iter().take(bytes as usize / 4).filter(|pid| *pid > 0).collect())
}

/// The image of every live process one account runs. A process that ends, or
/// whose image cannot be read, while the list is taken is left out.
pub fn images_of(uid: u32) -> Result<Vec<PathBuf>, NativeError> {
    let mut pids = vec![0_i32; 16_384];
    let capacity = (pids.len() * std::mem::size_of::<i32>()) as i32;
    // libproc.h PROC_UID_ONLY
    let bytes = unsafe { proc_listpids(4, uid, pids.as_mut_ptr().cast(), capacity) };
    if bytes <= 0 || bytes >= capacity || bytes % 4 != 0 { return Err(refused()); }
    Ok(pids.into_iter().take(bytes as usize / 4).filter(|pid| *pid > 0)
        .filter_map(|pid| image(pid).ok()).collect())
}

/// The short record, readable for every account's process; `None` once it is gone.
/// The full record is refused (EPERM) for other users, including Root daemons.
fn short(pid: i32) -> Result<Option<libc::proc_bsdshortinfo>, NativeError> {
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdshortinfo>::zeroed();
    let size = std::mem::size_of::<libc::proc_bsdshortinfo>() as i32;
    if unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDT_SHORTBSDINFO, 0, info.as_mut_ptr().cast(), size) } != size {
        if std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) { return Ok(None); }
        return Err(refused());
    }
    Ok(Some(unsafe { info.assume_init() }))
}

/// The process groups that still hold a live process of any account. Unlike
/// `all`, which keeps to the caller's account, this sees a descendant another
/// account's command left behind, so a Root caller can rule out a surviving group.
pub fn live_groups() -> Result<std::collections::HashSet<i32>, NativeError> {
    let mut groups = std::collections::HashSet::new();
    for pid in pids()? {
        // sys/proc.h SZOMB
        if let Some(info) = short(pid)? { if info.pbsi_status != 5 { groups.insert(info.pbsi_pgid as i32); } }
    }
    Ok(groups)
}

pub fn all() -> Result<Vec<Process>, NativeError> {
    let own = unsafe { libc::getuid() };
    let mut found = Vec::new();
    for pid in pids()? {
        let Some(info) = short(pid)? else { continue };
        if info.pbsi_uid != own {
            if info.pbsi_uid != 0 { continue; }
            // Root system daemons are irrelevant; an elevated Node/product
            // process can access private credentials and must be observed.
            if !product_name(command(&info.pbsi_comm)?) { continue; }
        }
        if let Some(process) = information(pid)? { found.push(process); }
    }
    Ok(found)
}

/// Every process id for one UID, refusing a filled buffer: a truncated list cannot establish absence.
fn pids_of_uid(uid: u32) -> Result<Vec<i32>, NativeError> {
    let mut pids = vec![0_i32; 16_384];
    let capacity = (pids.len() * std::mem::size_of::<i32>()) as i32;
    // libproc.h PROC_UID_ONLY
    let bytes = unsafe { proc_listpids(4, uid, pids.as_mut_ptr().cast(), capacity) };
    if bytes < 0 || bytes >= capacity || bytes % 4 != 0 { return Err(refused()); }
    Ok(pids.into_iter().take(bytes as usize / 4).filter(|pid| *pid > 0).collect())
}

/// Process IDs visible to supervision: the caller's own UID and (when non-root) UID 0.
fn supervised_pids(own: u32) -> Result<Vec<i32>, NativeError> {
    let mut list = pids_of_uid(own)?;
    if own != 0 { list.extend(pids_of_uid(0)?); }
    Ok(list)
}

/// Tree-only snapshot for runtime descendant supervision. Omits `proc_pidpath`
/// lookups (leaving `executable` empty) because supervision only tracks pid,
/// parent, process group, birth generation and zombie state.
pub fn tree() -> Result<Vec<Process>, NativeError> {
    let own = unsafe { libc::getuid() };
    let mut found = Vec::new();
    for pid in supervised_pids(own)? {
        let Some(info) = short(pid)? else { continue };
        if info.pbsi_uid != own {
            if info.pbsi_uid != 0 { continue; }
            if !product_name(command(&info.pbsi_comm)?) { continue; }
        }
        let Some(full) = record(pid)? else { continue };
        found.push(Process {
            pid,
            parent_pid: full.pbi_ppid as i32,
            group: full.pbi_pgid as i32,
            uid: full.pbi_uid,
            started_at: kernel_context::started(&full)?,
            executable: PathBuf::new(),
            zombie: full.pbi_status == 5, // sys/proc.h SZOMB
        });
    }
    Ok(found)
}

/// Targeted tree snapshot for a managed runtime: reads cheap `short` records
/// for the caller's UID (plus root product processes) and calls `record` only
/// on processes relevant to the managed child or already tracked members.
pub fn tree_for(
    child: i32,
    group_ended: bool,
    members: &std::collections::BTreeMap<i32, String>,
) -> Result<Vec<Process>, NativeError> {
    let own = unsafe { libc::getuid() };
    let mut shorts = std::collections::HashMap::<i32, libc::proc_bsdshortinfo>::new();
    for pid in supervised_pids(own)? {
        let Some(info) = short(pid)? else { continue };
        if info.pbsi_uid != own {
            if info.pbsi_uid != 0 { continue; }
            if !product_name(command(&info.pbsi_comm)?) { continue; }
        }
        shorts.insert(pid, info);
    }
    let mut relevant = std::collections::HashSet::<i32>::new();
    if shorts.contains_key(&child) { relevant.insert(child); }
    for &pid in members.keys() {
        if shorts.contains_key(&pid) { relevant.insert(pid); }
    }
    for (&pid, info) in &shorts {
        if info.pbsi_status == 5 { continue; }
        let mut cur = info;
        let mut chain = Vec::new();
        for _ in 0..shorts.len() {
            chain.push(cur.pbsi_pid as i32);
            let orig_group = !group_ended && (cur.pbsi_pid as i32 == child || cur.pbsi_pgid as i32 == child);
            let parent = cur.pbsi_ppid as i32;
            let missing_parent = parent > 1 && !shorts.contains_key(&parent)
                && ((!group_ended && parent == child) || members.contains_key(&parent));
            if orig_group || missing_parent || members.contains_key(&(cur.pbsi_pid as i32)) {
                relevant.extend(chain);
                break;
            }
            if parent <= 1 { break; }
            let Some(anc) = shorts.get(&parent) else { break; };
            cur = anc;
        }
        let _ = pid;
    }
    let mut found = Vec::with_capacity(relevant.len());
    for pid in relevant {
        let Some(full) = record(pid)? else { continue };
        found.push(Process {
            pid,
            parent_pid: full.pbi_ppid as i32,
            group: full.pbi_pgid as i32,
            uid: full.pbi_uid,
            started_at: kernel_context::started(&full)?,
            executable: PathBuf::new(),
            zombie: full.pbi_status == 5, // sys/proc.h SZOMB
        });
    }
    Ok(found)
}

/// Event-driven waiter for a managed runtime supervisor: blocks in `kqueue`
/// until the child exits, a probe connects on the listener, or the timeout elapses.
pub struct SupervisorWaiter(File);
impl SupervisorWaiter {
    pub fn new(child_pid: i32, listener_fd: i32) -> Result<Self, NativeError> {
        let fd = unsafe { libc::kqueue() };
        if fd < 0 { return Err(refused()); }
        let file = unsafe { File::from_raw_fd(fd) };
        if unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } != 0 { return Err(refused()); }
        let events = [
            libc::kevent {
                ident: listener_fd as libc::uintptr_t, filter: libc::EVFILT_READ,
                flags: libc::EV_ADD | libc::EV_CLEAR, fflags: 0, data: 0, udata: std::ptr::null_mut(),
            },
            libc::kevent {
                ident: child_pid as libc::uintptr_t, filter: libc::EVFILT_PROC,
                flags: libc::EV_ADD | libc::EV_ONESHOT, fflags: libc::NOTE_EXIT, data: 0, udata: std::ptr::null_mut(),
            },
        ];
        // Ignore ESRCH on EVFILT_PROC if the child already exited before registration;
        // the caller checks `exit_pending` immediately after wait or before waiting.
        let _ = unsafe { libc::kevent(fd, events.as_ptr(), 1, std::ptr::null_mut(), 0, std::ptr::null()) };
        let _ = unsafe { libc::kevent(fd, events[1..].as_ptr(), 1, std::ptr::null_mut(), 0, std::ptr::null()) };
        Ok(Self(file))
    }

    pub fn wait(&self, timeout: std::time::Duration) {
        let mut out = [std::mem::MaybeUninit::<libc::kevent>::zeroed(); 4];
        let ts = libc::timespec {
            tv_sec: timeout.as_secs() as libc::time_t,
            tv_nsec: timeout.subsec_nanos() as libc::c_long,
        };
        let _ = unsafe { libc::kevent(self.0.as_raw_fd(), std::ptr::null(), 0, out.as_mut_ptr().cast(), 4, &ts) };
    }
}

pub struct Observations(File);
impl Observations {
    pub fn new() -> Result<Self, NativeError> {
        let descriptor = unsafe { libc::kqueue() };
        if descriptor < 0 { return Err(refused()); }
        let file = unsafe { File::from_raw_fd(descriptor) };
        if unsafe { libc::fcntl(descriptor, libc::F_SETFD, libc::FD_CLOEXEC) } != 0 { return Err(refused()); }
        Ok(Self(file))
    }
    pub fn retain(&self, process: &Process) -> Result<(), NativeError> {
        let event = libc::kevent { ident: process.pid as libc::uintptr_t, filter: libc::EVFILT_PROC,
            flags: libc::EV_ADD | libc::EV_CLEAR, fflags: libc::NOTE_EXIT, data: 0, udata: std::ptr::null_mut() };
        if unsafe { libc::kevent(self.0.as_raw_fd(), &event, 1, std::ptr::null_mut(), 0, std::ptr::null()) } < 0
            || information(process.pid)?.as_ref().map(|live| &live.started_at) != Some(&process.started_at) {
            return Err(refused());
        }
        Ok(())
    }
    pub fn unchanged(&self) -> Result<(), NativeError> {
        let mut event = std::mem::MaybeUninit::<libc::kevent>::zeroed();
        let timeout = libc::timespec { tv_sec: 0, tv_nsec: 0 };
        if unsafe { libc::kevent(self.0.as_raw_fd(), std::ptr::null(), 0, event.as_mut_ptr(), 1, &timeout) } != 0 {
            return Err(refused());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn live_kernel_snapshot_retains_exact_generation() {
        let pid = std::process::id() as i32;
        let own = information(pid).unwrap().unwrap();
        assert_eq!(own.uid, unsafe { libc::getuid() });
        assert_eq!(own.started_at, kernel_context::birth(pid).unwrap());
        assert!(own.executable.is_absolute());
        let observations = Observations::new().unwrap();
        observations.retain(&own).unwrap();
        observations.unchanged().unwrap();
        assert!(information(i32::MAX).unwrap().is_none());
    }

    #[test]
    fn snapshot_includes_this_process_while_root_daemons_exist() {
        // launchd is always a Root process whose full record is refused to
        // ordinary users; the snapshot must still succeed and see itself.
        let pid = std::process::id() as i32;
        let table = all().unwrap();
        assert!(table.iter().any(|process| process.pid == pid && process.executable.is_absolute()));
        assert!(table.iter().all(|process| process.uid == unsafe { libc::getuid() } || process.uid == 0));
        let light = tree().unwrap();
        assert!(light.iter().any(|process| {
            process.pid == pid
                && !process.zombie
                && process.started_at == kernel_context::birth(pid).unwrap()
        }));
        let targeted = tree_for(pid, false, &std::collections::BTreeMap::new()).unwrap();
        assert!(targeted.iter().any(|process| {
            process.pid == pid
                && !process.zombie
                && process.started_at == kernel_context::birth(pid).unwrap()
        }));
        assert!(targeted.len() <= light.len());
    }

    /// Read throughout its exit, as a snapshot reads the helpers other apps
    /// end, a process is live, a zombie or gone, never refused.
    #[test]
    fn a_process_read_throughout_its_exit_is_never_refused() {
        for _ in 0..300 {
            let mut child = std::process::Command::new("/usr/bin/true").spawn().unwrap();
            let pid = child.id() as i32;
            while information(pid).unwrap().is_some_and(|process| !process.zombie) {}
            child.wait().unwrap();
        }
    }

    #[test]
    fn snapshots_hold_while_processes_start_and_end() {
        use std::sync::{atomic::{AtomicBool, Ordering}, Arc};
        // A shell named like the product that replaces itself: its record
        // keeps the product name while exec leaves it without an image path.
        let directory = tempfile::tempdir().unwrap();
        let product = directory.path().join("nessie-executor-churn");
        std::fs::copy("/bin/zsh", &product).unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let churn = { let stop = stop.clone(); std::thread::spawn(move || while !stop.load(Ordering::Relaxed) {
            std::process::Command::new("/usr/bin/true").status().unwrap();
            std::process::Command::new(&product).args(["-c", "exec /usr/bin/true"]).status().unwrap();
        }) };
        let started = std::time::Instant::now();
        let mut snapshots = Ok(0);
        while snapshots.is_ok() && started.elapsed() < std::time::Duration::from_secs(3) {
            snapshots = all().and_then(|_| live_groups()).map(|_| snapshots.unwrap() + 1);
        }
        stop.store(true, Ordering::Relaxed);
        churn.join().unwrap();
        assert!(snapshots.unwrap() > 0);
    }

    #[test]
    fn product_names_are_never_unnamed() {
        for name in ["node", "nodejs", "Nessie", "Nessie Executor", "nessie-executor-native"] {
            assert!(product_name(name), "{name}");
        }
        for name in ["browser_crashpa", "launchd", "nodes", ""] { assert!(!product_name(name), "{name}"); }
        // MAXCOMLEN characters fill the field with no terminator.
        let full = b"nessie-executor-".map(|byte| byte as libc::c_char);
        assert_eq!(command(&full).unwrap(), "nessie-executor-");
        assert!(product_name(command(&full).unwrap()));
        assert_eq!(command(&[b'n' as libc::c_char, 0, b'x' as libc::c_char]).unwrap(), "n");
        assert!(command(&[0xff_u8 as libc::c_char, 0]).is_err());
    }
}
