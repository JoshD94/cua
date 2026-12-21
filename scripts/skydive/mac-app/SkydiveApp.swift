import AppKit
import ApplicationServices
import AVFoundation
import CoreGraphics
import Foundation
import Speech
import Vision

final class NonActivatingPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

struct OverlayItem {
    let kind: String
    let shape: String
    let x: CGFloat
    let y: CGFloat
    let w: CGFloat
    let h: CGFloat
    let r: CGFloat
    let x2: CGFloat
    let y2: CGFloat
    let points: [CGPoint]
    let text: String
    let colorName: String
    let createdAt: TimeInterval
}

final class SkydiveCanvasView: NSView {
    var items: [OverlayItem] = [] {
        didSet { needsDisplay = true }
    }

    override var isFlipped: Bool { true }

    private func paletteColor(_ name: String) -> NSColor {
        switch name.lowercased() {
        case "amber", "yellow", "orange":
            return NSColor(calibratedRed: 0.98, green: 0.68, blue: 0.22, alpha: 1.0)
        case "cyan", "blue":
            return NSColor(calibratedRed: 0.32, green: 0.78, blue: 0.98, alpha: 1.0)
        case "green", "emerald":
            return NSColor(calibratedRed: 0.24, green: 0.84, blue: 0.58, alpha: 1.0)
        default:
            return NSColor(calibratedRed: 0.98, green: 0.40, blue: 0.38, alpha: 1.0)
        }
    }

    private func drawPillLabel(_ text: String, at origin: CGPoint, accent: NSColor) {
        guard !text.isEmpty else { return }
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 12, weight: .medium),
            .foregroundColor: NSColor.white.withAlphaComponent(0.96)
        ]
        let str = NSAttributedString(string: text, attributes: attrs)
        let sz = str.size()
        let padX: CGFloat = 10
        let padY: CGFloat = 5
        let rect = CGRect(
            x: max(12, min(bounds.width - sz.width - padX * 2 - 12, origin.x)),
            y: max(36, min(bounds.height - sz.height - padY * 2 - 12, origin.y)),
            width: sz.width + padX * 2,
            height: sz.height + padY * 2
        )
        let shadow = NSShadow()
        shadow.shadowColor = NSColor.black.withAlphaComponent(0.28)
        shadow.shadowBlurRadius = 10
        shadow.shadowOffset = NSSize(width: 0, height: -2)
        shadow.set()
        let path = NSBezierPath(roundedRect: rect, xRadius: 9, yRadius: 9)
        NSColor(calibratedRed: 0.10, green: 0.11, blue: 0.14, alpha: 0.88).setFill()
        path.fill()
        accent.withAlphaComponent(0.65).setStroke()
        path.lineWidth = 1.2
        path.stroke()
        NSShadow().set()
        str.draw(at: CGPoint(x: rect.minX + padX, y: rect.minY + padY))
    }

    private func drawAnchoredBubble(_ item: OverlayItem) {
        let maxW: CGFloat = 320
        let padX: CGFloat = 16
        let padY: CGFloat = 11
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineSpacing = 3
        let bodyAttrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 13.5, weight: .regular),
            .foregroundColor: NSColor.white.withAlphaComponent(0.95),
            .paragraphStyle: paragraph
        ]
        let bodyRect = (item.text as NSString).boundingRect(
            with: NSSize(width: maxW - padX * 2, height: 220),
            options: [.usesLineFragmentOrigin, .usesFontLeading],
            attributes: bodyAttrs
        )
        let w = max(140, min(maxW, ceil(bodyRect.width) + padX * 2 + 4))
        let h = ceil(bodyRect.height) + padY * 2 + 2
        var ox = (item.x / 1000.0) * bounds.width + 18
        var oy = (item.y / 1000.0) * bounds.height - h / 2
        if ox + w > bounds.width - 18 {
            ox = (item.x / 1000.0) * bounds.width - w - 18
        }
        ox = max(18, min(bounds.width - w - 18, ox))
        oy = max(56, min(bounds.height - h - 40, oy))

        let rect = CGRect(x: ox, y: oy, width: w, height: h)
        let shadow = NSShadow()
        shadow.shadowColor = NSColor.black.withAlphaComponent(0.34)
        shadow.shadowBlurRadius = 22
        shadow.shadowOffset = NSSize(width: 0, height: -6)
        shadow.set()

        let bgPath = NSBezierPath(roundedRect: rect, xRadius: 16, yRadius: 16)
        NSColor(calibratedRed: 0.11, green: 0.12, blue: 0.15, alpha: 0.88).setFill()
        bgPath.fill()
        NSColor.white.withAlphaComponent(0.15).setStroke()
        bgPath.lineWidth = 1.0
        bgPath.stroke()
        NSShadow().set()

        (item.text as NSString).draw(
            in: CGRect(x: rect.minX + padX, y: rect.minY + padY, width: w - padX * 2, height: ceil(bodyRect.height) + 4),
            withAttributes: bodyAttrs
        )
    }

    override func draw(_ dirtyRect: NSRect) {
        NSColor.clear.setFill()
        dirtyRect.fill()

        for item in items {
            if item.kind == "bubble" {
                drawAnchoredBubble(item)
                continue
            }
            let color = paletteColor(item.colorName)
            let px = (item.x / 1000.0) * bounds.width
            let py = (item.y / 1000.0) * bounds.height

            let glow = NSShadow()
            glow.shadowColor = color.withAlphaComponent(0.42)
            glow.shadowBlurRadius = 10
            glow.shadowOffset = .zero
            glow.set()

            if item.shape == "circle" {
                let rad = max(18, (item.r > 0 ? item.r : 34) * (bounds.width / 1000.0))
                let rect = CGRect(x: px - rad, y: py - rad, width: rad * 2, height: rad * 2)
                let path = NSBezierPath(ovalIn: rect)
                color.withAlphaComponent(0.10).setFill()
                path.fill()
                color.setStroke()
                path.lineWidth = 2.8
                path.stroke()
                NSShadow().set()
                drawPillLabel(item.text, at: CGPoint(x: rect.minX, y: rect.minY - 30), accent: color)
            } else if item.shape == "box" || item.shape == "highlight" {
                let bw = max(32, (item.w > 0 ? item.w : 110) * (bounds.width / 1000.0))
                let bh = max(24, (item.h > 0 ? item.h : 44) * (bounds.height / 1000.0))
                let rect = CGRect(x: px - bw / 2, y: py - bh / 2, width: bw, height: bh)
                let path = NSBezierPath(roundedRect: rect, xRadius: 11, yRadius: 11)
                color.withAlphaComponent(0.10).setFill()
                path.fill()
                color.setStroke()
                path.lineWidth = 2.6
                path.stroke()
                NSShadow().set()
                drawPillLabel(item.text, at: CGPoint(x: rect.minX, y: rect.minY - 30), accent: color)
            } else if item.shape == "arrow" {
                let p2x = (item.x2 / 1000.0) * bounds.width
                let p2y = (item.y2 / 1000.0) * bounds.height
                let line = NSBezierPath()
                line.move(to: CGPoint(x: px, y: py))
                line.line(to: CGPoint(x: p2x, y: p2y))
                line.lineWidth = 2.8
                line.lineCapStyle = .round
                color.setStroke()
                line.stroke()

                let angle = atan2(p2y - py, p2x - px)
                let headLen: CGFloat = 13
                let spread: CGFloat = 0.44
                let head = NSBezierPath()
                head.move(to: CGPoint(x: p2x, y: p2y))
                head.line(to: CGPoint(x: p2x - headLen * cos(angle - spread), y: p2y - headLen * sin(angle - spread)))
                head.line(to: CGPoint(x: p2x - headLen * cos(angle + spread), y: p2y - headLen * sin(angle + spread)))
                head.close()
                color.setFill()
                head.fill()
                NSShadow().set()
                drawPillLabel(item.text, at: CGPoint(x: px - 16, y: py - 30), accent: color)
            } else if item.shape == "path" && item.points.count >= 2 {
                let path = NSBezierPath()
                let first = item.points[0]
                path.move(to: CGPoint(x: (first.x / 1000.0) * bounds.width, y: (first.y / 1000.0) * bounds.height))
                for pt in item.points.dropFirst() {
                    path.line(to: CGPoint(x: (pt.x / 1000.0) * bounds.width, y: (pt.y / 1000.0) * bounds.height))
                }
                path.lineWidth = 3.0
                path.lineCapStyle = .round
                path.lineJoinStyle = .round
                color.setStroke()
                path.stroke()
                NSShadow().set()
                drawPillLabel(
                    item.text,
                    at: CGPoint(x: (first.x / 1000.0) * bounds.width, y: (first.y / 1000.0) * bounds.height - 28),
                    accent: color
                )
            } else if item.shape == "badge" {
                NSShadow().set()
                let attrs: [NSAttributedString.Key: Any] = [
                    .font: NSFont.monospacedDigitSystemFont(ofSize: 11.5, weight: .bold),
                    .foregroundColor: NSColor.white
                ]
                let label = NSAttributedString(string: item.text, attributes: attrs)
                let sz = label.size()
                let bw = max(20, ceil(sz.width) + 10)
                let bh = max(18, ceil(sz.height) + 4)
                let rect = CGRect(
                    x: max(4, min(bounds.width - bw - 4, px - bw / 2)),
                    y: max(28, min(bounds.height - bh - 4, py - bh / 2)),
                    width: bw,
                    height: bh
                )
                let bg = NSBezierPath(roundedRect: rect, xRadius: 6, yRadius: 6)
                NSColor(calibratedRed: 0.08, green: 0.42, blue: 0.68, alpha: 0.92).setFill()
                bg.fill()
                NSColor.white.withAlphaComponent(0.75).setStroke()
                bg.lineWidth = 1.0
                bg.stroke()
                label.draw(at: CGPoint(x: rect.minX + (bw - sz.width) / 2, y: rect.minY + (bh - sz.height) / 2))
            } else {
                let outer = NSBezierPath(ovalIn: CGRect(x: px - 12, y: py - 12, width: 24, height: 24))
                color.withAlphaComponent(0.20).setFill()
                outer.fill()
                let inner = NSBezierPath(ovalIn: CGRect(x: px - 5, y: py - 5, width: 10, height: 10))
                color.setFill()
                inner.fill()
                NSShadow().set()
                drawPillLabel(item.text, at: CGPoint(x: px + 14, y: py - 14), accent: color)
            }
        }
    }
}

final class SkydiveOverlayController {
    private var panel: NonActivatingPanel?
    private var canvas: SkydiveCanvasView?
    private var items: [OverlayItem] = []
    private var pruneTimer: Timer?

    private func ensureWindow() {
        let screenFrame = (NSScreen.main ?? NSScreen.screens.first)?.frame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        if let existing = panel {
            if existing.frame != screenFrame {
                existing.setFrame(screenFrame, display: false)
                canvas?.frame = NSRect(origin: .zero, size: screenFrame.size)
            }
            return
        }
        let win = NonActivatingPanel(
            contentRect: screenFrame,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        win.level = .floating
        win.isOpaque = false
        win.backgroundColor = .clear
        win.hasShadow = false
        win.ignoresMouseEvents = true
        win.sharingType = .none
        win.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        let view = SkydiveCanvasView(frame: NSRect(origin: .zero, size: screenFrame.size))
        view.autoresizingMask = [.width, .height]
        win.contentView = view
        self.panel = win
        self.canvas = view
    }

    func showAnchoredBubble(text: String, x: CGFloat, y: CGFloat) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.ensureWindow()
            self.items.removeAll { $0.kind == "bubble" }
            self.items.append(OverlayItem(
                kind: "bubble",
                shape: "bubble",
                x: x,
                y: y,
                w: 0,
                h: 0,
                r: 0,
                x2: 0,
                y2: 0,
                points: [],
                text: text,
                colorName: "cyan",
                createdAt: ProcessInfo.processInfo.systemUptime
            ))
            self.canvas?.items = self.items
            self.panel?.orderFrontRegardless()
            self.schedulePrune()
        }
    }

    func clearBubblesOnly() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.items.removeAll { $0.kind == "bubble" }
            self.canvas?.items = self.items
            if self.items.isEmpty { self.panel?.orderOut(nil) }
        }
    }

    func showNumberBadges(_ targets: [AxElementInfo]) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.ensureWindow()
            let now = ProcessInfo.processInfo.systemUptime
            self.items.removeAll { $0.shape == "badge" }
            for (idx, el) in targets.prefix(36).enumerated() {
                self.items.append(OverlayItem(
                    kind: "draw",
                    shape: "badge",
                    x: el.rect.midX,
                    y: el.rect.midY,
                    w: 0,
                    h: 0,
                    r: 0,
                    x2: 0,
                    y2: 0,
                    points: [],
                    text: "\(idx + 1)",
                    colorName: "cyan",
                    createdAt: now
                ))
            }
            self.canvas?.items = self.items
            self.panel?.orderFrontRegardless()
            self.schedulePrune()
        }
    }

    func clearNumberBadges() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.items.removeAll { $0.shape == "badge" }
            self.canvas?.items = self.items
            if self.items.isEmpty { self.panel?.orderOut(nil) }
        }
    }

    func applyDrawAction(_ action: [String: Any]) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.ensureWindow()
            let now = ProcessInfo.processInfo.systemUptime
            let num: (String, CGFloat) -> CGFloat = { key, fallback in
                if let d = action[key] as? Double { return CGFloat(d) }
                if let i = action[key] as? Int { return CGFloat(i) }
                return fallback
            }
            self.items.removeAll { $0.kind == "draw" && now - $0.createdAt > 4.0 }
            let shape = (action["shape"] as? String) ?? "circle"
            var pts: [CGPoint] = []
            if let rawPts = action["points"] as? [[Any]] {
                for pair in rawPts where pair.count >= 2 {
                    let px = (pair[0] as? Double).map { CGFloat($0) } ?? (pair[0] as? Int).map { CGFloat($0) }
                    let py = (pair[1] as? Double).map { CGFloat($0) } ?? (pair[1] as? Int).map { CGFloat($0) }
                    if let px, let py { pts.append(CGPoint(x: px, y: py)) }
                }
            }
            self.items.append(OverlayItem(
                kind: "draw",
                shape: shape,
                x: num("x", 500),
                y: num("y", 500),
                w: num("w", 110),
                h: num("h", 44),
                r: num("r", 34),
                x2: num("x2", num("x", 500) + 80),
                y2: num("y2", num("y", 500) + 40),
                points: pts,
                text: (action["label"] as? String) ?? "",
                colorName: (action["color"] as? String) ?? "coral",
                createdAt: now
            ))
            if self.items.count > 6 { self.items.removeFirst(self.items.count - 6) }
            self.canvas?.items = self.items
            self.panel?.orderFrontRegardless()
            self.schedulePrune()
        }
    }

    func clear() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.items.removeAll()
            self.canvas?.items = []
            self.panel?.orderOut(nil)
            self.pruneTimer?.invalidate()
            self.pruneTimer = nil
        }
    }

    private func schedulePrune() {
        pruneTimer?.invalidate()
        pruneTimer = Timer.scheduledTimer(withTimeInterval: 2.0, repeats: true) { [weak self] _ in
            guard let self else { return }
            let now = ProcessInfo.processInfo.systemUptime
            let kept = self.items.filter { item in
                let ttl: TimeInterval = item.kind == "bubble" ? 8.0 : 14.0
                return now - item.createdAt < ttl
            }
            if kept.count != self.items.count {
                self.items = kept
                self.canvas?.items = kept
                if kept.isEmpty {
                    self.panel?.orderOut(nil)
                    self.pruneTimer?.invalidate()
                    self.pruneTimer = nil
                }
            }
        }
    }
}

final class OrbView: NSView {
    var mode: String = "listening" {
        didSet { needsDisplay = true }
    }

    override func draw(_ dirtyRect: NSRect) {
        NSColor.clear.setFill()
        dirtyRect.fill()
        let rect = bounds.insetBy(dx: 5, dy: 5)
        let glowColor: NSColor
        let centerColor: NSColor
        let edgeColor: NSColor
        if mode == "acting" {
            glowColor = NSColor(calibratedRed: 0.34, green: 0.86, blue: 0.74, alpha: 0.48)
            centerColor = NSColor(calibratedRed: 0.90, green: 0.99, blue: 0.96, alpha: 0.98)
            edgeColor = NSColor(calibratedRed: 0.34, green: 0.78, blue: 0.68, alpha: 0.96)
        } else if mode == "confirm" {
            glowColor = NSColor(calibratedRed: 0.98, green: 0.72, blue: 0.28, alpha: 0.48)
            centerColor = NSColor(calibratedRed: 1.0, green: 0.95, blue: 0.84, alpha: 0.98)
            edgeColor = NSColor(calibratedRed: 0.94, green: 0.62, blue: 0.20, alpha: 0.96)
        } else {
            glowColor = NSColor(calibratedRed: 0.64, green: 0.84, blue: 0.94, alpha: 0.46)
            centerColor = NSColor(calibratedRed: 0.95, green: 0.98, blue: 1.0, alpha: 0.98)
            edgeColor = NSColor(calibratedRed: 0.56, green: 0.76, blue: 0.84, alpha: 0.96)
        }

        let shadow = NSShadow()
        shadow.shadowColor = glowColor
        shadow.shadowBlurRadius = 9
        shadow.shadowOffset = .zero
        shadow.set()

        let path = NSBezierPath(ovalIn: rect)
        if let grad = NSGradient(starting: centerColor, ending: edgeColor) {
            grad.draw(in: path, relativeCenterPosition: NSPoint(x: -0.22, y: 0.28))
        } else {
            edgeColor.setFill()
            path.fill()
        }
        NSShadow().set()
        NSColor.white.withAlphaComponent(0.55).setStroke()
        path.lineWidth = 0.8
        path.stroke()
    }
}

final class SkydiveStageHud {
    private var panel: NonActivatingPanel?
    private var orbView: OrbView?
    private var cardView: NSVisualEffectView?
    private var label: NSTextField?
    private var hideWork: DispatchWorkItem?
    private var cardClearWork: DispatchWorkItem?

    func showOrbOnly(mode: String = "listening") {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.hideWork?.cancel()
            self.cardClearWork?.cancel()
            self.ensurePanel()
            self.layout(text: "", mode: mode, showOrb: true, isAnswer: false)
        }
    }

    func showCaption(_ text: String, mode: String = "listening", showOrb: Bool = true, autoHideAfter: TimeInterval? = nil) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.hideWork?.cancel()
            self.cardClearWork?.cancel()
            self.ensurePanel()
            self.layout(text: text, mode: mode, showOrb: showOrb, isAnswer: false)
            if let delay = autoHideAfter {
                let work = DispatchWorkItem { [weak self] in self?.hide() }
                self.hideWork = work
                DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
            }
        }
    }

    func showAnswer(_ text: String, mode: String = "listening", keepOrb: Bool = true, fadeCardAfter: TimeInterval = 7.0) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.hideWork?.cancel()
            self.cardClearWork?.cancel()
            self.ensurePanel()
            self.layout(text: text, mode: mode, showOrb: keepOrb, isAnswer: true)
            let work = DispatchWorkItem { [weak self] in
                guard let self else { return }
                if keepOrb {
                    self.layout(text: "", mode: "listening", showOrb: true, isAnswer: false)
                } else {
                    self.hide()
                }
            }
            self.cardClearWork = work
            DispatchQueue.main.asyncAfter(deadline: .now() + fadeCardAfter, execute: work)
        }
    }

    func hide() {
        DispatchQueue.main.async { [weak self] in
            self?.hideWork?.cancel()
            self?.cardClearWork?.cancel()
            self?.panel?.orderOut(nil)
        }
    }

    private func layout(text: String, mode: String, showOrb: Bool, isAnswer: Bool) {
        guard let panel = self.panel, let orb = self.orbView,
              let card = self.cardView, let label = self.label else { return }
        orb.mode = mode
        orb.isHidden = !showOrb

        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasCard = !clean.isEmpty
        card.isHidden = !hasCard

        let orbSize: CGFloat = showOrb ? 38 : 0
        let gap: CGFloat = (showOrb && hasCard) ? 7 : 0
        var cardW: CGFloat = 0
        var cardH: CGFloat = 0

        if hasCard {
            let maxW: CGFloat = isAnswer ? 480 : 580
            let padX: CGFloat = isAnswer ? 18 : 16
            let padY: CGFloat = isAnswer ? 13 : 9
            let paragraph = NSMutableParagraphStyle()
            paragraph.alignment = isAnswer ? .left : .center
            paragraph.lineSpacing = isAnswer ? 3.0 : 1.5
            paragraph.lineBreakMode = .byWordWrapping
            let font = isAnswer
                ? NSFont.systemFont(ofSize: 14, weight: .regular)
                : NSFont.systemFont(ofSize: 13.5, weight: .medium)
            let attrs: [NSAttributedString.Key: Any] = [
                .font: font,
                .foregroundColor: NSColor.white.withAlphaComponent(0.95),
                .paragraphStyle: paragraph
            ]
            label.attributedStringValue = NSAttributedString(string: clean, attributes: attrs)
            label.maximumNumberOfLines = isAnswer ? 8 : 4
            label.preferredMaxLayoutWidth = maxW - padX * 2
            label.cell?.truncatesLastVisibleLine = false
            let fitted = label.sizeThatFits(NSSize(width: maxW - padX * 2, height: 260))
            cardW = max(isAnswer ? 160 : 112, min(maxW, ceil(fitted.width) + padX * 2 + 14))
            cardH = max(34, ceil(fitted.height) + padY * 2 + 6)
            card.layer?.cornerRadius = isAnswer ? 16 : min(18, cardH / 2)
            label.frame = NSRect(x: padX, y: padY, width: cardW - padX * 2, height: cardH - padY * 2)
        }

        let totalW = max(cardW, orbSize) + 24
        let totalH = orbSize + gap + cardH + 16
        if let screen = NSScreen.main ?? NSScreen.screens.first {
            let frame = screen.visibleFrame
            let ox = round(frame.midX - totalW / 2)
            let oy = round(frame.maxY - totalH - 6)
            panel.setFrame(NSRect(x: ox, y: oy, width: totalW, height: totalH), display: true)
        }
        if showOrb {
            orb.frame = NSRect(x: round((totalW - orbSize) / 2), y: cardH + gap + 8, width: orbSize, height: orbSize)
        }
        if hasCard {
            card.frame = NSRect(x: round((totalW - cardW) / 2), y: 8, width: cardW, height: cardH)
        }
        panel.orderFrontRegardless()
    }

    private func ensurePanel() {
        if panel != nil { return }
        let newPanel = NonActivatingPanel(
            contentRect: NSRect(x: 0, y: 0, width: 240, height: 84),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        newPanel.level = .floating
        newPanel.isOpaque = false
        newPanel.backgroundColor = .clear
        newPanel.hasShadow = true
        newPanel.ignoresMouseEvents = true
        newPanel.sharingType = .none
        newPanel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        newPanel.appearance = NSAppearance(named: .darkAqua)

        let root = NSView(frame: NSRect(x: 0, y: 0, width: 240, height: 84))
        let orb = OrbView(frame: NSRect(x: 101, y: 40, width: 38, height: 38))
        let card = NSVisualEffectView(frame: NSRect(x: 12, y: 8, width: 216, height: 34))
        card.material = .hudWindow
        card.blendingMode = .behindWindow
        card.state = .active
        card.appearance = NSAppearance(named: .darkAqua)
        card.wantsLayer = true
        card.layer?.cornerRadius = 16
        card.layer?.masksToBounds = true
        card.layer?.backgroundColor = NSColor(calibratedRed: 0.08, green: 0.09, blue: 0.12, alpha: 0.72).cgColor
        card.layer?.borderColor = NSColor.white.withAlphaComponent(0.14).cgColor
        card.layer?.borderWidth = 1.0

        let field = NSTextField(wrappingLabelWithString: "")
        field.isEditable = false
        field.isSelectable = false
        field.drawsBackground = false
        field.isBezeled = false
        field.lineBreakMode = .byWordWrapping
        card.addSubview(field)
        root.addSubview(orb)
        root.addSubview(card)
        newPanel.contentView = root
        self.panel = newPanel
        self.orbView = orb
        self.cardView = card
        self.label = field
    }
}

struct LiveClauseTracker {
    private(set) var dispatchedWords: [String] = []
    private var pendingFragment: String = ""

    private func normalize(_ word: String) -> String {
        word.lowercased().trimmingCharacters(in: CharacterSet.alphanumerics.inverted)
    }

    private func stripDispatchedPrefix(from text: String) -> String {
        let tokens = text.split(whereSeparator: { $0.isWhitespace }).map(String.init)
        guard !dispatchedWords.isEmpty else { return text.trimmingCharacters(in: .whitespacesAndNewlines) }
        var matched = 0
        while matched < dispatchedWords.count && matched < tokens.count {
            if normalize(tokens[matched]) == dispatchedWords[matched] {
                matched += 1
            } else {
                break
            }
        }
        if matched == 0 {
            return text.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return tokens.dropFirst(matched).joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    mutating func consumePartial(_ partial: String) -> String? {
        let remaining = stripDispatchedPrefix(from: partial)
        guard remaining.count >= 8 else { return nil }
        let scalars = Array(remaining)
        var splitIdx: Int?
        for idx in 0..<(scalars.count - 2) {
            let ch = scalars[idx]
            let isEllipsis = ch == "." && ((idx > 0 && scalars[idx - 1] == ".") || scalars[idx + 1] == ".")
            if !isEllipsis && (ch == "." || ch == "?" || ch == "!") && scalars[idx + 1] == " " {
                splitIdx = idx
                break
            }
        }
        guard let cut = splitIdx else { return nil }
        let sentence = String(scalars[0...cut]).trimmingCharacters(in: .whitespacesAndNewlines)
        let sentenceWords = sentence.split(whereSeparator: { $0.isWhitespace }).map { normalize(String($0)) }.filter { !$0.isEmpty }
        guard sentenceWords.count >= 4 else { return nil }
        dispatchedWords.append(contentsOf: sentenceWords)
        return sentence
    }

    mutating func consumeCommit(_ committed: String) -> String? {
        let tail = stripDispatchedPrefix(from: committed)
        dispatchedWords.removeAll()
        let mergedRaw: String
        if !pendingFragment.isEmpty {
            let cleanPrev = pendingFragment.trimmingCharacters(in: CharacterSet(charactersIn: ".… "))
            mergedRaw = tail.isEmpty ? cleanPrev : "\(cleanPrev) \(tail)"
        } else {
            mergedRaw = tail
        }
        let cleaned = LiveClauseTracker.stripTrailingEllipsis(mergedRaw)
        let words = cleaned.split(whereSeparator: { $0.isWhitespace })
        guard words.count >= 1 && cleaned.count >= 3 else { return nil }
        if LiveClauseTracker.isIncompleteFragment(cleaned) {
            pendingFragment = cleaned
            return nil
        }
        pendingFragment = ""
        return cleaned
    }

    var hasPendingFragment: Bool {
        !pendingFragment.isEmpty
    }

    mutating func flushPendingFragment() -> String? {
        guard !pendingFragment.isEmpty else { return nil }
        let out = pendingFragment
        pendingFragment = ""
        return out
    }

    mutating func reset() {
        dispatchedWords.removeAll()
        pendingFragment = ""
    }

    static func stripTrailingEllipsis(_ text: String) -> String {
        var s = text.trimmingCharacters(in: .whitespacesAndNewlines)
        while s.hasSuffix("...") {
            s = String(s.dropLast(3)).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        while s.hasSuffix("…") {
            s = String(s.dropLast()).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return s
    }

    static func isIncompleteFragment(_ clause: String) -> Bool {
        let low = clause.lowercased().trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters))
        let tokens = low.split(whereSeparator: { $0.isWhitespace }).map(String.init)
        guard !tokens.isEmpty, tokens.count <= 4, let last = tokens.last else { return false }
        let dangling: Set<String> = [
            "the", "a", "an", "to", "for", "of", "about", "with", "from", "on", "in", "at",
            "and", "or", "like", "find", "um", "uh"
        ]
        return dangling.contains(last)
    }

    static func isCancelClause(_ clause: String) -> Bool {
        let low = clause.lowercased()
            .replacingOccurrences(of: ",", with: "")
            .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters))
        let cancels = [
            "forget that", "okay forget that", "ok forget that", "never mind", "nevermind",
            "scratch that", "cancel", "cancel that", "abort", "wait", "hold on", "no stop"
        ]
        return cancels.contains(low) || low.hasSuffix("forget that") || low.hasSuffix("never mind")
    }

    static func isFillerClause(_ clause: String) -> Bool {
        let low = clause.lowercased()
            .replacingOccurrences(of: ",", with: "")
            .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters))
        let exact: Set<String> = [
            "okay", "ok", "all right", "alright", "yeah", "yes", "nice", "cool", "great",
            "there it is", "here it is", "um", "uh", "hmm", "so", "well", "right",
            "oh", "ah", "mm", "mm-hmm", "mhm", "uh-huh", "huh", "whoa", "wow", "oops", "what",
            "let's see", "one second", "hold on a sec", "interesting", "wait a second",
            "oh cool", "thanks", "thank you", "got it", "nice job", "good job",
            "okay here's my desktop", "ok here's my desktop", "here's my desktop"
        ]
        if exact.contains(low) { return true }
        if low.hasPrefix("okay here we are") || low.hasPrefix("ok here we are") || low.hasPrefix("here we are on") {
            return true
        }
        return false
    }
}

struct AxElementInfo {
    let role: String
    let label: String
    let rect: CGRect
}

enum AxElementScanner {
    private static let actionableRoles: Set<String> = [
        "AXButton", "AXLink", "AXMenuItem", "AXMenuButton", "AXPopUpButton", "AXCheckBox",
        "AXRadioButton", "AXTab", "AXTextField", "AXTextArea", "AXSearchField", "AXComboBox", "AXSwitch"
    ]

    static func scanFrontmost(maxItems: Int = 36) -> [AxElementInfo] {
        guard AXIsProcessTrusted(),
              let front = NSWorkspace.shared.frontmostApplication,
              !ScreenTools.isPrivacyBlockedApp(front.localizedName),
              let screen = NSScreen.main ?? NSScreen.screens.first else {
            return []
        }
        let appEl = AXUIElementCreateApplication(front.processIdentifier)
        var winRef: CFTypeRef?
        let root: AXUIElement
        if AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &winRef) == .success,
           let w = winRef, CFGetTypeID(w) == AXUIElementGetTypeID() {
            root = unsafeBitCast(w, to: AXUIElement.self)
        } else {
            root = appEl
        }
        let frame = screen.frame
        guard frame.width > 0, frame.height > 0 else { return [] }
        var out: [AxElementInfo] = []
        var visited = 0
        var queue: [(AXUIElement, Int)] = [(root, 0)]
        var head = 0
        while head < queue.count && visited < 320 && out.count < maxItems {
            let (el, depth) = queue[head]
            head += 1
            visited += 1
            var roleRef: CFTypeRef?
            let role = (AXUIElementCopyAttributeValue(el, kAXRoleAttribute as CFString, &roleRef) == .success)
                ? (roleRef as? String ?? "")
                : ""
            if role == "AXSecureTextField" { continue }
            if actionableRoles.contains(role), let rect = normalizedRect(of: el, in: frame) {
                let label = elementLabel(of: el)
                if !label.isEmpty && rect.width >= 4 && rect.height >= 4 {
                    let shortRole = role.replacingOccurrences(of: "AX", with: "").lowercased()
                    out.append(AxElementInfo(role: shortRole, label: String(label.prefix(48)), rect: rect))
                }
            }
            if depth < 8 {
                var kidsRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &kidsRef) == .success,
                   let kids = kidsRef as? [AXUIElement] {
                    for kid in kids.prefix(48) {
                        queue.append((kid, depth + 1))
                    }
                }
            }
        }
        return out
    }

    static func match(label: String, in elements: [AxElementInfo]) -> AxElementInfo? {
        let needle = label.lowercased().split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
        guard !needle.isEmpty else { return nil }
        var exact: [AxElementInfo] = []
        var partial: [AxElementInfo] = []
        for el in elements {
            let cand = el.label.lowercased().split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
            if cand == needle {
                exact.append(el)
            } else if needle.count >= 3 && cand.contains(needle) {
                partial.append(el)
            }
        }
        if exact.count == 1 { return exact[0] }
        if exact.isEmpty && partial.count == 1 { return partial[0] }
        return nil
    }

    static func formatSummary(_ elements: [AxElementInfo]) -> String {
        elements.prefix(28).enumerated().map { idx, el in
            "\(idx + 1). \(el.role) \"\(el.label)\" @(\(Int(el.rect.midX)),\(Int(el.rect.midY)))"
        }.joined(separator: "\n")
    }

    static func parseNumberPick(_ clause: String) -> Int? {
        let low = clause.lowercased().trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters))
        let words: [String: Int] = [
            "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8, "nine": 9,
            "ten": 10, "eleven": 11, "twelve": 12, "thirteen": 13, "fourteen": 14, "fifteen": 15,
            "sixteen": 16, "seventeen": 17, "eighteen": 18, "nineteen": 19, "twenty": 20
        ]
        let pat = #"^(?:click(?:\s+number)?|number|pick|select)\s+([a-z0-9]+)$"#
        if let rx = try? NSRegularExpression(pattern: pat),
           let m = rx.firstMatch(in: low, range: NSRange(location: 0, length: (low as NSString).length)),
           m.numberOfRanges >= 2 {
            let tok = (low as NSString).substring(with: m.range(at: 1))
            if let num = Int(tok), num >= 1, num <= 36 { return num }
            if let num = words[tok] { return num }
        }
        if let num = Int(low), num >= 1, num <= 36 { return num }
        return nil
    }

    private static func elementLabel(of el: AXUIElement) -> String {
        let attrs = [kAXTitleAttribute, kAXDescriptionAttribute, kAXPlaceholderValueAttribute]
        for attr in attrs {
            var val: CFTypeRef?
            if AXUIElementCopyAttributeValue(el, attr as CFString, &val) == .success,
               let s = val as? String {
                let clean = s.trimmingCharacters(in: .whitespacesAndNewlines)
                if !clean.isEmpty { return clean }
            }
        }
        return ""
    }

    private static func normalizedRect(of el: AXUIElement, in screen: CGRect) -> CGRect? {
        var posRef: CFTypeRef?
        var sizeRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posRef) == .success,
              AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &sizeRef) == .success,
              let pRaw = posRef, let sRaw = sizeRef,
              CFGetTypeID(pRaw) == AXValueGetTypeID(), CFGetTypeID(sRaw) == AXValueGetTypeID() else {
            return nil
        }
        var pt = CGPoint.zero
        var sz = CGSize.zero
        guard AXValueGetValue(unsafeBitCast(pRaw, to: AXValue.self), .cgPoint, &pt),
              AXValueGetValue(unsafeBitCast(sRaw, to: AXValue.self), .cgSize, &sz),
              pt.x.isFinite, pt.y.isFinite, sz.width.isFinite, sz.height.isFinite,
              sz.width > 1, sz.height > 1 else {
            return nil
        }
        let nx = (pt.x / screen.width) * 1000.0
        let ny = (pt.y / screen.height) * 1000.0
        let nw = (sz.width / screen.width) * 1000.0
        let nh = (sz.height / screen.height) * 1000.0
        guard nx >= -20, ny >= -20, nx + nw <= 1020, ny + nh <= 1020 else { return nil }
        return CGRect(x: max(0, nx), y: max(0, ny), width: min(1000, nw), height: min(1000, nh))
    }
}

struct FrameDiffResult {
    let changed: Bool
    let rect: [Int]?
}

final class FrameDiffGate {
    static let cols = 64
    static let rows = 40
    private let lock = NSLock()
    private var lastGrid: [UInt8]?

    static func sampleGrid(rep: NSBitmapImageRep) -> [UInt8] {
        guard let data = rep.bitmapData else { return [] }
        let w = rep.pixelsWide
        let h = rep.pixelsHigh
        let bpr = rep.bytesPerRow
        guard w > 0, h > 0, bpr > 0 else { return [] }
        var grid = [UInt8](repeating: 0, count: cols * rows)
        for row in 0..<rows {
            let py = min(h - 1, (row * h + h / 2) / rows)
            let rowPtr = data.advanced(by: py * bpr)
            for col in 0..<cols {
                let px = min(w - 1, (col * w + w / 2) / cols) * 4
                let luma = (Int(rowPtr[px]) * 77 + Int(rowPtr[px + 1]) * 150 + Int(rowPtr[px + 2]) * 29) >> 8
                grid[row * cols + col] = UInt8(luma)
            }
        }
        return grid
    }

    func reset() {
        lock.lock()
        lastGrid = nil
        lock.unlock()
    }

    func feed(_ grid: [UInt8], threshold: Int = 8) -> FrameDiffResult {
        guard !grid.isEmpty else { return FrameDiffResult(changed: true, rect: nil) }
        lock.lock()
        defer { lock.unlock() }
        guard let prev = lastGrid, prev.count == grid.count else {
            lastGrid = grid
            return FrameDiffResult(changed: true, rect: nil)
        }
        var minC = Int.max
        var minR = Int.max
        var maxC = -1
        var maxR = -1
        for idx in 0..<grid.count where abs(Int(grid[idx]) - Int(prev[idx])) > threshold {
            let r = idx / Self.cols
            let c = idx % Self.cols
            if c < minC { minC = c }
            if c > maxC { maxC = c }
            if r < minR { minR = r }
            if r > maxR { maxR = r }
        }
        guard maxC >= 0 else { return FrameDiffResult(changed: false, rect: nil) }
        lastGrid = grid
        let x = Int(round(Double(minC) / Double(Self.cols) * 1000.0))
        let y = Int(round(Double(minR) / Double(Self.rows) * 1000.0))
        let x2 = Int(round(Double(maxC + 1) / Double(Self.cols) * 1000.0))
        let y2 = Int(round(Double(maxR + 1) / Double(Self.rows) * 1000.0))
        return FrameDiffResult(changed: true, rect: [x, y, max(1, x2 - x), max(1, y2 - y)])
    }
}

final class LocalSpeechStreamer {
    private let engine = AVAudioEngine()
    private var recognizer: SFSpeechRecognizer?
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var active = false
    private var lastText = ""
    private var silenceTimer: Timer?
    private var onPartial: ((String) -> Void)?
    private var onCommit: ((String) -> Void)?
    private var onError: ((String) -> Void)?

    func start(
        onPartial: @escaping (String) -> Void,
        onCommit: @escaping (String) -> Void,
        onError: @escaping (String) -> Void
    ) {
        guard !active else { return }
        self.onPartial = onPartial
        self.onCommit = onCommit
        self.onError = onError
        let auth = SFSpeechRecognizer.authorizationStatus()
        if auth == .notDetermined {
            SFSpeechRecognizer.requestAuthorization { [weak self] status in
                DispatchQueue.main.async {
                    if status == .authorized { self?.beginListening() }
                    else { onError("Enable Speech Recognition for $0 local voice") }
                }
            }
            return
        }
        guard auth == .authorized else {
            onError("Speech Recognition permission denied")
            return
        }
        beginListening()
    }

    func stop() {
        active = false
        silenceTimer?.invalidate()
        silenceTimer = nil
        task?.cancel()
        task = nil
        request?.endAudio()
        request = nil
        engine.inputNode.removeTap(onBus: 0)
        if engine.isRunning { engine.stop() }
        lastText = ""
    }

    private func beginListening() {
        let rec = SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
        guard let rec, rec.isAvailable else {
            onError?("Local macOS speech recognizer unavailable")
            return
        }
        recognizer = rec
        active = true
        let input = engine.inputNode
        if engine.isRunning { engine.stop() }
        engine.reset()
        input.removeTap(onBus: 0)
        input.installTap(onBus: 0, bufferSize: 1024, format: nil) { [weak self] buf, _ in
            self?.request?.append(buf)
        }
        do {
            engine.prepare()
            try engine.start()
            restartTask()
        } catch {
            onError?("Local mic failed: \(error.localizedDescription)")
            stop()
        }
    }

    private func restartTask() {
        guard active, let rec = recognizer else { return }
        task?.cancel()
        request?.endAudio()
        lastText = ""
        let req = SFSpeechAudioBufferRecognitionRequest()
        req.shouldReportPartialResults = true
        req.taskHint = .dictation
        if rec.supportsOnDeviceRecognition { req.requiresOnDeviceRecognition = true }
        request = req
        task = rec.recognitionTask(with: req) { [weak self] result, err in
            guard let self, self.active else { return }
            if let res = result {
                let txt = res.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
                if !txt.isEmpty && txt != self.lastText {
                    self.lastText = txt
                    self.onPartial?(txt)
                    DispatchQueue.main.async { [weak self] in
                        guard let self else { return }
                        self.silenceTimer?.invalidate()
                        self.silenceTimer = Timer.scheduledTimer(withTimeInterval: 0.65, repeats: false) { [weak self] _ in
                            guard let self, self.active else { return }
                            let commit = self.lastText
                            self.lastText = ""
                            if !commit.isEmpty { self.onCommit?(commit) }
                            self.restartTask()
                        }
                    }
                }
                if res.isFinal {
                    DispatchQueue.main.async { [weak self] in
                        guard let self else { return }
                        self.silenceTimer?.invalidate()
                        let commit = self.lastText
                        self.lastText = ""
                        if !commit.isEmpty { self.onCommit?(commit) }
                        self.restartTask()
                    }
                }
            }
            if err != nil && self.active {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak self] in
                    guard let self, self.active else { return }
                    self.restartTask()
                }
            }
        }
    }
}

struct LocalOcrIntent {
    let verb: String
    let label: String
}

enum LocalOcrMatcher {
    private static let destructiveWords: Set<String> = [
        "send", "pay", "purchase", "buy", "checkout", "submit", "delete", "erase", "remove", "publish", "transfer", "wire"
    ]
    private static let roleSuffixes: Set<String> = ["button", "tab", "link", "field", "icon", "menu", "item"]

    static func parse(_ clause: String) -> LocalOcrIntent? {
        var text = clause.trimmingCharacters(in: CharacterSet.whitespacesAndNewlines)
        guard text.count >= 5, text.count <= 90, !text.contains("\n") else { return nil }
        if let prefix = text.range(of: #"(?i)^(?:please\s+|can you\s+|could you\s+|would you\s+|just\s+|now\s+)+"#, options: .regularExpression) {
            text.removeSubrange(prefix)
        }
        text = text.trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters))
        let low = text.lowercased()
        if low.range(of: #"\b(?:and|or|then|not|never|unless|if|except|instead|but|without)\b"#, options: .regularExpression) != nil {
            return nil
        }
        let patterns: [(String, String)] = [
            (#"(?i)^double[- ]?click(?:\s+on)?\s+(?:the\s+)?(.+)$"#, "double_click"),
            (#"(?i)^right[- ]?click(?:\s+on)?\s+(?:the\s+)?(.+)$"#, "right_click"),
            (#"(?i)^click(?:\s+on)?\s+(?:the\s+)?(.+)$"#, "click"),
            (#"(?i)^(?:circle|highlight|box|point to|where is|show me)\s+(?:the\s+)?(.+)$"#, "circle")
        ]
        for (pat, verb) in patterns {
            if let regex = try? NSRegularExpression(pattern: pat),
               let m = regex.firstMatch(in: text, range: NSRange(location: 0, length: (text as NSString).length)),
               m.numberOfRanges >= 2 {
                var target = (text as NSString).substring(with: m.range(at: 1))
                    .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters))
                var parts = target.split(whereSeparator: { $0.isWhitespace }).map(String.init)
                if parts.count >= 2, let last = parts.last, roleSuffixes.contains(last.lowercased()) {
                    parts.removeLast()
                    target = parts.joined(separator: " ")
                }
                guard !target.isEmpty, parts.count <= 5 else { return nil }
                if verb != "circle" {
                    let tWords = Set(target.lowercased().split(whereSeparator: { !$0.isLetter }).map(String.init))
                    if !tWords.isDisjoint(with: destructiveWords) { return nil }
                }
                return LocalOcrIntent(verb: verb, label: target)
            }
        }
        return nil
    }

    static func findOnScreen(label: String, in cgImg: CGImage) -> CGRect? {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .fast
        request.usesLanguageCorrection = false
        let handler = VNImageRequestHandler(cgImage: cgImg, options: [:])
        guard (try? handler.perform([request])) != nil,
              let obs = request.results, !obs.isEmpty else { return nil }
        let needle = label.lowercased().split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
        var exactMatches: [CGRect] = []
        var containsMatches: [CGRect] = []
        for item in obs {
            guard let cand = item.topCandidates(1).first else { continue }
            let text = cand.string.lowercased().split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
            if text == needle {
                exactMatches.append(item.boundingBox)
            } else if text.contains(needle) && needle.count >= 3 {
                containsMatches.append(item.boundingBox)
            }
        }
        let chosen: CGRect
        if exactMatches.count == 1 {
            chosen = exactMatches[0]
        } else if exactMatches.isEmpty && containsMatches.count == 1 {
            chosen = containsMatches[0]
        } else {
            return nil
        }
        let nx = chosen.origin.x * 1000.0
        let ny = (1.0 - chosen.origin.y - chosen.size.height) * 1000.0
        let nw = chosen.size.width * 1000.0
        let nh = chosen.size.height * 1000.0
        return CGRect(x: nx, y: ny, width: nw, height: nh)
    }
}

final class CommandBarPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

final class CommandBarController: NSObject, NSTextFieldDelegate {
    private var panel: CommandBarPanel?
    private var field: NSTextField?
    private var onSubmit: ((String) -> Void)?

    func toggle(onSubmit: @escaping (String) -> Void) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.onSubmit = onSubmit
            if let existing = self.panel, existing.isVisible {
                self.dismiss()
                return
            }
            self.ensurePanel()
            self.field?.stringValue = ""
            if let screen = NSScreen.main ?? NSScreen.screens.first, let panel = self.panel {
                let f = screen.visibleFrame
                let w: CGFloat = 460
                let h: CGFloat = 44
                panel.setFrame(NSRect(x: round(f.midX - w / 2), y: round(f.maxY - 122), width: w, height: h), display: true)
            }
            self.panel?.makeKeyAndOrderFront(nil)
            NSApp.activate()
            if let field = self.field {
                self.panel?.makeFirstResponder(field)
            }
        }
    }

    func dismiss() {
        DispatchQueue.main.async { [weak self] in
            self?.panel?.orderOut(nil)
        }
    }

    private func ensurePanel() {
        if panel != nil { return }
        let win = CommandBarPanel(
            contentRect: NSRect(x: 0, y: 0, width: 460, height: 44),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        win.level = .floating
        win.isOpaque = false
        win.backgroundColor = .clear
        win.hasShadow = true
        win.sharingType = .none
        win.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        let bg = NSVisualEffectView(frame: NSRect(x: 0, y: 0, width: 460, height: 44))
        bg.material = .hudWindow
        bg.blendingMode = .behindWindow
        bg.state = .active
        bg.appearance = NSAppearance(named: .darkAqua)
        bg.wantsLayer = true
        bg.layer?.cornerRadius = 14
        bg.layer?.masksToBounds = true
        bg.layer?.backgroundColor = NSColor(calibratedRed: 0.08, green: 0.09, blue: 0.13, alpha: 0.86).cgColor
        bg.layer?.borderColor = NSColor.white.withAlphaComponent(0.18).cgColor
        bg.layer?.borderWidth = 1.0
        let input = NSTextField(frame: NSRect(x: 16, y: 10, width: 428, height: 24))
        input.isBordered = false
        input.drawsBackground = false
        input.focusRingType = .none
        input.font = NSFont.systemFont(ofSize: 14, weight: .regular)
        input.textColor = .white
        input.placeholderString = "Tell Skydive what to do… (Enter to run, Esc to close)"
        input.delegate = self
        bg.addSubview(input)
        win.contentView = bg
        self.panel = win
        self.field = input
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        if commandSelector == #selector(NSResponder.insertNewline(_:)) {
            let text = (field?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            dismiss()
            if !text.isEmpty { onSubmit?(text) }
            return true
        }
        if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
            dismiss()
            return true
        }
        return false
    }
}

struct MouseTakeoverTracker {
    private var lastPoint: CGPoint?
    private var accumDistance: CGFloat = 0
    private var lastAt: TimeInterval = 0
    private var ignoreUntil: TimeInterval = 0

    mutating func noteSyntheticInput(now: TimeInterval) {
        ignoreUntil = max(ignoreUntil, now + 0.25)
        accumDistance = 0
        lastPoint = nil
    }

    mutating func reset() {
        lastPoint = nil
        accumDistance = 0
    }

    mutating func recordMouseMove(at point: CGPoint, now: TimeInterval) -> Bool {
        if now < ignoreUntil {
            lastPoint = point
            accumDistance = 0
            return false
        }
        if now - lastAt > 0.35 {
            accumDistance = 0
        }
        lastAt = now
        if let prev = lastPoint {
            let dx = point.x - prev.x
            let dy = point.y - prev.y
            accumDistance += hypot(dx, dy)
        }
        lastPoint = point
        return accumDistance >= 48.0
    }
}

enum ScreenTools {
    static let syntheticEventTag: Int64 = 0x534B5944
    static var onSyntheticInput: (() -> Void)?
    static let privacyBlockedApps: Set<String> = [
        "1password", "bitwarden", "keychain access", "passwords", "keepassxc"
    ]

    static func isPrivacyBlockedApp(_ appName: String?) -> Bool {
        let low = (appName ?? "").lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
        return privacyBlockedApps.contains(where: { low.contains($0) })
    }
    static let appAliases: [String: String] = [
        "brave": "Brave Browser",
        "brave browser": "Brave Browser",
        "wave browser": "Brave Browser",
        "browser": "Brave Browser",
        "safari": "Safari",
        "chrome": "Google Chrome",
        "google chrome": "Google Chrome",
        "arc": "Arc",
        "slack": "Slack",
        "whatsapp": "WhatsApp",
        "messages": "Messages",
        "imessage": "Messages",
        "mail": "Mail",
        "notes": "Notes",
        "finder": "Finder",
        "calendar": "Calendar",
        "music": "Music",
        "apple music": "Music",
        "spotify": "Spotify",
        "terminal": "Terminal",
        "cursor": "Cursor",
        "vs code": "Visual Studio Code",
        "vscode": "Visual Studio Code",
        "xcode": "Xcode",
        "calculator": "Calculator",
        "settings": "System Settings",
        "system settings": "System Settings",
        "zoom": "zoom.us",
        "figma": "Figma",
        "notion": "Notion",
        "discord": "Discord",
        "t3": "T3 Code",
        "t3 code": "T3 Code",
        "chatgpt": "ChatGPT",
        "claude": "Claude"
    ]

    static func resolveAppURL(_ rawName: String) -> URL? {
        let cleaned = rawName.lowercased()
            .replacingOccurrences(of: "my ", with: "")
            .replacingOccurrences(of: "the ", with: "")
            .replacingOccurrences(of: " app", with: "")
            .replacingOccurrences(of: " tab", with: "")
            .replacingOccurrences(of: " window", with: "")
            .replacingOccurrences(of: " please", with: "")
            .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters))
        guard !cleaned.isEmpty else { return nil }
        let targetName = appAliases[cleaned] ?? cleaned
        let dirs = [
            "/Applications",
            "/System/Applications",
            "/System/Applications/Utilities",
            (NSHomeDirectory() as NSString).appendingPathComponent("Applications")
        ]
        let fm = FileManager.default
        let targetLower = targetName.lowercased()
        for dir in dirs {
            let direct = (dir as NSString).appendingPathComponent("\(targetName).app")
            if fm.fileExists(atPath: direct) {
                return URL(fileURLWithPath: direct)
            }
            guard let entries = try? fm.contentsOfDirectory(atPath: dir) else { continue }
            for entry in entries where entry.hasSuffix(".app") {
                let stem = String(entry.dropLast(4)).lowercased()
                if stem == targetLower || stem.hasPrefix(targetLower) {
                    return URL(fileURLWithPath: (dir as NSString).appendingPathComponent(entry))
                }
            }
        }
        return nil
    }

    static func findDockItem(named appName: String) -> AXUIElement? {
        guard let dock = NSWorkspace.shared.runningApplications.first(where: { $0.bundleIdentifier == "com.apple.dock" }) else {
            return nil
        }
        let dockEl = AXUIElementCreateApplication(dock.processIdentifier)
        var childrenRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(dockEl, kAXChildrenAttribute as CFString, &childrenRef) == .success,
              let children = childrenRef as? [AXUIElement] else {
            return nil
        }
        let needle = appName.lowercased()
        var prefixMatch: AXUIElement?
        for child in children {
            var subRef: CFTypeRef?
            guard AXUIElementCopyAttributeValue(child, kAXChildrenAttribute as CFString, &subRef) == .success,
                  let items = subRef as? [AXUIElement] else { continue }
            for item in items {
                var titleRef: CFTypeRef?
                guard AXUIElementCopyAttributeValue(item, kAXTitleAttribute as CFString, &titleRef) == .success,
                      let title = titleRef as? String else { continue }
                let low = title.lowercased()
                if low == needle { return item }
                if prefixMatch == nil && (low.hasPrefix(needle) || needle.hasPrefix(low)) {
                    prefixMatch = item
                }
            }
        }
        return prefixMatch
    }

    @discardableResult
    static func pressDockItem(named appName: String) -> Bool {
        guard let item = findDockItem(named: appName) else { return false }
        return AXUIElementPerformAction(item, kAXPressAction as CFString) == .success
    }

    static func openUrlInFront(_ urlStr: String) {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        proc.arguments = ["-a", "/Applications/Brave Browser.app", urlStr]
        try? proc.run()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) {
            _ = pressDockItem(named: "Brave Browser")
        }
    }

    @discardableResult
    static func focusApp(_ rawName: String, onDone: ((String, String) -> Void)? = nil) -> String? {
        guard let url = resolveAppURL(rawName) else { return nil }
        let appName = url.deletingPathExtension().lastPathComponent
        let bundleId = Bundle(url: url)?.bundleIdentifier

        let activateNow: () -> Void = {
            let pressedDock = pressDockItem(named: appName)
            let matching = NSWorkspace.shared.runningApplications.first { app in
                if let bid = bundleId, app.bundleIdentifier == bid { return true }
                return app.bundleURL?.standardizedFileURL == url.standardizedFileURL
                    || (app.localizedName?.lowercased() == appName.lowercased())
            }
            if let running = matching {
                running.unhide()
                running.activate(options: [.activateAllWindows])
            }
            if !pressedDock {
                let proc = Process()
                proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
                proc.arguments = ["-a", url.path]
                try? proc.run()
            }
        }

        DispatchQueue.main.async {
            activateNow()
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.14) {
                let front = NSWorkspace.shared.frontmostApplication?.localizedName ?? ""
                if front.lowercased() != appName.lowercased() {
                    _ = pressDockItem(named: appName)
                    let proc = Process()
                    proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
                    proc.arguments = ["-a", url.path]
                    try? proc.run()
                }
            }
            if let onDone {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.55) {
                    let front = NSWorkspace.shared.frontmostApplication?.localizedName ?? "unknown"
                    onDone(appName, front)
                }
            }
        }
        return appName
    }

    static func extractAppSwitchTarget(_ clause: String) -> String? {
        let low = clause.lowercased()
            .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters))
        if low.contains("don't") || low.contains("do not") || low.contains("not going")
            || low.contains("didn't") || low.contains("doesn't") || low.contains("won't")
            || low.contains("never ") || low.contains("isn't")
            || low.contains(" and ") || low.contains(" then ") {
            return nil
        }
        let pattern = #"\b(?:go to|switch to|open|pull up|move(?: the screen| screen)? to|show|bring up|focus)\s+(?:my\s+|the\s+)?((?:brave|wave)(?:\s+browser|\s+tab)?|browser|safari|google\s+chrome|chrome|arc|slack|whatsapp|messages|imessage|mail|notes?|finder|calendar|apple\s+music|music|spotify|terminal|cursor|vs\s*code|vscode|xcode|calculator|system\s+settings|settings|zoom|figma|notion|discord|t3(?:\s+code)?|claude|chatgpt)\b"#
        if let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) {
            let ns = low as NSString
            let matches = regex.matches(in: low, range: NSRange(location: 0, length: ns.length))
            if let last = matches.last, last.numberOfRanges >= 2 {
                return ns.substring(with: last.range(at: 1))
            }
        }
        return nil
    }

    static func runAppleScript(_ script: String, wait: Bool = false) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
        p.arguments = ["-e", script]
        try? p.run()
        if wait { p.waitUntilExit() }
    }

    static func extractCloseTabIndices(_ clause: String) -> [Int] {
        let low = clause.lowercased().trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters))
        guard low.contains("close") || low.contains("shut") || low.contains("exit") else { return [] }
        let wordMap: [String: Int] = [
            "1": 1, "one": 1, "first": 1, "1st": 1,
            "2": 2, "two": 2, "second": 2, "2nd": 2,
            "3": 3, "three": 3, "third": 3, "3rd": 3,
            "4": 4, "four": 4, "fourth": 4, "4th": 4,
            "5": 5, "five": 5, "fifth": 5, "5th": 5,
            "6": 6, "six": 6, "sixth": 6, "6th": 6,
            "7": 7, "seven": 7, "seventh": 7, "7th": 7,
            "8": 8, "eight": 8, "eighth": 8, "8th": 8,
            "9": 9, "nine": 9, "ninth": 9, "9th": 9
        ]
        let pattern = #"\btab\s+(1st|2nd|3rd|4th|5th|6th|7th|8th|9th|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|one|two|three|four|five|six|seven|eight|nine|[1-9])\b|\b(1st|2nd|3rd|4th|5th|6th|7th|8th|9th|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth)\s+tab\b"#
        guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) else { return [] }
        let ns = low as NSString
        var found: Set<Int> = []
        for m in regex.matches(in: low, range: NSRange(location: 0, length: ns.length)) {
            for g in 1..<m.numberOfRanges {
                let r = m.range(at: g)
                if r.location != NSNotFound, let val = wordMap[ns.substring(with: r)] {
                    found.insert(val)
                }
            }
        }
        return found.sorted(by: >)
    }

    static func closeBraveTabs(indices: [Int]) {
        let sorted = Array(Set(indices.filter { $0 >= 1 })).sorted(by: >)
        if sorted.isEmpty {
            runAppleScript("tell application \"Brave Browser\" to if (count of windows) > 0 then close active tab of front window", wait: true)
            return
        }
        let lines = sorted.map { idx in
            "if (count of tabs of front window) >= \(idx) then close tab \(idx) of front window"
        }.joined(separator: "\n")
        let script = """
        tell application "Brave Browser"
          if (count of windows) > 0 then
            \(lines)
          end if
        end tell
        """
        runAppleScript(script, wait: true)
    }

    static func extractOrdinalTabIndex(_ clause: String) -> Int? {
        let low = clause.lowercased().trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters))
        if low.contains("don't") || low.contains("not ") || low.contains("close") || low.contains("shut") || low.contains("exit") || low.contains("kill") {
            return nil
        }
        let map: [(String, Int)] = [
            ("first tab", 1), ("tab 1", 1), ("tab one", 1), ("1st tab", 1),
            ("second tab", 2), ("tab 2", 2), ("tab two", 2), ("2nd tab", 2),
            ("third tab", 3), ("tab 3", 3), ("tab three", 3), ("3rd tab", 3),
            ("fourth tab", 4), ("tab 4", 4), ("tab four", 4), ("4th tab", 4),
            ("fifth tab", 5), ("tab 5", 5), ("tab five", 5), ("5th tab", 5),
            ("sixth tab", 6), ("tab 6", 6), ("tab six", 6), ("6th tab", 6),
            ("seventh tab", 7), ("tab 7", 7), ("tab seven", 7), ("7th tab", 7),
            ("eighth tab", 8), ("tab 8", 8), ("tab eight", 8), ("8th tab", 8),
            ("last tab", 9), ("final tab", 9)
        ]
        for (phrase, idx) in map where low.contains(phrase) {
            return idx
        }
        return nil
    }

    static func runAppleScriptOutput(_ script: String) -> String? {
        let p = Process()
        let pipe = Pipe()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
        p.arguments = ["-e", script]
        p.standardOutput = pipe
        p.standardError = FileHandle.nullDevice
        do {
            try p.run()
            p.waitUntilExit()
        } catch {
            return nil
        }
        guard p.terminationStatus == 0 else { return nil }
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        return String(data: data, encoding: .utf8)
    }

    struct BraveTabInfo {
        let index: Int
        let active: Bool
        let title: String
        let url: String
    }

    static func readBraveFrontTabs() -> [BraveTabInfo] {
        let script = """
        tell application "Brave Browser"
          if (count of windows) is 0 then return ""
          set activeIdx to active tab index of front window
          set outLines to {}
          set i to 1
          repeat with t in tabs of front window
            set flag to "0"
            if i is activeIdx then set flag to "1"
            set end of outLines to (i as text) & "\t" & flag & "\t" & (title of t as text) & "\t" & (URL of t as text)
            set i to i + 1
          end repeat
          set AppleScript's text item delimiters to linefeed
          return outLines as text
        end tell
        """
        guard let raw = runAppleScriptOutput(script), !raw.isEmpty else { return [] }
        var tabs: [BraveTabInfo] = []
        for line in raw.split(separator: "\n") {
            let parts = line.split(separator: "\t", maxSplits: 3, omittingEmptySubsequences: false)
            guard parts.count >= 4, let idx = Int(parts[0]) else { continue }
            tabs.append(BraveTabInfo(
                index: idx,
                active: parts[1] == "1",
                title: String(parts[2]),
                url: String(parts[3])
            ))
        }
        return tabs
    }

    static func braveTabsPayload(_ tabs: [BraveTabInfo]) -> [[String: Any]] {
        tabs.prefix(40).map { t in
            ["id": t.index, "index": t.index, "active": t.active, "title": t.title, "url": t.url]
        }
    }

    static func matchBraveTab(query: String, in tabs: [BraveTabInfo]) -> BraveTabInfo? {
        let q = query.lowercased().trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters))
        guard !q.isEmpty else { return nil }
        let hostAliases: [String: [String]] = [
            "x": ["x.com", "twitter.com"],
            "twitter": ["x.com", "twitter.com"],
            "gmail": ["mail.google.com"],
            "outlook": ["outlook.cloud.microsoft", "outlook.live.com", "outlook.office.com"],
            "calendar": ["calendar.google.com"],
            "youtube": ["youtube.com"],
            "github": ["github.com"],
            "claude": ["claude.ai"],
            "chatgpt": ["chatgpt.com"]
        ]
        if let hosts = hostAliases[q] {
            if let hit = tabs.first(where: { t in hosts.contains(where: { t.url.lowercased().contains($0) }) }) {
                return hit
            }
        }
        if let hostHit = tabs.first(where: { $0.url.lowercased().contains(q) && q.count >= 3 }) {
            return hostHit
        }
        let escaped = NSRegularExpression.escapedPattern(for: q)
        if let rx = try? NSRegularExpression(pattern: "\\b\(escaped)\\b", options: [.caseInsensitive]) {
            if let wordHit = tabs.first(where: { t in
                let ns = t.title as NSString
                return rx.firstMatch(in: t.title, range: NSRange(location: 0, length: ns.length)) != nil
            }) {
                return wordHit
            }
        }
        if q.count >= 3 {
            return tabs.first(where: { $0.title.lowercased().contains(q) })
        }
        return nil
    }

    static func extractSiteTabQuery(_ clause: String) -> String? {
        let low = clause.lowercased().trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters))
        if low.contains(" and ") || low.contains(" then ") || low.contains("don't") || low.contains("not ") {
            return nil
        }
        let pat = #"\b(?:open|go to|switch to|show|bring up)\s+(?:my\s+|the\s+)?(x|twitter|gmail|outlook|calendar|youtube|github|claude|chatgpt)\b"#
        if let rx = try? NSRegularExpression(pattern: pat, options: [.caseInsensitive]),
           let m = rx.firstMatch(in: low, range: NSRange(location: 0, length: (low as NSString).length)),
           m.numberOfRanges >= 2 {
            return (low as NSString).substring(with: m.range(at: 1))
        }
        return nil
    }

    static func activateBraveTab(index: Int?, query: String?) {
        let isBraveFront = (NSWorkspace.shared.frontmostApplication?.localizedName ?? "").lowercased().contains("brave")
        if !isBraveFront {
            _ = focusApp("Brave Browser")
        }
        if let idx = index, idx >= 1 {
            runAppleScript("tell application \"Brave Browser\" to if (count of windows) > 0 and (count of tabs of front window) >= \(idx) then set active tab index of front window to \(idx)", wait: true)
            return
        }
        if let q = query, !q.isEmpty {
            let tabs = readBraveFrontTabs()
            if let hit = matchBraveTab(query: q, in: tabs) {
                runAppleScript("tell application \"Brave Browser\" to if (count of windows) > 0 then set active tab index of front window to \(hit.index)", wait: true)
            }
        }
    }

    static func screenPoint(normX: CGFloat, normY: CGFloat) -> CGPoint {
        let frame = (NSScreen.main ?? NSScreen.screens.first)?.frame ?? CGRect(x: 0, y: 0, width: 1440, height: 900)
        let clampedX = max(0, min(1000, normX))
        let clampedY = max(0, min(1000, normY))
        return CGPoint(x: (clampedX / 1000.0) * frame.width, y: (clampedY / 1000.0) * frame.height)
    }

    static func clickScreen(normX: CGFloat, normY: CGFloat, count: Int = 1, button: String = "left") {
        let pt = screenPoint(normX: normX, normY: normY)
        let isRight = button.lowercased() == "right"
        let downType: CGEventType = isRight ? .rightMouseDown : .leftMouseDown
        let upType: CGEventType = isRight ? .rightMouseUp : .leftMouseUp
        let mouseBtn: CGMouseButton = isRight ? .right : .left
        onSyntheticInput?()
        let src = CGEventSource(stateID: .privateState)
        if let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
            move.flags = []
            move.setIntegerValueField(.eventSourceUserData, value: syntheticEventTag)
            move.post(tap: .cghidEventTap)
        }
        usleep(14_000)
        for clickIdx in 1...max(1, min(3, count)) {
            if let down = CGEvent(mouseEventSource: src, mouseType: downType, mouseCursorPosition: pt, mouseButton: mouseBtn) {
                down.flags = []
                down.setIntegerValueField(.eventSourceUserData, value: syntheticEventTag)
                down.setIntegerValueField(.mouseEventClickState, value: Int64(clickIdx))
                down.post(tap: .cghidEventTap)
            }
            usleep(16_000)
            if let up = CGEvent(mouseEventSource: src, mouseType: upType, mouseCursorPosition: pt, mouseButton: mouseBtn) {
                up.flags = []
                up.setIntegerValueField(.eventSourceUserData, value: syntheticEventTag)
                up.setIntegerValueField(.mouseEventClickState, value: Int64(clickIdx))
                up.post(tap: .cghidEventTap)
            }
            if clickIdx < count { usleep(25_000) }
        }
    }

    static func dragScreen(x: CGFloat, y: CGFloat, x2: CGFloat, y2: CGFloat) {
        let p1 = screenPoint(normX: x, normY: y)
        let p2 = screenPoint(normX: x2, normY: y2)
        onSyntheticInput?()
        let src = CGEventSource(stateID: .privateState)
        if let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: p1, mouseButton: .left) {
            move.flags = []
            move.setIntegerValueField(.eventSourceUserData, value: syntheticEventTag)
            move.post(tap: .cghidEventTap)
        }
        usleep(15_000)
        if let down = CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: p1, mouseButton: .left) {
            down.flags = []
            down.post(tap: .cghidEventTap)
        }
        let steps = 14
        for step in 1...steps {
            let t = CGFloat(step) / CGFloat(steps)
            let cur = CGPoint(x: p1.x + (p2.x - p1.x) * t, y: p1.y + (p2.y - p1.y) * t)
            if let drag = CGEvent(mouseEventSource: src, mouseType: .leftMouseDragged, mouseCursorPosition: cur, mouseButton: .left) {
                drag.flags = []
                drag.post(tap: .cghidEventTap)
            }
            usleep(10_000)
        }
        if let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: p2, mouseButton: .left) {
            up.flags = []
            up.post(tap: .cghidEventTap)
        }
    }

    static func isNaturalScrollingEnabled() -> Bool {
        if let raw = CFPreferencesCopyAppValue("com.apple.swipescrolldirection" as CFString, kCFPreferencesAnyApplication) {
            if let flag = raw as? Bool { return flag }
            if let num = raw as? NSNumber { return num.boolValue }
        }
        return true
    }

    static func scrollAxisSign(naturalScroll: Bool) -> Int32 {
        naturalScroll ? 1 : -1
    }

    static func scrollScreenAt(direction: String, amount: Int = 16, normX: CGFloat? = nil, normY: CGFloat? = nil) {
        let pt = screenPoint(normX: normX ?? 500, normY: normY ?? 500)
        onSyntheticInput?()
        let src = CGEventSource(stateID: .privateState)
        if let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
            move.flags = []
            move.setIntegerValueField(.eventSourceUserData, value: syntheticEventTag)
            move.post(tap: .cghidEventTap)
        }
        usleep(12_000)
        let totalPx = Int32(max(420, min(1900, amount * 48)))
        let axisSign = scrollAxisSign(naturalScroll: isNaturalScrollingEnabled())
        let low = direction.lowercased()
        let targetY: Int32 = low == "down" ? (axisSign * totalPx) : (low == "up" ? (-axisSign * totalPx) : 0)
        let targetX: Int32 = low == "right" ? (axisSign * totalPx) : (low == "left" ? (-axisSign * totalPx) : 0)
        let steps = 6
        let denom = Double(steps * (steps + 1)) / 2.0
        var remY = targetY
        var remX = targetX
        for idx in 0..<steps {
            let dy: Int32
            let dx: Int32
            if idx == steps - 1 {
                dy = remY
                dx = remX
            } else {
                let w = Double(steps - idx) / denom
                dy = Int32((Double(targetY) * w).rounded())
                dx = Int32((Double(targetX) * w).rounded())
                remY -= dy
                remX -= dx
            }
            if dy != 0 || dx != 0,
               let ev = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0) {
                ev.location = pt
                ev.flags = []
                ev.setIntegerValueField(.eventSourceUserData, value: syntheticEventTag)
                ev.post(tap: .cghidEventTap)
            }
            if idx < steps - 1 { usleep(11_000) }
        }
    }

    static func keyCodeForName(_ name: String) -> CGKeyCode? {
        let map: [String: CGKeyCode] = [
            "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
            "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
            "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29,
            "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "enter": 36, "return": 36,
            "l": 37, "j": 38, "k": 40, "n": 45, "m": 46, "tab": 48, "space": 49,
            "backspace": 51, "delete": 51, "escape": 53, "esc": 53,
            "left": 123, "arrowleft": 123, "right": 124, "arrowright": 124,
            "down": 125, "arrowdown": 125, "up": 126, "arrowup": 126
        ]
        return map[name.lowercased()]
    }

    static func pressKeyNamed(_ raw: String) {
        let parts = raw.lowercased().split(separator: "+").map { String($0).trimmingCharacters(in: .whitespaces) }
        guard let keyName = parts.last, let code = keyCodeForName(keyName) else { return }
        var flags: CGEventFlags = []
        for mod in parts.dropLast() {
            if mod == "cmd" || mod == "command" || mod == "meta" || mod == "super" { flags.insert(.maskCommand) }
            else if mod == "ctrl" || mod == "control" { flags.insert(.maskControl) }
            else if mod == "opt" || mod == "option" || mod == "alt" { flags.insert(.maskAlternate) }
            else if mod == "shift" { flags.insert(.maskShift) }
        }
        postKeyCombo(code, flags: flags)
    }

    static func postKeyCombo(_ keyCode: CGKeyCode, flags: CGEventFlags) {
        let src = CGEventSource(stateID: .privateState)
        if let down = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: true) {
            down.flags = flags
            down.post(tap: .cghidEventTap)
        }
        usleep(10_000)
        if let up = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: false) {
            up.flags = flags
            up.post(tap: .cghidEventTap)
        }
    }

    static func scrollScreen(lines: Int32) {
        scrollScreenAt(direction: lines < 0 ? "down" : "up", amount: Int(abs(lines)))
    }

    static func tryFastLocalCommand(_ clause: String) -> String? {
        let low = clause.lowercased().trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters))
        if low.contains("go to my desktop") || low.contains("go to desktop") || low == "desktop" || low == "show desktop" || low == "show my desktop" {
            _ = focusApp("Finder")
            return "Desktop"
        }
        let closeIndices = extractCloseTabIndices(clause)
        if !closeIndices.isEmpty {
            closeBraveTabs(indices: closeIndices)
            return "Closed tab \(closeIndices.sorted().map(String.init).joined(separator: ", "))"
        }
        if low == "close tab" || low == "close this tab" || low == "exit out of it" || low == "close it" || low == "shut it down" {
            let isBrave = (NSWorkspace.shared.frontmostApplication?.localizedName ?? "").lowercased().contains("brave")
            if isBrave {
                closeBraveTabs(indices: [])
            } else {
                postKeyCombo(13, flags: [.maskCommand])
            }
            return "Closed tab"
        }
        if let siteQuery = extractSiteTabQuery(clause) {
            let tabs = readBraveFrontTabs()
            if let hit = matchBraveTab(query: siteQuery, in: tabs) {
                activateBraveTab(index: hit.index, query: nil)
                return "Tab \(hit.index): \(hit.title.prefix(32))"
            }
        }
        if let appQuery = extractAppSwitchTarget(clause), let opened = focusApp(appQuery) {
            return "Switched to \(opened)"
        }
        if let tabIdx = extractOrdinalTabIndex(clause) {
            activateBraveTab(index: tabIdx, query: nil)
            return tabIdx == 9 ? "Last tab" : "Tab \(tabIdx)"
        }
        if low == "dark mode" || low == "enable dark mode" || low == "turn on dark mode" {
            runAppleScript("tell application \"System Events\" to tell appearance preferences to set dark mode to true")
            return "Dark mode on"
        }
        if low == "light mode" || low == "disable dark mode" || low == "turn off dark mode" {
            runAppleScript("tell application \"System Events\" to tell appearance preferences to set dark mode to false")
            return "Light mode on"
        }
        if low == "toggle dark mode" || low == "switch dark mode" {
            runAppleScript("tell application \"System Events\" to tell appearance preferences to set dark mode to not dark mode")
            return "Toggled dark mode"
        }
        if low == "volume up" || low == "turn up volume" || low == "louder" {
            runAppleScript("set volume output volume ((output volume of (get volume settings)) + 12)")
            return "Volume up"
        }
        if low == "volume down" || low == "turn down volume" || low == "quieter" {
            runAppleScript("set volume output volume ((output volume of (get volume settings)) - 12)")
            return "Volume down"
        }
        if low == "mute" || low == "mute volume" {
            runAppleScript("set volume with output muted")
            return "Muted"
        }
        if low == "unmute" || low == "unmute volume" {
            runAppleScript("set volume without output muted")
            return "Unmuted"
        }
        if low == "zoom in" {
            postKeyCombo(24, flags: [.maskCommand])
            return "Zoomed in"
        }
        if low == "zoom out" {
            postKeyCombo(27, flags: [.maskCommand])
            return "Zoomed out"
        }
        if low == "reopen tab" || low == "reopen closed tab" {
            postKeyCombo(17, flags: [.maskCommand, .maskShift])
            return "Reopened tab"
        }
        if low == "swipe left" || low == "previous space" || low == "previous screen" || low == "screen left" {
            postKeyCombo(123, flags: [.maskControl])
            return "Swiped left"
        }
        if low == "swipe right" || low == "next space" || low == "next screen" || low == "screen right" {
            postKeyCombo(124, flags: [.maskControl])
            return "Swiped right"
        }
        if low == "mission control" || low == "show all windows" {
            postKeyCombo(126, flags: [.maskControl])
            return "Mission Control"
        }
        if low == "scroll down" || low == "scroll down a bit" || low == "page down" {
            scrollScreen(lines: -12)
            return "Scrolled down"
        }
        if low == "scroll up" || low == "scroll up a bit" || low == "page up" {
            scrollScreen(lines: 12)
            return "Scrolled up"
        }
        if low == "make that full screen" || low == "full screen" || low == "enter full screen" || low == "exit full screen" {
            postKeyCombo(3, flags: [.maskControl, .maskCommand])
            return "Full screen"
        }
        if low == "new tab" || low == "open a new tab" {
            postKeyCombo(17, flags: [.maskCommand])
            return "New tab"
        }
        if low == "next tab" {
            postKeyCombo(48, flags: [.maskControl])
            return "Next tab"
        }
        if low == "previous tab" {
            postKeyCombo(48, flags: [.maskControl, .maskShift])
            return "Previous tab"
        }
        if low == "go back" {
            postKeyCombo(33, flags: [.maskCommand])
            return "Back"
        }
        if low == "go forward" {
            postKeyCombo(30, flags: [.maskCommand])
            return "Forward"
        }
        if low == "refresh" || low == "reload" || low == "reload page" {
            postKeyCombo(15, flags: [.maskCommand])
            return "Refreshed"
        }
        if low == "undo" || low == "undo that" {
            postKeyCombo(6, flags: [.maskCommand])
            return "Undid last action"
        }
        if low == "redo" || low == "redo that" {
            postKeyCombo(6, flags: [.maskCommand, .maskShift])
            return "Redid action"
        }
        if low == "copy" || low == "copy that" {
            postKeyCombo(8, flags: [.maskCommand])
            return "Copied"
        }
        if low == "paste" || low == "paste it" || low == "paste that" {
            postKeyCombo(9, flags: [.maskCommand])
            return "Pasted"
        }
        if low == "select all" {
            postKeyCombo(0, flags: [.maskCommand])
            return "Selected all"
        }
        if low == "save" || low == "save this" || low == "save file" {
            postKeyCombo(1, flags: [.maskCommand])
            return "Saved"
        }
        if low == "tile left" || low == "snap left" || low == "move window left" {
            tileFrontWindow(side: "left")
            return "Tiled left"
        }
        if low == "tile right" || low == "snap right" || low == "move window right" {
            tileFrontWindow(side: "right")
            return "Tiled right"
        }
        if low == "maximize" || low == "maximize window" {
            tileFrontWindow(side: "max")
            return "Maximized window"
        }
        if low == "play music" || low == "play some music" || low == "resume music" {
            let p = Process()
            p.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
            p.arguments = ["-e", "tell application \"Music\" to play"]
            try? p.run()
            return "Playing Music"
        }
        if low == "pause music" || low == "pause it" || low == "pause the music" {
            let p = Process()
            p.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
            p.arguments = ["-e", "tell application \"Music\" to pause"]
            try? p.run()
            return "Paused Music"
        }
        return nil
    }

    static func tileFrontWindow(side: String) {
        guard let front = NSWorkspace.shared.frontmostApplication,
              let screen = NSScreen.main ?? NSScreen.screens.first else { return }
        let appEl = AXUIElementCreateApplication(front.processIdentifier)
        var winRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &winRef) == .success,
              let win = winRef, CFGetTypeID(win) == AXUIElementGetTypeID() else { return }
        let axWin = unsafeBitCast(win, to: AXUIElement.self)
        let vis = screen.visibleFrame
        let full = screen.frame
        let topY = full.height - vis.maxY
        var targetPos: CGPoint
        var targetSize: CGSize
        if side == "left" {
            targetPos = CGPoint(x: vis.minX, y: topY)
            targetSize = CGSize(width: floor(vis.width / 2), height: vis.height)
        } else if side == "right" {
            targetPos = CGPoint(x: vis.minX + floor(vis.width / 2), y: topY)
            targetSize = CGSize(width: ceil(vis.width / 2), height: vis.height)
        } else {
            targetPos = CGPoint(x: vis.minX, y: topY)
            targetSize = CGSize(width: vis.width, height: vis.height)
        }
        if let posVal = AXValueCreate(.cgPoint, &targetPos) {
            AXUIElementSetAttributeValue(axWin, kAXPositionAttribute as CFString, posVal)
        }
        if let szVal = AXValueCreate(.cgSize, &targetSize) {
            AXUIElementSetAttributeValue(axWin, kAXSizeAttribute as CFString, szVal)
        }
    }

    static func captureMainDisplayImage() -> CGImage? {
        typealias Fn = @convention(c) (CGDirectDisplayID) -> Unmanaged<CGImage>?
        guard let sym = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CGDisplayCreateImage") else {
            return nil
        }
        let fn = unsafeBitCast(sym, to: Fn.self)
        return fn(CGMainDisplayID())?.takeRetainedValue()
    }

    private static func computeFrameHash(rep: NSBitmapImageRep) -> String {
        guard let data = rep.bitmapData else { return "" }
        let total = rep.bytesPerRow * rep.pixelsHigh
        guard total > 0 else { return "" }
        let step = max(1, total / 1024)
        var hash: UInt64 = 14_695_981_039_346_656_037
        var idx = 0
        while idx < total {
            hash ^= UInt64(data[idx] & 0xF0)
            hash &*= 1_099_511_628_211
            idx += step
        }
        return String(hash, radix: 16)
    }

    static func captureScreenJpegBase64(maxEdge: CGFloat = 768, diffGate: FrameDiffGate? = nil) -> [String: Any]? {
        guard CGPreflightScreenCaptureAccess() else { return nil }
        let frontName = NSWorkspace.shared.frontmostApplication?.localizedName
        if isPrivacyBlockedApp(frontName) { return nil }
        let cgImg: CGImage
        let image: NSImage
        if let fastImg = captureMainDisplayImage() {
            cgImg = fastImg
            image = NSImage(cgImage: fastImg, size: NSSize(width: fastImg.width, height: fastImg.height))
        } else {
            let tmpPath = "/tmp/skydive-live-\(UUID().uuidString).jpg"
            defer { try? FileManager.default.removeItem(atPath: tmpPath) }
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
            proc.arguments = ["-x", "-C", "-t", "jpg", tmpPath]
            do {
                try proc.run()
                proc.waitUntilExit()
            } catch {
                return nil
            }
            guard proc.terminationStatus == 0,
                  let loaded = NSImage(contentsOfFile: tmpPath),
                  let loadedCg = loaded.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
                return nil
            }
            image = loaded
            cgImg = loadedCg
        }
        let srcW = CGFloat(cgImg.width)
        let srcH = CGFloat(cgImg.height)
        let scale = min(1.0, maxEdge / max(srcW, srcH))
        let dstW = max(1, Int(round(srcW * scale)))
        let dstH = max(1, Int(round(srcH * scale)))
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: dstW,
            pixelsHigh: dstH,
            bitsPerSample: 8,
            samplesPerPixel: 4,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: .deviceRGB,
            bytesPerRow: 0,
            bitsPerPixel: 0
        ) else { return nil }
        NSGraphicsContext.saveGraphicsState()
        if let ctx = NSGraphicsContext(bitmapImageRep: rep) {
            NSGraphicsContext.current = ctx
            ctx.imageInterpolation = .medium
            image.draw(in: NSRect(x: 0, y: 0, width: dstW, height: dstH))
        }
        NSGraphicsContext.restoreGraphicsState()
        guard let jpeg = rep.representation(using: .jpeg, properties: [.compressionFactor: 0.58]) else {
            return nil
        }
        var out: [String: Any] = [
            "base64": jpeg.base64EncodedString(),
            "mimeType": "image/jpeg",
            "width": dstW,
            "height": dstH,
            "frameHash": computeFrameHash(rep: rep)
        ]
        if let gate = diffGate {
            let diff = gate.feed(FrameDiffGate.sampleGrid(rep: rep))
            out["changed"] = diff.changed
            if let rect = diff.rect { out["changedRect"] = rect }
        }
        return out
    }

    static func typeOnScreen(_ text: String) {
        guard !text.isEmpty else { return }
        let utf16 = Array(text.utf16)
        let src = CGEventSource(stateID: .privateState)
        var offset = 0
        while offset < utf16.count {
            let end = min(utf16.count, offset + 20)
            var slice = Array(utf16[offset..<end])
            if let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true) {
                down.flags = []
                down.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
                down.post(tap: .cghidEventTap)
            }
            if let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false) {
                up.flags = []
                up.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
                up.post(tap: .cghidEventTap)
            }
            offset = end
            usleep(4_000)
        }
    }

    static func renderUiPreview(to outPath: String) -> Bool {
        let size = NSSize(width: 960, height: 420)
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: Int(size.width),
            pixelsHigh: Int(size.height),
            bitsPerSample: 8,
            samplesPerPixel: 4,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: .deviceRGB,
            bytesPerRow: 0,
            bitsPerPixel: 0
        ) else { return false }
        NSGraphicsContext.saveGraphicsState()
        guard let ctx = NSGraphicsContext(bitmapImageRep: rep) else { return false }
        NSGraphicsContext.current = ctx
        let bg = NSGradient(
            starting: NSColor(calibratedRed: 0.14, green: 0.22, blue: 0.34, alpha: 1.0),
            ending: NSColor(calibratedRed: 0.06, green: 0.10, blue: 0.18, alpha: 1.0)
        )
        bg?.draw(in: NSRect(origin: .zero, size: size), angle: -90)

        let orb = OrbView(frame: NSRect(x: 461, y: 364, width: 38, height: 38))
        orb.mode = "listening"
        ctx.saveGraphicsState()
        NSAffineTransform(transform: {
            let t = AffineTransform(translationByX: orb.frame.minX, byY: orb.frame.minY)
            return t
        }()).concat()
        orb.draw(orb.bounds)
        ctx.restoreGraphicsState()

        let cardRect = NSRect(x: 270, y: 290, width: 420, height: 64)
        let cardShadow = NSShadow()
        cardShadow.shadowColor = NSColor.black.withAlphaComponent(0.36)
        cardShadow.shadowBlurRadius = 22
        cardShadow.shadowOffset = NSSize(width: 0, height: -6)
        cardShadow.set()
        let cardPath = NSBezierPath(roundedRect: cardRect, xRadius: 16, yRadius: 16)
        NSColor(calibratedRed: 0.09, green: 0.10, blue: 0.13, alpha: 0.84).setFill()
        cardPath.fill()
        NSColor.white.withAlphaComponent(0.15).setStroke()
        cardPath.lineWidth = 1.0
        cardPath.stroke()
        NSShadow().set()

        let para = NSMutableParagraphStyle()
        para.lineSpacing = 3
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 14, weight: .regular),
            .foregroundColor: NSColor.white.withAlphaComponent(0.95),
            .paragraphStyle: para
        ]
        ("Press Control + Command + Q to lock your Mac right away. I also circled the settings button below." as NSString)
            .draw(in: cardRect.insetBy(dx: 18, dy: 12), withAttributes: attrs)

        let canvas = SkydiveCanvasView(frame: NSRect(origin: .zero, size: size))
        canvas.items = [
            OverlayItem(
                kind: "draw",
                shape: "circle",
                x: 280,
                y: 660,
                w: 0,
                h: 0,
                r: 36,
                x2: 0,
                y2: 0,
                points: [],
                text: "Settings",
                colorName: "coral",
                createdAt: 0
            ),
            OverlayItem(
                kind: "draw",
                shape: "arrow",
                x: 420,
                y: 720,
                w: 0,
                h: 0,
                r: 0,
                x2: 325,
                y2: 675,
                points: [],
                text: "Click here",
                colorName: "amber",
                createdAt: 0
            )
        ]
        ctx.saveGraphicsState()
        let cg = ctx.cgContext
        cg.translateBy(x: 0, y: size.height)
        cg.scaleBy(x: 1, y: -1)
        NSGraphicsContext.current = NSGraphicsContext(cgContext: cg, flipped: true)
        canvas.draw(canvas.bounds)
        NSGraphicsContext.current = ctx
        ctx.restoreGraphicsState()

        NSGraphicsContext.restoreGraphicsState()
        guard let png = rep.representation(using: .png, properties: [:]) else { return false }
        return (try? png.write(to: URL(fileURLWithPath: outPath))) != nil
    }
}

final class DaemonClient {
    let socketPath: String
    private let queue = DispatchQueue(label: "local.cua.skydive.daemon", qos: .userInitiated)

    init(socketPath: String = "/tmp/skydive-daemon.sock") {
        self.socketPath = socketPath
    }

    func send(
        _ payload: [String: Any],
        onEvent: (([String: Any], @escaping ([String: Any]) -> Void) -> Void)? = nil,
        completion: @escaping ([String: Any]?) -> Void
    ) {
        queue.async { [socketPath] in
            let fd = socket(AF_UNIX, SOCK_STREAM, 0)
            guard fd >= 0 else { completion(nil); return }
            defer { close(fd) }
            var addr = sockaddr_un()
            addr.sun_family = sa_family_t(AF_UNIX)
            let bytes = socketPath.utf8CString
            let maxLen = MemoryLayout.size(ofValue: addr.sun_path)
            guard bytes.count <= maxLen else { completion(nil); return }
            withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
                ptr.withMemoryRebound(to: CChar.self, capacity: maxLen) { dest in
                    for idx in 0..<bytes.count { dest[idx] = bytes[idx] }
                }
            }
            let addrLen = socklen_t(MemoryLayout<sockaddr_un>.size)
            let connected = withUnsafePointer(to: &addr) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                    Darwin.connect(fd, sockPtr, addrLen) == 0
                }
            }
            guard connected else { completion(nil); return }
            let writeObj: ([String: Any]) -> Void = { msg in
                guard let data = try? JSONSerialization.data(withJSONObject: msg),
                      var str = String(data: data, encoding: .utf8) else { return }
                str.append("\n")
                let utf8 = Array(str.utf8)
                var sent = 0
                while sent < utf8.count {
                    let n = utf8.withUnsafeBytes { raw -> Int in
                        guard let base = raw.baseAddress else { return -1 }
                        return Darwin.write(fd, base.advanced(by: sent), utf8.count - sent)
                    }
                    if n <= 0 { break }
                    sent += n
                }
            }
            writeObj(payload)
            var buffer = Data()
            var chunk = [UInt8](repeating: 0, count: 4096)
            var finalObj: [String: Any]?
            while true {
                let nread = Darwin.read(fd, &chunk, chunk.count)
                if nread <= 0 { break }
                buffer.append(chunk, count: nread)
                while let nlIdx = buffer.firstIndex(of: 0x0A) {
                    let row = buffer.subdata(in: 0..<nlIdx)
                    buffer.removeSubrange(0...nlIdx)
                    guard let obj = (try? JSONSerialization.jsonObject(with: row)) as? [String: Any] else { continue }
                    let ev = obj["event"] as? String
                    if ev == "step" || ev == "overlay" || ev == "need_frame" {
                        onEvent?(obj, writeObj)
                    } else {
                        finalObj = (obj["result"] as? [String: Any]) ?? obj
                        completion(finalObj)
                        return
                    }
                }
            }
            completion(finalObj)
        }
    }
}

final class ContinuousElevenLabsStreamer {
    private let apiKey: String
    private let engine = AVAudioEngine()
    private let sendQueue = DispatchQueue(label: "local.cua.skydive.audio", qos: .userInteractive)
    private var task: URLSessionWebSocketTask?
    private var session: URLSession?
    private var pcmBuffer = Data()
    private var active = false
    private var sessionReady = false
    private var onPartial: ((String) -> Void)?
    private var onCommit: ((String) -> Void)?
    private var onError: ((String) -> Void)?

    init(apiKey: String) {
        self.apiKey = apiKey
    }

    func start(
        onPartial: @escaping (String) -> Void,
        onCommit: @escaping (String) -> Void,
        onError: @escaping (String) -> Void
    ) {
        guard !active else { return }
        active = true
        self.onPartial = onPartial
        self.onCommit = onCommit
        self.onError = onError
        openSocket()
        startMic()
    }

    func stop() {
        active = false
        sessionReady = false
        engine.inputNode.removeTap(onBus: 0)
        if engine.isRunning { engine.stop() }
        task?.cancel(with: .normalClosure, reason: nil)
        task = nil
        session?.invalidateAndCancel()
        session = nil
        sendQueue.async { [weak self] in self?.pcmBuffer.removeAll(keepingCapacity: false) }
    }

    private func openSocket() {
        sessionReady = false
        let urlStr = "wss://api.elevenlabs.io/v1/speech-to-text/realtime"
            + "?model_id=scribe_v2_realtime&audio_format=pcm_16000&commit_strategy=vad"
            + "&vad_silence_threshold_secs=0.72&vad_threshold=0.52&min_speech_duration_ms=140"
            + "&filter_background_audio=true&language_code=en"
        guard let url = URL(string: urlStr) else {
            onError?("Invalid ElevenLabs URL")
            return
        }
        var request = URLRequest(url: url)
        request.setValue(apiKey, forHTTPHeaderField: "xi-api-key")
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 30
        let urlSession = URLSession(configuration: cfg)
        let wsTask = urlSession.webSocketTask(with: request)
        self.session = urlSession
        self.task = wsTask
        wsTask.resume()
        receiveLoop(wsTask)
    }

    private func startMic() {
        if engine.isRunning { engine.stop() }
        engine.reset()
        let input = engine.inputNode
        guard let targetFmt = AVAudioFormat(
            commonFormat: .pcmFormatInt16,
            sampleRate: 16000,
            channels: 1,
            interleaved: true
        ) else {
            onError?("Failed to configure 16kHz mic format")
            stop()
            return
        }
        var cachedConverter: AVAudioConverter?
        var cachedRate: Double = 0
        var cachedChannels: AVAudioChannelCount = 0
        input.removeTap(onBus: 0)
        input.installTap(onBus: 0, bufferSize: 1600, format: nil) { [weak self] buffer, _ in
            guard let self, self.active, buffer.frameLength > 0 else { return }
            let srcFmt = buffer.format
            guard srcFmt.sampleRate > 0, srcFmt.channelCount > 0 else { return }
            if cachedConverter == nil || cachedRate != srcFmt.sampleRate || cachedChannels != srcFmt.channelCount {
                cachedConverter = AVAudioConverter(from: srcFmt, to: targetFmt)
                cachedRate = srcFmt.sampleRate
                cachedChannels = srcFmt.channelCount
            }
            guard let converter = cachedConverter else { return }
            let ratio = targetFmt.sampleRate / srcFmt.sampleRate
            let outCapacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 64
            guard let outBuf = AVAudioPCMBuffer(pcmFormat: targetFmt, frameCapacity: outCapacity) else { return }
            var provided = false
            var convErr: NSError?
            let status = converter.convert(to: outBuf, error: &convErr) { _, outStatus in
                if provided {
                    outStatus.pointee = .noDataNow
                    return nil
                }
                provided = true
                outStatus.pointee = .haveData
                return buffer
            }
            guard status != .error, outBuf.frameLength > 0, let int16Ptr = outBuf.int16ChannelData else { return }
            let data = Data(bytes: int16Ptr[0], count: Int(outBuf.frameLength) * 2)
            self.sendQueue.async { [weak self] in
                guard let self, self.active else { return }
                self.pcmBuffer.append(data)
                if self.sessionReady && self.pcmBuffer.count >= 1920 {
                    let chunk = self.pcmBuffer
                    self.pcmBuffer.removeAll(keepingCapacity: true)
                    self.sendChunk(chunk)
                }
            }
        }
        do {
            engine.prepare()
            try engine.start()
        } catch {
            onError?("Mic start failed: \(error.localizedDescription)")
            stop()
        }
    }

    private func sendChunk(_ data: Data) {
        guard let wsTask = task else { return }
        let payload: [String: Any] = [
            "message_type": "input_audio_chunk",
            "audio_base_64": data.base64EncodedString(),
            "commit": false,
            "sample_rate": 16000
        ]
        guard let bytes = try? JSONSerialization.data(withJSONObject: payload),
              let text = String(data: bytes, encoding: .utf8) else { return }
        wsTask.send(.string(text)) { _ in }
    }

    private func receiveLoop(_ wsTask: URLSessionWebSocketTask) {
        wsTask.receive { [weak self] result in
            guard let self else { return }
            switch result {
            case .failure(let err):
                guard self.active, self.task === wsTask else { return }
                self.sessionReady = false
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
                    guard let self, self.active else { return }
                    self.openSocket()
                }
                _ = err
            case .success(let message):
                if case .string(let text) = message,
                   let data = text.data(using: .utf8),
                   let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
                    self.handleServerMessage(obj)
                }
                if self.active && self.task === wsTask {
                    self.receiveLoop(wsTask)
                }
            }
        }
    }

    private func handleServerMessage(_ obj: [String: Any]) {
        let kind = obj["message_type"] as? String ?? ""
        if kind == "session_started" {
            sendQueue.async { [weak self] in
                guard let self else { return }
                self.sessionReady = true
                if !self.pcmBuffer.isEmpty {
                    let flush = self.pcmBuffer
                    self.pcmBuffer.removeAll(keepingCapacity: true)
                    self.sendChunk(flush)
                }
            }
        } else if kind == "partial_transcript" {
            let txt = (obj["text"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !txt.isEmpty { onPartial?(txt) }
        } else if kind == "committed_transcript" {
            let txt = (obj["text"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !txt.isEmpty { onCommit?(txt) }
        } else if kind.contains("error") {
            let msg = (obj["error"] as? String) ?? kind
            onError?(msg)
        }
    }
}

final class ScreenFrameBuffer {
    private let queue = DispatchQueue(label: "local.cua.skydive.frames", qos: .utility)
    private var timer: DispatchSourceTimer?
    private var capturing = false
    private var latestFrame: [String: Any]?
    private var latestAt: TimeInterval = 0

    func start() {
        queue.async { [weak self] in
            guard let self, self.timer == nil else { return }
            self.captureOnce()
            let t = DispatchSource.makeTimerSource(queue: self.queue)
            t.schedule(deadline: .now() + 1.1, repeating: 1.1)
            t.setEventHandler { [weak self] in self?.captureOnce() }
            self.timer = t
            t.resume()
        }
    }

    func stop() {
        queue.async { [weak self] in
            self?.timer?.cancel()
            self?.timer = nil
            self?.latestFrame = nil
            self?.latestAt = 0
        }
    }

    func freshOrCapture(maxAgeSecs: TimeInterval = 2.5) -> [String: Any]? {
        var cached: [String: Any]?
        var age: TimeInterval = 999
        queue.sync {
            cached = latestFrame
            age = ProcessInfo.processInfo.systemUptime - latestAt
        }
        if let cached, age <= maxAgeSecs { return cached }
        return ScreenTools.captureScreenJpegBase64(maxEdge: 768)
    }

    private func captureOnce() {
        guard !capturing, CGPreflightScreenCaptureAccess() else { return }
        capturing = true
        defer { capturing = false }
        if let frame = ScreenTools.captureScreenJpegBase64(maxEdge: 768) {
            latestFrame = frame
            latestAt = ProcessInfo.processInfo.systemUptime
        }
    }
}

final class SkydiveAppDelegate: NSObject, NSApplicationDelegate {
    private var statusItem: NSStatusItem?
    private var statusMenu: NSMenu?
    private let stage = SkydiveStageHud()
    private let overlay = SkydiveOverlayController()
    private let commandBar = CommandBarController()
    private let frameBuffer = ScreenFrameBuffer()
    private let daemon = DaemonClient()
    private var streamer: ContinuousElevenLabsStreamer?
    private let localStreamer = LocalSpeechStreamer()
    private var voiceMode = "elevenlabs"
    private var clauseTracker = LiveClauseTracker()
    private var mouseTracker = MouseTakeoverTracker()
    private var numberedTargets: [AxElementInfo] = []
    private var geminiMenuItem: NSMenuItem?
    private var haikuMenuItem: NSMenuItem?
    private var elevenVoiceMenuItem: NSMenuItem?
    private var localVoiceMenuItem: NSMenuItem?
    private var activeEnginePrimary = "claude-haiku"
    private var isLive = false
    private var isActing = false
    private var activeTurnId = 0
    private var rightOptionDownAt: TimeInterval = 0
    private var otherKeyDuringOption = false
    private var lastEscAt: TimeInterval = 0
    private var lastPrewarmed = ""
    private var pendingFragmentWork: DispatchWorkItem?
    private var axPollTimer: Timer?
    private let turnQueue = DispatchQueue(label: "local.cua.skydive.turns", qos: .userInitiated)
    private let motorQueue = DispatchQueue(label: "local.cua.skydive.motor", qos: .userInteractive)

    private let logURL: URL = {
        let dir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/cua")
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appendingPathComponent("skydive-app.log")
    }()

    private func log(_ msg: String) {
        let ts = ISO8601DateFormatter().string(from: Date())
        let line = "[\(ts)] \(msg)\n"
        guard let data = line.data(using: .utf8) else { return }
        if FileManager.default.fileExists(atPath: logURL.path),
           let handle = try? FileHandle(forWritingTo: logURL) {
            handle.seekToEndOfFile()
            handle.write(data)
            try? handle.close()
        } else {
            try? data.write(to: logURL)
        }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        setupMenuBar()
        log("Skydive.app started (pid=\(ProcessInfo.processInfo.processIdentifier))")
        if let key = loadElevenLabsKey() {
            streamer = ContinuousElevenLabsStreamer(apiKey: key)
            voiceMode = "elevenlabs"
        } else {
            log("no ElevenLabs key; defaulting to $0 local macOS speech")
            voiceMode = "local"
        }
        syncVoiceMenuState()
        setupHotkeys()
        ScreenTools.onSyntheticInput = { [weak self] in
            self?.mouseTracker.noteSyntheticInput(now: ProcessInfo.processInfo.systemUptime)
        }
        daemon.send(["op": "status"]) { [weak self] res in
            if let prim = res?["primary"] as? String {
                self?.activeEnginePrimary = prim
                self?.syncEngineMenuState()
            }
        }
        checkAndRequestPermissions(prompt: true)
    }

    private func checkAndRequestPermissions(prompt: Bool) {
        let axOpts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: prompt] as CFDictionary
        let axOk = AXIsProcessTrustedWithOptions(axOpts)
        let micStatus = AVCaptureDevice.authorizationStatus(for: .audio)
        let screenOk = CGPreflightScreenCaptureAccess()
        log("permissions: ax=\(axOk) micStatus=\(micStatus.rawValue) screenCapture=\(screenOk)")
        if micStatus == .notDetermined {
            AVCaptureDevice.requestAccess(for: .audio) { [weak self] granted in
                self?.log("microphone access granted=\(granted)")
                self?.refreshBadge()
            }
        }
        refreshBadge()
        if !axOk {
            axPollTimer?.invalidate()
            axPollTimer = Timer.scheduledTimer(withTimeInterval: 2.0, repeats: true) { [weak self] timer in
                guard let self else { timer.invalidate(); return }
                if AXIsProcessTrusted() {
                    self.log("accessibility permission granted")
                    self.refreshBadge()
                    timer.invalidate()
                }
            }
        }
    }

    private func loadElevenLabsKey() -> String? {
        if let envKey = ProcessInfo.processInfo.environment["ELEVENLABS_API_KEY"], !envKey.isEmpty {
            return envKey.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        let path = (NSHomeDirectory() as NSString)
            .appendingPathComponent(".config/cua/secrets/elevenlabs-api-key")
        return try? String(contentsOfFile: path, encoding: .utf8)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func refreshBadge() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if self.isLive {
                self.statusItem?.button?.title = self.isActing ? "SD⚡" : "SD●"
            } else {
                let ax = AXIsProcessTrusted()
                let mic = AVCaptureDevice.authorizationStatus(for: .audio) == .authorized
                self.statusItem?.button?.title = (ax && mic) ? "SD" : "SD!"
            }
        }
    }

    private func setupMenuBar() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        item.button?.title = "SD"
        item.button?.target = self
        item.button?.action = #selector(statusBarClicked(_:))
        item.button?.sendAction(on: [.leftMouseUp, .rightMouseUp])

        let menu = NSMenu()
        menu.addItem(withTitle: "Tap Right Option (⌥) or Click SD to Toggle", action: nil, keyEquivalent: "")
        menu.addItem(withTitle: "Option + Space to Type · Move Mouse or Esc×2 to Stop", action: nil, keyEquivalent: "")
        menu.addItem(.separator())
        let toggle = NSMenuItem(title: "Toggle Live Skydive", action: #selector(toggleLive), keyEquivalent: "")
        toggle.target = self
        menu.addItem(toggle)
        let typeCmd = NSMenuItem(title: "Type Command (⌥Space)", action: #selector(openCommandBar), keyEquivalent: "")
        typeCmd.target = self
        menu.addItem(typeCmd)
        let clear = NSMenuItem(title: "Clear Drawings", action: #selector(clearDrawings), keyEquivalent: "")
        clear.target = self
        menu.addItem(clear)
        menu.addItem(.separator())
        let engHaiku = NSMenuItem(title: "Engine: Claude Haiku ($0 Sub · Default)", action: #selector(useClaudeHaikuEngine), keyEquivalent: "")
        engHaiku.target = self
        menu.addItem(engHaiku)
        let engGemini = NSMenuItem(title: "Engine: Gemini 4 Live (Turbo · API)", action: #selector(useGeminiLiveEngine), keyEquivalent: "")
        engGemini.target = self
        menu.addItem(engGemini)
        self.geminiMenuItem = engGemini
        self.haikuMenuItem = engHaiku
        syncEngineMenuState()
        menu.addItem(.separator())
        let vEleven = NSMenuItem(title: "Voice: ElevenLabs Realtime (Fastest)", action: #selector(useElevenLabsVoice), keyEquivalent: "")
        vEleven.target = self
        menu.addItem(vEleven)
        let vLocal = NSMenuItem(title: "Voice: Local macOS ($0 Offline)", action: #selector(useLocalVoice), keyEquivalent: "")
        vLocal.target = self
        menu.addItem(vLocal)
        self.elevenVoiceMenuItem = vEleven
        self.localVoiceMenuItem = vLocal
        syncVoiceMenuState()
        menu.addItem(.separator())
        let perms = NSMenuItem(title: "Request Permissions", action: #selector(requestPermsMenu), keyEquivalent: "")
        perms.target = self
        menu.addItem(perms)
        let status = NSMenuItem(title: "Check Daemon Status", action: #selector(checkStatus), keyEquivalent: "")
        status.target = self
        menu.addItem(status)
        menu.addItem(.separator())
        let quit = NSMenuItem(title: "Quit Skydive", action: #selector(quitApp), keyEquivalent: "q")
        quit.target = self
        menu.addItem(quit)
        self.statusMenu = menu
        self.statusItem = item
    }

    @objc private func statusBarClicked(_ sender: NSStatusBarButton) {
        guard let event = NSApp.currentEvent else {
            toggleLive()
            return
        }
        if event.type == .rightMouseUp || event.modifierFlags.contains(.control) {
            if let menu = statusMenu {
                menu.popUp(positioning: nil, at: NSPoint(x: 0, y: sender.bounds.height + 4), in: sender)
            }
        } else {
            toggleLive()
        }
    }

    private func setupHotkeys() {
        NSEvent.addGlobalMonitorForEvents(matching: [.flagsChanged, .keyDown, .mouseMoved]) { [weak self] event in
            self?.handleEvent(event)
        }
        NSEvent.addLocalMonitorForEvents(matching: [.flagsChanged, .keyDown, .mouseMoved]) { [weak self] event in
            self?.handleEvent(event)
            return event
        }
    }

    private func handleEvent(_ event: NSEvent) {
        if event.type == .mouseMoved {
            guard isActing else { return }
            if let cg = event.cgEvent, cg.getIntegerValueField(.eventSourceUserData) == ScreenTools.syntheticEventTag {
                return
            }
            if mouseTracker.recordMouseMove(at: NSEvent.mouseLocation, now: ProcessInfo.processInfo.systemUptime) {
                activeTurnId += 1
                isActing = false
                mouseTracker.reset()
                refreshBadge()
                daemon.send(["op": "abort", "reason": "user moved mouse"]) { _ in }
                stage.showAnswer("Paused — you took control", mode: "listening", keepOrb: isLive, fadeCardAfter: 2.0)
                log("mouse takeover abort")
            }
            return
        }
        if event.type == .flagsChanged && event.keyCode == 61 {
            let optDown = event.modifierFlags.contains(.option)
            if optDown {
                rightOptionDownAt = ProcessInfo.processInfo.systemUptime
                otherKeyDuringOption = false
            } else if rightOptionDownAt > 0 {
                let held = ProcessInfo.processInfo.systemUptime - rightOptionDownAt
                let cleanTap = !otherKeyDuringOption && held <= 0.55
                rightOptionDownAt = 0
                if cleanTap {
                    DispatchQueue.main.async { [weak self] in self?.toggleLive() }
                }
            }
        } else if event.type == .keyDown {
            if rightOptionDownAt > 0 {
                otherKeyDuringOption = true
            }
            if event.keyCode == 49 && event.modifierFlags.contains(.option)
                && !event.modifierFlags.contains(.command) && !event.modifierFlags.contains(.control) {
                DispatchQueue.main.async { [weak self] in self?.openCommandBar() }
                return
            }
            if event.keyCode == 53 {
                let now = ProcessInfo.processInfo.systemUptime
                if now - lastEscAt <= 0.45 {
                    lastEscAt = 0
                    DispatchQueue.main.async { [weak self] in self?.stopLive(reason: "double-Escape") }
                } else {
                    lastEscAt = now
                }
            }
        }
    }

    private func syncEngineMenuState() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.geminiMenuItem?.state = self.activeEnginePrimary == "gemini-live" ? .on : .off
            self.haikuMenuItem?.state = self.activeEnginePrimary == "claude-haiku" ? .on : .off
        }
    }

    private func syncVoiceMenuState() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.elevenVoiceMenuItem?.state = self.voiceMode == "elevenlabs" ? .on : .off
            self.localVoiceMenuItem?.state = self.voiceMode == "local" ? .on : .off
        }
    }

    @objc private func useElevenLabsVoice() {
        guard streamer != nil else {
            stage.showAnswer("No ElevenLabs API key found", mode: "confirm", keepOrb: isLive, fadeCardAfter: 3.0)
            return
        }
        voiceMode = "elevenlabs"
        syncVoiceMenuState()
        if isLive { stopLive(reason: "voice switch"); startLive() }
        else { stage.showAnswer("Voice: ElevenLabs Realtime", mode: "listening", keepOrb: false, fadeCardAfter: 2.0) }
    }

    @objc private func useLocalVoice() {
        voiceMode = "local"
        syncVoiceMenuState()
        if isLive { stopLive(reason: "voice switch"); startLive() }
        else { stage.showAnswer("Voice: Local macOS ($0 Offline)", mode: "listening", keepOrb: false, fadeCardAfter: 2.0) }
    }

    @objc private func openCommandBar() {
        commandBar.toggle { [weak self] text in
            guard let self else { return }
            self.log("typed command: \(text)")
            self.dispatchLiveClause(text)
        }
    }

    @objc private func useGeminiLiveEngine() {
        switchEngine("gemini-live", label: "Gemini 4 Live (Fast · API)")
    }

    @objc private func useClaudeHaikuEngine() {
        switchEngine("claude-haiku", label: "Claude Haiku ($0 Sub)")
    }

    private func switchEngine(_ primary: String, label: String) {
        activeEnginePrimary = primary
        syncEngineMenuState()
        stage.showCaption("Switching to \(label)…", mode: "acting", showOrb: isLive)
        daemon.send(["op": "set_engine", "primary": primary]) { [weak self] res in
            guard let self else { return }
            if (res?["ok"] as? Bool) == true {
                self.log("switched engine to \(primary)")
                self.stage.showAnswer("Engine: \(label)", mode: "listening", keepOrb: self.isLive, fadeCardAfter: 2.5)
            } else {
                let err = res?["error"] as? String ?? "failed"
                self.stage.showAnswer("Engine switch error: \(err)", mode: "confirm", keepOrb: self.isLive, fadeCardAfter: 3.5)
            }
        }
    }

    @objc private func toggleLive() {
        if isLive {
            stopLive(reason: "user toggled off")
        } else {
            startLive()
        }
    }

    @objc private func clearDrawings() {
        overlay.clear()
        if isLive { stage.showOrbOnly(mode: "listening") }
    }

    @objc private func requestPermsMenu() {
        checkAndRequestPermissions(prompt: true)
    }

    @objc private func checkStatus() {
        daemon.send(["op": "status"]) { [weak self] res in
            guard let res else {
                self?.stage.showCaption("Skydive daemon offline", showOrb: false, autoHideAfter: 3)
                return
            }
            let eng = res["engine"] as? String ?? "ready"
            let runs = res["runs"] as? Int ?? 0
            self?.stage.showCaption("Ready · \(eng) · \(runs) runs", showOrb: false, autoHideAfter: 2.5)
        }
    }

    @objc private func quitApp() {
        streamer?.stop()
        localStreamer.stop()
        overlay.clear()
        stage.hide()
        NSApp.terminate(nil)
    }

    private func startLive() {
        let useLocal = (voiceMode == "local") || (streamer == nil)
        let micStatus = AVCaptureDevice.authorizationStatus(for: .audio)
        if micStatus == .denied || micStatus == .restricted {
            log("startLive blocked: mic denied")
            stage.showCaption("Enable Microphone for Skydive in System Settings", showOrb: false, autoHideAfter: 4)
            return
        }
        if micStatus == .notDetermined {
            AVCaptureDevice.requestAccess(for: .audio) { [weak self] granted in
                DispatchQueue.main.async {
                    if granted { self?.startLive() }
                    else { self?.stage.showCaption("Microphone permission denied", showOrb: false, autoHideAfter: 3) }
                }
            }
            return
        }
        isLive = true
        isActing = false
        lastPrewarmed = ""
        clauseTracker.reset()
        refreshBadge()
        log("live session started (voice=\(useLocal ? "local" : "elevenlabs"))")
        frameBuffer.start()
        stage.showOrbOnly(mode: "listening")
        let handlePartial: (String) -> Void = { [weak self] partial in
            guard let self, self.isLive else { return }
            self.pendingFragmentWork?.cancel()
            self.pendingFragmentWork = nil
            self.overlay.clearBubblesOnly()
            self.stage.showCaption(partial, mode: "listening", showOrb: true)
            if partial.count >= 8 && partial != self.lastPrewarmed {
                self.lastPrewarmed = partial
                self.daemon.send(["op": "prewarm_target", "text": partial]) { _ in }
            }
            if let clause = self.clauseTracker.consumePartial(partial) {
                self.log("mid-speech clause: \(clause)")
                self.dispatchLiveClause(clause)
            }
        }
        let handleCommit: (String) -> Void = { [weak self] committed in
            guard let self, self.isLive else { return }
            self.pendingFragmentWork?.cancel()
            self.pendingFragmentWork = nil
            if let tail = self.clauseTracker.consumeCommit(committed) {
                self.log("vad commit clause: \(tail)")
                self.dispatchLiveClause(tail)
            } else if self.clauseTracker.hasPendingFragment {
                let work = DispatchWorkItem { [weak self] in
                    guard let self, self.isLive, let flushed = self.clauseTracker.flushPendingFragment() else { return }
                    self.log("flushed pending fragment: \(flushed)")
                    self.dispatchLiveClause(flushed)
                }
                self.pendingFragmentWork = work
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.6, execute: work)
            }
        }
        let handleError: (String) -> Void = { [weak self] msg in
            self?.log("streamer error: \(msg)")
            self?.stage.showCaption("Audio error: \(msg)", showOrb: true, autoHideAfter: 3)
        }
        if useLocal {
            localStreamer.start(onPartial: handlePartial, onCommit: handleCommit, onError: handleError)
        } else {
            streamer?.start(onPartial: handlePartial, onCommit: handleCommit, onError: handleError)
        }
    }

    private func stopLive(reason: String) {
        guard isLive || isActing else { return }
        isLive = false
        isActing = false
        pendingFragmentWork?.cancel()
        pendingFragmentWork = nil
        streamer?.stop()
        localStreamer.stop()
        numberedTargets.removeAll()
        frameBuffer.stop()
        clauseTracker.reset()
        overlay.clear()
        stage.hide()
        refreshBadge()
        log("live session stopped (\(reason))")
        daemon.send(["op": "live_end", "reason": reason]) { _ in }
    }

    private func dispatchLiveClause(_ clause: String) {
        let low = clause.lowercased().trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters))
        if low == "banana" || low == "bananas" {
            return
        }
        if low == "hi" || low == "hello" || low == "hey" {
            stage.showAnswer("Listening — what should I do?", mode: "listening", keepOrb: true, fadeCardAfter: 2.5)
            return
        }
        if low == "clear" || low == "clear screen" || low == "clear drawings" || low == "clear overlay" {
            overlay.clear()
            stage.showOrbOnly(mode: "listening")
            return
        }
        if low == "stop" || low == "stop skydive" || low == "stop listening" || low == "turn off" {
            stopLive(reason: "voice stop")
            return
        }
        if low == "lock my screen" || low == "lock my mac" {
            stopLive(reason: "lock screen")
            ScreenTools.postKeyCombo(12, flags: [.maskControl, .maskCommand])
            return
        }
        if LiveClauseTracker.isCancelClause(clause) {
            activeTurnId += 1
            isActing = false
            refreshBadge()
            daemon.send(["op": "abort", "reason": "user cancelled"]) { _ in }
            stage.showOrbOnly(mode: "listening")
            log("cancelled in-flight turn: \(clause)")
            return
        }
        if LiveClauseTracker.isFillerClause(clause) {
            log("ignored filler clause: \(clause)")
            return
        }
        if let appQuery = ScreenTools.extractAppSwitchTarget(clause),
           let opened = ScreenTools.focusApp(appQuery, onDone: { [weak self] target, front in
               self?.log("focusApp(\(target)) -> frontmost=\(front)")
           }) {
            log("local fast-path: Switched to \(opened)")
            stage.showAnswer("Switched to \(opened)", mode: "acting", keepOrb: true, fadeCardAfter: 2.0)
            return
        }
        if low == "show numbers" || low == "show the numbers" || low == "number everything" {
            let scanned = AxElementScanner.scanFrontmost(maxItems: 36)
            numberedTargets = scanned
            if scanned.isEmpty {
                stage.showAnswer("No clickable controls found", mode: "listening", keepOrb: isLive, fadeCardAfter: 2.0)
            } else {
                overlay.showNumberBadges(scanned)
                stage.showAnswer("Showing \(scanned.count) controls — say a number to click", mode: "listening", keepOrb: isLive, fadeCardAfter: 3.0)
            }
            return
        }
        if low == "hide numbers" || low == "hide the numbers" {
            numberedTargets.removeAll()
            overlay.clearNumberBadges()
            if isLive { stage.showOrbOnly(mode: "listening") }
            return
        }
        if !numberedTargets.isEmpty, let pick = AxElementScanner.parseNumberPick(clause), pick <= numberedTargets.count {
            let target = numberedTargets[pick - 1]
            numberedTargets.removeAll()
            overlay.clearNumberBadges()
            overlay.applyDrawAction(["shape": "point", "x": Double(target.rect.midX), "y": Double(target.rect.midY), "color": "cyan"])
            motorQueue.async { ScreenTools.clickScreen(normX: target.rect.midX, normY: target.rect.midY) }
            stage.showAnswer("Clicked #\(pick) \"\(target.label)\"", mode: "acting", keepOrb: isLive, fadeCardAfter: 1.8)
            log("local Set-of-Mark click #\(pick): \(target.label)")
            return
        }
        if let localSummary = ScreenTools.tryFastLocalCommand(clause) {
            log("local fast-path: \(localSummary)")
            stage.showAnswer(localSummary, mode: "acting", keepOrb: isLive, fadeCardAfter: 2.0)
            return
        }
        if let ocrIntent = LocalOcrMatcher.parse(clause),
           !ScreenTools.isPrivacyBlockedApp(NSWorkspace.shared.frontmostApplication?.localizedName) {
            let axElements = AxElementScanner.scanFrontmost(maxItems: 36)
            let axRect = AxElementScanner.match(label: ocrIntent.label, in: axElements)?.rect
            let matchedBox: CGRect?
            let via: String
            if let r = axRect {
                matchedBox = r
                via = "AX"
            } else if let cgImg = ScreenTools.captureMainDisplayImage(),
                      let r = LocalOcrMatcher.findOnScreen(label: ocrIntent.label, in: cgImg) {
                matchedBox = r
                via = "OCR"
            } else {
                matchedBox = nil
                via = ""
            }
            if let box = matchedBox {
                let cx = box.midX
                let cy = box.midY
                log("local \(via) fast-path: \(ocrIntent.verb) \"\(ocrIntent.label)\" @ (\(Int(cx)),\(Int(cy)))")
                if ocrIntent.verb == "circle" {
                    overlay.applyDrawAction([
                        "shape": "box", "x": Double(cx), "y": Double(cy),
                        "w": Double(max(44, box.width + 18)), "h": Double(max(26, box.height + 12)),
                        "label": ocrIntent.label, "color": "coral"
                    ])
                    stage.showAnswer("Highlighted \"\(ocrIntent.label)\"", mode: "listening", keepOrb: isLive, fadeCardAfter: 2.2)
                } else {
                    overlay.applyDrawAction(["shape": "point", "x": Double(cx), "y": Double(cy), "color": "cyan"])
                    let count = ocrIntent.verb == "double_click" ? 2 : 1
                    let btn = ocrIntent.verb == "right_click" ? "right" : "left"
                    motorQueue.async { ScreenTools.clickScreen(normX: cx, normY: cy, count: count, button: btn) }
                    stage.showAnswer("Clicked \"\(ocrIntent.label)\"", mode: "acting", keepOrb: isLive, fadeCardAfter: 1.8)
                }
                return
            }
        }
        if isActing {
            activeTurnId += 1
            daemon.send(["op": "abort", "reason": "superseded by new command"]) { _ in }
            log("barge-in supersede: \(clause)")
        }

        activeTurnId += 1
        let turnId = activeTurnId
        isActing = true
        refreshBadge()
        stage.showCaption(clause, mode: "acting", showOrb: true)

        let frontApp = NSWorkspace.shared.frontmostApplication?.localizedName ?? "Desktop"
        var showedAnswer = false

        let keepOrb = isLive
        let initialAx = AxElementScanner.formatSummary(AxElementScanner.scanFrontmost(maxItems: 28))
        let turnDiffGate = FrameDiffGate()
        turnQueue.async { [weak self] in
            guard let self, self.activeTurnId == turnId else { return }
            var payload: [String: Any] = [
                "op": "live_turn",
                "goal": clause,
                "frontmostApp": frontApp,
                "supportsFrames": true
            ]
            if !initialAx.isEmpty { payload["axSummary"] = initialAx }
            if frontApp.lowercased().contains("brave") {
                let bTabs = ScreenTools.readBraveFrontTabs()
                if !bTabs.isEmpty { payload["braveTabs"] = ScreenTools.braveTabsPayload(bTabs) }
            }
            if let snap = ScreenTools.captureScreenJpegBase64(maxEdge: 768, diffGate: turnDiffGate) ?? self.frameBuffer.freshOrCapture(maxAgeSecs: 2.0) {
                payload["screenImage"] = snap
            }
            self.daemon.send(
                payload,
                onEvent: { [weak self] ev, sendReply in
                    guard let self, self.activeTurnId == turnId else { return }
                    let kind = ev["event"] as? String
                    if kind == "need_frame" {
                        let delayMs = ev["delayMs"] as? Int ?? 180
                        self.motorQueue.async { [weak self] in
                            guard let self, self.activeTurnId == turnId else { return }
                            usleep(useconds_t(max(40, min(1500, delayMs)) * 1000))
                            let freshFront = DispatchQueue.main.sync {
                                NSWorkspace.shared.frontmostApplication?.localizedName ?? "Desktop"
                            }
                            let freshAx = AxElementScanner.formatSummary(AxElementScanner.scanFrontmost(maxItems: 28))
                            var frameMsg: [String: Any] = [
                                "op": "frame",
                                "frontmostApp": freshFront
                            ]
                            if !freshAx.isEmpty { frameMsg["axSummary"] = freshAx }
                            if freshFront.lowercased().contains("brave") {
                                let bTabs = ScreenTools.readBraveFrontTabs()
                                if !bTabs.isEmpty { frameMsg["braveTabs"] = ScreenTools.braveTabsPayload(bTabs) }
                            }
                            if let freshSnap = ScreenTools.captureScreenJpegBase64(maxEdge: 768, diffGate: turnDiffGate) {
                                frameMsg["screenImage"] = freshSnap
                            }
                            self.log("sent fresh post-action frame (front=\(freshFront))")
                            sendReply(frameMsg)
                        }
                        return
                    }
                    if kind == "overlay", let action = ev["action"] as? [String: Any] {
                        let op = action["op"] as? String ?? ""
                        self.log("overlay action: \(op)")
                        let num: (String) -> CGFloat? = { key in
                            if let d = action[key] as? Double { return CGFloat(d) }
                            if let i = action[key] as? Int { return CGFloat(i) }
                            return nil
                        }
                        if op == "clear_overlay" {
                            self.overlay.clear()
                            self.stage.showOrbOnly(mode: "listening")
                            return
                        }
                        if op == "draw" {
                            self.overlay.applyDrawAction(action)
                            return
                        }
                        if op == "bubble" {
                            let txt = (action["text"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                            guard !txt.isEmpty else { return }
                            showedAnswer = true
                            self.overlay.clearBubblesOnly()
                            self.stage.showAnswer(txt, mode: "listening", keepOrb: true, fadeCardAfter: 7.5)
                            return
                        }
                        self.motorQueue.async { [weak self] in
                            guard let self, self.activeTurnId == turnId else { return }
                            if op == "open_url_front", let urlStr = action["url"] as? String {
                                ScreenTools.openUrlInFront(urlStr)
                                showedAnswer = true
                            } else if op == "close_tabs" {
                                let indices = (action["indices"] as? [NSNumber])?.map { $0.intValue } ?? []
                                ScreenTools.closeBraveTabs(indices: indices)
                                showedAnswer = true
                            } else if op == "activate_tab" {
                                let idx = action["index"] as? Int
                                let query = action["query"] as? String
                                ScreenTools.activateBraveTab(index: idx, query: query)
                                showedAnswer = true
                            } else if op == "click_screen", let nx = num("x"), let ny = num("y") {
                                let cnt = action["count"] as? Int ?? 1
                                let btn = action["button"] as? String ?? "left"
                                self.overlay.applyDrawAction(["shape": "point", "x": Double(nx), "y": Double(ny), "color": "cyan"])
                                ScreenTools.clickScreen(normX: nx, normY: ny, count: cnt, button: btn)
                                showedAnswer = true
                            } else if op == "drag_screen", let x1 = num("x"), let y1 = num("y"), let x2 = num("x2"), let y2 = num("y2") {
                                ScreenTools.dragScreen(x: x1, y: y1, x2: x2, y2: y2)
                                showedAnswer = true
                            } else if op == "press_key_screen" {
                                if let keys = action["keys"] as? [String], !keys.isEmpty {
                                    for k in keys {
                                        ScreenTools.pressKeyNamed(k)
                                        usleep(35_000)
                                    }
                                } else if let k = action["key"] as? String {
                                    ScreenTools.pressKeyNamed(k)
                                }
                                showedAnswer = true
                            } else if op == "scroll_screen" {
                                let dir = action["direction"] as? String ?? "down"
                                let amt = action["amount"] as? Int ?? 16
                                ScreenTools.scrollScreenAt(direction: dir, amount: amt, normX: num("x"), normY: num("y"))
                                showedAnswer = true
                            } else if op == "focus_app", let appName = action["app"] as? String {
                                if let opened = ScreenTools.focusApp(appName, onDone: { [weak self] target, front in
                                    self?.log("focusApp(\(target)) -> frontmost=\(front)")
                                }) {
                                    self.stage.showAnswer("Switched to \(opened)", mode: "acting", keepOrb: true, fadeCardAfter: 1.8)
                                    showedAnswer = true
                                }
                            } else if op == "write_screen", let txt = action["text"] as? String {
                                ScreenTools.typeOnScreen(txt)
                                showedAnswer = true
                            }
                        }
                    }
                },
                completion: { [weak self] res in
                    guard let self, self.activeTurnId == turnId else { return }
                    self.isActing = false
                    self.refreshBadge()
                    guard self.isLive || !keepOrb else { return }
                    guard let res else {
                        self.stage.showAnswer("Daemon did not answer", mode: "confirm", keepOrb: true, fadeCardAfter: 3.0)
                        return
                    }
                    let status = res["status"] as? String ?? "done"
                    let summary = (res["summary"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    if status == "confirm_required" {
                        self.overlay.clearBubblesOnly()
                        self.stage.showAnswer("Confirm? \(summary)", mode: "confirm", keepOrb: true, fadeCardAfter: 6.0)
                    } else if !showedAnswer && !summary.isEmpty && summary != "done" {
                        self.stage.showAnswer(summary, mode: "listening", keepOrb: true, fadeCardAfter: 4.0)
                    } else if !showedAnswer {
                        self.stage.showOrbOnly(mode: "listening")
                    }
                }
            )
        }
    }
}

if let idx = CommandLine.arguments.firstIndex(of: "--render-preview"), idx + 1 < CommandLine.arguments.count {
    let outPath = CommandLine.arguments[idx + 1]
    let ok = ScreenTools.renderUiPreview(to: outPath)
    exit(ok ? 0 : 1)
}

if CommandLine.arguments.contains("--self-test") {
    let keyPath = (NSHomeDirectory() as NSString)
        .appendingPathComponent(".config/cua/secrets/elevenlabs-api-key")
    let hasKey = FileManager.default.fileExists(atPath: keyPath)
    let targetFmt = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true)
    var tracker = LiveClauseTracker()
    let c1 = tracker.consumePartial("Circle the submit button. Now open")
    let c2 = tracker.consumeCommit("Circle the submit button. Now open Calculator.")
    let ellipsisNoSplit = tracker.consumePartial("That is the wrong... highlight") == nil
    let fillerOk = LiveClauseTracker.isFillerClause("Okay, here we are on X.")
        && LiveClauseTracker.isFillerClause("Okay, here's my desktop.")
        && !LiveClauseTracker.isFillerClause("Go to my desktop.")
    let cancelOk = LiveClauseTracker.isCancelClause("Okay, forget that.")
        && !LiveClauseTracker.isCancelClause("Open Notes.")
    let trackerOk = (c1 == "Circle the submit button.") && (c2 == "Now open Calculator.") && ellipsisNoSplit && fillerOk && cancelOk
    let braveMatch = ScreenTools.extractAppSwitchTarget("All right. Can you go to my Brave tab, please?")
    let braveHi = ScreenTools.extractAppSwitchTarget("Hi. Can you go to my Brave browser, please?")
    let braveMove = ScreenTools.extractAppSwitchTarget("Just move the screen to Brave.")
    let braveNeg = ScreenTools.extractAppSwitchTarget("Yeah, so that's not going to my brave browser.")
    let tab1 = ScreenTools.extractOrdinalTabIndex("Can you go to the first tab?")
    let tabLast = ScreenTools.extractOrdinalTabIndex("Go to the last tab")
    let tabCloseNoSwitch = ScreenTools.extractOrdinalTabIndex("Yeah, close tab two.")
    let closeTabs = ScreenTools.extractCloseTabIndices("Okay, close tab two and close tab three.")
    let multiClauseApp = ScreenTools.extractAppSwitchTarget("Can you open Notes and write me a haiku?")
    let keyOk = ScreenTools.keyCodeForName("up") == 126 && ScreenTools.keyCodeForName("space") == 49
    let braveURL = braveMatch.flatMap { ScreenTools.resolveAppURL($0) }
    let dockFound = ScreenTools.findDockItem(named: "Brave Browser") != nil
    let ocrClick = LocalOcrMatcher.parse("Can you click the Settings button?")
    let ocrCircle = LocalOcrMatcher.parse("Where is New mix?")
    let ocrBlocked = LocalOcrMatcher.parse("Click Submit order")
    let ocrMulti = LocalOcrMatcher.parse("Click Notes and write a haiku")
    var mouseTakeover = MouseTakeoverTracker()
    mouseTakeover.noteSyntheticInput(now: 1.0)
    let ignoredSynthetic = !mouseTakeover.recordMouseMove(at: CGPoint(x: 100, y: 100), now: 1.1)
    let triggeredMove = !mouseTakeover.recordMouseMove(at: CGPoint(x: 100, y: 100), now: 2.0)
        && mouseTakeover.recordMouseMove(at: CGPoint(x: 160, y: 100), now: 2.05)
    let privacyOk = ScreenTools.isPrivacyBlockedApp("1Password") && !ScreenTools.isPrivacyBlockedApp("Brave Browser")
    let sampleAx = [
        AxElementInfo(role: "button", label: "Compose", rect: CGRect(x: 40, y: 120, width: 80, height: 32)),
        AxElementInfo(role: "button", label: "Settings", rect: CGRect(x: 900, y: 80, width: 40, height: 32))
    ]
    let axHit = AxElementScanner.match(label: "Compose", in: sampleAx)?.rect.midX == 80
    let numPick = AxElementScanner.parseNumberPick("click number 7") == 7 && AxElementScanner.parseNumberPick("click twelve") == 12
    let diffGate = FrameDiffGate()
    let g1 = [UInt8](repeating: 100, count: FrameDiffGate.cols * FrameDiffGate.rows)
    var g2 = g1
    g2[10 * FrameDiffGate.cols + 20] = 200
    let d1 = diffGate.feed(g1)
    let dSame = diffGate.feed(g1)
    let dChanged = diffGate.feed(g2)
    let diffOk = d1.changed && !dSame.changed && dChanged.changed && dChanged.rect != nil
    let chatterOk = LiveClauseTracker.isFillerClause("let's see") && LiveClauseTracker.isFillerClause("thanks")
    let sampleTabs = [
        ScreenTools.BraveTabInfo(index: 1, active: true, title: "Inbox - Gmail", url: "https://mail.google.com/mail/u/0/#inbox"),
        ScreenTools.BraveTabInfo(index: 4, active: false, title: "(1) Home / X", url: "https://x.com/home")
    ]
    let xTabHit = ScreenTools.matchBraveTab(query: "X", in: sampleTabs)?.index == 4
    let siteQueryX = ScreenTools.extractSiteTabQuery("And can you open X?") == "x"
    let waveAlias = ScreenTools.extractAppSwitchTarget("Go to my Wave browser, please.") == "wave browser"
    let pullUpBrowser = ScreenTools.extractAppSwitchTarget("Pull up my browser.") == "browser"
    var fragTracker = LiveClauseTracker()
    let fragHeld = fragTracker.consumeCommit("Find the...") == nil
    let fragMerged = fragTracker.consumeCommit("first post about Anthropic.") == "Find the first post about Anthropic."
    let ellipsisComplete = fragTracker.consumeCommit("Scroll down...") == "Scroll down"
    let scrollSignOk = ScreenTools.scrollAxisSign(naturalScroll: true) == 1
        && ScreenTools.scrollAxisSign(naturalScroll: false) == -1
        && LiveClauseTracker.isFillerClause("Oh.")
    let v8Ok = axHit && numPick && diffOk && chatterOk && xTabHit && siteQueryX && waveAlias && pullUpBrowser && fragHeld && fragMerged && ellipsisComplete && scrollSignOk
    let v7Ok = (ocrClick?.verb == "click" && ocrClick?.label == "Settings")
        && (ocrCircle?.verb == "circle" && ocrCircle?.label == "New mix")
        && (ocrBlocked == nil) && (ocrMulti == nil) && ignoredSynthetic && triggeredMove && privacyOk && v8Ok
    let appRouteOk = (braveMatch == "brave tab") && (braveHi == "brave browser") && (braveMove == "brave") && (braveNeg == nil) && (braveURL != nil) && (tab1 == 1) && (tabLast == 9) && (tabCloseNoSwitch == nil) && (closeTabs == [3, 2]) && (multiClauseApp == nil) && keyOk && v7Ok
    guard hasKey, targetFmt != nil, trackerOk, appRouteOk else {
        fputs("self-test failed (hasKey=\(hasKey), trackerOk=\(trackerOk), appRouteOk=\(appRouteOk), closeTabs=\(closeTabs), multiClauseApp=\(String(describing: multiClauseApp)))\n", stderr)
        exit(1)
    }
    print("Skydive.app self-test ok (elevenlabs_key=ok, pcm_16k=ok, live_clause_tracker=ok, fast_app_switch=ok, close_tabs=ok, dock_brave=\(dockFound))")
    exit(0)
}

let app = NSApplication.shared
let delegate = SkydiveAppDelegate()
app.delegate = delegate
app.run()
