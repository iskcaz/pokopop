# PokoPop

[简体中文](README_zh-CN.md) · [Release notes](CHANGELOG.md) · [Security](SECURITY.md)

Pick an AI session on your phone, dictate or type a short instruction, then send it to the right window on your Mac. Read long answers and code on the larger screen. PokoPop shows session status and lets you respond to supported approval prompts.

**v0.1.1** supports **macOS** on the desktop. The interface is primarily in Chinese. The public build opens in the full **AI-girl living-room interaction mode**, with three day/night rooms, character art, and the complete slingshot prop set. Settings provides a one-tap switch to the minimal card mode. No PokoPop account or hosted service is required.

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
  <img src="docs/media/day.png" width="280" alt="Daytime AI-girl living room with character art and props">
  <img src="docs/media/night.png" width="280" alt="Nighttime AI-girl living room with character art and props">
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

- **设置 → 外观** (settings → appearance) switches between **白天** (day) and **夜晚** (night), and **界面风格** switches between the default AI-girl living room and minimal cards. The default public theme includes three day/night rooms, character portraits, motion frames and the complete `goods.webp` / `surprise.webp` props. If a theme file is missing, the app safely falls back to minimal cards. To use your own licensed artwork, set `POKOPOP_THEME_DIR` to a directory with the filenames listed in [vite.config.ts](apps/mobile-web/vite.config.ts), then rebuild. Commercial distributions must replace the included non-commercial artwork with assets you have permission to use.
- Start with the keyboard. System dictation and third-party keyboards follow their providers’ data policies. Optional on-device recognition is under **设置 → 发射与道具 → 语音引擎 → 手机离线** in the iOS build. For Mac recognition, review [model terms and fingerprints](THIRD_PARTY_NOTICES.md), install Python 3 or uv, run `pnpm setup:mac-asr` and restart the Mac process. Choose **电脑算力** to send audio to your paired Mac.
- Paired devices can see task titles, activity summaries and approval prompts. Native LAN pairing grants management access and stores pairing data in Keychain. List devices with `pnpm run doctor:mac --devices`. Stop the Mac process before `pnpm run doctor:mac --revoke <deviceId>`, then restart. If a QR code leaked, restart with `--rotate` and pair again. Keep `~/.config/vpad` private. Existing configuration names and protocol identifiers are retained for compatibility.

## Uninstall and clean up

Stop the Mac process with Ctrl+C. In **System Settings → Privacy & Security → Accessibility**, turn off access for the PokoPop helper. Remove the local pairing and configuration directory (`~/.config/vpad`) after revoking any devices you no longer use. If you used the browser client, clear its site data and local storage for the PokoPop host. Delete the checkout and the downloaded iOS app when you are finished.

## Credits & artwork license

PokoPop source code is [MIT licensed](LICENSE), Copyright (c) 2026 ethanxu. The artwork shipped in `apps/mobile-web/public/theme/` is licensed separately under [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/). It is for non-commercial use, requires attribution, and adaptations must be shared under the same license. See [the asset license](apps/mobile-web/public/theme/LICENSE-ASSETS.md) for the full bilingual notice.

The character concepts are credited to [ApprenTice-Von/AI-Fanworks](https://github.com/ApprenTice-Von/AI-Fanworks), the `ApprenTice/AI-Girls-and-Chibis` community reference, [ZipZipPipe's *大 AI 与小 AI 们*](https://www.bilibili.com/video/BV1tE9XBbErS/) and [ZipZipPipe's profile](https://space.bilibili.com/4168597), all under CC BY-NC-SA 4.0. The DeepSeek whale-girl concept is by 上善无形 as a ZipZipPipe derivative design. PokoPop's chibi sprites, motion frames, three day/night living-room backgrounds and props are newly generated derivative assets based on those community concepts and keep the same license.

This is an unofficial community derivative project. It has no official affiliation with Google, OpenAI, Anthropic, DeepSeek, ByteDance, Tencent, xAI, Moonshot AI, Alibaba, Zhipu, Cursor or their respective products and trademarks. Third-party software, model weights, names and marks retain their own terms. See [third-party notices](THIRD_PARTY_NOTICES.md) and [contributing and build checks](CONTRIBUTING.md).
