import Foundation
import XCTest
@testable import Notesnook

final class LumeOtaStateTests: XCTestCase {
  private let identityV1 = OtaNativeIdentity(
    versionCode: "2201",
    versionName: "3.4.16",
    baseBuild: 2201,
    fingerprint: "rn82-hbc96-v1"
  )

  private let identityV2 = OtaNativeIdentity(
    versionCode: "2202",
    versionName: "3.4.17",
    baseBuild: 2202,
    fingerprint: "rn82-hbc96-v1"
  )

  // Golden vector signed with Node 20 `node:crypto` Ed25519 (RFC 8032 test vector 1 seed)
  private let testPubKeyBase64 = "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo="
  private let testSigBase64 = "gDUM2JZNUUtqf0ZVjlqWA3wMNGZZzxRw8SRMey641pXr1SpDiuAQziBkmu+BcbIQeqZrhP4sDzURVTI0KfI/DA=="
  private let testPayload = [
    "lume-ota-bundle-v1",
    "scope=android",
    "kind=rnBundle",
    "id=rn-20260410-1",
    "sha256=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    "size=123456",
    "minNativeBuild=3127",
    "maxNativeBuild=",
    "hermesBytecodeVersion=96"
  ].joined(separator: "\n")

  func testDualSlotInstallAndConfirm() throws {
    var state = LumeOtaStateMachine.freshState(identity: identityV1)
    XCTAssertEqual(LumeOtaStateMachine.nextTargetSlot(for: state.rn), OtaConstants.slotA)

    state = try LumeOtaStateMachine.applyInstall(
      state: state,
      trackName: OtaConstants.trackRn,
      targetSlot: OtaConstants.slotA,
      meta: OtaSlotMeta(bundleId: "rn-1", version: "3.4.16+ota.1", sha256: String(repeating: "a", count: 64), installedAt: 1000)
    )
    XCTAssertEqual(state.rn.activeSlot, OtaConstants.slotA)
    XCTAssertEqual(state.rn.stagedSlot, OtaConstants.slotA)
    XCTAssertEqual(state.rn.status, OtaConstants.statusPending)

    let (booted1, res1) = try LumeOtaStateMachine.resolveBoot(
      state: state,
      trackName: OtaConstants.trackRn,
      nativeReset: false,
      isSlotValid: { _ in true }
    )
    XCTAssertEqual(res1.slot, OtaConstants.slotA)
    XCTAssertFalse(res1.rolledBack)
    XCTAssertEqual(booted1.rn.bootAttempts, 1)

    state = try LumeOtaStateMachine.confirmBoot(state: booted1, trackName: OtaConstants.trackRn)
    XCTAssertEqual(state.rn.status, OtaConstants.statusVerified)
    XCTAssertEqual(state.rn.bootAttempts, 0)
    XCTAssertNil(state.rn.stagedSlot)

    XCTAssertEqual(LumeOtaStateMachine.nextTargetSlot(for: state.rn), OtaConstants.slotB)
    state = try LumeOtaStateMachine.applyInstall(
      state: state,
      trackName: OtaConstants.trackRn,
      targetSlot: OtaConstants.slotB,
      meta: OtaSlotMeta(bundleId: "rn-2", version: "3.4.16+ota.2", sha256: String(repeating: "b", count: 64), installedAt: 2000)
    )
    XCTAssertEqual(state.rn.activeSlot, OtaConstants.slotB)
    XCTAssertEqual(state.rn.previousSlot, OtaConstants.slotA)
  }

  func testCrashLoopAutoRollbacksToPreviousVerifiedSlot() throws {
    var state = LumeOtaStateMachine.freshState(identity: identityV1)
    state = try LumeOtaStateMachine.applyInstall(
      state: state,
      trackName: OtaConstants.trackRn,
      targetSlot: OtaConstants.slotA,
      meta: OtaSlotMeta(bundleId: "rn-good", version: "3.4.16+ota.1", sha256: String(repeating: "a", count: 64), installedAt: 1000)
    )
    state = try LumeOtaStateMachine.confirmBoot(state: state, trackName: OtaConstants.trackRn)

    state = try LumeOtaStateMachine.applyInstall(
      state: state,
      trackName: OtaConstants.trackRn,
      targetSlot: OtaConstants.slotB,
      meta: OtaSlotMeta(bundleId: "rn-bad", version: "3.4.16+ota.2", sha256: String(repeating: "b", count: 64), installedAt: 2000)
    )

    let (after1, res1) = try LumeOtaStateMachine.resolveBoot(state: state, trackName: OtaConstants.trackRn, nativeReset: false, isSlotValid: { _ in true })
    XCTAssertEqual(res1.slot, OtaConstants.slotB)
    XCTAssertEqual(after1.rn.bootAttempts, 1)

    let (after2, res2) = try LumeOtaStateMachine.resolveBoot(state: after1, trackName: OtaConstants.trackRn, nativeReset: false, isSlotValid: { _ in true })
    XCTAssertEqual(res2.slot, OtaConstants.slotB)
    XCTAssertEqual(after2.rn.bootAttempts, 2)

    let (after3, res3) = try LumeOtaStateMachine.resolveBoot(state: after2, trackName: OtaConstants.trackRn, nativeReset: false, isSlotValid: { _ in true })
    XCTAssertTrue(res3.rolledBack)
    XCTAssertEqual(res3.slot, OtaConstants.slotA)
    XCTAssertEqual(res3.bundleId, "rn-good")
    XCTAssertEqual(after3.rn.status, OtaConstants.statusVerified)
    XCTAssertTrue(after3.rn.failedBundleIds.contains("rn-bad"))
  }

  func testFatalBootCrashTripsImmediateRollback() throws {
    var state = LumeOtaStateMachine.freshState(identity: identityV1)
    state = try LumeOtaStateMachine.applyInstall(
      state: state,
      trackName: OtaConstants.trackRn,
      targetSlot: OtaConstants.slotA,
      meta: OtaSlotMeta(bundleId: "rn-crash", version: "3.4.16+ota.1", sha256: String(repeating: "a", count: 64), installedAt: 1000)
    )
    let (after1, _) = try LumeOtaStateMachine.resolveBoot(state: state, trackName: OtaConstants.trackRn, nativeReset: false, isSlotValid: { _ in true })
    let tripped = try LumeOtaStateMachine.markFatalBootCrash(state: after1, trackName: OtaConstants.trackRn, reason: "fatal_boot_exception")
    let (recovered, res) = try LumeOtaStateMachine.resolveBoot(state: tripped, trackName: OtaConstants.trackRn, nativeReset: false, isSlotValid: { _ in true })
    XCTAssertTrue(res.rolledBack)
    XCTAssertNil(res.slot)
    XCTAssertEqual(res.rollbackReason, "boot_failed_to_embedded")
    XCTAssertEqual(recovered.rn.status, OtaConstants.statusEmbedded)
    XCTAssertEqual(recovered.rn.failedBundleIds, ["rn-crash"])
  }

  func testNativeUpgradeResetsState() throws {
    var state = LumeOtaStateMachine.freshState(identity: identityV1)
    state = try LumeOtaStateMachine.applyInstall(
      state: state,
      trackName: OtaConstants.trackRn,
      targetSlot: OtaConstants.slotA,
      meta: OtaSlotMeta(bundleId: "rn-1", version: "3.4.16+ota.1", sha256: String(repeating: "a", count: 64), installedAt: 1000)
    )
    let (_, didResetSame) = LumeOtaStateMachine.normalizeForNativeIdentity(existing: state, identity: identityV1)
    XCTAssertFalse(didResetSame)

    let (upgraded, didResetUpgraded) = LumeOtaStateMachine.normalizeForNativeIdentity(existing: state, identity: identityV2)
    XCTAssertTrue(didResetUpgraded)
    XCTAssertNil(upgraded.rn.activeSlot)
    XCTAssertEqual(upgraded.rn.status, OtaConstants.statusEmbedded)

    XCTAssertEqual(identityV1.numericBuildNumber, 2201)
    XCTAssertTrue(LumeOtaStateMachine.isNativeBuildCompatible(identity: identityV1, minNativeBuild: 2201, maxNativeBuild: 0))
    XCTAssertFalse(LumeOtaStateMachine.isNativeBuildCompatible(identity: identityV1, minNativeBuild: 2202, maxNativeBuild: 0))
    XCTAssertFalse(LumeOtaStateMachine.isNativeBuildCompatible(identity: identityV1, minNativeBuild: 0, maxNativeBuild: 2200))
  }

  // Real k1 golden vectors from @deploy-infra (#17)
  private let k1PubKeyBase64 = "RPRUOuVGDtnHEAIV8KoFkTgWGfDUx9769GQlFbI7mn8="
  private let k1BundleSigBase64 = "iS9e5KbkVBp6XHC/cwkvpoLcmbjpQUw0re4Re0P1G+RwgIZ5F1+5ZocqNHV5nkfCwhKYH/C+a+z1jd4ABqS5AA=="
  private let k1BundlePayload = [
    "lume-ota-bundle-v1",
    "scope=android",
    "kind=rnBundle",
    "id=android-rn-3.4.16-ota.1",
    "sha256=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "size=123456",
    "minNativeBuild=3148858",
    "maxNativeBuild=",
    "hermesBytecodeVersion=96"
  ].joined(separator: "\n")
  private let k1ManifestSigBase64 = "Gww4rMjt9vhWzoYYKrJMilGgAhlZYzR5SMGdfbdx3tzx0GiLOAAn8u5GZ9FfbMDyEg3amaZ6ptrxxlcqUwK8BQ=="
  private let k1ManifestPayload =
    "lume-ota-manifest-v1\n{\"channel\":\"stable\",\"disabledIds\":[],\"platforms\":{},\"publishedAt\":\"2026-12-10T12:00:00Z\",\"revision\":1}"

  func testEd25519GoldenVectorAndHbcHeader() {
    XCTAssertTrue(LumeOtaCrypto.verifyEd25519(payloadUtf8: testPayload, signatureBase64: testSigBase64, publicKeyBase64: testPubKeyBase64))
    XCTAssertTrue(LumeOtaCrypto.verifyEd25519(payloadUtf8: k1BundlePayload, signatureBase64: k1BundleSigBase64, publicKeyBase64: k1PubKeyBase64))
    XCTAssertTrue(LumeOtaCrypto.verifyEd25519(payloadUtf8: k1ManifestPayload, signatureBase64: k1ManifestSigBase64, publicKeyBase64: k1PubKeyBase64))
    XCTAssertFalse(LumeOtaCrypto.verifyEd25519(payloadUtf8: testPayload + "\n", signatureBase64: testSigBase64, publicKeyBase64: testPubKeyBase64))
    XCTAssertFalse(LumeOtaCrypto.verifyEd25519(payloadUtf8: testPayload, signatureBase64: testSigBase64, publicKeyBase64: k1PubKeyBase64))

    XCTAssertEqual(
      LumeOtaCrypto.sha256Data(Data()),
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    )

    let hbc96 = Data([0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f, 96, 0, 0, 0, 1, 2])
    XCTAssertEqual(LumeOtaCrypto.readHermesBytecodeVersion(data: hbc96), 96)
    let hbc95 = Data([0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f, 95, 0, 0, 0, 1, 2])
    XCTAssertEqual(LumeOtaCrypto.readHermesBytecodeVersion(data: hbc95), 95)
    XCTAssertNil(LumeOtaCrypto.readHermesBytecodeVersion(data: Data("console.log(1);".utf8)))
  }

  func testZipExtractionAndSecurityGuards() throws {
    let tmpDir = FileManager.default.temporaryDirectory.appendingPathComponent("lume-ota-test-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tmpDir) }

    // Valid stored zip
    let okZip = tmpDir.appendingPathComponent("ok.zip")
    try buildSingleEntryZip(name: "main.jsbundle", payload: Data("bundle-ok".utf8), unixMode: 0o100644).write(to: okZip)
    let outDir = tmpDir.appendingPathComponent("out", isDirectory: true)
    let count = try LumeOtaZip.extractSafely(zipURL: okZip, to: outDir)
    XCTAssertEqual(count, 1)
    XCTAssertEqual(try Data(contentsOf: outDir.appendingPathComponent("main.jsbundle")), Data("bundle-ok".utf8))

    // Symlink must be rejected
    let symZip = tmpDir.appendingPathComponent("sym.zip")
    try buildSingleEntryZip(name: "link.txt", payload: Data("/etc/passwd".utf8), unixMode: 0o120777).write(to: symZip)
    XCTAssertThrowsError(try LumeOtaZip.extractSafely(zipURL: symZip, to: tmpDir.appendingPathComponent("out-sym", isDirectory: true)))

    // Path traversal must be rejected
    let badZip = tmpDir.appendingPathComponent("bad.zip")
    try buildSingleEntryZip(name: "../evil.txt", payload: Data("x".utf8), unixMode: 0o100644).write(to: badZip)
    XCTAssertThrowsError(try LumeOtaZip.extractSafely(zipURL: badZip, to: tmpDir.appendingPathComponent("out-bad", isDirectory: true)))
  }

  private func buildSingleEntryZip(name: String, payload: Data, unixMode: UInt32) -> Data {
    let nameData = Data(name.utf8)
    let crc = LumeOtaZip.crc32(payload)
    var out = Data()

    func appendU16(_ v: UInt16) {
      var le = v.littleEndian
      withUnsafeBytes(of: &le) { out.append(contentsOf: $0) }
    }
    func appendU32(_ v: UInt32) {
      var le = v.littleEndian
      withUnsafeBytes(of: &le) { out.append(contentsOf: $0) }
    }

    // Local file header
    appendU32(0x04034b50)
    appendU16(20)
    appendU16(0)
    appendU16(0) // stored
    appendU16(0)
    appendU16(0)
    appendU32(crc)
    appendU32(UInt32(payload.count))
    appendU32(UInt32(payload.count))
    appendU16(UInt16(nameData.count))
    appendU16(0)
    out.append(nameData)
    out.append(payload)

    let cdOffset = UInt32(out.count)
    // Central directory header
    appendU32(0x02014b50)
    appendU16((3 << 8) | 20)
    appendU16(20)
    appendU16(0)
    appendU16(0)
    appendU16(0)
    appendU16(0)
    appendU32(crc)
    appendU32(UInt32(payload.count))
    appendU32(UInt32(payload.count))
    appendU16(UInt16(nameData.count))
    appendU16(0)
    appendU16(0)
    appendU16(0)
    appendU16(0)
    appendU32(unixMode << 16)
    appendU32(0)
    out.append(nameData)

    let cdSize = UInt32(out.count) - cdOffset
    // EOCD
    appendU32(0x06054b50)
    appendU16(0)
    appendU16(0)
    appendU16(1)
    appendU16(1)
    appendU32(cdSize)
    appendU32(cdOffset)
    appendU16(0)

    return out
  }
}
