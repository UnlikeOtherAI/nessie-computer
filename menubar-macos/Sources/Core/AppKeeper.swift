import Foundation

/// The launch agent that opens this app again when it closed without its
/// person quitting it.
///
/// A person's teams run inside this app, so a closed app is a Mac Nessie shows
/// as offline, and macOS opens the app only at login. While **Open Nessie
/// Computer when I log in** is on, the app keeps one launch agent in the
/// person's own `~/Library/LaunchAgents`. Once a minute it runs the app's
/// signed helper (`update-application-keep-open`), which opens the app when it
/// has been missing for a minute, unless an update holds it closed. Quit
/// removes the agent, so an app its person quit stays closed, and an app
/// moved to the Trash after a Quit leaves nothing behind.
///
/// It is the person's own launch agent, not one registered from the bundle:
/// macOS unloads a bundle's registered items when the bundle is replaced, and
/// a replaced bundle whose app was never opened again is the case this exists
/// for. Everything here is a pure function of two paths, so a test can read
/// the whole plan without launchd.
public struct AppKeeper: Equatable, Sendable {
    public static let label = "com.unlikeotherai.nessie.executor.app-keeper"
    /// The only app the helper ever opens, so the only one that keeps an agent.
    public static let application = "/Applications/Nessie Executor.app"

    /// Where the launch agent's property list lives.
    public let path: String
    /// The property list, exactly as written.
    public let contents: String
    /// Where the helper's one line per attempt is kept.
    public let log: String
    /// The app's own folder, where the helper keeps what it remembers between
    /// runs. The helper does nothing for a person who has none.
    public let folder: String

    /// The plan for this copy of the app, or `nil` for a copy that keeps no
    /// agent: a development build, the helper nested in Nessie Desktop, or an
    /// app run from anywhere but Applications.
    public static func plan(bundlePath: String, home: String, isDevelopmentBuild: Bool) -> AppKeeper? {
        guard !isDevelopmentBuild, bundlePath == application, home.hasPrefix("/") else { return nil }
        let helper = "\(application)/Contents/Resources/\(PackagedRuntime.directoryName)/nessie-executor-native"
        let log = "\(home)/Library/Logs/Nessie Computer/app-keeper.log"
        let contents = """
        <?xml version="1.0" encoding="UTF-8"?>
        <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
        <plist version="1.0"><dict>
          <key>Label</key><string>\(label)</string>
          <key>ProgramArguments</key><array>
            <string>\(xml(helper))</string><string>update-application-keep-open</string>
          </array>
          <key>StartInterval</key><integer>60</integer>
          <key>ProcessType</key><string>Background</string>
          <key>StandardErrorPath</key><string>\(xml(log))</string>
        </dict></plist>

        """
        return AppKeeper(
            path: "\(home)/Library/LaunchAgents/\(label).plist", contents: contents, log: log,
            folder: "\(home)/Library/Application Support/Nessie Executor"
        )
    }

    private static func xml(_ value: String) -> String {
        value.replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
    }
}
