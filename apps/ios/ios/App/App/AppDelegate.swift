import UIKit
import Capacitor
import AVFoundation

// SpeechRecognition owns the shared session from start through its final result.
@MainActor
enum DeckAudioSession {
    static var recording = false

    static func activatePlayback() {
        guard !recording else { return }
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
            try session.setActive(true)
        } catch {
            // An ongoing interruption can deny activation. Retry when it ends.
        }
    }
}

class AppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        let notifications = NotificationCenter.default
        notifications.addObserver(self, selector: #selector(becameActive(_:)),
                                  name: UIApplication.didBecomeActiveNotification, object: nil)
        notifications.addObserver(self, selector: #selector(interruption(_:)),
                                  name: AVAudioSession.interruptionNotification, object: AVAudioSession.sharedInstance())
        DeckAudioSession.activatePlayback()
        return true
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
        DeckAudioSession.activatePlayback()
    }

    @objc private func becameActive(_ notification: Notification) {
        DeckAudioSession.activatePlayback()
    }

    @objc private func interruption(_ notification: Notification) {
        guard let type = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              type == AVAudioSession.InterruptionType.ended.rawValue else { return }
        DeckAudioSession.activatePlayback()
    }

    func application(
        _ application: UIApplication,
        configurationForConnecting connectingSceneSession: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: nil, sessionRole: connectingSceneSession.role)
        configuration.delegateClass = SceneDelegate.self
        return configuration
    }

    func application(
        _ application: UIApplication,
        supportedInterfaceOrientationsFor window: UIWindow?
    ) -> UIInterfaceOrientationMask {
        ApplicationDelegateProxy.shared.application(application, supportedInterfaceOrientationsFor: window)
    }
}
