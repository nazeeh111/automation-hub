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
                      try await self.text(web, """
                          document.querySelector('aside.hub-index') ? 'ready' : ''
                          """) == "ready"
                else { return nil as WKWebView? }
                return web
            }
            guard let window = view.window else { throw Failure("Workspace has no native window") }
            let safeLocation = try await text(view, "location.hash.startsWith('#session=') ? 'visible' : 'removed'")
            guard safeLocation == "removed" else { throw Failure("The session fragment was not cleared") }
            var readings = try await checkVisualizer(view, window: window)

            if phase == "first" {
                try await browserHandoff(in: view, window: window)
                readings.append("The user-clicked editor URL reached the system browser")
                window.performClose(nil)
                guard !window.isVisible else { throw Failure("The native window stayed open") }
                readings.append("AppKit performClose closed the native window")
            }
            try (readings.joined(separator: "\n") + "\n").write(to: status, atomically: true, encoding: .utf8)
        } catch {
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
              if (!element) return null;
              element.scrollIntoView({ block: 'center' });
              const rect = element.getBoundingClientRect();
              const x = rect.x + rect.width / 2;
              const y = rect.y + rect.height / 2;
              return element.contains(document.elementFromPoint(x, y)) ? [x, y] : null;
            })()
            """) as? [CGFloat]
        guard let box, box.count == 2 else { throw Failure("Native test click did not have a visible target: \(element)") }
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
        _ = try await wait("current node inspector") {
            try await self.text(view, """
                (() => {
                  const inspector = document.querySelector('.hub-graph-inspector');
                  const outgoing = [...(inspector?.querySelectorAll('dt') ?? [])].find(term => term.textContent === 'Outgoing');
                  return (\(graphNode))?.getAttribute('aria-pressed') === 'true' &&
                    inspector?.querySelector('h3')?.textContent.trim() === 'Prepare report' &&
                    outgoing?.nextElementSibling?.textContent === '1' ? 'ready' : '';
                })()
                """) == "ready" ? true : nil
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
                  const inspector = document.querySelector('.hub-graph-inspector');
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
