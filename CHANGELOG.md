# Changelog

## v0.2.0

Cross-platform Android APK & Windows desktop installer release (same-Wi-Fi direct pairing + zero-config installers).

- **Android native app (`PokoPop-android.apk`)**: Capacitor 9 pure-Java Android client (Android 8.0+, zero Google Play Services) with NsdManager same-Wi-Fi discovery, built-in CameraX + ZXing offline QR scanner, P-256 ECDH 6-digit SAS confirmation, hardware-backed AndroidKeyStore credential encryption (`allowBackup="false"`), edge-to-edge safe-area insets, and 16 kHz AAC voice recording for computer ASR.
- **Windows desktop app & installer (`PokoPop-Setup-x64.exe` + `PokoPop-win-x64-portable.zip`)**: self-contained Windows 10/11 system tray app and zero-screen-capture UI Automation helper bundling verified Node.js 24 (`win-x64`), zero-dependency mDNS responder, zero-secret LAN discovery QR code, clipboard history exclusion (`Win+V` protection) with lossless restore, and per-user Inno Setup installer.
- **Cross-platform protocol & CI**: added `android_app` client type, Android Capacitor `localhost` origin support, Windows AI app & insert-only terminal whitelist, and automated GitHub Actions workflows for multi-OS CI and installer releases.

## v0.1.1

Full AI-girl living-room interaction mode and dual-license public artwork release.

- Bundle the public AI-girl living-room theme (`apps/mobile-web/public/theme/`, 45 WebP assets) in both the repository and GitHub Pages online demo, opening directly in the interactive living-room mode with three day/night rooms, 12 character sprites and animations, and the full slingshot prop set (`goods.webp` / `surprise.webp`).
- Keep one-tap switching to minimal card mode in settings, with prop sprite icons preserved on shortcuts and the rest pillow.
- Replace vendor-logo mark icons with clean code-generated two-letter color badges to avoid trademark issues while keeping all character and prop artwork intact.
- Establish clear split licensing: source code remains MIT, while bundled artwork under `apps/mobile-web/public/theme/` is licensed separately under CC BY-NC-SA 4.0 with full attribution to `ApprenTice-Von/AI-Fanworks`, ZipZipPipe, and 上善无形.
- Refresh README screenshots to show the daytime and nighttime AI-girl living-room interface.

## v0.1.0

First public source release of PokoPop.

- Try six simulated sessions with `pnpm demo` or the GitHub Pages online demo. Minimal cards support day and night themes.
- Pick a Mac session, dictate or type, review before delivery, and choose fill-only or immediate submission. Check live status and supported approvals.
- Build the iOS client in Xcode for same-Wi-Fi discovery, six-digit confirmation and Keychain pairing.
- Host the browser client over HTTPS and run the encrypted WebSocket relay in Docker for access across networks.
- Use optional local speech recognition on iPhone or Mac. Model downloads have separate terms and Mac model files have SHA-256 checks.
- Desktop support is macOS only. The interface is primarily Chinese with English and Chinese documentation.
