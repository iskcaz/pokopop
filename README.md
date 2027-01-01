# PokoPop

[简体中文](README_zh-CN.md) · [Release notes](CHANGELOG.md) · [Security](SECURITY.md)

Pick an AI session on your phone, dictate or type a short instruction, then send it to the right window on your Mac. Read long answers and code on the larger screen. PokoPop shows session status and lets you respond to supported approval prompts.

**v0.1.0** supports **macOS** on the desktop. The interface is primarily in Chinese. The public build opens in a minimal card view with day and night themes. No PokoPop account or hosted service is required.

## Architecture

```text
Phone (Web / iOS Capacitor)
  ├─ Same Wi-Fi Direct (6-digit SAS) ─▶ Mac Host (Node Daemon + Local ASR + mac-helper) ─▶ AI Agents
  └─ Self-hosted E2EE Relay (ciphertext only) ─▶ Mac Host ─▶ AI Agents
```

The first route stays on the local network. The relay route forwards encrypted message and audio frames, while the relay can still see connection metadata.

## Why PokoPop

| Capability | PokoPop | A single vendor's official mobile app | Tailscale + SSH / remote desktop |
| --- | --- | --- | --- |
| Multiple AI agents | One phone surface for supported agent sessions | Usually limited to one vendor | Depends on separate tools and windows |
| Phone-side session routing, voice and approvals | Built in, with a confirmation step before sending | Vendor-specific | Usually requires terminal or desktop UI |
| Account or VPN required | No PokoPop account; direct Wi-Fi or a self-hosted relay | Usually a vendor account | Tailscale or another VPN is normally required |
| Privacy and relay visibility | Direct mode stays local; self-hosted relay forwards ciphertext and sees metadata | Provider-dependent | VPN/remote host sees network and login metadata |

<p align="center">
  <img src="docs/media/day.png" width="280" alt="Day theme showing six simulated agent sessions and the voice input bar">
  <img src="docs/media/night.png" width="280" alt="The same six sessions in the night theme">
</p>

## Get the source

Use **Node.js 24** (required by Capacitor CLI 9.2.1) and **pnpm 12.15.0**. Install pnpm with `npm install --global pnpm@12.15.0` if needed. The first install and Swift package resolution require internet access.

```sh
git clone https://github.com/iskcaz/pokopop.git
cd pokopop
pnpm install --frozen-lockfile
```

### 1. Offline Demo · browser only

```sh
pnpm demo
```

This opens a loopback preview directly in **离线演示** (offline demo). If the browser stays closed, visit the local URL printed by Vite. Choose a card, tap **键盘打字** (keyboard), type a sample and try the send arrow. Sessions and delivery are simulated. No phone, pairing, microphone or model is needed for this exercise. Stop with Ctrl+C. On the regular pairing page, **先离线试用** starts the same trial.

For a zero-install trial, open the [GitHub Pages online demo](https://iskcaz.github.io/pokopop/) on a phone or desktop browser. It is deployed from the repository's `pages.yml` workflow using the public `dist-demo` build. The online demo is static and simulated, so it does not connect to a Mac, relay or microphone.

### 2. iPhone and Mac · same Wi-Fi, no server

Use a Mac with Xcode and its command line tools, an iPhone running iOS 16 or later, and an Apple ID signed into Xcode. A free Personal Team can sign a development build for your own device. Apple may require periodic re-signing. This release distributes source only.

```sh
pnpm build
pnpm --filter @vpad/ios run sync
cp -n apps/ios/ios/App/LocalSigning.xcconfig.example apps/ios/ios/App/LocalSigning.xcconfig
open apps/ios/ios/App/App.xcodeproj
```

1. Edit the ignored `LocalSigning.xcconfig` next to the Xcode project. Replace the example with a unique bundle ID and your team ID. Keep these stable for upgrades and Keychain access. The public default is `com.example.pokopop`. Select the **App** scheme, choose your iPhone, enable Developer Mode if prompted, and run. Repeat the sync after web changes.
2. Open a disposable chat on your Mac. Run `pnpm run start:mac --lan-only` from the repository root. Allow the indicated helper under **System Settings → Privacy & Security → Accessibility** and check with `pnpm run doctor:mac` in another terminal.
3. Allow Local Network on the phone. Under **附近电脑** (nearby computers), choose your Mac. Compare all six digits on both screens. Click **允许** (allow) on the Mac only for your own matching request. If discovery fails, check Wi-Fi client isolation and local network permissions.
4. Pick a session, type a harmless line, select **只填不发** (fill only), and tap the arrow. Verify the text appears in the intended input without submitting. **送出即发** submits immediately. Stop the Mac process with Ctrl+C.

### 3. Across networks · Docker relay and HTTPS web client

Use a server with a domain pointing to it, Docker Compose, and a host reverse proxy such as Caddy. Allow inbound TCP 80/443. The relay listens on loopback. The phone also needs a trusted HTTPS origin serving the web client.

```sh
# On the server, from a clean checkout after the frozen install
pnpm --filter @vpad/mobile-web... build
docker compose -f deploy/relay/docker-compose.yml up -d --build
curl -fsS http://127.0.0.1:8787/healthz
```

Publish only the **contents** of `apps/mobile-web/dist/` to a dedicated directory readable by Caddy, e.g. `/srv/pokopop`. Use the [Caddy site block](deploy/relay/Caddyfile.example) with your hostname, reload Caddy and check `https://pad.example.com/vpad/`. The example serves that directory under `/vpad/` and proxies WebSocket upgrades at `/vpad-ws`. Keep the trailing slash on the page URL. Never publish the project root.

On the **Mac**, complete the helper and Accessibility setup above, stop any earlier process, and replace both example hosts below.

```sh
pnpm build
VPAD_PAGE_BASE=https://pad.example.com/vpad/ \
VPAD_RELAY_URL=wss://pad.example.com/vpad-ws \
pnpm start:mac
```

Scan the private QR code with the phone camera to open the site, or open the QR image at the path printed on the Mac. Anyone with the link has the room key. The fragment stays out of HTTP requests, but the page can read it. Use a server and client build you trust. The relay sees connection metadata and forwards encrypted message and audio frames. Browser pairing uses local storage and does not grant native administrator privileges.

## Controls, audio and privacy

- **设置 → 外观** (settings → appearance) switches between **白天** (day) and **夜晚** (night). For custom badges, edit `BRAND_BADGES` in [pokedeck-state.ts](apps/mobile-web/src/pokedeck-state.ts). For a local character theme, provide your own licensed backgrounds, portraits, marks and sprite sheets in `apps/mobile-web/public/local-theme/`. Follow the exact filenames in [vite.config.ts](apps/mobile-web/vite.config.ts) and sprite layout in [deck.js](apps/mobile-web/src/deck.js). Rebuild and select **界面风格**. Incomplete sets fall back to cards. Complete sets enter normal builds and iOS sync. Keep them out of public deployments. The demo always omits them.
- Start with the keyboard. System dictation and third-party keyboards follow their providers’ data policies. Optional on-device recognition is under **设置 → 发射与道具 → 语音引擎 → 手机离线** in the iOS build. For Mac recognition, review [model terms and fingerprints](THIRD_PARTY_NOTICES.md), install Python 3 or uv, run `pnpm setup:mac-asr` and restart the Mac process. Choose **电脑算力** to send audio to your paired Mac.
- Paired devices can see task titles, activity summaries and approval prompts. Native LAN pairing grants management access and stores pairing data in Keychain. List devices with `pnpm run doctor:mac --devices`. Stop the Mac process before `pnpm run doctor:mac --revoke <deviceId>`, then restart. If a QR code leaked, restart with `--rotate` and pair again. Keep `~/.config/vpad` private. Existing configuration names and protocol identifiers are retained for compatibility.

## Uninstall and clean up

Stop the Mac process with Ctrl+C. In **System Settings → Privacy & Security → Accessibility**, turn off access for the PokoPop helper. Remove the local pairing and configuration directory (`~/.config/vpad`) after revoking any devices you no longer use. If you used the browser client, clear its site data and local storage for the PokoPop host. Delete the checkout and the downloaded iOS app when you are finished.

## License and development

PokoPop source code is [MIT licensed](LICENSE). Copyright (c) 2026 ethanxu. Official and private character artwork is excluded from the MIT grant and from this release. Third-party software, model weights, names and marks retain their own terms. See [third-party notices](THIRD_PARTY_NOTICES.md) and [contributing and build checks](CONTRIBUTING.md).
