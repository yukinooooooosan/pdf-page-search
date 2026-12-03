"""Build the desktop web assets from the checked-in portable prototype."""
import base64
import json
from pathlib import Path, PurePosixPath
import re
import shutil
from zipfile import ZipFile


ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "dist"


def main():
    with ZipFile(ROOT / "PDFPageSearch-portable.zip") as archive:
        html = archive.read("PDFPageSearch.html").decode("utf-8")
        embedded = re.search(
            r'<script id="app-assets" type="application/json">(.*?)</script>',
            html, re.DOTALL,
        )
        if not embedded:
            raise ValueError("The portable HTML does not contain its library assets")
        assets = json.loads(embedded[1])
        sample = archive.read("sample.pdf")
        if sample != base64.b64decode(assets["demo.pdf"], validate=True):
            raise ValueError("The portable HTML and ZIP contain different sample PDFs")

        shutil.copytree(ROOT / "frontend", OUTPUT, dirs_exist_ok=True)
        (OUTPUT / "sample.pdf").write_bytes(sample)
        for name, data in assets.items():
            path = PurePosixPath(name)
            if path.parts[0] not in {"pdf", "ocr"} or ".." in path.parts:
                continue
            destination = OUTPUT / "vendor" / path
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes(base64.b64decode(data, validate=True))

        for name in archive.namelist():
            path = PurePosixPath(name)
            if path.parts[0] == "licenses" and ".." not in path.parts and not name.endswith("/"):
                destination = OUTPUT / path
                destination.parent.mkdir(parents=True, exist_ok=True)
                destination.write_bytes(archive.read(name))


if __name__ == "__main__":
    main()
