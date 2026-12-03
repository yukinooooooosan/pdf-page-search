"""Launch a native test build, wait for the WebView report, and verify the TXT."""
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time


def write_other_pdf(path):
    # A blank six-page PDF makes the fingerprint, independently of the page count, decisive.
    kids = " ".join(f"{i} 0 R" for i in range(3, 9))
    objects = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        f"<< /Type /Pages /Count 6 /Kids [{kids}] >>",
        *["<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>"] * 6,
    ]
    contents = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, obj in enumerate(objects, start=1):
        offsets.append(len(contents))
        contents.extend(f"{number} 0 obj\n{obj}\nendobj\n".encode())
    xref = len(contents)
    contents.extend(f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode())
    for offset in offsets:
        contents.extend(f"{offset:010} 00000 n \n".encode())
    contents.extend(f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode())
    path.write_bytes(contents)


def sample_fingerprint(path):
    size = path.stat().st_size
    digest = hashlib.sha256(f"pdf-page-search sha256-blocks-v1 {size}\n".encode())
    with path.open("rb") as file:
        while chunk := file.read(4 * 1024 * 1024):
            digest.update(hashlib.sha256(chunk).digest())
    return "sha256-blocks-v1:" + digest.hexdigest()


def main():
    executable = Path(sys.argv[1]).resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="pdf-page-search-smoke-") as temporary:
        directory = Path(temporary)
        sample = directory / "sample.pdf"
        report_path = directory / "report.txt"
        shutil.copyfile("dist/sample.pdf", sample)
        write_other_pdf(directory / "other.pdf")
        environment = {**os.environ, "PDF_PAGE_SEARCH_SMOKE_DIR": temporary}
        process = subprocess.Popen([str(executable)], env=environment)
        try:
            deadline = time.monotonic() + 145
            while not report_path.exists():
                if process.poll() is not None:
                    raise RuntimeError(f"Desktop process exited before reporting: {process.returncode}")
                if time.monotonic() >= deadline:
                    raise TimeoutError("Desktop WebView did not finish the smoke test in 145 seconds")
                time.sleep(0.2)
            report = report_path.read_text(encoding="utf-8")
            print(report, flush=True)
            if not report.startswith("PASS\n"):
                raise RuntimeError("Desktop WebView checks failed")
            exported = (directory / "exported.pages.txt").read_text(encoding="utf-8")
            if sample_fingerprint(sample) not in exported:
                raise RuntimeError("Exported fingerprint differs from the portable TXT format")
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()


if __name__ == "__main__":
    main()
