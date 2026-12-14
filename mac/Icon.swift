import AppKit

let destination = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
for size in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let pixels = size * scale
        let image = NSImage(size: NSSize(width: pixels, height: pixels), flipped: false) { rect in
            let unit = rect.width / 100
            let tile = rect.insetBy(dx: 8 * unit, dy: 8 * unit)
            NSColor(srgbRed: 0.08, green: 0.15, blue: 0.18, alpha: 1).setFill()
            NSBezierPath(roundedRect: tile, xRadius: 20 * unit, yRadius: 20 * unit).fill()

            let line = NSBezierPath()
            line.move(to: CGPoint(x: 29 * unit, y: 38 * unit))
            line.line(to: CGPoint(x: 50 * unit, y: 63 * unit))
            line.line(to: CGPoint(x: 71 * unit, y: 38 * unit))
            line.lineWidth = 6 * unit
            line.lineCapStyle = .round
            line.lineJoinStyle = .round
            NSColor(srgbRed: 0.50, green: 0.86, blue: 0.72, alpha: 1).set()
            line.stroke()
            for (x, y) in [(29.0, 38.0), (50.0, 63.0), (71.0, 38.0)] {
                NSBezierPath(ovalIn: CGRect(x: (x - 6) * unit, y: (y - 6) * unit,
                                          width: 12 * unit, height: 12 * unit)).fill()
            }
            return true
        }
        guard let tiff = image.tiffRepresentation, let bitmap = NSBitmapImageRep(data: tiff),
              let png = bitmap.representation(using: .png, properties: [:]) else {
            fatalError("Could not render app icon")
        }
        let suffix = scale == 1 ? "" : "@2x"
        try png.write(to: destination.appendingPathComponent("icon_\(size)x\(size)\(suffix).png"))
    }
}
