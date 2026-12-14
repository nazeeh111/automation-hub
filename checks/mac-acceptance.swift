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
            let view = try await visibleWorkspace()
            guard let window = view.window else { throw Failure("Workspace has no native window") }
            let safeLocation = try await text(view, "location.hash.startsWith('#session=') ? 'visible' : 'removed'")
            guard safeLocation == "removed" else { throw Failure("The session fragment was not cleared") }
            var readings = try await checkVisualizer(view, window: window)

            if phase == "first" {
                try await browserHandoff(in: view, window: window)
                readings.append("The user-clicked editor URL reached the system browser")
                if Bundle.main.object(forInfoDictionaryKey: "HubCloudRelease") as? Bool == true {
                    try await cloudSetup(in: view, window: window)
                    readings.append("Cloud setup used the signed release and opened the native review for the selected SSH alias")
                }
                window.performClose(nil)
                guard !window.isVisible else { throw Failure("The native window stayed open") }
                readings.append("AppKit performClose closed the native window")
            } else if phase == "reopened" {
                try await checkRecovery(view, window: window)
                readings.append("Connection recovery: repeated Reconnect and two confirmed service restarts restored an interactive workspace in the same window")
            }
            try (readings.joined(separator: "\n") + "\n").write(to: status, atomically: true, encoding: .utf8)
        } catch {
            try? "FAILED: \(error)\n".write(to: status, atomically: true, encoding: .utf8)
        }
    }

    private func visibleWorkspace(replacing previous: WKWebView? = nil) async throws -> WKWebView {
        try await wait("visible workspace") {
            guard let window = NSApp.windows.first(where: { $0.isVisible && $0.title == "Automation Hub Next" }),
                  !window.isMiniaturized, window.frame.width >= 620, window.frame.height >= 460,
                  let screen = window.screen, screen.frame.intersects(window.frame),
                  let web = window.contentView?.subviews.compactMap({ $0 as? WKWebView }).first,
                  web !== previous, !web.isLoading, !web.isHidden, web.alphaValue == 1,
                  web.visibleRect.width > 0, web.visibleRect.height > 0,
                  try await self.text(web, """
                      (() => {
                        const workflow = document.querySelector('aside.hub-index a[aria-label="Native workflow fixture"]');
                        return workflow?.getBoundingClientRect().width > 0 && !location.hash.startsWith('#session=') ? 'ready' : '';
                      })()
                      """) == "ready"
            else { return nil as WKWebView? }
            return web
        }
    }

    private func checkRecovery(_ initial: WKWebView, window: NSWindow) async throws {
        let menu = NSApp.mainMenu?.items.first?.submenu
        func invoke(_ title: String) throws {
            guard let item = menu?.item(withTitle: title), let action = item.action,
                  NSApp.sendAction(action, to: item.target, from: item) else {
                throw Failure("Could not invoke the native \(title) menu item")
            }
        }

        try invoke("Reconnect")
        try invoke("Reconnect")
        var previous = try await visibleWorkspace(replacing: initial)
        guard previous.window === window else { throw Failure("Reconnect replaced the native window") }

        for attempt in 0..<2 {
            if attempt == 0 {
                // Exercise the trusted user-navigation path used by a pending settings save.
                _ = try await previous.evaluateJavaScript("""
                    const link = document.createElement('a');
                    link.id = 'fixture-apply-settings';
                    link.href = '/native/restart-service';
                    link.textContent = 'Apply saved settings…';
                    link.style = 'position:fixed;top:1rem;left:1rem;z-index:99999;background:white';
                    document.body.append(link);
                    """)
                try await click(previous, window: window, element: "document.querySelector('#fixture-apply-settings')")
            } else {
                try invoke("Restart Background Service…")
            }
            let sheet = try await wait("restart confirmation sheet") { window.attachedSheet }
            window.endSheet(sheet, returnCode: .alertSecondButtonReturn)
            let restored = try await visibleWorkspace(replacing: previous)
            guard restored.window === window, restored.url?.port != previous.url?.port else {
                throw Failure("Restart did not load the new service endpoint in the same window")
            }
            try await click(restored, window: window,
                element: #"document.querySelector('aside.hub-index a[aria-label="Native workflow fixture"]')"#)
            _ = try await wait("workflow graph after restart") {
                try await self.text(restored, """
                    document.querySelector('main h1')?.textContent.trim() === 'Native workflow fixture' &&
                    document.querySelector('main button[aria-label^="Prepare report,"]')?.getBoundingClientRect().width > 0
                      ? 'ready' : ''
                    """) == "ready" ? true : nil
            }
            previous = restored
        }
        try await snapshot(previous, window: window, filename: "native-recovered.png")
    }

    static func restartFixtureService(_ label: String) throws {
        // The test bundle is compiled to target the temporary fixture agent only.
        guard label.hasPrefix("gui/\(getuid())/local.automationhub.next.acceptance.") else {
            throw Failure("Unsafe fixture LaunchAgent label")
        }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        process.arguments = ["kill", "SIGTERM", label]
        try process.run()
        process.waitUntilExit()
        guard process.terminationStatus == 0 else { throw Failure("Could not stop the fixture LaunchAgent") }
    }

    private func text(_ view: WKWebView, _ script: String) async throws -> String {
        try await view.evaluateJavaScript(script) as? String ?? ""
    }

    private func click(_ view: WKWebView, window: NSWindow, element: String) async throws {
        window.makeKeyAndOrderFront(nil)
        // A scroll or a just-mounted graph can still be moving in WebKit's
        // compositor after the document reports its new layout. Wait for the
        // same visible hit target on two ticks before sending one native click.
        var previous: [CGFloat]?
        let box: [CGFloat] = try await wait("stationary click target \(element)") {
            let point = try await view.evaluateJavaScript("""
                (() => {
                  const element = \(element);
                  if (!element) return null;
                  element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
                  const rect = element.getBoundingClientRect();
                  const x = rect.x + rect.width / 2;
                  const y = rect.y + rect.height / 2;
                  return rect.width && rect.height && element.contains(document.elementFromPoint(x, y)) ? [x, y] : null;
                })()
                """) as? [CGFloat]
            defer { previous = point }
            guard let point, point.count == 2, point == previous else { return nil }
            return point
        }
        let location = view.convert(NSPoint(x: box[0], y: view.isFlipped ? box[1] : view.bounds.height - box[1]), to: nil)
        for kind: NSEvent.EventType in [.leftMouseDown, .leftMouseUp] {
            if let event = NSEvent.mouseEvent(with: kind, location: location, modifierFlags: [],
                    timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                    context: nil, eventNumber: 0, clickCount: 1, pressure: kind == .leftMouseDown ? 1 : 0) {
                if kind == .leftMouseDown { view.mouseDown(with: event) } else { view.mouseUp(with: event) }
            }
        }
    }

    private func checkVisualizer(_ view: WKWebView, window: NSWindow) async throws -> [String] {
        let workflow = "document.querySelector('aside[aria-label=\"Automation index\"] a[aria-label=\"Native workflow fixture\"]')"
        let graph = "document.querySelector('main [role=\"region\"][aria-label^=\"Workflow diagram\"]')"
        let graphNode = "(\(graph))?.querySelector('button[aria-label^=\"Prepare report,\"]')"
        if phase == "reopened" {
            _ = try await wait("saved dark appearance on reopen") {
                try await self.text(view, """
                    document.documentElement.dataset.theme === 'dark' &&
                    document.querySelector('select[aria-label="Appearance"]')?.value === 'dark' ? 'ready' : ''
                    """) == "ready" ? true : nil
            }
        }
        _ = try await wait("scrollable workflow list") {
            try await self.text(view, """
                (() => {
                  const list = (\(workflow))?.closest('.hub-index-scroll');
                  if (!list?.querySelector('a[aria-label="Synthetic workflow 36"]') ||
                      !/^(auto|scroll)$/.test(getComputedStyle(list).overflowY) ||
                      list.scrollHeight <= list.clientHeight) return '';
                  list.scrollTop = list.scrollHeight;
                  const scrolled = list.scrollTop > 0;
                  list.scrollTop = 0;
                  return scrolled ? 'scrollable' : '';
                })()
                """) == "scrollable" ? true : nil
        }

        try await click(view, window: window, element: workflow)
        _ = try await wait("selected workflow and its graph") {
            try await self.text(view, """
                (() => {
                  const diagram = \(graph);
                  const route = new URLSearchParams(location.hash.split('?')[1]);
                  return route.get('workflow') === 'mac-fixture' && !route.has('execution') &&
                    (\(workflow))?.getAttribute('aria-current') === 'page' &&
                    document.querySelector('main h1')?.textContent.trim() === 'Native workflow fixture' &&
                    (\(graphNode))?.getClientRects().length &&
                    diagram.querySelector('button[aria-label^="Send report,"]')?.getClientRects().length &&
                    diagram.querySelector('.hub-graph-edges > path')?.getAttribute('d') ? 'ready' : '';
                })()
                """) == "ready" ? true : nil
        }
        try await click(view, window: window, element: graphNode)
        var state = ""
        do {
            _ = try await wait("current node inspector") {
                state = try await self.text(view, """
                    (() => {
                      const node = \(graphNode);
                      const inspector = document.getElementById(node?.getAttribute('aria-controls'));
                      const outgoing = [...(inspector?.querySelectorAll('dt') ?? [])].find(term => term.textContent === 'Outgoing');
                      if (node?.getAttribute('aria-pressed') !== 'true') return 'node was not selected';
                      if (inspector?.querySelector('h3')?.textContent.trim() !== 'Prepare report') return 'selection and detail differ';
                      return outgoing?.nextElementSibling?.textContent === '1' ? 'ready' : 'missing outgoing connection';
                    })()
                    """)
                return state == "ready" ? true : nil
            }
        } catch {
            throw Failure("Current node inspector: \(state.isEmpty ? String(describing: error) : state)")
        }
        try await click(view, window: window, element: """
            document.querySelector('main [aria-label="Automation summary"] a[aria-label^="Latest execution 42:"]')
            """)
        _ = try await wait("execution graph and run outcome") {
            try await self.text(view, """
                (() => {
                  const brief = document.querySelector('main [aria-label="Automation summary"]');
                  return brief?.innerText.includes('Report ready') &&
                    brief.innerText.includes('External effect unverified') ? 'yes' : '';
                })() === 'yes' &&
                new URLSearchParams(location.hash.split('?')[1]).get('execution') === '42' &&
                document.querySelector('main h1')?.textContent.trim() === 'Native workflow fixture' &&
                document.querySelector('main .hub-desk-heading .hub-evidence-meta')?.innerText.includes('Executed version') &&
                document.querySelector('main .hub-result')?.innerText.includes('Succeeded in n8n') &&
                (\(graphNode))?.dataset.completed === 'true' ? 'ready' : ''
                """) == "ready" ? true : nil
        }
        try await click(view, window: window, element: graphNode)
        _ = try await wait("node outcome in the execution inspector") {
            try await self.text(view, """
                (() => {
                  const inspector = document.getElementById((\(graphNode))?.getAttribute('aria-controls'));
                  return (\(graphNode))?.getAttribute('aria-pressed') === 'true' &&
                    inspector?.querySelector('h3')?.textContent.trim() === 'Prepare report' &&
                    inspector.querySelector('[data-completed="true"]')?.textContent === 'Completed' &&
                    inspector.querySelector('.hub-graph-output dd')?.textContent === 'Native pipeline output' ? 'ready' : '';
                })()
                """) == "ready" ? true : nil
        }

        try await click(view, window: window, element: "document.querySelector('main button[title=\"Fit graph (0)\"]')")
        _ = try await wait("all execution nodes fitted on the canvas") {
            try await self.text(view, """
                (() => {
                  const diagram = \(graph);
                  const bounds = diagram.getBoundingClientRect();
                  const nodes = [...diagram.querySelectorAll('button.hub-graph-node')];
                  return diagram.dataset.scrollable === 'false' && nodes.length === 3 && nodes.every(node => {
                    const rect = node.getBoundingClientRect();
                    return rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1 &&
                      rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1;
                  }) ? 'ready' : '';
                })()
                """) == "ready" ? true : nil
        }
        _ = try await view.evaluateJavaScript("document.querySelector('main').scrollTop = 0")
        let light = try await applyTheme("light", in: view)
        if phase == "first" { try await snapshot(view, window: window, filename: "native-workspace.png") }
        let dark = try await applyTheme("dark", in: view)
        guard light != dark else { throw Failure("Light and dark did not change the visible palette") }
        if phase == "first" { try await snapshot(view, window: window, filename: "native-workspace-dark.png") }

        try await click(view, window: window, element: workflow)
        _ = try await wait("return to workflow detail") {
            try await self.text(view, """
                document.querySelector('main h1')?.textContent.trim() === 'Native workflow fixture' &&
                !new URLSearchParams(location.hash.split('?')[1]).has('execution') &&
                document.querySelector('main a[target="_blank"]')?.textContent.includes('Edit in n8n') ? 'ready' : ''
                """) == "ready" ? true : nil
        }
        return [
            "Workflow visualizer: scrolled the workflow list and selected the fixture graph",
            "Run evidence: opened a successful run, fitted its graph, and inspected the selected node’s captured output",
            "Appearance: applied light and dark palettes",
        ]
    }

    private func applyTheme(_ theme: String, in view: WKWebView) async throws -> String {
        let appearance = "document.querySelector('select[aria-label=\"Appearance\"]')"
        _ = try await wait("enabled appearance menu") {
            try await self.text(view, "(\(appearance))?.disabled === false ? 'ready' : ''") == "ready" ? true : nil
        }
        _ = try await view.evaluateJavaScript("""
            (() => {
              const appearance = \(appearance);
              appearance.value = '\(theme)';
              appearance.dispatchEvent(new Event('change', { bubbles: true }));
            })()
            """)
        return try await wait("\(theme) palette") {
            let palette = try await self.text(view, """
                (() => {
                  const root = document.documentElement;
                  const style = getComputedStyle(root);
                  const canvas = getComputedStyle(document.querySelector('.hub-graph-viewport')).backgroundColor;
                  return root.dataset.theme === '\(theme)' && style.colorScheme === '\(theme)' ? canvas : '';
                })()
                """)
            return palette.isEmpty ? nil : palette
        }
    }

    private func cloudSetup(in view: WKWebView, window: NSWindow) async throws {
        try await click(view, window: window, element: #"Array.from(document.querySelectorAll('aside a[title="Connection settings"]')).find(a => a.getBoundingClientRect().width > 0)"#)
        let selector = #"Array.from(document.querySelectorAll('summary')).find(s => s.textContent === 'Set up continuous cloud execution')"#
        _ = try await wait("cloud setup in settings") {
            try await self.text(view, "(\(selector)) ? 'ready' : ''") == "ready" ? true : nil
        }
        try await click(view, window: window, element: selector)
        _ = try await view.evaluateJavaScript("""
            const field = document.querySelector('input[placeholder="my-hub"]');
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, 'hub-acceptance');
            field.dispatchEvent(new Event('input', {bubbles: true}));
            """)
        let link = #"document.querySelector('a[href^="/native/cloud?action=setup"]')"#
        _ = try await wait("signed cloud release action") {
            try await self.text(view, "(\(link))?.textContent ?? ''") == "Install and connect to hub-acceptance" ? true : nil
        }
        try await click(view, window: window, element: link)
        let sheet = try await wait("native cloud installation consent") { window.attachedSheet }
        window.endSheet(sheet, returnCode: .alertFirstButtonReturn)
        let existing = #"Array.from(document.querySelectorAll('summary')).find(s => s.textContent === 'Already installed')"#
        _ = try await wait("install sheet closed") { window.attachedSheet == nil ? true : nil }
        _ = try await view.evaluateJavaScript("(\(existing)).parentElement.open = true")
        let verify = #"document.querySelector('a[href^="/native/cloud?action=verify"]')"#
        _ = try await wait("visible cloud verification link") {
            try await self.text(view, "(\(verify))?.getBoundingClientRect().width > 0 ? 'ready' : ''") == "ready" ? true : nil
        }
        try await click(view, window: window, element: verify)
        let receipt = results.appendingPathComponent("cloud-verify.receipt")
        _ = try await wait("Terminal ran the scoped cloud verification") {
            (try? String(contentsOf: receipt, encoding: .utf8)) == "verified" ? true : nil
        }
    }

    private func browserHandoff(in view: WKWebView, window: NSWindow) async throws {
        let encoded = String(decoding: try JSONEncoder().encode(browserURL), as: UTF8.self)
        try await click(view, window: window, element: """
            Array.from(document.querySelectorAll('main a[target="_blank"]')).find(link => link.href === \(encoded))
            """)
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

    private func snapshot(_ view: WKWebView, window: NSWindow, filename: String) async throws {
        let destination = results.appendingPathComponent(filename)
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
