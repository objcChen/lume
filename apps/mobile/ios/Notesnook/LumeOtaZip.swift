import Compression
import Foundation

public enum LumeOtaZipError: LocalizedError {
  case invalidArchive(String)
  case securityViolation(String)
  case unsupportedCompression(UInt16)
  case crcMismatch(String)
  case ioFailure(String)

  public var errorDescription: String? {
    switch self {
    case .invalidArchive(let m): return "Invalid ZIP archive: \(m)"
    case .securityViolation(let m): return "ZIP security violation: \(m)"
    case .unsupportedCompression(let method): return "Unsupported ZIP compression method: \(method)"
    case .crcMismatch(let name): return "ZIP CRC-32 mismatch for entry: \(name)"
    case .ioFailure(let m): return "ZIP I/O error: \(m)"
    }
  }
}

public enum LumeOtaZip {
  public static let defaultMaxEntries = 2000
  public static let defaultMaxTotalBytes: UInt64 = 150 * 1024 * 1024

  private static let eocdSig: UInt32 = 0x06054b50
  private static let cdSig: UInt32 = 0x02014b50
  private static let lfhSig: UInt32 = 0x04034b50
  private static let posixTypeMask: UInt32 = 0xF000
  private static let posixSymlink: UInt32 = 0xA000

  private struct CentralEntry {
    let name: String
    let compressionMethod: UInt16
    let expectedCrc32: UInt32
    let compressedSize: Int
    let uncompressedSize: Int
    let localHeaderOffset: Int
    let isDirectory: Bool
  }

  /// Pure-Swift safe ZIP extractor (Stored + Deflate) using Apple's built-in Compression framework.
  /// Rejects symlinks, path traversal, absolute/backslash paths, CRC mismatches, and zip bombs.
  @discardableResult
  public static func extractSafely(
    zipURL: URL,
    to destDir: URL,
    maxEntries: Int = defaultMaxEntries,
    maxTotalBytes: UInt64 = defaultMaxTotalBytes
  ) throws -> Int {
    let data = try Data(contentsOf: zipURL, options: .mappedIfSafe)
    let entries = try parseAndValidateCentralDirectory(
      data: data,
      maxEntries: maxEntries,
      maxTotalBytes: maxTotalBytes
    )

    let fm = FileManager.default
    try fm.createDirectory(at: destDir, withIntermediateDirectories: true)
    let destCanonical = destDir.standardizedFileURL.resolvingSymlinksInPath()
    let destPrefix = destCanonical.path.hasSuffix("/") ? destCanonical.path : destCanonical.path + "/"

    var totalExtracted: UInt64 = 0

    for entry in entries {
      let targetURL = destCanonical.appendingPathComponent(entry.name).standardizedFileURL
      if !targetURL.path.hasPrefix(destPrefix) {
        throw LumeOtaZipError.securityViolation("Path traversal detected: \(entry.name)")
      }

      if entry.isDirectory {
        try fm.createDirectory(at: targetURL, withIntermediateDirectories: true)
        continue
      }

      let parentURL = targetURL.deletingLastPathComponent()
      try fm.createDirectory(at: parentURL, withIntermediateDirectories: true)

      let lfhOffset = entry.localHeaderOffset
      guard lfhOffset + 30 <= data.count, readUInt32LE(data, lfhOffset) == lfhSig else {
        throw LumeOtaZipError.invalidArchive("Corrupt local file header for \(entry.name)")
      }
      let lfhNameLen = Int(readUInt16LE(data, lfhOffset + 26))
      let lfhExtraLen = Int(readUInt16LE(data, lfhOffset + 28))
      let dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen
      let dataEnd = dataStart + entry.compressedSize
      guard dataStart >= lfhOffset + 30, dataEnd <= data.count else {
        throw LumeOtaZipError.invalidArchive("Truncated entry payload for \(entry.name)")
      }

      let compressedSlice = data.subdata(in: dataStart..<dataEnd)
      let extracted: Data
      switch entry.compressionMethod {
      case 0:
        extracted = compressedSlice
      case 8:
        extracted = try inflateRawDeflate(
          compressedSlice,
          maxOutputBytes: Int(min(maxTotalBytes - totalExtracted, UInt64(Int.max)))
        )
      default:
        throw LumeOtaZipError.unsupportedCompression(entry.compressionMethod)
      }

      totalExtracted += UInt64(extracted.count)
      if totalExtracted > maxTotalBytes {
        throw LumeOtaZipError.securityViolation("Uncompressed output exceeds \(maxTotalBytes) bytes")
      }

      let actualCrc = crc32(extracted)
      if actualCrc != entry.expectedCrc32 {
        throw LumeOtaZipError.crcMismatch(entry.name)
      }

      try extracted.write(to: targetURL, options: .atomic)
    }

    return entries.count
  }

  public static func validateEntryName(_ rawName: String) throws -> String {
    if rawName.isEmpty {
      throw LumeOtaZipError.securityViolation("Empty entry name")
    }
    if rawName.contains("\0") {
      throw LumeOtaZipError.securityViolation("NUL byte in entry name")
    }
    if rawName.contains("\\") {
      throw LumeOtaZipError.securityViolation("Backslash in entry name: \(rawName)")
    }
    if rawName.hasPrefix("/") {
      throw LumeOtaZipError.securityViolation("Absolute path in entry name: \(rawName)")
    }
    if rawName.count >= 2 {
      let second = rawName[rawName.index(after: rawName.startIndex)]
      if second == ":" {
        throw LumeOtaZipError.securityViolation("Drive letter path in entry name: \(rawName)")
      }
    }
    for segment in rawName.split(separator: "/", omittingEmptySubsequences: false) {
      if segment == ".." {
        throw LumeOtaZipError.securityViolation("Parent traversal in entry name: \(rawName)")
      }
    }
    return rawName
  }

  private static func parseAndValidateCentralDirectory(
    data: Data,
    maxEntries: Int,
    maxTotalBytes: UInt64
  ) throws -> [CentralEntry] {
    guard data.count >= 22 else {
      throw LumeOtaZipError.invalidArchive("File too small")
    }

    let minPos = max(0, data.count - 65557)
    var eocdPos: Int? = nil
    var cursor = data.count - 22
    while cursor >= minPos {
      if readUInt32LE(data, cursor) == eocdSig {
        let commentLen = Int(readUInt16LE(data, cursor + 20))
        if cursor + 22 + commentLen == data.count {
          eocdPos = cursor
          break
        }
      }
      cursor -= 1
    }

    guard let eocd = eocdPos else {
      throw LumeOtaZipError.invalidArchive("EOCD record not found")
    }

    let totalEntries = Int(readUInt16LE(data, eocd + 10))
    let cdSize = Int(readUInt32LE(data, eocd + 12))
    let cdOffset = Int(readUInt32LE(data, eocd + 16))

    guard totalEntries > 0, totalEntries <= maxEntries else {
      throw LumeOtaZipError.securityViolation("Invalid or excessive entry count: \(totalEntries)")
    }
    guard cdOffset >= 0, cdSize >= 0, cdOffset + cdSize <= data.count else {
      throw LumeOtaZipError.invalidArchive("Corrupt central directory bounds")
    }

    var entries: [CentralEntry] = []
    entries.reserveCapacity(totalEntries)
    var pos = cdOffset
    var declaredTotal: UInt64 = 0

    for idx in 0..<totalEntries {
      guard pos + 46 <= cdOffset + cdSize, readUInt32LE(data, pos) == cdSig else {
        throw LumeOtaZipError.invalidArchive("Corrupt central directory entry at index \(idx)")
      }
      let method = readUInt16LE(data, pos + 10)
      let crc = readUInt32LE(data, pos + 16)
      let compSize = Int(readUInt32LE(data, pos + 20))
      let uncompSize = Int(readUInt32LE(data, pos + 24))
      let nameLen = Int(readUInt16LE(data, pos + 28))
      let extraLen = Int(readUInt16LE(data, pos + 30))
      let commentLen = Int(readUInt16LE(data, pos + 32))
      let externalAttrs = readUInt32LE(data, pos + 38)
      let localOffset = Int(readUInt32LE(data, pos + 42))

      guard pos + 46 + nameLen + extraLen + commentLen <= cdOffset + cdSize else {
        throw LumeOtaZipError.invalidArchive("Truncated central directory entry at index \(idx)")
      }

      let nameData = data.subdata(in: (pos + 46)..<(pos + 46 + nameLen))
      guard let rawName = String(data: nameData, encoding: .utf8) else {
        throw LumeOtaZipError.invalidArchive("Non-UTF8 entry name at index \(idx)")
      }
      let name = try validateEntryName(rawName)

      let unixMode = (externalAttrs >> 16) & 0xFFFF
      if (unixMode & posixTypeMask) == posixSymlink {
        throw LumeOtaZipError.securityViolation("Forbidden symlink entry: \(name)")
      }

      declaredTotal += UInt64(uncompSize)
      if declaredTotal > maxTotalBytes {
        throw LumeOtaZipError.securityViolation("Declared uncompressed size exceeds \(maxTotalBytes) bytes")
      }

      entries.append(
        CentralEntry(
          name: name,
          compressionMethod: method,
          expectedCrc32: crc,
          compressedSize: compSize,
          uncompressedSize: uncompSize,
          localHeaderOffset: localOffset,
          isDirectory: name.hasSuffix("/")
        )
      )

      pos += 46 + nameLen + extraLen + commentLen
    }

    return entries
  }

  private static func inflateRawDeflate(_ input: Data, maxOutputBytes: Int) throws -> Data {
    if input.isEmpty { return Data() }

    var stream = compression_stream(
      dst_ptr: UnsafeMutablePointer<UInt8>.allocate(capacity: 1),
      dst_size: 0,
      src_ptr: UnsafePointer<UInt8>(bitPattern: 1)!,
      src_size: 0,
      state: nil
    )
    stream.dst_ptr.deallocate()

    let initStatus = compression_stream_init(&stream, COMPRESSION_STREAM_DECODE, COMPRESSION_ZLIB)
    guard initStatus == COMPRESSION_STATUS_OK else {
      throw LumeOtaZipError.ioFailure("compression_stream_init failed")
    }
    defer { compression_stream_destroy(&stream) }

    let chunkSize = 64 * 1024
    let dstBuffer = UnsafeMutablePointer<UInt8>.allocate(capacity: chunkSize)
    defer { dstBuffer.deallocate() }

    var output = Data()

    try input.withUnsafeBytes { rawBuf in
      guard let base = rawBuf.bindMemory(to: UInt8.self).baseAddress else { return }
      stream.src_ptr = base
      stream.src_size = input.count

      while true {
        stream.dst_ptr = dstBuffer
        stream.dst_size = chunkSize

        let flags = Int32(COMPRESSION_STREAM_FINALIZE.rawValue)
        let status = compression_stream_process(&stream, flags)
        let produced = chunkSize - stream.dst_size

        if produced > 0 {
          if output.count + produced > maxOutputBytes {
            throw LumeOtaZipError.securityViolation("Deflate output exceeded size limit")
          }
          output.append(dstBuffer, count: produced)
        }

        if status == COMPRESSION_STATUS_END {
          break
        } else if status == COMPRESSION_STATUS_ERROR {
          throw LumeOtaZipError.invalidArchive("Deflate decompression failed")
        } else if produced == 0 && stream.src_size == 0 {
          throw LumeOtaZipError.invalidArchive("Unexpected end of deflate stream")
        }
      }
    }

    return output
  }

  private static let crcTable: [UInt32] = {
    (0..<256).map { i -> UInt32 in
      var c = UInt32(i)
      for _ in 0..<8 {
        c = (c & 1) != 0 ? (0xEDB88320 ^ (c >> 1)) : (c >> 1)
      }
      return c
    }
  }()

  public static func crc32(_ data: Data) -> UInt32 {
    var crc: UInt32 = 0xFFFFFFFF
    for byte in data {
      let idx = Int((crc ^ UInt32(byte)) & 0xFF)
      crc = crcTable[idx] ^ (crc >> 8)
    }
    return crc ^ 0xFFFFFFFF
  }

  private static func readUInt16LE(_ data: Data, _ offset: Int) -> UInt16 {
    UInt16(data[offset]) | (UInt16(data[offset + 1]) << 8)
  }

  private static func readUInt32LE(_ data: Data, _ offset: Int) -> UInt32 {
    UInt32(data[offset])
      | (UInt32(data[offset + 1]) << 8)
      | (UInt32(data[offset + 2]) << 16)
      | (UInt32(data[offset + 3]) << 24)
  }
}
