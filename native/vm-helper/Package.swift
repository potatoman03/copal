// swift-tools-version: 6.1
import PackageDescription

let package = Package(
    name: "CoPalVMHelper",
    platforms: [
        .macOS(.v14)
    ],
    products: [
        .executable(name: "CoPalVMHelper", targets: ["CoPalVMHelper"])
    ],
    targets: [
        .executableTarget(
            name: "CoPalVMHelper",
            path: "Sources/CoPalVMHelper",
            linkerSettings: [
                .linkedFramework("Virtualization")
            ]
        )
    ]
)
