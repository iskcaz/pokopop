import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");

const PUBLIC_THEME_WEBP = [
  "sun.webp", "moon.webp", "glass.webp", "glass-night.webp", "sakura.webp", "sakura-night.webp",
  "bare.webp", "goods.webp", "surprise.webp",
  "chatgpt.webp", "chatgpt-face.webp", "chatgpt-motion.webp",
  "claude.webp", "claude-face.webp", "claude-motion.webp",
  "cursor.webp", "cursor-face.webp", "cursor-motion.webp",
  "deepseek.webp", "deepseek-face.webp", "deepseek-motion.webp",
  "doubao.webp", "doubao-face.webp", "doubao-motion.webp",
  "gemini.webp", "gemini-face.webp", "gemini-motion.webp",
  "glm.webp", "glm-face.webp", "glm-motion.webp",
  "grok.webp", "grok-face.webp", "grok-motion.webp",
  "kimi.webp", "kimi-face.webp", "kimi-motion.webp",
  "qwen.webp", "qwen-face.webp", "qwen-motion.webp",
  "terminal.webp", "terminal-face.webp", "terminal-motion.webp",
  "workbuddy.webp", "workbuddy-face.webp", "workbuddy-motion.webp",
];

const REQUIRED_FILES = [
  "README.md", "README_en.md", "LICENSE", "THIRD_PARTY_NOTICES.md",
  "apps/mobile-web/public/theme/LICENSE-ASSETS.md",
  "SECURITY.md", "CONTRIBUTING.md", "CHANGELOG.md", ".github/workflows/ci.yml",
  "docs/media/day.png", "docs/media/night.png",
  "docs/media/demo-slingshot.gif", "docs/media/demo-props.gif",
];
const read = (path: string) => readFileSync(resolve(ROOT, path), "utf8");

describe("workspace structure & architecture guards", () => {
  it("ships the bilingual release files, matching screenshots and MIT notice", () => {
    for (const path of REQUIRED_FILES) expect(existsSync(resolve(ROOT, path)), path).toBe(true);
    for (const file of ["README.md", "README_en.md"]) {
      for (const term of ["PokoPop", "Node.js 24", "pnpm demo", "docs/media/day.png", "docs/media/night.png", "docs/media/demo-slingshot.gif", "docs/media/demo-props.gif"]) {
        expect(read(file), file).toContain(term);
      }
    }
    expect(read("README.md")).toContain("为什么做 PokoPop");
    expect(read("README.md")).toContain("AI 娘合租客厅互动模式");
    expect(read("README.md")).toContain("[English](README_en.md)");
    expect(read("README_en.md")).toContain("Why I Built PokoPop");
    expect(read("README_en.md")).toContain("AI-girl living-room interaction mode");
    expect(read("README_en.md")).toContain("[简体中文](README.md)");
    expect(read("LICENSE")).toContain("Copyright (c) 2026 ethanxu");
  });

  it("uses the public identity while preserving the local signing and Keychain boundary", () => {
    const ios = "apps/ios/ios/App/";
    const config = JSON.parse(read("apps/ios/capacitor.config.json"));
    expect(config).toMatchObject({appId: "com.example.pokopop", appName: "PokoPop"});
    const defaults = read(ios + "App/SigningDefaults.xcconfig");
    expect(defaults).toContain("PRODUCT_BUNDLE_IDENTIFIER = " + config.appId);
    expect(defaults).toContain('#include? "../LocalSigning.xcconfig"');
    expect(read(ios + "App.xcodeproj/project.pbxproj")).not.toMatch(/^\s*(PRODUCT_BUNDLE_IDENTIFIER|DEVELOPMENT_TEAM)\s*=/m);
    expect(read(ios + "App/PokeDeckPairingPlugin.swift")).toContain('Bundle.main.bundleIdentifier ?? "com.example.pokopop").pairing');
    expect(read(ios + "App/Info.plist")).toContain("<string>_pokedeck._tcp</string>");
    expect(read(ios + "App/Info.plist")).toMatch(/CFBundleDisplayName<\/key>\s*<string>PokoPop<\/string>/);
    expect(read("apps/mobile-web/index.html")).toContain("<title>PokoPop</title>");
    expect(JSON.parse(read("apps/mobile-web/public/manifest.webmanifest"))).toMatchObject({ name: "PokoPop", short_name: "PokoPop" });
  });

  it("keeps the public artwork allow-list and dual-license boundary explicit", () => {
    const themeDir = resolve(ROOT, "apps/mobile-web/public/theme");
    expect(existsSync(themeDir)).toBe(true);
    const themeFiles = readdirSync(themeDir);
    expect(PUBLIC_THEME_WEBP).toHaveLength(45);
    for (const file of PUBLIC_THEME_WEBP) expect(themeFiles, file).toContain(file);
    expect(themeFiles.filter((file) => /\.webp$/i.test(file))).toHaveLength(45);
    expect(themeFiles.filter((file) => file !== "LICENSE-ASSETS.md" && !PUBLIC_THEME_WEBP.includes(file))).toEqual([]);
    expect(themeFiles.filter((file) => /-mark\.(?:svg|webp)$/i.test(file))).toEqual([]);
    expect(read("apps/mobile-web/public/theme/LICENSE-ASSETS.md")).toContain("CC BY-NC-SA 4.0");
    expect(read("README.md")).toContain("AI 娘合租客厅互动模式");
    expect(read("README_en.md")).toContain("AI-girl living-room interaction mode");
  });

  it("keeps Android bridge privacy, backup, safe area, and build-time plugin boundaries", () => {
    const manifest = read("apps/android/android/app/src/main/AndroidManifest.xml");
    expect(manifest).toMatch(/android:allowBackup="false"/);
    expect(manifest).toContain('android:networkSecurityConfig="@xml/network_security_config"');
    expect(manifest).toMatch(/<activity[^>]+android:name=".QrScannerActivity"[^>]+android:exported="false"/);
    const config = JSON.parse(read("apps/android/capacitor.config.json"));
    expect(config.android.loggingBehavior).toBe("none");

    const main = read("apps/android/android/app/src/main/java/com/example/pokopop/MainActivity.java");
    const pairing = main.indexOf("registerPlugin(PokeDeckPairingPlugin.class)");
    const voice = main.indexOf("registerPlugin(PokeDeckVoicePlugin.class)");
    const superCall = main.indexOf("super.onCreate(savedInstanceState)");
    expect(pairing).toBeGreaterThan(-1);
    expect(voice).toBeGreaterThan(-1);
    expect(superCall).toBeGreaterThan(Math.max(pairing, voice));
    expect(main).toContain("WindowInsetsCompat.Type.systemBars()");
    expect(main).toContain("WindowInsetsCompat.Type.displayCutout()");
    expect(main).toContain("window.__POKEDECK_SAFE_AREA__");
    expect(main).toContain("pokedeck:safearea");

    for (const file of ["apps/android/android/build.gradle", "apps/android/android/app/build.gradle",
      "apps/android/package.json"]) {
      expect(read(file), file).not.toMatch(/com.google.gms|play-services|mlkit/i);
    }
    expect(read("apps/android/android/app/build.gradle")).toContain("'com.google.zxing:core:3.5.3'");
    expect(read("apps/android/android/app/src/main/java/com/example/pokopop/PokeDeckPairingPlugin.java"))
      .toMatch(/@CapacitorPlugin\(\s*name = "PokeDeckPairing"/);
    expect(read("apps/android/android/app/src/main/java/com/example/pokopop/PokeDeckVoicePlugin.java"))
      .toMatch(/@CapacitorPlugin\(\s*name = "PokeDeckVoice"/);
    expect(read("apps/android/android/app/proguard-rules.pro")).toContain("-keep class com.example.pokopop.**");
    expect(read(".gitignore")).toContain("apps/android/android/gradle/wrapper/gradle-wrapper.jar");
  });

  it("keeps Windows text injection behind the target allow-list, Win+V blocking, and default refusal", () => {
    const helper = read("apps/desktop/win-helper/WindowAutomation.cs");
    expect(helper).toContain("AllowedImage(Pid) == Image");
    expect(helper).not.toMatch(/chrome.exe|msedge.exe|firefox.exe/i);
    const clipboard = read("apps/desktop/win-helper/ClipboardGuard.cs");
    expect(clipboard).toContain("ExcludeClipboardContentFromMonitorProcessing");
    expect(clipboard).toContain("CanIncludeInClipboardHistory");
    expect(clipboard).toContain("CanUploadToCloudClipboard");
    const pairing = read("apps/desktop/win-app/PairingPromptForm.cs");
    expect(pairing).toContain("AcceptButton = CancelButton = reject;");
    expect(pairing).toContain("ActiveControl = reject;");
    expect(read("apps/desktop/win-app/MainForm.cs")).toContain("if (prompt == dialog && !exiting && available) bridge.PairingReply(id, dialog.Allowed)");
    const helperPairing = read("apps/desktop/win-helper/PairingDialog.cs");
    expect(helperPairing).toContain("form.AcceptButton = reject;");
    expect(helperPairing).toContain("form.CancelButton = reject;");
  });

  it("uses an App Store compatible permissive open-source license (MIT/Apache-2.0)", () => {
    const pkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8")) as {
      license?: string;
    };
    expect(["MIT", "Apache-2.0"]).toContain(pkg.license);
  });

  it("keeps @vpad/protocol strictly platform-agnostic (no OS/native deps)", () => {
    const protoPkg = JSON.parse(
      readFileSync(resolve(ROOT, "packages/protocol/package.json"), "utf8"),
    ) as { dependencies?: Record<string, string> };
    const deps = Object.keys(protoPkg.dependencies ?? {});
    const forbidden = ["node-pty", "ws", "react", "electron", "robotjs", "ffi-napi"];
    for (const bad of forbidden) {
      expect(deps, `@vpad/protocol must not depend on ${bad}`).not.toContain(bad);
    }
  });

  it("reads resolved layout padding (not raw env() custom properties) for iOS safe-area insets", () => {
    const css = readFileSync(resolve(ROOT, "apps/mobile-web/src/styles.css"), "utf8");
    const deck = readFileSync(resolve(ROOT, "apps/mobile-web/src/deck.js"), "utf8");
    expect(css).toContain("padding:var(--inset-top) 0 var(--inset-bottom)");
    expect(css).toContain("prefers-reduced-motion: reduce");
    expect(deck).toContain("css.paddingTop");
    expect(deck).toContain("css.paddingBottom");
  });

  it("keeps App Store privacy manifest registered, modern arm64 capability, and no hard-coded remote defaults", () => {
    const privacyPath = resolve(ROOT, "apps/ios/ios/App/App/PrivacyInfo.xcprivacy");
    expect(existsSync(privacyPath), "Missing iOS PrivacyInfo.xcprivacy").toBe(true);
    const privacy = readFileSync(privacyPath, "utf8");
    expect(privacy).toContain("NSPrivacyAccessedAPICategoryUserDefaults");

    const pbxproj = readFileSync(resolve(ROOT, "apps/ios/ios/App/App.xcodeproj/project.pbxproj"), "utf8");
    expect(pbxproj).toContain("PrivacyInfo.xcprivacy in Resources");

    const plist = readFileSync(resolve(ROOT, "apps/ios/ios/App/App/Info.plist"), "utf8");
    expect(plist).toContain("<string>arm64</string>");
    expect(plist).not.toContain("<string>armv7</string>");

    for (const file of ["scripts/start-mac.mjs", "scripts/mac-config.mjs", "apps/mobile-web/src/deck.js"]) {
      expect(read(file), file).not.toMatch(/(?:wss|https):\/\/[a-z0-9.-]+/i);
    }
  });

  it("never chains .then() directly onto Capacitor plugin addListener() calls (Capacitor 9 returns a synchronous handle)", () => {
    const mobileSrc = resolve(ROOT, "apps/mobile-web/src");
    const files = readdirSync(mobileSrc).filter((name) => /\.(?:js|ts|tsx)$/.test(name) && !name.endsWith(".test.ts"));
    for (const file of files) {
      const source = readFileSync(resolve(mobileSrc, file), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/[^\n]*/g, "");
      expect(
        source,
        `${file} must not chain .then() directly on addListener() — wrap with Promise.resolve(...) or await`,
      ).not.toMatch(/\.addListener\??\([\s\S]{0,160}?\)\s*\.then\s*\(/);
    }
  });

  it("never overrides absolute positioning on #send or .rest-card with position:relative", () => {
    const css = readFileSync(resolve(ROOT, "apps/mobile-web/src/styles.css"), "utf8");
    const relativeRules = css.match(/[^{}]+\{[^}]*position\s*:\s*relative[^}]*\}/g) ?? [];
    for (const rule of relativeRules) {
      const selector = rule.slice(0, rule.indexOf("{"));
      expect(selector, `CSS rule overrides #send absolute layout: ${rule}`).not.toMatch(/#send\b/);
      expect(selector, `CSS rule overrides .rest-card absolute layout: ${rule}`).not.toMatch(/\.rest-card\b/);
    }
  });

  it("cancels pointer/slingshot locks on blur/pagehide/visibilitychange and keeps tick() resilient against frame errors", () => {
    const deck = readFileSync(resolve(ROOT, "apps/mobile-web/src/deck.js"), "utf8");
    expect(deck).toContain("function cancelInteractions()");
    expect(deck).toContain("window.addEventListener('blur',cancelInteractions");
    expect(deck).toContain("window.addEventListener('pagehide',cancelInteractions");
    expect(deck).toContain("if(document.hidden)cancelInteractions()");
    expect(deck).toContain("function capturePointer(");
    expect(deck).toMatch(/function tick\(now\)\{\s*if\(disposed\)return;\s*frame=requestAnimationFrame\(tick\);/);
  });

  it("skips background layout and reconnects the native iOS safe area on resume", () => {
    const deck = readFileSync(resolve(ROOT, "apps/mobile-web/src/deck.js"), "utf8");
    const safe = readFileSync(resolve(ROOT, "apps/mobile-web/src/safe-area.ts"), "utf8");
    const bridge = readFileSync(resolve(ROOT, "apps/ios/ios/App/App/CapacitorView.swift"), "utf8");
    expect(deck).toMatch(/function\s+resize\(\)\s*\{\s*if\s*\(\s*document\.hidden\s*\)\s*\{?\s*return\b/);
    expect(deck).toContain("window.__POKEDECK_SAFE_AREA__");
    expect(deck).toMatch(/\bwatchSafeArea\([^;]*\bresize\b/);
    expect(safe).toMatch(/window\.addEventListener\(['"]pokedeck:safearea['"]/);
    expect(safe).toContain("new ResizeObserver(");
    expect(bridge).toMatch(/override func viewSafeAreaInsetsDidChange\(\)\s*\{[^}]*notifySafeAreaChanged\(\)/);
    expect(bridge).toContain("window.__POKEDECK_SAFE_AREA__");
    expect(bridge).toContain("pokedeck:safearea");
  });

  it("keeps obsolete keyboard terminology out of the mobile send controls", () => {
    const dir = resolve(ROOT, "apps/mobile-web/src");
    for (const file of readdirSync(dir)) {
      if (file.endsWith(".test.ts") || !/\.(?:js|ts|tsx|html|css)$/.test(file)) continue;
      expect(readFileSync(resolve(dir, file), "utf8"), file).not.toMatch(/自动回车|['"](?:回车|仅填)['"]/);
    }
  });

  it("keeps header chrome above #fx projectiles and prevents keyboard #pull activation from redirecting away from a selected agent", () => {
    const css = readFileSync(resolve(ROOT, "apps/mobile-web/src/styles.css"), "utf8");
    const fxZ = Number(css.match(/#fx\{[^}]*z-index:(\d+)/)?.[1] ?? -1);
    const headerZ = Number(css.match(/(?:^|\n)header\{[^}]*z-index:(\d+)/)?.[1] ?? -1);
    expect(fxZ).toBeGreaterThan(0);
    expect(headerZ).toBeGreaterThan(fxZ);

    const deck = readFileSync(resolve(ROOT, "apps/mobile-web/src/deck.js"), "utf8");
    expect(deck).toContain("else if(!selected&&targets.length===1)shoot(targets[0],p)");
    expect(deck).toContain("if(active.pendingApproval)");
  });

  it("keeps drag-to-sofa dropZone independent of mutable hold state and avoids darkening day slingshot on aim", () => {
    const deck = readFileSync(resolve(ROOT, "apps/mobile-web/src/deck.js"), "utf8");
    expect(deck).toMatch(/function\s+dropZone\s*\(\s*p\s*,\s*a\s*\)/);
    const dropIdx = deck.indexOf("function dropZone(");
    const dropBody = deck.slice(dropIdx, dropIdx + 160);
    expect(dropBody).not.toContain("hold.");
    expect(deck).not.toContain("$('agents').children");

    const css = readFileSync(resolve(ROOT, "apps/mobile-web/src/styles.css"), "utf8");
    expect(css).not.toContain("#home.aim:before");
    expect(css).not.toMatch(/\.aim(?::not\(\.dark\))?\s+#sling\b/);
  });

  it("removes the old header and roll call and keeps sleep management visible even with zero sleepers", () => {
    const mobile = resolve(ROOT, "apps/mobile-web/src");
    const html = readFileSync(resolve(mobile, "stage.html"), "utf8");
    const deck = readFileSync(resolve(mobile, "deck.js"), "utf8");
    const css = readFileSync(resolve(mobile, "styles.css"), "utf8");
    for (const source of [html, deck, css]) {
      expect(source).not.toMatch(/\b(?:bedroom|doorway|rollCall|roomTitle|closeDoor|updateDoor)\b/i);
    }
    const agents = html.slice(html.indexOf('<div id="agents">'), html.indexOf('<div id="sessions">'));
    const bar = agents.slice(0, agents.indexOf('<div id="sleepingAgents"'));
    expect(bar).toContain('<div id="sleepZone">');
    expect(bar).toContain('id="sleepToggle"');
    expect(bar).toContain("休眠中 (0)");
    expect(bar).toMatch(/<button id="manageSleep"[^>]*>管理<\/button>/);
    expect(bar).not.toMatch(/\s+hidden\b/);
    expect(deck).toContain("$('manageSleep').onclick=toggleManagement");
    expect(deck).not.toMatch(/(?:\bmanage|\btoggle|\$\(['"](?:sleepZone|sleepToggle|manageSleep)['"]\))\.hidden\s*=/);
    expect(css).toMatch(/#sleepZone\{[^}]*flex:none/);
    expect(css).toMatch(/#awakeAgents,#sleepingAgents[^{}]*\{[^}]*overflow:auto/);
  });

  it("keeps selection and live status on agent buttons separate from sleep actions", () => {
    const deck = readFileSync(resolve(ROOT, "apps/mobile-web/src/deck.js"), "utf8");
    for (const fn of ["listSessions", "refreshStatus"]) {
      const body = deck.slice(deck.indexOf(`function ${fn}()`)).split("\n}")[0];
      expect(body).toContain("$('agents').querySelectorAll('button[data-agent]')");
    }
    const row = deck.slice(deck.indexOf("function addAgentButton("), deck.indexOf("function renderAgents("));
    expect(row.match(/\.dataset\.agent\s*=/g)).toHaveLength(1);
    expect(row).toContain("action=button(row,");
    expect(row).toContain("sleepDrag.start(");
    expect(deck).toMatch(/function cancelInteractions\(\)\{[^}]*sleepDrag\.cancel\(\)/);
    // Explicit picks and room changes end initial auto-selection, even after an all-asleep launch.
    for (const fn of ["pick", "changeRoom"]) {
      const body = deck.slice(deck.indexOf(`function ${fn}(`)).split("\n}")[0];
      expect(body).toContain("initial=false");
    }
  });

  it("opens the toolbox from volley without unloading the shot or leaving the sling interactive", () => {
    const html = readFileSync(resolve(ROOT, "apps/mobile-web/src/stage.html"), "utf8");
    const deck = readFileSync(resolve(ROOT, "apps/mobile-web/src/deck.js"), "utf8");
    const volley = html.match(/<div id="volley">([\s\S]*?)<\/div>/)?.[1] ?? "";
    expect(volley).toMatch(/<button id="volleyBox"[^>]*aria-controls="toolbox"/);
    expect(volley).toContain('button id="volleyBounce"');
    expect(volley).toContain('button id="exitVolley"');
    expect(deck).toMatch(/toolButtons=\[[^\]]*'volleyBox'/);
    expect(deck).toContain("syncToyTray($('tray'),view==='volley'?prop:focusToy)");
    expect(deck).toContain("$('volleyBounce').onclick=()=>setBounce(!wild)");
    expect(deck).toContain("$('sling').hidden=drawerOpen||");
    expect(deck).toMatch(/pull\.onpointerdown=e=>\{\s*if\([^\n]*drawerOpen/);
    expect(deck).toMatch(/pull\.onclick=e=>\{\s*if\([^\n]*drawerOpen/);
    const drawer = deck.slice(deck.indexOf("function setDrawer("), deck.indexOf("for(const b of toolButtons){"));
    expect(drawer).not.toMatch(/parkDraft\(|\bload\(|\bprop\s*=[^=]/);
    expect(drawer).toContain("focus({preventScroll:true})");
    expect(deck).toContain("sw.tabIndex=-1");
    expect(deck).toContain("document.activeElement===label.control");
  });

  it("measures visible approvals after applying keyboard visibility and keeps short grids scrollable", () => {
    const deck = readFileSync(resolve(ROOT, "apps/mobile-web/src/deck.js"), "utf8");
    const css = readFileSync(resolve(ROOT, "apps/mobile-web/src/styles.css"), "utf8");
    expect(deck).toMatch(/classList\.toggle\('edit',editing\);\s*layoutStage\(w,h,scale\)/);
    expect(deck).toContain("approvalHeight:$('approval').offsetHeight");
    expect(deck).toContain("root.style.top=layout.stationTop+'px'");
    expect(deck).toMatch(/function sizeCards\(\)[^}]*layout\.stationHeight[^}]*root\.style\.height=height/);
    expect(css).toMatch(/#approval\{[^}]*bottom:calc\(100% - var\(--dock-top\) \+ 9px\)/);
    expect(css).toMatch(/#stations\.scrollable\{[^}]*overflow-y:auto/);
  });

  it("uses the same stationary room for actors, toy physics, stains and summary bounds", () => {
    const deck = readFileSync(resolve(ROOT, "apps/mobile-web/src/deck.js"), "utf8");
    expect(deck).toContain("stageLayout(height,top,bottom,");
    expect(deck).toContain("roomY=y=>layout.roomOffset+y*layout.roomScale");
    for (const call of ["step(dt,safeTop,", "residue(safeTop,", "paintShot(", "guide(aim.path,safeTop,"]) {
      expect(deck).toContain("toys." + call + "layout.roomFloor");
    }
    expect(deck).toMatch(/drawSummaries\(fx,people,summaryAgents,\{[^}]*bottom:layout\.roomFloor/);
    expect(deck.indexOf("drawVoice(fx,")).toBeGreaterThan(deck.indexOf("drawSummaries(fx,"));
    expect(deck).not.toMatch(/layout\.room(Floor|Scale|Offset)\s*[-+*/]?=[^=]/);
  });

  it("enforces Android/Windows security, signing and real-world clipboard/focus guards", () => {
    const ci = read(".github/workflows/ci.yml");
    const release = read(".github/workflows/release-installers.yml");
    expect(ci).toContain("--licenses");
    expect(release).toContain("--licenses");
    expect(ci).not.toContain("android-actions/setup-android");
    expect(release).not.toContain("android-actions/setup-android");
    expect(read("scripts/build-windows.mjs")).toContain("@vpad/relay");
    expect(release).toContain("ANDROID_KEYSTORE_BASE64");
    expect(release).toContain('--repo "$GITHUB_REPOSITORY"');
    expect(release).toContain("PokoPop-android-preview-debug.apk");
    expect(release).not.toContain("app-debug.apk dist-release/android/PokoPop-android.apk");

    const winProgram = read("apps/desktop/win-helper/Program.cs");
    const winClip = read("apps/desktop/win-helper/ClipboardGuard.cs");
    expect(winProgram).toContain("window.Focus()");
    expect(winClip).toContain("IsSkippableWrapperFormat");
    expect(winClip).toContain("ExcludeClipboardContentFromMonitorProcessing");
    expect(winClip).toContain("CanIncludeInClipboardHistory");

    const manifest = read("apps/android/android/app/src/main/AndroidManifest.xml");
    const mainActivity = read("apps/android/android/app/src/main/java/com/example/pokopop/MainActivity.java");
    expect(manifest).toContain('android:allowBackup="false"');
    expect(mainActivity.indexOf("registerPlugin(PokeDeckPairingPlugin.class)")).toBeLessThan(
      mainActivity.indexOf("super.onCreate(savedInstanceState)"),
    );
    expect(mainActivity).toContain("__POKEDECK_SAFE_AREA__");
  });
});
