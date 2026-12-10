package com.streetwriters.notesnook.ota

import com.google.crypto.tink.subtle.Ed25519Verify
import com.google.gson.Gson
import com.google.gson.reflect.TypeToken
import java.io.File
import java.io.FileInputStream
import java.io.InputStream
import java.nio.charset.StandardCharsets
import java.security.GeneralSecurityException
import java.security.MessageDigest

object LumeOtaCrypto {
    // Hermes HBC magic header (8 bytes): c6 1f bc 03 c1 03 19 1f
    private val HBC_MAGIC = byteArrayOf(
        0xc6.toByte(), 0x1f, 0xbc.toByte(), 0x03,
        0xc1.toByte(), 0x03, 0x19, 0x1f,
    )

    private val HEX_CHARS = "0123456789abcdef".toCharArray()
    private val gson = Gson()

    fun sha256File(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(64 * 1024)
        FileInputStream(file).use { input ->
            while (true) {
                val read = input.read(buffer)
                if (read <= 0) break
                digest.update(buffer, 0, read)
            }
        }
        return toHex(digest.digest())
    }

    fun sha256Bytes(bytes: ByteArray): String {
        val digest = MessageDigest.getInstance("SHA-256")
        return toHex(digest.digest(bytes))
    }

    fun verifyEd25519(
        payloadUtf8: String,
        signatureBase64: String,
        publicKeyBase64: String,
    ): Boolean {
        val pubKeyBytes = decodeBase64(publicKeyBase64) ?: return false
        val sigBytes = decodeBase64(signatureBase64) ?: return false
        if (pubKeyBytes.size != 32 || sigBytes.size != 64) {
            return false
        }
        return try {
            val verifier = Ed25519Verify(pubKeyBytes)
            verifier.verify(sigBytes, payloadUtf8.toByteArray(StandardCharsets.UTF_8))
            true
        } catch (_: GeneralSecurityException) {
            false
        } catch (_: IllegalArgumentException) {
            false
        }
    }

    fun parsePublicKeysJson(json: String): Map<String, String> {
        if (json.isBlank()) return emptyMap()
        return try {
            val type = object : TypeToken<Map<String, String>>() {}.type
            gson.fromJson<Map<String, String>>(json, type) ?: emptyMap()
        } catch (_: Exception) {
            emptyMap()
        }
    }

    /**
     * Parses Hermes HBC bytecode version from the first 12 bytes of a bundle stream.
     * Returns null if the stream does not begin with the Hermes HBC magic (e.g. plain JS bundle).
     */
    fun readHermesBytecodeVersion(input: InputStream): Int? {
        val header = ByteArray(12)
        var offset = 0
        while (offset < header.size) {
            val read = input.read(header, offset, header.size - offset)
            if (read <= 0) return null
            offset += read
        }
        for (i in HBC_MAGIC.indices) {
            if (header[i] != HBC_MAGIC[i]) return null
        }
        val b0 = header[8].toInt() and 0xFF
        val b1 = header[9].toInt() and 0xFF
        val b2 = header[10].toInt() and 0xFF
        val b3 = header[11].toInt() and 0xFF
        return b0 or (b1 shl 8) or (b2 shl 16) or (b3 shl 24)
    }

    fun readHermesBytecodeVersion(file: File): Int? {
        if (!file.isFile || file.length() < 12L) return null
        return FileInputStream(file).use { readHermesBytecodeVersion(it) }
    }

    /**
     * Pure-Kotlin RFC 4648 Base64 decoder (works on Android API 24+ and host JVM unit tests).
     */
    fun decodeBase64(input: String): ByteArray? {
        val cleaned = input.trim()
        if (cleaned.isEmpty()) return null
        val out = ByteArray((cleaned.length * 3) / 4 + 3)
        var outLen = 0
        var bits = 0
        var bitCount = 0
        var padCount = 0

        for (i in cleaned.indices) {
            val c = cleaned[i]
            if (c == '\r' || c == '\n' || c == ' ' || c == '\t') continue
            if (c == '=') {
                padCount++
                if (padCount > 2) return null
                continue
            }
            if (padCount > 0) return null
            val v = when (c) {
                in 'A'..'Z' -> c.code - 'A'.code
                in 'a'..'z' -> c.code - 'a'.code + 26
                in '0'..'9' -> c.code - '0'.code + 52
                '+', '-' -> 62
                '/', '_' -> 63
                else -> return null
            }
            bits = (bits shl 6) or v
            bitCount += 6
            if (bitCount >= 8) {
                bitCount -= 8
                out[outLen++] = ((bits ushr bitCount) and 0xFF).toByte()
            }
        }
        if (bitCount >= 6) return null
        if (bitCount > 0 && (bits and ((1 shl bitCount) - 1)) != 0) return null
        return out.copyOf(outLen)
    }

    private fun toHex(bytes: ByteArray): String {
        val out = CharArray(bytes.size * 2)
        for (i in bytes.indices) {
            val v = bytes[i].toInt() and 0xFF
            out[i * 2] = HEX_CHARS[v ushr 4]
            out[i * 2 + 1] = HEX_CHARS[v and 0x0F]
        }
        return String(out)
    }
}
