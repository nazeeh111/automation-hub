# Automation Hub Next for macOS

Requires macOS 13 or later, Node.js 24.14 or later, npm, and the Xcode Command Line Tools (`xcode-select --install`). Use a regular logged-in macOS account.

```sh
bash mac/hub install
bash mac/hub open
```

Or double-click **Start Hub.command** to install on first use and open the native window. After saving connection settings, choose **Automation Hub Next → Restart Background Service** in the Mac menu. Wait for active Studio and worker steps to finish before confirming.

After installation, **Automation Hub Next** in `~/Applications` also opens it. The locally signed bundle opens the workflow library. The app uses the local service for Studio, observation and worker checkpoints. It ships the locked production npm dependencies and uses the Node executable found at install time; reinstall if that executable moves.

| Command | Result |
| --- | --- |
| `bash mac/hub build` | Runs `npm run build` and creates `mac/.build/Automation Hub Next.app` without installing it. |
| `bash mac/hub install` | Builds and installs the bundle and restarts its per-user LaunchAgent with the selected settings. Quit the old Next window before upgrading. |
| `bash mac/hub open` | Opens the installed app, installing or loading its LaunchAgent if needed. |
| `bash mac/hub backup` | Pauses the installed Hub, verifies a snapshot in its private sibling Backups folder and restarts the service if it was running. Finish any active worker and Studio steps first. |
| `bash mac/hub stop` | Unloads the LaunchAgent for this login session; the next Start Hub command loads it again. To keep it stopped across logins, move the Next LaunchAgent plist out of `~/Library/LaunchAgents` after stopping it. |

Closing the window or quitting the app leaves `local.automationhub.next.service` running in the current graphical login session. The LaunchAgent starts at login and runs `hub/service.mjs` independently. No administrator access is required. The older `Automation Hub.app` is a separate installation.

Before stopping the running Hub, the installer checks service identity and worker readiness. If the installed version reports a write in progress, wait for the operation to finish and retry. The installer then stops the service and verifies a snapshot of any nonempty data directory before replacing the app or LaunchAgent. This includes retained state after uninstall and a restored folder before its first launch. If capture fails, the replacement is withheld and the installer attempts to bring the previous service back. Keep an independent [n8n backup](../maintenance/README.md) of its database and encryption material. Reinstallation reuses the managed state directory, service port and editor port. Set their environment overrides when you intend to change them. The installer checks service identity and health and can roll back the staged bundle and LaunchAgent; the separate backup is the recovery source for state.

## Connect an always-on host

A build from a clean release checkout includes that Git revision’s tracked files in the signed bundle. In **Connection settings → Set up continuous cloud execution**, supply the trusted SSH alias and timezone. **Install and connect** opens Terminal with the selected release and host. Keep that window open for the operator session. **Already installed** offers reconnect and verification. Builds made from modified or exported source show the checkout commands instead. [Cloud setup](../cloud/README.md)

## Local settings

- State, session files, and service logs default to `~/Library/Application Support/Automation Hub Next`. The directory must be owned by you and private (`0700`).
- The service listens on `127.0.0.1`, port `4321`. If another service uses that port, choose a different one; for example, `HUB_PORT=4322 bash mac/hub install`. Set an absolute `HUB_DATA_DIR` at installation to choose another state directory. Keep these settings consistent when reinstalling.
- The native browser handoff uses the loopback n8n editor on port `5678`. To authorize a different local port, install with `HUB_MAC_N8N_EDITOR_PORT=5679`; use the same port in the n8n service URL. The native app opens editor routes on that port, excluding webhook and API routes.
- Put integration credentials and other service settings in `service.env` in the data directory, using `KEY=value` entries. Create the file with `umask 077`, edit it privately, and verify it has mode `0600`. The service reads it directly at startup, so credentials do not go into the bundle, LaunchAgent plist, or shell command line. For changes to this file, run `bash mac/hub stop` followed by `bash mac/hub open`. Set absolute paths for configured executables because launchd does not load your shell profile.
- The LaunchAgent uses the signed-in account’s home directory and a fixed search path for macOS, Homebrew, Docker Desktop, and the installed Node path. The installer resolves a trusted Docker executable, preferring `/usr/local/bin/docker` when available, and uses it for the worker sandbox by default. Set `HUB_WORKER_DOCKER_EXECUTABLE` or `HUB_WORKER_DOCKER_SOCKET` in `service.env` for a different local Docker setup.
- The installer also checks the bundled Codex CLI locations in ChatGPT and Codex for macOS. If Studio already has a working CLI and sign-in, no global CLI installation or additional model service is needed.
- Put `HUB_AUTHOR_*` and `HUB_WORKER_*` settings in the same private file. Use absolute executable paths for `HUB_AUTHOR_CODEX_BIN` and `HUB_WORKER_CODEX_EXECUTABLE` when configuring those features.
- If the window cannot connect, check `service.err.log` and `service.out.log` in the configured data directory. Confirm the port is free and reopen through **Start Hub.command** if the LaunchAgent was stopped.

The native window checks the private service’s signed identity challenge and authenticated health response before it opens the n8n workflow visualizer. User-clicked links to the configured local n8n editor and approved n8n support sites open in the default browser.

## Bundle inputs

The app uses the checked-in `AutomationHubNext.icns`. To regenerate it after changing the icon, create an empty `AutomationHubNext.iconset` directory, run `swift mac/Icon.swift AutomationHubNext.iconset` and compile the icon set with the Apple icon utility. The installer packages compiled UI assets and the service runtime. React is bundled into the frontend at build time.

## Disposable native check

In a Finder-synced checkout, set `HUB_MAC_BUILD_DIR` to the same absolute, unsynced project build directory for both commands. macOS can attach Finder metadata to an app in a synced directory during signing.

Run `bash mac/hub build` and `node checks/mac-smoke.mjs` from a logged-in Mac desktop. The check gives the bundled service a fresh data directory, ephemeral port, and separate LaunchAgent. It exercises workflow selection, graph and run evidence, the inspector, light and dark appearance, and editor browser handoff in WKWebView. It closes and reopens the AppKit window and checks that the service PID and authenticated health are unchanged. The clean screenshots are in `mac/.build/`. If macOS denies screen capture, the screenshots contain the visible WKWebView rather than the window frame. No system-wide Accessibility permission is required.

To check data compatibility across signed builds, set `HUB_MAC_PREVIOUS_BUNDLE` to the absolute path of a prior `.app` built in a separate checkout. The same smoke check boots that bundle's service first, writes preferences, unloads the disposable LaunchAgent, and boots the current bundle against that state. It checks the original UI token and saved preferences before opening the current WKWebView. This checks service and state compatibility without installing either bundle.

Run `node checks/mac-upgrade.mjs` to rehearse installation in a disposable home with a unique LaunchAgent. The test verifies custom settings, a snapshot before first launch after restore, retained data without an app, manual backup and recovery after an unsafe snapshot is refused.

After installing and opening the real bundle, `node checks/mac-installed.mjs` verifies its code signature, compares the served JavaScript and CSS with the production build, and checks Docker Desktop connectivity through the LaunchAgent’s search path. It quits and reopens the installed window and verifies that the authenticated service keeps the same PID.
