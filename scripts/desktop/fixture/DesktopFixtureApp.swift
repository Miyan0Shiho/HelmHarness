// Minimal real-window application used only by the desktop helper checks.
// It never reads user data, never activates itself and has no network access.
// A test-only state file (passed with --state) records the real effects of
// accessibility/pointer/keyboard actions so verify-native can prove them even
// when AX values are formatted differently by AppKit.
import AppKit
import Foundation

@MainActor
final class FixtureController: NSObject {
    private let statePath: String?
    private let window: NSWindow
    private let countLabel: NSTextField
    private let returnLabel: NSTextField
    private let statusLabel: NSTextField
    private let input: NSTextField
    private let button: NSButton
    private var buttonCount = 0
    private var returnCount = 0
    private var lastKey = "(none)"
    private var aKeyDowns = 0
    private var aKeyUps = 0
    private var mouseDowns = 0
    private var mouseUps = 0
    private var eventMonitor: Any?

    init(statePath: String?) {
        self.statePath = statePath

        let window = NSWindow(contentRect: NSRect(x: 160, y: 160, width: 520, height: 360),
                              styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
        window.title = "HelmHarness Desktop Fixture"
        window.isReleasedWhenClosed = false
        self.window = window

        let content = NSView(frame: NSRect(x: 0, y: 0, width: 520, height: 360))

        let heading = NSTextField(labelWithString: "HelmHarness desktop fixture window")
        heading.frame = NSRect(x: 24, y: 300, width: 440, height: 24)
        heading.setAccessibilityLabel("Fixture Label")
        heading.setAccessibilityIdentifier("fixture-label")

        let countLabel = NSTextField(labelWithString: "Button count: 0")
        countLabel.frame = NSRect(x: 24, y: 260, width: 300, height: 24)
        countLabel.setAccessibilityLabel("Fixture Count")
        countLabel.setAccessibilityIdentifier("fixture-count")
        self.countLabel = countLabel

        let returnLabel = NSTextField(labelWithString: "Return count: 0")
        returnLabel.frame = NSRect(x: 24, y: 228, width: 300, height: 24)
        returnLabel.setAccessibilityLabel("Fixture Return Count")
        returnLabel.setAccessibilityIdentifier("fixture-return-count")
        self.returnLabel = returnLabel

        let input = NSTextField(frame: NSRect(x: 24, y: 180, width: 320, height: 28))
        input.placeholderString = "Fixture input"
        input.setAccessibilityLabel("Fixture Input")
        input.setAccessibilityIdentifier("fixture-input")
        self.input = input

        let button = NSButton(title: "Fixture Button", target: nil, action: nil)
        button.frame = NSRect(x: 24, y: 130, width: 160, height: 32)
        button.setAccessibilityLabel("Fixture Button")
        button.setAccessibilityIdentifier("fixture-button")
        self.button = button

        let statusLabel = NSTextField(labelWithString: "Last key: (none)")
        statusLabel.frame = NSRect(x: 24, y: 88, width: 440, height: 24)
        statusLabel.setAccessibilityLabel("Fixture Last Key")
        statusLabel.setAccessibilityIdentifier("fixture-last-key")
        self.statusLabel = statusLabel

        content.addSubview(heading)
        content.addSubview(countLabel)
        content.addSubview(returnLabel)
        content.addSubview(input)
        content.addSubview(button)
        content.addSubview(statusLabel)
        window.contentView = content

        super.init()

        // Real target/action handlers. The old fixture left these nil, so AXPress
        // reported success without changing any application state.
        button.target = self
        button.action = #selector(increment(_:))
        input.target = self
        input.action = #selector(submit(_:))
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(input)
        eventMonitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .keyUp, .leftMouseDown, .leftMouseUp]) { [weak self] event in
            guard let self else { return event }
            if event.window?.windowNumber == self.window.windowNumber {
                switch event.type {
                case .keyDown where event.keyCode == 0: self.aKeyDowns += 1
                case .keyUp where event.keyCode == 0: self.aKeyUps += 1
                case .leftMouseDown: self.mouseDowns += 1
                case .leftMouseUp: self.mouseUps += 1
                default: break
                }
                self.writeState()
            }
            return event
        }

        // Poll the live field/labels so the state file also reflects typed text.
        Timer.scheduledTimer(timeInterval: 0.2, target: self,
                             selector: #selector(tick(_:)), userInfo: nil, repeats: true)
        writeState()
    }

    @objc private func increment(_ sender: Any?) {
        buttonCount += 1
        countLabel.stringValue = "Button count: \(buttonCount)"
        statusLabel.stringValue = "Last action: button"
        writeState()
    }

    @objc private func submit(_ sender: Any?) {
        returnCount += 1
        lastKey = "Return"
        returnLabel.stringValue = "Return count: \(returnCount)"
        statusLabel.stringValue = "Last key: Return"
        writeState()
    }

    @objc private func tick(_ timer: Timer) {
        writeState()
    }

    private func writeState() {
        guard let path = statePath else { return }
        let state: [String: Any] = [
            "pid": Int(ProcessInfo.processInfo.processIdentifier),
            "windowNumber": window.windowNumber,
            "buttonCount": buttonCount,
            "returnCount": returnCount,
            "inputText": input.currentEditor()?.string ?? input.stringValue,
            "aKeyDowns": aKeyDowns,
            "aKeyUps": aKeyUps,
            "mouseDowns": mouseDowns,
            "mouseUps": mouseUps,
            "lastKey": lastKey,
            "updatedAt": Int(Date().timeIntervalSince1970 * 1000),
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]) else { return }
        try? data.write(to: URL(fileURLWithPath: path), options: [.atomic])
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: path)
    }
}

@main enum HelmHarnessDesktopFixture {
    @MainActor static func main() {
        let application = NSApplication.shared
        application.setActivationPolicy(.regular)
        let arguments = CommandLine.arguments
        let statePath: String? = {
            guard let index = arguments.firstIndex(of: "--state"), index + 1 < arguments.count else { return nil }
            return arguments[index + 1]
        }()
        let controller = FixtureController(statePath: statePath)
        withExtendedLifetime((application, controller)) { application.run() }
    }
}
