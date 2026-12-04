"""Assemble the x64 portable ZIP, including a pinned, local NDLOCR-Lite runtime."""
import argparse
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from urllib.request import urlopen
from zipfile import ZIP_DEFLATED, ZipFile


ROOT = Path(__file__).resolve().parents[1]
ADAPTER = ROOT / "scripts" / "ndlocr"
NAME = "PDFPageSearch-windows-x64"
NDL_COMMIT = "1f3adc7af311af1ce4cbbd4d9089f30781d01313"
PYTHON_URL = "https://www.python.org/ftp/python/3.12.10/python-3.12.10-embed-amd64.zip"
PYTHON_SHA256 = "4acbed6dd1c744b0376e3b1cf57ce906f9dc9e95e68824584c8099a63025a3c3"
# Digests from src/model_download.py at the official 2.0.0 tag.
MODELS = {
    "deim-s-1024x1024-261124.onnx": "f9a41c8453dd687f370bee199fd6d47ecf583cc14f1d839a0b416db39b356e8c",
    "parseq-ndl-24x256-30-tiny-499epoch-261124.onnx": "063ec5b3201bce79d56c3ad73b5726cf76ec6a82f42e11a89466ae683755296c",
    "parseq-ndl-24x384-50-tiny-278epoch-261124.onnx": "d3dd9e7733aeff5c9f50687c7da6e8d01915a0bf07cfbefe1d9ac58241c61471",
    "parseq-ndl-24x768-100-tiny-153epoch-261124.onnx": "06462b0dbd5b0b8508545c8c3d485cf20dbf4ffa652fe145e69c9e7457080602",
    "tablecenternet_s_800_v3.onnx": "fc26e20e0ece97be0d03b495481c33a3982f268966920297061b8c90215cdefa",
}


def check_hash(path, expected):
    with path.open("rb") as file:
        actual = hashlib.file_digest(file, "sha256").hexdigest()
    if actual != expected:
        raise ValueError(f"SHA-256 mismatch: {path.name}")


def copy_ndl(upstream, destination, licenses):
    revision = subprocess.check_output(["git", "-C", str(upstream), "rev-parse", "HEAD"], text=True).strip()
    if revision != NDL_COMMIT:
        raise ValueError(f"Expected the official NDLOCR-Lite 2.0.0 commit, got {revision}")
    source = upstream / "src"
    engine = destination / "engine"
    (engine / "model").mkdir(parents=True)
    for name, digest in MODELS.items():
        check_hash(source / "model" / name, digest)
        shutil.copy2(source / "model" / name, engine / "model" / name)
    for name in ("deim", "parseq", "ocr", "ndl_parser", "pdf_output_utils", "tablecenternet", "version"):
        shutil.copy2(source / f"{name}.py", engine)
    # The optional upstream XML-file utilities use lxml. Defer those imports
    # so the official OCR and table code can run without that wheel.
    parser = engine / "ndl_parser.py"
    text = parser.read_text(encoding="utf-8")
    replacements = {
        "from lxml import etree as ET\n": "",
        "        tree = ET.parse(xml_path)": "        from lxml import etree as ET\n\n        tree = ET.parse(xml_path)",
        "        node = ET.fromstring(": "        from lxml import etree as ET\n\n        node = ET.fromstring(",
    }
    for original, replacement in replacements.items():
        if text.count(original) != 1:
            raise ValueError("The NDLOCR-Lite optional lxml imports have changed")
        text = text.replace(original, replacement)
    parser.write_text(text, encoding="utf-8")
    for name in ("config", "reading_order"):
        shutil.copytree(source / name, engine / name, ignore=shutil.ignore_patterns("__pycache__"))
    shutil.copy2(ADAPTER / "worker.py", destination)
    licenses.mkdir(parents=True)
    shutil.copy2(upstream / "LICENCE", licenses / "NDLOCR-Lite-CC-BY-4.0.txt")
    # Includes the full DINOv3 agreement shipped by NDL with the DEIMv2 weights.
    shutil.copy2(upstream / "LICENCE_DEPENDENCEIES", licenses / "NDLOCR-Lite-dependency-licenses.txt")
    for notice in ("NOTICE.md", "FlatBuffers-LICENSE.txt", "tqdm-LICENCE.txt"):
        shutil.copy2(ADAPTER / notice, licenses)


def copy_msvc_runtime(runtime):
    vswhere = Path(os.environ["ProgramFiles(x86)"]) / "Microsoft Visual Studio/Installer/vswhere.exe"
    installation = subprocess.check_output([
        str(vswhere), "-latest", "-products", "*", "-requires",
        "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "installationPath",
    ], text=True).strip()
    redist = Path(installation) / "VC/Redist/MSVC"
    versions = sorted(
        redist.glob("*/x64/Microsoft.VC143.CRT"),
        key=lambda path: tuple(map(int, path.parents[1].name.split("."))),
        reverse=True,
    )
    if not installation or not versions:
        raise RuntimeError("Visual Studio 2022 x64 app-local CRT redistributables are required.")
    for dll in versions[0].glob("*.dll"):
        shutil.copy2(dll, runtime / dll.name)


def prepare_runtime(runtime, licenses, temporary):
    archive = temporary / "python-embed.zip"
    with urlopen(PYTHON_URL, timeout=120) as response, archive.open("wb") as file:
        shutil.copyfileobj(response, file)
    check_hash(archive, PYTHON_SHA256)
    with ZipFile(archive) as bundle:
        bundle.extractall(runtime)
    shutil.copy2(runtime / "LICENSE.txt", licenses / "Python-3.12.10.txt")
    (runtime / "python312._pth").write_text("python312.zip\n.\npackages\n", encoding="ascii")
    subprocess.run([
        sys.executable, "-m", "pip", "install", "--disable-pip-version-check", "--only-binary=:all:",
        "--no-deps", "--require-hashes", "--no-compile", "--target", str(runtime / "packages"),
        "-r", str(ADAPTER / "requirements-win-x64.txt"),
    ], check=True)
    # OpenCV image operations work without its optional FFmpeg video plugin.
    for plugin in (runtime / "packages" / "cv2").glob("opencv_videoio_ffmpeg*.dll"):
        plugin.unlink()
    copy_msvc_runtime(runtime)
    shutil.copy2(ADAPTER / "requirements-win-x64.txt", licenses)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("upstream", type=Path)
    parser.add_argument("executable", type=Path)
    args = parser.parse_args()
    if sys.platform != "win32" or sys.version_info[:2] != (3, 12) or sys.maxsize < 2**32:
        parser.error("Run with 64-bit Windows Python 3.12 to install the matching wheels.")
    with tempfile.TemporaryDirectory(prefix="pdf-page-search-package-") as workspace:
        temporary = Path(workspace)
        package = temporary / NAME
        package.mkdir()
        shutil.copy2(args.executable, package / "PDFPageSearch.exe")
        shutil.copy2(ROOT / "README.md", package)
        shutil.copy2(ROOT / "dist" / "sample.pdf", package)
        shutil.copytree(ROOT / "dist" / "licenses", package / "licenses")
        licenses = package / "licenses" / "NDLOCR-Lite"
        ndlocr = package / "ndlocr"
        copy_ndl(args.upstream, ndlocr, licenses)
        prepare_runtime(ndlocr / "runtime", licenses, temporary)
        with ZipFile(ROOT / f"{NAME}.zip", "w", ZIP_DEFLATED, compresslevel=5) as archive:
            for path in sorted(package.rglob("*")):
                if path.is_file():
                    archive.write(path, path.relative_to(temporary))


if __name__ == "__main__":
    main()
