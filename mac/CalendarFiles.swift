import AppKit
import UniformTypeIdentifiers
import WebKit

@MainActor
final class CalendarFiles: NSObject, WKDownloadDelegate {
    private struct Export {
        let directory: URL
        let staged: URL
        let destination: URL
    }

    private weak var window: NSWindow?
    private var exports: [ObjectIdentifier: Export] = [:]
    private let calendarType = UTType(filenameExtension: "ics") ?? .data

    init(window: NSWindow) {
        self.window = window
    }

    func chooseImport(parameters: WKOpenPanelParameters, completion: @escaping ([URL]?) -> Void) {
        guard let window, window.attachedSheet == nil else { completion(nil); return }
        let panel = NSOpenPanel()
        panel.message = "Choose a calendar file to import"
        panel.allowedContentTypes = [calendarType]
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.beginSheetModal(for: window) { response in
            completion(response == .OK ? panel.urls : nil)
        }
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                  suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        guard let window, window.attachedSheet == nil else { completionHandler(nil); return }
        let panel = NSSavePanel()
        panel.message = "Save an exported calendar"
        panel.allowedContentTypes = [calendarType]
        panel.canCreateDirectories = true
        let fileName = (suggestedFilename as NSString).lastPathComponent
        panel.nameFieldStringValue = (fileName as NSString).pathExtension.lowercased() == "ics" ? fileName : "calendar.ics"
        panel.beginSheetModal(for: window) { [self] result in
            guard result == .OK, let destination = panel.url else { completionHandler(nil); return }
            do {
                completionHandler(try stageExport(download, at: destination))
            } catch {
                completionHandler(nil)
                showSaveFailure()
            }
        }
    }

    private func stageExport(_ download: WKDownload, at destination: URL) throws -> URL {
        let directory = try FileManager.default.url(for: .itemReplacementDirectory, in: .userDomainMask,
            appropriateFor: destination.deletingLastPathComponent(), create: true)
        let staged = directory.appendingPathComponent("calendar.ics")
        exports[ObjectIdentifier(download)] = Export(directory: directory, staged: staged, destination: destination)
        return staged
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let file = exports.removeValue(forKey: ObjectIdentifier(download)) else { return }
        let manager = FileManager.default
        defer { try? manager.removeItem(at: file.directory) }
        do {
            if manager.fileExists(atPath: file.destination.path) {
                _ = try manager.replaceItemAt(file.destination, withItemAt: file.staged)
            } else {
                try manager.moveItem(at: file.staged, to: file.destination)
            }
        } catch {
            showSaveFailure()
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        guard let file = exports.removeValue(forKey: ObjectIdentifier(download)) else { return }
        try? FileManager.default.removeItem(at: file.directory)
        showSaveFailure()
    }

    private func showSaveFailure() {
        guard let window else { return }
        let alert = NSAlert()
        alert.messageText = "Couldn’t save the calendar"
        alert.informativeText = "Try exporting again and choose a writable location."
        alert.beginSheetModal(for: window)
    }
}
