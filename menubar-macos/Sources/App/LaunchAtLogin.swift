import Foundation
import ServiceManagement

enum LaunchAtLogin {
    private static let legacyLabel = "com.unlikeotherai.nessie.executor.login-item"

    private static var legacyPlistPath: String {
        "\(NSHomeDirectory())/Library/LaunchAgents/\(legacyLabel).plist"
    }

    static var isEnabled: Bool {
        if #available(macOS 13.0, *) {
            return SMAppService.mainApp.status == .enabled
        }
        return FileManager.default.fileExists(atPath: legacyPlistPath)
    }

    static func set(_ enabled: Bool) -> ExecutorRefusal? {
        if #available(macOS 13.0, *) {
            do {
                if enabled { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
                return nil
            } catch {
                if SMAppService.mainApp.status == .requiresApproval {
                    return ExecutorRefusal(.loginItemNeedsApproval)
                }
                return ExecutorRefusal(.loginItemFailed)
            }
        }
        return setLegacyLaunchAgent(enabled)
    }

    private static func setLegacyLaunchAgent(_ enabled: Bool) -> ExecutorRefusal? {
        let path = legacyPlistPath
        if !enabled {
            do {
                if FileManager.default.fileExists(atPath: path) {
                    try FileManager.default.removeItem(atPath: path)
                }
                return nil
            } catch {
                return ExecutorRefusal(.loginItemFailed)
            }
        }
        let directory = (path as NSString).deletingLastPathComponent
        let plist = """
        <?xml version="1.0" encoding="UTF-8"?>
        <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
        <plist version="1.0"><dict>
          <key>Label</key><string>\(legacyLabel)</string>
          <key>ProgramArguments</key><array>
            <string>/usr/bin/open</string><string>-a</string><string>\(AppKeeper.application)</string>
          </array>
          <key>RunAtLoad</key><true/>
          <key>ProcessType</key><string>Interactive</string>
        </dict></plist>

        """
        do {
            try FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: true)
            try plist.write(toFile: path, atomically: true, encoding: .utf8)
            return nil
        } catch {
            return ExecutorRefusal(.loginItemFailed)
        }
    }
}
