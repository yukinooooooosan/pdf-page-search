"""Check the actual portable ZIP and extract the copy used for app verification."""
import hashlib
from pathlib import Path
import sys
from zipfile import ZipFile

from package_windows import MODELS, NAME


def main(path, output):
    with ZipFile(path) as archive:
        prefix = NAME + "/"
        names = set(archive.namelist())
        if any("webview2runtimeinstaller" in name.casefold() for name in names):
            raise ValueError("The portable ZIP must omit the WebView2 installer")
        if any("opencv_videoio_ffmpeg" in name.casefold() for name in names):
            raise ValueError("The headless OCR package must omit the optional FFmpeg video plugin")
        required = [
            "PDFPageSearch.exe", "README.md", "sample.pdf", "licenses/ocr/CORE-LICENSE",
            "ndlocr/worker.py", "ndlocr/runtime/python.exe", "ndlocr/runtime/python312.zip",
            "ndlocr/runtime/msvcp140.dll", "ndlocr/runtime/python312._pth",
            "licenses/NDLOCR-Lite/NDLOCR-Lite-CC-BY-4.0.txt",
            "licenses/NDLOCR-Lite/NDLOCR-Lite-dependency-licenses.txt",
            "licenses/NDLOCR-Lite/Python-3.12.10.txt",
            "licenses/NDLOCR-Lite/FlatBuffers-LICENSE.txt", "licenses/NDLOCR-Lite/tqdm-LICENCE.txt",
            "ndlocr/runtime/packages/onnxruntime/__init__.py",
            "ndlocr/runtime/packages/cv2/__init__.py",
        ]
        for item in required:
            if prefix + item not in names:
                raise ValueError(f"Missing from ZIP: {item}")
        for model, expected in MODELS.items():
            with archive.open(f"{prefix}ndlocr/engine/model/{model}") as file:
                if hashlib.file_digest(file, "sha256").hexdigest() != expected:
                    raise ValueError(f"Corrupt model in ZIP: {model}")
        archive.extractall(output)
    print(f"{path.name}: {path.stat().st_size} bytes; app, runtime, licenses and five model hashes verified")


if __name__ == "__main__":
    main(Path(sys.argv[1]), Path(sys.argv[2]))
