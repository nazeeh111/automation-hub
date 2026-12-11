import AppKit
import WebKit

@MainActor
final class HubApp: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
    private var window: NSWindow!
    private let content = NSView()
    private let status = NSTextField(wrappingLabelWithString: "Connecting to the local service…")
    private let connectionPanel = NSView()
    private var retry: NSButton!
    private var repairService: NSMenuItem!
    private var web: WKWebView?
    private var origin: URL?
    private var connection: Task<Void, Never>?
    private var workspaceReadiness: Task<Void, Never>?
    private var loadTimeout: Task<Void, Never>?
    private var workspaceNavigation: WKNavigation?

    func applicationDidFinishLaunching(_ notification: Notification) {
        makeMenus()
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1220, height: 800),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.title = "Automation Hub Next"
        window.minSize = NSSize(width: 620, height: 460)
        window.contentView = content
        window.isReleasedWhenClosed = false
        window.center()
        window.setFrameAutosaveName("AutomationHubNext")
        makeConnectionPanel()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        reconnect()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        window.makeKeyAndOrderFront(nil)
        return true
    }

    private func makeMenus() {
        let main = NSMenu()
        NSApp.mainMenu = main
        let app = NSMenu(title: "Automation Hub Next")
        let appItem = NSMenuItem()
        main.addItem(appItem)
        appItem.submenu = app
        let reconnect = app.addItem(withTitle: "Reconnect", action: #selector(reconnect), keyEquivalent: "r")
        reconnect.target = self
        repairService = app.addItem(withTitle: "Restart Background Service…", action: #selector(confirmServiceRestart), keyEquivalent: "")
        repairService.target = self
        app.addItem(.separator())
        app.addItem(withTitle: "Hide Automation Hub Next", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        app.addItem(withTitle: "Quit Automation Hub Next", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")

        let edit = NSMenu(title: "Edit")
        let editItem = NSMenuItem()
        main.addItem(editItem)
        editItem.submenu = edit
        let commands = [("Undo", "undo:", "z"), ("Redo", "redo:", "Z"), ("Cut", "cut:", "x"),
                        ("Copy", "copy:", "c"), ("Paste", "paste:", "v"), ("Select All", "selectAll:", "a")]
        for (title, action, key) in commands {
            edit.addItem(withTitle: title, action: Selector(action), keyEquivalent: key)
        }

        let windows = NSMenu(title: "Window")
        let windowItem = NSMenuItem()
        main.addItem(windowItem)
        windowItem.submenu = windows
        NSApp.windowsMenu = windows
        windows.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windows.addItem(withTitle: "Close Window", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
    }

    private func makeConnectionPanel() {
        fill(connectionPanel, in: content)
        let title = NSTextField(labelWithString: "Automation Hub Next")
        title.font = .systemFont(ofSize: 26, weight: .semibold)
        status.alignment = .center
        status.textColor = .secondaryLabelColor
        retry = NSButton(title: "Retry Connection", target: self, action: #selector(reconnect))
        let stack = NSStackView(views: [title, status, retry])
        stack.orientation = .vertical
        stack.spacing = 16
        stack.translatesAutoresizingMaskIntoConstraints = false
        connectionPanel.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerXAnchor.constraint(equalTo: connectionPanel.centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: connectionPanel.centerYAnchor),
            stack.widthAnchor.constraint(lessThanOrEqualToConstant: 450),
        ])
    }

    private func fill(_ view: NSView, in parent: NSView) {
        view.translatesAutoresizingMaskIntoConstraints = false
        parent.addSubview(view)
        NSLayoutConstraint.activate([
            view.leadingAnchor.constraint(equalTo: parent.leadingAnchor),
            view.trailingAnchor.constraint(equalTo: parent.trailingAnchor),
            view.topAnchor.constraint(equalTo: parent.topAnchor),
            view.bottomAnchor.constraint(equalTo: parent.bottomAnchor),
        ])
    }

    @objc private func confirmServiceRestart() {
        guard window.attachedSheet == nil else { return }
        let alert = NSAlert()
        alert.messageText = "Restart the Hub background service?"
        alert.informativeText = "This loads saved connection settings. Wait for active Studio tests and local worker steps to finish first. Your workflows continue running in n8n."
        alert.addButton(withTitle: "Cancel")
        alert.addButton(withTitle: "Restart Service")
        alert.beginSheetModal(for: window) { [weak self] answer in
            if answer == .alertSecondButtonReturn { self?.restartService() }
        }
    }

    private func restartService() {
        guard let directory = Bundle.main.object(forInfoDictionaryKey: "HubDataDirectory") as? String else { return }
        let endpoint = URL(fileURLWithPath: directory).appendingPathComponent("endpoint.json")
        let before = try? endpointStamp(endpoint)
        do {
            try InstalledService.restart()
            connect(after: before, endpointFile: endpoint)
        } catch {
            showFailure("The installed background service could not restart. Open Start Hub.command to restore the managed installation.")
        }
    }

    private func endpointStamp(_ file: URL) throws -> String {
        let attributes = try FileManager.default.attributesOfItem(atPath: file.path)
        return "\(attributes[.systemFileNumber] ?? "")/\(attributes[.creationDate] ?? "")"
    }

    @objc private func reconnect() { connect(after: nil, endpointFile: nil) }

    private func connect(after previous: String?, endpointFile: URL?) {
        connection?.cancel()
        disconnectWeb()
        connectionPanel.isHidden = false
        status.stringValue = "Connecting to the local service…"
        retry.isEnabled = false
        guard let directory = Bundle.main.object(forInfoDictionaryKey: "HubDataDirectory") as? String,
              directory.hasPrefix("/") else {
            showFailure("The app’s service settings are missing. Reinstall the app to restore them.")
            return
        }
        connection = Task {
            let dataDirectory = URL(fileURLWithPath: directory, isDirectory: true)
            let deadline = ContinuousClock.now + .seconds(20)
            repeat {
                do {
                    if let previous, let file = endpointFile, (try? endpointStamp(file)) == previous {
                        try await Task.sleep(for: .milliseconds(200))
                        continue
                    }
                    let endpoint = try await HubEndpoint.verify(directory: dataDirectory)
                    guard !Task.isCancelled else { return }
                    load(endpoint)
                    return
                } catch {
                    try? await Task.sleep(for: .milliseconds(350))
                }
            } while !Task.isCancelled && ContinuousClock.now < deadline
            if !Task.isCancelled {
                showFailure("Couldn’t verify the local service. Use Restart Background Service in the app menu, then retry.")
            }
        }
    }

    private func load(_ endpoint: HubEndpoint) {
        origin = endpoint.origin
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.applicationNameForUserAgent = Bundle.main.object(forInfoDictionaryKey: "HubCloudRelease") as? Bool == true
            ? "AutomationHubNative/1 AutomationHubCloud/1" : "AutomationHubNative/1"
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = self
        view.uiDelegate = self
        web = view
        // Give WebKit its actual viewport immediately while the native panel remains visible.
        view.alphaValue = 0
        fill(view, in: content)
        content.layoutSubtreeIfNeeded()
        status.stringValue = "Opening the workspace…"
        workspaceNavigation = view.load(URLRequest(url: endpoint.workspace, cachePolicy: .reloadIgnoringLocalCacheData))
        workspaceReadiness = Task { [weak self, weak view] in
            guard let self, let view else { return }
            while !Task.isCancelled, self.web === view {
                if !view.isLoading, let url = view.url, self.isWorkspace(url),
                   view.bounds.width > 0, view.bounds.height > 0,
                   (try? await view.evaluateJavaScript(Self.renderedWorkspace)) as? Bool == true {
                    guard !Task.isCancelled, self.web === view else { return }
                    self.workspaceNavigation = nil
                    self.loadTimeout?.cancel()
                    self.loadTimeout = nil
                    view.alphaValue = 1
                    self.connectionPanel.isHidden = true
                    self.window.makeFirstResponder(view)
                    return
                }
                try? await Task.sleep(for: .milliseconds(150))
            }
        }
        loadTimeout = Task { [weak self, weak view] in
            try? await Task.sleep(for: .seconds(15))
            guard !Task.isCancelled, let self, let view, self.web === view else { return }
            self.showFailure("The workspace didn’t render. Check the local service, then retry.")
        }
    }

    private static let renderedWorkspace = """
        (() => {
          if (document.readyState === 'loading' || location.hash.startsWith('#session=')) return false;
          const workspace = document.querySelector('#root > .hub-book');
          if (!workspace) return false;
          return [...workspace.querySelectorAll('.hub-index, #hub-main')].some(pane => {
            const box = pane.getBoundingClientRect();
            const style = getComputedStyle(pane);
            return box.width > 0 && box.height > 0 && style.display !== 'none' &&
              style.visibility === 'visible' && pane.contains(document.elementFromPoint(
                Math.min(innerWidth - 1, box.left + box.width / 2),
                Math.min(innerHeight - 1, box.top + box.height / 2)
              ));
          });
        })()
        """

    private func disconnectWeb() {
        workspaceReadiness?.cancel()
        workspaceReadiness = nil
        loadTimeout?.cancel()
        loadTimeout = nil
        workspaceNavigation = nil
        origin = nil
        web?.navigationDelegate = nil
        web?.uiDelegate = nil
        web?.stopLoading()
        web?.removeFromSuperview()
        web = nil
    }

    private func showFailure(_ message: String) {
        disconnectWeb()
        connectionPanel.isHidden = false
        status.stringValue = message
        retry.isEnabled = true
    }

    private func isWorkspace(_ url: URL) -> Bool {
        guard let origin else { return false }
        return url.scheme == origin.scheme && url.host == origin.host && url.port == origin.port &&
            url.user == nil && url.password == nil
    }

    private func isTrustedFrame(_ frame: WKFrameInfo) -> Bool {
        guard let origin, frame.isMainFrame else { return false }
        let security = frame.securityOrigin
        return security.protocol == origin.scheme && security.host == origin.host && security.port == origin.port
    }

    private func openExternalLink(_ action: WKNavigationAction) {
        // Only a link activated in the trusted main frame may open the browser.
        guard action.navigationType == .linkActivated, isTrustedFrame(action.sourceFrame),
              action.targetFrame == nil,
              let url = action.request.url,
              BrowserDestination.allows(url, n8nEditorPort:
                Bundle.main.object(forInfoDictionaryKey: "HubN8NEditorPort") as? Int ?? 5678) else { return }
        NSWorkspace.shared.open(url)
    }

    private func openCloudAction(_ url: URL) {
        guard Bundle.main.object(forInfoDictionaryKey: "HubCloudRelease") as? Bool == true,
              let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let items = parts.queryItems, items.count == 3,
              let operation = items.first(where: { $0.name == "action" })?.value,
              ["setup", "open", "verify"].contains(operation),
              let host = items.first(where: { $0.name == "host" })?.value,
              host.range(of: #"\A[A-Za-z0-9][A-Za-z0-9._-]{0,252}\z"#, options: .regularExpression) != nil,
              let zone = items.first(where: { $0.name == "zone" })?.value,
              zone.range(of: #"\A[A-Za-z0-9_+-]+(/[A-Za-z0-9_+-]+)*\z"#, options: .regularExpression) != nil,
              TimeZone(identifier: zone) != nil, window.attachedSheet == nil else { return }
        if operation == "setup" {
            let alert = NSAlert()
            alert.messageText = "Install Automation Hub on \(host)?"
            alert.informativeText = "This uses your trusted SSH alias and sudo on the dedicated Ubuntu server. The default n8n workflow timezone will be \(zone). Terminal will show progress and keep the secure connection open."
            alert.addButton(withTitle: "Cancel")
            alert.addButton(withTitle: "Install and connect")
            alert.beginSheetModal(for: window) { [weak self] answer in
                if answer == .alertSecondButtonReturn { self?.launchCloud(operation, host, zone) }
            }
        } else {
            launchCloud(operation, host, zone)
        }
    }

    private func launchCloud(_ operation: String, _ host: String, _ zone: String) {
        guard let resources = Bundle.main.resourceURL,
              let nodeDirectory = Bundle.main.object(forInfoDictionaryKey: "HubNodeDirectory") as? String,
              let terminal = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.apple.Terminal") else { return }
        let files = FileManager.default
        let directory = files.temporaryDirectory.appendingPathComponent("automation-hub-" + UUID().uuidString)
        let script = directory.appendingPathComponent("Cloud workspace.command")
        func quote(_ value: String) -> String { "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'" }
        let arguments = operation == "setup" ? [operation, host, zone] : [operation, host]
        let command = ([resources.appendingPathComponent("cloud/connect").path] + arguments).map(quote).joined(separator: " ")
        let contents = """
        #!/bin/bash
        /bin/rm -f -- "$0"
        /bin/rmdir -- \(quote(directory.path))
        export PATH=\(quote(nodeDirectory)):/usr/bin:/bin:/usr/sbin:/sbin
        export HUB_SIGNED_CLOUD_BUNDLE=1
        \(command)
        result=$?
        if [[ $result != 0 && -t 0 ]]; then read -r -p 'Cloud command failed. Press Return to close.'; fi
        exit "$result"
        """
        do {
            try files.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
            try contents.write(to: script, atomically: true, encoding: .utf8)
            try files.setAttributes([.posixPermissions: 0o700], ofItemAtPath: script.path)
            NSWorkspace.shared.open([script], withApplicationAt: terminal, configuration: .init()) { _, error in
                if let error {
                    try? FileManager.default.removeItem(at: directory)
                    DispatchQueue.main.async { NSAlert(error: error).runModal() }
                }
            }
        } catch {
            try? files.removeItem(at: directory)
            NSAlert(error: error).runModal()
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard webView === web, let url = action.request.url else { decisionHandler(.cancel); return }
        if isWorkspace(url) && ["/native/restart-service", "/native/cloud"].contains(url.path) {
            decisionHandler(.cancel)
            if action.navigationType == .linkActivated && action.targetFrame?.isMainFrame == true &&
                isTrustedFrame(action.sourceFrame) {
                if url.path == "/native/cloud" { openCloudAction(url) } else { confirmServiceRestart() }
            }
            return
        }
        if isWorkspace(url) && action.targetFrame?.isMainFrame == true {
            decisionHandler(.allow)
            return
        }
        openExternalLink(action)
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        guard webView === web, response.isForMainFrame, let url = response.response.url, isWorkspace(url),
              let http = response.response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if webView === web, let navigation, navigation === workspaceNavigation {
            showFailure("The workspace didn’t load. Check the local service, then retry.")
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        self.webView(webView, didFail: navigation, withError: error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if webView === web {
            showFailure("The workspace was closed by macOS. Retry to reopen it.")
        }
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if webView === web { openExternalLink(navigationAction) }
        return nil
    }
}

MainActor.assumeIsolated {
    let app = NSApplication.shared
    let delegate = HubApp()
    app.delegate = delegate
    app.setActivationPolicy(.regular)
    app.run()
}
