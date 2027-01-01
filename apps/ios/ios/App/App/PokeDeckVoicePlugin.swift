import Foundation
@preconcurrency import AVFoundation
@preconcurrency import Capacitor
import UIKit
@preconcurrency import WhisperKit

@objc(PokeDeckVoicePlugin)
final class PokeDeckVoicePlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "PokeDeckVoicePlugin"
    let jsName = "PokeDeckVoice"
    let pluginMethods: [CAPPluginMethod] = [
        "startRecording", "stopRecording", "cancelRecording",
        "getLocalModelStatus", "downloadLocalModel", "deleteLocalModel"
    ].map { CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise) }

    private func onMain(_ call: CAPPluginCall, _ run: @escaping @MainActor @Sendable (VoiceSession, CAPPluginCall) -> Void) {
        DeckAudioRequest(plugin: self, call: call).onMain { plugin, call in run(plugin.session, call) }
    }

    @MainActor private lazy var session = VoiceSession(plugin: self)
    @MainActor static var ownsMicrophone: Bool { VoiceSession.owner != nil }

    @objc func startRecording(_ call: CAPPluginCall) {
        onMain(call) { $0.start($1) }
    }

    @objc func stopRecording(_ call: CAPPluginCall) {
        onMain(call) { $0.stop($1) }
    }

    @objc func cancelRecording(_ call: CAPPluginCall) {
        onMain(call) { session, call in
            session.cancel()
            call.resolve(["ok": true])
        }
    }

    @objc func getLocalModelStatus(_ call: CAPPluginCall) {
        onMain(call) { session, call in call.resolve(session.models.status()) }
    }

    @objc func downloadLocalModel(_ call: CAPPluginCall) {
        onMain(call) { $0.models.download($1) }
    }

    @objc func deleteLocalModel(_ call: CAPPluginCall) {
        onMain(call) { $0.models.delete($1) }
    }
}

@MainActor
private final class VoiceSession: NSObject, AVAudioRecorderDelegate {
    // Keep the delegate alive until even an unattended recording has released the session.
    static private(set) var owner: VoiceSession?
    let models = LocalModels.shared
    private weak var plugin: PokeDeckVoicePlugin?
    private var pendingStart: CAPPluginCall?
    private var recorder: AVAudioRecorder?
    private var meterTimer: Timer?
    private var finished: Clip?
    private var recognition: Task<Void, Never>?
    private var transcriptionURL: URL?

    private enum Clip {
        case audio(Data, durationMs: Int)
        case tooLarge
        case failed
    }

    init(plugin: PokeDeckVoicePlugin) {
        self.plugin = plugin
        super.init()
        models.listeners.add(plugin)
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(interrupted(_:)),
                           name: AVAudioSession.interruptionNotification, object: AVAudioSession.sharedInstance())
        center.addObserver(self, selector: #selector(backgrounded),
                           name: UIApplication.didEnterBackgroundNotification, object: nil)
    }

    func start(_ call: CAPPluginCall) {
        guard pendingStart == nil, !DeckAudioSession.recording, recognition == nil else {
            return call.reject("正在录音或识别，请稍后再试。", "VOICE_BUSY")
        }
        finished = nil
        pendingStart = call
        Task { @MainActor in
            let granted = await Self.microphonePermission()
            // The finger may have lifted while the permission sheet was up.
            guard pendingStart === call else { return }
            pendingStart = nil
            guard granted else { return call.resolve(["ok": false, "denied": true]) }
            guard !DeckAudioSession.recording else {
                return call.reject("麦克风正在使用中。", "VOICE_BUSY")
            }
            beginRecording(call)
        }
    }

    private static func microphonePermission() async -> Bool {
        if #available(iOS 17.0, *) {
            switch AVAudioApplication.shared.recordPermission {
            case .granted: return true
            case .denied: return false
            default: return await AVAudioApplication.requestRecordPermission()
            }
        }
        let session = AVAudioSession.sharedInstance()
        switch session.recordPermission {
        case .granted: return true
        case .denied: return false
        default:
            return await withCheckedContinuation { continuation in
                session.requestRecordPermission { continuation.resume(returning: $0) }
            }
        }
    }

    private static func temporaryURL() -> URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("PokeDeck-\(UUID().uuidString).m4a")
    }

    private func beginRecording(_ call: CAPPluginCall) {
        let url = Self.temporaryURL()
        Self.owner = self
        DeckAudioSession.recording = true
        do {
            let session = AVAudioSession.sharedInstance()
            #if compiler(>=6.2)
            // The SDK renamed the same hands-free input option (0x4).
            try session.setCategory(.playAndRecord, mode: .default,
                                    options: [.defaultToSpeaker, .allowBluetoothHFP, .mixWithOthers])
            #else
            try session.setCategory(.playAndRecord, mode: .default,
                                    options: [.defaultToSpeaker, .allowBluetooth, .mixWithOthers])
            #endif
            try session.setActive(true)
            let input = try AVAudioRecorder(url: url, settings: [
                AVFormatIDKey: kAudioFormatMPEG4AAC,
                AVSampleRateKey: 16_000,
                AVNumberOfChannelsKey: 1,
                AVEncoderBitRateKey: 24_000,
                AVEncoderAudioQualityKey: AVAudioQuality.medium.rawValue
            ])
            recorder = input
            input.delegate = self
            input.isMeteringEnabled = true
            guard input.record(forDuration: 45) else { throw CocoaError(.fileWriteUnknown) }
            startMetering()
            call.resolve(["ok": true])
        } catch {
            releaseMicrophone()
            try? FileManager.default.removeItem(at: url)
            call.reject("无法开始录音，请检查麦克风和可用空间。", "RECORDING_FAILED")
        }
    }

    private func startMetering() {
        meterTimer?.invalidate()
        meterTimer = Timer.scheduledTimer(withTimeInterval: 0.055, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.emitAudioLevel()
            }
        }
    }

    private func emitAudioLevel() {
        guard let input = recorder, input.isRecording else { return }
        input.updateMeters()
        let power = Double(input.averagePower(forChannel: 0))
        let normalized = max(0.0, min(1.0, (power + 48.0) / 42.0))
        let level = pow(normalized, 1.25)
        plugin?.notifyListeners("audioLevel", data: ["level": level])
    }

    private func releaseMicrophone() {
        guard Self.owner === self else { return }
        meterTimer?.invalidate()
        meterTimer = nil
        plugin?.notifyListeners("audioLevel", data: ["level": 0.0])
        recorder?.delegate = nil
        recorder?.stop()
        recorder = nil
        Self.owner = nil
        DeckAudioSession.recording = false
        DeckAudioSession.activatePlayback()
    }

    private func cancelStart() {
        pendingStart?.resolve(["ok": false, "cancelled": true])
        pendingStart = nil
    }

    func cancel() {
        cancelStart()
        recognition?.cancel()
        if let transcriptionURL { try? FileManager.default.removeItem(at: transcriptionURL) }
        let url = recorder?.url
        releaseMicrophone()
        if let url { try? FileManager.default.removeItem(at: url) }
        finished = nil
    }

    @objc private func backgrounded() {
        if pendingStart != nil || recorder != nil || finished != nil { cancel() }
    }

    @objc private func interrupted(_ note: Notification) {
        guard let type = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              type == AVAudioSession.InterruptionType.began.rawValue, recorder != nil else { return }
        cancel()
        finished = .failed
    }

    nonisolated func audioRecorderDidFinishRecording(_ recorder: AVAudioRecorder, successfully flag: Bool) {
        let url = recorder.url
        DispatchQueue.main.async { [weak self] in
            guard let self, self.recorder?.url == url else { return }
            self.finish(success: flag)
        }
    }

    nonisolated func audioRecorderEncodeErrorDidOccur(_ recorder: AVAudioRecorder, error: Error?) {
        audioRecorderDidFinishRecording(recorder, successfully: false)
    }

    // The 45 s delegate can arrive before JS knows the mode. Keep only the bounded AAC
    // in memory, never a live microphone or an abandoned file waiting for a stop call.
    private func finish(success: Bool) {
        guard let input = recorder else { return }
        let url = input.url
        let elapsed = input.currentTime
        releaseMicrophone()
        defer { try? FileManager.default.removeItem(at: url) }
        guard success else { finished = .failed; return }
        do {
            let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
            guard size > 0 else { return }
            guard size <= 512 * 1024 else {
                finished = .tooLarge
                return
            }
            var seconds = elapsed
            if seconds == 0 {
                // currentTime resets after automatic completion.
                let file = try AVAudioFile(forReading: url)
                seconds = Double(file.length) / file.fileFormat.sampleRate
            }
            guard seconds.isFinite, seconds >= 0.25 else { return }
            let data = try Data(contentsOf: url)
            if !data.isEmpty {
                finished = .audio(data, durationMs: Int((min(seconds, 45) * 1000).rounded()))
            }
        } catch {
            finished = .failed
        }
    }

    func stop(_ call: CAPPluginCall) {
        cancelStart()
        finish(success: true)
        let clip = finished
        finished = nil
        guard let mode = call.getString("mode"), mode == "mac_audio" || mode == "ios_local" else {
            return call.reject("请选择电脑转写或手机离线转写。", "INVALID_MODE")
        }
        switch clip {
        case nil:
            call.resolve(["ok": true, "empty": true])
        case .failed:
            call.reject("录音中断或保存失败，请重试。", "RECORDING_FAILED")
        case .tooLarge:
            call.reject("录音超过 512 KB，请缩短后重试。", "AUDIO_TOO_LARGE")
        case let .audio(data, durationMs):
            if mode == "mac_audio" {
                call.resolve(["ok": true, "audioBase64": data.base64EncodedString(),
                              "mime": "audio/mp4", "durationMs": durationMs])
            } else {
                transcribe(data, durationMs: durationMs, call: call)
            }
        }
    }

    private func transcribe(_ data: Data, durationMs: Int, call: CAPPluginCall) {
        let variant = models.active
        guard let folder = models.folder(for: variant) else {
            return call.reject("尚未下载手机离线语音包，请先在设置中下载。", "MODEL_NOT_READY")
        }
        guard models.beginOperation(call) else { return }
        recognition = Task { @MainActor in
            defer {
                models.endOperation()
                recognition = nil
            }
            do {
                try Task.checkCancellation()
                let pipe = try await models.loadForTranscription(variant, folder: folder)
                try Task.checkCancellation()
                let url = Self.temporaryURL()
                transcriptionURL = url
                defer {
                    try? FileManager.default.removeItem(at: url)
                    transcriptionURL = nil
                }
                try data.write(to: url, options: .completeFileProtection)
                let simplifiedPromptTokens = pipe.tokenizer?.encode(text: "以下是普通话的句子，包含代码和开发术语。")
                let options = DecodingOptions(
                    verbose: false, task: .transcribe, language: "zh", temperature: 0.0,
                    usePrefillPrompt: true, skipSpecialTokens: true, withoutTimestamps: true,
                    promptTokens: simplifiedPromptTokens, suppressBlank: true, noSpeechThreshold: 0.6
                )
                let results: [TranscriptionResult] = try await pipe.transcribe(audioPath: url.path, decodeOptions: options)
                try Task.checkCancellation()
                let cleaned = Self.clean(results.map(\.text).joined())
                call.resolve(["ok": true, "text": cleaned, "durationMs": durationMs, "variant": variant.rawValue])
            } catch {
                if Task.isCancelled {
                    call.resolve(["ok": false, "cancelled": true])
                } else {
                    call.reject("手机离线识别失败，请重试或重新下载语音包。", "TRANSCRIPTION_FAILED")
                }
            }
        }
    }

    private static func clean(_ text: String) -> String {
        text.replacingOccurrences(of: #"<\|[^<>]*\|>"#, with: "", options: .regularExpression)
            .replacingOccurrences(
                of: #"(?i)^(?:\s*[\[【(（]\s*(?:空白音频|空白音頻|音乐|音樂|静音|無聲|无声|blank_audio|music|silence)\s*[\]】)）]\s*[。.]?)+\s*$"#,
                with: "", options: .regularExpression
            )
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

private enum VoiceVariant: String, CaseIterable, Sendable {
    case small, turbo

    var remoteName: String {
        switch self {
        case .small: return "openai_whisper-small_216MB"
        case .turbo: return "openai_whisper-large-v3-v20240930_turbo_632MB"
        }
    }
}

private enum VoiceHub {
    static let repo = "argmaxinc/whisperkit-coreml"
    static let endpoints = ["https://hf-mirror.com", "https://huggingface.co"]

    static func preferredEndpoints() async -> [String] {
        await withTaskGroup(of: String?.self) { group in
            for endpoint in endpoints {
                group.addTask {
                    guard let url = URL(string: "\(endpoint)/api/models/\(repo)") else { return nil }
                    var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 2.5)
                    request.httpMethod = "HEAD"
                    guard let (_, response) = try? await URLSession.shared.data(for: request),
                          let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode)
                    else { return nil }
                    return endpoint
                }
            }
            for await winner in group {
                if let winner {
                    group.cancelAll()
                    return [winner] + endpoints.filter { $0 != winner }
                }
            }
            // Some proxies reject HEAD but allow the actual Hub requests.
            return endpoints
        }
    }
}

@MainActor
private final class LocalModels {
    static let shared = LocalModels()
    let listeners = NSHashTable<PokeDeckVoicePlugin>.weakObjects()
    private let files = FileManager.default
    private let root = URL.applicationSupportDirectory.appendingPathComponent("PokeDeckModels", isDirectory: true)
    private let activeKey = "PokeDeckVoice.activeVariant"
    private(set) var active: VoiceVariant
    private var cached: (variant: VoiceVariant, pipe: WhisperKit)?
    private var busy = false
    private var attempt: UUID?
    private var lastUpdate: TimeInterval = 0
    private var event: (state: String, variant: VoiceVariant, progress: Double)?

    private init() {
        active = UserDefaults.standard.string(forKey: activeKey).flatMap(VoiceVariant.init(rawValue:)) ?? .small
    }

    private func select(_ variant: VoiceVariant) {
        active = variant
        UserDefaults.standard.set(variant.rawValue, forKey: activeKey)
    }

    // Isolate each Hub cache so deleting one variant never removes the other.
    private func base(_ variant: VoiceVariant) -> URL {
        root.appendingPathComponent(variant.rawValue, isDirectory: true)
    }

    private func marker(_ variant: VoiceVariant) -> URL {
        base(variant).appendingPathComponent("installed.txt")
    }

    // Store a relative path only after a successful warmup. Sandbox prefixes can
    // change between launches, and an interrupted Hub download is not an install.
    func folder(for variant: VoiceVariant) -> URL? {
        guard let relative = try? String(contentsOf: marker(variant), encoding: .utf8),
              !relative.isEmpty, !relative.split(separator: "/").contains("..") else { return nil }
        let url = base(variant).appendingPathComponent(relative, isDirectory: true)
        guard url.lastPathComponent == variant.remoteName,
              (try? url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true else { return nil }
        return url
    }

    private var installed: [VoiceVariant] {
        VoiceVariant.allCases.filter { folder(for: $0) != nil }
    }

    func status() -> [String: Any] {
        let available = installed
        let ready = available.contains(active)
        return [
            "ok": event?.state != "error",
            "state": event?.state ?? (ready ? "ready" : "idle"),
            "variant": (event?.variant ?? active).rawValue,
            "progress": event?.progress ?? (ready ? 1.0 : 0.0),
            "downloadedVariants": available.map(\.rawValue),
            "activeVariant": active.rawValue
        ]
    }

    private func publish(_ state: String, _ variant: VoiceVariant, _ progress: Double) {
        event = (state, variant, progress)
        notify(status())
    }

    private func notify(_ data: [String: Any]) {
        for plugin in listeners.allObjects { plugin.notifyListeners("localModelProgress", data: data) }
    }

    private func progress(_ value: Double, variant: VoiceVariant, id: UUID) {
        let now = ProcessInfo.processInfo.systemUptime
        guard attempt == id, value.isFinite, now - lastUpdate >= 0.12 else { return }
        lastUpdate = now
        publish("downloading", variant, min(1, max(0, value)))
    }

    // MainActor is reentrant at await. Reserve the model across a whole download,
    // prewarm or transcription so a second call cannot delete or replace its files.
    func beginOperation(_ call: CAPPluginCall) -> Bool {
        guard !busy else {
            call.reject("正在下载、加载或使用离线语音包，请稍后再试。", "MODEL_BUSY")
            return false
        }
        busy = true
        return true
    }

    func endOperation() {
        attempt = nil
        busy = false
        // Transition events belong to this operation. Idle queries reflect the actual install.
        event = nil
    }

    func loadForTranscription(_ variant: VoiceVariant, folder: URL) async throws -> WhisperKit {
        if let cached, cached.variant == variant { return cached.pipe }
        do {
            let pipe = try await load(variant, folder: folder)
            publish("ready", variant, 1)
            return pipe
        } catch {
            publish("error", variant, 0)
            throw error
        }
    }

    private func load(_ variant: VoiceVariant, folder: URL) async throws -> WhisperKit {
        if let cached, cached.variant == variant { return cached.pipe }
        cached = nil
        publish("loading", variant, 1)
        let config = WhisperKitConfig(modelFolder: folder.path, verbose: false, prewarm: true, load: true, download: false)
        let pipe = try await WhisperKit(config)
        cached = (variant, pipe)
        return pipe
    }

    func download(_ call: CAPPluginCall) {
        guard let key = call.getString("variant"), let variant = VoiceVariant(rawValue: key) else {
            return call.reject("请选择 small 或 turbo 语音包。", "INVALID_VARIANT")
        }
        guard beginOperation(call) else { return }
        Task { @MainActor in
            defer { endOperation() }
            let existing = folder(for: variant)
            do {
                if let existing {
                    // A transient CoreML failure must not erase a previously working offline copy.
                    _ = try await load(variant, folder: existing)
                } else {
                    try await install(variant)
                }
                select(variant)
                publish("ready", variant, 1)
                call.resolve(status())
            } catch {
                publish("error", variant, 0)
                if existing != nil {
                    call.reject("离线语音包加载失败，请稍后重试，或删除后重新下载。", "MODEL_LOAD_FAILED")
                } else {
                    call.reject("离线语音包下载或加载失败，请检查网络和可用空间后重试。", "MODEL_DOWNLOAD_FAILED")
                }
            }
        }
    }

    private func install(_ variant: VoiceVariant) async throws {
        var directory = root
        try files.createDirectory(at: directory, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try directory.setResourceValues(values)
        publish("downloading", variant, 0)
        let endpoints = await VoiceHub.preferredEndpoints()
        for (index, endpoint) in endpoints.enumerated() {
            do {
                if index > 0 { publish("downloading", variant, 0) }
                try await install(variant, from: endpoint)
                return
            } catch {
                // A reachable mirror can still serve a corrupt snapshot. Don't let the
                // next endpoint reuse those bytes, or touch the other variant's cache.
                try await remove(variant)
                if index == endpoints.count - 1 { throw error }
            }
        }
    }

    private func install(_ variant: VoiceVariant, from endpoint: String) async throws {
        let baseDir = base(variant)
        try files.createDirectory(at: baseDir, withIntermediateDirectories: true)
        let folder = try await fetch(variant, into: baseDir, endpoint: endpoint)
        let prefix = baseDir.resolvingSymlinksInPath().path + "/"
        let path = folder.resolvingSymlinksInPath().path
        guard path.hasPrefix(prefix), folder.lastPathComponent == variant.remoteName else {
            throw CocoaError(.fileReadCorruptFile)
        }
        _ = try await load(variant, folder: folder)
        try String(path.dropFirst(prefix.count)).write(to: marker(variant), atomically: true, encoding: .utf8)
    }

    private func fetch(_ variant: VoiceVariant, into baseDir: URL, endpoint: String) async throws -> URL {
        let id = UUID()
        attempt = id
        lastUpdate = ProcessInfo.processInfo.systemUptime
        defer { attempt = nil }
        return try await WhisperKit.download(
            variant: variant.remoteName, downloadBase: baseDir, useBackgroundSession: false,
            from: VoiceHub.repo, endpoint: endpoint, progressCallback: { [weak self] progress in
                let fraction = progress.fractionCompleted
                DispatchQueue.main.async { [weak self] in self?.progress(fraction, variant: variant, id: id) }
            }
        )
    }

    private func remove(_ variant: VoiceVariant) async throws {
        if cached?.variant == variant { cached = nil }
        let directory = base(variant)
        try await Task.detached(priority: .utility) {
            let files = FileManager.default
            if files.fileExists(atPath: directory.path) { try files.removeItem(at: directory) }
        }.value
    }

    func delete(_ call: CAPPluginCall) {
        let variants: [VoiceVariant]
        if call.options["variant"] == nil {
            variants = VoiceVariant.allCases
        } else if let key = call.getString("variant"), let variant = VoiceVariant(rawValue: key) {
            variants = [variant]
        } else {
            return call.reject("请选择 small 或 turbo 语音包。", "INVALID_VARIANT")
        }
        guard beginOperation(call) else { return }
        Task { @MainActor in
            defer { endOperation() }
            do {
                for variant in variants { try await remove(variant) }
                if variants.contains(active) { select(installed.first ?? .small) }
                let data = status()
                notify(data)
                call.resolve(data)
            } catch {
                if folder(for: active) == nil { select(installed.first ?? .small) }
                call.reject("无法删除离线语音包，请稍后再试。", "MODEL_DELETE_FAILED")
            }
        }
    }
}
