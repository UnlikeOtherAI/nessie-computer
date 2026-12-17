import Foundation
import NessieExecutorVMCore
import Virtualization

func json(_ value: [String: Any]) throws {
  var data = try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
  data.append(0x0A)
  try FileHandle.standardOutput.write(contentsOf: data)
}

@available(macOS 15.0, *)
final class MachineStopObserver: NSObject, VZVirtualMachineDelegate {
  private(set) var stoppedWithError = false
  private(set) var guestStopped = false

  var didStop: Bool { stoppedWithError || guestStopped }

  func guestDidStop(_ virtualMachine: VZVirtualMachine) {
    guestStopped = true
  }

  func virtualMachine(_ virtualMachine: VZVirtualMachine, didStopWithError error: any Error) {
    stoppedWithError = true
  }

  func check(allowGuestStop: Bool = false) throws {
    if stoppedWithError { throw GuestVMFault.stoppedWithError }
    if guestStopped && !allowGuestStop { throw GuestVMFault.guestStoppedUnexpectedly }
  }
}

func refuse(_ fault: GuestVMFault) -> Int32 {
  // This fallback contains only an enum value and never reuses the failed encoder.
  let response = "{\"code\":\"\(fault.rawValue)\",\"valid\":false}\n"
  do {
    try FileHandle.standardOutput.write(contentsOf: Data(response.utf8))
  } catch {
    try? FileHandle.standardError.write(contentsOf: Data("nessie-executor-vm could not write a control response\n".utf8))
  }
  return 1
}
