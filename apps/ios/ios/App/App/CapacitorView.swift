import SwiftUI
import Capacitor
import UIKit

public struct CapacitorView: UIViewControllerRepresentable {
    public func makeUIViewController(context: Context) -> CAPBridgeViewController {
        PokeDeckBridgeViewController()
    }

    public func updateUIViewController(_ vc: CAPBridgeViewController, context: Context) {}
}

// Configure after Capacitor creates its WKWebView so sling drags stay in the page.
final class PokeDeckBridgeViewController: CAPBridgeViewController {
    private var activeObserver: NSObjectProtocol?

    deinit {
        if let activeObserver {
            NotificationCenter.default.removeObserver(activeObserver)
        }
    }

    override func instanceDescriptor() -> InstanceDescriptor {
        let descriptor = super.instanceDescriptor()
        // Capacitor's debug bridge logs plugin results, including QR links and pairing keys.
        descriptor.loggingBehavior = .none
        return descriptor
    }

    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        bridge?.registerPluginInstance(PokeDeckAudioPlugin())
        bridge?.registerPluginInstance(PokeDeckPairingPlugin())
        bridge?.registerPluginInstance(PokeDeckVoicePlugin())
        webView?.scrollView.bounces = false
        webView?.scrollView.alwaysBounceVertical = false
        webView?.scrollView.contentInsetAdjustmentBehavior = .never
        if #available(iOS 26.0, *) {
            webView?.scrollView.topEdgeEffect.isHidden = true
            webView?.scrollView.bottomEdgeEffect.isHidden = true
        }
        activeObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.didBecomeActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.notifySafeAreaChanged()
            }
        }
    }

    override func viewSafeAreaInsetsDidChange() {
        super.viewSafeAreaInsetsDidChange()
        notifySafeAreaChanged()
    }

    @MainActor
    private func notifySafeAreaChanged() {
        let insets = view.safeAreaInsets
        let top = max(0, Int(insets.top.rounded(.up)))
        let bottom = max(0, Int(insets.bottom.rounded(.up)))
        webView?.evaluateJavaScript(
            "window.__POKEDECK_SAFE_AREA__={top:\(top),bottom:\(bottom)};window.dispatchEvent(new Event('pokedeck:safearea'));",
            completionHandler: nil
        )
    }
}

// The bridge hands the Objective-C call to the main queue exactly once.
// Only the main actor reads the arguments, touches audio state and resolves it.
struct DeckAudioRequest<Plugin: CAPPlugin>: @unchecked Sendable {
    let plugin: Plugin
    let call: CAPPluginCall

    func onMain(_ run: @escaping @MainActor @Sendable (Plugin, CAPPluginCall) -> Void) {
        DispatchQueue.main.async { run(plugin, call) }
    }
}

@objc(PokeDeckAudioPlugin)
final class PokeDeckAudioPlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "PokeDeckAudioPlugin"
    let jsName = "PokeDeckAudio"
    let pluginMethods: [CAPPluginMethod] = [CAPPluginMethod(name: "setRecording", returnType: CAPPluginReturnPromise)]

    @objc func setRecording(_ call: CAPPluginCall) {
        DeckAudioRequest(plugin: self, call: call).onMain { _, call in
            guard let active = call.getBool("active") else { return call.reject("Missing active flag") }
            // A late SpeechRecognition cleanup must not interrupt the AAC recorder.
            if PokeDeckVoicePlugin.ownsMicrophone {
                if active { return call.reject("麦克风正在使用中。", "VOICE_BUSY") }
                return call.resolve()
            }
            DeckAudioSession.recording = active
            if !active { DeckAudioSession.activatePlayback() }
            call.resolve()
        }
    }
}
