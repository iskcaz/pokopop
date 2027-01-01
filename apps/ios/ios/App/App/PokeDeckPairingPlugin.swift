import Foundation
import CryptoKit

// This part also runs in the desktop interop test with Apple's macOS CryptoKit.
struct LanPairingCrypto {
    let code: String
    let wrapKey: SymmetricKey

    init(privateKey: P256.KeyAgreement.PrivateKey, serverPublicKey: Data) throws {
        guard serverPublicKey.count == 65, serverPublicKey.first == 0x04 else {
            throw CryptoKitError.incorrectParameterSize
        }
        let server = try P256.KeyAgreement.PublicKey(x963Representation: serverPublicKey)
        let shared = try privateKey.sharedSecretFromKeyAgreement(with: server)
        let publicKeys = privateKey.publicKey.x963Representation + serverPublicKey
        var hash = SHA256()
        hash.update(data: Data("pokedeck-lan-sas-v1".utf8))
        hash.update(data: publicKeys)
        shared.withUnsafeBytes { hash.update(bufferPointer: $0) }
        let prefix = hash.finalize().prefix(4).reduce(UInt32(0)) { ($0 << 8) | UInt32($1) }
        code = String(format: "%06u", prefix % 1_000_000)
        wrapKey = shared.hkdfDerivedSymmetricKey(
            using: SHA256.self, salt: Data(SHA256.hash(data: publicKeys)),
            sharedInfo: Data("pokedeck-lan-wrap-v1".utf8), outputByteCount: 32
        )
    }

    func open(requestId: String, iv: Data, ciphertext: Data, tag: Data) throws -> Data {
        guard iv.count == 12, tag.count == 16 else { throw CryptoKitError.incorrectParameterSize }
        let box = try AES.GCM.SealedBox(nonce: AES.GCM.Nonce(data: iv), ciphertext: ciphertext, tag: tag)
        return try AES.GCM.open(box, using: wrapKey, authenticating: Data(requestId.utf8))
    }
}

#if os(iOS)
@preconcurrency import AVFoundation
import Capacitor
import Network
import Security
import UIKit

@objc(PokeDeckPairingPlugin)
final class PokeDeckPairingPlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "PokeDeckPairingPlugin"
    let jsName = "PokeDeckPairing"
    let pluginMethods: [CAPPluginMethod] = [
        "startDiscovery", "stopDiscovery", "startLanPairing", "pollLanPairing", "cancelLanPairing", "scanQr",
        "saveSecurePairing", "loadSecurePairing", "clearSecurePairing", "resolveLanHost"
    ].map { CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise) }

    // Capacitor calls arrive on its own bridge queue. All state below is confined to the main queue.
    private var browser: NWBrowser?
    private var endpoints: [String: NWEndpoint] = [:]
    private var starting = false
    private var pairing: Session?
    private var polling: String?
    private var scanning = false

    deinit { browser?.cancel() }

    @objc func startDiscovery(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [self] in
            self.browser?.cancel()
            let browser = NWBrowser(for: .bonjourWithTXTRecord(type: "_pokedeck._tcp", domain: nil), using: .tcp)
            self.browser = browser
            browser.browseResultsChangedHandler = { [weak self, weak browser] results, _ in
                guard let self, let browser, self.browser === browser else { return }
                self.updateHosts(results)
            }
            browser.stateUpdateHandler = { [weak self, weak browser] state in
                guard let self, let browser, self.browser === browser else { return }
                switch state {
                case .failed:
                    self.browser = nil
                    browser.cancel()
                    self.updateHosts([])
                case .waiting: self.updateHosts([])
                default: break
                }
            }
            browser.start(queue: .main)
            self.updateHosts([])
            call.resolve()
        }
    }

    private func updateHosts(_ results: Set<NWBrowser.Result>) {
        var hosts: [[String: String]] = []
        endpoints.removeAll()
        for result in results {
            guard case let .service(name, _, _, _) = result.endpoint,
                  case let .bonjour(txt) = result.metadata, txt["ver"] == "1",
                  let hostId = txt["hostId"] ?? txt["hostid"], !hostId.isEmpty else { continue }
            let id = "\(hostId)@\(name)"
            guard endpoints[id] == nil else { continue }
            endpoints[id] = result.endpoint
            hosts.append(["id": id, "name": name, "hostId": hostId])
        }
        hosts.sort { ($0["name"] ?? "") < ($1["name"] ?? "") }
        notifyListeners("hostsChanged", data: ["hosts": hosts])
    }

    @objc func stopDiscovery(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [self] in
            self.browser?.cancel()
            self.browser = nil
            self.updateHosts([])
            call.resolve()
        }
    }

    private struct Ticket: Decodable {
        let requestId, pollToken, hostName: String
        let serverPublicKey: Data
    }

    private struct Session {
        let id, token: String
        let endpoint: NWEndpoint
        let crypto: LanPairingCrypto
    }

    private struct Status: Decodable {
        let status: String
        let iv, ciphertext, tag: Data?
    }

    @objc func startLanPairing(_ call: CAPPluginCall) {
        Task { @MainActor [self] in
            guard let id = call.getString("id"), let endpoint = self.endpoints[id] else {
                return call.reject("电脑已离线，请重新搜索。", "HOST_NOT_FOUND")
            }
            guard let deviceId = call.getString("deviceId"), let name = call.getString("deviceName") else {
                return call.reject("缺少设备信息。", "INVALID_DEVICE")
            }
            guard !self.starting, self.pairing == nil else { return call.reject("正在配对中。", "BUSY") }
            self.starting = true
            defer { self.starting = false }
            do {
                let privateKey = P256.KeyAgreement.PrivateKey()
                let body = ["deviceName": name, "deviceId": deviceId,
                            "clientPublicKey": privateKey.publicKey.x963Representation.base64EncodedString()]
                let (data, remote) = try await LanHTTP(endpoint).send("/pair/request", body: body)
                let ticket = try JSONDecoder().decode(Ticket.self, from: data)
                guard ticket.requestId.utf8.count == 36, UUID(uuidString: ticket.requestId) != nil,
                      ticket.pollToken.utf8.count == 64,
                      ticket.pollToken.allSatisfy({ $0.isASCII && $0.isHexDigit }) else {
                    throw LanHTTP.Failure.invalid
                }
                let crypto = try LanPairingCrypto(privateKey: privateKey, serverPublicKey: ticket.serverPublicKey)
                // Only the derived key survives this method. Never expose the poll token to JavaScript.
                let requestId = ticket.requestId
                self.pairing = Session(id: requestId, token: ticket.pollToken, endpoint: remote, crypto: crypto)
                DispatchQueue.main.asyncAfter(wallDeadline: .now() + 60) { [weak self] in
                    if self?.pairing?.id == requestId { self?.pairing = nil }
                }
                call.resolve(["requestId": requestId, "hostName": ticket.hostName, "code": crypto.code])
            } catch {
                LanHTTP.reject(call, error)
            }
        }
    }

    @objc func pollLanPairing(_ call: CAPPluginCall) {
        Task { @MainActor [self] in
            guard let id = call.getString("requestId"), self.pairing?.id == id,
                  let endpoint = self.pairing?.endpoint, let token = self.pairing?.token else {
                return call.resolve(["status": "expired"])
            }
            // A second overlapping poll must not race the single-use reply.
            guard self.polling != id else { return call.resolve(["status": "pending"]) }
            self.polling = id
            defer { if self.polling == id { self.polling = nil } }
            do {
                let (data, _) = try await LanHTTP(endpoint).send("/pair/status?id=\(id)&token=\(token)")
                guard let session = self.pairing, session.id == id else {
                    return call.resolve(["status": "expired"])
                }
                let reply = try JSONDecoder().decode(Status.self, from: data)
                if reply.status == "pending" { return call.resolve(["status": "pending"]) }
                self.pairing = nil
                if reply.status == "rejected" || reply.status == "expired" {
                    return call.resolve(["status": reply.status])
                }
                guard reply.status == "approved", let iv = reply.iv, let tag = reply.tag,
                      let ciphertext = reply.ciphertext else { throw LanHTTP.Failure.invalid }
                let bytes = try session.crypto.open(requestId: id, iv: iv, ciphertext: ciphertext, tag: tag)
                let pairing = try JSONDecoder().decode([String: String].self, from: bytes)
                let roomId = pairing["roomId"]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let secretKey = pairing["secretKey"]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let relay = pairing["relay"]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let hostId = pairing["hostId"]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                guard !roomId.isEmpty, !secretKey.isEmpty, (!relay.isEmpty || !hostId.isEmpty) else {
                    throw LanHTTP.Failure.invalid
                }
                call.resolve(["status": "approved", "pairing": pairing])
            } catch {
                if self.pairing?.id == id, !(error is LanHTTP.Failure) {
                    self.pairing = nil
                }
                LanHTTP.reject(call, error)
            }
        }
    }

    @objc func cancelLanPairing(_ call: CAPPluginCall) {
        Task { @MainActor [self] in
            guard let id = call.getString("requestId"), self.pairing?.id == id,
                  let endpoint = self.pairing?.endpoint, let token = self.pairing?.token else { return call.resolve() }
            self.pairing = nil
            _ = try? await LanHTTP(endpoint).send("/pair/cancel", body: ["id": id, "pollToken": token])
            call.resolve()
        }
    }

    @objc func scanQr(_ call: CAPPluginCall) {
        Task { @MainActor [self] in
            guard !self.scanning else { return call.reject("扫码已打开。", "BUSY") }
            self.scanning = true
            var permission = AVCaptureDevice.authorizationStatus(for: .video)
            if permission == .notDetermined {
                permission = await AVCaptureDevice.requestAccess(for: .video) ? .authorized : .denied
            }
            guard permission == .authorized else {
                self.scanning = false
                return call.resolve(["cancelled": false, "denied": true])
            }
            guard let presenter = self.bridge?.viewController, presenter.viewIfLoaded?.window != nil,
                  presenter.presentedViewController == nil else {
                self.scanning = false
                return call.reject("暂时无法打开扫码页面。", "BUSY")
            }
            let scanner = QRScannerViewController()
            scanner.modalPresentationStyle = .fullScreen
            scanner.onFinish = { [weak self] result in
                self?.scanning = false
                switch result {
                case .value(let value): call.resolve(["value": value, "cancelled": false])
                case .cancelled: call.resolve(["cancelled": true])
                case .unavailable: call.reject("无法使用相机，请稍后重试。", "CAMERA_UNAVAILABLE")
                }
            }
            presenter.present(scanner, animated: true)
        }
    }

    @objc func saveSecurePairing(_ call: CAPPluginCall) {
        guard let pairing = call.getObject("pairing"),
              let data = try? JSONSerialization.data(withJSONObject: pairing, options: []) else {
            return call.reject("无效的配对凭据。", "INVALID_PAIRING")
        }
        guard PairingKeychain.save(data) else {
            return call.reject("无法写入系统钥匙串。", "KEYCHAIN_ERROR")
        }
        call.resolve(["ok": true])
    }

    @objc func loadSecurePairing(_ call: CAPPluginCall) {
        guard let data = PairingKeychain.load(),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return call.resolve([:])
        }
        call.resolve(["pairing": object])
    }

    @objc func clearSecurePairing(_ call: CAPPluginCall) {
        PairingKeychain.clear()
        call.resolve(["ok": true])
    }

    @objc func resolveLanHost(_ call: CAPPluginCall) {
        guard let hostId = call.getString("hostId")?.trimmingCharacters(in: .whitespacesAndNewlines),
              !hostId.isEmpty else {
            return call.resolve([:])
        }
        Task { @MainActor in
            let url = await LanHostResolver(hostId: hostId).resolve()
            if let url {
                call.resolve(["url": url])
            } else {
                call.resolve([:])
            }
        }
    }
}

private enum PairingKeychain {
    private static let service = "\(Bundle.main.bundleIdentifier ?? "com.example.pokopop").pairing"
    private static let account = "active"

    private static var baseQuery: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }

    static func save(_ data: Data) -> Bool {
        let update: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let status = SecItemUpdate(baseQuery as CFDictionary, update as CFDictionary)
        if status == errSecSuccess { return true }
        if status != errSecItemNotFound { return false }
        var insert = baseQuery
        insert[kSecValueData as String] = data
        insert[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        return SecItemAdd(insert as CFDictionary, nil) == errSecSuccess
    }

    static func load() -> Data? {
        var query = baseQuery
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess else { return nil }
        return result as? Data
    }

    static func clear() {
        SecItemDelete(baseQuery as CFDictionary)
    }
}

// Resolve a known Bonjour hostId to a concrete ws://<ip>:<port>/vpad-lan URL within a tight budget.
// All mutable state is confined to DispatchQueue.main.
private final class LanHostResolver: @unchecked Sendable {
    private let hostId: String
    private var browser: NWBrowser?
    private var probe: NWConnection?
    private var continuation: CheckedContinuation<String?, Never>?
    private var probing = false

    init(hostId: String) {
        self.hostId = hostId.lowercased()
    }

    @MainActor
    func resolve() async -> String? {
        await withCheckedContinuation { continuation in
            self.continuation = continuation
            let browser = NWBrowser(for: .bonjourWithTXTRecord(type: "_pokedeck._tcp", domain: nil), using: .tcp)
            self.browser = browser
            browser.browseResultsChangedHandler = { [weak self] results, _ in
                self?.inspect(results)
            }
            browser.stateUpdateHandler = { [weak self] state in
                if case .failed = state { self?.finish(nil) }
            }
            browser.start(queue: .main)
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.8) { [weak self] in
                self?.finish(nil)
            }
        }
    }

    private func inspect(_ results: Set<NWBrowser.Result>) {
        guard continuation != nil, !probing else { return }
        for result in results {
            guard case let .bonjour(txt) = result.metadata,
                  txt["ver"] == "1",
                  txt["direct"] == "1",
                  let found = (txt["hostId"] ?? txt["hostid"])?.lowercased(),
                  found == hostId else { continue }
            probing = true
            startProbe(endpoint: result.endpoint, ipv4Only: true)
            return
        }
    }

    private func startProbe(endpoint: NWEndpoint, ipv4Only: Bool) {
        guard continuation != nil else { return }
        probe?.cancel()
        let params = NWParameters.tcp
        if ipv4Only, let ip = params.defaultProtocolStack.internetProtocol as? NWProtocolIP.Options {
            ip.version = .v4
        }
        let connection = NWConnection(to: endpoint, using: params)
        probe = connection
        connection.stateUpdateHandler = { [weak self] state in
            guard let self, self.continuation != nil, self.probe === connection else { return }
            switch state {
            case .ready:
                if let remote = connection.currentPath?.remoteEndpoint,
                   let url = Self.formatWebSocketURL(remote) {
                    self.finish(url)
                } else if ipv4Only {
                    self.startProbe(endpoint: endpoint, ipv4Only: false)
                } else {
                    self.finish(nil)
                }
            case .failed:
                if ipv4Only {
                    self.startProbe(endpoint: endpoint, ipv4Only: false)
                } else {
                    self.finish(nil)
                }
            default:
                break
            }
        }
        connection.start(queue: .main)
    }

    private static func formatWebSocketURL(_ endpoint: NWEndpoint) -> String? {
        guard case let .hostPort(host, port) = endpoint else { return nil }
        switch host {
        case .ipv4(let addr):
            let clean = addr.debugDescription.components(separatedBy: "%").first ?? ""
            guard !clean.isEmpty else { return nil }
            return "ws://\(clean):\(port.rawValue)/vpad-lan"
        case .ipv6(let addr):
            let raw = addr.debugDescription
            // WKWebView WebSocket rejects link-local IPv6 URLs with %interface zone IDs.
            if raw.contains("%") || raw.lowercased().hasPrefix("fe80:") { return nil }
            return "ws://[\(raw)]:\(port.rawValue)/vpad-lan"
        case .name(let name, _):
            let clean = name.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !clean.isEmpty else { return nil }
            return "ws://\(clean):\(port.rawValue)/vpad-lan"
        @unknown default:
            return nil
        }
    }

    private func finish(_ url: String?) {
        guard let pending = continuation else { return }
        continuation = nil
        probe?.cancel()
        probe = nil
        browser?.cancel()
        browser = nil
        pending.resume(returning: url)
    }
}

// Resolve Bonjour once, then pin all status/cancel calls to that exact IP, port and IPv6 scope.
// The desktop sends short JSON responses with Content-Length and Connection: close.
// All callbacks, timeouts and mutable state are serialized on DispatchQueue.main.
private final class LanHTTP: @unchecked Sendable {
    enum Failure: Error { case unavailable, invalid, busy, rateLimited }
    private let connection: NWConnection
    private var continuation: CheckedContinuation<Data, Error>?
    private var remote: NWEndpoint?
    private var response = Data()

    init(_ endpoint: NWEndpoint) {
        connection = NWConnection(to: endpoint, using: .tcp)
    }

    static func reject(_ call: CAPPluginCall, _ error: Error) {
        switch error {
        case Failure.busy: call.reject("电脑正在处理其他配对请求。", "BUSY")
        case Failure.rateLimited: call.reject("配对请求过于频繁，请稍后重试。", "RATE_LIMITED")
        case Failure.unavailable: call.reject("无法连接电脑，请检查同一 Wi-Fi 和本地网络权限。", "UNREACHABLE")
        default: call.reject("无法验证电脑的配对信息。", "INVALID_RESPONSE")
        }
    }

    @MainActor
    func send(_ path: String, body: [String: String]? = nil) async throws -> (Data, NWEndpoint) {
        let payload = try body.map { try JSONEncoder().encode($0) } ?? Data()
        let method = body == nil ? "GET" : "POST"
        let headers = "\(method) \(path) HTTP/1.1\r\nHost: pokedeck.local\r\nConnection: close\r\n" +
                      "Content-Type: application/json\r\nContent-Length: \(payload.count)\r\n\r\n"
        let message = Data(headers.utf8) + payload
        let data = try await withCheckedThrowingContinuation { continuation in
            self.continuation = continuation
            connection.stateUpdateHandler = { [weak self] state in
                guard let self, self.continuation != nil else { return }
                switch state {
                case .ready:
                    guard self.remote == nil else { return }
                    guard let remote = self.connection.currentPath?.remoteEndpoint,
                          case .hostPort = remote else { return self.finish(.failure(Failure.unavailable)) }
                    // Do not re-send on path changes.
                    self.remote = remote
                    self.connection.send(content: message, completion: .contentProcessed { error in
                        if error != nil { return self.finish(.failure(Failure.unavailable)) }
                        self.receive()
                    })
                case .failed, .cancelled: self.finish(.failure(Failure.unavailable))
                default: break
                }
            }
            connection.start(queue: .main)
            DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in
                self?.finish(.failure(Failure.unavailable))
            }
        }
        guard let remote else { throw Failure.unavailable }
        return (data, remote)
    }

    private func receive() {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 16_384) { data, _, done, error in
            guard self.continuation != nil else { return }
            if let data { self.response.append(data) }
            guard error == nil else { return self.finish(.failure(Failure.unavailable)) }
            guard self.response.count <= 16_384 else { return self.finish(.failure(Failure.invalid)) }
            if !done { return self.receive() }
            guard let delimiter = self.response.range(of: Data("\r\n\r\n".utf8)),
                  let headers = String(data: self.response[..<delimiter.lowerBound], encoding: .utf8),
                  let status = headers.components(separatedBy: " ").dropFirst().first else {
                return self.finish(.failure(Failure.invalid))
            }
            switch status {
            case "200": self.finish(.success(Data(self.response[delimiter.upperBound...])))
            case "409": self.finish(.failure(Failure.busy))
            case "429": self.finish(.failure(Failure.rateLimited))
            default: self.finish(.failure(Failure.invalid))
            }
        }
    }

    private func finish(_ result: Result<Data, Error>) {
        guard let pending = continuation else { return }
        continuation = nil
        connection.cancel()
        pending.resume(with: result)
    }
}

private final class QRScannerViewController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    enum Result { case value(String), cancelled, unavailable }
    var onFinish: ((Result) -> Void)?

    private let session = AVCaptureSession()
    private let queue = DispatchQueue(label: "\(Bundle.main.bundleIdentifier ?? "com.example.pokopop").camera")
    private lazy var preview = AVCaptureVideoPreviewLayer(session: session)
    private let shade = CAShapeLayer()
    private let outline = CAShapeLayer()
    private let prompt = UILabel()
    private var target = CGRect.zero

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        preview.videoGravity = .resizeAspectFill
        view.layer.addSublayer(preview)

        shade.fillColor = UIColor.black.withAlphaComponent(0.58).cgColor
        shade.fillRule = .evenOdd
        view.layer.addSublayer(shade)
        outline.fillColor = UIColor.clear.cgColor
        outline.strokeColor = UIColor.white.cgColor
        outline.lineWidth = 3
        view.layer.addSublayer(outline)

        prompt.text = "将电脑上的 PokoPop 二维码放入框内"
        prompt.font = .preferredFont(forTextStyle: .body)
        prompt.adjustsFontForContentSizeCategory = true
        prompt.textColor = .white
        prompt.textAlignment = .center
        prompt.numberOfLines = 0
        view.addSubview(prompt)

        let cancel = UIButton(type: .system)
        cancel.setTitle("取消", for: .normal)
        cancel.setTitleColor(.white, for: .normal)
        cancel.titleLabel?.font = .preferredFont(forTextStyle: .headline)
        cancel.addTarget(self, action: #selector(cancelScan), for: .touchUpInside)
        cancel.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(cancel)
        NSLayoutConstraint.activate([
            cancel.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 8),
            cancel.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -16),
            cancel.widthAnchor.constraint(greaterThanOrEqualToConstant: 60),
            cancel.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
        ])
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        preview.frame = view.bounds
        let safe = view.safeAreaLayoutGuide.layoutFrame
        let side = min(safe.width * 0.76, safe.height * 0.55, 380)
        target = CGRect(x: safe.midX - side / 2, y: safe.midY - side / 2, width: side, height: side)
        let frame = UIBezierPath(roundedRect: target, cornerRadius: 24)
        let mask = UIBezierPath(rect: view.bounds)
        mask.append(frame)
        shade.path = mask.cgPath
        outline.path = frame.cgPath
        let promptWidth = max(0, safe.width - 32)
        let height = prompt.sizeThatFits(CGSize(width: promptWidth, height: .greatestFiniteMagnitude)).height
        prompt.frame = CGRect(x: safe.minX + 16, y: target.maxY + 22, width: promptWidth, height: height)
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard session.inputs.isEmpty, onFinish != nil else { return }
        let output = AVCaptureMetadataOutput()
        output.setMetadataObjectsDelegate(self, queue: .main)
        // Camera input setup and blocking start/stop calls share a serial queue.
        queue.async { [session, weak self] in
            guard let device = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back),
                  let input = try? AVCaptureDeviceInput(device: device), session.canAddInput(input) else {
                return DispatchQueue.main.async { self?.finish(.unavailable) }
            }
            session.addInput(input)
            guard session.canAddOutput(output) else {
                return DispatchQueue.main.async { self?.finish(.unavailable) }
            }
            session.addOutput(output)
            guard output.availableMetadataObjectTypes.contains(.qr) else {
                return DispatchQueue.main.async { self?.finish(.unavailable) }
            }
            output.metadataObjectTypes = [.qr]
            session.startRunning()
            if !session.isRunning { DispatchQueue.main.async { self?.finish(.unavailable) } }
        }
    }

    func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput metadataObjects: [AVMetadataObject],
                        from connection: AVCaptureConnection) {
        guard onFinish != nil else { return }
        for case let code as AVMetadataMachineReadableCodeObject in metadataObjects {
            guard code.type == .qr, let value = code.stringValue,
                  let bounds = preview.transformedMetadataObject(for: code)?.bounds,
                  target.contains(CGPoint(x: bounds.midX, y: bounds.midY)) else { continue }
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            finish(.value(value))
            return
        }
    }

    @objc private func cancelScan() { finish(.cancelled) }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        // A parent dismissal can bypass the cancel button.
        if let complete = onFinish, presentingViewController == nil {
            onFinish = nil
            queue.async { [session] in session.stopRunning() }
            complete(.cancelled)
        }
    }

    private func finish(_ result: Result) {
        guard let complete = onFinish else { return }
        onFinish = nil
        queue.async { [session] in session.stopRunning() }
        dismiss(animated: true) { complete(result) }
    }
}
#endif
