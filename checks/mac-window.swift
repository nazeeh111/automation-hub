import AppKit
import CoreGraphics

let arguments = CommandLine.arguments
guard arguments.count == 3 else { exit(2) }
let installed = URL(fileURLWithPath: arguments[2]).standardizedFileURL.path
let app = NSWorkspace.shared.runningApplications
    .first { $0.bundleURL?.standardizedFileURL.path == installed }

switch arguments[1] {
case "quit":
    guard app == nil || app?.terminate() == true else { exit(1) }
case "test-terminate":
    guard installed.contains("/native-acceptance-"), installed.hasSuffix("/Automation Hub Next Check.app") else { exit(2) }
    guard let app else { break }
    guard kill(app.processIdentifier, SIGTERM) == 0 else { exit(1) }
case "gone":
    guard app == nil else { exit(1) }
case "visible", "front-visible":
    if arguments[1] == "front-visible", let app, app.isFinishedLaunching {
        _ = app.unhide()
        _ = app.activate(options: [.activateAllWindows, .activateIgnoringOtherApps])
    }
    guard let pid = app?.processIdentifier else {
        fputs("Application is not registered with NSWorkspace.\n", stderr)
        exit(1)
    }
    let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[String: Any]] ?? []
    let bounds = windows.compactMap { window -> [String: CGFloat]? in
        guard (window[kCGWindowOwnerPID as String] as? pid_t) == pid,
              (window[kCGWindowLayer as String] as? Int) == 0 else { return nil }
        return window[kCGWindowBounds as String] as? [String: CGFloat]
    }
    guard bounds.contains(where: { ($0["Width"] ?? 0) >= 620 && ($0["Height"] ?? 0) >= 460 }) else {
        fputs("Application \(pid) has no on-screen window of at least 620×460; bounds: \(bounds).\n", stderr)
        exit(1)
    }
default:
    exit(2)
}
