// swift-tools-version: 5.9

import PackageDescription

let package = Package(
    name: "CatslibraryCore",
    platforms: [
        .macOS(.v13),
        .iOS(.v17),
    ],
    products: [
        .library(name: "CatslibraryCore", targets: ["CatslibraryCore"]),
    ],
    targets: [
        .target(name: "CatslibraryCore"),
        .testTarget(name: "CatslibraryCoreTests", dependencies: ["CatslibraryCore"]),
    ]
)
