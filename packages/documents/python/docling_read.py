"""Reads one document with Docling and writes pages, text and boxes as JSON.

Usage: python -I docling_read.py <input file> <output json>

Output shape (same as packages/documents/src/types.ts ReadResult):
  { "reader": "docling", "readerVersion": "...", "ocr": bool, "warnings": [...],
    "pages": [ { "number": 1, "width": 595.0, "height": 842.0,
                 "text": "...", "blocks": [ { "text": "...", "bbox": [x0, y0, x1, y1], "line": 0, "kind": "span" } ] } ] }
Boxes are in page points with the origin at the top left.
"""
import json
import sys


def main() -> int:
    src, dst = sys.argv[1], sys.argv[2]
    from importlib.metadata import version

    from docling.document_converter import DocumentConverter, ImageFormatOption, PdfFormatOption
    from docling.datamodel.base_models import InputFormat
    from docling.datamodel.pipeline_options import PdfPipelineOptions

    opts = PdfPipelineOptions()
    opts.do_ocr = True  # OCR bitmap regions and scanned pages
    opts.do_table_structure = True
    converter = DocumentConverter(
        format_options={
            InputFormat.PDF: PdfFormatOption(pipeline_options=opts),
            InputFormat.IMAGE: ImageFormatOption(pipeline_options=opts),
        }
    )
    result = converter.convert(src)
    doc = result.document

    warnings = []
    pages = {}
    for no, p in doc.pages.items():
        pages[no] = {"number": no, "width": p.size.width, "height": p.size.height, "items": []}

    ocr_used = src.lower().endswith((".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp", ".webp"))
    for item, _level in doc.iterate_items():
        text = getattr(item, "text", None)
        provs = getattr(item, "prov", None) or []
        if not provs:
            continue
        label = str(getattr(item, "label", "text"))
        if text is None and hasattr(item, "export_to_markdown"):
            # a table: keep its cells as separate boxes when the table has them
            cells = getattr(getattr(item, "data", None), "table_cells", None) or []
            prov = provs[0]
            page = pages.get(prov.page_no)
            if page is None:
                continue
            for c in cells:
                t = (c.text or "").strip()
                if not t or c.bbox is None:
                    continue
                b = c.bbox.to_top_left_origin(page["height"])
                page["items"].append({"text": t, "bbox": [b.l, b.t, b.r, b.b], "kind": "table-cell"})
            continue
        if not text or not text.strip():
            continue
        prov = provs[0]
        page = pages.get(prov.page_no)
        if page is None:
            continue
        b = prov.bbox.to_top_left_origin(page["height"])
        kind = "heading" if "header" in label or "title" in label else "span"
        page["items"].append({"text": text.strip(), "bbox": [b.l, b.t, b.r, b.b], "kind": kind})

    out_pages = []
    for no in sorted(pages):
        p = pages[no]
        items = sorted(p["items"], key=lambda i: (round(i["bbox"][1] / 4), i["bbox"][0]))
        lines, cur, cur_y = [], [], None
        blocks = []
        for it in items:
            y = it["bbox"][1]
            if cur_y is None or abs(y - cur_y) > 4:
                if cur:
                    lines.append(cur)
                cur, cur_y = [], y
            cur.append(it)
        if cur:
            lines.append(cur)
        text_lines = []
        for li, row in enumerate(lines):
            row.sort(key=lambda i: i["bbox"][0])
            text_lines.append("  ".join(i["text"] for i in row))
            for i in row:
                blocks.append({"text": i["text"], "bbox": [round(v, 2) for v in i["bbox"]], "line": li, "kind": i["kind"]})
        if not blocks:
            warnings.append(f"page {no}: nothing was read")
        out_pages.append({"number": no, "width": round(p["width"], 2), "height": round(p["height"], 2), "text": "\n".join(text_lines), "blocks": blocks})

    with open(dst, "w", encoding="utf-8") as f:
        json.dump({"reader": "docling", "readerVersion": version("docling"), "ocr": ocr_used, "warnings": warnings, "pages": out_pages}, f)
    return 0


if __name__ == "__main__":
    sys.exit(main())
