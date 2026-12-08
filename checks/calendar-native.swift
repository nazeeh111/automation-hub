import AppKit
import WebKit

@MainActor
final class CalendarProbe: NSObject, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    let directory: URL
    let endpoint: HubEndpoint
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1000, height: 700),
                          styleMask: [.titled], backing: .buffered, defer: false)
    let view = WKWebView()
    var picked = false
    var downloaded = false
    var failure: String?

    init(directory: URL, endpoint: HubEndpoint) {
        self.directory = directory
        self.endpoint = endpoint
        super.init()
        window.title = "Calendar fixture"
        window.contentView = view
        view.uiDelegate = self
        view.navigationDelegate = self
    }

    func `await`(_ condition: @MainActor () async throws -> Bool, label: String) async throws {
        for _ in 0..<100 {
            if let failure { throw ProbeError.failed(failure) }
            if try await condition() { return }
            try await Task.sleep(for: .milliseconds(100))
        }
        throw ProbeError.failed("Timed out waiting for \(label).")
    }

    func js(_ source: String) async throws -> Bool {
        try await view.evaluateJavaScript(source) as? Bool ?? false
    }

    func run() async throws {
        view.load(URLRequest(url: endpoint.workspace))
        try await self.await({
            try await self.js("!!document.querySelector('a[href=\"#calendar\"]')")
        }, label: "the Calendar navigation item")
        _ = try await js("document.querySelector('a[href=\"#calendar\"]').click(); true")
        try await self.await({
            try await self.js("!!document.querySelector('.fc-dayGridMonth-view')")
        }, label: "the native month view")
        _ = try await js("""
            document.querySelector('.hub-calendar-sources').open = true;
            document.querySelector('input[name=file]').click();
            true
            """)
        try await self.await({ self.picked }, label: "the WebKit import delegate")
        try await self.await({
            try await self.js("document.querySelector('input[name=file]').files.length === 1")
        }, label: "the fixture file")
        _ = try await js("document.querySelector('.hub-calendar-sources form button').click(); true")
        try await self.await({
            try await self.js("document.querySelector('.fc').textContent.includes('Native imported appointment')")
        }, label: "the imported event in FullCalendar")
        _ = try await js("document.querySelector('.hub-calendar-heading button').click(); true")
        try await self.await({ self.downloaded }, label: "the WebKit ICS export")
        let contents = try String(contentsOf: directory.appendingPathComponent("native-export.ics"), encoding: .utf8)
        guard contents.contains("SUMMARY:Native private appointment"), contents.hasPrefix("BEGIN:VCALENDAR") else {
            throw ProbeError.failed("The ICS download did not contain the local appointment.")
        }
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        picked = frame.isMainFrame && frame.request.url?.host == endpoint.origin.host
        completionHandler(picked ? [directory.appendingPathComponent("native-import.ics")] : nil)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if action.shouldPerformDownload {
            let expected = "blob:\(endpoint.origin.absoluteString)/"
            let trusted = action.sourceFrame.isMainFrame && action.request.url?.absoluteString.hasPrefix(expected) == true
            decisionHandler(trusted ? .download : .cancel)
            return
        }
        decisionHandler(action.request.url?.host == endpoint.origin.host ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                  suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        guard suggestedFilename == "automation-hub.ics" else {
            failure = "Unexpected filename for the calendar export."
            completionHandler(nil)
            return
        }
        completionHandler(directory.appendingPathComponent("native-export.ics"))
    }

    func downloadDidFinish(_ download: WKDownload) { downloaded = true }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        failure = "WebKit export failed: \(error.localizedDescription)"
    }
}

enum ProbeError: Error { case failed(String) }

@main
struct NativeCalendarCheck {
    @MainActor
    static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        Task {
            do {
                let directory = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
                let endpoint = try await HubEndpoint.verify(directory: directory)
                try await CalendarProbe(directory: directory, endpoint: endpoint).run()
                print("Native WKWebView passed: Calendar view, ICS file selection and downloaded export.")
                exit(0)
            } catch {
                FileHandle.standardError.write(Data("\(error)\n".utf8))
                exit(1)
            }
        }
        app.run()
    }
}
