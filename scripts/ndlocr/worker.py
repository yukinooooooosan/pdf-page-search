"""Serve rendered pages using the official NDLOCR-Lite 2.0.0 CPU pipeline."""
from contextlib import redirect_stdout
from io import BytesIO
import json
from pathlib import Path
import struct
import sys
from types import SimpleNamespace
import xml.etree.ElementTree as ET


ENGINE = Path(__file__).resolve().parent / "engine"
MAX_IMAGE_BYTES = 32 * 1024 * 1024


def table_grid(html):
    # Use NDL's resolved HTML grid, including blank slots and merged cells.
    table = ET.fromstring(html.replace("<br>", "<br/>"))
    rows = table.findall("./tbody/tr")
    occupied_until = {}
    cells = []
    columns = 0
    for row, element in enumerate(rows, 1):
        column = 1
        for cell in element:
            while occupied_until.get(column, 0) >= row:
                column += 1
            row_span = int(cell.get("rowspan", "1"))
            column_span = int(cell.get("colspan", "1"))
            text = "\n".join([cell.text or "", *(child.tail or "" for child in cell)])
            cells.append(dict(row=row, column=column, rowSpan=row_span, columnSpan=column_span, text=text))
            for col in range(column, column + column_span):
                occupied_until[col] = row + row_span - 1
            column += column_span
        columns = max(columns, column - 1, max(occupied_until, default=0))
    return dict(rows=len(rows), columns=columns, cells=cells)


class Recognizer:
    def __init__(self):
        sys.path.insert(0, str(ENGINE))
        import cv2
        import numpy
        import onnxruntime

        onnxruntime.disable_telemetry_events()
        from PIL import Image
        from ocr import _run_ocr_on_image_array, get_detector, get_recognizer
        from tablecenternet import TableCenterNetRecognizer, infer_tables_from_page
        from version import __version__

        if __version__ != "2.0.0":
            raise RuntimeError(f"Expected NDLOCR-Lite 2.0.0, found {__version__}")

        models = ENGINE / "model"
        configuration = ENGINE / "config"
        args = SimpleNamespace(
            device="cpu",
            det_weights=str(models / "deim-s-1024x1024-261124.onnx"),
            det_classes=str(configuration / "ndl.yaml"),
            det_score_threshold=0.2,
            det_conf_threshold=0.25,
            det_iou_threshold=0.2,
            rec_classes=str(configuration / "NDLmoji.yaml"),
        )
        cv2.setNumThreads(1)
        self.detector = get_detector(args)
        self.readers = [
            get_recognizer(args, str(models / filename)) for filename in (
                "parseq-ndl-24x256-30-tiny-499epoch-261124.onnx",
                "parseq-ndl-24x384-50-tiny-278epoch-261124.onnx",
                "parseq-ndl-24x768-100-tiny-153epoch-261124.onnx",
            )
        ]
        self.table_reader = TableCenterNetRecognizer(
            model_path=str(models / "tablecenternet_s_800_v3.onnx"),
            device="cpu",
            decoder="official",
        ).load()
        self.array = numpy.asarray
        self.open_image = Image.open
        self.read_text = _run_ocr_on_image_array
        self.read_tables = infer_tables_from_page

    def recognize(self, data):
        with self.open_image(BytesIO(data), formats=["PNG"]) as image:
            pixels = self.array(image.convert("RGB"))
        page = self.read_text(self.detector, *self.readers, "page.png", pixels, "", save_viz=False)
        tables = []
        warnings = []
        try:
            _, detected_tables = self.read_tables(pixels, page, self.table_reader)
            for table in detected_tables:
                if table.get("error"):
                    warnings.append(f"表 {table['table_index']} の構造推定: {table['error']}")
                    continue
                grid = table_grid(table["html"])
                if grid["cells"]:
                    tables.append(grid)
                else:
                    warnings.append(f"表 {table['table_index']} のセルを認識できませんでした。")
        except Exception as error:
            warnings.append(f"表構造を推定できませんでした。 {type(error).__name__}: {error}")
        return dict(text=page["text"].strip(), tables=tables, warnings=warnings)


def main():
    pipe = sys.stdin.buffer
    output = sys.stdout.buffer

    def send(result=None, error=None):
        output.write(json.dumps({"result": result, "error": error}, ensure_ascii=False).encode("utf-8") + b"\n")
        output.flush()

    # The upstream modules can print diagnostics. Keep them out of the JSON pipe.
    with redirect_stdout(sys.stderr):
        try:
            engine = Recognizer()
        except Exception as error:
            send(error=f"{type(error).__name__}: {error}")
            return 1
        send(result={"ready": True})
        while header := pipe.read(4):
            if len(header) != 4:
                return 1
            size, = struct.unpack("<I", header)
            if not 0 < size <= MAX_IMAGE_BYTES:
                return 1
            image = pipe.read(size)
            if len(image) != size:
                return 1
            try:
                send(result=engine.recognize(image))
            except Exception as error:
                send(error=f"{type(error).__name__}: {error}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
