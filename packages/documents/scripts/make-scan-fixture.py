"""Makes a scanned-looking image of the synthetic PO-3107 for the OCR path: fixtures/documents/po-3107-scan.jpg.

Run with a Python that has Pillow (the Docling venv does):
  python scripts/make-scan-fixture.py ../../fixtures/documents
The text is drawn, then the page is rotated a little, blurred and given paper noise so it is a picture, not text.
All content is invented. Fixed seed, so the file is the same every time.
"""
import random
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

out = Path(sys.argv[1])
W, H = 1240, 1754  # A4 at 150 dpi
random.seed(3107)

img = Image.new("L", (W, H), 250)
d = ImageDraw.Draw(img)


def font(size, bold=False):
    for name in ("arialbd.ttf" if bold else "arial.ttf", "DejaVuSans-Bold.ttf" if bold else "DejaVuSans.ttf"):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            continue
    return ImageFont.load_default()


d.text((100, 120), "NORTHWIND TRADERS", font=font(44, True), fill=20)
d.text((100, 180), "1200 Harbour Road, Unit 4 - Seattle, WA 98101", font=font(24), fill=40)
d.line((100, 235, 1140, 235), fill=30, width=3)
d.text((100, 290), "PURCHASE ORDER", font=font(40, True), fill=20)
d.text((700, 290), "PO number:  PO-3107", font=font(28), fill=20)
d.text((700, 335), "PO date:  2026-11-09", font=font(28), fill=20)
d.text((100, 420), "Bill to", font=font(28, True), fill=20)
d.text((100, 462), "Northwind Traders", font=font(28), fill=20)
d.text((100, 502), "1200 Harbour Road, Unit 4, Seattle, WA 98101", font=font(28), fill=20)

y = 640
d.rectangle((90, y - 10, 1150, y + 44), fill=225)
for x, t in ((100, "SKU"), (330, "Description"), (790, "Qty"), (900, "Unit price"), (1040, "Amount")):
    d.text((x, y), t, font=font(28, True), fill=20)
y += 70
for sku, desc, qty, price in (("BOLT-M8", "Hex bolt M8", 500, 0.12), ("NUT-M8", "Hex nut M8", 500, 0.05), ("PLATE-200", "Steel plate 200mm", 10, 45.0), ("PIPE-50", "Steel pipe 50mm", 24, 12.5)):
    for x, t in ((100, sku), (330, desc), (790, str(qty)), (900, f"{price:.2f}"), (1040, f"{qty * price:.2f}")):
        d.text((x, y), t, font=font(28), fill=20)
    y += 56
d.text((900, y + 30), "Subtotal   835.00", font=font(28, True), fill=20)

img = img.rotate(0.7, resample=Image.BICUBIC, fillcolor=245)
img = img.filter(ImageFilter.GaussianBlur(0.8))
px = img.load()
for _ in range(60000):
    x, y2 = random.randrange(W), random.randrange(H)
    px[x, y2] = max(0, min(255, px[x, y2] + random.randint(-35, 35)))
out.mkdir(parents=True, exist_ok=True)
img.save(out / "po-3107-scan.jpg", quality=72)
print("ok")
