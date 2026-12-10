import CryptoKit
import Foundation

public enum LumeOtaCrypto {
  // Hermes HBC magic header (8 bytes): c6 1f bc 03 c1 03 19 1f
  private static let hbcMagic: [UInt8] = [0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f]

  public static func sha256Data(_ data: Data) -> String {
    let digest = SHA256.hash(data: data)
    return digest.map { String(format: "%02x", $0) }.joined()
  }

  public static func sha256File(at url: URL) throws -> String {
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    var hasher = SHA256()
    while true {
      let chunk = try handle.read(upToCount: 64 * 1024) ?? Data()
      if chunk.isEmpty { break }
      hasher.update(data: chunk)
    }
    let digest = hasher.finalize()
    return digest.map { String(format: "%02x", $0) }.joined()
  }

  public static func verifyEd25519(
    payloadUtf8: String,
    signatureBase64: String,
    publicKeyBase64: String
  ) -> Bool {
    guard let pubData = Data(base64Encoded: publicKeyBase64.trimmingCharacters(in: .whitespacesAndNewlines)),
          let sigData = Data(base64Encoded: signatureBase64.trimmingCharacters(in: .whitespacesAndNewlines)),
          pubData.count == 32,
          sigData.count == 64 else {
      return false
    }
    guard let publicKey = try? Curve25519.Signing.PublicKey(rawRepresentation: pubData) else {
      return false
    }
    return publicKey.isValidSignature(sigData, for: Data(payloadUtf8.utf8))
  }

  public static func readHermesBytecodeVersion(data: Data) -> Int? {
    guard data.count >= 12 else { return nil }
    let bytes = [UInt8](data.prefix(12))
    for i in 0..<hbcMagic.count {
      if bytes[i] != hbcMagic[i] {
        return nil
      }
    }
    let version = UInt32(bytes[8])
      | (UInt32(bytes[9]) << 8)
      | (UInt32(bytes[10]) << 16)
      | (UInt32(bytes[11]) << 24)
    return Int(version)
  }

  public static func readHermesBytecodeVersion(at url: URL) -> Int? {
    guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
    defer { try? handle.close() }
    guard let header = try? handle.read(upToCount: 12), header.count == 12 else { return nil }
    return readHermesBytecodeVersion(data: header)
  }
}
