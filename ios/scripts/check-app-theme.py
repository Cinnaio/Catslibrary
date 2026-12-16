"""Check the app accent, explicit color overrides and the thought composer without Xcode."""
import json
import re
from pathlib import Path

IOS = Path(__file__).resolve().parents[1]
APP = IOS / "Catslibrary"


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def main():
    config = (IOS / "project.yml").read_text()
    require("ASSETCATALOG_COMPILER_GLOBAL_ACCENT_COLOR_NAME: AccentColor" in config,
            "主应用未配置 AccentColor")
    theme = (APP / "Theme/Theme.swift").read_text()
    tokens = re.search(r'static let primary = Color\(light: "(\w{6})", dark: "(\w{6})"\)', theme)
    require(tokens, "无法读取 AppTheme.primary")
    asset = APP / "Assets.xcassets/AccentColor.colorset/Contents.json"
    colors = json.loads(asset.read_text())["colors"]
    require(len(colors) == 2, "请提供浅色和深色强调色")
    actual = {}
    for entry in colors:
        color = entry["color"]
        components = color["components"]
        require(color["color-space"] == "srgb" and float(components["alpha"]) == 1,
                "AccentColor 应为不透明 sRGB 色")
        dark = {"appearance": "luminosity", "value": "dark"} in entry.get("appearances", [])
        actual[dark] = "".join(f"{int(components[key], 16):02X}" for key in ("red", "green", "blue"))
    require(actual == dict(zip((False, True), tokens.groups())), "AccentColor 与 AppTheme.primary 不一致")
    require(".tint(AppTheme.primary)" in (APP / "CatslibraryApp.swift").read_text(),
            "应用根视图缺少主题强调色")
    # System grays, media overlays and native destructive roles are intentional.
    override = re.compile(
        r"\.(?:accentColor|blue|systemBlue|systemOrange|systemGreen|systemRed)\b|\.tint\(\s*nil\s*\)"
    )
    swift = [p for folder in (APP, IOS / "CatslibraryWidgets", IOS / "WidgetShared")
             for p in folder.rglob("*.swift")]
    hits = []
    for path in swift:
        for number, line in enumerate(path.read_text().splitlines(), 1):
            if override.search(line.split("//", 1)[0]):
                hits.append(f"{path.relative_to(IOS)}:{number} {line.strip()}")
    require(not hits, "\n".join(hits))
    composer = (APP / "Views/ThoughtPanelView.swift").read_text()
    for fragment in ("canSubmit ? AppTheme.onPrimary : Color.secondary",
                     "canSubmit ? .regular.tint(AppTheme.primary)",
                     "fallback: canSubmit ? AppTheme.primary : Color(uiColor: .secondarySystemBackground)"):
        require(fragment in composer, f"检查段评发送的主题色与灰色回退：{fragment}")
    print(f"已检查 {len(swift)} 个 Swift 文件、应用强调色和段评发送样式")


if __name__ == "__main__":
    main()
