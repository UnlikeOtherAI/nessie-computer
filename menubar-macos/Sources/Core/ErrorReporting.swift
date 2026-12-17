import Foundation

/// An allowlisted Sentry event envelope. Callers cannot supply text, errors, or context.
final class ErrorReporting: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    enum Fault: String {
        case consoleProvisionalNavigation = "console.provisional_navigation_failed"
        case consoleNavigation = "console.navigation_failed"
        case consoleResource = "console.resource_missing"
        case consoleJavaScript = "console.javascript_failed"
        case consoleWebProcess = "console.web_content_process_terminated"
        case describeLaunch = "describe.launch_failed"
        case describeSignal = "describe.unexpected_signal"
        case describeDecode = "describe.decode_failed"
        case pairingLaunch = "pairing.launch_failed"
        case pairingSignal = "pairing.unexpected_signal"
        case pairingDecode = "pairing.decode_failed"
        case connectLaunch = "connect.launch_failed"
        case connectSignal = "connect.unexpected_signal"
        case daemonLaunch = "daemon.launch_failed"
        case daemonExit = "daemon.unexpected_exit"
        case daemonSignal = "daemon.unexpected_signal"
    }

    private static let component = "executor-macos-menubar"
    static let dsnKey = "NESSIE_EXECUTOR_SENTRY_DSN"
    static let validatedDSN: String? = {
        let value = ProcessInfo.processInfo.environment[dsnKey] ?? Bundle.main.object(forInfoDictionaryKey: dsnKey)
            as? String
        guard let value, Destination(value) != nil else { return nil }
        return value.trimmingCharacters(in: .whitespacesAndNewlines)
    }()

    private static let configured: ErrorReporting? = {
        guard let validatedDSN, let destination = Destination(validatedDSN) else { return nil }
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
        return ErrorReporting(destination: destination, version: version)
    }()

    private let destination: Destination
    private let release: String?
    private let lock = NSLock()
    private var sent = [Fault: TimeInterval]()
    private var inFlight = Set<Fault>()
    private var limitedUntil: TimeInterval = 0
    private var session: URLSession?

    private init(destination: Destination, version: String?) {
        self.destination = destination
        if let version, version.range(of: #"^[0-9]+(\.[0-9]+){1,3}$"#, options: .regularExpression) != nil {
            release = "\(Self.component)@\(version)"
        } else {
            release = nil
        }
        super.init()
    }

    static func capture(_ fault: Fault, osCode: Int? = nil) {
        configured?.send(fault, osCode: osCode)
    }

    private func transport(for fault: Fault) -> URLSession? {
        lock.lock()
        defer { lock.unlock() }
        let now = ProcessInfo.processInfo.systemUptime
        sent = sent.filter { now - $0.value < 300 }
        guard now >= limitedUntil, sent[fault] == nil, !inFlight.contains(fault),
              sent.values.filter({ now - $0 < 60 }).count + inFlight.count < 8 else { return nil }
        inFlight.insert(fault)

        if let session { return session }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.urlCredentialStorage = nil
        configuration.urlCache = nil
        configuration.timeoutIntervalForRequest = 5
        configuration.timeoutIntervalForResource = 10
        let transport = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
        session = transport
        return transport
    }

    private func send(_ fault: Fault, osCode: Int?) {
        guard let transport = transport(for: fault) else { return }
        let eventID = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        var tags = ["component": Self.component, "fault_code": fault.rawValue]
        if let osCode { tags["os_code"] = String(osCode) }
        let now = Date()
        var event: [String: Any] = [
            "event_id": eventID,
            "timestamp": now.timeIntervalSince1970,
            "platform": "native",
            "level": "error",
            "message": fault.rawValue,
            "fingerprint": [Self.component, fault.rawValue],
            "tags": tags
        ]
        if let release { event["release"] = release }
        let envelope = ["event_id": eventID, "sent_at": ISO8601DateFormatter().string(from: now)]
        guard let header = try? JSONSerialization.data(withJSONObject: envelope),
              let payload = try? JSONSerialization.data(withJSONObject: event),
              let item = try? JSONSerialization.data(withJSONObject: ["type": "event", "length": payload.count])
        else {
            finish(fault, response: nil, delivered: false)
            return
        }
        var request = URLRequest(url: destination.endpoint)
        request.httpMethod = "POST"
        request.setValue("application/x-sentry-envelope", forHTTPHeaderField: "Content-Type")
        let authorization = "Sentry sentry_version=7, sentry_key=\(destination.publicKey)"
        request.setValue(authorization, forHTTPHeaderField: "X-Sentry-Auth")
        let separator = Data([0x0A])
        request.httpBody = header + separator + item + separator + payload + separator
        transport.dataTask(with: request) { [weak self] _, response, error in
            self?.finish(fault, response: response as? HTTPURLResponse, delivered: error == nil)
        }.resume()
    }

    private func finish(_ fault: Fault, response: HTTPURLResponse?, delivered: Bool) {
        let delay = response.map(Self.retryDelay) ?? 0
        lock.lock()
        defer { lock.unlock() }
        inFlight.remove(fault)
        let now = ProcessInfo.processInfo.systemUptime
        limitedUntil = max(limitedUntil, now + delay)
        if delivered, let response, (200..<300).contains(response.statusCode) {
            sent[fault] = now
        }
    }

    private static func retryDelay(_ response: HTTPURLResponse) -> TimeInterval {
        let categoryLimit = response.value(forHTTPHeaderField: "X-Sentry-Rate-Limits")?
            .split(separator: ",").compactMap { quota -> TimeInterval? in
                let fields = quota.split(separator: ":", omittingEmptySubsequences: false)
                guard fields.count >= 2,
                      fields[1].isEmpty || fields[1].split(separator: ";").contains("error")
                else { return nil }
                return seconds(String(fields[0]))
            }.max()
        let retryAfter = response.value(forHTTPHeaderField: "Retry-After").flatMap { value -> TimeInterval? in
            if let delay = seconds(value) { return delay }
            let formatter = DateFormatter()
            formatter.locale = Locale(identifier: "en_US_POSIX")
            formatter.timeZone = TimeZone(secondsFromGMT: 0)
            formatter.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
            return formatter.date(from: value).map { max(0, $0.timeIntervalSinceNow) }
        }
        return max(categoryLimit ?? 0, retryAfter ?? (categoryLimit == nil && response.statusCode == 429 ? 60 : 0))
    }

    private static func seconds(_ value: String) -> TimeInterval? {
        guard let delay = TimeInterval(value.trimmingCharacters(in: .whitespaces)),
              delay.isFinite, delay >= 0 else { return nil }
        return delay
    }

    // Reject redirects so the public key and envelope only reach the configured endpoint.
    func urlSession(
        _ session: URLSession, task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }

    private struct Destination {
        let endpoint: URL
        let publicKey: String

        init?(_ value: String) {
            guard var url = URLComponents(string: value.trimmingCharacters(in: .whitespacesAndNewlines)),
                  url.scheme == "https", let host = url.host, !host.isEmpty,
                  url.password == nil, url.query == nil, url.fragment == nil,
                  let key = url.user, key.range(of: #"^[a-zA-Z0-9]+$"#, options: .regularExpression) != nil
            else { return nil }
            var path = url.path.split(separator: "/")
            guard let project = path.popLast(),
                  project.range(of: #"^[0-9]+$"#, options: .regularExpression) != nil,
                  path.allSatisfy({ part in
                      part.range(of: #"^[a-zA-Z0-9_-]+$"#, options: .regularExpression) != nil
                  }) else { return nil }
            url.user = nil
            url.path = "/" + (path + ["api", project, "envelope"]).joined(separator: "/") + "/"
            guard let endpoint = url.url else { return nil }
            self.endpoint = endpoint
            publicKey = key
        }
    }
}
