package com.streetwriters.notesnook.ota

import android.os.Handler
import android.os.Looper
import com.facebook.react.ReactApplication
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableMap
import com.facebook.react.module.annotations.ReactModule
import com.jakewharton.processphoenix.ProcessPhoenix
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

@ReactModule(name = LumeOtaModule.NAME)
class LumeOtaModule(
    private val reactContext: ReactApplicationContext,
) : ReactContextBaseJavaModule(reactContext) {

    companion object {
        const val NAME = "LumeOta"
    }

    private val ioExecutor: ExecutorService = Executors.newSingleThreadExecutor()

    override fun getName(): String = NAME

    @ReactMethod
    fun getStatus(promise: Promise) {
        ioExecutor.execute {
            try {
                promise.resolve(snapshotToMap(LumeOtaManager.getStatus(reactContext.applicationContext)))
            } catch (e: Throwable) {
                promise.reject("OTA_STATUS_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    fun verifySignature(
        payloadUtf8: String,
        signatureBase64: String,
        keyId: String,
        promise: Promise,
    ) {
        ioExecutor.execute {
            try {
                val ok = LumeOtaManager.verifySignature(payloadUtf8, signatureBase64, keyId)
                promise.resolve(ok)
            } catch (e: Throwable) {
                promise.reject("OTA_VERIFY_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    fun installUpdate(params: ReadableMap, promise: Promise) {
        val req = try {
            OtaInstallRequest(
                track = params.getString("track") ?: throw IllegalArgumentException("Missing track"),
                bundleId = params.getString("bundleId") ?: throw IllegalArgumentException("Missing bundleId"),
                version = params.getString("version") ?: throw IllegalArgumentException("Missing version"),
                zipPath = params.getString("zipPath") ?: throw IllegalArgumentException("Missing zipPath"),
                expectedSha256 = params.getString("expectedSha256") ?: throw IllegalArgumentException("Missing expectedSha256"),
                expectedSize = params.getDouble("expectedSize").toLong(),
                signaturePayload = params.getString("signaturePayload") ?: throw IllegalArgumentException("Missing signaturePayload"),
                signatureBase64 = params.getString("signatureBase64") ?: throw IllegalArgumentException("Missing signatureBase64"),
                keyId = params.getString("keyId") ?: throw IllegalArgumentException("Missing keyId"),
                minNativeBuild = if (params.hasKey("minNativeBuild") && !params.isNull("minNativeBuild")) params.getDouble("minNativeBuild").toLong() else 0L,
                maxNativeBuild = if (params.hasKey("maxNativeBuild") && !params.isNull("maxNativeBuild")) params.getDouble("maxNativeBuild").toLong() else 0L,
                expectedHbcVersion = if (params.hasKey("expectedHbcVersion") && !params.isNull("expectedHbcVersion")) params.getInt("expectedHbcVersion") else 0,
                hydrateEmbeddedFonts = if (params.hasKey("hydrateEmbeddedFonts") && !params.isNull("hydrateEmbeddedFonts")) params.getBoolean("hydrateEmbeddedFonts") else false,
            )
        } catch (e: Throwable) {
            promise.reject("OTA_INVALID_PARAMS", e.message, e)
            return
        }

        ioExecutor.execute {
            try {
                val status = LumeOtaManager.installUpdate(reactContext.applicationContext, req)
                promise.resolve(snapshotToMap(status))
            } catch (e: Throwable) {
                promise.reject("OTA_INSTALL_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    fun confirmBoot(track: String, promise: Promise) {
        ioExecutor.execute {
            try {
                val status = LumeOtaManager.confirmBoot(reactContext.applicationContext, track)
                promise.resolve(snapshotToMap(status))
            } catch (e: Throwable) {
                promise.reject("OTA_CONFIRM_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    fun rollback(track: String, reason: String, promise: Promise) {
        ioExecutor.execute {
            try {
                val status = LumeOtaManager.rollback(reactContext.applicationContext, track, reason)
                promise.resolve(snapshotToMap(status))
            } catch (e: Throwable) {
                promise.reject("OTA_ROLLBACK_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    fun clearTrack(track: String, reason: String, promise: Promise) {
        ioExecutor.execute {
            try {
                val status = LumeOtaManager.clearTrack(reactContext.applicationContext, track, reason)
                promise.resolve(snapshotToMap(status))
            } catch (e: Throwable) {
                promise.reject("OTA_CLEAR_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    fun clearFailedIds(track: String, promise: Promise) {
        ioExecutor.execute {
            try {
                val status = LumeOtaManager.clearFailedIds(reactContext.applicationContext, track)
                promise.resolve(snapshotToMap(status))
            } catch (e: Throwable) {
                promise.reject("OTA_CLEAR_FAILED_IDS_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    fun setLastSeenRevision(revision: Double, promise: Promise) {
        ioExecutor.execute {
            try {
                LumeOtaManager.setLastSeenRevision(reactContext.applicationContext, revision.toLong())
                promise.resolve(null)
            } catch (e: Throwable) {
                promise.reject("OTA_REVISION_ERROR", e.message, e)
            }
        }
    }

    @ReactMethod
    fun reloadApp(mode: String, promise: Promise) {
        Handler(Looper.getMainLooper()).post {
            try {
                val appContext = reactContext.applicationContext
                if (mode == "host") {
                    val reactHost = (appContext as? ReactApplication)?.reactHost
                    if (reactHost != null) {
                        promise.resolve(null)
                        reactHost.reload("lume-ota")
                        return@post
                    }
                }
                promise.resolve(null)
                ProcessPhoenix.triggerRebirth(appContext)
            } catch (e: Throwable) {
                promise.reject("OTA_RELOAD_ERROR", e.message, e)
            }
        }
    }

    override fun invalidate() {
        super.invalidate()
        ioExecutor.shutdown()
    }

    private fun snapshotToMap(s: OtaStatusSnapshot): WritableMap {
        val map = Arguments.createMap()
        map.putString("platform", s.platform)
        map.putString("appVersion", s.appVersion)
        map.putDouble("versionCode", (s.versionCode.toLongOrNull() ?: s.baseBuild.toLong()).toDouble())
        map.putInt("baseBuild", s.baseBuild)
        map.putString("runtimeFingerprint", s.runtimeFingerprint)
        map.putInt("hermesBytecodeVersion", s.hermesBytecodeVersion)
        map.putString("rootDir", s.rootDir)
        map.putDouble("lastSeenRevision", s.lastSeenRevision.toDouble())
        map.putMap("rn", trackToMap(s.rn))
        map.putMap("editor", trackToMap(s.editor))
        return map
    }

    private fun trackToMap(t: OtaTrackSnapshot): WritableMap {
        val map = Arguments.createMap()
        putNullableString(map, "activeSlot", t.activeSlot)
        putNullableString(map, "activeBundleId", t.activeBundleId)
        putNullableString(map, "activeVersion", t.activeVersion)
        putNullableString(map, "activeDir", t.activeDir)
        putNullableString(map, "activeIndexUri", t.activeIndexUri)
        putNullableString(map, "readAccessDir", t.readAccessDir)
        putNullableString(map, "stagedSlot", t.stagedSlot)
        putNullableString(map, "stagedBundleId", t.stagedBundleId)
        putNullableString(map, "stagedVersion", t.stagedVersion)
        putNullableString(map, "previousSlot", t.previousSlot)
        map.putString("status", t.status)
        map.putInt("bootAttempts", t.bootAttempts)
        val failed = Arguments.createArray()
        for (id in t.failedBundleIds) {
            failed.pushString(id)
        }
        map.putArray("failedBundleIds", failed)
        putNullableString(map, "lastRollbackReason", t.lastRollbackReason)
        return map
    }

    private fun putNullableString(map: WritableMap, key: String, value: String?) {
        if (value == null) map.putNull(key) else map.putString(key, value)
    }
}
