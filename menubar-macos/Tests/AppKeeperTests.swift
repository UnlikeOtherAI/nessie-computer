import XCTest

final class AppKeeperTests: XCTestCase {
    private let home = "/Users/ada"

    func testOnlyTheInstalledReleaseAppKeepsAnAgent() {
        XCTAssertNotNil(AppKeeper.plan(bundlePath: AppKeeper.application, home: home, isDevelopmentBuild: false))
        // A development build is never the app the helper opens.
        XCTAssertNil(AppKeeper.plan(bundlePath: AppKeeper.application, home: home, isDevelopmentBuild: true))
        let elsewhere = [
            "/Applications/Nessie.app/Contents/Library/LoginItems/Nessie Executor.app",
            "/Users/ada/Downloads/Nessie Executor.app",
            "/Volumes/Nessie Computer/Nessie Executor.app"
        ]
        for bundlePath in elsewhere {
            XCTAssertNil(AppKeeper.plan(bundlePath: bundlePath, home: home, isDevelopmentBuild: false), bundlePath)
        }
        XCTAssertNil(AppKeeper.plan(bundlePath: AppKeeper.application, home: "", isDevelopmentBuild: false))
    }

    func testTheAgentRunsTheAppsOwnHelperOnceAMinuteFromThePersonsLaunchAgents() throws {
        let plan = try XCTUnwrap(
            AppKeeper.plan(bundlePath: AppKeeper.application, home: home, isDevelopmentBuild: false)
        )
        XCTAssertEqual(plan.path, "/Users/ada/Library/LaunchAgents/com.unlikeotherai.nessie.executor.app-keeper.plist")
        XCTAssertEqual(plan.log, "/Users/ada/Library/Logs/Nessie Computer/app-keeper.log")
        XCTAssertEqual(plan.folder, "/Users/ada/Library/Application Support/Nessie Executor")
        let list = try XCTUnwrap(
            PropertyListSerialization.propertyList(from: Data(plan.contents.utf8), format: nil) as? [String: Any]
        )
        XCTAssertEqual(list["Label"] as? String, AppKeeper.label)
        XCTAssertEqual(list["ProgramArguments"] as? [String], [
            "/Applications/Nessie Executor.app/Contents/Resources/executor-runtime/nessie-executor-native",
            "update-application-keep-open"
        ])
        XCTAssertEqual(list["StartInterval"] as? Int, 60)
        XCTAssertEqual(list["StandardErrorPath"] as? String, plan.log)
        // It runs for a moment once a minute; launchd never keeps it alive or
        // starts it at login, when macOS is opening the app itself.
        XCTAssertNil(list["KeepAlive"])
        XCTAssertNil(list["RunAtLoad"])
    }

    func testAHomeFolderWithMarkupCharactersStillMakesAValidList() throws {
        let plan = try XCTUnwrap(
            AppKeeper.plan(bundlePath: AppKeeper.application, home: "/Users/a&b<c>", isDevelopmentBuild: false)
        )
        let list = try XCTUnwrap(
            PropertyListSerialization.propertyList(from: Data(plan.contents.utf8), format: nil) as? [String: Any]
        )
        let log = "/Users/a&b<c>/Library/Logs/Nessie Computer/app-keeper.log"
        XCTAssertEqual(list["StandardErrorPath"] as? String, log)
    }
}
