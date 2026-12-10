import Foundation

public enum OtaConstants {
  public static let schemaVersion = 1
  public static let trackRn = "rn"
  public static let trackEditor = "editor"
  public static let slotA = "a"
  public static let slotB = "b"
  public static let statusEmbedded = "embedded"
  public static let statusPending = "pending"
  public static let statusVerified = "verified"
  public static let defaultMaxBootAttempts = 2
  public static let maxFailedIds = 20
}

public struct OtaNativeIdentity: Equatable, Codable {
  public let versionCode: String
  public let versionName: String
  public let baseBuild: Int
  public let fingerprint: String

  public init(versionCode: String, versionName: String, baseBuild: Int, fingerprint: String) {
    self.versionCode = versionCode
    self.versionName = versionName
    self.baseBuild = baseBuild
    self.fingerprint = fingerprint
  }

  public var numericBuildNumber: Int64 {
    Int64(versionCode) ?? Int64(baseBuild)
  }
}

public struct OtaSlotMeta: Equatable, Codable {
  public let bundleId: String
  public let version: String
  public let sha256: String
  public let installedAt: Int64

  public init(bundleId: String, version: String, sha256: String, installedAt: Int64) {
    self.bundleId = bundleId
    self.version = version
    self.sha256 = sha256
    self.installedAt = installedAt
  }
}

public struct OtaTrackState: Equatable, Codable {
  public var activeSlot: String?
  public var previousSlot: String?
  public var slots: [String: OtaSlotMeta]
  public var status: String
  public var bootAttempts: Int
  public var maxBootAttempts: Int
  public var failedBundleIds: [String]
  public var lastRollbackReason: String?

  public init(
    activeSlot: String? = nil,
    previousSlot: String? = nil,
    slots: [String: OtaSlotMeta] = [:],
    status: String = OtaConstants.statusEmbedded,
    bootAttempts: Int = 0,
    maxBootAttempts: Int = OtaConstants.defaultMaxBootAttempts,
    failedBundleIds: [String] = [],
    lastRollbackReason: String? = nil
  ) {
    self.activeSlot = activeSlot
    self.previousSlot = previousSlot
    self.slots = slots
    self.status = status
    self.bootAttempts = bootAttempts
    self.maxBootAttempts = maxBootAttempts
    self.failedBundleIds = failedBundleIds
    self.lastRollbackReason = lastRollbackReason
  }

  public var activeMeta: OtaSlotMeta? {
    guard let slot = activeSlot else { return nil }
    return slots[slot]
  }

  public var stagedSlot: String? {
    status == OtaConstants.statusPending ? activeSlot : nil
  }

  public var stagedMeta: OtaSlotMeta? {
    guard let slot = stagedSlot else { return nil }
    return slots[slot]
  }
}

public struct OtaPersistedState: Equatable, Codable {
  public var schemaVersion: Int
  public var nativeVersionCode: String
  public var nativeVersionName: String
  public var nativeFingerprint: String
  public var lastSeenRevision: Int64
  public var rn: OtaTrackState
  public var editor: OtaTrackState

  public init(
    schemaVersion: Int = OtaConstants.schemaVersion,
    nativeVersionCode: String = "",
    nativeVersionName: String = "",
    nativeFingerprint: String = "",
    lastSeenRevision: Int64 = 0,
    rn: OtaTrackState = OtaTrackState(),
    editor: OtaTrackState = OtaTrackState()
  ) {
    self.schemaVersion = schemaVersion
    self.nativeVersionCode = nativeVersionCode
    self.nativeVersionName = nativeVersionName
    self.nativeFingerprint = nativeFingerprint
    self.lastSeenRevision = lastSeenRevision
    self.rn = rn
    self.editor = editor
  }
}

public struct OtaBootResolution: Equatable {
  public let slot: String?
  public let bundleId: String?
  public let version: String?
  public let rolledBack: Bool
  public let rollbackReason: String?
  public let nativeReset: Bool
}

public enum LumeOtaStateError: LocalizedError {
  case unknownTrack(String)
  case invalidSlot(String)

  public var errorDescription: String? {
    switch self {
    case .unknownTrack(let t): return "Unknown OTA track: \(t)"
    case .invalidSlot(let s): return "Invalid OTA slot: \(s)"
    }
  }
}

public enum LumeOtaStateMachine {
  public static func freshState(identity: OtaNativeIdentity) -> OtaPersistedState {
    OtaPersistedState(
      schemaVersion: OtaConstants.schemaVersion,
      nativeVersionCode: identity.versionCode,
      nativeVersionName: identity.versionName,
      nativeFingerprint: identity.fingerprint,
      lastSeenRevision: 0,
      rn: OtaTrackState(),
      editor: OtaTrackState()
    )
  }

  public static func parseState(_ data: Data) -> OtaPersistedState? {
    guard !data.isEmpty,
          var parsed = try? JSONDecoder().decode(OtaPersistedState.self, from: data),
          parsed.schemaVersion == OtaConstants.schemaVersion else {
      return nil
    }
    sanitizeTrack(&parsed.rn)
    sanitizeTrack(&parsed.editor)
    return parsed
  }

  public static func serializeState(_ state: OtaPersistedState) throws -> Data {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    return try encoder.encode(state)
  }

  private static func sanitizeTrack(_ track: inout OtaTrackState) {
    if track.maxBootAttempts < 1 {
      track.maxBootAttempts = OtaConstants.defaultMaxBootAttempts
    }
    if track.bootAttempts < 0 {
      track.bootAttempts = 0
    }
    if track.activeSlot != OtaConstants.slotA && track.activeSlot != OtaConstants.slotB {
      track.activeSlot = nil
      track.status = OtaConstants.statusEmbedded
    }
    if track.previousSlot != OtaConstants.slotA && track.previousSlot != OtaConstants.slotB {
      track.previousSlot = nil
    }
    if let prev = track.previousSlot, prev == track.activeSlot {
      track.previousSlot = nil
    }
  }

  public static func normalizeForNativeIdentity(
    existing: OtaPersistedState?,
    identity: OtaNativeIdentity
  ) -> (state: OtaPersistedState, didReset: Bool) {
    guard let existing else {
      return (freshState(identity: identity), true)
    }
    let matches = existing.schemaVersion == OtaConstants.schemaVersion &&
      existing.nativeVersionCode == identity.versionCode &&
      existing.nativeVersionName == identity.versionName &&
      existing.nativeFingerprint == identity.fingerprint
    return matches ? (existing, false) : (freshState(identity: identity), true)
  }

  public static func nextTargetSlot(for track: OtaTrackState) -> String {
    track.activeSlot == OtaConstants.slotA ? OtaConstants.slotB : OtaConstants.slotA
  }

  public static func isNativeBuildCompatible(
    identity: OtaNativeIdentity,
    minNativeBuild: Int64,
    maxNativeBuild: Int64
  ) -> Bool {
    let installed = identity.numericBuildNumber
    if minNativeBuild > 0 && installed < minNativeBuild { return false }
    if maxNativeBuild > 0 && installed > maxNativeBuild { return false }
    return true
  }

  public static func resolveBoot(
    state: OtaPersistedState,
    trackName: String,
    nativeReset: Bool,
    isSlotValid: (String) -> Bool
  ) throws -> (state: OtaPersistedState, resolution: OtaBootResolution) {
    var next = state
    var track = try getTrack(next, trackName)

    guard let currentSlot = track.activeSlot else {
      track.status = OtaConstants.statusEmbedded
      track.bootAttempts = 0
      try setTrack(&next, trackName, track)
      return (
        next,
        OtaBootResolution(
          slot: nil,
          bundleId: nil,
          version: nil,
          rolledBack: false,
          rollbackReason: nil,
          nativeReset: nativeReset
        )
      )
    }

    if !isSlotValid(currentSlot) {
      let reason = rollbackInternal(&track, baseReason: "slot_invalid", isSlotValid: isSlotValid)
      let meta = track.activeMeta
      try setTrack(&next, trackName, track)
      return (
        next,
        OtaBootResolution(
          slot: track.activeSlot,
          bundleId: meta?.bundleId,
          version: meta?.version,
          rolledBack: true,
          rollbackReason: reason,
          nativeReset: nativeReset
        )
      )
    }

    if track.status == OtaConstants.statusVerified {
      let meta = track.activeMeta
      try setTrack(&next, trackName, track)
      return (
        next,
        OtaBootResolution(
          slot: currentSlot,
          bundleId: meta?.bundleId,
          version: meta?.version,
          rolledBack: false,
          rollbackReason: nil,
          nativeReset: nativeReset
        )
      )
    }

    if track.bootAttempts >= track.maxBootAttempts {
      let reason = rollbackInternal(&track, baseReason: "boot_failed", isSlotValid: isSlotValid)
      let meta = track.activeMeta
      try setTrack(&next, trackName, track)
      return (
        next,
        OtaBootResolution(
          slot: track.activeSlot,
          bundleId: meta?.bundleId,
          version: meta?.version,
          rolledBack: true,
          rollbackReason: reason,
          nativeReset: nativeReset
        )
      )
    }

    track.bootAttempts += 1
    let meta = track.activeMeta
    try setTrack(&next, trackName, track)
    return (
      next,
      OtaBootResolution(
        slot: currentSlot,
        bundleId: meta?.bundleId,
        version: meta?.version,
        rolledBack: false,
        rollbackReason: nil,
        nativeReset: nativeReset
      )
    )
  }

  public static func markFatalBootCrash(
    state: OtaPersistedState,
    trackName: String,
    reason: String
  ) throws -> OtaPersistedState {
    var next = state
    var track = try getTrack(next, trackName)
    if track.activeSlot != nil && track.status == OtaConstants.statusPending {
      track.bootAttempts = track.maxBootAttempts
      track.lastRollbackReason = reason
      try setTrack(&next, trackName, track)
    }
    return next
  }

  public static func applyInstall(
    state: OtaPersistedState,
    trackName: String,
    targetSlot: String,
    meta: OtaSlotMeta
  ) throws -> OtaPersistedState {
    guard targetSlot == OtaConstants.slotA || targetSlot == OtaConstants.slotB else {
      throw LumeOtaStateError.invalidSlot(targetSlot)
    }
    var next = state
    var track = try getTrack(next, trackName)

    let oldActive = track.activeSlot
    let oldStatus = track.status
    if let oldActive, oldActive != targetSlot, oldStatus == OtaConstants.statusVerified {
      track.previousSlot = oldActive
    } else if track.previousSlot == targetSlot {
      track.previousSlot = nil
    }

    track.slots[targetSlot] = meta
    track.activeSlot = targetSlot
    track.status = OtaConstants.statusPending
    track.bootAttempts = 0
    track.lastRollbackReason = nil
    track.failedBundleIds.removeAll { $0 == meta.bundleId }

    try setTrack(&next, trackName, track)
    return next
  }

  public static func confirmBoot(
    state: OtaPersistedState,
    trackName: String
  ) throws -> OtaPersistedState {
    var next = state
    var track = try getTrack(next, trackName)
    if track.activeSlot != nil {
      track.status = OtaConstants.statusVerified
      track.bootAttempts = 0
      try setTrack(&next, trackName, track)
    }
    return next
  }

  public static func rollback(
    state: OtaPersistedState,
    trackName: String,
    reason: String,
    isSlotValid: (String) -> Bool
  ) throws -> OtaPersistedState {
    var next = state
    var track = try getTrack(next, trackName)
    _ = rollbackInternal(&track, baseReason: reason, isSlotValid: isSlotValid)
    try setTrack(&next, trackName, track)
    return next
  }

  public static func clearTrack(
    state: OtaPersistedState,
    trackName: String,
    reason: String
  ) throws -> OtaPersistedState {
    var next = state
    var track = try getTrack(next, trackName)
    track.activeSlot = nil
    track.previousSlot = nil
    track.slots.removeAll()
    track.status = OtaConstants.statusEmbedded
    track.bootAttempts = 0
    track.lastRollbackReason = reason
    try setTrack(&next, trackName, track)
    return next
  }

  public static func clearFailedIds(
    state: OtaPersistedState,
    trackName: String
  ) throws -> OtaPersistedState {
    var next = state
    var track = try getTrack(next, trackName)
    track.failedBundleIds.removeAll()
    try setTrack(&next, trackName, track)
    return next
  }

  private static func getTrack(_ state: OtaPersistedState, _ trackName: String) throws -> OtaTrackState {
    switch trackName {
    case OtaConstants.trackRn: return state.rn
    case OtaConstants.trackEditor: return state.editor
    default: throw LumeOtaStateError.unknownTrack(trackName)
    }
  }

  private static func setTrack(_ state: inout OtaPersistedState, _ trackName: String, _ track: OtaTrackState) throws {
    switch trackName {
    case OtaConstants.trackRn: state.rn = track
    case OtaConstants.trackEditor: state.editor = track
    default: throw LumeOtaStateError.unknownTrack(trackName)
    }
  }

  private static func rollbackInternal(
    _ track: inout OtaTrackState,
    baseReason: String,
    isSlotValid: (String) -> Bool
  ) -> String {
    if let failedId = track.activeMeta?.bundleId, !failedId.isEmpty {
      recordFailedId(&track, bundleId: failedId)
    }

    if let prev = track.previousSlot, prev != track.activeSlot, isSlotValid(prev) {
      track.activeSlot = prev
      track.previousSlot = nil
      track.status = OtaConstants.statusVerified
      track.bootAttempts = 0
      track.lastRollbackReason = baseReason
      return baseReason
    } else {
      let finalReason = baseReason.hasSuffix("_to_embedded") ? baseReason : "\(baseReason)_to_embedded"
      track.activeSlot = nil
      track.previousSlot = nil
      track.status = OtaConstants.statusEmbedded
      track.bootAttempts = 0
      track.lastRollbackReason = finalReason
      return finalReason
    }
  }

  private static func recordFailedId(_ track: inout OtaTrackState, bundleId: String) {
    track.failedBundleIds.removeAll { $0 == bundleId }
    track.failedBundleIds.append(bundleId)
    while track.failedBundleIds.count > OtaConstants.maxFailedIds {
      track.failedBundleIds.removeFirst()
    }
  }
}
