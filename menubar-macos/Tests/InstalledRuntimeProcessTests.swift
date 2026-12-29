import Darwin
import XCTest

final class InstalledRuntimeProcessTests: XCTestCase {
    private let start = Date(timeIntervalSince1970: 1_798_510_000)

    func testOnlyTheSurvivingFactoryProcessCanDeferAnotherHold() {
        let image = "/factory/nessie-executor-native"
        let process = InstalledRuntimeProcess(pid: 321, owner: 501, parent: 1, born: start)
        let reused = InstalledRuntimeProcess(pid: 321, owner: 501, parent: 1, born: start.addingTimeInterval(1))
        let last = start.addingTimeInterval(4)
        func matches(_ live: InstalledRuntimeProcess?, user: uid_t = 501, path: String? = nil) -> Bool {
            process.survived(image: image, owner: user, since: last, executable: { _ in path ?? image },
                             current: { _ in live })
        }
        XCTAssertTrue(matches(process))
        XCTAssertFalse(matches(nil))
        XCTAssertFalse(matches(reused))
        XCTAssertFalse(matches(process, user: 502))
        XCTAssertFalse(matches(process, path: "/other/nessie-executor-native"))
        XCTAssertFalse(process.survived(image: image, owner: 501, since: last,
                                        executable: { _ in nil }, current: { _ in process }))
        XCTAssertFalse(process.survived(image: image, owner: 501, since: start,
                                        executable: { _ in image }, current: { _ in process }))
        let team = InstalledRuntimeProcess(pid: 322, owner: 501, parent: 123, born: start)
        XCTAssertFalse(team.survived(image: image, owner: 501, since: last,
                                    executable: { _ in image }, current: { _ in team }))
    }

    func testAHealthyHelperRechecksWithoutUsingUpRestarts() {
        let record = ComputerUpdateRestartRecord(version: "1.1.40", made: 2, last: start)
        let due = start.addingTimeInterval(1_800)
        var probes = 0
        var alive = true
        func held(_ restarts: ComputerUpdateRestartRecord, failures: Int = 0, report: String? = "1.1.38") -> Bool {
            ComputerUpdateRecovery.deferRepeatedHold(
                installed: "1.1.38", reported: report, failures: failures, restarts: restarts
            ) { date in
                XCTAssertEqual(date, self.start)
                probes += 1
                return alive
            }
        }
        XCTAssertFalse(held(ComputerUpdateRestartRecord(version: "1.1.40")))
        XCTAssertFalse(held(record, failures: 2))
        XCTAssertFalse(held(record, report: nil))
        XCTAssertFalse(held(record, report: "1.1.39"))
        XCTAssertFalse(held(ComputerUpdateRestartRecord(version: "1.1.38", made: 1, last: start)))
        XCTAssertEqual(probes, 0)
        XCTAssertTrue(ComputerUpdateRecovery.restartDue(record, now: due))
        XCTAssertTrue(held(record))
        XCTAssertTrue(held(record))
        alive = false
        XCTAssertFalse(held(record))
        XCTAssertEqual(probes, 3)
        XCTAssertTrue(ComputerUpdateRecovery.restartDue(record, now: due))
    }

    func testKernelRecordAndImageOfTheTestProcess() throws {
        let pid = getpid()
        let info = try XCTUnwrap(InstalledRuntimeProcess.read(pid))
        XCTAssertEqual(info.owner, getuid())
        XCTAssertEqual(info.parent, UInt32(getppid()))
        XCTAssertLessThanOrEqual(info.born, Date())
        XCTAssertEqual(InstalledRuntimeProcess.read(pid), info)
        let image = try XCTUnwrap(InstalledRuntimeProcess.executable(pid))
        XCTAssertTrue(FileManager.default.isExecutableFile(atPath: image))
        XCTAssertFalse(InstalledRuntimeProcess.survived(at: URL(fileURLWithPath: image), since: .distantPast))
    }
}
