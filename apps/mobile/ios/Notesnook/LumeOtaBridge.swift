import Foundation

@objc(LumeOta)
final class LumeOtaBridge: NSObject {
  private let queue = DispatchQueue(label: "cn.objchen.lume.ota", qos: .userInitiated)

  @objc static func requiresMainQueueSetup() -> Bool { false }

  @objc func getStatus(
    _ resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    queue.async {
      resolve(LumeOtaManager.shared.getStatusDict())
    }
  }

  @objc func verifySignature(
    _ payloadUtf8: String,
    signatureBase64: String,
    keyId: String,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    queue.async {
      let ok = LumeOtaManager.shared.verifySignature(
        payloadUtf8: payloadUtf8,
        signatureBase64: signatureBase64,
        keyId: keyId
      )
      resolve(ok)
    }
  }

  @objc func installUpdate(
    _ params: NSDictionary,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    guard let track = params["track"] as? String,
          let bundleId = params["bundleId"] as? String,
          let version = params["version"] as? String,
          let zipPath = params["zipPath"] as? String,
          let expectedSha256 = params["expectedSha256"] as? String,
          let expectedSize = (params["expectedSize"] as? NSNumber)?.int64Value,
          let signaturePayload = params["signaturePayload"] as? String,
          let signatureBase64 = params["signatureBase64"] as? String,
          let keyId = params["keyId"] as? String else {
      reject("OTA_INVALID_PARAMS", "Missing required installUpdate parameters", nil)
      return
    }

    let req = OtaInstallRequest(
      track: track,
      bundleId: bundleId,
      version: version,
      zipPath: zipPath,
      expectedSha256: expectedSha256,
      expectedSize: expectedSize,
      signaturePayload: signaturePayload,
      signatureBase64: signatureBase64,
      keyId: keyId,
      minNativeBuild: (params["minNativeBuild"] as? NSNumber)?.int64Value ?? 0,
      maxNativeBuild: (params["maxNativeBuild"] as? NSNumber)?.int64Value ?? 0,
      expectedHbcVersion: (params["expectedHbcVersion"] as? NSNumber)?.intValue ?? 0,
      hydrateEmbeddedFonts: (params["hydrateEmbeddedFonts"] as? NSNumber)?.boolValue ?? false
    )

    queue.async {
      do {
        let status = try LumeOtaManager.shared.installUpdate(req)
        resolve(status)
      } catch {
        reject("OTA_INSTALL_ERROR", error.localizedDescription, error)
      }
    }
  }

  @objc func confirmBoot(
    _ track: String,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    queue.async {
      do {
        resolve(try LumeOtaManager.shared.confirmBoot(track: track))
      } catch {
        reject("OTA_CONFIRM_ERROR", error.localizedDescription, error)
      }
    }
  }

  @objc func rollback(
    _ track: String,
    reason: String,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    queue.async {
      do {
        resolve(try LumeOtaManager.shared.rollback(track: track, reason: reason))
      } catch {
        reject("OTA_ROLLBACK_ERROR", error.localizedDescription, error)
      }
    }
  }

  @objc func clearTrack(
    _ track: String,
    reason: String,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    queue.async {
      do {
        resolve(try LumeOtaManager.shared.clearTrack(track: track, reason: reason))
      } catch {
        reject("OTA_CLEAR_ERROR", error.localizedDescription, error)
      }
    }
  }

  @objc func clearFailedIds(
    _ track: String,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    queue.async {
      do {
        resolve(try LumeOtaManager.shared.clearFailedIds(track: track))
      } catch {
        reject("OTA_CLEAR_FAILED_IDS_ERROR", error.localizedDescription, error)
      }
    }
  }

  @objc func setLastSeenRevision(
    _ revision: NSNumber,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    queue.async {
      LumeOtaManager.shared.setLastSeenRevision(revision.int64Value)
      resolve(nil)
    }
  }

  @objc func reloadApp(
    _ mode: String,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    DispatchQueue.main.async {
      resolve(nil)
      RCTTriggerReloadCommandListeners("lume-ota:\(mode)")
    }
  }
}
