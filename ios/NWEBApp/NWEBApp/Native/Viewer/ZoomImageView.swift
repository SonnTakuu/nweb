import SwiftUI
import UIKit

/// V1 里的一页图：UIScrollView 承载捏合缩放、双击放大／还原、放大后拖动；单击回报给外面（显隐控件）。
/// 放大倍数回报给外面：放大时不响应下滑关闭。图本身由外面给（先缩略图→预览→放大后再换原图）。
struct ZoomImageView: UIViewRepresentable {
    let image: UIImage?
    var onTap: () -> Void
    var onZoom: (CGFloat) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> UIScrollView {
        let sv = UIScrollView()
        sv.delegate = context.coordinator
        sv.minimumZoomScale = 1
        sv.maximumZoomScale = 6
        sv.showsHorizontalScrollIndicator = false
        sv.showsVerticalScrollIndicator = false
        sv.bouncesZoom = true
        sv.contentInsetAdjustmentBehavior = .never
        sv.backgroundColor = .clear
        let iv = UIImageView()
        iv.contentMode = .scaleAspectFit
        sv.addSubview(iv)
        context.coordinator.imageView = iv
        let dbl = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.doubleTap(_:)))
        dbl.numberOfTapsRequired = 2
        let one = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.singleTap))
        one.require(toFail: dbl)
        sv.addGestureRecognizer(dbl)
        sv.addGestureRecognizer(one)
        return sv
    }

    func updateUIView(_ sv: UIScrollView, context: Context) {
        context.coordinator.parent = self
        let c = context.coordinator
        if c.imageView.image !== image {
            let hadImage = c.imageView.image != nil
            c.imageView.image = image
            if !hadImage { sv.zoomScale = 1 }
        }
        c.layout(sv)
    }

    final class Coordinator: NSObject, UIScrollViewDelegate {
        var parent: ZoomImageView
        var imageView = UIImageView()
        private var lastBounds: CGRect = .zero
        init(_ p: ZoomImageView) { parent = p }

        func viewForZooming(in scrollView: UIScrollView) -> UIView? { imageView }

        func layout(_ sv: UIScrollView) {
            guard sv.bounds.size != .zero else { return }
            if sv.zoomScale == 1 || lastBounds != sv.bounds {
                sv.zoomScale = 1
                imageView.frame = CGRect(origin: .zero, size: sv.bounds.size)   // scaleAspectFit 自己按比例居中
                sv.contentSize = sv.bounds.size
            }
            lastBounds = sv.bounds
        }

        func scrollViewDidZoom(_ sv: UIScrollView) {
            // 放大后内容小于视口的那一边保持居中
            let dx = max(0, (sv.bounds.width - sv.contentSize.width) / 2)
            let dy = max(0, (sv.bounds.height - sv.contentSize.height) / 2)
            sv.contentInset = UIEdgeInsets(top: dy, left: dx, bottom: dy, right: dx)
            parent.onZoom(sv.zoomScale)
        }

        @objc func singleTap() { parent.onTap() }

        @objc func doubleTap(_ g: UITapGestureRecognizer) {
            guard let sv = g.view as? UIScrollView else { return }
            if sv.zoomScale > 1.01 {
                sv.setZoomScale(1, animated: true)
            } else {
                let p = g.location(in: imageView)
                let s: CGFloat = 3
                let w = sv.bounds.width / s, h = sv.bounds.height / s
                sv.zoom(to: CGRect(x: p.x - w / 2, y: p.y - h / 2, width: w, height: h), animated: true)
            }
        }
    }
}

/// 一页：先缩略图（列表里已有、立刻出）→ 预览 → 放大后再换原图。
struct ViewerPage: View {
    let item: PhotoItem
    let isCurrent: Bool
    var onTap: () -> Void
    var onZoom: (CGFloat) -> Void
    @State private var shown: UIImage?
    @State private var tier = 0            // 0 无 1 缩略图 2 预览 3 原图
    @State private var zoom: CGFloat = 1

    var body: some View {
        ZoomImageView(image: shown, onTap: onTap) { z in
            zoom = z
            if isCurrent { onZoom(z) }
        }
        .overlay { if shown == nil { ProgressView().tint(.white) } }
        .task(id: item.id) { await loadBase() }
        .task(id: zoom > 1.4) { if zoom > 1.4 { await loadOriginal() } }
        .accessibilityLabel(Text(item.isVideo ? "Video" : "Photo"))
    }

    private func loadBase() async {
        let cache = ViewerImageCache.shared
        if let t = await cache.image(item.thumb, maxPixel: 600), tier < 1 { shown = t; tier = 1 }
        if let p = await cache.image(item.preview, maxPixel: 2200), tier < 2 { shown = p; tier = 2 }
    }

    private func loadOriginal() async {
        guard !item.isVideo, tier < 3 else { return }
        let o = item.thumb.replacingOccurrences(of: "size=thumb", with: "size=original")
        if let img = await ViewerImageCache.shared.image(o, maxPixel: 4096) { shown = img; tier = 3 }
    }
}
