import Foundation
import Security

struct ClipboardFailure: LocalizedError {
  let errorDescription: String?
  init(_ message: String) { errorDescription = message }
}

struct ClipboardCredentials: Codable, Equatable {
  let baseUrl: String
  let token: String
  let owner: String

  var endpoint: URL? {
    guard let parts = URLComponents(string: baseUrl), parts.scheme?.lowercased() == "https",
          let host = parts.host, !host.isEmpty, parts.user == nil, parts.password == nil,
          parts.query == nil, parts.fragment == nil else { return nil }
    return parts.url?.appendingPathComponent("v2/clipboard")
  }
}

enum ClipboardStore {
  static let widgetKind = "LumeClipboardWidget"
  // iOS App Group identifiers are also valid keychain access group names.
  static var group: String { Bundle.main.object(forInfoDictionaryKey: "LumeClipboardGroup") as? String ?? "" }

  private static var query: [String: Any] {
    [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "LumeClipboard",
     kSecAttrAccount as String: "current", kSecAttrAccessGroup as String: group]
  }

  private static func check(_ result: OSStatus) throws {
    guard result == errSecSuccess else { throw ClipboardFailure("无法访问剪贴板钥匙串（\(result)）") }
  }

  static func save(_ value: ClipboardCredentials) throws {
    guard value.endpoint != nil, !value.owner.isEmpty,
          value.token.range(of: #"^lcb_[A-Za-z0-9_-]{43}$"#, options: .regularExpression) != nil
    else { throw ClipboardFailure("剪贴板凭据或 HTTPS 地址无效") }

    let attributes: [String: Any] = [
      kSecValueData as String: try JSONEncoder().encode(value),
      kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly
    ]
    let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
    if status == errSecItemNotFound {
      try check(SecItemAdd(query.merging(attributes) { _, new in new } as CFDictionary, nil))
    } else {
      try check(status)
    }
  }

  static func load() throws -> ClipboardCredentials? {
    var q = query
    q[kSecReturnData as String] = true
    var result: CFTypeRef?
    let status = SecItemCopyMatching(q as CFDictionary, &result)
    if status == errSecItemNotFound { return nil }
    try check(status)
    guard let data = result as? Data else { throw ClipboardFailure("无法读取剪贴板凭据") }
    return try JSONDecoder().decode(ClipboardCredentials.self, from: data)
  }

  static func clear() throws {
    let status = SecItemDelete(query as CFDictionary)
    if status != errSecItemNotFound { try check(status) }
  }
}
