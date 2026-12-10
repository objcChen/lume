package com.streetwriters.notesnook.ota

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.system.Os
import android.util.Log
import com.facebook.react.bridge.JSBundleLoader
import com.streetwriters.notesnook.BuildConfig
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.nio.charset.StandardCharsets
import java.util.UUID

data class OtaInstallRequest(
    val track: String,
    val bundleId: String,
    val version: String,
    val zipPath: String,
    val expectedSha256: String,
    val expectedSize: Long,
    val signaturePayload: String,
    val signatureBase64: String,
    val keyId: String,
    val minNativeBuild: Long,
    val maxNativeBuild: Long,
    val expectedHbcVersion: Int,
    val hydrateEmbeddedFonts: Boolean,
)

data class OtaTrackSnapshot(
    val activeSlot: String?,
    val activeBundleId: String?,
    val activeVersion: String?,
    val activeDir: String?,
    val activeIndexUri: String?,
    val readAccessDir: String?,
    val stagedSlot: String?,
    val stagedBundleId: String?,
    val stagedVersion: String?,
    val previousSlot: String?,
    val status: String,
    val bootAttempts: Int,
    val failedBundleIds: List<String>,
    val lastRollbackReason: String?,
)

data class OtaStatusSnapshot(
    val platform: String,
    val appVersion: String,
    val versionCode: String,
    val baseBuild: Int,
    val runtimeFingerprint: String,
    val hermesBytecodeVersion: Int,
    val rootDir: String,
    val lastSeenRevision: Long,
    val rn: OtaTrackSnapshot,
    val editor: OtaTrackSnapshot,
)

object LumeOtaManager {
    private const val TAG = "LumeOta"
    private const val ROOT_DIR_NAME = "lume-ota"
    private const val STATE_FILE_NAME = "state.json"
    private const val STAGING_DIR_NAME = "staging"
    private const val RN_BUNDLE_FILENAME = "index.android.bundle"
    private const val EDITOR_INDEX_FILENAME = "index.html"

    private val lock = Any()

    @Volatile
    private var cachedEmbeddedHbcVersion: Int? = null

    private val publicKeys: Map<String, String> by lazy {
        LumeOtaCrypto.parsePublicKeysJson(BuildConfig.LUME_OTA_PUBLIC_KEYS_JSON)
    }

    fun getRootDir(context: Context): File = File(context.filesDir, ROOT_DIR_NAME)

    fun getSlotDir(context: Context, track: String, slot: String): File =
        File(File(getRootDir(context), track), "slot-$slot")

    fun getNativeIdentity(context: Context): OtaNativeIdentity {
        val pm = context.packageManager
        val pkgName = context.packageName
        val info = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getPackageInfo(pkgName, PackageManager.PackageInfoFlags.of(0))
        } else {
            @Suppress("DEPRECATION")
            pm.getPackageInfo(pkgName, 0)
        }
        val versionCode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            info.longVersionCode.toString()
        } else {
            @Suppress("DEPRECATION")
            info.versionCode.toString()
        }
        val versionName = info.versionName ?: BuildConfig.VERSION_NAME
        return OtaNativeIdentity(
            versionCode = versionCode,
            versionName = versionName,
            baseBuild = BuildConfig.LUME_BASE_VERSION_CODE,
            fingerprint = BuildConfig.LUME_RUNTIME_FINGERPRINT,
        )
    }

    fun getEmbeddedHermesBytecodeVersion(context: Context): Int {
        cachedEmbeddedHbcVersion?.let { return it }
        val detected = try {
            context.assets.open(RN_BUNDLE_FILENAME).use { stream ->
                LumeOtaCrypto.readHermesBytecodeVersion(stream) ?: 0
            }
        } catch (_: Exception) {
            0
        }
        cachedEmbeddedHbcVersion = detected
        return detected
    }

    /**
     * Resolves the JSBundleLoader for ReactHost startup and reload.
     * In DEBUG builds, always falls back to the default asset/Metro loader so local dev is unaffected.
     */
    fun createBundleLoader(context: Context): JSBundleLoader {
        val otaBundleFile = resolveRnBundleForBoot(context)
        return if (otaBundleFile != null) {
            val absPath = otaBundleFile.absolutePath
            Log.i(TAG, "Loading OTA RN bundle from $absPath")
            JSBundleLoader.createFileLoader(absPath, "file://$absPath", false)
        } else {
            JSBundleLoader.createAssetLoader(context, "assets://$RN_BUNDLE_FILENAME", true)
        }
    }

    fun resolveRnBundleForBoot(context: Context): File? {
        if (BuildConfig.DEBUG) {
            return null
        }
        synchronized(lock) {
            val (state, nativeReset) = loadNormalizedStateLocked(context)
            val embeddedHbc = getEmbeddedHermesBytecodeVersion(context)
            val (nextState, resolution) = LumeOtaStateMachine.resolveBoot(
                state = state,
                trackName = OtaConstants.TRACK_RN,
                nativeReset = nativeReset,
                isSlotValid = { slot -> isRnSlotValid(context, slot, embeddedHbc) },
            )
            saveStateAtomicLocked(context, nextState)
            if (resolution.rolledBack) {
                Log.w(TAG, "OTA RN boot rolled back: reason=${resolution.rollbackReason}, target=${resolution.slot ?: "embedded"}")
            }
            val slot = resolution.slot ?: return null
            val bundleFile = File(getSlotDir(context, OtaConstants.TRACK_RN, slot), RN_BUNDLE_FILENAME)
            return if (bundleFile.isFile && bundleFile.length() > 0L) bundleFile else null
        }
    }

    fun recordFatalBootException(context: Context, error: Throwable) {
        if (BuildConfig.DEBUG) return
        synchronized(lock) {
            try {
                val (state, _) = loadNormalizedStateLocked(context)
                if (state.rn.status == OtaConstants.STATUS_PENDING && state.rn.activeSlot != null) {
                    val reason = "fatal_boot_exception:${error.javaClass.simpleName}"
                    val next = LumeOtaStateMachine.markFatalBootCrash(state, OtaConstants.TRACK_RN, reason)
                    saveStateAtomicLocked(context, next)
                    Log.e(TAG, "Marked pending RN OTA as failed after fatal boot exception: $reason", error)
                }
            } catch (e: Exception) {
                Log.e(TAG, "Failed to record fatal OTA boot exception", e)
            }
        }
    }

    fun verifySignature(payloadUtf8: String, signatureBase64: String, keyId: String): Boolean {
        val pubKey = publicKeys[keyId] ?: return false
        return LumeOtaCrypto.verifyEd25519(payloadUtf8, signatureBase64, pubKey)
    }

    fun getStatus(context: Context): OtaStatusSnapshot {
        synchronized(lock) {
            val (state, didReset) = loadNormalizedStateLocked(context)
            if (didReset) {
                saveStateAtomicLocked(context, state)
            }
            return buildStatusSnapshot(context, state)
        }
    }

    fun installUpdate(context: Context, req: OtaInstallRequest): OtaStatusSnapshot {
        require(req.track == OtaConstants.TRACK_RN || req.track == OtaConstants.TRACK_EDITOR) {
            "Unsupported OTA track: ${req.track}"
        }
        require(req.bundleId.isNotBlank()) { "bundleId must not be blank" }
        require(req.version.isNotBlank()) { "version must not be blank" }
        require(req.expectedSize > 0L) { "expectedSize must be positive" }

        val zipFile = File(req.zipPath)
        try {
            val identity = getNativeIdentity(context)
            val installedBuild = identity.numericBuildNumber()
            if (req.minNativeBuild > 0L && installedBuild < req.minNativeBuild) {
                throw IllegalStateException("Native versionCode $installedBuild < minNativeBuild ${req.minNativeBuild}")
            }
            if (req.maxNativeBuild > 0L && installedBuild > req.maxNativeBuild) {
                throw IllegalStateException("Native versionCode $installedBuild > maxNativeBuild ${req.maxNativeBuild}")
            }

            if (!zipFile.isFile) {
                throw IOException("Downloaded OTA zip does not exist: ${zipFile.absolutePath}")
            }
            val actualSize = zipFile.length()
            if (actualSize != req.expectedSize) {
                throw SecurityException("OTA zip size mismatch: expected ${req.expectedSize}, got $actualSize")
            }

            val actualSha256 = LumeOtaCrypto.sha256File(zipFile)
            if (!actualSha256.equals(req.expectedSha256.trim(), ignoreCase = true)) {
                throw SecurityException("OTA zip SHA-256 mismatch")
            }

            if (!verifySignature(req.signaturePayload, req.signatureBase64, req.keyId)) {
                throw SecurityException("OTA bundle Ed25519 signature verification failed (keyId=${req.keyId})")
            }

            val embeddedHbc = getEmbeddedHermesBytecodeVersion(context)
            if (req.track == OtaConstants.TRACK_RN && req.expectedHbcVersion > 0 && embeddedHbc > 0 && req.expectedHbcVersion != embeddedHbc) {
                throw IllegalStateException("Hermes bytecode version mismatch: manifest=${req.expectedHbcVersion}, embedded=$embeddedHbc")
            }

            synchronized(lock) {
                val (state, _) = loadNormalizedStateLocked(context)
                val stagingRoot = File(getRootDir(context), STAGING_DIR_NAME)
                deleteRecursively(stagingRoot)
                val stagingDir = File(stagingRoot, UUID.randomUUID().toString())

                try {
                    LumeOtaZip.extractSafely(zipFile, stagingDir)

                    if (req.track == OtaConstants.TRACK_RN) {
                        val bundleFile = File(stagingDir, RN_BUNDLE_FILENAME)
                        if (!bundleFile.isFile || bundleFile.length() <= 0L) {
                            throw IOException("RN OTA zip missing $RN_BUNDLE_FILENAME")
                        }
                        val bundleHbc = LumeOtaCrypto.readHermesBytecodeVersion(bundleFile)
                        if (bundleHbc != null && embeddedHbc > 0 && bundleHbc != embeddedHbc) {
                            throw IllegalStateException("Extracted HBC version $bundleHbc != embedded $embeddedHbc")
                        }
                    } else {
                        val indexFile = File(stagingDir, EDITOR_INDEX_FILENAME)
                        if (!indexFile.isFile || indexFile.length() <= 0L) {
                            throw IOException("Editor OTA zip missing $EDITOR_INDEX_FILENAME")
                        }
                        if (req.hydrateEmbeddedFonts) {
                            hydrateEditorFontsLocked(context, identity, stagingDir)
                        }
                    }

                    val targetSlot = LumeOtaStateMachine.nextTargetSlot(state.trackState(req.track))
                    val targetDir = getSlotDir(context, req.track, targetSlot)
                    targetDir.parentFile?.mkdirs()
                    deleteRecursively(targetDir)

                    if (!stagingDir.renameTo(targetDir)) {
                        throw IOException("Failed to atomically move staged slot to ${targetDir.absolutePath}")
                    }

                    val meta = OtaSlotMeta(
                        bundleId = req.bundleId,
                        version = req.version,
                        sha256 = actualSha256,
                        installedAt = System.currentTimeMillis(),
                    )
                    val nextState = LumeOtaStateMachine.applyInstall(state, req.track, targetSlot, meta)
                    saveStateAtomicLocked(context, nextState)
                    return buildStatusSnapshot(context, nextState)
                } finally {
                    deleteRecursively(stagingRoot)
                }
            }
        } finally {
            // Always clean up temporary downloaded zip file
            runCatching { if (zipFile.exists()) zipFile.delete() }
        }
    }

    fun confirmBoot(context: Context, track: String): OtaStatusSnapshot {
        synchronized(lock) {
            val (state, _) = loadNormalizedStateLocked(context)
            val next = LumeOtaStateMachine.confirmBoot(state, track)
            saveStateAtomicLocked(context, next)
            return buildStatusSnapshot(context, next)
        }
    }

    fun rollback(context: Context, track: String, reason: String): OtaStatusSnapshot {
        synchronized(lock) {
            val (state, _) = loadNormalizedStateLocked(context)
            val embeddedHbc = getEmbeddedHermesBytecodeVersion(context)
            val next = LumeOtaStateMachine.rollback(state, track, reason) { slot ->
                if (track == OtaConstants.TRACK_RN) isRnSlotValid(context, slot, embeddedHbc)
                else isEditorSlotValid(context, slot)
            }
            saveStateAtomicLocked(context, next)
            return buildStatusSnapshot(context, next)
        }
    }

    fun clearTrack(context: Context, track: String, reason: String): OtaStatusSnapshot {
        synchronized(lock) {
            val (state, _) = loadNormalizedStateLocked(context)
            val next = LumeOtaStateMachine.clearTrack(state, track, reason)
            deleteRecursively(getSlotDir(context, track, OtaConstants.SLOT_A))
            deleteRecursively(getSlotDir(context, track, OtaConstants.SLOT_B))
            saveStateAtomicLocked(context, next)
            return buildStatusSnapshot(context, next)
        }
    }

    fun clearFailedIds(context: Context, track: String): OtaStatusSnapshot {
        synchronized(lock) {
            val (state, _) = loadNormalizedStateLocked(context)
            val next = LumeOtaStateMachine.clearFailedIds(state, track)
            saveStateAtomicLocked(context, next)
            return buildStatusSnapshot(context, next)
        }
    }

    fun setLastSeenRevision(context: Context, revision: Long) {
        synchronized(lock) {
            val (state, _) = loadNormalizedStateLocked(context)
            if (revision > state.lastSeenRevision) {
                val next = state.deepCopy()
                next.lastSeenRevision = revision
                saveStateAtomicLocked(context, next)
            }
        }
    }

    private fun isRnSlotValid(context: Context, slot: String, embeddedHbc: Int): Boolean {
        val bundleFile = File(getSlotDir(context, OtaConstants.TRACK_RN, slot), RN_BUNDLE_FILENAME)
        if (!bundleFile.isFile || bundleFile.length() <= 0L) return false
        val hbc = LumeOtaCrypto.readHermesBytecodeVersion(bundleFile)
        if (hbc != null && embeddedHbc > 0 && hbc != embeddedHbc) return false
        return true
    }

    private fun isEditorSlotValid(context: Context, slot: String): Boolean {
        val indexFile = File(getSlotDir(context, OtaConstants.TRACK_EDITOR, slot), EDITOR_INDEX_FILENAME)
        return indexFile.isFile && indexFile.length() > 0L
    }

    /**
     * Hydrates embedded `assets/fonts/` and `assets/static/media/` into `editor/shared/{fonts,media}`
     * once per native build, then hardlinks (fallback: copies) missing files into the staged editor
     * slot without overwriting any file already provided by the OTA zip.
     */
    private fun hydrateEditorFontsLocked(
        context: Context,
        identity: OtaNativeIdentity,
        stagingDir: File,
    ) {
        val sharedRoot = File(File(getRootDir(context), OtaConstants.TRACK_EDITOR), "shared")
        val sharedFonts = File(sharedRoot, "fonts")
        val sharedMedia = File(sharedRoot, "media")
        val marker = File(sharedRoot, ".hydrated-${identity.versionCode}-${identity.fingerprint}")

        if (!marker.isFile) {
            deleteRecursively(sharedRoot)
            sharedFonts.mkdirs()
            sharedMedia.mkdirs()
            copyAssetDir(context, "fonts", sharedFonts)
            copyAssetDir(context, "static/media", sharedMedia)
            marker.writeText("ok", StandardCharsets.UTF_8)
        }

        linkOrCopyMissingFiles(sharedFonts, File(stagingDir, "fonts"))
        linkOrCopyMissingFiles(sharedMedia, File(stagingDir, "static/media"))
    }

    private fun copyAssetDir(context: Context, assetPath: String, destDir: File) {
        val entries = try {
            context.assets.list(assetPath) ?: return
        } catch (_: Exception) {
            return
        }
        destDir.mkdirs()
        val buffer = ByteArray(32 * 1024)
        for (name in entries) {
            if (name.isBlank()) continue
            val childAsset = "$assetPath/$name"
            val subEntries = try {
                context.assets.list(childAsset)
            } catch (_: Exception) {
                null
            }
            if (subEntries != null && subEntries.isNotEmpty()) {
                copyAssetDir(context, childAsset, File(destDir, name))
            } else {
                val outFile = File(destDir, name)
                try {
                    context.assets.open(childAsset).use { input ->
                        FileOutputStream(outFile).use { output ->
                            while (true) {
                                val read = input.read(buffer)
                                if (read <= 0) break
                                output.write(buffer, 0, read)
                            }
                        }
                    }
                } catch (e: Exception) {
                    Log.w(TAG, "Skipping non-file asset $childAsset: ${e.message}")
                }
            }
        }
    }

    private fun linkOrCopyMissingFiles(sourceDir: File, destDir: File) {
        val children = sourceDir.listFiles() ?: return
        destDir.mkdirs()
        for (src in children) {
            val dst = File(destDir, src.name)
            if (src.isDirectory) {
                linkOrCopyMissingFiles(src, dst)
            } else if (!dst.exists()) {
                try {
                    Os.link(src.absolutePath, dst.absolutePath)
                } catch (_: Throwable) {
                    src.copyTo(dst, overwrite = false)
                }
            }
        }
    }

    private fun loadNormalizedStateLocked(context: Context): Pair<OtaPersistedState, Boolean> {
        val identity = getNativeIdentity(context)
        val rootDir = getRootDir(context)
        val stateFile = File(rootDir, STATE_FILE_NAME)
        val raw = if (stateFile.isFile) runCatching { stateFile.readText(StandardCharsets.UTF_8) }.getOrNull() else null
        val parsed = LumeOtaStateMachine.parseState(raw)
        val (normalized, didReset) = LumeOtaStateMachine.normalizeForNativeIdentity(parsed, identity)
        if (didReset) {
            wipeAllSlotsLocked(context)
        }
        return normalized to didReset
    }

    private fun wipeAllSlotsLocked(context: Context) {
        val rootDir = getRootDir(context)
        deleteRecursively(File(rootDir, OtaConstants.TRACK_RN))
        deleteRecursively(File(rootDir, OtaConstants.TRACK_EDITOR))
        deleteRecursively(File(rootDir, STAGING_DIR_NAME))
    }

    private fun saveStateAtomicLocked(context: Context, state: OtaPersistedState) {
        val rootDir = getRootDir(context)
        if (!rootDir.exists()) {
            rootDir.mkdirs()
        }
        val stateFile = File(rootDir, STATE_FILE_NAME)
        val tmpFile = File(rootDir, "$STATE_FILE_NAME.tmp")
        val bytes = LumeOtaStateMachine.serializeState(state).toByteArray(StandardCharsets.UTF_8)
        FileOutputStream(tmpFile).use { fos ->
            fos.write(bytes)
            fos.flush()
            fos.fd.sync()
        }
        if (!tmpFile.renameTo(stateFile)) {
            tmpFile.copyTo(stateFile, overwrite = true)
            tmpFile.delete()
        }
    }

    private fun buildStatusSnapshot(context: Context, state: OtaPersistedState): OtaStatusSnapshot {
        val identity = getNativeIdentity(context)
        return OtaStatusSnapshot(
            platform = "android",
            appVersion = identity.versionName,
            versionCode = identity.versionCode,
            baseBuild = identity.baseBuild,
            runtimeFingerprint = identity.fingerprint,
            hermesBytecodeVersion = getEmbeddedHermesBytecodeVersion(context),
            rootDir = getRootDir(context).absolutePath,
            lastSeenRevision = state.lastSeenRevision,
            rn = buildTrackSnapshot(context, OtaConstants.TRACK_RN, state.rn),
            editor = buildTrackSnapshot(context, OtaConstants.TRACK_EDITOR, state.editor),
        )
    }

    private fun buildTrackSnapshot(
        context: Context,
        trackName: String,
        track: OtaTrackState,
    ): OtaTrackSnapshot {
        val activeSlot = track.activeSlot
        val activeMeta = track.activeMeta()
        val activeDirFile = activeSlot?.let { getSlotDir(context, trackName, it) }
        val activeDir = activeDirFile?.absolutePath
        val activeIndexUri = if (trackName == OtaConstants.TRACK_EDITOR && activeDirFile != null) {
            "file://${File(activeDirFile, EDITOR_INDEX_FILENAME).absolutePath}"
        } else {
            null
        }
        val readAccessDir = if (trackName == OtaConstants.TRACK_EDITOR && activeDirFile != null) {
            "file://${activeDirFile.absolutePath}/"
        } else {
            null
        }
        val stagedSlot = track.stagedSlot()
        val stagedMeta = track.stagedMeta()
        return OtaTrackSnapshot(
            activeSlot = activeSlot,
            activeBundleId = activeMeta?.bundleId,
            activeVersion = activeMeta?.version,
            activeDir = activeDir,
            activeIndexUri = activeIndexUri,
            readAccessDir = readAccessDir,
            stagedSlot = stagedSlot,
            stagedBundleId = stagedMeta?.bundleId,
            stagedVersion = stagedMeta?.version,
            previousSlot = track.previousSlot,
            status = track.status,
            bootAttempts = track.bootAttempts,
            failedBundleIds = track.failedBundleIds.toList(),
            lastRollbackReason = track.lastRollbackReason,
        )
    }

    private fun deleteRecursively(file: File) {
        if (!file.exists()) return
        if (file.isDirectory) {
            file.listFiles()?.forEach { deleteRecursively(it) }
        }
        file.delete()
    }
}
