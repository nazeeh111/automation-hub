import Foundation

@main
struct BrowserPolicyCheck {
    static func main() {
        let approved = [
            "https://vault.bitwarden.com/",
            "https://vault.bitwarden.eu/#/vault?itemId=29b879f0-6594-42c7-baba-f8a9ef1664f7",
            "https://bitwarden.com/help/auto-fill-browser/",
            "https://docs.n8n.io/",
            "http://localhost:5678/",
            "http://127.0.0.1:5678/workflow/X8_r4",
            "http://[::1]:5678/home/workflows",
        ]
        let blocked = [
            "https://vault.bitwarden.eu.example.com/",
            "https://vault.bitwarden.eu@other.example/",
            "https://someone@vault.bitwarden.eu/",
            "http://vault.bitwarden.eu/",
            "https://vault.bitwarden.eu:444/",
            "https://vault.bitwarden.eu/#session=test",
            "file:///etc/hosts",
            "data:text/plain,example",
            "http://localhost:4321/",
            "http://localhost:5678/webhook/sample",
            "http://localhost:5678/workflow/%2e%2e/webhook/sample",
        ]
        for url in approved { precondition(BrowserDestination.allows(URL(string: url)!), "Should allow \(url)") }
        for url in blocked { precondition(!BrowserDestination.allows(URL(string: url)!), "Should block \(url)") }
        let localEditor = URL(string: "http://localhost:5679/workflow/sample")!
        precondition(BrowserDestination.allows(localEditor, n8nEditorPort: 5679))
        precondition(!BrowserDestination.allows(localEditor))

        var consent = URLComponents(string: "https://accounts.google.com/o/oauth2/v2/auth")!
        consent.queryItems = [
            .init(name: "response_type", value: "code"),
            .init(name: "code_challenge_method", value: "S256"),
            .init(name: "code_challenge", value: String(repeating: "A", count: 43)),
            .init(name: "state", value: "example-state"),
            .init(name: "redirect_uri", value: "http://127.0.0.1:51458/oauth/callback"),
        ]
        precondition(BrowserDestination.allows(consent.url!))
        consent.queryItems?[4].value = "https://other.example/callback"
        precondition(!BrowserDestination.allows(consent.url!))
        print("Verified native browser handoff allowlist.")
    }
}
