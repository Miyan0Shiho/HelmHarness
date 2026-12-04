// Read-only macOS desktop capability probe.
//
// This program never prompts, never changes TCC state and never operates on
// other applications. It only reports whether the *calling* helper currently
// has Accessibility and Screen Recording permission and what a read-only
// window enumeration can see.
import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

func jsonValue(_ value: Any) -> Any {
    if let date = value as? Date { return ISO8601DateFormatter().string(from: date) }
    return value
}

var result: [String: Any] = [:]
result["generatedAt"] = ISO8601DateFormatter().string(from: Date())
result["macOSVersion"] = ProcessInfo.processInfo.operatingSystemVersionString
result["accessibilityTrusted"] = AXIsProcessTrusted()
result["screenCapturePreflight"] = CGPreflightScreenCaptureAccess()

if let front = NSWorkspace.shared.frontmostApplication {
    result["frontmostApp"] = front.localizedName ?? ""
    result["frontmostBundleId"] = front.bundleIdentifier ?? ""
}

let listOptions: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
if let windows = CGWindowListCopyWindowInfo(listOptions, kCGNullWindowID) as? [[String: Any]] {
    result["onScreenWindowCount"] = windows.count
    let owners = windows.compactMap { $0[kCGWindowOwnerName as String] as? String }
    result["windowOwners"] = Array(Set(owners)).sorted().prefix(20).map { $0 }
    let named = windows.compactMap { $0[kCGWindowName as String] as? String }.filter { !$0.isEmpty }
    result["windowTitleReadableCount"] = named.count
    result["windowTitleSample"] = named.prefix(5).map { $0 }
}

if result["accessibilityTrusted"] as? Bool == true, let front = NSWorkspace.shared.frontmostApplication {
    let appElement = AXUIElementCreateApplication(front.processIdentifier)
    var value: CFTypeRef?
    let status = AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute as CFString, &value)
    result["axReadStatus"] = Int(status.rawValue)
    if status == .success, let windows = value as? [AXUIElement] {
        result["axWindowCount"] = windows.count
        if let first = windows.first {
            var title: CFTypeRef?
            let titleStatus = AXUIElementCopyAttributeValue(first, kAXTitleAttribute as CFString, &title)
            result["axTitleStatus"] = Int(titleStatus.rawValue)
            if titleStatus == .success, let title = title as? String {
                result["axTitleSample"] = title
            }
        }
    }
}

if let data = try? JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted, .sortedKeys]),
   let text = String(data: data, encoding: .utf8) {
    print(text)
} else {
    FileHandle.standardError.write(Data("probe serialization failed".utf8))
    exit(2)
}
