# Automation Hub Next for macOS

Requires macOS 13 or later, Node.js 24.14 or later, npm, and the Xcode Command Line Tools (`xcode-select --install`). Use a regular logged-in macOS account.

```sh
bash mac/hub install
bash mac/hub open
```

Or double-click **Start Hub.command** to install on first use and open the native window. After installation, **Automation Hub Next** in `~/Applications` also opens it. The locally signed bundle ships the React build, Hub source (including Studio and workers), and the locked production npm dependencies. It uses the Node executable found at install time; reinstall if that executable moves.

| Command | Result |
| --- | --- |
| `bash mac/hub build` | Runs `npm run build` and creates `mac/.build/Automation Hub Next.app` without installing it. |
| `bash mac/hub install` | Builds and installs the bundle and restarts its per-user LaunchAgent with the selected settings. Quit the old Next window before upgrading. |
| `bash mac/hub open` | Opens the installed app, installing or loading its LaunchAgent if needed. |
| `bash mac/hub stop` | Unloads the LaunchAgent for this login session; the next Start Hub command loads it again. To keep it stopped across logins, move the Next LaunchAgent plist out of `~/Library/LaunchAgents` after stopping it. |

Closing the window or quitting the app leaves `local.automationhub.next.service` running in the current graphical login session. The LaunchAgent starts at login and runs `hub/service.mjs` independently. No administrator access is required. The older `Automation Hub.app` is a separate installation.

## Local settings

- State, session files, and service logs default to `~/Library/Application Support/Automation Hub Next`. The directory must be owned by you and private (`0700`).
- The service listens on `127.0.0.1`, port `4321`. If another service uses that port, choose a different one; for example, `HUB_PORT=4322 bash mac/hub install`. Set an absolute `HUB_DATA_DIR` at installation to choose another state directory. Keep these settings consistent when reinstalling.
- The native browser handoff uses the loopback n8n editor on port `5678`. To authorize a different local port, install with `HUB_MAC_N8N_EDITOR_PORT=5679`; use the same port in the n8n service URL. The native app opens editor routes on that port, excluding webhook and API routes.
- Put integration credentials and other service settings in `service.env` in the data directory, using `KEY=value` entries. Create the file with `umask 077`, edit it privately, and verify it has mode `0600`. The service reads it directly at startup, so credentials do not go into the bundle, LaunchAgent plist, or shell command line. For changes to this file, run `bash mac/hub stop` followed by `bash mac/hub open`. Set absolute paths for configured executables because launchd does not load your shell profile.
- The LaunchAgent uses the signed-in account’s home directory and a fixed search path for macOS, Homebrew, Docker Desktop, and the installed Node path. It resolves Docker from those paths, including `/usr/local/bin/docker`. To elect Codex, set `HUB_AUTHOR_CODEX_BIN` or `HUB_WORKER_CODEX_EXECUTABLE` to the corresponding absolute executable path when running `bash mac/hub install`. The installer checks that selected executables are owned by root or the current account and cannot be changed by other users.
- If the window cannot connect, check `service.err.log` and `service.out.log` in the configured data directory. Confirm the port is free and reopen through **Start Hub.command** if the LaunchAgent was stopped.

The native window checks the private service’s signed identity challenge and authenticated health response before it opens the workspace. User-clicked links to Bitwarden (including `.eu` item shortcuts), n8n documentation, the configured local n8n editor, and Google consent URLs with a loopback callback and PKCE open in the default browser. Calendar `.ics` import and export use the standard macOS Open and Save dialogs.

## Disposable native check

Run `bash mac/hub build` and `node checks/mac-smoke.mjs` from a logged-in Mac desktop. It gives the bundled service a fresh data directory, ephemeral port, and separate LaunchAgent. It reads the rendered sections in WKWebView, closes the actual AppKit window, reopens it, and checks that the service PID and authenticated health are unchanged. The file-dialog check observes the native sheets and supplies synthetic input and output paths inside the test app; it does not drive the system file selector. The clean screenshot is `mac/.build/native-workspace.png`. If macOS denies screen capture, the screenshot contains the visible WKWebView rather than the window frame. No system-wide Accessibility permission is required.

After installing and opening the real bundle, `node checks/mac-installed.mjs` verifies its code signature, visible native window, authenticated service health, and Docker Desktop connectivity through the LaunchAgent’s configured search path.
