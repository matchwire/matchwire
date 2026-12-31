// The OS-side hands of the VoiceOver walk (README.md beside this file).
//
// A line-oriented helper: it reads one command per line on stdin and writes
// one JSON object per line on stdout, each stamped with the wall clock in
// milliseconds. It never captures the screen, never reads a window's title
// or contents, and never walks an accessibility tree: the window watch reads
// owner names and sizes only, and the notification observer records the
// notification's name and the role of the element it names.
//
// Commands:
//   preflight            trust and event-posting state, read without prompting
//   guard                consent-dialog owners holding a window right now
//   front                where a key would go: one bundle identifier when the
//                        readings agree (see frontBundle), each reading when not
//   idle                 seconds since any input, and since the pointer last moved
//   observe              start recording Chrome for Testing's notifications
//   key copy|activate|next
//                        VO+Shift+C (copy last phrase), VO+Space (activate)
//                        or VO+Right (move VoiceOver's cursor to the next item)
//   clip save|clear|read|restore
//   arm                  from now on, losing the front, the parent or a signal ends the walk here
//   quit
//
// Once armed, the helper itself turns VoiceOver off and puts the saved
// clipboard back when Chrome for Testing stops being the frontmost app,
// when the pointer moves (somebody is at the desk), when its stdin closes (the walk's process is gone), or on SIGINT, SIGTERM
// or SIGHUP: a walk stopped from outside, or one whose desk somebody else
// took, leaves neither VoiceOver speaking nor the clipboard emptied.

import AppKit
import ApplicationServices

let chromeBundle = "com.google.chrome.for.testing"

/// Processes that draw macOS consent, permission and authentication dialogs.
let consentOwners: Set<String> = [
  "CoreServicesUIAgent", "UserNotificationCenter", "universalAccessAuthWarn",
  "SecurityAgent", "coreautha", "coreauthd", "authorizationhost",
  "LocalAuthentication", "LocalAuthenticationRemoteService", "TCCUIAgent",
  "AuthenticationServicesAgent", "System Settings", "System Preferences",
  "Installer", "KeychainAccess", "Keychain Circle Notification",
]

func now() -> Double { Date().timeIntervalSince1970 * 1000 }

let outLock = NSLock()
func emit(_ fields: [String: Any]) {
  var line = fields
  line["t"] = now()
  guard let data = try? JSONSerialization.data(withJSONObject: line),
    let text = String(data: data, encoding: .utf8)
  else { return }
  outLock.lock()
  print(text)
  fflush(stdout)
  outLock.unlock()
}

struct OwnedWindow {
  let owner: String
  let width: Int
  let height: Int
  let layer: Int
  let onScreen: Bool
}

/// Every window on every Space, by owner and size. No titles, no pixels.
func allWindows() -> [OwnedWindow]? {
  guard
    let raw = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]]
  else { return nil }
  return raw.map { info in
    let bounds = info[kCGWindowBounds as String] as? [String: Any] ?? [:]
    return OwnedWindow(
      owner: info[kCGWindowOwnerName as String] as? String ?? "",
      width: (bounds["Width"] as? NSNumber)?.intValue ?? 0,
      height: (bounds["Height"] as? NSNumber)?.intValue ?? 0,
      layer: (info[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0,
      onScreen: (info[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false)
  }
}

/// nil when the list could not be read: absence is then not established.
func consentWindows() -> [[String: Any]]? {
  guard let windows = allWindows(), !windows.isEmpty else { return nil }
  return windows.filter { consentOwners.contains($0.owner) }.map {
    ["owner": $0.owner, "w": $0.width, "h": $0.height, "layer": $0.layer, "onScreen": $0.onScreen]
  }
}

/// The owner of the frontmost normal window, read from the window server at
/// the moment of the call. Empty when no normal window is on screen.
func windowFrontBundle() -> String {
  guard
    let raw = CGWindowListCopyWindowInfo(
      [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
  else { return "" }
  for window in raw where (window[kCGWindowLayer as String] as? NSNumber)?.intValue == 0 {
    guard let pid = (window[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value else { return "" }
    return NSRunningApplication(processIdentifier: pid)?.bundleIdentifier ?? ""
  }
  return ""
}

/// The application the accessibility server says holds the keyboard focus;
/// nil when the read fails. With VoiceOver reading a long page the browser
/// is slow to answer, and the read fails for seconds at a time. Each try
/// waits a quarter second at most, so the readings beside it stay fresh; the
/// timeout set on the system-wide element holds for every accessibility call
/// this process makes from then on, the notification observer's role read
/// included.
func focusedBundle(tries: Int) -> String? {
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
    return NSRunningApplication(processIdentifier: pid)?.bundleIdentifier ?? ""
  }
  return nil
}

/// Where a key would go, read three ways that each miss a case alone:
/// NSWorkspace is refreshed only by the main run loop, so it can still name
/// the browser after somebody switched apps from the keyboard while a command
/// was being sent — the window server's front window has moved by then,
/// unless the app switched to has no window; the window server's front
/// window stays the browser's when somebody clicks the desktop and Finder
/// takes the keys with no window of its own — NSWorkspace and the
/// accessibility server name Finder, and the click itself is a pointer event
/// (`deskTaken`). The accessibility read goes first, so the two fast reads
/// are the freshest. `strict` is for a key about to be sent: there the
/// accessibility server must answer, tried a few times, and no answer is a
/// mismatch; the standing watch counts no answer as none. The bundle when the
/// readings agree, and every reading named otherwise.
func frontBundle(strict: Bool) -> String {
  let focused = focusedBundle(tries: strict ? 4 : 1)
  let workspace = NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? ""
  let window = windowFrontBundle()
  let agreed = workspace == window && (focused == window || (focused == nil && !strict))
  if agreed { return window }
  return "workspace=\(workspace) window=\(window) focused=\(focused ?? "(no answer)")"
}

/// Seconds since the last pointer event from anyone; the helper posts none.
func pointerIdle() -> Double {
  let types: [CGEventType] = [
    .mouseMoved, .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel,
    .leftMouseDragged, .rightMouseDragged, .otherMouseDragged,
  ]
  return types.map { CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: $0) }
    .min() ?? 0
}

/// Seconds since any input at all, the helper's own keys included.
func anyIdle() -> Double {
  CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: CGEventType(rawValue: ~0)!)
}

/// When the walk armed the helper: a pointer event after it is somebody at the desk.
var armedAt = Date()

/// Where a key would go, and why the desk is no longer the walk's: another
/// app in front, or the pointer moved since the helper was armed. `taken` is
/// nil while the desk is the walk's.
func deskTaken(strict: Bool = false) -> (taken: String?, front: String) {
  let front = frontBundle(strict: strict)
  if front != chromeBundle { return ("front", front) }
  if armed && pointerIdle() < Date().timeIntervalSince(armedAt) { return ("pointer", front) }
  return (nil, front)
}

/// Latched by the watch: once a consent window was seen, or the list could
/// not be read, no further key leaves this process.
var alarmed = false

func watchTick() {
  let hits = consentWindows()
  if hits == nil || !(hits!.isEmpty) {
    if !alarmed {
      alarmed = true
      emit(["event": "alarm", "reason": "consent", "windows": hits ?? [], "readable": hits != nil])
      standDown("consent")
    }
  }
  if armed && !alarmed {
    let desk = deskTaken()
    if let reason = desk.taken {
      alarmed = true
      emit(["event": "alarm", "reason": reason, "front": desk.front])
      standDown(reason)
    }
  }
}

// --- standing down ----------------------------------------------------------

/// Set by `arm` once VoiceOver is on and the walk holds the front.
var armed = false

/// VoiceOver off and the saved clipboard back, once. The walk's own ending
/// does the same; doing it twice changes nothing.
func standDown(_ why: String) {
  guard armed else { return }
  armed = false
  for app in NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.VoiceOver") {
    kill(app.processIdentifier, SIGTERM)
  }
  clip("restore")
  emit(["event": "stood-down", "why": why])
}

// --- keys -----------------------------------------------------------------

let keyControl: CGKeyCode = 0x3B
let keyOption: CGKeyCode = 0x3A
let keyShift: CGKeyCode = 0x38
let keyC: CGKeyCode = 0x08
let keySpace: CGKeyCode = 0x31
let keyRight: CGKeyCode = 0x7C

/// The flags a keyboard's arrow key carries beside the modifiers.
let arrowFlags: UInt64 = CGEventFlags.maskNumericPad.rawValue | CGEventFlags.maskSecondaryFn.rawValue

/// Device-side bits a real left-hand modifier carries beside the mask.
let deviceControl: UInt64 = 0x1
let deviceShift: UInt64 = 0x2
let deviceOption: UInt64 = 0x20

/// A source that follows the hardware's modifier state, explicit flags with
/// the device-side bits, and a pause a keyboard would leave between keys:
/// the one form found to reach VoiceOver as its own command. Forms without
/// them did not reach it, and one of those reached the page as a typed
/// character.
func post(_ key: CGKeyCode, down: Bool, flags: UInt64) {
  let source = CGEventSource(stateID: .hidSystemState)
  guard let event = CGEvent(keyboardEventSource: source, virtualKey: key, keyDown: down) else { return }
  event.flags = CGEventFlags(rawValue: flags)
  event.post(tap: .cghidEventTap)
  usleep(90_000)
}

/// The modifiers go down one at a time before the final key. Sent only while
/// the test browser owns the frontmost window, the pointer has not moved and
/// no consent window has been seen — read again right before the final key,
/// which is held back, the modifiers released, when the desk was taken
/// meanwhile. A pre-final read whose accessibility answer keeps failing holds
/// the modifiers down for about a second before they are released.
func chord(_ name: String) {
  guard ["copy", "activate", "next"].contains(name) else {
    emit(["event": "key", "name": name, "sent": false, "unknown": true])
    return
  }
  watchTick()
  let before = deskTaken(strict: true)
  if alarmed || before.taken != nil {
    emit(["event": "key", "name": name, "sent": false, "front": before.front, "alarmed": alarmed])
    return
  }
  let withShift = name == "copy"
  let final = withShift ? keyC : name == "next" ? keyRight : keySpace
  let finalFlags: UInt64 = name == "next" ? arrowFlags : 0
  var raw: UInt64 = 0x100 | CGEventFlags.maskControl.rawValue | deviceControl
  post(keyControl, down: true, flags: raw)
  raw |= CGEventFlags.maskAlternate.rawValue | deviceOption
  post(keyOption, down: true, flags: raw)
  if withShift {
    raw |= CGEventFlags.maskShift.rawValue | deviceShift
    post(keyShift, down: true, flags: raw)
  }
  let last = deskTaken(strict: true)
  if last.taken == nil {
    post(final, down: true, flags: raw | finalFlags)
    post(final, down: false, flags: raw | finalFlags)
  }
  if withShift {
    raw &= ~(CGEventFlags.maskShift.rawValue | deviceShift)
    post(keyShift, down: false, flags: raw)
  }
  raw &= ~(CGEventFlags.maskAlternate.rawValue | deviceOption)
  post(keyOption, down: false, flags: raw)
  post(keyControl, down: false, flags: 0x100)
  if let reason = last.taken {
    alarmed = true
    emit(["event": "alarm", "reason": reason, "front": last.front])
    emit(["event": "key", "name": name, "sent": false, "front": last.front, "alarmed": true])
    standDown(reason)
    return
  }
  emit(["event": "key", "name": name, "sent": true, "front": last.front])
}

// --- clipboard ------------------------------------------------------------

var savedClipboard: [[NSPasteboard.PasteboardType: Data]]? = nil

func clip(_ verb: String) {
  let board = NSPasteboard.general
  switch verb {
  case "save":
    savedClipboard = (board.pasteboardItems ?? []).map { item in
      var kept: [NSPasteboard.PasteboardType: Data] = [:]
      for type in item.types { if let data = item.data(forType: type) { kept[type] = data } }
      return kept
    }
    emit(["event": "clip", "verb": verb, "items": savedClipboard?.count ?? 0])
  case "clear":
    board.clearContents()
    emit(["event": "clip", "verb": verb])
  case "read":
    emit(["event": "clip", "verb": verb, "text": board.string(forType: .string) ?? ""])
  case "restore":
    guard let saved = savedClipboard else {
      emit(["event": "clip", "verb": verb, "restored": false])
      return
    }
    board.clearContents()
    let items = saved.map { kept -> NSPasteboardItem in
      let item = NSPasteboardItem()
      for (type, data) in kept { item.setData(data, forType: type) }
      return item
    }
    if !items.isEmpty { board.writeObjects(items) }
    emit(["event": "clip", "verb": verb, "restored": true, "items": items.count])
  default:
    emit(["event": "error", "message": "unknown clip verb"])
  }
}

// --- the browser's own notifications ---------------------------------------

let watched = ["AXLiveRegionCreated", "AXLiveRegionChanged", "AXFocusedUIElementChanged"]
var observers: [AXObserver] = []

let onNotification: AXObserverCallback = { _, element, name, _ in
  var role: CFTypeRef?
  AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &role)
  emit(["event": "ax", "name": name as String, "role": role as? String ?? ""])
}

func observe() {
  let apps = NSRunningApplication.runningApplications(withBundleIdentifier: chromeBundle)
  for app in apps {
    var observer: AXObserver?
    guard AXObserverCreate(app.processIdentifier, onNotification, &observer) == .success,
      let made = observer
    else { continue }
    let root = AXUIElementCreateApplication(app.processIdentifier)
    for name in watched { AXObserverAddNotification(made, root, name as CFString, nil) }
    CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(made), .defaultMode)
    observers.append(made)
  }
  emit(["event": "observe", "processes": apps.count, "attached": observers.count])
}

// --- command loop -----------------------------------------------------------

func handle(_ line: String) {
  let parts = line.split(separator: " ").map(String.init)
  guard let command = parts.first else { return }
  let argument = parts.count > 1 ? parts[1] : ""
  switch command {
  case "preflight":
    emit([
      "event": "preflight",
      "axTrusted": AXIsProcessTrusted(),
      "postEvents": CGPreflightPostEventAccess(),
    ])
  case "guard":
    let hits = consentWindows()
    emit(["event": "guard", "readable": hits != nil, "windows": hits ?? []])
  case "front":
    emit(["event": "front", "bundle": frontBundle(strict: false)])
  case "idle":
    emit(["event": "idle", "any": anyIdle(), "pointer": pointerIdle()])
  case "observe":
    observe()
  case "key":
    chord(argument)
  case "clip":
    clip(argument)
  case "arm":
    armedAt = Date()
    armed = true
    emit(["event": "arm", "front": frontBundle(strict: false)])
  case "quit":
    exit(0)
  default:
    emit(["event": "error", "message": "unknown command"])
  }
}

let reader = Thread {
  while let line = readLine() {
    DispatchQueue.main.async { handle(line) }
  }
  DispatchQueue.main.async {
    standDown("parent")
    exit(0)
  }
}
reader.start()

var signalSources: [DispatchSourceSignal] = []
for number in [SIGINT, SIGTERM, SIGHUP] {
  signal(number, SIG_IGN)
  let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
  source.setEventHandler {
    standDown("signal")
    exit(0)
  }
  source.resume()
  signalSources.append(source)
}

Timer.scheduledTimer(withTimeInterval: 0.4, repeats: true) { _ in watchTick() }
emit(["event": "ready"])
RunLoop.main.run()
