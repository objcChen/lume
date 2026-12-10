package com.streetwriters.notesnook.ota

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.zip.CRC32
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

class LumeOtaCryptoZipTest {
    // Golden vector signed with Node 20 `node:crypto` Ed25519 (RFC 8032 test vector 1 seed)
    private val testPubKeyBase64 = "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo="
    private val testSigBase64 = "gDUM2JZNUUtqf0ZVjlqWA3wMNGZZzxRw8SRMey641pXr1SpDiuAQziBkmu+BcbIQeqZrhP4sDzURVTI0KfI/DA=="
    private val testPayload = listOf(
        "lume-ota-bundle-v1",
        "scope=android",
        "kind=rnBundle",
        "id=rn-20260410-1",
        "sha256=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        "size=123456",
        "minNativeBuild=3127",
        "maxNativeBuild=",
        "hermesBytecodeVersion=96",
    ).joinToString("\n")

    // Real k1 golden vectors from @deploy-infra (#17)
    private val k1PubKeyBase64 = "RPRUOuVGDtnHEAIV8KoFkTgWGfDUx9769GQlFbI7mn8="
    private val k1BundleSigBase64 = "iS9e5KbkVBp6XHC/cwkvpoLcmbjpQUw0re4Re0P1G+RwgIZ5F1+5ZocqNHV5nkfCwhKYH/C+a+z1jd4ABqS5AA=="
    private val k1BundlePayload = listOf(
        "lume-ota-bundle-v1",
        "scope=android",
        "kind=rnBundle",
        "id=android-rn-3.4.16-ota.1",
        "sha256=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "size=123456",
        "minNativeBuild=3148858",
        "maxNativeBuild=",
        "hermesBytecodeVersion=96",
    ).joinToString("\n")
    private val k1ManifestSigBase64 = "Gww4rMjt9vhWzoYYKrJMilGgAhlZYzR5SMGdfbdx3tzx0GiLOAAn8u5GZ9FfbMDyEg3amaZ6ptrxxlcqUwK8BQ=="
    private val k1ManifestPayload =
        "lume-ota-manifest-v1\n{\"channel\":\"stable\",\"disabledIds\":[],\"platforms\":{},\"publishedAt\":\"2026-12-10T12:00:00Z\",\"revision\":1}"

    @Test
    fun ed25519VerifiesNodeGoldenVectorAndRejectsTampering() {
        assertTrue(LumeOtaCrypto.verifyEd25519(testPayload, testSigBase64, testPubKeyBase64))
        assertTrue(LumeOtaCrypto.verifyEd25519(k1BundlePayload, k1BundleSigBase64, k1PubKeyBase64))
        assertTrue(LumeOtaCrypto.verifyEd25519(k1ManifestPayload, k1ManifestSigBase64, k1PubKeyBase64))
        assertFalse(LumeOtaCrypto.verifyEd25519("$testPayload\n", testSigBase64, testPubKeyBase64))
        assertFalse(LumeOtaCrypto.verifyEd25519(testPayload.replace("96", "95"), testSigBase64, testPubKeyBase64))
        // Real k1 key must reject test key signature
        assertFalse(LumeOtaCrypto.verifyEd25519(testPayload, testSigBase64, k1PubKeyBase64))
        assertFalse(LumeOtaCrypto.verifyEd25519(testPayload, "not-valid-base64!!!", testPubKeyBase64))
    }

    @Test
    fun sha256MatchesKnownVectors() {
        assertEquals(
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            LumeOtaCrypto.sha256Bytes(ByteArray(0)),
        )
        val tmp = Files.createTempFile("ota-sha", ".bin").toFile()
        try {
            tmp.writeText("lume-ota", StandardCharsets.UTF_8)
            val expected = LumeOtaCrypto.sha256Bytes("lume-ota".toByteArray(StandardCharsets.UTF_8))
            assertEquals(expected, LumeOtaCrypto.sha256File(tmp))
        } finally {
            tmp.delete()
        }
    }

    @Test
    fun hermesBytecodeHeaderParserDetectsVersion96AndPlainJs() {
        val hbc96 = byteArrayOf(
            0xc6.toByte(), 0x1f, 0xbc.toByte(), 0x03,
            0xc1.toByte(), 0x03, 0x19, 0x1f,
            96, 0, 0, 0,
            0x01, 0x02,
        )
        assertEquals(96, LumeOtaCrypto.readHermesBytecodeVersion(ByteArrayInputStream(hbc96)))

        val hbc95 = hbc96.copyOf().apply { this[8] = 95 }
        assertEquals(95, LumeOtaCrypto.readHermesBytecodeVersion(ByteArrayInputStream(hbc95)))

        val plainJs = "console.log('hello');".toByteArray(StandardCharsets.UTF_8)
        assertNull(LumeOtaCrypto.readHermesBytecodeVersion(ByteArrayInputStream(plainJs)))
    }

    @Test
    fun zipExtractsValidArchiveSafely() {
        val dir = Files.createTempDirectory("ota-zip-ok").toFile()
        val zipFile = File(dir, "bundle.zip")
        val outDir = File(dir, "out")
        try {
            ZipOutputStream(FileOutputStream(zipFile)).use { zos ->
                zos.putNextEntry(ZipEntry("index.android.bundle"))
                zos.write("bundle-bytes".toByteArray())
                zos.closeEntry()
                zos.putNextEntry(ZipEntry("drawable-mdpi/logo.png"))
                zos.write(byteArrayOf(1, 2, 3, 4))
                zos.closeEntry()
            }
            val count = LumeOtaZip.extractSafely(zipFile, outDir)
            assertEquals(2, count)
            assertEquals("bundle-bytes", File(outDir, "index.android.bundle").readText())
            assertTrue(File(outDir, "drawable-mdpi/logo.png").isFile)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun zipRejectsPathTraversalAndBackslashAndAbsolutePaths() {
        val badNames = listOf(
            "../evil.txt",
            "a/../../evil.txt",
            "/etc/passwd",
            "drawable\\evil.png",
            "C:/evil.txt",
        )
        for (bad in badNames) {
            val dir = Files.createTempDirectory("ota-zip-bad").toFile()
            val zipFile = File(dir, "bad.zip")
            try {
                ZipOutputStream(FileOutputStream(zipFile)).use { zos ->
                    zos.putNextEntry(ZipEntry(bad))
                    zos.write("x".toByteArray())
                    zos.closeEntry()
                }
                try {
                    LumeOtaZip.extractSafely(zipFile, File(dir, "out"))
                    fail("Expected SecurityException for entry: $bad")
                } catch (_: SecurityException) {
                    // expected
                }
            } finally {
                dir.deleteRecursively()
            }
        }
    }

    @Test
    fun zipRejectsSymlinkEntries() {
        val dir = Files.createTempDirectory("ota-zip-sym").toFile()
        val zipFile = File(dir, "symlink.zip")
        try {
            zipFile.writeBytes(buildSingleEntryZipWithUnixMode("link.txt", "/etc/passwd".toByteArray(), 0xA1FF))
            try {
                LumeOtaZip.extractSafely(zipFile, File(dir, "out"))
                fail("Expected SecurityException for symlink entry")
            } catch (e: SecurityException) {
                assertTrue(e.message?.contains("symlink", ignoreCase = true) == true)
            }
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun zipRejectsExcessiveUncompressedSize() {
        val dir = Files.createTempDirectory("ota-zip-bomb").toFile()
        val zipFile = File(dir, "big.zip")
        try {
            ZipOutputStream(FileOutputStream(zipFile)).use { zos ->
                zos.putNextEntry(ZipEntry("big.bin"))
                zos.write(ByteArray(4096))
                zos.closeEntry()
            }
            try {
                LumeOtaZip.extractSafely(zipFile, File(dir, "out"), maxTotalBytes = 1024L)
                fail("Expected SecurityException for size cap")
            } catch (_: SecurityException) {
                // expected
            }
        } finally {
            dir.deleteRecursively()
        }
    }

    private fun buildSingleEntryZipWithUnixMode(name: String, data: ByteArray, unixMode: Int): ByteArray {
        val nameBytes = name.toByteArray(StandardCharsets.UTF_8)
        val crc = CRC32().apply { update(data) }.value.toInt()
        val out = ByteArrayOutputStream()

        fun writeShort(v: Int) {
            out.write(ByteBuffer.allocate(2).order(ByteOrder.LITTLE_ENDIAN).putShort(v.toShort()).array())
        }
        fun writeInt(v: Int) {
            out.write(ByteBuffer.allocate(4).order(ByteOrder.LITTLE_ENDIAN).putInt(v).array())
        }

        // Local file header
        writeInt(0x04034b50)
        writeShort(20)
        writeShort(0)
        writeShort(0) // stored
        writeShort(0)
        writeShort(0)
        writeInt(crc)
        writeInt(data.size)
        writeInt(data.size)
        writeShort(nameBytes.size)
        writeShort(0)
        out.write(nameBytes)
        out.write(data)

        val cdOffset = out.size()
        // Central directory header
        writeInt(0x02014b50)
        writeShort((3 shl 8) or 20) // version made by: Unix (3)
        writeShort(20)
        writeShort(0)
        writeShort(0)
        writeShort(0)
        writeShort(0)
        writeInt(crc)
        writeInt(data.size)
        writeInt(data.size)
        writeShort(nameBytes.size)
        writeShort(0)
        writeShort(0)
        writeShort(0)
        writeShort(0)
        writeInt(unixMode shl 16) // external file attributes: POSIX symlink mode
        writeInt(0) // local header offset
        out.write(nameBytes)

        val cdSize = out.size() - cdOffset
        // End of central directory
        writeInt(0x06054b50)
        writeShort(0)
        writeShort(0)
        writeShort(1)
        writeShort(1)
        writeInt(cdSize)
        writeInt(cdOffset)
        writeShort(0)

        return out.toByteArray()
    }
}
