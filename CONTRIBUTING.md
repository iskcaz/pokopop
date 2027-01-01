# Contributing to PokoPop

Use Node.js 24 and pnpm 12.15.0. Run from the repository root with a clean working tree.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm check
node scripts/e2e-smoke.mjs
node scripts/check-public.mjs
```

The last command checks the Git index. Stage intended changes first. Never stage local signing overrides, generated bundles, credentials, real transcripts, `astra-assets/` or `local-theme/`. The allow-listed files under `apps/mobile-web/public/theme/` are public artwork and may be staged with their `LICENSE-ASSETS.md`. Use synthetic fixtures for tests. Run `pnpm demo`, `pnpm run build:demo` and check the AI-girl living room in both day/night themes plus the minimal layout after interface changes. Keep [English](README.md) and [Chinese](README_zh-CN.md) instructions in sync.

On macOS with Xcode, sync the web assets and verify the unsigned simulator build.

```sh
pnpm --filter @vpad/ios run sync
cd apps/ios/ios/App
xcodebuild -project App.xcodeproj -scheme App -configuration Debug \
  -destination 'generic/platform=iOS Simulator' \
  CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO build
```

Keep shared message types in `packages/protocol`. Preserve compatibility with existing pairings, local storage keys and Bonjour discovery. Keep the relay opaque and avoid logging user input, audio or pairing data. Add regression tests for behavioral fixes.

Open a focused pull request describing the change and checks you ran. Include only screenshots you can share and note third-party licenses. Contributions to project code are under [MIT](LICENSE). Public artwork contributions must be compatible with [CC BY-NC-SA 4.0](apps/mobile-web/public/theme/LICENSE-ASSETS.md) and include attribution. Report security issues [privately](SECURITY.md).
