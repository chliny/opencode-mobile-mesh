# OpenCode Mobile (Mesh Edition)

**The open-source Android client for the [opencode](https://github.com/sst/opencode) AI coding agent.**
AI-assisted coding from your phone — Android, via a direct APK or a build from source.

> **This edition** is a feature fork of [dzianisv/opencode-mobile](https://github.com/dzianisv/opencode-mobile)
> that embeds **ZeroTier and Tailscale networking** directly in the app, adds a
> **session file browser with fullscreen diff review**, **subagent session navigation**, and a long list of
> reliability and performance fixes. See [Features](#features) and [ZeroTier Networking](#zerotier-networking).
> Based on upstream **v0.4.15**.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Download APK](https://img.shields.io/badge/Download-APK-green?logo=android)](https://github.com/chliny/opencode-mobile-mesh/releases/latest)

> **Not affiliated with opencode.** OpenCode Mobile is an independent, community-built client and is
> not made by, endorsed by, or affiliated with the opencode / Anomaly team. It talks to an opencode
> server you run yourself, using opencode's open HTTP API.

---

**New: tap "Try a Demo" in the app to see the agent fix a real bug — reasoning, a grep, a diff, a permission prompt — in about 30 seconds, no server needed.**

**Also new: embedded ZeroTier and Tailscale networking — reach your self-hosted server over either mesh from anywhere, without a separate VPN app or tunnel service.**

---

## Install (Android)

There are **two ways** to install OpenCode Mobile today, both for Android:

1. **Direct signed APK** — download the latest release and install it manually:
   **https://github.com/chliny/opencode-mobile-mesh/releases/latest**

2. **Build from source** — follow the instructions in [Contributing](#contributing).

> Google Play and F-Droid publishing are not maintained by this fork. iOS is not available.

### Device requirements

- **Android 7.0 (API 24) or newer.** The minimum SDK is pinned to 24, so Android 11 (API 30) and Android 12 (API 31) devices are fully supported, including phones that never received an update past Android 12.
- A self-hosted opencode server the phone can reach (see [Quick Start](#quick-start)).

---

OpenCode Mobile is a React Native / Expo app that brings the power of the [opencode](https://github.com/sst/opencode) AI coding agent to your phone. Connect to your own self-hosted opencode server over your local network, a Cloudflare Tunnel, ngrok, or the app's embedded Tailscale or ZeroTier networking — and write, review, and ship code from anywhere. The mobile client is **free and open-source** under the MIT license. There is no feature gate, no telemetry you did not opt into, and no ad network.

---

<p align="center">
  <img src="distribution/demo.gif" width="240" alt="OpenCode Mobile demo — connect to your server, browse sessions, and watch the AI agent stream a reply" />
</p>

<sub>Real on-device capture: add a connection, browse sessions, and watch the agent stream a response. Verified end-to-end on an Android emulator against a live opencode server (build me.chliny.opencode.mesh).</sub>

---

## Features

### Networking & connections

- **Embedded ZeroTier networking** — join a ZeroTier mesh network from inside the app using userspace `libzt`, with no Android VPN slot or separate ZeroTier app ([details](#zerotier-networking))
- **Embedded Tailscale networking** — authenticate and join your tailnet from inside the app, then reach your server through an app-local relay without a separate Tailscale app ([details](#tailscale-networking))
- **Custom planet files** — point the embedded ZeroTier node at your own controller root via the document picker (content-addressed, SHA-256 verified)
- **Multi-connection** — manage multiple opencode servers (local network, Cloudflare Tunnel, ngrok, embedded Tailscale, or embedded ZeroTier)

### Coding sessions

- **Streaming chat** — token-by-token streaming responses directly from your opencode server
- **Session management** — browse, create, and resume coding sessions; per-session chat drafts survive switching between conversations
- **Subagent navigation** — jump straight into a subagent's session from its task tool card, and back out
- **Tool call approval** — review and approve (or reject) tool calls before the agent executes them
- **Model clarity** — proper catalog display names and actionable model errors surfaced in chat

### Terminal

- **Integrated terminal** — open a terminal for the active project or session directly from the app
- **Multiple PTY sessions** — create, switch between, and close independent terminal sessions
- **Interactive shell** — send commands over a live WebSocket connection with real-time output
- **Terminal controls** — use arrow keys, Escape, Tab, Ctrl, Enter, and clear-screen shortcuts on mobile
- **ANSI output** — render terminal colors, cursor movement, carriage returns, and wide characters

### Code review

- **Fullscreen diff review** — every file change rendered as a colored, syntax-highlighted diff in a dedicated review screen at task end
- **Session file browser** — explore the workspace tree, open files, and inspect repository (VCS) status without leaving the session
- **Inline diffs** — apply-patch tool output rendered inline as readable diffs on message cards

### Reliability & performance

- **Resilient live updates** — SSE streams self-heal after network loss and reconnects; sessions reconcile automatically without restarting the screen (including over ZeroTier relays)
- **Faster startup** — reduced connection/session cold-start latency, cached recent-session lists, deferred diff prefetching
- **Fast file browsing** — cached workspace file trees for snappy directory navigation

### Privacy & security

- **Biometric unlock** — Face ID, Touch ID, or Android fingerprint protects the app and individual message sends
- **Secure credential storage** — server credentials stored in the Android Keystore via `expo-secure-store`
- **Notification privacy** — server content is kept off the lock screen
- **Explicit telemetry only** — crash reporting is opt-in and requires an explicit destination; connection failures are never auto-reported

### Extras

- **Offline demo mode** — tap "Try a Demo" to see a full bug-fix walkthrough (reasoning → grep → diff → permission prompt) with zero setup, right from the empty state

---

## Quick Start

**Don't have a server yet?** Install the app and tap **Try a Demo** on the Sessions screen first — no setup required. It plays back a scripted bug-fix session through the app's real chat, diff, and permission-approval UI, offline, in about 30 seconds.

**Step 1 — Start opencode on your machine**

```bash
# Install opencode (if you haven't already)
npm install -g opencode-ai

# Run opencode in server mode
OPENCODE_SERVER_PASSWORD=yourpassword opencode serve --hostname 0.0.0.0 --port 4096
```

**Step 2 — Install OpenCode Mobile** via the [latest direct APK](#install-android) (or build from source — see [CONTRIBUTING.md](CONTRIBUTING.md)).

**Step 3 — Add a connection in the app**

Open the app, tap **Add Connection**, and choose your connection type:

- **Local network** — your machine's LAN IP, e.g. `http://192.168.1.100:4096`
- **Tunnel** — a Cloudflare Tunnel or ngrok URL, e.g. `https://my-opencode.trycloudflare.com`
- **Tailscale** — your machine's Tailscale IP or MagicDNS hostname, e.g. `http://100.x.x.x:4096`; the app authenticates and connects through its embedded Tailscale node ([details](#tailscale-networking))
- **ZeroTier** — your machine's ZeroTier-managed IP, e.g. `http://10.147.x.x:4096`; the app joins the ZeroTier network through its embedded userspace node ([details](#zerotier-networking))

Enter the password you set in Step 1, tap **Connect**, and you're in.

---

## How It Works

OpenCode Mobile is a thin client. It speaks the opencode HTTP + SSE API: listing sessions, sending messages, streaming responses, and subscribing to file-change events. All AI model calls are handled by your opencode server — you bring your own API keys (OpenAI, Anthropic, etc.) and the app never touches them. The app never proxies your code or conversation through our servers.

```
┌─────────────────────────────────────┐
│         OpenCode Mobile             │
│  (React Native / Expo, this repo)   │
└──────────────┬──────────────────────┘
                │  HTTP + SSE
                │  (LAN / tunnel / embedded Tailscale / embedded ZeroTier)
               ▼
┌─────────────────────────────────────┐
│       opencode server               │
│  (github.com/sst/opencode, MIT)     │
│  Running on your laptop / VPS       │
└──────────────┬──────────────────────┘
               │  API calls
               ▼
┌─────────────────────────────────────┐
│   Your AI provider                  │
│  (OpenAI / Anthropic / Gemini / …)  │
│  Your keys, your bill               │
└─────────────────────────────────────┘
```

---

## Tailscale Networking

The Android build embeds a Tailscale node and connects it to your tailnet from inside the app. The
first connection may require interactive authentication in a browser. After authentication, the app
uses an app-local relay to forward HTTP + SSE traffic to the configured Tailscale address.

Constraints: the opencode endpoint must use `http://` when accessed through the embedded relay. You can
use a Tailscale IPv4 address such as `100.x.x.x` or a MagicDNS hostname. HTTPS endpoints are rejected by
the embedded relay rather than silently weakening certificate validation.

---

## ZeroTier Networking

This edition embeds the official [`zerotier/libzt`](https://github.com/zerotier/libzt) userspace socket
library, compiled from source into the Android app. It does **not** declare an Android `VpnService`,
create a TUN interface, change routes, or occupy Android's single VPN slot — a separate system VPN can
still run alongside it.

How it works:

1. **Embedded node** — the app starts its userspace ZeroTier node and joins the configured network.
2. **Local relay** — HTTP + SSE traffic is forwarded to your server's ZeroTier IP over an app-local
   localhost listener.
3. **Approvable joins** — if the network requires authorization, the connection error shows the stable
   ZeroTier node ID to approve in your network controller.

Constraints: the opencode endpoint must be a numeric IPv4/IPv6 address over `http://` (HTTPS is rejected
rather than silently weakening certificate validation). Full technical documentation, including custom
planet files and build requirements: [docs/embedded-zerotier.md](docs/embedded-zerotier.md).

---

## Project Status

**Current version: v1.2.0 (Mesh Edition)**

| Feature | Status |
|---|---|
| Embedded ZeroTier networking | Stable |
| Embedded Tailscale networking | Stable |
| Session file browser + fullscreen diff review | Stable |
| Subagent session navigation | Stable |
| Offline demo mode | Stable |
| First-run onboarding clarity | Stable |
| Multi-connection management | Stable |
| Session list + creation + per-session drafts | Stable |
| Streaming chat | Stable |
| Integrated terminal with multiple PTY sessions | Stable |
| Diff viewer (inline + fullscreen) | Stable |
| Biometric unlock | Stable |
| Tool call approval UI | Stable |
| SSE auto-recovery / resilient live updates | Stable |
| Sentry crash reporting (opt-in) | Stable |
| Custom ZeroTier planet files | Stable |
| Cloudflare / ngrok tunnel wizard | Beta |

---

## Contributing

We welcome bug reports, feature requests, and pull requests. See [CONTRIBUTING.md](CONTRIBUTING.md) for how to set up a dev environment and the contribution process.

**Building from source** (required for the Mesh Edition): the app compiles `libzt` from source via a
pinned git submodule, so clone recursively first:

```sh
git submodule update --init --recursive
```

Toolchain requirements (JDK 17, NDK 27, CMake 3.30.5, …) and step-by-step build instructions are in
[docs/embedded-zerotier.md](docs/embedded-zerotier.md).

---

## Privacy

OpenCode Mobile does not collect personal data. Optional Sentry crash reporting (opt-in, off by default) sends anonymised crash traces to Sentry. No analytics SDKs are bundled. Credentials are stored exclusively on-device in the OS keystore.

---

## License

MIT — see [LICENSE](LICENSE).

---

## Acknowledgments

- [sst/opencode](https://github.com/sst/opencode) — the AI coding agent this app connects to (MIT)
- [Expo](https://expo.dev) — the React Native toolchain powering the app
- Every contributor who filed a bug, opened a PR, or starred the repo
