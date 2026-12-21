import CoreGraphics

enum WindowCaptureGeometry {
    static func isValid(_ bounds: CGRect) -> Bool {
        !bounds.isInfinite && !bounds.isNull
            && [bounds.origin.x, bounds.origin.y, bounds.width, bounds.height, bounds.maxX, bounds.maxY].allSatisfy(\.isFinite)
            && bounds.size.width > 0 && bounds.size.height > 0
    }

    static func matchesFullWindow(pixelSize: CGSize, bounds: CGRect) -> Bool {
        guard
            isValid(bounds), pixelSize.width.isFinite, pixelSize.height.isFinite,
            pixelSize.width > 0, pixelSize.height > 0 else { return false }
        let scale = min(pixelSize.width / bounds.width, pixelSize.height / bounds.height)
        return abs(pixelSize.width - bounds.width * scale) <= 2
            && abs(pixelSize.height - bounds.height * scale) <= 2
    }

    static func capture(
        bounds: CGRect, displayBounds: [CGRect],
        hardware: () -> CGImage?, fullWindow: () -> CGImage?
    ) -> CGImage? {
        guard isValid(bounds) else { return nil }
        if
            displayBounds.contains(where: { $0.contains(bounds) }),
            let image = hardware(), matchesFullWindow(pixelSize: size(of: image), bounds: bounds) {
            return image
        }
        guard
            let image = fullWindow(),
            matchesFullWindow(pixelSize: size(of: image), bounds: bounds) else { return nil }
        return image
    }

    static func activeDisplayBounds() -> [CGRect] {
        var count: UInt32 = 0
        guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else { return [] }
        var displays = [CGDirectDisplayID](repeating: 0, count: Int(count))
        guard CGGetActiveDisplayList(count, &displays, &count) == .success else { return [] }
        return displays.prefix(Int(count)).map { CGDisplayBounds($0) }
    }

    static func size(of image: CGImage) -> CGSize {
        CGSize(width: image.width, height: image.height)
    }
}
