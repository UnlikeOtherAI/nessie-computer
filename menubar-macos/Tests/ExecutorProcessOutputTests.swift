import Foundation
import XCTest

final class ExecutorProcessOutputTests: XCTestCase {
    func testDrainsLargeStderrBeforeReadingStdout() throws {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/sh")
        process.arguments = [
            "-c", "/bin/dd if=/dev/zero bs=65536 count=4 >&2 2>/dev/null; printf ready; printf diagnostic >&2"
        ]
        let output = Pipe()
        let errors = Pipe()
        process.standardOutput = output
        process.standardError = errors
        var capture = try ExecutorProcessOutput(
            output: output.fileHandleForReading, errors: errors.fileHandleForReading, input: nil, payload: nil
        )
        try process.run()
        defer { if process.isRunning { process.terminate() } }
        try capture.collect(from: process)
        XCTAssertEqual(capture.stdout, Data("ready".utf8))
        XCTAssertEqual(capture.stderr.count, 16_384)
        XCTAssertEqual(Data(capture.stderr.suffix(10)), Data("diagnostic".utf8))
    }
}
