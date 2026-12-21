// swift-tools-version: 6.2

import PackageDescription

let package = Package(
    name: "OpenComputerUse",
    platforms: [.macOS(.v14)],
    products: [
        .executable(name: "OpenComputerUse", targets: ["OpenComputerUse"]),
    ],
    targets: [
        .target(
            name: "OpenComputerUseVirtualDisplayShim",
            path: "packages/OpenComputerUseVirtualDisplayShim",
            publicHeadersPath: "include",
            linkerSettings: [.linkedFramework("CoreGraphics")]
        ),
        .target(
            name: "OpenComputerUseKit",
            dependencies: ["OpenComputerUseVirtualDisplayShim"],
            path: "packages/OpenComputerUseKit/Sources/OpenComputerUseKit"
        ),
        .executableTarget(
            name: "OpenComputerUse",
            dependencies: ["OpenComputerUseKit"],
            path: "apps/OpenComputerUse/Sources/OpenComputerUse"
        ),
        .testTarget(
            name: "OpenComputerUseKitTests",
            dependencies: ["OpenComputerUseKit"],
            path: "packages/OpenComputerUseKit/Tests/OpenComputerUseKitTests"
        ),
        .testTarget(
            name: "PermissionOnboardingTests",
            dependencies: ["OpenComputerUse"],
            path: "apps/OpenComputerUse/Tests/PermissionOnboardingTests"
        ),
    ]
)
