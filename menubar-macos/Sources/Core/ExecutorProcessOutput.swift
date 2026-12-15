import Darwin
import Foundation

/// A single poll loop keeps both child streams draining while it sends the optional request.
struct ExecutorProcessOutput {
    private static let timeout: TimeInterval = 120
    private static let outputLimit = 1_048_576
    private static let errorLimit = 16_384

    private let input: FileHandle?
    private let payload: Data
    private var descriptors: [pollfd]
    private var written = 0
    private var oversized = false
    private(set) var stdout = Data()
    private(set) var stderr = Data()

    init(output: FileHandle, errors: FileHandle, input: FileHandle?, payload: Data?) throws {
        self.input = input
        self.payload = payload ?? Data()
        descriptors = [
            pollfd(fd: output.fileDescriptor, events: Int16(POLLIN), revents: 0),
            pollfd(fd: errors.fileDescriptor, events: Int16(POLLIN), revents: 0),
            pollfd(fd: input?.fileDescriptor ?? -1, events: Int16(POLLOUT), revents: 0)
        ]
        for descriptor in descriptors where descriptor.fd >= 0 {
            let flags = fcntl(descriptor.fd, F_GETFL)
            guard flags >= 0, fcntl(descriptor.fd, F_SETFL, flags | O_NONBLOCK) == 0 else { throw Self.ioError() }
        }
        if let input, fcntl(input.fileDescriptor, F_SETNOSIGPIPE, 1) != 0 { throw Self.ioError() }
    }

    mutating func collect(from process: Process) throws {
        let deadline = ProcessInfo.processInfo.systemUptime + Self.timeout
        if payload.isEmpty { try closeInput() }
        var buffer = [UInt8](repeating: 0, count: 8192)
        let descriptorCount = nfds_t(descriptors.count)
        while descriptors[0].fd >= 0 || descriptors[1].fd >= 0 || process.isRunning {
            guard ProcessInfo.processInfo.systemUptime < deadline else { throw POSIXError(.ETIMEDOUT) }
            let ready = poll(&descriptors, descriptorCount, 50)
            if ready < 0 {
                if errno == EINTR { continue }
                throw Self.ioError()
            }
            if descriptors[0].revents != 0 {
                let count = try readStream(0, into: &buffer)
                let capacity = Self.outputLimit - stdout.count
                if count > capacity { oversized = true }
                stdout.append(contentsOf: buffer.prefix(min(count, capacity)))
            }
            if descriptors[1].revents != 0 {
                let count = try readStream(1, into: &buffer)
                stderr.append(contentsOf: buffer.prefix(count))
                if stderr.count > Self.errorLimit { stderr.removeFirst(stderr.count - Self.errorLimit) }
            }
            if descriptors[2].revents != 0 { try writeInput() }
        }
        if oversized { throw POSIXError(.EOVERFLOW) }
    }

    private mutating func readStream(_ index: Int, into buffer: inout [UInt8]) throws -> Int {
        let descriptor = descriptors[index].fd
        let count = buffer.withUnsafeMutableBytes { Darwin.read(descriptor, $0.baseAddress, $0.count) }
        if count > 0 { return count }
        if count == 0 {
            descriptors[index].fd = -1
        } else if errno != EINTR && errno != EAGAIN {
            throw Self.ioError()
        }
        return 0
    }

    private mutating func writeInput() throws {
        let descriptor = descriptors[2].fd
        let offset = written
        let count = payload.withUnsafeBytes {
            Darwin.write(descriptor, $0.baseAddress?.advanced(by: offset), $0.count - offset)
        }
        if count >= 0 {
            written += count
            if written == payload.count { try closeInput() }
        } else if errno == EPIPE {
            try closeInput()
        } else if errno != EINTR && errno != EAGAIN {
            throw Self.ioError()
        }
    }

    private mutating func closeInput() throws {
        guard descriptors[2].fd >= 0 else { return }
        descriptors[2].fd = -1
        try input?.close()
    }

    private static func ioError() -> POSIXError {
        POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
    }
}
