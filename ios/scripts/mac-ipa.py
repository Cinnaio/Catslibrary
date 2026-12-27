"""在 Mac 的专用缓存中生成未签名真机包。由 build-local-ipa.py 封装并传入源码。"""
import fcntl
from hashlib import sha256
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import time
from tempfile import TemporaryDirectory
from zipfile import ZipFile


def run(*args, **kwargs):
    subprocess.run(args, check=True, **kwargs)


def prepare_metal():
    # The optional toolchain can be installed but not yet mounted after a VM restart.
    # Invoke the compiler itself: locating the xcrun shim does not verify readiness.
    print("[Metal] 正在检查 iPhoneOS 着色器编译器…")
    for attempt in range(2):
        try:
            run("xcrun", "--sdk", "iphoneos", "metal", "-v", timeout=60)
            return
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
            if attempt:
                sys.exit(f"error: Metal 编译器不可用（{error}）。请在 Mac 上检查 xcodebuild -showComponent MetalToolchain，"
                         "若缺失请运行 xcodebuild -downloadComponent MetalToolchain。")
            print("[Metal] 编译器暂未就绪，3 秒后重试…")
            time.sleep(3)


def verify(app, version, build):
    sdk = subprocess.check_output(["xcrun", "--sdk", "iphoneos", "--show-sdk-version"], text=True).strip()
    widget = app / "PlugIns/CatslibraryWidgets.appex"
    for bundle, identifier in [(app, "com.catslibrary.app"), (widget, "com.catslibrary.app.widgets")]:
        info = plistlib.loads((bundle / "Info.plist").read_bytes())
        expected = {"CFBundleShortVersionString": version, "CFBundleVersion": build,
                    "CFBundleIdentifier": identifier, "DTSDKName": "iphoneos" + sdk}
        for key, value in expected.items():
            if info.get(key) != value:
                raise ValueError(f"{bundle.name} {key} 应为 {value}，实际为 {info.get(key)}")
        run("xcrun", "lipo", bundle / info["CFBundleExecutable"], "-verify_arch", "arm64")
        if "NSAllowsArbitraryLoads" in info.get("NSAppTransportSecurity", {}):
            raise ValueError("真机包不应允许任意网络请求")
    run("plutil", "-lint", app / "PrivacyInfo.xcprivacy")
    if not (app / "ReaderEdgeRuntime.js").is_file():
        raise ValueError("缺少阅读器规则资源")
    print(f"主应用与小组件校验通过，iOS SDK {sdk}，版本 {version} ({build})")


def main(mode, version, build):
    if mode not in ("fast", "release"):
        sys.exit("未知构建模式")
    archive = Path(sys.argv[0]).resolve()
    job = archive.parent
    root = Path.home() / "Library/Caches/Catslibrary-IPA"
    root.mkdir(parents=True, exist_ok=True)
    with (root / "build.lock").open("a") as lock, TemporaryDirectory(dir=job) as tmp:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            sys.exit("另一个一键打包任务正在运行，请等它完成再试。")
        work = Path(tmp)
        with ZipFile(archive) as inputs:
            inputs.extractall(work, [n for n in inputs.namelist() if n.startswith("src/")])
        # 保留内容未变化的文件时间戳，仅同步工具专用副本。
        source = root / "source"
        source.mkdir(exist_ok=True)
        if source.is_symlink():
            sys.exit("打包源码缓存不能是符号链接")
        run("rsync", "-rc", "--delete", "--exclude=Catslibrary.xcodeproj", "--exclude=.xcodegen",
            str(work / "src") + "/", source)
        os.chdir(source)
        os.environ["PATH"] = f"{Path.home()}/.local/bin:/usr/local/bin:/opt/homebrew/bin:" + os.environ["PATH"]
        run("xcodebuild", "-version")
        prepare_metal()
        run("xcodegen", "generate", "--use-cache")
        derived = root / mode
        fast = mode == "fast"
        print(f"[3/5] 正在构建 {mode}，首次编译可能需要几分钟…")
        command = ["xcodebuild", "-project", "Catslibrary.xcodeproj", "-scheme", "Catslibrary",
                   "-configuration", "Release", "-destination", "generic/platform=iOS",
                   "-derivedDataPath", str(derived), "CODE_SIGNING_ALLOWED=NO",
                   "CODE_SIGNING_REQUIRED=NO", "CODE_SIGN_IDENTITY=", "ENABLE_DEBUG_DYLIB=NO",
                   "SWIFT_COMPILATION_MODE=" + ("incremental" if fast else "wholemodule"),
                   "SWIFT_OPTIMIZATION_LEVEL=" + ("-Onone" if fast else "-O"),
                   "-showBuildTimingSummary"]
        if fast:
            # Keep the daily path focused on changed files and avoid writing
            # index/dSYM data that is only useful for release diagnostics.
            command[command.index("-showBuildTimingSummary"):command.index("-showBuildTimingSummary")] = [
                "SWIFT_ENABLE_BATCH_MODE=NO",
                "COMPILER_INDEX_STORE_ENABLE=NO",
                "DEBUG_INFORMATION_FORMAT=dwarf",
            ]
        command.append("build")
        with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                              pass_fds=(lock.fileno(),),
                              errors="replace") as proc:
            for line in proc.stdout:
                print(line, end="")
        if proc.returncode:
            sys.exit(proc.returncode)
        print("[4/5] 校验主应用、小组件与资源，生成未签名 IPA…")
        app = derived / "Build/Products/Release-iphoneos/Catslibrary.app"
        verify(app, version, build)
        payload = work / "Payload"
        payload.mkdir()
        shutil.copytree(app, payload / app.name, symlinks=True)
        ipa = job / "output.ipa"
        run("zip", "-qry", ipa, "Payload", cwd=work)
        print("SHA256=" + sha256(ipa.read_bytes()).hexdigest())


if __name__ == "__main__":
    main(*sys.argv[1:])
