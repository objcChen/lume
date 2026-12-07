import AppIntents
import Foundation
import UIKit
import WidgetKit
import SwiftUI

private struct CloudItem: Decodable {
  let kind: String
  let name: String?
  let content: String?
  let deviceName: String
  let expiresAt: String?

  var expiry: Date? {
    guard let expiresAt else { return nil }
    let format = ISO8601DateFormatter()
    format.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return format.date(from: expiresAt) ?? ISO8601DateFormatter().date(from: expiresAt)
  }
}

private final class ClipboardConnection: NSObject, URLSessionTaskDelegate {
  static let shared: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.timeoutIntervalForRequest = 4
    config.timeoutIntervalForResource = 4
    config.urlCache = nil
    config.httpShouldSetCookies = false
    return URLSession(configuration: config, delegate: ClipboardConnection(), delegateQueue: nil)
  }()

  func urlSession(_ session: URLSession, task: URLSessionTask,
                  willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                  completionHandler: @escaping (URLRequest?) -> Void) {
    completionHandler(nil)
  }

  static func latest() async throws -> CloudItem? {
    guard let credentials = try ClipboardStore.load(), let url = credentials.endpoint else {
      throw ClipboardFailure("请先在 Lume 设置中启用剪贴板")
    }
    var request = URLRequest(url: url.appendingPathComponent("item"))
    request.setValue("Bearer " + credentials.token, forHTTPHeaderField: "Authorization")
    let data: Data
    let response: URLResponse
    do { (data, response) = try await shared.data(for: request) }
    catch { throw ClipboardFailure("网络连接失败或请求超时") }
    guard try ClipboardStore.load() == credentials else { throw ClipboardFailure("剪贴板账号已切换") }
    switch (response as? HTTPURLResponse)?.statusCode {
    case 204: return nil
    case 401: throw ClipboardFailure("剪贴板凭证已失效，请在 Lume 设置中重新同步")
    case 200:
      guard let value = try? JSONDecoder().decode(CloudItem.self, from: data),
            (value.kind == "file" && value.name?.isEmpty == false) ||
              (value.kind == "text" && value.content?.isEmpty == false && (value.content?.utf8.count ?? 0) <= 65536) else {
        throw ClipboardFailure("剪贴板服务响应无效")
      }
      if value.expiresAt != nil && (value.expiry ?? .distantPast) <= Date() { return nil }
      return value
    default: throw ClipboardFailure("剪贴板服务暂不可用")
    }
  }
}

private struct ClipboardEntry: TimelineEntry {
  let date: Date
  let preview: String
  let device: String
  var file = false
  var feedback: String?
  // Cache an OS refusal so subsequent taps can copy in the foreground immediately.
  var needsForegroundCopy: Bool {
    UserDefaults.standard.string(forKey: "clipboardForegroundSystemVersion")
      == ProcessInfo.processInfo.operatingSystemVersionString
  }

  static func empty(at date: Date) -> Self {
    Self(date: date, preview: "云端剪贴板为空", device: "")
  }
}

private struct ClipboardProvider: TimelineProvider {
  func placeholder(in context: Context) -> ClipboardEntry {
    ClipboardEntry(date: Date(), preview: "最新文本", device: "Lume")
  }

  func getSnapshot(in context: Context, completion: @escaping (ClipboardEntry) -> Void) {
    if context.isPreview { completion(placeholder(in: context)); return }
    Task { completion(await timeline().entries[0]) }
  }

  func getTimeline(in context: Context, completion: @escaping (Timeline<ClipboardEntry>) -> Void) {
    Task { completion(await timeline()) }
  }

  private func timeline() async -> Timeline<ClipboardEntry> {
    let now = Date()
    var entries: [ClipboardEntry]
    do {
      if let value = try await ClipboardConnection.latest() {
        entries = [ClipboardEntry(date: now, preview: String((value.kind == "file" ? value.name ?? "" : value.content ?? "").prefix(160)), device: value.deviceName, file: value.kind == "file")]
        if let expiry = value.expiry { entries.append(.empty(at: expiry)) }
      } else {
        entries = [.empty(at: now)]
      }
    } catch {
      entries = [ClipboardEntry(date: now, preview: error.localizedDescription, device: "")]
    }
    let defaults = UserDefaults.standard
    if now.timeIntervalSince1970 - defaults.double(forKey: "clipboardFeedbackAt") < 30 {
      entries[0].feedback = defaults.string(forKey: "clipboardFeedback")
      let clearAt = now.addingTimeInterval(30)
      if entries.count == 1 || clearAt < entries[1].date {
        entries.insert(ClipboardEntry(date: clearAt, preview: entries[0].preview, device: entries[0].device, file: entries[0].file), at: 1)
      }
    }
    return Timeline(entries: entries, policy: .after(now.addingTimeInterval(900)))
  }
}

@available(iOSApplicationExtension 17.0, *)
struct CopyCloudClipboardIntent: AppIntent {
  static var title: LocalizedStringResource = "复制最新剪贴板"
  static var authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

  @MainActor
  func perform() async throws -> some IntentResult {
    let message: String
    var needsForeground = false
    do {
      if let latest = try await ClipboardConnection.latest() {
        if latest.kind == "file" {
          message = "请点「查看文件」打开剪贴板"
        } else if let text = latest.content {
          let pasteboard = UIPasteboard.general
          let count = pasteboard.changeCount
          pasteboard.string = text
          needsForeground = pasteboard.changeCount == count
          message = needsForeground ? "请点「打开并复制」" : "已复制"
        } else { throw ClipboardFailure("剪贴板服务响应无效") }
      } else {
        message = "云端剪贴板为空"
      }
    } catch { message = error.localizedDescription }
    if needsForeground {
      UserDefaults.standard.set(ProcessInfo.processInfo.operatingSystemVersionString,
                                forKey: "clipboardForegroundSystemVersion")
    }
    UserDefaults.standard.set(message, forKey: "clipboardFeedback")
    UserDefaults.standard.set(Date().timeIntervalSince1970, forKey: "clipboardFeedbackAt")
    WidgetCenter.shared.reloadTimelines(ofKind: ClipboardStore.widgetKind)
    return .result()
  }
}

@available(iOSApplicationExtension 17.0, *)
struct RefreshCloudClipboardIntent: AppIntent {
  static var title: LocalizedStringResource = "刷新云端剪贴板"
  static var authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

  @MainActor
  func perform() async throws -> some IntentResult {
    UserDefaults.standard.removeObject(forKey: "clipboardFeedback")
    UserDefaults.standard.removeObject(forKey: "clipboardFeedbackAt")
    WidgetCenter.shared.reloadTimelines(ofKind: ClipboardStore.widgetKind)
    return .result()
  }
}

@available(iOSApplicationExtension 17.0, *)
private struct ClipboardWidgetView: View {
  @Environment(\.widgetFamily) private var family
  let entry: ClipboardEntry

  private var accentGreen: Color {
    Color(red: 0.0, green: 0.56, blue: 0.24)
  }

  private var compact: Bool {
    family == .systemSmall
  }

  var body: some View {
    VStack(alignment: .leading, spacing: compact ? 6 : 8) {
      // Header bar with refresh button
      HStack(spacing: 5) {
        Image(systemName: entry.file ? "doc.fill" : "doc.on.clipboard.fill")
          .font(.system(size: compact ? 10 : 11, weight: .semibold))
          .foregroundStyle(accentGreen)
        Text(entry.feedback ?? (entry.device.isEmpty ? "Lume 剪贴板" : entry.device))
          .font(.system(size: compact ? 10 : 11, weight: .semibold))
          .foregroundStyle(entry.feedback != nil ? accentGreen : .secondary)
          .lineLimit(1)
        Spacer(minLength: 0)
        Button(intent: RefreshCloudClipboardIntent()) {
          Image(systemName: "arrow.clockwise")
            .font(.system(size: compact ? 10.5 : 11.5, weight: .semibold))
            .foregroundStyle(.secondary)
            .frame(width: 22, height: 22)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("刷新")
      }

      // Preview box
      Link(destination: URL(string: "lume://clipboard/open")!) {
        Text(entry.preview)
          .font(.system(size: compact ? 11 : 12.5))
          .foregroundStyle(.primary)
          .lineLimit(compact ? 2 : 3)
          .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
          .padding(.horizontal, 9)
          .padding(.vertical, compact ? 6 : 8)
          .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
              .fill(Color.primary.opacity(0.06))
          )
          .privacySensitive()
      }

      // Icon action buttons
      HStack(spacing: compact ? 6 : 8) {
        Link(destination: URL(string: "lume://clipboard/push")!) {
          Image(systemName: "arrow.up.to.line")
            .font(.system(size: compact ? 13 : 14, weight: .semibold))
            .foregroundStyle(.primary)
            .frame(maxWidth: .infinity)
            .padding(.vertical, compact ? 7 : 8)
            .background(
              RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(Color.primary.opacity(0.09))
            )
        }
        .accessibilityLabel("推送")

        if entry.file {
          Link(destination: URL(string: "lume://clipboard/open")!) {
            primaryActionIcon("doc.text.fill")
          }
          .accessibilityLabel("查看文件")
        } else if entry.needsForegroundCopy {
          Link(destination: URL(string: "lume://clipboard/pull")!) {
            primaryActionIcon("doc.on.doc.fill")
          }
          .accessibilityLabel("打开并复制")
        } else {
          Button(intent: CopyCloudClipboardIntent()) {
            primaryActionIcon("doc.on.doc.fill")
          }
          .buttonStyle(.plain)
          .accessibilityLabel("复制最新")
        }
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    .containerBackground(.background, for: .widget)
  }

  private func primaryActionIcon(_ systemName: String) -> some View {
    Image(systemName: systemName)
      .font(.system(size: compact ? 13 : 14, weight: .semibold))
      .foregroundStyle(.primary)
      .frame(maxWidth: .infinity)
      .padding(.vertical, compact ? 7 : 8)
      .background(
        RoundedRectangle(cornerRadius: 10, style: .continuous)
          .fill(Color.primary.opacity(0.15))
          .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
              .stroke(Color.primary.opacity(0.10), lineWidth: 0.75)
          )
      )
  }
}

@available(iOSApplicationExtension 17.0, *)
struct ClipboardWidget: Widget {
  var body: some WidgetConfiguration {
    StaticConfiguration(kind: ClipboardStore.widgetKind, provider: ClipboardProvider()) { entry in
      ClipboardWidgetView(entry: entry)
    }
    .configurationDisplayName("Lume 剪贴板")
    .description("查看、复制或推送跨设备文本。")
    .supportedFamilies([.systemSmall, .systemMedium])
  }
}
