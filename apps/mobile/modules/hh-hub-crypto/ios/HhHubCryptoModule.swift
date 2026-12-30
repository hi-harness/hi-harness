import AVFoundation
import CoreImage
import CryptoKit
import ExpoModulesCore
import Foundation
import UIKit

private enum HubCryptoError: Error {
  case invalidEncoding
  case invalidLength
}

private extension Data {
  init(base64Url value: String) throws {
    var base64 = value.replacingOccurrences(of: "-", with: "+")
      .replacingOccurrences(of: "_", with: "/")
    base64 += String(repeating: "=", count: (4 - base64.utf8.count % 4) % 4)
    guard let data = Data(base64Encoded: base64) else { throw HubCryptoError.invalidEncoding }
    self = data
  }

  var base64Url: String {
    base64EncodedString().replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }
}

private enum HubCrypto {
  static func generateEd25519KeyPair() -> [String: String] {
    let key = Curve25519.Signing.PrivateKey()
    return ["publicKeyBase64Url": key.publicKey.rawRepresentation.base64Url,
            "privateKeyBase64Url": key.rawRepresentation.base64Url]
  }

  static func ed25519Sign(_ seed: String, _ data: String) throws -> String {
    let key = try Curve25519.Signing.PrivateKey(rawRepresentation: Data(base64Url: seed))
    return try key.signature(for: Data(base64Url: data)).base64Url
  }

  static func ed25519Verify(_ publicKey: String, _ data: String, _ signature: String) throws -> Bool {
    let key = try Curve25519.Signing.PublicKey(rawRepresentation: Data(base64Url: publicKey))
    return try key.isValidSignature(Data(base64Url: signature), for: Data(base64Url: data))
  }

  static func generateX25519KeyPair() -> [String: String] {
    let key = Curve25519.KeyAgreement.PrivateKey()
    return ["publicKeyBase64Url": key.publicKey.rawRepresentation.base64Url,
            "privateKeyBase64Url": key.rawRepresentation.base64Url]
  }

  static func x25519DeriveSharedSecret(_ privateKey: String, _ peer: String) throws -> String {
    let key = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: Data(base64Url: privateKey))
    let peerKey = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: Data(base64Url: peer))
    let secret = try key.sharedSecretFromKeyAgreement(with: peerKey)
    return secret.withUnsafeBytes { Data($0).base64Url }
  }

  static func hkdfSha256(_ ikm: String, _ salt: String, _ info: String, _ length: Int) throws -> String {
    guard (1...255 * 32).contains(length) else { throw HubCryptoError.invalidLength }
    let key = try HKDF<SHA256>.deriveKey(
      inputKeyMaterial: SymmetricKey(data: Data(base64Url: ikm)),
      salt: Data(base64Url: salt), info: Data(base64Url: info), outputByteCount: length)
    return key.withUnsafeBytes { Data($0).base64Url }
  }

  static func sha256(_ data: String) throws -> String {
    try Data(SHA256.hash(data: Data(base64Url: data))).base64Url
  }

  private static func aesParameters(_ key: String, _ iv: String) throws -> (SymmetricKey, AES.GCM.Nonce) {
    let raw = try Data(base64Url: key)
    let nonce = try Data(base64Url: iv)
    guard raw.count == 32, nonce.count == 12 else { throw HubCryptoError.invalidLength }
    return try (SymmetricKey(data: raw), AES.GCM.Nonce(data: nonce))
  }

  static func aesGcmEncrypt(_ key: String, _ iv: String, _ plaintext: String, _ aad: String) throws -> String {
    let (key, nonce) = try aesParameters(key, iv)
    let box = try AES.GCM.seal(Data(base64Url: plaintext), using: key, nonce: nonce,
                               authenticating: Data(base64Url: aad))
    // WebCrypto transmits the nonce separately from ciphertext || tag.
    return (box.ciphertext + box.tag).base64Url
  }

  static func aesGcmDecrypt(_ key: String, _ iv: String, _ ciphertext: String, _ aad: String) throws -> String {
    let (key, nonce) = try aesParameters(key, iv)
    let data = try Data(base64Url: ciphertext)
    guard data.count >= 16 else { throw HubCryptoError.invalidLength }
    let box = try AES.GCM.SealedBox(nonce: nonce, ciphertext: data.dropLast(16), tag: data.suffix(16))
    return try AES.GCM.open(box, using: key, authenticating: Data(base64Url: aad)).base64Url
  }

  static func randomBytes(_ length: Int) throws -> String {
    guard (0...65536).contains(length) else { throw HubCryptoError.invalidLength }
    var generator = SystemRandomNumberGenerator()
    return Data((0..<length).map { _ in UInt8.random(in: .min ... .max, using: &generator) }).base64Url
  }

  static func detectQrFromImageUri(_ imageUri: String) -> String? {
    guard let url = URL(string: imageUri), url.isFileURL,
          let image = CIImage(contentsOf: url, options: [.applyOrientationProperty: true]),
          let detector = CIDetector(ofType: CIDetectorTypeQRCode, context: nil,
                                    options: [CIDetectorAccuracy: CIDetectorAccuracyHigh])
    else { return nil }
    return detector.features(in: image).compactMap { ($0 as? CIQRCodeFeature)?.messageString }.first
  }
}

public final class HhHubCryptoModule: Module {
  public func definition() -> ModuleDefinition {
    Name("HhHubCrypto")
    AsyncFunction("generateEd25519KeyPair", HubCrypto.generateEd25519KeyPair)
    AsyncFunction("ed25519Sign", HubCrypto.ed25519Sign)
    AsyncFunction("ed25519Verify", HubCrypto.ed25519Verify)
    AsyncFunction("generateX25519KeyPair", HubCrypto.generateX25519KeyPair)
    AsyncFunction("x25519DeriveSharedSecret", HubCrypto.x25519DeriveSharedSecret)
    AsyncFunction("hkdfSha256", HubCrypto.hkdfSha256)
    AsyncFunction("sha256", HubCrypto.sha256)
    AsyncFunction("aesGcmEncrypt", HubCrypto.aesGcmEncrypt)
    AsyncFunction("aesGcmDecrypt", HubCrypto.aesGcmDecrypt)
    Function("randomBytes", HubCrypto.randomBytes)
    AsyncFunction("detectQrFromImageUri", HubCrypto.detectQrFromImageUri)
    // Expo Camera selects by localized name, not by AVCaptureDevice.DeviceType.
    Function("pairingCameraLens") { () -> String? in
      AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back)?.localizedName
    }
  }
}
