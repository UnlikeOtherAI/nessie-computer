import Darwin
import Foundation

/// A positive observation can postpone a repeated interruption. It cannot clear
/// a release, signal a process or override the update helper's own checks.
struct InstalledRuntimeProcess: Equatable {
    let pid: Int32
    let owner: uid_t
    let parent: UInt32
    let born: Date

    static func survived(at factory: URL, since last: Date) -> Bool {
        let image = factory.resolvingSymlinksInPath().path
        let owner = getuid()
        var children = [Int32](repeating: 0, count: 8192)
        let bytes = children.withUnsafeMutableBytes {
            proc_listpids(UInt32(PROC_PPID_ONLY), 1, $0.baseAddress, Int32($0.count))
        }
        guard bytes > 0 else { return false }
        return children.prefix(Int(bytes) / MemoryLayout<Int32>.stride).contains { pid in
            guard pid > 1, let process = read(pid) else { return false }
            return process.survived(image: image, owner: owner, since: last,
                                    executable: executable, current: read)
        }
    }

    func survived(image: String, owner user: uid_t, since last: Date,
                  executable: (Int32) -> String?, current: (Int32) -> Self?) -> Bool {
        parent == 1 && owner == user && born < last && executable(pid) == image && current(pid) == self
    }

    static func read(_ pid: Int32) -> Self? {
        var info = proc_bsdinfo()
        let size = Int32(MemoryLayout<proc_bsdinfo>.size)
        guard pid > 1, proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size,
              info.pbi_pid == UInt32(pid), info.pbi_status != 5, // SZOMB
              info.pbi_start_tvsec > 0, info.pbi_start_tvusec < 1_000_000 else { return nil }
        let start = Double(info.pbi_start_tvsec) + Double(info.pbi_start_tvusec) / 1_000_000
        return Self(pid: pid, owner: info.pbi_uid, parent: info.pbi_ppid,
                    born: Date(timeIntervalSince1970: start))
    }

    static func executable(_ pid: Int32) -> String? {
        var buffer = [UInt8](repeating: 0, count: 4096)
        let count = buffer.withUnsafeMutableBytes { proc_pidpath(pid, $0.baseAddress, UInt32($0.count)) }
        guard count > 0, count < Int32(buffer.count) else { return nil }
        return String(bytes: buffer.prefix(Int(count)), encoding: .utf8)
    }
}
