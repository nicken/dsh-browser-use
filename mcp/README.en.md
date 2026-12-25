# browser-pods — English summary

**A self-hosted MCP browser sandbox.** `browser-pods` is the `mcp/` component of the
[`dsh-browser-use`](../README.md) repository: a containerised multi-session browser server with
live viewing and replayable recordings. It is also usable on its own — point any MCP client at it.

The full documentation is in **[README.md](README.md)** (Chinese). This page is a one-page English
overview; the deep architecture and security notes live in the repository's
[docs/](../docs/) directory.

## Native Chrome on macOS

Install Google Chrome and Node.js 22+, then run `cd mcp && npm ci`.
Use `npm run native -- install` to start now and at each login, or `npm run native -- start`
for just this login if the LaunchAgent is not installed. The MCP endpoint is
`http://127.0.0.1:8787/mcp`. Use the same command with `status`, `doctor`, `logs -f`,
`stop` or `restart`. Stop preserves the login setting. Use `uninstall` to stop and remove
the login item while keeping local data. Close active sessions first. The aliases
`native:up` and `native:down` still work. See the [local operations guide](docs/MACOS-OPERATIONS.md).
For a foreground process use
`npm run start:native`, or `NATIVE_HEADLESS=0 npm run start:native` for a visible window.
Stop any existing service on the same ports first. Native mode uses separate profiles under
`data/native/`, three slots and a 15-minute idle timeout. It has no container isolation or noVNC.
Video and tracing default to off. Use the dashboard or `browser_view` to open a read-only
screencast of the active page. Take control for clicks, scrolling and text input, then explicitly
return control. Closing the viewer keeps automation paused until handback or session expiry.
The lock applies to this MCP service and the bundled DSH managed pod driver. Independent CDP
clients and scripts already running in the page are outside its scope. This view excludes OS dialogs.

### Internal checks with the native MCP

Use `browser_open({site_url:"https://qa.example.org"})` to select a dedicated Chrome directory,
then call `browser_navigate`. Scheme, host and effective port form the key. SSO redirects stay
in this profile. Omit both `site_url` and `profile` for temporary sessions. Session-only cookies
and expired credentials may require a fresh login. Keep `data/native/sites/` private.

The page tools report access issues. On a `handoff`, send the live link to the user, who can
take control, sign in and explicitly return control. The dashboard also offers opt-in browser
notifications while open. Use `browser_wait({session_id, until_resumed:true})` for up to
30 seconds per call. If still paused, wait again. Once resumed, observe the current page
and continue without replaying submissions. The calling Agent owns the task.
Use `browser_view({session_id, request_help:true})` for custom challenges or set
`auto_handoff:false` when testing the login form itself.

Native site sessions also keep first-party session cookies in memory for up to one hour
after the initial save. Restarting the service clears this cache. Use `restore_session:false`
to skip and clear the cached entry. This leaves Chrome's persistent data intact.
Check the page and role even when `session_restore` reports `restored`.

Use `browser_snapshot` to get references such as `@e2`. Pass `ref` to click or type.
Request `incremental:true` on the next snapshot, or `observe:true` on click, type or
press to receive an observation with the action. After navigation, a stale reference
or a handback, take a fresh snapshot before continuing. A failed observation alone
does not justify replaying a write.

## Docker features

- One isolated **Xvfb + Chromium + noVNC** sandbox per session (own display, profile, processes and
  ports) — no browser window pops up on the user's desktop.
- A **single MCP endpoint** (`http://127.0.0.1:8787/mcp`, streamable HTTP, stateless) that supplies
  a browser, drives the page with Playwright, and archives the run.
- **Live view** per session (noVNC URL returned by `browser_open`) plus a dashboard with thumbnails,
  operation logs and controls.
- **Replayable sessions**: on close, `video.webm`, `trace.zip` (Playwright trace) and `meta.json`
  are written under `data/artifacts/<session-id>/`.
- Up to `PODS_MAX` concurrent sessions (default 6), optional multiple instances per host.

![Dashboard](docs/dashboard.png)

## Docker quick start

With a 4 CPU / 8 GB Colima VM, set `PODS_CPUS=4`, `PODS_MEMORY=6g` and `PODS_MAX=3` in `mcp/.env`.
Create `data/` before startup and set `PODS_UID` and `PODS_GID` to its owner's numeric IDs.
Per-session `ttl_minutes` overrides the idle timeout (zero disables it). Dashboard polling and previews do not extend it.

Requires a Linux Docker host (the image runs Xvfb, TigerVNC x0vncserver, noVNC, openbox and Playwright Chromium).

```bash
cd mcp                      # repository root; use the project root when checked out standalone
docker compose up -d --build   # first build: several minutes
curl -s http://127.0.0.1:8787/healthz
```

- Dashboard: <http://127.0.0.1:8787/>
- MCP endpoint: `http://127.0.0.1:8787/mcp` (POST only; stateless)

End-to-end scripts once the server is running:

```bash
node scripts/smoke.mjs           # opens 3 browsers concurrently, drives them, closes and archives
node scripts/interact-test.mjs   # click / type / text / eval / snapshot round trip
```

## Connect an MCP client

DSH profile entry (tools then appear as `mcp__browser__*`):

```yaml
- insert:
    - id: mcp-browser
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: browser
        transport: streamable-http
        url: http://127.0.0.1:8787/mcp
        failOnStartupError: false
        toolCallTimeoutMs: 120000
```

Claude Code:

```bash
claude mcp add --transport http browser-pods http://127.0.0.1:8787/mcp
```

Any other MCP client: use `http://127.0.0.1:8787/mcp` as a streamable-HTTP server URL.

## Managed file transfers

Use `browser_upload({session_id, selector: "#files", files: [{name: "test.txt", text: "example"}]})` for a file input, including a hidden one. For a button that opens a picker, pass its ref and `chooser: true`. Each entry accepts UTF-8 text, standard base64 with optional mime_type, or just a leaf name staged in the session's upload_dir. Closing the session clears staging. Limit 10 files and 16 MiB total. Check the page and submit if required.

Use `browser_wait({session_id, selector: "main", text: "Ready", timeout_ms: 30000, observe: true})` for delayed updates. Call `browser_download({session_id, ref: "@e5"})` directly, without a preceding click. It clicks once, then archives the current page's first download and returns filename, bytes, sha256, server path and a relative artifact URL. Use the same authentication for that URL. Archives live past session close under ARTIFACTS_KEEP. Up to ten files per session, each checked against 64 MiB after download. These tools require a managed browser. Signed links are masked in snapshots, but screenshots, traces and files can still contain secrets.

## Tools (18)

`docker compose` sets `MCP_DRIVER_TOOLS=1`, which exposes all 18 tools. The code default is `0`
(supply-only, 5 tools) — useful when page driving is delegated to another CDP/MCP driver.

| Group | Tools |
|---|---|
| Lifecycle & observation (always, 5) | `browser_open`, `browser_list`, `browser_close`, `browser_view`, `browser_artifacts` |
| Page driving (13) | `browser_navigate`, `browser_snapshot`, `browser_click`, `browser_upload`, `browser_download`, `browser_type`, `browser_press`, `browser_eval`, `browser_wait`, `browser_text`, `browser_screenshot`, `browser_console`, `browser_network` |

Typical flow: `browser_open({ label, owner })` → drive with the page tools → `browser_close`
(archives video/trace). `browser_open({ cdp_url })` attaches to an existing Chrome DevTools endpoint
instead of creating a sandbox; closing only detaches from it.

## Certificate options

TLS certificates are validated by default.

| Name | Kind | Meaning |
|---|---|---|
| `ignore_cert_errors` | `browser_open` argument | Per session. `true` = explicitly skip certificate validation for this browser (trusted self-signed/internal sites) |
| `IGNORE_CERT_ERRORS` | environment variable | Server-wide default for newly created sessions; `0` by default |
| `ignore_cert_errors` | `describePod`/`browser_list` result field | Reports the session's effective setting |

When a navigation fails because of certificate validation, `browser_navigate` returns an actionable
hint: retry with a new session and `ignore_cert_errors: true` if (and only if) the target is trusted.
The exception applies to every page, subresource and WebSocket in that browser for the whole
session; it does not defend against a man-in-the-middle. Do not enable it for unknown public sites.

## Configuration essentials

| Variable | Default | Purpose |
|---|---|---|
| `LISTEN_HOST` / `LISTEN_PORT` | `127.0.0.1` / `8787` | Control plane and MCP |
| `PUBLIC_HOST` | `127.0.0.1` | Host used in generated live-view/dashboard URLs |
| `PODS_MAX` | `6` | Maximum concurrent sessions |
| `POD_IDLE_TTL_MIN` | `60` | Idle reclamation; `0` disables it |
| `MCP_DRIVER_TOOLS` | `0` in code; `1` in compose | Supply-only vs supply + driver tools |
| `IGNORE_CERT_ERRORS` | `0` | Default certificate behaviour for new sessions |
| `RECORD_VIDEO` / `RECORD_TRACE` | `1` / `1` | Session recording |
| `ARTIFACTS_KEEP` | `50` in code; `20` in compose | Archived sessions kept |
| `MCP_TOKEN` | empty | Bearer token for `/mcp` and the dashboard/`/api/*`; `/healthz` stays public |

The complete table (ports, display bases, VNC, viewport, instance name, …) is section 八 of
[README.md](README.md).

## Security in one paragraph

The control plane, noVNC and CDP ports listen on `127.0.0.1` by default. Keep it that way: the MCP
endpoint is privileged (it can drive browsers and evaluate JavaScript). `MCP_TOKEN`, when set,
covers `/mcp` and the dashboard/REST API, but it is a plaintext bearer token — put a TLS-terminating,
authenticating proxy in front of `/mcp` if it must leave loopback. noVNC has no password, so never
publish the noVNC/x0vncserver ports, and treat `data/artifacts` (video, trace, console/network captures)
as sensitive. See [../docs/SECURITY.md](../docs/SECURITY.md) for the full threat model.

## Documentation map

| Document | Contents |
|---|---|
| [README.md](README.md) | Full browser-pods documentation (Chinese) |
| [../README.md](../README.md) | Repository overview: DSH plugin + MCP server |
| [../docs/POSITIONING.md](../docs/POSITIONING.md) | When to use the plugin vs a pod |
| [../docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md) | Pod lifecycle, recording, MCP/HTTP layers |
| [../docs/SECURITY.md](../docs/SECURITY.md) | Threat models and deployment guidance |
| [../docs/DEVELOPMENT.md](../docs/DEVELOPMENT.md) | Local development, subtree workflow, releases |
| [../docs/TESTING.md](../docs/TESTING.md) | MCP config and certificate tests, CI |
| [../CREDITS.md](../CREDITS.md) | Third-party projects and inspirations |
| [../LICENSE](../LICENSE) | MIT |
