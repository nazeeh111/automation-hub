import CryptoKit
import Foundation
import Security

private struct EndpointFile: Decodable { let origin: String }
private struct IdentityResponse: Decodable { let proof: String }
private struct HealthResponse: Decodable { let status: String }

private final class RejectRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

struct HubEndpoint {
    let origin: URL
    private let token: String

    var workspace: URL {
        var components = URLComponents(url: origin, resolvingAgainstBaseURL: false)!
        components.path = "/"
        components.fragment = "session=\(token)"
        return components.url!
    }

    private enum Invalid: Error { case file, endpoint, identity, health }

    static func verify(directory: URL) async throws -> HubEndpoint {
        let data = try privateFile("endpoint.json", under: directory, mode: nil)
        let advertised = try JSONDecoder().decode(EndpointFile.self, from: data).origin
        guard advertised.range(of: #"^http://127\.0\.0\.1:[1-9][0-9]{0,4}$"#, options: .regularExpression) != nil,
              let origin = URL(string: advertised), let port = origin.port, (1...65535).contains(port) else {
            throw Invalid.endpoint
        }
        let tokenData = try privateFile("ui.token", under: directory, mode: 0o600)
        guard let rawToken = String(data: tokenData, encoding: .ascii) else { throw Invalid.file }
        let token = rawToken.trimmingCharacters(in: .whitespacesAndNewlines)
        guard token.range(of: #"^[A-Za-z0-9_-]{32,256}$"#, options: .regularExpression) != nil else {
            throw Invalid.file
        }

        var random = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, random.count, &random) == errSecSuccess else {
            throw Invalid.identity
        }
        let challenge = random.map { String(format: "%02x", $0) }.joined()
        let config = URLSessionConfiguration.ephemeral
        config.connectionProxyDictionary = [:]
        config.timeoutIntervalForRequest = 2
        config.timeoutIntervalForResource = 3
        config.httpShouldSetCookies = false
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        let session = URLSession(configuration: config, delegate: RejectRedirects(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }

        var identity = URLComponents(url: origin.appendingPathComponent("api/identity"), resolvingAgainstBaseURL: false)!
        identity.queryItems = [URLQueryItem(name: "challenge", value: challenge)]
        let (proofData, response) = try await session.data(from: identity.url!)
        guard (response as? HTTPURLResponse)?.statusCode == 200, proofData.count <= 4096,
              let proof = try? JSONDecoder().decode(IdentityResponse.self, from: proofData).proof,
              let signature = hexSignature(proof),
              HMAC<SHA256>.isValidAuthenticationCode(
                  signature, authenticating: Data("hub-v1:\(advertised):\(challenge)".utf8),
                  using: SymmetricKey(data: Data(token.utf8))
              ) else {
            throw Invalid.identity
        }

        var request = URLRequest(url: origin.appendingPathComponent("api/health"))
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let (healthData, health) = try await session.data(for: request)
        guard (health as? HTTPURLResponse)?.statusCode == 200, healthData.count <= 4096,
              (try? JSONDecoder().decode(HealthResponse.self, from: healthData))?.status == "online" else {
            throw Invalid.health
        }
        return HubEndpoint(origin: origin, token: token)
    }

    private static func hexSignature(_ value: String) -> Data? {
        let input = Array(value.utf8)
        guard input.count == 64 else { return nil }
        var output = Data()
        for offset in stride(from: 0, to: input.count, by: 2) {
            guard let byte = UInt8(String(decoding: input[offset...offset + 1], as: UTF8.self), radix: 16) else {
                return nil
            }
            output.append(byte)
        }
        return output
    }

    private static func privateFile(_ name: String, under directory: URL, mode: UInt16?) throws -> Data {
        let parent = open(directory.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
        guard parent >= 0 else { throw Invalid.file }
        defer { _ = close(parent) }
        var parentInfo = stat()
        guard fstat(parent, &parentInfo) == 0, parentInfo.st_uid == getuid(), parentInfo.st_mode & 0o077 == 0 else {
            throw Invalid.file
        }

        let descriptor = openat(parent, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
        guard descriptor >= 0 else { throw Invalid.file }
        let file = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        defer { try? file.close() }
        var info = stat()
        guard fstat(descriptor, &info) == 0, info.st_uid == getuid(), info.st_mode & S_IFMT == S_IFREG,
              info.st_mode & 0o022 == 0, mode.map({ info.st_mode & 0o7777 == $0 }) ?? true,
              let data = try file.read(upToCount: 4097), data.count <= 4096 else { throw Invalid.file }
        return data
    }
}

enum BrowserDestination {
    private static let httpsHosts: Set<String> = [
        "bitwarden.com", "www.bitwarden.com", "vault.bitwarden.com", "vault.bitwarden.eu",
        "bitwarden.eu", "www.bitwarden.eu", "community.bitwarden.com", "status.bitwarden.com",
        "docs.n8n.io", "community.n8n.io", "support.n8n.io",
    ]

    static func allows(_ url: URL, n8nEditorPort: Int = 5678) -> Bool {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.user == nil, parts.password == nil, let host = parts.host?.lowercased(),
              parts.fragment?.hasPrefix("session=") != true else { return false }
        if parts.scheme == "https" {
            guard parts.port == nil || parts.port == 443 else { return false }
            return httpsHosts.contains(host) || (host == "accounts.google.com" && isGoogleConsent(parts))
        }
        guard parts.scheme == "http", isLoopback(host), parts.port == n8nEditorPort else { return false }
        let path = parts.percentEncodedPath
        return path.isEmpty || path == "/" || path == "/home/workflows" || path == "/home/workflows/" ||
            path.range(of: #"^/workflow/[A-Za-z0-9_-]+/?$"#, options: .regularExpression) != nil
    }

    private static func isLoopback(_ host: String?) -> Bool {
        host.map { ["localhost", "127.0.0.1", "[::1]"].contains($0.lowercased()) } ?? false
    }

    private static func isGoogleConsent(_ parts: URLComponents) -> Bool {
        guard parts.percentEncodedPath == "/o/oauth2/v2/auth", parts.fragment == nil,
              let query = parts.queryItems else { return false }
        func parameter(_ name: String) -> String? {
            let values = query.filter { $0.name == name }
            return values.count == 1 ? values[0].value : nil
        }
        guard parameter("response_type") == "code",
              parameter("code_challenge_method") == "S256",
              parameter("code_challenge")?.range(of: #"^[A-Za-z0-9_-]{43}$"#, options: .regularExpression) != nil,
              let state = parameter("state"), !state.isEmpty,
              let redirect = parameter("redirect_uri"), let callback = URLComponents(string: redirect),
              callback.scheme == "http", isLoopback(callback.host),
              let port = callback.port, (1...65535).contains(port),
              callback.user == nil, callback.password == nil, callback.fragment == nil else { return false }
        return true
    }
}
