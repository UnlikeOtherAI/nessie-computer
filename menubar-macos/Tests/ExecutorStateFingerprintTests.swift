import Foundation
import XCTest

final class ExecutorStateFingerprintTests: XCTestCase {
    func testFingerprintIsStableWhenUnchangedAndChangesOnAtomicFileReplace() throws {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("nessie-fingerprint-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }

        let emptyFirst = ExecutorStateFingerprint.read(in: directory.path)
        let emptySecond = ExecutorStateFingerprint.read(in: directory.path)
        XCTAssertEqual(emptyFirst, emptySecond)

        let pauseFile = directory.appendingPathComponent("owner-pause.json")
        try Data("{\"paused\":true}".utf8).write(to: pauseFile)
        let afterPause = ExecutorStateFingerprint.read(in: directory.path)
        XCTAssertNotEqual(emptyFirst, afterPause)

        let stable = ExecutorStateFingerprint.read(in: directory.path)
        XCTAssertEqual(afterPause, stable)

        let requestsDir = directory.appendingPathComponent("program-requests", isDirectory: true)
        try FileManager.default.createDirectory(at: requestsDir, withIntermediateDirectories: true)
        let afterRequestsDir = ExecutorStateFingerprint.read(in: directory.path)
        XCTAssertNotEqual(afterPause, afterRequestsDir)
    }
}
