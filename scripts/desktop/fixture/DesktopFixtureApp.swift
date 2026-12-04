// Minimal real-window application used only by the desktop helper checks.
// It never reads user data, never activates itself and has no network access.
import AppKit

@main enum HelmHarnessDesktopFixture {
    @MainActor static func main() {
        let application = NSApplication.shared
        application.setActivationPolicy(.regular)
        let window = NSWindow(contentRect: NSRect(x: 160, y: 160, width: 520, height: 320),
                              styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
        window.title = "HelmHarness Desktop Fixture"
        let content = NSView(frame: NSRect(x: 0, y: 0, width: 520, height: 320))
        let label = NSTextField(labelWithString: "HelmHarness desktop fixture window")
        label.frame = NSRect(x: 24, y: 250, width: 440, height: 24)
        label.setAccessibilityLabel("Fixture Label")
        let field = NSTextField(frame: NSRect(x: 24, y: 190, width: 300, height: 28))
        field.placeholderString = "Fixture input"
        field.setAccessibilityLabel("Fixture Input")
        let button = NSButton(title: "Fixture Button", target: nil, action: nil)
        button.frame = NSRect(x: 24, y: 130, width: 160, height: 32)
        button.setAccessibilityLabel("Fixture Button")
        content.addSubview(label)
        content.addSubview(field)
        content.addSubview(button)
        window.contentView = content
        window.orderFront(nil)
        withExtendedLifetime(window) { application.run() }
    }
}
