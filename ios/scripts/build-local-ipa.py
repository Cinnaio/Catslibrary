"""从 Windows 工作区打包到 Reims-Go，再取回已校验的未签名 IPA。"""
import argparse
from datetime import datetime
from hashlib import sha256
import os
from pathlib import Path
import re
import runpy
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Event, Thread
from zipfile import BadZipFile, ZipFile, ZIP_DEFLATED

ROOT = Path(__file__).resolve().parents[2]
IOS = ROOT / "ios"
OUTPUT = ROOT / "IPA"
INPUTS = ["project.yml", "Catslibrary", "CatslibraryCore", "CatslibraryWidgets",
          "WidgetShared", "CatslibraryTests", "CatslibraryUITests"]


def snapshot(path):
    files = subprocess.check_output(["git", "ls-files", "-z", "--cached", "--others",
                                     "--exclude-standard", "--", *INPUTS], cwd=IOS)
    digest = sha256()
    with ZipFile(path, "w", ZIP_DEFLATED) as package:
        package.write(IOS / "scripts/mac-ipa.py", "__main__.py")
        for name in sorted(set(files.decode().split("\0")) - {""}):
            file = IOS / name
            if not file.is_file() or any(p.startswith("._") or p == ".DS_Store" for p in file.parts):
                continue
            if file.is_symlink() or IOS not in file.resolve().parents:
                sys.exit(f"不支持外部源码链接：{name}")
            data = file.read_bytes()
            digest.update(name.encode() + b"\0" + sha256(data).digest())
            package.writestr("src/" + name, data)
    metadata = runpy.run_path(str(IOS / "scripts/ci-build-cache.py"))["project_metadata"]
    with ZipFile(path) as package:
        _, version, build = metadata(package.read("src/project.yml").decode("utf-8"))
    return version, build, digest.hexdigest()


def show_elapsed(done):
    seconds = 0
    while not done.wait(60):
        seconds += 60
        print(f"Mac 正在处理，已用 {seconds // 60} 分钟。详细进度可查看构建日志。")


def build_on_mac(command, log):
    checksum = None
    done = Event()
    with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                          encoding="utf-8", errors="replace") as proc:
        Thread(target=show_elapsed, args=(done,), daemon=True).start()
        try:
            for line in proc.stdout:
                log.write(line)
                if line.startswith("SHA256="):
                    checksum = line.strip()[7:]
                elif line.startswith("SwiftCompile normal arm64 Compiling"):
                    first = line.split("Compiling", 1)[1].replace(chr(92), "").strip().split(".swift")[0]
                    print(f"正在编译 {first[:70]}.swift …")
                elif "error:" in line or line.startswith(("[", "Xcode ", "** ", "主应用", "另一个")):
                    print(line.strip())
        finally:
            done.set()
    if proc.returncode or not checksum:
        raise RuntimeError("Mac 打包失败，请查看构建日志")
    return checksum


def package_ipa(mode, tmp, log, log_id):
    print("[1/5] 检查主题与阅读器资源，收集本地源码…")
    for script in ["check-app-theme.py", "check-reader-edge-resource.py"]:
        subprocess.run([sys.executable, "-X", "utf8", IOS / "scripts" / script], cwd=ROOT, check=True)
    archive = tmp / "source.zip"
    version, build, fingerprint = snapshot(archive)
    print(f"Catslibrary {version} ({build}) · {mode} · {fingerprint[:12]}")
    print(f"源码 SHA256={fingerprint}", file=log)
    target = os.environ.get("CATSLIBRARY_MAC", "curiiono@127.0.0.1")
    port = os.environ.get("CATSLIBRARY_MAC_PORT", "2222")
    key = Path(os.environ.get("CATSLIBRARY_MAC_KEY", Path.home() / ".ssh/reims_mac"))
    if not key.is_file():
        sys.exit(f"找不到 SSH 密钥：{key}")
    opts = ["-i", str(key), "-o", "BatchMode=yes", "-o", "ConnectTimeout=8",
            "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4", "-o", "StrictHostKeyChecking=yes"]
    ssh = ["ssh", *opts, "-p", port, target]
    scp = ["scp", *opts, "-P", port]
    print("[2/5] 连接 Mac 并上传源码，请保持虚拟机运行…")
    job = subprocess.check_output([*ssh, "mktemp -d /tmp/cats-ipa.XXXXXXXX"], text=True).strip()
    if not re.fullmatch(r"/tmp/cats-ipa\.[a-zA-Z0-9]{8}", job):
        sys.exit("Mac 返回的临时路径无效")
    try:
        subprocess.run([*scp, str(archive), f"{target}:{job}/source.zip"], check=True)
        checksum = build_on_mac([*ssh, f"python3 -u {job}/source.zip {mode} {version} {build}"], log)
        print("[5/5] 传回 Windows 并核对 SHA-256 与压缩包内容…")
        local = tmp / "output.ipa"
        subprocess.run([*scp, f"{target}:{job}/output.ipa", str(local)], check=True)
        if sha256(local.read_bytes()).hexdigest() != checksum:
            raise ValueError("IPA 传输校验失败")
        with ZipFile(local) as package:
            if package.testzip():
                raise ValueError("IPA 压缩包损坏")
            for name in ["Catslibrary", "PlugIns/CatslibraryWidgets.appex/CatslibraryWidgets"]:
                package.getinfo("Payload/Catslibrary.app/" + name)
        output = OUTPUT / f"Catslibrary-{version}-{build}-{mode}-{log_id[:15]}.ipa"
        local.rename(output)
        return output
    finally:
        # 只清理本次 mktemp 创建的目录和两个已知文件。
        cleanup = subprocess.run([*ssh, f"rm -f {job}/source.zip {job}/output.ipa && rmdir {job}"], check=False)
        if cleanup.returncode:
            print(f"Mac 临时目录未清理完毕：{job}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["fast", "release"])
    parser.add_argument("--no-open", action="store_true")
    args = parser.parse_args()
    log_id = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    logs = OUTPUT / "logs"
    logs.mkdir(parents=True, exist_ok=True)
    path = logs / f"{args.mode}-{log_id}.log"
    print(f"构建日志：{path}")
    try:
        with path.open("w", encoding="utf-8", buffering=1) as log, TemporaryDirectory(dir=OUTPUT) as tmp:
            result = package_ipa(args.mode, Path(tmp), log, log_id)
    except (OSError, subprocess.CalledProcessError, RuntimeError, ValueError, BadZipFile, KeyError) as error:
        with path.open("a", encoding="utf-8") as log:
            print(f"打包失败：{error}", file=log)
        sys.exit(f"打包失败：{error}\n请检查虚拟机、SSH 连接及日志：{path}")
    print(f"未签名 IPA 已保存：{result}")
    if not args.no_open:
        os.startfile(OUTPUT)
