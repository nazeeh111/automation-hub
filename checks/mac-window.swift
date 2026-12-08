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
case "visible":
    guard let pid = app?.processIdentifier,
          let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
            as? [[String: Any]],
          windows.contains(where: {
              guard ($0[kCGWindowOwnerPID as String] as? pid_t) == pid,
                    ($0[kCGWindowLayer as String] as? Int) == 0,
                    let bounds = $0[kCGWindowBounds as String] as? [String: CGFloat],
                    let width = bounds["Width"], let height = bounds["Height"] else { return false }
              return width >= 620 && height >= 460
          }) else { exit(1) }
default:
    exit(2)
}
