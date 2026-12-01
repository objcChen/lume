import UIKit
import WidgetKit

@objc(LumeClipboard)
final class LumeClipboard: NSObject {
  @objc static func requiresMainQueueSetup() -> Bool { false }

  @objc func setClipboardCredentials(_ baseUrl: String, token: String, owner: String,
                                     resolver: RCTPromiseResolveBlock, rejecter: RCTPromiseRejectBlock) {
    do {
      try ClipboardStore.save(ClipboardCredentials(baseUrl: baseUrl, token: token, owner: owner))
      WidgetCenter.shared.reloadTimelines(ofKind: ClipboardStore.widgetKind)
      resolver(nil)
    } catch { rejecter("clipboard_credentials", error.localizedDescription, error) }
  }

  @objc func getClipboardCredentials(_ resolve: RCTPromiseResolveBlock, rejecter: RCTPromiseRejectBlock) {
    do {
      resolve(try ClipboardStore.load().map { ["baseUrl": $0.baseUrl, "token": $0.token, "owner": $0.owner] })
    } catch { rejecter("clipboard_credentials", error.localizedDescription, error) }
  }

  @objc func clearClipboardCredentials(_ resolve: RCTPromiseResolveBlock, rejecter: RCTPromiseRejectBlock) {
    do {
      try ClipboardStore.clear()
      WidgetCenter.shared.reloadTimelines(ofKind: ClipboardStore.widgetKind)
      resolve(nil)
    } catch { rejecter("clipboard_credentials", error.localizedDescription, error) }
  }

  @objc func openClipboardShortcut(_ kind: String, resolver: @escaping RCTPromiseResolveBlock,
                                   rejecter: @escaping RCTPromiseRejectBlock) {
    let templates = ["push": "发送到 Lume 剪贴板", "pull": "从 Lume 剪贴板粘贴"]
    DispatchQueue.main.async {
      guard let name = templates[kind],
            let file = Bundle.main.url(forResource: name, withExtension: "shortcut", subdirectory: "ClipboardShortcuts"),
            let presenter = RCTPresentedViewController() else {
        rejecter("clipboard_shortcut", "无法打开快捷指令模板", nil)
        return
      }
      let share = UIActivityViewController(activityItems: [file], applicationActivities: nil)
      share.popoverPresentationController?.sourceView = presenter.view
      share.popoverPresentationController?.sourceRect = CGRect(x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 1, height: 1)
      presenter.present(share, animated: true) { resolver(nil) }
    }
  }
}
