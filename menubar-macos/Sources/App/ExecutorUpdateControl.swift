import Darwin
import Foundation

/// Whether the update helper answers. Every caller shares one count, so a
/// single slow reply never reads as stuck, and two failures in a row do.
@MainActor
final class ComputerUpdateHealth {
    static let shared = ComputerUpdateHealth()
    private(set) var failures = 0
    /// This app re-registered the helper, and the helper has not answered since.
    private(set) var reregistered = false
    private var reported: ComputerUpdateAttention?
    var onChange: (@MainActor (ComputerUpdateAttention?) -> Void)?

    var attention: ComputerUpdateAttention? {
        ComputerUpdateRecovery.attention(
            registration: ComputerUpdateService.registration, factoryReady: ComputerUpdateService.factoryReady,
            failures: failures, reregistered: reregistered,
            registrationFailure: ComputerUpdateService.registrationFailure
        )
    }

    var stuck: Bool { attention == .stuck }

    func record(answered: Bool) {
        failures = answered ? 0 : failures + 1
        if answered { reregistered = false }
        publish()
    }

    /// A `register()` succeeded, waits for approval or was refused.
    func registrationChanged() { publish() }

    /// A re-registered helper starts counting again; it needs a moment to answer.
    func restarted() {
        failures = 0
        reregistered = true
        publish()
    }

    /// Compared with what was last said, not with the moment before: approval
    /// given in System Settings changes the answer between two probes.
    private func publish() {
        let now = attention
        guard now != reported else { return }
        reported = now
        onChange?(now)
    }
}

/// Native control only: a blocked or stopped JavaScript runtime must not hide Updates.
enum ExecutorUpdateControl {
    @MainActor private static let statusProbe = ComputerStatusProbe()
    private static let unavailable = "update.coordinator_unavailable"

    @MainActor
    static func run(_ request: [String: Any]) async throws -> [String: Any] {
        guard let operation = request["operation"] as? String else { throw ExecutorRefusal(unavailable) }
        let fields: Set<String>
        switch operation {
        case "status", "check", "install", "remind": fields = ["operation"]
        case "automatic":
            guard request["enabled"] is Bool else { throw ExecutorRefusal(unavailable) }
            fields = ["operation", "enabled"]
        default: throw ExecutorRefusal(unavailable)
        }
        guard Set(request.keys) == fields else { throw ExecutorRefusal(unavailable) }
        // launchd runs no registered helper, whatever an older process still
        // answers: the person sees why macOS refused, with Try again.
        if operation == "status", case let .registrationFailed(reason) = ComputerUpdateHealth.shared.attention {
            return ComputerUpdateService.registrationFailedStatus(reason)
        }
        let payload = try JSONSerialization.data(withJSONObject: request) + Data([10])
        let runtime = try PackagedRuntime.locate(in: Bundle.main.resourceURL).get()
        let helper = runtime.managedHelperURL() ?? ComputerUpdateService.factory
        do {
            let frame: Data
            if operation == "status" {
                frame = try await statusProbe.read {
                    do {
                        let reply = try await readFrame(helper: helper, payload: payload, deadline: 95)
                        ComputerUpdateHealth.shared.record(answered: true)
                        return reply
                    } catch {
                        ComputerUpdateHealth.shared.record(answered: false)
                        throw error
                    }
                }
            } else {
                frame = try await readFrame(helper: helper, payload: payload, deadline: 10)
            }
            guard let response = try JSONSerialization.jsonObject(with: frame) as? [String: Any] else {
                throw ExecutorRefusal(unavailable)
            }
            return response
        } catch {
            guard operation == "status" else { throw error }
            if ComputerUpdateHealth.shared.attention == .needsApproval { return ComputerUpdateService.approvalStatus() }
            if let setup = ComputerUpdateService.unavailableStatus() { return setup }
            if ComputerUpdateHealth.shared.stuck { return ComputerUpdateService.stuckStatus() }
            throw error
        }
    }

    private static func readFrame(helper: URL, payload: Data, deadline: TimeInterval) async throws -> Data {
        try await withCheckedThrowingContinuation { continuation in
            DispatchQueue.global(qos: .utility).async {
                do {
                    continuation.resume(returning: try exchange(helper: helper, payload: payload, deadline: deadline))
                } catch {
                    continuation.resume(throwing: ExecutorRefusal(unavailable))
                }
            }
        }
    }

    private static func exchange(helper: URL, payload: Data, deadline: TimeInterval) throws -> Data {
        let process = Process()
        process.executableURL = helper
        process.arguments = ["update-control"]
        process.environment = ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "HOME": NSHomeDirectory()]
        process.currentDirectoryURL = URL(fileURLWithPath: NSHomeDirectory())
        let input = Pipe()
        let output = Pipe()
        process.standardInput = input
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        try process.run()
        // This kills only the unprivileged one-shot client. The independent
        // coordinator and any accepted installation continue normally.
        let timeout = DispatchWorkItem {
            if process.isRunning { kill(process.processIdentifier, SIGKILL) }
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + deadline, execute: timeout)
        defer { timeout.cancel() }
        try input.fileHandleForWriting.write(contentsOf: payload)
        try input.fileHandleForWriting.close()
        var frame = Data()
        while frame.count <= 16_384 {
            guard let byte = try output.fileHandleForReading.read(upToCount: 1), !byte.isEmpty else { break }
            frame.append(byte)
            if byte == Data([10]) { break }
        }
        if frame.count > 16_384, process.isRunning { kill(process.processIdentifier, SIGKILL) }
        process.waitUntilExit()
        guard process.terminationStatus == 0, frame.count <= 16_384, frame.last == 10,
              let response = try JSONSerialization.jsonObject(with: frame) as? [String: Any],
              response["error"] == nil else { throw ExecutorRefusal(unavailable) }
        return frame
    }
}

/// A hidden window still needs to alert a person who turned automatic updates off.
@MainActor
final class ExecutorUpdateMonitor {
    private var task: Task<Void, Never>?
    private var announced: String?
    private var resumedPersonalForVersion: String?
    private var wasDraining = false
    private let restart = ExecutorApplicationRestart()

    func start(console: ConsoleWindowController, connections: ExecutorConnections, bringingRuntime: Bool) {
        task = Task { [weak self, weak console, weak connections] in
            if bringingRuntime, let version = ComputerUpdateService.applicationVersion {
                await connections?.holdTeams(until: version) {
                    await ComputerUpdateService.restartAutomatically(for: version)
                }
            }
            while !Task.isCancelled {
                if ComputerRuntimeGate.holds.personalSignIn {
                    try? await Task.sleep(nanoseconds: 250_000_000)
                    continue
                }
                let status = try? await ExecutorUpdateControl.run(["operation": "status"])
                await self?.restartHelperIfNeeded(status, connections: connections)
                var idleSleep = false
                if let status, let self, let console {
                    let version = status["availableVersion"] as? String
                    let phase = status["phase"] as? String
                    let draining = status["draining"] as? Bool == true
                    let installed = status["installedVersion"] as? String ?? ""
                    if phase == "waiting", draining {
                        self.restart.start()
                    }
                    if status["canInstall"] as? Bool == true,
                       !draining || (phase == "restarting" && installed == status["targetVersion"] as? String) {
                        if self.wasDraining || self.resumedPersonalForVersion != installed {
                            self.resumedPersonalForVersion = installed
                            connections?.controllers.forEach { $0.resumePersonalUpdate() }
                        }
                    }
                    self.wasDraining = draining
                    idleSleep = !draining && (phase == nil || phase == "idle" || phase == "available")
                        && ComputerUpdateHealth.shared.failures == 0
                    let notify = status["notify"] as? Bool == true && status["automatic"] as? Bool == false
                        && status["canInstall"] as? Bool == true && version != nil
                    if notify && self.announced != version {
                        self.announced = version
                        console.showUpdate()
                    } else if !notify { self.announced = nil }
                }
                let delaySeconds: UInt64 = idleSleep ? 60 : 15
                try? await Task.sleep(nanoseconds: delaySeconds * 1_000_000_000)
                // A registration macOS refused, by the restart or at launch, is
                // made again here, a bounded number of times for this version.
                ComputerUpdateService.prepare()
            }
        }
    }

    func stop() {
        task?.cancel()
        restart.stop()
    }

    /// An app update never reaches a helper that keeps running; restart it,
    /// and again later while it stays stuck or older than this app. While the
    /// installed runtime is older than this app's, the teams stop meanwhile, or
    /// the helper never finds the machine clear and the old runtime keeps
    /// serving them.
    private func restartHelperIfNeeded(_ status: [String: Any]?, connections: ExecutorConnections?) async {
        // The local stuck and setup states carry no installed version.
        let answer = (status?["installedVersion"] as? String).flatMap { version in
            (status?["phase"] as? String).map { (installedVersion: version, phase: $0) }
        }
        let restarts = ComputerUpdateService.restartRecord
        let failures = ComputerUpdateHealth.shared.failures
        guard let version = ComputerUpdateService.applicationVersion, ComputerUpdateRecovery.shouldRestart(
            enabled: ComputerUpdateService.installed, failures: failures,
            answer: answer, restarts: restarts, now: Date()
        ) else { return }
        let installed = ComputerUpdateService.installedVersion
        if let connections, ComputerUpdateRecovery.adoptsApplicationRuntime(
            installedVersion: installed, phase: answer?.phase, applicationVersion: version
        ) {
            let deferHold = ComputerUpdateRecovery.deferRepeatedHold(
                installed: installed, reported: answer?.installedVersion, failures: failures, restarts: restarts
            ) { last in
                InstalledRuntimeProcess.survived(at: ComputerUpdateService.factory, since: last)
            }
            if deferHold { return }
            await connections.holdTeams(until: version) {
                await ComputerUpdateService.restartAutomatically(for: version)
            }
        } else {
            await ComputerUpdateService.restartAutomatically(for: version)
        }
        ComputerUpdateHealth.shared.restarted()
    }
}
