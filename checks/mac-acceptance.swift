import AppKit
import WebKit

@MainActor
final class NativeAcceptance {
    private let results: URL
    private let phase: String
    private let browserURL: String
    private let status: URL

    init(results: URL, phase: String, browserURL: String) {
        self.results = results
        self.phase = phase
        self.browserURL = browserURL
        status = results.appendingPathComponent("\(phase).txt")
    }

    func run() async {
        do {
            let view = try await wait("visible workspace") {
                guard let window = NSApp.windows.first(where: { $0.isVisible && $0.title == "Automation Hub Next" }),
                      let web = window.contentView?.subviews.compactMap({ $0 as? WKWebView }).first,
                      !web.isLoading,
                      try await self.text(web, "document.querySelector('main h1')?.textContent ?? ''") == "Automations"
                else { return nil as WKWebView? }
                return web
            }
            guard let window = view.window else { throw Failure("Workspace has no native window") }
            let sections = try await text(view, """
                Array.from(document.querySelectorAll('nav[aria-label="Workspace"] a'),
                           item => item.textContent.trim()).join(', ')
                """)
            guard sections == "Automations, Calendar, Passwords" else { throw Failure("Unexpected sections: \(sections)") }
            var readings = [sections]
            for (key, heading, visible) in [
                ("calendar", "Calendar", "Personal events, synced calendars"),
                ("passwords", "Passwords", "Bitwarden vault"),
                ("automations", "Automations", "Nothing waiting for you"),
            ] {
                _ = try await view.evaluateJavaScript("document.querySelector('nav a[href=\"#\(key)\"]').click()")
                _ = try await wait("\(heading) page") {
                    let current = try await self.text(view, "document.querySelector('main h1')?.textContent ?? ''")
                    let content = try await self.text(view, "document.querySelector('main')?.innerText ?? ''")
                    return current == heading && content.contains(visible) ? true : nil
                }
                readings.append("\(heading): \(visible)")
            }
            let safeLocation = try await text(view, "location.hash.startsWith('#session=') ? 'visible' : 'removed'")
            guard safeLocation == "removed" else { throw Failure("The session fragment was not cleared") }

            if phase == "first" {
                try await snapshot(view, window: window)
                try await calendarFiles(in: view, window: window)
                readings.append("Calendar showed native Open and Save dialogs; a synthetic ICS was imported and exported")
                try await browserHandoff(in: view, window: window)
                window.performClose(nil)
                guard !window.isVisible else { throw Failure("The native window stayed open") }
                readings.append("AppKit performClose closed the native window")
            }
            try (readings.joined(separator: "\n") + "\n").write(to: status, atomically: true, encoding: .utf8)
        } catch {
            for window in NSApp.windows {
                if let panel = window.attachedSheet as? NSSavePanel { panel.cancel(nil) }
            }
            try? "FAILED: \(error)\n".write(to: status, atomically: true, encoding: .utf8)
        }
    }

    private func text(_ view: WKWebView, _ script: String) async throws -> String {
        try await view.evaluateJavaScript(script) as? String ?? ""
    }

    private func click(_ view: WKWebView, window: NSWindow, element: String) async throws {
        let box = try await view.evaluateJavaScript("""
            (() => {
              const element = \(element);
              element.scrollIntoView({ block: 'center' });
              const rect = element.getBoundingClientRect();
              return [rect.x + rect.width / 2, rect.y + rect.height / 2];
            })()
            """) as? [CGFloat]
        guard let box, box.count == 2 else { throw Failure("Couldn’t locate a native test click") }
        let location = view.convert(NSPoint(x: box[0], y: view.isFlipped ? box[1] : view.bounds.height - box[1]), to: nil)
        window.makeKeyAndOrderFront(nil)
        for kind: NSEvent.EventType in [.leftMouseDown, .leftMouseUp] {
            if let event = NSEvent.mouseEvent(with: kind, location: location, modifierFlags: [],
                    timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                    context: nil, eventNumber: 0, clickCount: 1, pressure: kind == .leftMouseDown ? 1 : 0) {
                if kind == .leftMouseDown { view.mouseDown(with: event) } else { view.mouseUp(with: event) }
            }
        }
    }

    private func calendarFiles(in view: WKWebView, window: NSWindow) async throws {
        _ = try await view.evaluateJavaScript("document.querySelector('nav a[href=\"#calendar\"]').click()")
        _ = try await wait("ICS import entry") {
            try await self.text(view, "document.querySelector('input[name=file]') ? 'ready' : ''") == "ready" ? true : nil
        }
        _ = try await view.evaluateJavaScript("document.querySelector('.hub-calendar-sources').open = true")
        _ = try await view.evaluateJavaScript("document.querySelector('input[name=file]').click()")
        let chooser = try await wait("native Open dialog") { window.attachedSheet }
        if let panel = chooser as? NSOpenPanel { panel.cancel(nil) }
        else { window.endSheet(chooser, returnCode: .cancel) }
        _ = try await wait("Open dialog dismissal") { window.attachedSheet == nil ? true : nil }

        // Inject an inert synthetic file into the actual Calendar form after observing the native picker.
        _ = try await view.evaluateJavaScript("""
            (() => {
              const input = document.querySelector('input[name=file]');
              const lines = ['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//Hub mac check//EN','BEGIN:VEVENT',
                'UID:mac-acceptance@example.test','DTSTAMP:20260101T000000Z','DTSTART:20261208T100000Z',
                'DTEND:20261208T110000Z','SUMMARY:Native calendar acceptance','END:VEVENT','END:VCALENDAR',''];
              const transfer = new DataTransfer();
              transfer.items.add(new File([lines.join('\\r\\n')], 'Native-check.ics', { type: 'text/calendar' }));
              input.files = transfer.files;
              input.form.requestSubmit();
            })()
            """)
        _ = try await wait("imported ICS source") {
            try await self.text(view, "document.querySelector('main')?.innerText ?? ''")
                .contains("Native-check") ? true : nil
        }

        _ = try await view.evaluateJavaScript("""
            Array.from(document.querySelectorAll('button')).find(item => item.textContent.trim() === 'Export ICS').click()
            """)
        let panel = try await wait("native Save dialog") { window.attachedSheet as? NSSavePanel }
        panel.cancel(nil)
        let exported = results.appendingPathComponent("Native-export.ics")
        _ = try await wait("written ICS export") {
            guard let content = try? String(contentsOf: exported, encoding: .utf8),
                  content.contains("BEGIN:VCALENDAR"), content.contains("END:VCALENDAR") else { return nil as Bool? }
            return true
        }
    }

    private func browserHandoff(in view: WKWebView, window: NSWindow) async throws {
        let encoded = String(decoding: try JSONEncoder().encode(browserURL), as: UTF8.self)
        _ = try await view.evaluateJavaScript("""
            (() => {
              const link = document.createElement('a');
              link.id = 'native-handoff';
              link.href = \(encoded);
              link.target = '_blank';
              link.rel = 'noopener noreferrer';
              link.textContent = 'Open test editor';
              link.style = 'position:fixed;top:100px;left:150px;padding:20px;background:white;z-index:9999';
              document.body.append(link);
            })()
            """)
        try await click(view, window: window, element: "document.getElementById('native-handoff')")
        let receipt = results.appendingPathComponent("browser-receipt")
        _ = try await wait("system browser handoff") {
            guard FileManager.default.fileExists(atPath: receipt.path) else { return nil as Bool? }
            return true
        }
        guard view.url?.host == "127.0.0.1", view.url?.port != URL(string: browserURL)?.port else {
            throw Failure("The test editor navigated the native workspace")
        }
    }

    private func wait<T>(_ description: String, _ check: () async throws -> T?) async throws -> T {
        let deadline = ContinuousClock.now + .seconds(20)
        repeat {
            if let value = try? await check() { return value }
            try await Task.sleep(for: .milliseconds(200))
        } while ContinuousClock.now < deadline
        throw Failure("Timed out waiting for \(description)")
    }

    private func snapshot(_ view: WKWebView, window: NSWindow) async throws {
        let destination = results.appendingPathComponent("native-workspace.png")
        if CGPreflightScreenCaptureAccess() {
            let capture = Process()
            capture.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
            capture.arguments = ["-x", "-l", String(window.windowNumber), destination.path]
            try capture.run()
            capture.waitUntilExit()
            if capture.terminationStatus == 0 { return }
        }
        let image = try await view.takeSnapshot(configuration: nil)
        guard let data = image.tiffRepresentation, let bitmap = NSBitmapImageRep(data: data),
              let png = bitmap.representation(using: .png, properties: [:]) else {
            throw Failure("Couldn’t snapshot the visible WKWebView")
        }
        try png.write(to: destination, options: .atomic)
    }

    private struct Failure: Error, CustomStringConvertible {
        let description: String
        init(_ description: String) { self.description = description }
    }
}
