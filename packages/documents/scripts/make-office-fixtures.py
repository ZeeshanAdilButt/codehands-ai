"""Makes the Word and Excel versions of the synthetic PO-3107 used by the document reading tests.

Run with any Python that has python-docx and openpyxl:
  python scripts/make-office-fixtures.py ../../fixtures/documents
All content is invented.
"""
import sys
from pathlib import Path

from docx import Document
from openpyxl import Workbook

out = Path(sys.argv[1])
out.mkdir(parents=True, exist_ok=True)
lines = [("BOLT-M8", "Hex bolt M8", 500, 0.12), ("NUT-M8", "Hex nut M8", 500, 0.05), ("PLATE-200", "Steel plate 200mm", 10, 45.0), ("PIPE-50", "Steel pipe 50mm", 24, 12.5)]

d = Document()
d.core_properties.created = d.core_properties.modified = __import__("datetime").datetime(2026, 11, 9)
d.add_heading("PURCHASE ORDER", level=1)
d.add_paragraph("PO number: PO-3107")
d.add_paragraph("Customer: Northwind Traders")
d.add_paragraph("PO date: 2026-11-09")
t = d.add_table(rows=1, cols=4)
for c, h in zip(t.rows[0].cells, ["SKU", "Description", "Qty", "Unit price"]):
    c.text = h
for sku, desc, qty, price in lines:
    r = t.add_row().cells
    r[0].text, r[1].text, r[2].text, r[3].text = sku, desc, str(qty), f"{price:.2f}"
d.add_paragraph("Deliver to Dock 4. Quote the PO number on every delivery note.")
d.save(out / "po-3107.docx")

wb = Workbook()
ws = wb.active
ws.title = "Order"
ws.append(["PURCHASE ORDER", "PO-3107"])
ws.append(["Customer", "Northwind Traders"])
ws.append([])
ws.append(["SKU", "Description", "Qty", "Unit price"])
for row in lines:
    ws.append(list(row))
ws2 = wb.create_sheet("Notes")
ws2.append(["Deliver to Dock 4"])
wb.save(out / "po-3107.xlsx")
print("ok")
