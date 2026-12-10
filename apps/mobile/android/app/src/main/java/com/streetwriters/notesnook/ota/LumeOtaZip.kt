package com.streetwriters.notesnook.ota

import java.io.BufferedInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.charset.StandardCharsets
import java.util.zip.ZipInputStream

object LumeOtaZip {
    private const val DEFAULT_MAX_ENTRIES = 2000
    private const val DEFAULT_MAX_TOTAL_BYTES = 150L * 1024L * 1024L
    private const val EOCD_SIGNATURE = 0x06054b50
    private const val CD_HEADER_SIGNATURE = 0x02014b50
    private const val POSIX_TYPE_MASK = 0xF000
    private const val POSIX_SYMLINK = 0xA000

    /**
     * Safely extracts a ZIP archive to [destDir] after validating its Central Directory against
     * symlinks, path traversal, entry-count explosion, and zip bombs.
     */
    fun extractSafely(
        zipFile: File,
        destDir: File,
        maxEntries: Int = DEFAULT_MAX_ENTRIES,
        maxTotalBytes: Long = DEFAULT_MAX_TOTAL_BYTES,
    ): Int {
        if (!zipFile.isFile) {
            throw IOException("ZIP file does not exist: ${zipFile.absolutePath}")
        }
        preflightCentralDirectory(zipFile, maxEntries, maxTotalBytes)

        if (!destDir.exists() && !destDir.mkdirs()) {
            throw IOException("Unable to create extraction directory: ${destDir.absolutePath}")
        }
        val destCanonical = destDir.canonicalFile
        val destPrefix = destCanonical.path + File.separator

        var entryCount = 0
        var totalBytes = 0L
        val buffer = ByteArray(64 * 1024)

        ZipInputStream(BufferedInputStream(FileInputStream(zipFile))).use { zis ->
            while (true) {
                val entry = zis.nextEntry ?: break
                entryCount++
                if (entryCount > maxEntries) {
                    throw SecurityException("ZIP exceeds maximum entry count ($maxEntries)")
                }

                val name = validateEntryName(entry.name)
                val target = File(destCanonical, name)
                val targetCanonical = target.canonicalFile
                if (!targetCanonical.path.startsWith(destPrefix)) {
                    throw SecurityException("ZIP path traversal detected: ${entry.name}")
                }

                if (entry.isDirectory) {
                    if (!targetCanonical.exists() && !targetCanonical.mkdirs()) {
                        throw IOException("Failed to create directory: ${targetCanonical.path}")
                    }
                } else {
                    val parent = targetCanonical.parentFile
                    if (parent != null && !parent.exists() && !parent.mkdirs()) {
                        throw IOException("Failed to create parent directory: ${parent.path}")
                    }
                    FileOutputStream(targetCanonical).use { fos ->
                        while (true) {
                            val read = zis.read(buffer)
                            if (read <= 0) break
                            totalBytes += read
                            if (totalBytes > maxTotalBytes) {
                                throw SecurityException("ZIP exceeds maximum uncompressed size ($maxTotalBytes bytes)")
                            }
                            fos.write(buffer, 0, read)
                        }
                    }
                }
                zis.closeEntry()
            }
        }

        if (entryCount == 0) {
            throw IOException("ZIP archive is empty")
        }
        return entryCount
    }

    internal fun validateEntryName(rawName: String): String {
        if (rawName.isEmpty()) {
            throw SecurityException("ZIP contains an empty entry name")
        }
        if (rawName.indexOf('\u0000') >= 0) {
            throw SecurityException("ZIP entry contains NUL byte")
        }
        if (rawName.contains('\\')) {
            throw SecurityException("ZIP entry contains backslash: $rawName")
        }
        if (rawName.startsWith("/") || (rawName.length >= 2 && rawName[1] == ':')) {
            throw SecurityException("ZIP entry uses absolute path: $rawName")
        }
        val segments = rawName.split('/')
        for (segment in segments) {
            if (segment == "..") {
                throw SecurityException("ZIP entry contains parent traversal: $rawName")
            }
        }
        return rawName
    }

    /**
     * Parses the ZIP End-of-Central-Directory and Central Directory headers to reject symlinks
     * (Unix mode 0120000 in external file attributes) and declared zip-bombs before extracting.
     */
    private fun preflightCentralDirectory(
        zipFile: File,
        maxEntries: Int,
        maxTotalBytes: Long,
    ) {
        RandomAccessFile(zipFile, "r").use { raf ->
            val fileLen = raf.length()
            if (fileLen < 22L) {
                throw IOException("File is too small to be a valid ZIP archive")
            }

            val searchLen = minOf(fileLen, 65557L).toInt()
            val tail = ByteArray(searchLen)
            raf.seek(fileLen - searchLen)
            raf.readFully(tail)

            var eocdPos = -1
            for (i in searchLen - 22 downTo 0) {
                if (readIntLE(tail, i) == EOCD_SIGNATURE) {
                    val commentLen = readUShortLE(tail, i + 20)
                    if (i + 22 + commentLen == searchLen) {
                        eocdPos = i
                        break
                    }
                }
            }
            if (eocdPos < 0) {
                throw IOException("Invalid ZIP archive: EOCD signature not found")
            }

            val totalEntries = readUShortLE(tail, eocdPos + 10)
            val cdSize = readUIntLE(tail, eocdPos + 12)
            val cdOffset = readUIntLE(tail, eocdPos + 16)
            if (totalEntries == 0 || totalEntries > maxEntries) {
                throw SecurityException("Invalid or excessive ZIP entry count: $totalEntries")
            }
            if (cdOffset + cdSize > fileLen || cdSize > 32L * 1024L * 1024L) {
                throw IOException("Corrupt ZIP central directory bounds")
            }

            val cdBytes = ByteArray(cdSize.toInt())
            raf.seek(cdOffset)
            raf.readFully(cdBytes)

            var pos = 0
            var declaredTotalUncompressed = 0L
            for (idx in 0 until totalEntries) {
                if (pos + 46 > cdBytes.size || readIntLE(cdBytes, pos) != CD_HEADER_SIGNATURE) {
                    throw IOException("Corrupt ZIP central directory entry at index $idx")
                }
                val versionMadeBy = readUShortLE(cdBytes, pos + 4)
                val uncompressedSize = readUIntLE(cdBytes, pos + 24)
                val nameLen = readUShortLE(cdBytes, pos + 28)
                val extraLen = readUShortLE(cdBytes, pos + 30)
                val commentLen = readUShortLE(cdBytes, pos + 32)
                val externalAttrs = readIntLE(cdBytes, pos + 38)

                if (pos + 46 + nameLen + extraLen + commentLen > cdBytes.size) {
                    throw IOException("Truncated ZIP central directory entry at index $idx")
                }

                val name = String(cdBytes, pos + 46, nameLen, StandardCharsets.UTF_8)
                validateEntryName(name)

                val hostOs = (versionMadeBy ushr 8) and 0xFF
                val unixMode = (externalAttrs ushr 16) and 0xFFFF
                if (hostOs == 3 && (unixMode and POSIX_TYPE_MASK) == POSIX_SYMLINK) {
                    throw SecurityException("ZIP archive contains forbidden symlink: $name")
                }
                // Also guard against symlink bits set regardless of hostOs marker.
                if ((unixMode and POSIX_TYPE_MASK) == POSIX_SYMLINK) {
                    throw SecurityException("ZIP archive contains forbidden symlink: $name")
                }

                declaredTotalUncompressed += uncompressedSize
                if (declaredTotalUncompressed > maxTotalBytes) {
                    throw SecurityException("ZIP declared uncompressed size exceeds $maxTotalBytes bytes")
                }

                pos += 46 + nameLen + extraLen + commentLen
            }
        }
    }

    private fun readUShortLE(buf: ByteArray, offset: Int): Int =
        (buf[offset].toInt() and 0xFF) or ((buf[offset + 1].toInt() and 0xFF) shl 8)

    private fun readIntLE(buf: ByteArray, offset: Int): Int =
        ByteBuffer.wrap(buf, offset, 4).order(ByteOrder.LITTLE_ENDIAN).int

    private fun readUIntLE(buf: ByteArray, offset: Int): Long =
        readIntLE(buf, offset).toLong() and 0xFFFFFFFFL
}
