package com.streetwriters.notesnook.ota

import com.google.gson.Gson
import com.google.gson.GsonBuilder

object OtaConstants {
    const val SCHEMA_VERSION = 1
    const val TRACK_RN = "rn"
    const val TRACK_EDITOR = "editor"
    const val SLOT_A = "a"
    const val SLOT_B = "b"
    const val STATUS_EMBEDDED = "embedded"
    const val STATUS_PENDING = "pending"
    const val STATUS_VERIFIED = "verified"
    const val DEFAULT_MAX_BOOT_ATTEMPTS = 2
    const val MAX_FAILED_IDS = 20
}

data class OtaNativeIdentity(
    val versionCode: String,
    val versionName: String,
    val baseBuild: Int,
    val fingerprint: String,
) {
    fun numericBuildNumber(): Long = versionCode.toLongOrNull() ?: baseBuild.toLong()
}

data class OtaSlotMeta(
    val bundleId: String = "",
    val version: String = "",
    val sha256: String = "",
    val installedAt: Long = 0L,
)

data class OtaTrackState(
    var activeSlot: String? = null,
    var previousSlot: String? = null,
    var slots: MutableMap<String, OtaSlotMeta> = mutableMapOf(),
    var status: String = OtaConstants.STATUS_EMBEDDED,
    var bootAttempts: Int = 0,
    var maxBootAttempts: Int = OtaConstants.DEFAULT_MAX_BOOT_ATTEMPTS,
    var failedBundleIds: MutableList<String> = mutableListOf(),
    var lastRollbackReason: String? = null,
) {
    fun deepCopy(): OtaTrackState {
        val copiedSlots = mutableMapOf<String, OtaSlotMeta>()
        for ((k, v) in slots) {
            copiedSlots[k] = v.copy()
        }
        return OtaTrackState(
            activeSlot = activeSlot,
            previousSlot = previousSlot,
            slots = copiedSlots,
            status = status,
            bootAttempts = bootAttempts,
            maxBootAttempts = maxBootAttempts,
            failedBundleIds = failedBundleIds.toMutableList(),
            lastRollbackReason = lastRollbackReason,
        )
    }

    fun activeMeta(): OtaSlotMeta? = activeSlot?.let { slots[it] }

    fun stagedSlot(): String? = if (status == OtaConstants.STATUS_PENDING) activeSlot else null

    fun stagedMeta(): OtaSlotMeta? = stagedSlot()?.let { slots[it] }
}

data class OtaPersistedState(
    var schemaVersion: Int = OtaConstants.SCHEMA_VERSION,
    var nativeVersionCode: String = "",
    var nativeVersionName: String = "",
    var nativeFingerprint: String = "",
    var lastSeenRevision: Long = 0L,
    var rn: OtaTrackState = OtaTrackState(),
    var editor: OtaTrackState = OtaTrackState(),
) {
    fun deepCopy(): OtaPersistedState = OtaPersistedState(
        schemaVersion = schemaVersion,
        nativeVersionCode = nativeVersionCode,
        nativeVersionName = nativeVersionName,
        nativeFingerprint = nativeFingerprint,
        lastSeenRevision = lastSeenRevision,
        rn = rn.deepCopy(),
        editor = editor.deepCopy(),
    )

    fun trackState(track: String): OtaTrackState = when (track) {
        OtaConstants.TRACK_RN -> rn
        OtaConstants.TRACK_EDITOR -> editor
        else -> throw IllegalArgumentException("Unknown OTA track: $track")
    }
}

data class OtaBootResolution(
    val slot: String?,
    val bundleId: String?,
    val version: String?,
    val rolledBack: Boolean,
    val rollbackReason: String?,
    val nativeReset: Boolean,
)

object LumeOtaStateMachine {
    private val gson: Gson = GsonBuilder().serializeNulls().create()

    fun freshState(identity: OtaNativeIdentity): OtaPersistedState = OtaPersistedState(
        schemaVersion = OtaConstants.SCHEMA_VERSION,
        nativeVersionCode = identity.versionCode,
        nativeVersionName = identity.versionName,
        nativeFingerprint = identity.fingerprint,
        lastSeenRevision = 0L,
        rn = OtaTrackState(),
        editor = OtaTrackState(),
    )

    fun parseState(json: String?): OtaPersistedState? {
        if (json.isNullOrBlank()) return null
        return try {
            val parsed = gson.fromJson(json, OtaPersistedState::class.java) ?: return null
            if (parsed.schemaVersion != OtaConstants.SCHEMA_VERSION) return null
            // Guard against Gson leaving null fields from malformed JSON.
            @Suppress("SENSELESS_COMPARISON")
            if (parsed.rn == null) parsed.rn = OtaTrackState()
            @Suppress("SENSELESS_COMPARISON")
            if (parsed.editor == null) parsed.editor = OtaTrackState()
            sanitizeTrack(parsed.rn)
            sanitizeTrack(parsed.editor)
            parsed
        } catch (_: Exception) {
            null
        }
    }

    private fun sanitizeTrack(track: OtaTrackState) {
        @Suppress("SENSELESS_COMPARISON")
        if (track.slots == null) track.slots = mutableMapOf()
        @Suppress("SENSELESS_COMPARISON")
        if (track.failedBundleIds == null) track.failedBundleIds = mutableListOf()
        @Suppress("SENSELESS_COMPARISON")
        if (track.status == null) track.status = OtaConstants.STATUS_EMBEDDED
        if (track.maxBootAttempts < 1) track.maxBootAttempts = OtaConstants.DEFAULT_MAX_BOOT_ATTEMPTS
        if (track.bootAttempts < 0) track.bootAttempts = 0
        if (track.activeSlot != OtaConstants.SLOT_A && track.activeSlot != OtaConstants.SLOT_B) {
            track.activeSlot = null
            track.status = OtaConstants.STATUS_EMBEDDED
        }
        if (track.previousSlot != OtaConstants.SLOT_A && track.previousSlot != OtaConstants.SLOT_B) {
            track.previousSlot = null
        }
        if (track.previousSlot != null && track.previousSlot == track.activeSlot) {
            track.previousSlot = null
        }
    }

    fun serializeState(state: OtaPersistedState): String = gson.toJson(state)

    /**
     * Checks whether the persisted state matches the running native binary identity.
     * Returns Pair(normalizedState, didResetForNativeUpgrade).
     */
    fun normalizeForNativeIdentity(
        existing: OtaPersistedState?,
        identity: OtaNativeIdentity,
    ): Pair<OtaPersistedState, Boolean> {
        if (existing == null) {
            return freshState(identity) to true
        }
        val matches = existing.schemaVersion == OtaConstants.SCHEMA_VERSION &&
            existing.nativeVersionCode == identity.versionCode &&
            existing.nativeVersionName == identity.versionName &&
            existing.nativeFingerprint == identity.fingerprint
        return if (matches) {
            existing.deepCopy() to false
        } else {
            freshState(identity) to true
        }
    }

    fun nextTargetSlot(track: OtaTrackState): String =
        if (track.activeSlot == OtaConstants.SLOT_A) OtaConstants.SLOT_B else OtaConstants.SLOT_A

    fun isNativeBuildCompatible(
        identity: OtaNativeIdentity,
        minNativeBuild: Long,
        maxNativeBuild: Long,
    ): Boolean {
        val installed = identity.numericBuildNumber()
        if (minNativeBuild > 0L && installed < minNativeBuild) return false
        if (maxNativeBuild > 0L && installed > maxNativeBuild) return false
        return true
    }

    /**
     * Resolves which slot should boot on startup and returns (nextState, resolution).
     * Callers must persist `nextState` atomically before loading the JS bundle.
     */
    fun resolveBoot(
        state: OtaPersistedState,
        trackName: String,
        nativeReset: Boolean,
        isSlotValid: (String) -> Boolean,
    ): Pair<OtaPersistedState, OtaBootResolution> {
        val next = state.deepCopy()
        val track = next.trackState(trackName)

        val currentSlot = track.activeSlot
        if (currentSlot == null) {
            track.status = OtaConstants.STATUS_EMBEDDED
            track.bootAttempts = 0
            return next to OtaBootResolution(
                slot = null,
                bundleId = null,
                version = null,
                rolledBack = false,
                rollbackReason = null,
                nativeReset = nativeReset,
            )
        }

        if (!isSlotValid(currentSlot)) {
            val reason = rollbackInternal(track, "slot_invalid", isSlotValid)
            val fallbackMeta = track.activeMeta()
            return next to OtaBootResolution(
                slot = track.activeSlot,
                bundleId = fallbackMeta?.bundleId,
                version = fallbackMeta?.version,
                rolledBack = true,
                rollbackReason = reason,
                nativeReset = nativeReset,
            )
        }

        if (track.status == OtaConstants.STATUS_VERIFIED) {
            val meta = track.activeMeta()
            return next to OtaBootResolution(
                slot = currentSlot,
                bundleId = meta?.bundleId,
                version = meta?.version,
                rolledBack = false,
                rollbackReason = null,
                nativeReset = nativeReset,
            )
        }

        // Pending boot verification
        if (track.bootAttempts >= track.maxBootAttempts) {
            val reason = rollbackInternal(track, "boot_failed", isSlotValid)
            val fallbackMeta = track.activeMeta()
            return next to OtaBootResolution(
                slot = track.activeSlot,
                bundleId = fallbackMeta?.bundleId,
                version = fallbackMeta?.version,
                rolledBack = true,
                rollbackReason = reason,
                nativeReset = nativeReset,
            )
        }

        track.bootAttempts += 1
        val meta = track.activeMeta()
        return next to OtaBootResolution(
            slot = currentSlot,
            bundleId = meta?.bundleId,
            version = meta?.version,
            rolledBack = false,
            rollbackReason = null,
            nativeReset = nativeReset,
        )
    }

    /**
     * Marks an in-flight pending boot as fatally crashed so the very next launch rolls back
     * immediately instead of crashing a second time.
     */
    fun markFatalBootCrash(
        state: OtaPersistedState,
        trackName: String,
        reason: String,
    ): OtaPersistedState {
        val next = state.deepCopy()
        val track = next.trackState(trackName)
        if (track.activeSlot != null && track.status == OtaConstants.STATUS_PENDING) {
            track.bootAttempts = track.maxBootAttempts
            track.lastRollbackReason = reason
        }
        return next
    }

    fun applyInstall(
        state: OtaPersistedState,
        trackName: String,
        targetSlot: String,
        meta: OtaSlotMeta,
    ): OtaPersistedState {
        require(targetSlot == OtaConstants.SLOT_A || targetSlot == OtaConstants.SLOT_B) {
            "Invalid target slot: $targetSlot"
        }
        val next = state.deepCopy()
        val track = next.trackState(trackName)

        val oldActive = track.activeSlot
        val oldStatus = track.status
        if (oldActive != null && oldActive != targetSlot && oldStatus == OtaConstants.STATUS_VERIFIED) {
            track.previousSlot = oldActive
        } else if (track.previousSlot == targetSlot) {
            // We are about to overwrite the previous slot itself.
            track.previousSlot = null
        }

        track.slots[targetSlot] = meta
        track.activeSlot = targetSlot
        track.status = OtaConstants.STATUS_PENDING
        track.bootAttempts = 0
        track.lastRollbackReason = null
        track.failedBundleIds.remove(meta.bundleId)
        return next
    }

    fun confirmBoot(state: OtaPersistedState, trackName: String): OtaPersistedState {
        val next = state.deepCopy()
        val track = next.trackState(trackName)
        if (track.activeSlot != null) {
            track.status = OtaConstants.STATUS_VERIFIED
            track.bootAttempts = 0
        }
        return next
    }

    fun rollback(
        state: OtaPersistedState,
        trackName: String,
        reason: String,
        isSlotValid: (String) -> Boolean,
    ): OtaPersistedState {
        val next = state.deepCopy()
        val track = next.trackState(trackName)
        rollbackInternal(track, reason, isSlotValid)
        return next
    }

    fun clearTrack(
        state: OtaPersistedState,
        trackName: String,
        reason: String,
    ): OtaPersistedState {
        val next = state.deepCopy()
        val track = next.trackState(trackName)
        track.activeSlot = null
        track.previousSlot = null
        track.slots.clear()
        track.status = OtaConstants.STATUS_EMBEDDED
        track.bootAttempts = 0
        track.lastRollbackReason = reason
        return next
    }

    fun clearFailedIds(state: OtaPersistedState, trackName: String): OtaPersistedState {
        val next = state.deepCopy()
        next.trackState(trackName).failedBundleIds.clear()
        return next
    }

    private fun rollbackInternal(
        track: OtaTrackState,
        baseReason: String,
        isSlotValid: (String) -> Boolean,
    ): String {
        val failedId = track.activeMeta()?.bundleId
        if (!failedId.isNullOrBlank()) {
            recordFailedId(track, failedId)
        }

        val prev = track.previousSlot
        return if (prev != null && prev != track.activeSlot && isSlotValid(prev)) {
            track.activeSlot = prev
            track.previousSlot = null
            track.status = OtaConstants.STATUS_VERIFIED
            track.bootAttempts = 0
            track.lastRollbackReason = baseReason
            baseReason
        } else {
            val finalReason = if (baseReason.endsWith("_to_embedded")) baseReason else "${baseReason}_to_embedded"
            track.activeSlot = null
            track.previousSlot = null
            track.status = OtaConstants.STATUS_EMBEDDED
            track.bootAttempts = 0
            track.lastRollbackReason = finalReason
            finalReason
        }
    }

    private fun recordFailedId(track: OtaTrackState, bundleId: String) {
        track.failedBundleIds.remove(bundleId)
        track.failedBundleIds.add(bundleId)
        while (track.failedBundleIds.size > OtaConstants.MAX_FAILED_IDS) {
            track.failedBundleIds.removeAt(0)
        }
    }
}
