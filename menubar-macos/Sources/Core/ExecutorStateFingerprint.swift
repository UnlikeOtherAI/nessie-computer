import Darwin
import Foundation

/// Cheap native filesystem fingerprint of the state files `describe` reads.
///
/// The background timer compares this before spawning a full Node `describe`
/// process: when nothing in the team's state directory has moved, the menu bar
/// app stays at zero subprocesses and near-zero CPU while idle.
struct ExecutorStateFingerprint: Equatable {
    struct Entry: Equatable {
        let relativePath: String
        let inode: UInt64
        let size: Int64
        let modifiedSeconds: Int
        let modifiedNanoseconds: Int
    }

    static let watchedPaths: [String] = [
        "executor-state.json",
        "owner-pause.json",
        "daemon-connecting",
        "daemon.pid",
        "local-app-start-status.json",
        "existing-coding-sessions.json",
        "team-label.json",
        "program-requests",
        "folder-sync",
        "folder-sync/config.json",
        "folder-sync/status.json",
        "folder-sync/conflicts.json"
    ]

    let entries: [Entry]

    static func read(in stateDirectory: String) -> ExecutorStateFingerprint {
        let base = URL(fileURLWithPath: stateDirectory, isDirectory: true)
        let entries = watchedPaths.compactMap { relative -> Entry? in
            let fullPath = base.appendingPathComponent(relative).path
            var info = stat()
            guard lstat(fullPath, &info) == 0 else { return nil }
            return Entry(
                relativePath: relative,
                inode: info.st_ino,
                size: Int64(info.st_size),
                modifiedSeconds: info.st_mtimespec.tv_sec,
                modifiedNanoseconds: info.st_mtimespec.tv_nsec
            )
        }
        return ExecutorStateFingerprint(entries: entries)
    }
}
