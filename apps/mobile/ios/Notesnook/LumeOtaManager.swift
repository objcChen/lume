import Foundation

public struct OtaInstallRequest {
  public let track: String
  public let bundleId: String
  public let version: String
  public let zipPath: String
  public let expectedSha256: String
  public let expectedSize: Int64
  public let signaturePayload: String
  public let signatureBase64: String
  public let keyId: String
  public let minNativeBuild: Int64
  public let maxNativeBuild: Int64
  public let expectedHbcVersion: Int
  public let hydrateEmbeddedFonts: Bool
}

public enum LumeOtaError: LocalizedError {
  case invalidParams(String)
  case incompatibleNativeBuild(String)
  case verificationFailed(String)
  case ioError(String)

  public var errorDescription: String? {
    switch self {
    case .invalidParams(let m): return m
    case .incompatibleNativeBuild(let m): return m
    case .verificationFailed(let m): return m
    case .ioError(let m): return m
    }
  }
}

@objcMembers
public final class LumeOtaManager: NSObject {
  public static let shared = LumeOtaManager()

  private static let rootDirName = "lume-ota"
  private static let stateFileName = "state.json"
  private static let stagingDirName = "staging"
  private static let rnBundleFileName = "main.jsbundle"
  private static let editorIndexFileName = "index.html"

  private static let defaultPublicKeys: [String: String] = [
    "k1": "RPRUOuVGDtnHEAIV8KoFkTgWGfDUx9769GQlFbI7mn8="
  ]
  private static let defaultRuntimeFingerprint = "rn82-hbc96-v1"

  private let lock = NSLock()
  private var cachedEmbeddedHbcVersion: Int?

  private override init() {
    super.init()
  }

  public var rootDir: URL {
    let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
      ?? FileManager.default.temporaryDirectory
    return base.appendingPathComponent(Self.rootDirName, isDirectory: true)
  }

  public func slotDir(track: String, slot: String) -> URL {
    rootDir
      .appendingPathComponent(track, isDirectory: true)
      .appendingPathComponent("slot-\(slot)", isDirectory: true)
  }

  public var publicKeys: [String: String] {
    if let plistKeys = Bundle.main.object(forInfoDictionaryKey: "LumeOtaPublicKeys") as? [String: String],
       !plistKeys.isEmpty {
      return plistKeys
    }
    return Self.defaultPublicKeys
  }

  public func nativeIdentity() -> OtaNativeIdentity {
    let versionName = (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "0.0.0"
    let versionCode = (Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String) ?? "0"
    let baseBuild = Int(versionCode) ?? 0
    let fingerprint = (Bundle.main.object(forInfoDictionaryKey: "LumeOtaRuntimeFingerprint") as? String)
      ?? Self.defaultRuntimeFingerprint
    return OtaNativeIdentity(
      versionCode: versionCode,
      versionName: versionName,
      baseBuild: baseBuild,
      fingerprint: fingerprint
    )
  }

  public func embeddedHermesBytecodeVersion() -> Int {
    if let cached = cachedEmbeddedHbcVersion {
      return cached
    }
    let detected: Int
    if let bundleURL = Bundle.main.url(forResource: "main", withExtension: "jsbundle"),
       let hbc = LumeOtaCrypto.readHermesBytecodeVersion(at: bundleURL) {
      detected = hbc
    } else {
      detected = 0
    }
    cachedEmbeddedHbcVersion = detected
    return detected
  }

  /// Resolves the JS bundle URL for ReactNativeDelegate.bundleURL in Release builds.
  /// Returns nil to instruct AppDelegate to fall back to the embedded main.jsbundle.
  @objc public func resolveBundleURLForBoot() -> URL? {
    #if DEBUG
    return nil
    #else
    lock.lock()
    defer { lock.unlock() }

    let (state, nativeReset) = loadNormalizedStateLocked()
    let embeddedHbc = embeddedHermesBytecodeVersion()
    guard let (nextState, resolution) = try? LumeOtaStateMachine.resolveBoot(
      state: state,
      trackName: OtaConstants.trackRn,
      nativeReset: nativeReset,
      isSlotValid: { slot in self.isRnSlotValid(slot: slot, embeddedHbc: embeddedHbc) }
    ) else {
      return nil
    }
    saveStateAtomicLocked(nextState)

    guard let slot = resolution.slot else {
      return nil
    }
    let bundleURL = slotDir(track: OtaConstants.trackRn, slot: slot)
      .appendingPathComponent(Self.rnBundleFileName)
    return FileManager.default.fileExists(atPath: bundleURL.path) ? bundleURL : nil
    #endif
  }

  @objc public func recordFatalBootException(_ reason: String) {
    #if DEBUG
    return
    #else
    lock.lock()
    defer { lock.unlock() }

    let (state, _) = loadNormalizedStateLocked()
    guard state.rn.status == OtaConstants.statusPending, state.rn.activeSlot != nil else {
      return
    }
    if let next = try? LumeOtaStateMachine.markFatalBootCrash(
      state: state,
      trackName: OtaConstants.trackRn,
      reason: reason
    ) {
      saveStateAtomicLocked(next)
    }
    #endif
  }

  public func verifySignature(payloadUtf8: String, signatureBase64: String, keyId: String) -> Bool {
    guard let pubKey = publicKeys[keyId] else { return false }
    return LumeOtaCrypto.verifyEd25519(
      payloadUtf8: payloadUtf8,
      signatureBase64: signatureBase64,
      publicKeyBase64: pubKey
    )
  }

  public func getStatusDict() -> [String: Any] {
    lock.lock()
    defer { lock.unlock() }

    let (state, didReset) = loadNormalizedStateLocked()
    if didReset {
      saveStateAtomicLocked(state)
    }
    return buildStatusDict(state: state)
  }

  public func installUpdate(_ req: OtaInstallRequest) throws -> [String: Any] {
    guard req.track == OtaConstants.trackRn || req.track == OtaConstants.trackEditor else {
      throw LumeOtaError.invalidParams("Unsupported OTA track: \(req.track)")
    }
    guard !req.bundleId.isEmpty, !req.version.isEmpty, req.expectedSize > 0 else {
      throw LumeOtaError.invalidParams("Invalid bundleId, version, or expectedSize")
    }

    let zipURL = URL(fileURLWithPath: req.zipPath)
    defer {
      try? FileManager.default.removeItem(at: zipURL)
    }

    let identity = nativeIdentity()
    let installedBuild = identity.numericBuildNumber
    if req.minNativeBuild > 0 && installedBuild < req.minNativeBuild {
      throw LumeOtaError.incompatibleNativeBuild("Native versionCode \(installedBuild) < minNativeBuild \(req.minNativeBuild)")
    }
    if req.maxNativeBuild > 0 && installedBuild > req.maxNativeBuild {
      throw LumeOtaError.incompatibleNativeBuild("Native versionCode \(installedBuild) > maxNativeBuild \(req.maxNativeBuild)")
    }

    let attrs = try FileManager.default.attributesOfItem(atPath: zipURL.path)
    let actualSize = (attrs[.size] as? NSNumber)?.int64Value ?? -1
    if actualSize != req.expectedSize {
      throw LumeOtaError.verificationFailed("OTA zip size mismatch: expected \(req.expectedSize), got \(actualSize)")
    }

    let actualSha256 = try LumeOtaCrypto.sha256File(at: zipURL)
    if actualSha256.lowercased() != req.expectedSha256.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
      throw LumeOtaError.verificationFailed("OTA zip SHA-256 mismatch")
    }

    if !verifySignature(payloadUtf8: req.signaturePayload, signatureBase64: req.signatureBase64, keyId: req.keyId) {
      throw LumeOtaError.verificationFailed("OTA Ed25519 signature verification failed (keyId=\(req.keyId))")
    }

    let embeddedHbc = embeddedHermesBytecodeVersion()
    if req.track == OtaConstants.trackRn && req.expectedHbcVersion > 0 && embeddedHbc > 0 && req.expectedHbcVersion != embeddedHbc {
      throw LumeOtaError.incompatibleNativeBuild("Hermes bytecode version mismatch: manifest=\(req.expectedHbcVersion), embedded=\(embeddedHbc)")
    }

    lock.lock()
    defer { lock.unlock() }

    ensureRootDirLocked()
    let (state, _) = loadNormalizedStateLocked()
    let fm = FileManager.default
    let stagingRoot = rootDir.appendingPathComponent(Self.stagingDirName, isDirectory: true)
    try? fm.removeItem(at: stagingRoot)
    let stagingDir = stagingRoot.appendingPathComponent(UUID().uuidString, isDirectory: true)
    defer {
      try? fm.removeItem(at: stagingRoot)
    }

    try LumeOtaZip.extractSafely(zipURL: zipURL, to: stagingDir)

    if req.track == OtaConstants.trackRn {
      let bundleURL = stagingDir.appendingPathComponent(Self.rnBundleFileName)
      guard isNonEmptyFile(bundleURL) else {
        throw LumeOtaError.ioError("RN OTA zip missing \(Self.rnBundleFileName)")
      }
      if let bundleHbc = LumeOtaCrypto.readHermesBytecodeVersion(at: bundleURL),
         embeddedHbc > 0,
         bundleHbc != embeddedHbc {
        throw LumeOtaError.incompatibleNativeBuild("Extracted HBC version \(bundleHbc) != embedded \(embeddedHbc)")
      }
    } else {
      let indexURL = stagingDir.appendingPathComponent(Self.editorIndexFileName)
      guard isNonEmptyFile(indexURL) else {
        throw LumeOtaError.ioError("Editor OTA zip missing \(Self.editorIndexFileName)")
      }
      if req.hydrateEmbeddedFonts {
        try hydrateEditorFontsLocked(identity: identity, stagingDir: stagingDir)
      }
    }

    let trackState = req.track == OtaConstants.trackRn ? state.rn : state.editor
    let targetSlot = LumeOtaStateMachine.nextTargetSlot(for: trackState)
    let targetDir = slotDir(track: req.track, slot: targetSlot)
    try fm.createDirectory(at: targetDir.deletingLastPathComponent(), withIntermediateDirectories: true)
    try? fm.removeItem(at: targetDir)
    try fm.moveItem(at: stagingDir, to: targetDir)

    let meta = OtaSlotMeta(
      bundleId: req.bundleId,
      version: req.version,
      sha256: actualSha256,
      installedAt: Int64(Date().timeIntervalSince1970 * 1000)
    )
    let nextState = try LumeOtaStateMachine.applyInstall(
      state: state,
      trackName: req.track,
      targetSlot: targetSlot,
      meta: meta
    )
    saveStateAtomicLocked(nextState)
    return buildStatusDict(state: nextState)
  }

  public func confirmBoot(track: String) throws -> [String: Any] {
    lock.lock()
    defer { lock.unlock() }

    let (state, _) = loadNormalizedStateLocked()
    let next = try LumeOtaStateMachine.confirmBoot(state: state, trackName: track)
    saveStateAtomicLocked(next)
    return buildStatusDict(state: next)
  }

  public func rollback(track: String, reason: String) throws -> [String: Any] {
    lock.lock()
    defer { lock.unlock() }

    let (state, _) = loadNormalizedStateLocked()
    let embeddedHbc = embeddedHermesBytecodeVersion()
    let next = try LumeOtaStateMachine.rollback(state: state, trackName: track, reason: reason) { slot in
      if track == OtaConstants.trackRn {
        return self.isRnSlotValid(slot: slot, embeddedHbc: embeddedHbc)
      }
      return self.isEditorSlotValid(slot: slot)
    }
    saveStateAtomicLocked(next)
    return buildStatusDict(state: next)
  }

  public func clearTrack(track: String, reason: String) throws -> [String: Any] {
    lock.lock()
    defer { lock.unlock() }

    let (state, _) = loadNormalizedStateLocked()
    let next = try LumeOtaStateMachine.clearTrack(state: state, trackName: track, reason: reason)
    let fm = FileManager.default
    try? fm.removeItem(at: slotDir(track: track, slot: OtaConstants.slotA))
    try? fm.removeItem(at: slotDir(track: track, slot: OtaConstants.slotB))
    saveStateAtomicLocked(next)
    return buildStatusDict(state: next)
  }

  public func clearFailedIds(track: String) throws -> [String: Any] {
    lock.lock()
    defer { lock.unlock() }

    let (state, _) = loadNormalizedStateLocked()
    let next = try LumeOtaStateMachine.clearFailedIds(state: state, trackName: track)
    saveStateAtomicLocked(next)
    return buildStatusDict(state: next)
  }

  public func setLastSeenRevision(_ revision: Int64) {
    lock.lock()
    defer { lock.unlock() }

    let (state, _) = loadNormalizedStateLocked()
    if revision > state.lastSeenRevision {
      var next = state
      next.lastSeenRevision = revision
      saveStateAtomicLocked(next)
    }
  }

  private func isRnSlotValid(slot: String, embeddedHbc: Int) -> Bool {
    let bundleURL = slotDir(track: OtaConstants.trackRn, slot: slot)
      .appendingPathComponent(Self.rnBundleFileName)
    guard isNonEmptyFile(bundleURL) else { return false }
    if let hbc = LumeOtaCrypto.readHermesBytecodeVersion(at: bundleURL),
       embeddedHbc > 0,
       hbc != embeddedHbc {
      return false
    }
    return true
  }

  private func isEditorSlotValid(slot: String) -> Bool {
    let indexURL = slotDir(track: OtaConstants.trackEditor, slot: slot)
      .appendingPathComponent(Self.editorIndexFileName)
    return isNonEmptyFile(indexURL)
  }

  private func isNonEmptyFile(_ url: URL) -> Bool {
    guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
          let size = (attrs[.size] as? NSNumber)?.int64Value else {
      return false
    }
    return size > 0
  }

  /// Hydrates embedded `build.bundle/fonts/` and `build.bundle/static/media/` into
  /// `<otaRoot>/editor/shared/{fonts,media}` once per native build, then hardlinks
  /// (fallback: copies) missing files into `<stagingDir>/fonts/` and `<stagingDir>/static/media/`.
  private func hydrateEditorFontsLocked(identity: OtaNativeIdentity, stagingDir: URL) throws {
    guard let embeddedBundleURL = Bundle.main.url(forResource: "build", withExtension: "bundle") else {
      return
    }
    let fm = FileManager.default
    let sharedRoot = rootDir
      .appendingPathComponent(OtaConstants.trackEditor, isDirectory: true)
      .appendingPathComponent("shared", isDirectory: true)
    let sharedFonts = sharedRoot.appendingPathComponent("fonts", isDirectory: true)
    let sharedMedia = sharedRoot.appendingPathComponent("media", isDirectory: true)
    let marker = sharedRoot.appendingPathComponent(".hydrated-\(identity.versionCode)-\(identity.fingerprint)")

    if !fm.fileExists(atPath: marker.path) {
      try? fm.removeItem(at: sharedRoot)
      try fm.createDirectory(at: sharedFonts, withIntermediateDirectories: true)
      try fm.createDirectory(at: sharedMedia, withIntermediateDirectories: true)

      let embeddedFonts = embeddedBundleURL.appendingPathComponent("fonts", isDirectory: true)
      let embeddedMedia = embeddedBundleURL
        .appendingPathComponent("static", isDirectory: true)
        .appendingPathComponent("media", isDirectory: true)
      try copyDirectoryContents(from: embeddedFonts, to: sharedFonts)
      try copyDirectoryContents(from: embeddedMedia, to: sharedMedia)
      try Data("ok".utf8).write(to: marker, options: .atomic)
    }

    try linkOrCopyMissingFiles(from: sharedFonts, to: stagingDir.appendingPathComponent("fonts", isDirectory: true))
    try linkOrCopyMissingFiles(
      from: sharedMedia,
      to: stagingDir
        .appendingPathComponent("static", isDirectory: true)
        .appendingPathComponent("media", isDirectory: true)
    )
  }

  private func copyDirectoryContents(from srcDir: URL, to dstDir: URL) throws {
    let fm = FileManager.default
    guard fm.fileExists(atPath: srcDir.path) else { return }
    try fm.createDirectory(at: dstDir, withIntermediateDirectories: true)
    let items = try fm.contentsOfDirectory(at: srcDir, includingPropertiesForKeys: [.isDirectoryKey], options: [.skipsHiddenFiles])
    for item in items {
      let dst = dstDir.appendingPathComponent(item.lastPathComponent)
      let isDir = (try? item.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false
      if isDir {
        try copyDirectoryContents(from: item, to: dst)
      } else if !fm.fileExists(atPath: dst.path) {
        try fm.copyItem(at: item, to: dst)
      }
    }
  }

  private func linkOrCopyMissingFiles(from srcDir: URL, to dstDir: URL) throws {
    let fm = FileManager.default
    guard fm.fileExists(atPath: srcDir.path) else { return }
    try fm.createDirectory(at: dstDir, withIntermediateDirectories: true)
    let items = try fm.contentsOfDirectory(at: srcDir, includingPropertiesForKeys: [.isDirectoryKey], options: [.skipsHiddenFiles])
    for item in items {
      let dst = dstDir.appendingPathComponent(item.lastPathComponent)
      let isDir = (try? item.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false
      if isDir {
        try linkOrCopyMissingFiles(from: item, to: dst)
      } else if !fm.fileExists(atPath: dst.path) {
        do {
          try fm.linkItem(at: item, to: dst)
        } catch {
          try fm.copyItem(at: item, to: dst)
        }
      }
    }
  }

  private func ensureRootDirLocked() {
    var dir = rootDir
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? dir.setResourceValues(values)
  }

  private func loadNormalizedStateLocked() -> (OtaPersistedState, Bool) {
    let identity = nativeIdentity()
    let stateURL = rootDir.appendingPathComponent(Self.stateFileName)
    let parsed: OtaPersistedState?
    if let data = try? Data(contentsOf: stateURL) {
      parsed = LumeOtaStateMachine.parseState(data)
    } else {
      parsed = nil
    }
    let (normalized, didReset) = LumeOtaStateMachine.normalizeForNativeIdentity(
      existing: parsed,
      identity: identity
    )
    if didReset {
      wipeAllSlotsLocked()
    }
    return (normalized, didReset)
  }

  private func wipeAllSlotsLocked() {
    let fm = FileManager.default
    try? fm.removeItem(at: rootDir.appendingPathComponent(OtaConstants.trackRn, isDirectory: true))
    try? fm.removeItem(at: rootDir.appendingPathComponent(OtaConstants.trackEditor, isDirectory: true))
    try? fm.removeItem(at: rootDir.appendingPathComponent(Self.stagingDirName, isDirectory: true))
  }

  private func saveStateAtomicLocked(_ state: OtaPersistedState) {
    ensureRootDirLocked()
    let stateURL = rootDir.appendingPathComponent(Self.stateFileName)
    if let data = try? LumeOtaStateMachine.serializeState(state) {
      try? data.write(to: stateURL, options: .atomic)
    }
  }

  private func buildStatusDict(state: OtaPersistedState) -> [String: Any] {
    let identity = nativeIdentity()
    return [
      "platform": "ios",
      "appVersion": identity.versionName,
      "versionCode": NSNumber(value: identity.numericBuildNumber),
      "baseBuild": identity.baseBuild,
      "runtimeFingerprint": identity.fingerprint,
      "hermesBytecodeVersion": embeddedHermesBytecodeVersion(),
      "rootDir": rootDir.path,
      "lastSeenRevision": NSNumber(value: state.lastSeenRevision),
      "rn": buildTrackDict(trackName: OtaConstants.trackRn, track: state.rn),
      "editor": buildTrackDict(trackName: OtaConstants.trackEditor, track: state.editor)
    ]
  }

  private func buildTrackDict(trackName: String, track: OtaTrackState) -> [String: Any] {
    let activeDirURL = track.activeSlot.map { slotDir(track: trackName, slot: $0) }
    let activeIndexUri: Any
    let readAccessDir: Any
    if trackName == OtaConstants.trackEditor, let dirURL = activeDirURL {
      activeIndexUri = dirURL.appendingPathComponent(Self.editorIndexFileName).absoluteString
      let dirStr = dirURL.absoluteString
      readAccessDir = dirStr.hasSuffix("/") ? dirStr : dirStr + "/"
    } else {
      activeIndexUri = NSNull()
      readAccessDir = NSNull()
    }

    return [
      "activeSlot": track.activeSlot ?? NSNull(),
      "activeBundleId": track.activeMeta?.bundleId ?? NSNull(),
      "activeVersion": track.activeMeta?.version ?? NSNull(),
      "activeDir": activeDirURL?.path ?? NSNull(),
      "activeIndexUri": activeIndexUri,
      "readAccessDir": readAccessDir,
      "stagedSlot": track.stagedSlot ?? NSNull(),
      "stagedBundleId": track.stagedMeta?.bundleId ?? NSNull(),
      "stagedVersion": track.stagedMeta?.version ?? NSNull(),
      "previousSlot": track.previousSlot ?? NSNull(),
      "status": track.status,
      "bootAttempts": track.bootAttempts,
      "failedBundleIds": track.failedBundleIds,
      "lastRollbackReason": track.lastRollbackReason ?? NSNull()
    ]
  }
}
