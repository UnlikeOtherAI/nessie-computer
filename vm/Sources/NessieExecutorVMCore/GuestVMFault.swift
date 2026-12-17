import Foundation

public enum GuestVMFault: String, Error {
  case guestStoppedUnexpectedly = "EXECUTOR_VM_GUEST_STOPPED_UNEXPECTEDLY"
  case teardownFailed = "EXECUTOR_VM_TEARDOWN_FAILED"
  case stoppedWithError = "EXECUTOR_VM_STOPPED_WITH_ERROR"
  case unsupportedHost = "EXECUTOR_VM_UNSUPPORTED_HOST"
  case unsafeImage = "EXECUTOR_VM_UNSAFE_IMAGE"
  case handshakeFailed = "EXECUTOR_VM_GUEST_HANDSHAKE_FAILED"
  case sessionFailed = "EXECUTOR_VM_GUEST_SESSION_FAILED"
  case configurationInvalid = "EXECUTOR_VM_CONFIGURATION_INVALID"

  func controlFrame() -> Data {
    let body = Data("{\"kind\":\"fault\",\"version\":1,\"code\":\"\(rawValue)\"}".utf8)
    var count = UInt32(body.count).bigEndian
    var frame = withUnsafeBytes(of: &count) { Data($0) }
    frame.append(body)
    return frame
  }
}
