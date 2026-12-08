import AppKit
import WebKit

@MainActor
final class HubApp: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
    private var window: NSWindow!
    private let content = NSView()
    private let status = NSTextField(wrappingLabelWithString: "Connecting to the local service…")
    private let connectionPanel = NSView()
    private var retry: NSButton!
    private var calendarFiles: CalendarFiles!
    private var web: WKWebView?
    private var origin: URL?
    private var connection: Task<Void, Never>?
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
        calendarFiles = CalendarFiles(window: window)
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
        parent.addSubview(view, positioned: .below, relativeTo: nil)
        NSLayoutConstraint.activate([
            view.leadingAnchor.constraint(equalTo: parent.leadingAnchor),
            view.trailingAnchor.constraint(equalTo: parent.trailingAnchor),
            view.topAnchor.constraint(equalTo: parent.topAnchor),
            view.bottomAnchor.constraint(equalTo: parent.bottomAnchor),
        ])
    }

    @objc private func reconnect() {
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
                    let endpoint = try await HubEndpoint.verify(directory: dataDirectory)
                    guard !Task.isCancelled else { return }
                    load(endpoint)
                    return
                } catch {
                    try? await Task.sleep(for: .milliseconds(350))
                }
            } while !Task.isCancelled && ContinuousClock.now < deadline
            if !Task.isCancelled {
                showFailure("Couldn’t verify the local service. Open Start Hub.command or check the service logs, then retry.")
            }
        }
    }

    private func load(_ endpoint: HubEndpoint) {
        origin = endpoint.origin
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = self
        view.uiDelegate = self
        web = view
        fill(view, in: content)
        status.stringValue = "Opening the workspace…"
        workspaceNavigation = view.load(URLRequest(url: endpoint.workspace, cachePolicy: .reloadIgnoringLocalCacheData))
        loadTimeout = Task {
            try? await Task.sleep(for: .seconds(15))
            if !Task.isCancelled {
                showFailure("The workspace didn’t load. Check the local service, then retry.")
            }
        }
    }

    private func disconnectWeb() {
        loadTimeout?.cancel()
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

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if action.shouldPerformDownload {
            let source = url.scheme == "blob" ? URL(string: String(url.absoluteString.dropFirst(5))) : nil
            let approved = isTrustedFrame(action.sourceFrame) && source.map(isWorkspace) == true
            decisionHandler(approved ? .download : .cancel)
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
        guard response.isForMainFrame, let url = response.response.url, isWorkspace(url),
              let http = response.response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let navigation, navigation === workspaceNavigation else { return }
        workspaceNavigation = nil
        loadTimeout?.cancel()
        connectionPanel.isHidden = true
        window.makeFirstResponder(webView)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if let navigation, navigation === workspaceNavigation {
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

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = calendarFiles
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        guard isTrustedFrame(frame) else { completionHandler(nil); return }
        calendarFiles.chooseImport(parameters: parameters, completion: completionHandler)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        openExternalLink(navigationAction)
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
