import Darwin
import Foundation

/// Runs the bundled CLI. This is the app's only door to executor state: it reads
/// through `describe` and writes through `configure`, and it has no code path
/// that opens `executor-state.json`.
struct ExecutorProcessRunner {
    let runtime: PackagedRuntime
    let isDevelopmentBuild: Bool

    struct Completion {
        let standardOutput: String
        let standardError: String
        let terminationReason: Process.TerminationReason
        let terminationStatus: Int32

        var succeeded: Bool { terminationReason == .exit && terminationStatus == 0 }
    }

    /// The child's environment, built key by key rather than inherited wholesale
    /// so nothing a person's shell profile happens to export reaches the daemon.
    private var childEnvironment: [String: String] {
        var environment: [String: String] = [
            "HOME": NSHomeDirectory(),
            "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
            "NESSIE_EXECUTOR_PACKAGED_CLI": "1",
            // Which supervisor owns this executor decides which controls a person
            // is offered in Nessie. A menu bar app is a desktop supervisor: its
            // daemon is a child process that dies with the app, not a service.
            "NESSIE_EXECUTOR_SUPERVISOR": "desktop"
        ]
        let inherited = ProcessInfo.processInfo.environment
        for name in ["USER", "LOGNAME", "SHELL", "LANG", "__CF_USER_TEXT_ENCODING", "TMPDIR"] {
            environment[name] = inherited[name]
        }
        if let dsn = ErrorReporting.validatedDSN {
            environment[ErrorReporting.dsnKey] = dsn
        }
        if isDevelopmentBuild {
            environment["NESSIE_EXECUTOR_ALLOW_LOCAL_API"] = "1"
        }
        return environment
    }

    func process(for invocation: ExecutorCLIInvocation) -> Process {
        let process = Process()
        let activity = [
            "serve", "serve-direct-local-inference", "personal-chatgpt-credential", "personal-chatgpt-local"
        ]
            .contains(invocation.arguments.first ?? "")
        let required = !isDevelopmentBuild && activity ? ComputerUpdateService.factory : nil
        if let creator = runtime.managedHelperURL() ?? required {
            process.executableURL = creator
            process.arguments = ["managed-runtime", "--"] + invocation.arguments
        } else {
            process.executableURL = runtime.nodeURL
            process.arguments = [runtime.bundleURL.path] + invocation.arguments
        }
        process.environment = childEnvironment
        process.currentDirectoryURL = URL(fileURLWithPath: NSHomeDirectory())
        return process
    }

    /// Runs to completion and collects both streams. Standard error is carried
    /// back because the CLI's refusals are the wording a person must read — an
    /// app that replaced them with "something went wrong" would be hiding the
    /// only explanation that exists.
    func run(_ invocation: ExecutorCLIInvocation) throws -> Completion {
        let process = process(for: invocation)
        let output = Pipe()
        let errors = Pipe()
        process.standardOutput = output
        process.standardError = errors
        let input = invocation.standardInput.map { _ in Pipe() }
        if let input {
            process.standardInput = input
        } else {
            process.standardInput = FileHandle.nullDevice
        }
        var pipes = try ExecutorProcessOutput(
            output: output.fileHandleForReading,
            errors: errors.fileHandleForReading,
            input: input?.fileHandleForWriting,
            payload: invocation.standardInput
        )
        try process.run()
        defer {
            if process.isRunning { kill(process.processIdentifier, SIGKILL) }
        }
        try pipes.collect(from: process)
        // Preserve readable CLI diagnostics even when a child emits malformed UTF-8.
        // swiftlint:disable optional_data_string_conversion
        return Completion(
            standardOutput: String(decoding: pipes.stdout, as: UTF8.self),
            standardError: String(decoding: pipes.stderr, as: UTF8.self),
            terminationReason: process.terminationReason,
            terminationStatus: process.terminationStatus
        )
        // swiftlint:enable optional_data_string_conversion
    }

    /// The same run off the main thread, for callers that await it.
    func runAsync(_ invocation: ExecutorCLIInvocation) async throws -> Completion {
        try await withCheckedThrowingContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                do {
                    continuation.resume(returning: try run(invocation))
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    /// The standard output of a run that must succeed; its refusal otherwise.
    func output(_ invocation: ExecutorCLIInvocation) async throws -> Data {
        let completion = try await runAsync(invocation)
        guard completion.succeeded else {
            throw Self.refusal(from: completion, fallback: Word.changeRefused.text)
        }
        return Data(completion.standardOutput.utf8)
    }

    /// Describe and pairing decode only successful CLI replies. Launch errors
    /// and invalid replies use different typed fault codes; refusal text stays in the UI.
    static func decode<Description>(
        _ completion: Completion,
        fault: ErrorReporting.Fault,
        using decode: (Data) throws -> Description
    ) -> Description? {
        guard completion.succeeded else { return nil }
        do {
            return try decode(Data(completion.standardOutput.utf8))
        } catch {
            ErrorReporting.capture(fault)
            return nil
        }
    }

    func run(
        _ invocation: ExecutorCLIInvocation, launchFault: ErrorReporting.Fault,
        signalFault: ErrorReporting.Fault
    ) -> Completion? {
        do {
            let completion = try run(invocation)
            if completion.terminationReason == .uncaughtSignal {
                ErrorReporting.capture(signalFault, osCode: Int(completion.terminationStatus))
            }
            return completion
        } catch {
            ErrorReporting.capture(launchFault, osCode: (error as NSError).code)
            return nil
        }
    }

    /// The refusal a completion carries, preferring the CLI's own last line.
    static func refusal(from completion: Completion, fallback: String) -> ExecutorRefusal {
        let line = completion.standardError
            .split(whereSeparator: \.isNewline)
            .last
            .map(String.init)?
            .trimmingCharacters(in: .whitespaces)
        return ExecutorRefusal(line.flatMap { $0.isEmpty ? nil : $0 } ?? fallback)
    }

    func launchDaemon(stateDirectory: String) -> (process: Process, parentLiveness: FileHandle)? {
        do {
            return try spawnDaemon(stateDirectory: stateDirectory)
        } catch {
            ErrorReporting.capture(.daemonLaunch, osCode: (error as NSError).code)
            return nil
        }
    }

    /// Spawns `serve` and keeps the write end of its standard input. Holding that
    /// handle is the supervision: the daemon watches the pipe and tears every
    /// guest session down when it closes, so it cannot outlive this app. The same
    /// contract `desktop/src-tauri/src/executor_companion/runtime.rs` uses.
    /// Its output goes to the team's log, which Settings → Help opens.
    func spawnDaemon(stateDirectory: String) throws -> (process: Process, parentLiveness: FileHandle) {
        let process = process(for: ExecutorCLI.serve(stateDirectory: stateDirectory))
        let liveness = Pipe()
        let log = DaemonLog.handle(for: stateDirectory)
        process.standardInput = liveness
        process.standardOutput = log ?? FileHandle.nullDevice
        process.standardError = log ?? FileHandle.nullDevice
        defer { try? log?.close() }
        try process.run()
        return (process, liveness.fileHandleForWriting)
    }
}
