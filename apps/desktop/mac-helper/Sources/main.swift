import AppKit
import ApplicationServices
import Carbon.HIToolbox
import Foundation

struct HelperResult: Codable {
    let ok: Bool
    let reasonCode: String?
    let detail: String?
}

func emit(_ result: HelperResult) {
    let encoder = JSONEncoder()
    if let data = try? encoder.encode(result) {
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write(Data([0x0A]))
    }
}

func secureInputActive() -> Bool {
    return IsSecureEventInputEnabled()
}

// Default whitelist focuses strictly on AI Agent desktop apps & coding terminals/IDEs.
// Generic browsers (Chrome / 豆包浏览器) are intentionally excluded by default.
let allowedBundleIds: Set<String> = [
    "com.google.antigravity",
    "com.openai.codex",
    "com.openai.chat",
    "com.google.GeminiMacOS",
    "com.bot.pc.doubao",
    "com.tencent.workbuddy.mac",
    "com.apple.Terminal",
    "com.googlecode.iterm2",
    "com.todesktop.230313mzl4w4u92",
    "com.microsoft.VSCode",
    "com.anthropic.claudefordesktop",
]

let allowedAppNames: Set<String> = [
    "Antigravity",
    "ChatGPT",
    "Gemini",
    "Doubao",
    "豆包",
    "WorkBuddy",
    "Terminal",
    "终端",
    "iTerm2",
    "Cursor",
    "Visual Studio Code",
    "Claude",
    "Codex",
]

func isAppAllowed(_ app: NSRunningApplication) -> Bool {
    if let bid = app.bundleIdentifier, allowedBundleIds.contains(bid) {
        return true
    }
    if let name = app.localizedName, allowedAppNames.contains(name) {
        return true
    }
    return false
}

func isRequestedTargetAllowed(appName: String?, bundleId: String?) -> Bool {
    if let bundleId, !bundleId.isEmpty, allowedBundleIds.contains(bundleId) {
        return true
    }
    if let appName, !appName.isEmpty, allowedAppNames.contains(appName) {
        return true
    }
    return false
}

func asAXElement(_ ref: CFTypeRef?) -> AXUIElement? {
    guard let ref else { return nil }
    guard CFGetTypeID(ref) == AXUIElementGetTypeID() else { return nil }
    return unsafeBitCast(ref, to: AXUIElement.self)
}

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    let status = AXUIElementCopyAttributeValue(element, name as CFString, &value)
    guard status == .success else { return nil }
    return value
}

func isAttributeSettable(_ element: AXUIElement, _ name: String) -> Bool {
    var settable = DarwinBoolean(false)
    let status = AXUIElementIsAttributeSettable(element, name as CFString, &settable)
    return status == .success && settable.boolValue
}

func actionNames(_ element: AXUIElement) -> [String] {
    var arr: CFArray?
    guard AXUIElementCopyActionNames(element, &arr) == .success, let list = arr as? [String] else {
        return []
    }
    return list
}

func elementLabel(_ element: AXUIElement) -> String {
    for key in [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute] {
        if let raw = attribute(element, key as String) as? String {
            let cleaned = raw.replacingOccurrences(of: "\n", with: " ").trimmingCharacters(in: .whitespacesAndNewlines)
            if !cleaned.isEmpty {
                return cleaned
            }
        }
    }
    return ""
}

func warmAccessibility(_ app: NSRunningApplication) -> AXUIElement {
    let application = AXUIElementCreateApplication(app.processIdentifier)
    // Enable both attributes so Electron/Chromium apps (ChatGPT/Codex, Antigravity) expose their live DOM AX tree.
    AXUIElementSetAttributeValue(application, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    AXUIElementSetAttributeValue(application, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
    return application
}

func walkAX(_ root: AXUIElement, maxDepth: Int, maxNodes: Int, visitor: (AXUIElement, Int, String) -> Bool) {
    var budget = maxNodes
    func dfs(_ el: AXUIElement, _ depth: Int) -> Bool {
        if depth > maxDepth || budget <= 0 { return true }
        budget -= 1
        let role = (attribute(el, kAXRoleAttribute as String) as? String) ?? ""
        if !visitor(el, depth, role) { return false }
        guard let children = attribute(el, kAXChildrenAttribute as String) as? [AnyObject] else { return true }
        for child in children {
            if budget <= 0 { return false }
            if let c = asAXElement(child) {
                if !dfs(c, depth + 1) { return false }
            }
        }
        return true
    }
    _ = dfs(root, 0)
}

func systemFocusedPid() -> pid_t? {
    let sys = AXUIElementCreateSystemWide()
    guard let appEl = asAXElement(attribute(sys, kAXFocusedApplicationAttribute as String)) else {
        return nil
    }
    var pid: pid_t = 0
    guard AXUIElementGetPid(appEl, &pid) == .success else { return nil }
    return pid
}

func isForegroundVerified(_ app: NSRunningApplication) -> Bool {
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier else {
        return false
    }
    if let focusedPid = systemFocusedPid() {
        return focusedPid == app.processIdentifier
    }
    return true
}

func focusedElement(_ app: NSRunningApplication) -> AXUIElement? {
    let application = AXUIElementCreateApplication(app.processIdentifier)
    return asAXElement(attribute(application, kAXFocusedUIElementAttribute as String))
}

let terminalBundleIds: Set<String> = [
    "com.apple.Terminal",
    "com.googlecode.iterm2",
]

func isEditable(_ element: AXUIElement, bundleId: String? = nil) -> Bool {
    guard let role = attribute(element, kAXRoleAttribute as String) as? String else {
        return false
    }
    if let subrole = attribute(element, kAXSubroleAttribute as String) as? String,
       subrole == (kAXSecureTextFieldSubrole as String)
    {
        return false
    }
    if let enabled = attribute(element, kAXEnabledAttribute as String) as? Bool, !enabled {
        return false
    }
    if let editable = attribute(element, "AXEditable") as? Bool {
        return editable
    }
    // Terminal emulators expose the live TTY pane as a read-only AXTextArea (AXValue is not settable via AX,
    // only keyboard/paste events are accepted; password prompts are already blocked by IsSecureEventInputEnabled).
    if let bundleId, terminalBundleIds.contains(bundleId), role == (kAXTextAreaRole as String) {
        return true
    }
    let textInputRoles: Set<String> = [
        kAXTextAreaRole as String,
        kAXTextFieldRole as String,
        kAXComboBoxRole as String,
    ]
    if textInputRoles.contains(role) {
        // Require explicit settable value/selectedText so read-only labels/textareas fail closed.
        return isAttributeSettable(element, kAXValueAttribute as String)
            || isAttributeSettable(element, kAXSelectedTextAttribute as String)
    }
    return false
}

func appWindows(_ app: NSRunningApplication, warmElectron: Bool = true, includeUntitled: Bool = false) -> [(element: AXUIElement, title: String)] {
    let application = warmElectron ? warmAccessibility(app) : AXUIElementCreateApplication(app.processIdentifier)
    guard let raw = attribute(application, kAXWindowsAttribute as String) as? [AnyObject] else {
        return []
    }
    var windows: [(AXUIElement, String)] = []
    for item in raw {
        guard let win = asAXElement(item) else { continue }
        let title = attribute(win, kAXTitleAttribute as String) as? String ?? ""
        if includeUntitled || !title.isEmpty { windows.append((win, title)) }
    }
    return windows
}

func focusedWindow(_ app: NSRunningApplication) -> AXUIElement? {
    let application = AXUIElementCreateApplication(app.processIdentifier)
    if let focused = asAXElement(attribute(application, kAXFocusedWindowAttribute as String)) {
        return focused
    }
    if let mainWin = asAXElement(attribute(application, kAXMainWindowAttribute as String)) {
        return mainWin
    }
    return appWindows(app, warmElectron: false).first?.element
}

func focusedWindowTitle(_ app: NSRunningApplication) -> String? {
    guard let win = focusedWindow(app),
          let title = attribute(win, kAXTitleAttribute as String) as? String,
          !title.isEmpty
    else { return nil }
    return title
}

func stripWorkBuddyTimestamp(_ raw: String) -> String {
    let pattern = #"\s+(?:\d+(?:秒|分钟|小时|天)前|刚刚|昨天|前天|\d+月\d+日)$"#
    guard let regex = try? NSRegularExpression(pattern: pattern) else { return raw }
    let range = NSRange(raw.startIndex..., in: raw)
    return regex.stringByReplacingMatches(in: raw, range: range, withTemplate: "").trimmingCharacters(in: .whitespacesAndNewlines)
}

func stripDoubaoSuffix(_ raw: String) -> String {
    var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if s.hasSuffix(" 归档对话 更多") {
        s = String(s.dropLast(" 归档对话 更多".count))
    } else if s.hasSuffix(" 更多") {
        s = String(s.dropLast(" 更多".count))
    }
    return s.trimmingCharacters(in: .whitespacesAndNewlines)
}

/// Extract clickable sidebar conversations from known multi-session AI desktop apps.
func extractSessions(bundleId: String, win: AXUIElement, limit: Int = 15) -> [(title: String, element: AXUIElement)] {
    var results: [(title: String, element: AXUIElement)] = []
    var seen = Set<String>()

    func appendUnique(_ title: String, _ el: AXUIElement) {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !seen.contains(trimmed), results.count < limit else { return }
        seen.insert(trimmed)
        results.append((trimmed, el))
    }

    if bundleId == "com.openai.codex" || bundleId == "com.openai.chat" {
        var activeTitle = ""
        walkAX(win, maxDepth: 42, maxNodes: 3200) { el, _, role in
            if role == "AXWebArea" && activeTitle.isEmpty {
                activeTitle = (attribute(el, kAXTitleAttribute as String) as? String) ?? ""
            }
            if role == "AXGroup" {
                var hasArchive = false
                var mainBtn: (String, AXUIElement)? = nil
                walkAX(el, maxDepth: 4, maxNodes: 20) { subEl, sd, srole in
                    if srole == "AXButton" {
                        let t = (attribute(subEl, kAXTitleAttribute as String) as? String) ?? ""
                        if t == "归档聊天" || t == "Archive chat" {
                            hasArchive = true
                        } else if sd == 1 && !t.isEmpty && mainBtn == nil && !t.contains("置顶") && !t.contains("开始新聊天") && !t.contains("New chat") {
                            mainBtn = (t, subEl)
                        }
                    }
                    return true
                }
                if hasArchive, let btn = mainBtn {
                    appendUnique(btn.0, btn.1)
                }
            }
            return results.count < limit
        }
        // Put the currently active conversation first if it is among the extracted sidebar items.
        if !activeTitle.isEmpty, let idx = results.firstIndex(where: { $0.title == activeTitle }), idx > 0 {
            let item = results.remove(at: idx)
            results.insert(item, at: 0)
        }
        return results
    }

    if bundleId == "com.google.antigravity" {
        var lastLink: (String, AXUIElement)? = nil
        walkAX(win, maxDepth: 40, maxNodes: 2800) { el, _, role in
            let lbl = elementLabel(el)
            if role == "AXLink" && !lbl.isEmpty && lbl != "新建会话" && lbl != "插件" && !lbl.contains("新建对话") && !lbl.contains("New conversation") {
                lastLink = (lbl, el)
            } else if role == "AXButton" && (lbl == "归档会话" || lbl == "Archive conversation") {
                if let link = lastLink {
                    appendUnique(link.0, link.1)
                }
                lastLink = nil
            }
            return results.count < limit
        }
        return results
    }

    if bundleId == "com.google.GeminiMacOS" {
        var afterFilter = false
        walkAX(win, maxDepth: 14, maxNodes: 2200) { el, _, role in
            if role == "AXButton" {
                let lbl = elementLabel(el)
                if lbl.contains("按任务状态过滤对话") || lbl == "全部" || lbl == "All" {
                    afterFilter = true
                    return true
                }
                if afterFilter && !lbl.isEmpty {
                    let acts = actionNames(el)
                    if acts.contains("AXShowMenu") && acts.contains("AXPress") {
                        appendUnique(lbl, el)
                    }
                }
            }
            return results.count < limit
        }
        return results
    }

    if bundleId == "com.tencent.workbuddy.mac" {
        var inList = false
        let stopMarkers: Set<String> = ["收起", "关闭", "活动通知", "消息中心", "成长计划"]
        let skipLabels: Set<String> = ["筛选", "搜索", "收起侧边栏", "WorkBuddy"]
        walkAX(win, maxDepth: 20, maxNodes: 2200) { el, _, role in
            let lbl = elementLabel(el)
            if role == "AXLink" && lbl == "WorkBuddy" {
                inList = true
                return true
            }
            if role == "AXButton" && lbl == "筛选" {
                inList = true
                return true
            }
            if inList && role == "AXButton" {
                if lbl.hasPrefix("查看更多") || stopMarkers.contains(lbl) {
                    return false
                }
                if !lbl.isEmpty && !skipLabels.contains(lbl) {
                    let clean = stripWorkBuddyTimestamp(lbl)
                    appendUnique(clean, el)
                }
            }
            return results.count < limit
        }
        return results
    }

    if bundleId == "com.bot.pc.doubao" {
        var inList = false
        walkAX(win, maxDepth: 28, maxNodes: 2600) { el, _, role in
            let lbl = elementLabel(el)
            if role == "AXButton" && lbl.contains("对话列表设置") {
                inList = true
                return true
            }
            if inList && role == "AXLink" && lbl.hasSuffix(" 更多") {
                let clean = stripDoubaoSuffix(lbl)
                appendUnique(clean, el)
            }
            return results.count < limit
        }
        return results
    }

    return results
}

func isAlreadyOnSession(_ app: NSRunningApplication, sessionTitle: String) -> Bool {
    let trimmed = sessionTitle.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return false }
    if let winTitle = focusedWindowTitle(app), !winTitle.isEmpty {
        // Antigravity window titles look like "<Session Title> - <Workspace>" or "<Session Title>".
        if winTitle == trimmed || winTitle.hasPrefix(trimmed + " ") || winTitle.hasPrefix(trimmed + " -") {
            return true
        }
        // Gemini prefixes the active conversation with the product name. Keep this exact so a
        // similarly named conversation can never be treated as the active target by accident.
        if app.bundleIdentifier == "com.google.GeminiMacOS", winTitle == "Gemini - \(trimmed)" {
            return true
        }
    }
    if let bid = app.bundleIdentifier, (bid == "com.openai.codex" || bid == "com.openai.chat"),
       let win = focusedWindow(app)
    {
        var activeWebTitle = ""
        walkAX(win, maxDepth: 12, maxNodes: 400) { el, _, role in
            if role == "AXWebArea" {
                activeWebTitle = (attribute(el, kAXTitleAttribute as String) as? String) ?? ""
                return false
            }
            return true
        }
        if activeWebTitle == trimmed {
            return true
        }
    }
    return false
}

func selectSession(_ app: NSRunningApplication, sessionTitle: String) -> Bool {
    // If the app is already displaying this exact conversation (for instance, the user just typed or pasted
    // part of a message on Mac and is continuing from phone), do NOT click the sidebar link and steal caret focus.
    if isAlreadyOnSession(app, sessionTitle: sessionTitle) {
        return true
    }
    guard let bid = app.bundleIdentifier, let win = focusedWindow(app) else { return false }
    let sessions = extractSessions(bundleId: bid, win: win, limit: 40)
    guard let matched = sessions.first(where: { $0.title == sessionTitle }) else {
        return false
    }
    let status = AXUIElementPerformAction(matched.element, kAXPressAction as CFString)
    if bid == "com.google.GeminiMacOS" {
        // Chromium's AX bridge can return a non-success status even when the click is
        // accepted and navigation has started. Gemini exposes the active conversation
        // in its window title, so verify that exact post-click state before continuing.
        for _ in 0..<25 {
            if isAlreadyOnSession(app, sessionTitle: sessionTitle) {
                return true
            }
            usleep(40_000)
        }
        return false
    }
    guard status == .success else { return false }
    usleep(280_000)
    return true
}

func elementFrame(_ element: AXUIElement) -> CGRect? {
    guard let posRef = attribute(element, kAXPositionAttribute as String),
          let sizeRef = attribute(element, kAXSizeAttribute as String)
    else { return nil }
    var pos = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(posRef as! AXValue, .cgPoint, &pos),
          AXValueGetValue(sizeRef as! AXValue, .cgSize, &size),
          size.width > 4, size.height > 4
    else { return nil }
    return CGRect(origin: pos, size: size)
}

func clickInsideElementEnd(_ element: AXUIElement) {
    guard let rect = elementFrame(element) else { return }
    let savedLoc = CGEvent(source: nil)?.location
    // Click near the inner right-bottom area of the composer so Chromium/Electron places the caret
    // right at the end of any text or link the user already pasted on Mac.
    let targetPt = CGPoint(
        x: min(rect.maxX - 18, rect.midX + rect.width * 0.35),
        y: min(rect.maxY - 10, rect.midY)
    )
    let source = CGEventSource(stateID: .privateState)
    let down = CGEvent(mouseEventSource: source, mouseType: .leftMouseDown, mouseCursorPosition: targetPt, mouseButton: .left)
    let up = CGEvent(mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: targetPt, mouseButton: .left)
    down?.post(tap: .cghidEventTap)
    usleep(25_000)
    up?.post(tap: .cghidEventTap)
    if let savedLoc {
        usleep(20_000)
        CGWarpMouseCursorPosition(savedLoc)
    }
}

func elementComposerHint(_ element: AXUIElement) -> String {
    var parts: [String] = []
    for key in [kAXDescriptionAttribute as String, kAXTitleAttribute as String, "AXPlaceholderValue"] {
        if let raw = attribute(element, key) as? String {
            let cleaned = raw.replacingOccurrences(of: "\n", with: " ").trimmingCharacters(in: .whitespacesAndNewlines)
            if !cleaned.isEmpty { parts.append(cleaned) }
        }
    }
    return parts.joined(separator: " ")
}

/// Locate and focus the primary chat composer AXTextArea inside a whitelisted AI app window.
/// Always fails closed (returns nil) if keyboard focus cannot be verified on an editable element.
func focusComposerIfNeeded(_ app: NSRunningApplication) -> AXUIElement? {
    let bid = app.bundleIdentifier
    if let existing = focusedElement(app), isEditable(existing, bundleId: bid) {
        return existing
    }
    guard let win = focusedWindow(app) else { return nil }
    var preferred: AXUIElement? = nil
    var fallback: AXUIElement? = nil
    let preferredKeywords = [
        "Message input",
        "和 Codex 一起工作",
        "问问 Gemini",
        "今天帮你做些什么",
        "发消息或创建任务",
        "Ask",
        "Message",
        "发消息",
        "输入",
    ]

    walkAX(win, maxDepth: 45, maxNodes: 4000) { el, _, role in
        guard role == (kAXTextAreaRole as String) || role == (kAXTextFieldRole as String) else {
            return true
        }
        guard isEditable(el, bundleId: bid) else { return true }
        let hint = elementComposerHint(el)
        if preferred == nil && preferredKeywords.contains(where: { hint.localizedCaseInsensitiveContains($0) }) {
            preferred = el
            return false
        }
        if role == (kAXTextAreaRole as String) {
            fallback = el
        } else if fallback == nil {
            fallback = el
        }
        return true
    }

    guard let target = preferred ?? fallback else { return nil }
    _ = AXUIElementSetAttributeValue(target, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    _ = AXUIElementPerformAction(target, kAXPressAction as CFString)
    for _ in 0..<5 {
        if let nowFocused = focusedElement(app), isEditable(nowFocused, bundleId: bid) {
            return nowFocused
        }
        usleep(25_000)
    }
    // Chromium/Electron contenteditable composers often ignore AXPress; click inside the composer's
    // end edge while preserving the user's pointer location, then verify live editable focus.
    clickInsideElementEnd(target)
    for _ in 0..<12 {
        if let nowFocused = focusedElement(app), isEditable(nowFocused, bundleId: bid) {
            return nowFocused
        }
        usleep(30_000)
    }
    return nil
}

func raiseWindow(_ app: NSRunningApplication, element: AXUIElement, expectedTitle: String? = nil) -> Bool {
    AXUIElementPerformAction(element, kAXRaiseAction as CFString)
    AXUIElementSetAttributeValue(element, kAXMainAttribute as CFString, kCFBooleanTrue)
    for _ in 0..<10 {
        if let expectedTitle, focusedWindowTitle(app) == expectedTitle {
            return true
        }
        if expectedTitle == nil, let focused = focusedWindow(app), CFEqual(focused, element) {
            return true
        }
        usleep(20_000)
    }
    if let expectedTitle {
        return focusedWindowTitle(app) == expectedTitle
    }
    return focusedWindow(app).map { CFEqual($0, element) } ?? false
}

func raiseSpecificWindow(_ app: NSRunningApplication, windowTitle: String) -> Bool {
    let wins = appWindows(app, warmElectron: true)
    guard let matched = wins.first(where: { $0.title == windowTitle }) else {
        return false
    }
    return raiseWindow(app, element: matched.element, expectedTitle: windowTitle)
}

func reopenIfNoWindows(_ app: NSRunningApplication) {
    guard appWindows(app, warmElectron: false, includeUntitled: true).isEmpty, let url = app.bundleURL else { return }
    let config = NSWorkspace.OpenConfiguration()
    config.activates = true
    let sem = DispatchSemaphore(value: 0)
    NSWorkspace.shared.openApplication(at: url, configuration: config) { _, _ in
        sem.signal()
    }
    _ = sem.wait(timeout: .now() + .milliseconds(600))
    // Give macOS a brief moment to materialize the reopened main window.
    for _ in 0..<12 {
        if !appWindows(app, warmElectron: true).isEmpty { break }
        usleep(50_000)
    }
}

func activateAndWait(_ app: NSRunningApplication, timeoutMs: Int = 600) -> Bool {
    reopenIfNoWindows(app)
    let application = warmAccessibility(app)
    AXUIElementSetAttributeValue(application, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    _ = app.activate()
    let stepUs: useconds_t = 20_000
    let maxSteps = max(1, timeoutMs / 20)
    for _ in 0..<maxSteps {
        if isForegroundVerified(app) {
            usleep(50_000)
            return isForegroundVerified(app)
        }
        usleep(stepUs)
    }
    return isForegroundVerified(app)
}

func triggerNewChat(_ app: NSRunningApplication) -> Bool {
    let bid = app.bundleIdentifier ?? ""
    // For Terminal / iTerm2, Cmd+N opens a brand-new terminal window cleanly.
    if bid == "com.apple.Terminal" || bid == "com.googlecode.iterm2" {
        postKey(45, flags: .maskCommand) // Cmd+N
        usleep(300_000)
        return true
    }

    // Try clicking an explicit New Chat / 新建会话 button in the app's AX tree first.
    if let win = focusedWindow(app) {
        let exactTargets: Set<String> = [
            "新建会话",
            "发起新对话",
            "新对话 ⇧ ⌘ K",
            "新工作任务 ⌘ N",
            "新对话",
            "新聊天",
            "开启新对话",
            "New chat",
            "New conversation",
        ]
        var found: AXUIElement? = nil
        walkAX(win, maxDepth: 40, maxNodes: 3000) { el, _, role in
            guard role == (kAXButtonRole as String) || role == "AXLink" else { return true }
            let lbl = elementLabel(el)
            if exactTargets.contains(lbl) {
                found = el
                return false
            }
            return true
        }
        if let btn = found, AXUIElementPerformAction(btn, kAXPressAction as CFString) == .success {
            usleep(350_000)
            _ = focusComposerIfNeeded(app)
            return true
        }
    }

    // Fallback: Cmd+N (ChatGPT "新聊天", Doubao, WorkBuddy, Cursor, etc.)
    postKey(45, flags: .maskCommand) // Cmd+N
    usleep(350_000)
    _ = focusComposerIfNeeded(app)
    return true
}

// Only buttons with an explicit enabled state are eligible. Labels are compared
// in full: e.g. 取消置顶, 取消收藏, 取消关注, 取消归档, 取消静音, 取消选择,
// and background-daemon kill buttons like 取消任务 never match as active chat generation.
struct WindowControls {
    typealias Button = (element: AXUIElement, label: String)
    static let stopLabels: Set<String> = [
        "取消 (⌃c)", "cancel (⌃c)", "取消 (ctrl+c)", "cancel (ctrl+c)",
        "停止 (esc)", "stop (esc)", "取消 (esc)", "cancel (esc)",
        "停止", "停止生成", "停止回答", "停止输出", "停止思考", "停止响应", "停止运行", "停止回复",
        "stop", "stop generating", "stop response", "cancel run", "stop streaming",
    ]
    static let strongApprovals: Set<String> = [
        "允许", "批准", "同意", "运行命令", "继续执行", "allow", "approve", "proceed", "run command",
    ]
    static let approvals = strongApprovals.union([
        "允许一次", "始终允许", "本次允许", "接受", "接受全部", "确认执行", "运行", "继续",
        "allow once", "allow always", "accept", "accept all", "run",
    ])
    static let rejections: Set<String> = [
        "拒绝", "不允许", "驳回", "放弃", "拒绝全部", "reject", "deny", "decline", "reject all",
    ]

    private(set) var stop: Button?
    private var approve: Button?
    private var strongApprove: Button?
    private var reject: Button?
    private var cancel: Button?

    mutating func observe(_ element: AXUIElement, label: String) {
        let key = label.lowercased()
        let button = (element, label)
        if Self.stopLabels.contains(key) {
            stop = stop ?? button
        } else if Self.approvals.contains(key) {
            // Prefer one-time permission if several options are offered.
            if approve == nil || ["允许一次", "本次允许", "allow once"].contains(key)
                || ["始终允许", "allow always"].contains(approve?.label.lowercased() ?? "") {
                approve = button
            }
            if Self.strongApprovals.contains(key) { strongApprove = strongApprove ?? button }
        } else if Self.rejections.contains(key) {
            reject = reject ?? button
        } else if key == "取消" || key == "cancel" {
            cancel = cancel ?? button
        }
    }

    var pair: (approve: Button, reject: Button)? {
        if let approve, let reject { return (approve, reject) }
        if let strongApprove, let cancel { return (strongApprove, cancel) }
        return nil
    }

    var status: String { pair != nil ? "waiting" : stop != nil ? "busy" : "idle" }
}

func enabledButtonLabel(_ element: AXUIElement) -> String? {
    guard attribute(element, kAXEnabledAttribute as String) as? Bool == true else { return nil }
    for key in [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute] {
        if let raw = attribute(element, key as String) as? String {
            let label = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if !label.isEmpty { return label }
        }
    }
    return nil
}

// One AX round trip per non-button node. Never pair controls from separate
// windows or report idle for an inaccessible / truncated window tree.
func scanControls(_ win: AXUIElement) -> WindowControls? {
    var controls = WindowControls()
    let keys = [kAXRoleAttribute, kAXChildrenAttribute, kAXHiddenAttribute] as CFArray
    var remaining = 6000
    func visit(_ node: AXUIElement, depth: Int) -> Bool {
        guard depth < 64, remaining > 0 else { return false }
        remaining -= 1
        var values: CFArray?
        guard AXUIElementCopyMultipleAttributeValues(node, keys, [], &values) == .success,
              let fields = values as? [AnyObject], fields.count == 3, let role = fields[0] as? String
        else { return false }
        if fields[2] as? Bool == true { return depth > 0 }
        if depth > 0 && role == kAXWindowRole { return true }
        if role == kAXButtonRole, let label = enabledButtonLabel(node) {
            controls.observe(node, label: label)
        }
        guard let children = fields[1] as? [AnyObject] else { return depth > 0 }
        for child in children {
            if let element = asAXElement(child), !visit(element, depth: depth + 1) { return false }
        }
        return true
    }
    guard visit(win, depth: 0) else { return nil }
    return controls
}

func approvalSummary(near button: AXUIElement) -> String? {
    // Only direct static text in the button group or its immediate parent.
    var node = button
    for _ in 0..<2 {
        guard let parent = asAXElement(attribute(node, kAXParentAttribute as String)),
              attribute(parent, kAXRoleAttribute as String) as? String != kAXWindowRole,
              let children = attribute(parent, kAXChildrenAttribute as String) as? [AnyObject]
        else { break }
        for child in children.prefix(24) {
            guard let sibling = asAXElement(child),
                  attribute(sibling, kAXRoleAttribute as String) as? String == kAXStaticTextRole
            else { continue }
            let label = elementLabel(sibling)
            if !label.isEmpty {
                // Also stay inside the protocol's UTF-16 length bound for emoji.
                var summary = String(label.prefix(80))
                while summary.utf16.count > 120 { summary.removeLast() }
                if !summary.isEmpty { return summary }
            }
        }
        node = parent
    }
    return nil
}

struct RunningAppWindow: Encodable {
    let appName: String
    let bundleId: String
    let pid: pid_t
    var windowTitles: [String] = []
    var sessions: [String] = []
    var observedStatus: String?
    var pendingApproval: [String: String]?

    var priority: Int {
        switch observedStatus {
        case "waiting": return 3
        case "busy": return 2
        case "idle": return 1
        default: return 0
        }
    }
}

func listWindows() {
    let apps = NSWorkspace.shared.runningApplications.filter {
        $0.activationPolicy == .regular && isAppAllowed($0)
    }
    var merged: [String: RunningAppWindow] = [:]
    var order: [String] = []
    for app in apps {
        let appName = app.localizedName ?? ""
        let bundleId = app.bundleIdentifier ?? ""
        let key = bundleId.isEmpty ? appName : bundleId
        var item = RunningAppWindow(appName: appName, bundleId: bundleId, pid: app.processIdentifier)
        var wins = app.isHidden ? [] : appWindows(app, includeUntitled: true).filter {
            attribute($0.element, kAXMinimizedAttribute as String) as? Bool != true
                && attribute($0.element, kAXHiddenAttribute as String) as? Bool != true
        }
        // An untitled window can be addressed safely only as the single app target.
        if wins.count > 1 { wins.removeAll { $0.title.isEmpty } }
        // Keep the winning window, its sidebar sessions and its status together.
        var primary = 0
        for (index, win) in wins.enumerated() {
            guard let controls = scanControls(win.element) else { continue }
            if item.observedStatus == nil || (item.observedStatus == "idle" && controls.status == "busy") || controls.status == "waiting" {
                primary = index
                item.observedStatus = controls.status
            }
            if let pair = controls.pair {
                var prompt = ["approveLabel": pair.approve.label, "rejectLabel": pair.reject.label]
                prompt["summary"] = approvalSummary(near: pair.approve.element)
                item.pendingApproval = prompt
                break
            }
        }
        // Gemini may expose a utility window such as "用量限额" before its chat window.
        // Prefer a visible window that actually exposes the conversation sidebar so the
        // published windowTitle and sessions always describe the same AX tree.
        if bundleId == "com.google.GeminiMacOS",
           !wins.isEmpty,
           extractSessions(bundleId: bundleId, win: wins[primary].element, limit: 1).isEmpty,
           let sessionWindow = wins.indices.first(where: { index in
               index != primary
                   && !extractSessions(bundleId: bundleId, win: wins[index].element, limit: 1).isEmpty
           })
        {
            primary = sessionWindow
        }
        if primary > 0 {
            let selected = wins.remove(at: primary)
            wins.insert(selected, at: 0)
        }
        item.windowTitles = wins.map { $0.title }.filter { !$0.isEmpty }
        if let firstWin = wins.first, !bundleId.isEmpty {
            item.sessions = extractSessions(bundleId: bundleId, win: firstWin.element, limit: 15).map { $0.title }
            if let active = item.sessions.firstIndex(where: { firstWin.title == $0 || firstWin.title.hasPrefix($0 + " - ") }), active > 0 {
                let selected = item.sessions.remove(at: active)
                item.sessions.insert(selected, at: 0)
            }
        }
        if var other = merged[key] {
            if other.priority >= item.priority { swap(&item, &other) }
            for title in other.windowTitles where !item.windowTitles.contains(title) {
                item.windowTitles.append(title)
            }
            for session in other.sessions where !item.sessions.contains(session) {
                item.sessions.append(session)
            }
        } else {
            order.append(key)
        }
        merged[key] = item
    }
    if let data = try? JSONEncoder().encode(order.compactMap { merged[$0] }) {
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write(Data([0x0A]))
    }
}

func findApp(bundleId: String?, appName: String?, windowTitle: String? = nil) -> NSRunningApplication? {
    let candidates = NSWorkspace.shared.runningApplications.filter { candidate in
        if let bundleId, !bundleId.isEmpty {
            return candidate.bundleIdentifier == bundleId
        }
        if let appName, !appName.isEmpty {
            return candidate.localizedName == appName
        }
        return false
    }
    if let windowTitle, !windowTitle.isEmpty {
        if let exact = candidates.first(where: { appWindows($0, warmElectron: true).contains(where: { $0.title == windowTitle }) }) {
            return exact
        }
    }
    return candidates.first
}

func readStdinJson() -> [String: Any]? {
    let data = FileHandle.standardInput.readDataToEndOfFile()
    guard !data.isEmpty else { return nil }
    return try? JSONSerialization.jsonObject(with: data) as? [String: Any]
}

func activateTarget(appName: String?, bundleId: String?, windowTitle: String?, sessionTitle: String?, requireWindow: Bool = false) -> (app: NSRunningApplication?, failure: HelperResult?) {
    guard isRequestedTargetAllowed(appName: appName, bundleId: bundleId) else {
        return (nil, HelperResult(ok: false, reasonCode: "NOT_WHITELISTED", detail: "target not in whitelist"))
    }
    guard let app = findApp(bundleId: bundleId, appName: appName, windowTitle: windowTitle) else {
        return (nil, HelperResult(ok: false, reasonCode: "TARGET_NOT_FOUND", detail: "app not running"))
    }
    guard isAppAllowed(app) else {
        return (nil, HelperResult(ok: false, reasonCode: "NOT_WHITELISTED", detail: "resolved app not in whitelist"))
    }
    guard activateAndWait(app) else {
        return (nil, HelperResult(ok: false, reasonCode: "INJECT_FAILED", detail: "failed to activate target app"))
    }
    if requireWindow {
        // Activating an app need not restore its minimized window. A background
        // observation has no title, so do not guess between multiple windows.
        let matches = appWindows(app, warmElectron: false, includeUntitled: true).filter {
            windowTitle?.isEmpty != false || $0.title == windowTitle
        }
        guard matches.count == 1, let target = matches.first?.element else {
            return (nil, HelperResult(ok: false, reasonCode: "TARGET_NOT_FOUND", detail: "target window missing or ambiguous"))
        }
        if attribute(target, kAXMinimizedAttribute as String) as? Bool == true {
            AXUIElementSetAttributeValue(target, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
            AXUIElementPerformAction(target, kAXRaiseAction as CFString)
            for _ in 0..<15 {
                if attribute(target, kAXMinimizedAttribute as String) as? Bool == false { break }
                usleep(20_000)
            }
        }
    }
    // When a session is requested, Gemini can have a second utility window (for example, "用量限额").
    // Bind the AX scan to the explicitly requested window before looking for the sidebar session.
    // Prefer an exact title. If Gemini changed its dynamic title since discovery, only a
    // unique visible window exposing the requested session may be used as a fallback.
    if let windowTitle, !windowTitle.isEmpty {
        if !raiseSpecificWindow(app, windowTitle: windowTitle) {
            guard let sessionTitle, !sessionTitle.isEmpty,
                  let bid = app.bundleIdentifier
            else {
                return (nil, HelperResult(ok: false, reasonCode: "TARGET_NOT_FOUND", detail: "target window could not be focused"))
            }
            let candidates = appWindows(app, warmElectron: true, includeUntitled: false).filter {
                attribute($0.element, kAXMinimizedAttribute as String) as? Bool != true
                    && attribute($0.element, kAXHiddenAttribute as String) as? Bool != true
                    && extractSessions(bundleId: bid, win: $0.element, limit: 40).contains(where: { $0.title == sessionTitle })
            }
            guard candidates.count == 1,
                  raiseWindow(app, element: candidates[0].element)
            else {
                return (nil, HelperResult(ok: false, reasonCode: "TARGET_NOT_FOUND", detail: "target window could not be focused"))
            }
        }
    }
    if let sessionTitle, !sessionTitle.isEmpty {
        // Warm up Electron AX tree briefly if needed, then switch directly to the exact requested sidebar conversation.
        usleep(120_000)
        guard selectSession(app, sessionTitle: sessionTitle) else {
            return (nil, HelperResult(ok: false, reasonCode: "TARGET_NOT_FOUND", detail: "target session not found in sidebar"))
        }
    }
    guard isForegroundVerified(app) else {
        return (nil, HelperResult(ok: false, reasonCode: "INJECT_FAILED", detail: "target app lost foreground"))
    }
    return (app, nil)
}

func focus(args: [String]) {
    var appName: String? = nil
    var bundleId: String? = nil
    var windowTitle: String? = nil
    var sessionTitle: String? = nil

    if let input = readStdinJson() {
        appName = input["appName"] as? String
        bundleId = input["bundleId"] as? String
        windowTitle = input["windowTitle"] as? String
        sessionTitle = input["sessionTitle"] as? String
    } else if let flag = args.dropFirst().first(where: { $0 == "--bundle-id" || $0 == "--app-name" }),
              let idx = args.firstIndex(of: flag), idx + 1 < args.count {
        if flag == "--bundle-id" { bundleId = args[idx + 1] } else { appName = args[idx + 1] }
    }

    let (_, failure) = activateTarget(appName: appName, bundleId: bundleId, windowTitle: windowTitle, sessionTitle: sessionTitle)
    if let failure {
        emit(failure)
        return
    }
    emit(HelperResult(ok: true, reasonCode: "OK", detail: nil))
}

func postKey(_ keyCode: CGKeyCode, flags: CGEventFlags = []) {
    // Use privateState and always explicitly assign flags so held physical modifiers never leak into synthetic keys.
    let source = CGEventSource(stateID: .privateState)
    let down = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: true)
    let up = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: false)
    down?.flags = flags
    up?.flags = flags
    down?.post(tap: .cghidEventTap)
    up?.post(tap: .cghidEventTap)
}

func backupPasteboard(_ pasteboard: NSPasteboard) -> (items: [NSPasteboardItem], complete: Bool) {
    let originals = pasteboard.pasteboardItems ?? []
    let primaryTypes: Set<NSPasteboard.PasteboardType> = [.string, .rtf, .html, .png, .tiff, .fileURL, .pdf]
    var copies: [NSPasteboardItem] = []
    for original in originals {
        let copy = NSPasteboardItem()
        var copiedAny = false
        for type in original.types {
            if let data = original.data(forType: type) {
                copy.setData(data, forType: type)
                copiedAny = true
            } else if primaryTypes.contains(type) {
                // Fail closed if any primary content flavor (text/RTF/HTML/image/file/PDF) cannot be backed up.
                return ([], false)
            }
        }
        if !original.types.isEmpty && !copiedAny {
            return ([], false)
        }
        copies.append(copy)
    }
    return (copies, true)
}

func restorePasteboard(_ pasteboard: NSPasteboard, backup: [NSPasteboardItem], expectedChangeCount: Int) -> Bool {
    guard pasteboard.changeCount == expectedChangeCount else {
        return true
    }
    pasteboard.clearContents()
    if backup.isEmpty { return true }
    return pasteboard.writeObjects(backup)
}

func writeConcealedPasteboard(_ pasteboard: NSPasteboard, text: String) -> Bool {
    pasteboard.clearContents()
    let item = NSPasteboardItem()
    item.setString(text, forType: .string)
    item.setData(Data(), forType: NSPasteboard.PasteboardType("org.nspasteboard.TransientType"))
    item.setData(Data(), forType: NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType"))
    item.setData(Data(), forType: NSPasteboard.PasteboardType("org.nspasteboard.AutoGeneratedType"))
    return pasteboard.writeObjects([item])
}

func injectText() {
    guard !secureInputActive() else {
        emit(HelperResult(ok: false, reasonCode: "SECURE_INPUT_ACTIVE", detail: "password or secure input active"))
        return
    }
    guard let input = readStdinJson(),
          let appName = input["appName"] as? String,
          let text = input["text"] as? String
    else {
        emit(HelperResult(ok: false, reasonCode: "INJECT_FAILED", detail: "invalid input payload"))
        return
    }
    let bundleId = input["bundleId"] as? String
    let windowTitle = input["windowTitle"] as? String
    let sessionTitle = input["sessionTitle"] as? String
    let (app, failure) = activateTarget(appName: appName, bundleId: bundleId, windowTitle: windowTitle, sessionTitle: sessionTitle)
    if let failure {
        emit(failure)
        return
    }
    guard let app else { return }
    guard !secureInputActive() else {
        emit(HelperResult(ok: false, reasonCode: "SECURE_INPUT_ACTIVE", detail: "secure input active after focus"))
        return
    }
    guard let element = focusComposerIfNeeded(app), isEditable(element, bundleId: app.bundleIdentifier) else {
        emit(HelperResult(ok: false, reasonCode: "NOT_EDITABLE_FOCUS", detail: "focused element is not verifiable editable input"))
        return
    }

    let pasteboard = NSPasteboard.general
    let backup = backupPasteboard(pasteboard)
    guard backup.complete else {
        emit(HelperResult(ok: false, reasonCode: "INJECT_FAILED", detail: "refused to clobber unbackupable clipboard item"))
        return
    }

    guard writeConcealedPasteboard(pasteboard, text: text) else {
        _ = restorePasteboard(pasteboard, backup: backup.items, expectedChangeCount: pasteboard.changeCount)
        emit(HelperResult(ok: false, reasonCode: "INJECT_FAILED", detail: "failed to write concealed pasteboard"))
        return
    }
    let injectedChangeCount = pasteboard.changeCount

    let windowStillMatches: () -> Bool = {
        guard isForegroundVerified(app) else { return false }
        if (sessionTitle == nil || sessionTitle?.isEmpty == true), let windowTitle, !windowTitle.isEmpty {
            return focusedWindowTitle(app) == windowTitle
        }
        return true
    }

    guard windowStillMatches() else {
        _ = restorePasteboard(pasteboard, backup: backup.items, expectedChangeCount: injectedChangeCount)
        emit(HelperResult(ok: false, reasonCode: "INJECT_FAILED", detail: "foreground changed before paste"))
        return
    }

    postKey(9, flags: .maskCommand) // Cmd+V
    var submitAborted = false
    if (input["autoSubmit"] as? Bool) ?? false {
        usleep(250_000)
        // Re-verify foreground app, window, AND editable input focus right before pressing Return.
        if windowStillMatches(), !secureInputActive(), let postEl = focusedElement(app), isEditable(postEl, bundleId: app.bundleIdentifier) {
            postKey(36) // Return
        } else {
            submitAborted = true
        }
    }
    usleep(400_000)
    let restored = restorePasteboard(pasteboard, backup: backup.items, expectedChangeCount: injectedChangeCount)
    if submitAborted {
        emit(HelperResult(ok: false, reasonCode: "INJECT_FAILED", detail: "focus or editable state lost before submit"))
        return
    }
    if !restored {
        emit(HelperResult(ok: false, reasonCode: "INJECT_FAILED", detail: "clipboard restore failed"))
        return
    }
    emit(HelperResult(ok: true, reasonCode: "OK", detail: nil))
}

// Approval actions never fall back to keystrokes, including when the prompt
// disappears or AXPress fails. Recheck the window and both buttons after scanning.
func performControlAction(_ action: String, app: NSRunningApplication, windowTitle: String?) -> HelperResult {
    let noPrompt = HelperResult(ok: false, reasonCode: "TARGET_NOT_FOUND", detail: "no active approval prompt")
    let lostWindow = HelperResult(ok: false, reasonCode: "TARGET_NOT_FOUND", detail: "target window unavailable")
    let secure = HelperResult(ok: false, reasonCode: "SECURE_INPUT_ACTIVE", detail: "secure input active")
    let application = AXUIElementCreateApplication(app.processIdentifier)
    func liveWindow() -> AXUIElement? {
        guard !app.isHidden, isForegroundVerified(app),
              let win = asAXElement(attribute(application, kAXFocusedWindowAttribute as String)),
              attribute(win, kAXMinimizedAttribute as String) as? Bool != true,
              attribute(win, kAXHiddenAttribute as String) as? Bool != true
        else { return nil }
        if let windowTitle, !windowTitle.isEmpty,
           attribute(win, kAXTitleAttribute as String) as? String != windowTitle { return nil }
        return win
    }
    guard !secureInputActive() else { return secure }
    guard let win = liveWindow(), let controls = scanControls(win) else {
        return action == "interrupt" ? lostWindow : noPrompt
    }
    let target: WindowControls.Button
    switch action {
    case "approve", "reject":
        guard let pair = controls.pair,
              enabledButtonLabel(pair.approve.element) == pair.approve.label,
              enabledButtonLabel(pair.reject.element) == pair.reject.label
        else { return noPrompt }
        target = action == "approve" ? pair.approve : pair.reject
    case "interrupt":
        guard let stop = controls.stop else {
            guard controls.pair == nil else {
                return HelperResult(ok: false, reasonCode: "TARGET_NOT_FOUND", detail: "approval prompt active")
            }
            guard let current = liveWindow(), CFEqual(win, current) else { return lostWindow }
            guard !secureInputActive() else { return secure }
            postKey(53) // Esc only when no live Stop button exists.
            return HelperResult(ok: true, reasonCode: "OK", detail: nil)
        }
        guard enabledButtonLabel(stop.element) == stop.label else { return lostWindow }
        target = stop
    default:
        return HelperResult(ok: false, reasonCode: "INJECT_FAILED", detail: "unsupported control action")
    }
    guard let current = liveWindow(), CFEqual(win, current) else { return lostWindow }
    guard !secureInputActive() else { return secure }
    guard AXUIElementPerformAction(target.element, kAXPressAction as CFString) == .success else {
        return HelperResult(ok: false, reasonCode: "INJECT_FAILED", detail: "button press failed")
    }
    return HelperResult(ok: true, reasonCode: "OK", detail: nil)
}

func sendAction() {
    guard !secureInputActive() else {
        emit(HelperResult(ok: false, reasonCode: "SECURE_INPUT_ACTIVE", detail: "secure input active"))
        return
    }
    guard let input = readStdinJson(),
          let appName = input["appName"] as? String,
          let action = input["action"] as? String
    else {
        emit(HelperResult(ok: false, reasonCode: "INJECT_FAILED", detail: "invalid action payload"))
        return
    }
    let bundleId = input["bundleId"] as? String
    let windowTitle = input["windowTitle"] as? String
    let sessionTitle = action == "new_chat" ? nil : (input["sessionTitle"] as? String)
    let isControl = ["approve", "reject", "interrupt"].contains(action)
    let (app, failure) = activateTarget(appName: appName, bundleId: bundleId, windowTitle: windowTitle,
                                        sessionTitle: sessionTitle, requireWindow: isControl)
    if let failure {
        emit(failure)
        return
    }
    guard let app else { return }
    guard !secureInputActive() else {
        emit(HelperResult(ok: false, reasonCode: "SECURE_INPUT_ACTIVE", detail: "secure input active"))
        return
    }
    if isControl {
        emit(performControlAction(action, app: app, windowTitle: windowTitle))
        return
    }
    if action == "new_chat" {
        guard triggerNewChat(app) else {
            emit(HelperResult(ok: false, reasonCode: "INJECT_FAILED", detail: "could not start new chat"))
            return
        }
        emit(HelperResult(ok: true, reasonCode: "OK", detail: nil))
        return
    }
    guard let element = focusedElement(app) ?? focusComposerIfNeeded(app) else {
        emit(HelperResult(ok: false, reasonCode: "NOT_EDITABLE_FOCUS", detail: "no focused element in target app"))
        return
    }
    switch action {
    case "enter":
        guard isEditable(element, bundleId: app.bundleIdentifier) else {
            emit(HelperResult(ok: false, reasonCode: "NOT_EDITABLE_FOCUS", detail: "enter refused on non-editable control"))
            return
        }
        postKey(36) // Return
    default:
        emit(HelperResult(ok: false, reasonCode: "INJECT_FAILED", detail: "unsupported key action"))
        return
    }
    emit(HelperResult(ok: true, reasonCode: "OK", detail: nil))
}

let args = CommandLine.arguments
switch args.dropFirst().first {
case "check-health":
    print("{\"ok\":true,\"accessibilityGranted\":\(AXIsProcessTrusted())}")
case "list-windows":
    listWindows()
case "focus-window":
    focus(args: args)
case "inject-text":
    injectText()
case "send-action":
    sendAction()
default:
    emit(HelperResult(ok: false, reasonCode: "INJECT_FAILED", detail: "unknown command"))
}
