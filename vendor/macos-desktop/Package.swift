// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "HelmHarnessDesktopNative",
    platforms: [.macOS(.v14)],
    products: [.executable(name: "helmharness-desktop-native", targets: ["CuaNative"])],
    targets: [
        .executableTarget(name: "CuaNative"),
    ],
    swiftLanguageModes: [.v6]
)
