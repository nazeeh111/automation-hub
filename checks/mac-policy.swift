import Foundation

@main
struct BrowserPolicyCheck {
    static func main() {
        let approved = [
            "https://docs.n8n.io/",
            "https://community.n8n.io/",
            "http://localhost:5678/",
            "http://127.0.0.1:5678/settings/api",
            "http://127.0.0.1:5678/settings/mcp",
            "http://127.0.0.1:5678/workflow/X8_r4",
            "http://127.0.0.1:5678/workflow/X8_r4/executions/42",
            "http://[::1]:5678/home/workflows",
        ]
        let blocked = [
            "https://docs.n8n.io.example.com/",
            "https://docs.n8n.io@other.example/",
            "https://someone@docs.n8n.io/",
            "http://docs.n8n.io/",
            "https://docs.n8n.io:444/",
            "https://docs.n8n.io/#session=test",
            "https://vault.bitwarden.eu/",
            "https://accounts.google.com/o/oauth2/v2/auth",
            "file:///etc/hosts",
            "data:text/plain,example",
            "http://localhost:4321/",
            "http://localhost:5678/webhook/sample",
            "http://localhost:5678/api/v1/workflows",
            "http://localhost:5678/settings/assistant",
            "http://localhost:5678/settings/api/other",
            "http://localhost:5678/settings/mcp/other",
            "http://localhost:5678/settings/mcp#extra",
            "http://localhost:4321/settings/mcp",
            "http://localhost:5678/settings/api?credential=test",
            "http://localhost:4321/settings/api",
            "http://192.168.1.50:5678/workflow/sample",
            "http://localhost:5678/workflow/%2e%2e/webhook/sample",
            "http://localhost:5678/workflow/sample/executions/42/stop",
        ]
        for url in approved { precondition(BrowserDestination.allows(URL(string: url)!), "Should allow \(url)") }
        for url in blocked { precondition(!BrowserDestination.allows(URL(string: url)!), "Should block \(url)") }
        let localEditor = URL(string: "http://localhost:5679/workflow/sample")!
        precondition(BrowserDestination.allows(localEditor, n8nEditorPort: 5679))
        precondition(!BrowserDestination.allows(localEditor))

        print("Verified native browser handoff allowlist.")
    }
}
