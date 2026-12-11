import SwiftUI

/// NWEB iOS 外壳：SwiftUI 生命周期 + 一个铺满全屏的 WKWebView，承载现有网页前端。
@main
struct NWEBApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    init() {
        AudioSessionExperiment.shared.start()
        MainActor.assumeIsolated { NWEBNativePages.configure() }
    }

    var body: some Scene {
        WindowGroup {
            WebScreen()
                .ignoresSafeArea()
                // T-113：点灵动岛、锁屏卡或「去处理」→ 回到那件事所在的原页面（和点通知走同一条入口）。
                .onOpenURL { url in
                    guard let path = JobLink.path(from: url) else { return }
                    NWEBPushCenter.shared.handleOpen(["kind": "job.activity", "url": path], via: "activity")
                }
        }
    }
}

struct WebScreen: UIViewControllerRepresentable {
    func makeUIViewController(context: Context) -> WebViewController {
        WebViewController()
    }

    func updateUIViewController(_ controller: WebViewController, context: Context) {}
}
