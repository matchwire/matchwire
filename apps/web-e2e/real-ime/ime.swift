// The OS-side hands of the real Japanese input walk (README.md beside this
// file). Separate from voiceover/vo.swift, whose rule is "VoiceOver's own
// commands only": these keys are typed through the macOS input method.
//
// A line-oriented helper: one command per line on stdin, one JSON object per
// line on stdout, each stamped with the wall clock in milliseconds. It never
// captures the screen and never reads a window's title or contents: the
// window watch reads owner names and process ids only.
//
// Commands:
//   preflight            trust and event-posting state, read without prompting
//   guard                consent-dialog owners holding a window right now
//   idle                 seconds since any input, since a pointer event, and
//                        since this helper's own last key
//   target <pid>         the browser process the keys are for
//   activate             bring the target to the front (before `arm` only)
//   front                the owner of the frontmost window, read live
//   source               the current input source
//   save                 remember the current input source
//   arm                  from now on, a pointer event, another front window,
//                        a consent window, the parent or a signal ends the walk
//   keys <name>...       press each key in turn; refused whole when a name is
//                        not one of: kana, a-z, ret, space, esc
//   disarm
//   restore              put the saved input source back
//   quit
//
// Before every key the helper reads where the key would go three ways — the
// accessibility server's focused app, the window server's front window and
// NSWorkspace (refreshed only by the main run loop, which a burst blocks) —
// and all three must name the target; and whether the pointer moved since
// `arm`. Either one, a consent window, stdin closing (the walk's process
// is gone), or SIGINT, SIGTERM or SIGHUP latches the alarm: no further key
// leaves this process (a signal or stdin closing is seen before the next key
// of a burst) and the saved input source is put back. SIGKILL cannot
// be caught; the README says how to check the input source after a walk.

import AppKit
import ApplicationServices
import Carbon

/// Processes that draw macOS consent, permission and authentication dialogs
/// (the same list as voiceover/vo.swift).
let consentOwners: Set<String> = [
  "CoreServicesUIAgent", "UserNotificationCenter", "universalAccessAuthWarn",
  "SecurityAgent", "coreautha", "coreauthd", "authorizationhost",
  "LocalAuthentication", "LocalAuthenticationRemoteService", "TCCUIAgent",
  "AuthenticationServicesAgent", "System Settings", "System Preferences",
  "Installer", "KeychainAccess", "Keychain Circle Notification",
]

/// The only keys this helper sends: the JIS かな key (switches the input
/// method to Japanese), the letters romaji typing uses, Enter, Space and Esc.
/// Virtual key codes are layout-independent positions (ANSI letters).
let keyCodes: [String: CGKeyCode] = [
  "a": 0x00, "s": 0x01, "d": 0x02, "f": 0x03, "h": 0x04, "g": 0x05, "z": 0x06, "x": 0x07,
  "c": 0x08, "v": 0x09, "b": 0x0B, "q": 0x0C, "w": 0x0D, "e": 0x0E, "r": 0x0F, "y": 0x10,
  "t": 0x11, "o": 0x1F, "u": 0x20, "i": 0x22, "p": 0x23, "l": 0x25, "j": 0x26, "k": 0x28,
  "n": 0x2D, "m": 0x2E, "ret": 0x24, "space": 0x31, "esc": 0x35, "kana": 0x68,
]
let holdMicros: UInt32 = 40_000
let gapMicros: UInt32 = 70_000

func now() -> Double { Date().timeIntervalSince1970 * 1000 }

func emit(_ fields: [String: Any]) {
  var line = fields
  line["t"] = now()
  guard let data = try? JSONSerialization.data(withJSONObject: line),
    let text = String(data: data, encoding: .utf8)
  else { return }
  print(text)
  fflush(stdout)
}

/// nil when the list could not be read: absence is then not established.
func consentWindows() -> [String]? {
  guard let raw = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]],
    !raw.isEmpty
  else { return nil }
  return raw.compactMap { $0[kCGWindowOwnerName as String] as? String }.filter {
    consentOwners.contains($0)
  }
}

/// The owner of the frontmost normal window, read live from the window server.
func frontWindow() -> (pid: pid_t, owner: String) {
  guard
    let raw = CGWindowListCopyWindowInfo(
      [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
  else { return (-1, "") }
  for info in raw where (info[kCGWindowLayer as String] as? NSNumber)?.intValue == 0 {
    return (
      pid_t((info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? -1),
      info[kCGWindowOwnerName as String] as? String ?? ""
    )
  }
  return (-1, "")
}

/// The process the accessibility server says holds the keyboard focus; nil
/// when it does not answer. Each try waits a quarter second at most.
func focusedPid(tries: Int) -> pid_t? {
  let system = AXUIElementCreateSystemWide()
  AXUIElementSetMessagingTimeout(system, 0.25)
  for attempt in 0..<tries {
    if attempt > 0 { usleep(30_000) }
    var value: CFTypeRef?
    guard
      AXUIElementCopyAttributeValue(system, kAXFocusedApplicationAttribute as CFString, &value)
        == .success, let app = value, CFGetTypeID(app) == AXUIElementGetTypeID()
    else { continue }
    var pid: pid_t = 0
    guard AXUIElementGetPid(app as! AXUIElement, &pid) == .success else { continue }
    return pid
  }
  return nil
}

/// Where a key would go, read three ways that each miss a case alone (the
/// same shape as voiceover/vo.swift): NSWorkspace is refreshed only by the
/// main run loop, so during a burst it can still name the browser; the window
/// server's front window stays the browser's when somebody clicks the desktop
/// and Finder, with no window, takes the keys; the accessibility server names
/// the app that holds the keyboard focus. `strict` is for a key about to be
/// sent: there the accessibility server must answer. nil while all three name
/// the target.
func keyDestinationMismatch(strict: Bool) -> [String: Any]? {
  let focused = focusedPid(tries: strict ? 4 : 1)
  let workspace = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
  let window = frontWindow()
  let focusOk = focused == targetPid || (focused == nil && !strict)
  if workspace == targetPid && window.pid == targetPid && focusOk { return nil }
  return [
    "reason": "front", "owner": window.owner, "windowPid": Int(window.pid),
    "workspacePid": Int(workspace), "focusedPid": focused.map { Int($0) } ?? -1,
  ]
}

func secondsSince(_ type: CGEventType) -> Double {
  CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: type)
}

/// Seconds since the last pointer event from anyone (this helper posts none).
func pointerIdle() -> Double {
  let types: [CGEventType] = [
    .mouseMoved, .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel,
    .leftMouseDragged, .rightMouseDragged,
  ]
  return types.map(secondsSince).min() ?? 0
}

func anyIdle() -> Double { secondsSince(CGEventType(rawValue: ~0)!) }

// --- input source -------------------------------------------------------------

func property(_ source: TISInputSource, _ key: CFString) -> String {
  guard let pointer = TISGetInputSourceProperty(source, key) else { return "" }
  return Unmanaged<CFString>.fromOpaque(pointer).takeUnretainedValue() as String
}

func currentSource() -> TISInputSource {
  TISCopyCurrentKeyboardInputSource().takeRetainedValue()
}

func describe(_ source: TISInputSource) -> [String: Any] {
  ["id": property(source, kTISPropertyInputSourceID), "mode": property(source, kTISPropertyInputModeID)]
}

var saved: TISInputSource? = nil

func restore(_ why: String) {
  guard let source = saved else {
    emit(["event": "restore", "why": why, "saved": false, "now": describe(currentSource())])
    return
  }
  let status = TISSelectInputSource(source)
  emit([
    "event": "restore", "why": why, "saved": true, "status": Int(status),
    "now": describe(currentSource()),
  ])
}

// --- the desk -----------------------------------------------------------------

var targetPid: pid_t = -1
var armed = false
var armedAt = Date()
var alarmed = false
var lastOwnKey: Date? = nil
/// Set off the main thread by a signal or by stdin closing, so a burst that
/// holds the main thread stops before its next key.
var stopRequested = false

/// Somebody else is at the desk, or the desk cannot be read.
func deskTaken(strict: Bool = false) -> [String: Any]? {
  guard let consent = consentWindows() else { return ["reason": "consent", "readable": false] }
  if !consent.isEmpty { return ["reason": "consent", "owners": consent] }
  if !armed { return nil }
  if let mismatch = keyDestinationMismatch(strict: strict) { return mismatch }
  if pointerIdle() < Date().timeIntervalSince(armedAt) { return ["reason": "pointer"] }
  return nil
}

func standDown(_ found: [String: Any], at: String? = nil) {
  if alarmed { return }
  alarmed = true
  var fields = found
  fields["event"] = "alarm"
  if let name = at { fields["before"] = name }
  emit(fields)
  restore(found["reason"] as? String ?? "alarm")
}

func tick() {
  if let found = deskTaken() { standDown(found) }
}

func post(_ code: CGKeyCode, down: Bool) {
  let source = CGEventSource(stateID: .hidSystemState)
  guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else {
    return
  }
  event.flags = CGEventFlags(rawValue: 0x100)
  event.post(tap: .cghidEventTap)
}

func keys(_ names: [String]) {
  if let unknown = names.first(where: { keyCodes[$0] == nil }) {
    emit(["event": "keys", "sent": [String](), "refused": unknown])
    return
  }
  if !armed || alarmed {
    emit(["event": "keys", "sent": [String](), "armed": armed, "alarmed": alarmed])
    return
  }
  var sent: [String] = []
  for name in names {
    if stopRequested {
      alarmed = true
      emit(["event": "alarm", "reason": "stop", "before": name])
      break
    }
    if let found = deskTaken(strict: true) {
      standDown(found, at: name)
      break
    }
    let code = keyCodes[name]!
    post(code, down: true)
    usleep(holdMicros)
    post(code, down: false)
    lastOwnKey = Date()
    usleep(gapMicros)
    sent.append(name)
  }
  emit(["event": "keys", "sent": sent, "alarmed": alarmed])
}

func handle(_ line: String) {
  let parts = line.split(separator: " ").map(String.init)
  guard let command = parts.first else { return }
  switch command {
  case "preflight":
    emit([
      "event": "preflight", "axTrusted": AXIsProcessTrusted(),
      "postEvents": CGPreflightPostEventAccess(),
    ])
  case "guard":
    let hits = consentWindows()
    emit(["event": "guard", "readable": hits != nil, "owners": hits ?? []])
  case "idle":
    emit([
      "event": "idle", "any": anyIdle(), "pointer": pointerIdle(),
      "ownKey": lastOwnKey.map { Date().timeIntervalSince($0) } ?? -1,
    ])
  case "target":
    targetPid = pid_t(Int32(parts.count > 1 ? parts[1] : "") ?? -1)
    emit(["event": "target", "pid": Int(targetPid)])
  case "activate":
    guard !armed, let app = NSRunningApplication(processIdentifier: targetPid) else {
      emit(["event": "activate", "ok": false, "armed": armed])
      return
    }
    let ok = app.activate(options: [])
    usleep(500_000)
    let front = frontWindow()
    emit(["event": "activate", "ok": ok, "frontPid": Int(front.pid), "owner": front.owner])
  case "front":
    let front = frontWindow()
    emit(["event": "front", "pid": Int(front.pid), "owner": front.owner])
  case "source":
    emit(["event": "source", "now": describe(currentSource())])
  case "save":
    saved = currentSource()
    emit(["event": "save", "saved": describe(saved!)])
  case "arm":
    armedAt = Date()
    armed = true
    emit(["event": "arm", "target": Int(targetPid)])
    tick()
  case "disarm":
    armed = false
    emit(["event": "disarm"])
  case "keys":
    keys(Array(parts.dropFirst()))
  case "restore":
    restore("asked")
  case "quit":
    restore("quit")
    exit(0)
  default:
    emit(["event": "error", "message": "unknown command"])
  }
}

let reader = Thread {
  while let line = readLine() { DispatchQueue.main.async { handle(line) } }
  stopRequested = true
  DispatchQueue.main.async {
    restore("parent")
    exit(0)
  }
}
reader.start()

var signalSources: [DispatchSourceSignal] = []
for number in [SIGINT, SIGTERM, SIGHUP] {
  signal(number, SIG_IGN)
  let source = DispatchSource.makeSignalSource(signal: number, queue: .global())
  source.setEventHandler {
    stopRequested = true
    DispatchQueue.main.async {
      alarmed = true
      restore("signal")
      exit(0)
    }
  }
  source.resume()
  signalSources.append(source)
}

Timer.scheduledTimer(withTimeInterval: 0.4, repeats: true) { _ in tick() }
emit(["event": "ready"])
RunLoop.main.run()
