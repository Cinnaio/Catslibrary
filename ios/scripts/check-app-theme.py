"""Check the app accent, navigation symbols and thought composer without Xcode."""
import json
import re
from pathlib import Path

IOS = Path(__file__).resolve().parents[1]
APP = IOS / "Catslibrary"


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def navigation_icon_issues(source):
    """Inspect inline symbols in navigation items, skipping menu contents and keyboard bars."""
    # Preserve offsets for diagnostics. Braces in strings/comments do not end a toolbar item.
    code = re.sub(r'//[^\n]*|/\*.*?\*/|"(?:\\.|[^"\\])*"',
                  lambda m: " " * len(m[0]), source, flags=re.S)
    blocks = {}
    stack = []
    for brace in re.finditer(r"[{}]", code):
        if brace[0] == "{":
            stack.append(brace.start())
        elif stack:
            blocks[stack.pop()] = brace.start()

    item = r"\bToolbarItem(?:Group)?\s*\(\s*placement:\s*\.(?:topBarLeading|topBarTrailing|principal|primaryAction|confirmationAction|cancellationAction)\s*\)\s*\{"
    symbol = r"\b(?:systemImage\s*:|Image\s*\(\s*systemName\s*:)"
    style = r"\.scaleEffect\s*\(\s*AppNavigationIcon\.symbolScale\s*\)"
    for match in re.finditer(item, code):
        start = match.end()
        body = code[start:blocks.get(start - 1, start)]
        # A Menu's label is a toolbar icon. Its actions keep their native menu sizes.
        for menu in re.finditer(r"\bMenu\s*\{", body):
            left = menu.end() - 1
            right = blocks.get(start + left, start + left) - start
            body = body[:left] + " " * (right - left) + body[right:]
        # Check each sibling independently, even in a ToolbarItemGroup.
        icons = list(re.finditer(symbol, body))
        for index, icon in enumerate(icons):
            end = icons[index + 1].start() if index + 1 < len(icons) else len(body)
            if icon[0].startswith("systemImage") or not re.search(style, body[icon.start():end]):
                yield source.count("\n", 0, start + icon.start()) + 1


def main():
    config = (IOS / "project.yml").read_text(encoding="utf-8")
    require("ASSETCATALOG_COMPILER_GLOBAL_ACCENT_COLOR_NAME: AccentColor" in config,
            "主应用未配置 AccentColor")
    theme = (APP / "Theme/Theme.swift").read_text(encoding="utf-8")
    require(re.search(r"static let symbolScale: CGFloat = 0\.8\s*$", theme, re.M)
            and re.search(r"Image\(systemName: systemName\)\s*\.scaleEffect\(Self\.symbolScale\)\s*"
                          r"\.accessibilityLabel\(Text\(title\)\)", theme),
            "顶部导航符号应使用 80% 缩放")
    tokens = re.search(r'static let primary = Color\(light: "(\w{6})", dark: "(\w{6})"\)', theme)
    require(tokens, "无法读取 AppTheme.primary")
    asset = APP / "Assets.xcassets/AccentColor.colorset/Contents.json"
    colors = json.loads(asset.read_text(encoding="utf-8"))["colors"]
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
    require(".tint(AppTheme.primary)" in (APP / "CatslibraryApp.swift").read_text(encoding="utf-8"),
            "应用根视图缺少主题强调色")
    # System grays, media overlays and native destructive roles are intentional.
    override = re.compile(
        r"\.(?:accentColor|blue|systemBlue|systemOrange|systemGreen|systemRed)\b|\.tint\(\s*nil\s*\)"
    )
    swift = [p for folder in (APP, IOS / "CatslibraryWidgets", IOS / "WidgetShared")
             for p in folder.rglob("*.swift") if not p.name.startswith("._")]
    hits = []
    for path in swift:
        source = path.read_text(encoding="utf-8")
        for number in navigation_icon_issues(source):
            hits.append(f"{path.relative_to(IOS)}:{number} 导航图标应使用 AppNavigationIcon 或直接缩放 Image")
        for number, line in enumerate(source.splitlines(), 1):
            if override.search(line.split("//", 1)[0]):
                hits.append(f"{path.relative_to(IOS)}:{number} {line.strip()}")
    require(not hits, "\n".join(hits))
    composer = (APP / "Views/ThoughtPanelView.swift").read_text(encoding="utf-8")
    for fragment in ("canSubmit ? AppTheme.onPrimary : Color.secondary",
                     "canSubmit ? .regular.tint(AppTheme.primary)",
                     "fallback: canSubmit ? AppTheme.primary : Color(uiColor: .secondarySystemBackground)"):
        require(fragment in composer, f"检查段评发送的主题色与灰色回退：{fragment}")
    print(f"已检查 {len(swift)} 个 Swift 文件、导航图标缩放、应用强调色和段评发送样式")


if __name__ == "__main__":
    main()
