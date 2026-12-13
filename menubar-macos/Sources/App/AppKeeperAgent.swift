import Darwin
import Foundation

/// Keeps this app's launch agent (`AppKeeper`) in step with **Open Nessie
/// Computer when I log in**. Quit removes it, and the next start puts it back.
enum AppKeeperAgent {
    private static let queue = DispatchQueue(label: "com.unlikeotherai.nessie.executor.app-keeper", qos: .utility)

    /// Installs the agent while the setting is on and removes it when it is
    /// off. Called when the app starts and whenever the setting changes;
    /// `launchctl` answers within a moment, off the main thread.
    static func sync(enabled: Bool) {
        guard let plan = AppKeeper.plan(
            bundlePath: Bundle.main.bundlePath, home: NSHomeDirectory(), isDevelopmentBuild: AppBuild.isDevelopment
        ) else { return }
        queue.async { apply(plan, enabled: enabled) }
    }

    /// The same, finished before it returns: for Quit, and for a command that
    /// exits next.
    static func syncNow(enabled: Bool) {
        guard let plan = AppKeeper.plan(
            bundlePath: Bundle.main.bundlePath, home: NSHomeDirectory(), isDevelopmentBuild: AppBuild.isDevelopment
        ) else { return }
        queue.sync { apply(plan, enabled: enabled) }
    }

    private static func apply(_ plan: AppKeeper, enabled: Bool) {
        let domain = "gui/\(getuid())"
        let service = "\(domain)/\(AppKeeper.label)"
        guard enabled else {
            _ = launchctl(["bootout", service])
            try? FileManager.default.removeItem(atPath: plan.path)
            return
        }
        let folders = [plan.path, plan.log].map { ($0 as NSString).deletingLastPathComponent } + [plan.folder]
        for folder in folders {
            try? FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)
        }
        let current = try? String(contentsOfFile: plan.path, encoding: .utf8)
        let loaded = launchctl(["print", service])
        if current == plan.contents, loaded { return }
        guard (try? plan.contents.write(toFile: plan.path, atomically: true, encoding: .utf8)) != nil else { return }
        // A loaded agent keeps the property list it was loaded with.
        if loaded { _ = launchctl(["bootout", service]) }
        _ = launchctl(["bootstrap", domain, plan.path])
    }

    /// Whether `launchctl` accepted the request.
    private static func launchctl(_ arguments: [String]) -> Bool {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        process.arguments = arguments
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        do { try process.run() } catch { return false }
        process.waitUntilExit()
        return process.terminationStatus == 0
    }
}
