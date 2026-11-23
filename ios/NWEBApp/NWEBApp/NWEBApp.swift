import SwiftUI

/// NWEB iOS 外壳：SwiftUI 生命周期 + 一个铺满全屏的 WKWebView，承载现有网页前端。
@main
struct NWEBApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    init() {
        AudioSessionExperiment.shared.start()
    }

    var body: some Scene {
        WindowGroup {
            WebScreen()
                .ignoresSafeArea()
        }
    }
}

struct WebScreen: UIViewControllerRepresentable {
    func makeUIViewController(context: Context) -> WebViewController {
        WebViewController()
    }

    func updateUIViewController(_ controller: WebViewController, context: Context) {}
}
