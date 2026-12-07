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

  // Derive candidate App Group IDs dynamically so re-signed IPAs with renamed bundle IDs
  // still share Keychain with the widget, and fall back to default Keychain if unavailable.
  static var candidateGroups: [String] {
    var groups: [String] = []
    if let bundleId = Bundle.main.bundleIdentifier, !bundleId.isEmpty {
      let mainId = bundleId.hasSuffix(".notewidget")
        ? String(bundleId.dropLast(".notewidget".count))
        : bundleId
      groups.append("group." + mainId)
    }
    if let configured = Bundle.main.object(forInfoDictionaryKey: "LumeClipboardGroup") as? String,
       !configured.isEmpty, !groups.contains(configured) {
      groups.append(configured)
    }
    return groups
  }

  private static func baseQuery(group: String?) -> [String: Any] {
    var q: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: "LumeClipboard",
      kSecAttrAccount as String: "current"
    ]
    if let group, !group.isEmpty {
      q[kSecAttrAccessGroup as String] = group
    }
    return q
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
    let targets: [String?] = candidateGroups.map { Optional($0) } + [nil]
    var lastStatus: OSStatus = errSecMissingEntitlement
    for group in targets {
      let q = baseQuery(group: group)
      var status = SecItemUpdate(q as CFDictionary, attributes as CFDictionary)
      if status == errSecItemNotFound {
        status = SecItemAdd(q.merging(attributes) { _, new in new } as CFDictionary, nil)
      }
      if status == errSecSuccess { return }
      lastStatus = status
      if status != errSecMissingEntitlement { break }
    }
    try check(lastStatus)
  }

  static func load() throws -> ClipboardCredentials? {
    let targets: [String?] = candidateGroups.map { Optional($0) } + [nil]
    var lastStatus: OSStatus = errSecItemNotFound
    for group in targets {
      var q = baseQuery(group: group)
      q[kSecReturnData as String] = true
      var result: CFTypeRef?
      let status = SecItemCopyMatching(q as CFDictionary, &result)
      if status == errSecSuccess {
        guard let data = result as? Data else { throw ClipboardFailure("无法读取剪贴板凭据") }
        return try JSONDecoder().decode(ClipboardCredentials.self, from: data)
      }
      if status == errSecItemNotFound {
        lastStatus = errSecItemNotFound
        continue
      }
      if status == errSecMissingEntitlement {
        if lastStatus != errSecItemNotFound { lastStatus = status }
        continue
      }
      try check(status)
    }
    if lastStatus == errSecItemNotFound { return nil }
    try check(lastStatus)
    return nil
  }

  static func clear() throws {
    let targets: [String?] = candidateGroups.map { Optional($0) } + [nil]
    var cleared = false
    var lastStatus: OSStatus = errSecItemNotFound
    for group in targets {
      let status = SecItemDelete(baseQuery(group: group) as CFDictionary)
      if status == errSecSuccess || status == errSecItemNotFound {
        cleared = true
      } else if status != errSecMissingEntitlement {
        try check(status)
      } else {
        lastStatus = status
      }
    }
    if !cleared { try check(lastStatus) }
  }
}
