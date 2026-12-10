package com.streetwriters.notesnook.ota

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LumeOtaStateTest {
    private val identityV1 = OtaNativeIdentity(
        versionCode = "3148855",
        versionName = "3.4.16",
        baseBuild = 3127,
        fingerprint = "rn82-hbc96-v1",
    )

    private val identityV2 = OtaNativeIdentity(
        versionCode = "3148856",
        versionName = "3.4.17",
        baseBuild = 3128,
        fingerprint = "rn82-hbc96-v1",
    )

    @Test
    fun dualSlotInstallAndConfirmPreservesPreviousVerifiedSlot() {
        var state = LumeOtaStateMachine.freshState(identityV1)

        // Install bundle 1 into slot A
        assertEquals(OtaConstants.SLOT_A, LumeOtaStateMachine.nextTargetSlot(state.rn))
        state = LumeOtaStateMachine.applyInstall(
            state,
            OtaConstants.TRACK_RN,
            OtaConstants.SLOT_A,
            OtaSlotMeta("rn-1", "3.4.16+ota.1", "a".repeat(64), 1000L),
        )
        assertEquals(OtaConstants.SLOT_A, state.rn.activeSlot)
        assertEquals(OtaConstants.SLOT_A, state.rn.stagedSlot())
        assertEquals(OtaConstants.STATUS_PENDING, state.rn.status)
        assertNull(state.rn.previousSlot)

        // Boot attempt 1 + confirm
        val (booted1, res1) = LumeOtaStateMachine.resolveBoot(state, OtaConstants.TRACK_RN, false) { true }
        assertEquals(OtaConstants.SLOT_A, res1.slot)
        assertFalse(res1.rolledBack)
        assertEquals(1, booted1.rn.bootAttempts)

        state = LumeOtaStateMachine.confirmBoot(booted1, OtaConstants.TRACK_RN)
        assertEquals(OtaConstants.STATUS_VERIFIED, state.rn.status)
        assertEquals(0, state.rn.bootAttempts)
        assertNull(state.rn.stagedSlot())

        // Install bundle 2 into slot B -> previousSlot becomes A
        assertEquals(OtaConstants.SLOT_B, LumeOtaStateMachine.nextTargetSlot(state.rn))
        state = LumeOtaStateMachine.applyInstall(
            state,
            OtaConstants.TRACK_RN,
            OtaConstants.SLOT_B,
            OtaSlotMeta("rn-2", "3.4.16+ota.2", "b".repeat(64), 2000L),
        )
        assertEquals(OtaConstants.SLOT_B, state.rn.activeSlot)
        assertEquals(OtaConstants.SLOT_A, state.rn.previousSlot)
        assertEquals(OtaConstants.STATUS_PENDING, state.rn.status)

        // Installing bundle 3 while bundle 2 is still PENDING must NOT overwrite previousSlot with unverified B
        val nextSlot = LumeOtaStateMachine.nextTargetSlot(state.rn)
        assertEquals(OtaConstants.SLOT_A, nextSlot)
        // Because nextSlot == A overwrites A, previousSlot clears rather than pointing to unverified B.
        val replaced = LumeOtaStateMachine.applyInstall(
            state,
            OtaConstants.TRACK_RN,
            nextSlot,
            OtaSlotMeta("rn-3", "3.4.16+ota.3", "c".repeat(64), 3000L),
        )
        assertEquals(OtaConstants.SLOT_A, replaced.rn.activeSlot)
        assertNull(replaced.rn.previousSlot)
    }

    @Test
    fun crashLoopAutoRollbacksToPreviousVerifiedSlotAndRecordsFailedId() {
        var state = LumeOtaStateMachine.freshState(identityV1)
        state = LumeOtaStateMachine.applyInstall(
            state,
            OtaConstants.TRACK_RN,
            OtaConstants.SLOT_A,
            OtaSlotMeta("rn-good", "3.4.16+ota.1", "a".repeat(64), 1000L),
        )
        state = LumeOtaStateMachine.confirmBoot(state, OtaConstants.TRACK_RN)

        // Install bad bundle into B
        state = LumeOtaStateMachine.applyInstall(
            state,
            OtaConstants.TRACK_RN,
            OtaConstants.SLOT_B,
            OtaSlotMeta("rn-bad", "3.4.16+ota.2", "b".repeat(64), 2000L),
        )

        // Boot attempt 1 (crashes before confirmBoot)
        val (after1, res1) = LumeOtaStateMachine.resolveBoot(state, OtaConstants.TRACK_RN, false) { true }
        assertEquals(OtaConstants.SLOT_B, res1.slot)
        assertFalse(res1.rolledBack)
        assertEquals(1, after1.rn.bootAttempts)

        // Boot attempt 2 (crashes again before confirmBoot)
        val (after2, res2) = LumeOtaStateMachine.resolveBoot(after1, OtaConstants.TRACK_RN, false) { true }
        assertEquals(OtaConstants.SLOT_B, res2.slot)
        assertFalse(res2.rolledBack)
        assertEquals(2, after2.rn.bootAttempts)

        // Boot attempt 3 exceeds maxBootAttempts (2) -> rolls back to A
        val (after3, res3) = LumeOtaStateMachine.resolveBoot(after2, OtaConstants.TRACK_RN, false) { true }
        assertTrue(res3.rolledBack)
        assertEquals(OtaConstants.SLOT_A, res3.slot)
        assertEquals("rn-good", res3.bundleId)
        assertEquals("boot_failed", res3.rollbackReason)
        assertEquals(OtaConstants.STATUS_VERIFIED, after3.rn.status)
        assertEquals(0, after3.rn.bootAttempts)
        assertTrue(after3.rn.failedBundleIds.contains("rn-bad"))
    }

    @Test
    fun fatalBootCrashHookTriggersImmediateRollbackOnVeryNextLaunch() {
        var state = LumeOtaStateMachine.freshState(identityV1)
        state = LumeOtaStateMachine.applyInstall(
            state,
            OtaConstants.TRACK_RN,
            OtaConstants.SLOT_A,
            OtaSlotMeta("rn-crash", "3.4.16+ota.1", "a".repeat(64), 1000L),
        )

        // Attempt 1 starts
        val (after1, _) = LumeOtaStateMachine.resolveBoot(state, OtaConstants.TRACK_RN, false) { true }
        assertEquals(1, after1.rn.bootAttempts)

        // Fatal JS exception during pending boot immediately trips bootAttempts = maxBootAttempts
        val tripped = LumeOtaStateMachine.markFatalBootCrash(after1, OtaConstants.TRACK_RN, "fatal_boot_exception:RuntimeException")
        assertEquals(tripped.rn.maxBootAttempts, tripped.rn.bootAttempts)

        // Very next launch rolls back cleanly to embedded (no previousSlot)
        val (recovered, res) = LumeOtaStateMachine.resolveBoot(tripped, OtaConstants.TRACK_RN, false) { true }
        assertTrue(res.rolledBack)
        assertNull(res.slot)
        assertEquals("boot_failed_to_embedded", res.rollbackReason)
        assertEquals(OtaConstants.STATUS_EMBEDDED, recovered.rn.status)
        assertEquals(listOf("rn-crash"), recovered.rn.failedBundleIds)
    }

    @Test
    fun missingOrCorruptActiveSlotRollsBackImmediately() {
        var state = LumeOtaStateMachine.freshState(identityV1)
        state = LumeOtaStateMachine.applyInstall(
            state,
            OtaConstants.TRACK_RN,
            OtaConstants.SLOT_A,
            OtaSlotMeta("rn-good", "3.4.16+ota.1", "a".repeat(64), 1000L),
        )
        state = LumeOtaStateMachine.confirmBoot(state, OtaConstants.TRACK_RN)
        state = LumeOtaStateMachine.applyInstall(
            state,
            OtaConstants.TRACK_RN,
            OtaConstants.SLOT_B,
            OtaSlotMeta("rn-corrupt", "3.4.16+ota.2", "b".repeat(64), 2000L),
        )
        state = LumeOtaStateMachine.confirmBoot(state, OtaConstants.TRACK_RN)

        // Slot B fails validation (e.g., deleted file or HBC version mismatch), Slot A is valid
        val (recovered, res) = LumeOtaStateMachine.resolveBoot(state, OtaConstants.TRACK_RN, false) { slot ->
            slot == OtaConstants.SLOT_A
        }
        assertTrue(res.rolledBack)
        assertEquals(OtaConstants.SLOT_A, res.slot)
        assertEquals("slot_invalid", res.rollbackReason)
        assertEquals(OtaConstants.STATUS_VERIFIED, recovered.rn.status)
    }

    @Test
    fun nativeUpgradeInvalidatesOtaAndResetsState() {
        var state = LumeOtaStateMachine.freshState(identityV1)
        state = LumeOtaStateMachine.applyInstall(
            state,
            OtaConstants.TRACK_RN,
            OtaConstants.SLOT_A,
            OtaSlotMeta("rn-1", "3.4.16+ota.1", "a".repeat(64), 1000L),
        )
        state = LumeOtaStateMachine.confirmBoot(state, OtaConstants.TRACK_RN)

        val (sameState, didResetSame) = LumeOtaStateMachine.normalizeForNativeIdentity(state, identityV1)
        assertFalse(didResetSame)
        assertEquals(OtaConstants.SLOT_A, sameState.rn.activeSlot)

        val (upgradedState, didResetUpgraded) = LumeOtaStateMachine.normalizeForNativeIdentity(state, identityV2)
        assertTrue(didResetUpgraded)
        assertNull(upgradedState.rn.activeSlot)
        assertEquals(OtaConstants.STATUS_EMBEDDED, upgradedState.rn.status)
        assertEquals(identityV2.versionCode, upgradedState.nativeVersionCode)
    }

    @Test
    fun serializeRoundTripAndCorruptJsonRecovery() {
        var state = LumeOtaStateMachine.freshState(identityV1)
        state.lastSeenRevision = 42L
        state = LumeOtaStateMachine.applyInstall(
            state,
            OtaConstants.TRACK_EDITOR,
            OtaConstants.SLOT_A,
            OtaSlotMeta("ed-1", "3.4.16+ed.1", "e".repeat(64), 5000L),
        )

        val json = LumeOtaStateMachine.serializeState(state)
        val parsed = LumeOtaStateMachine.parseState(json)
        assertNotNull(parsed)
        assertEquals(42L, parsed!!.lastSeenRevision)
        assertEquals("ed-1", parsed.editor.activeMeta()?.bundleId)

        assertNull(LumeOtaStateMachine.parseState("{not valid json"))
        assertNull(LumeOtaStateMachine.parseState("{\"schemaVersion\":999}"))
    }

    @Test
    fun failedBundleIdsAreDeduplicatedAndCapped() {
        var state = LumeOtaStateMachine.freshState(identityV1)
        for (i in 1..25) {
            state = LumeOtaStateMachine.applyInstall(
                state,
                OtaConstants.TRACK_RN,
                OtaConstants.SLOT_A,
                OtaSlotMeta("bad-$i", "1.0.$i", "f".repeat(64), i.toLong()),
            )
            state = LumeOtaStateMachine.rollback(state, OtaConstants.TRACK_RN, "manual") { false }
        }
        assertEquals(OtaConstants.MAX_FAILED_IDS, state.rn.failedBundleIds.size)
        assertEquals("bad-6", state.rn.failedBundleIds.first())
        assertEquals("bad-25", state.rn.failedBundleIds.last())

        val cleared = LumeOtaStateMachine.clearFailedIds(state, OtaConstants.TRACK_RN)
        assertTrue(cleared.rn.failedBundleIds.isEmpty())
    }

    @Test
    fun splitApkVersionCodeIsUsedForNativeBuildCompatibility() {
        val arm64 = OtaNativeIdentity(
            versionCode = "3148858",
            versionName = "3.4.16",
            baseBuild = 3130,
            fingerprint = "rn82-hbc96-v1",
        )
        assertEquals(3148858L, arm64.numericBuildNumber())
        assertTrue(LumeOtaStateMachine.isNativeBuildCompatible(arm64, 3148858L, 0L))
        assertTrue(LumeOtaStateMachine.isNativeBuildCompatible(arm64, 3148855L, 3148860L))
        assertFalse(LumeOtaStateMachine.isNativeBuildCompatible(arm64, 3148859L, 0L))
        assertFalse(LumeOtaStateMachine.isNativeBuildCompatible(arm64, 0L, 3148857L))
    }
}
