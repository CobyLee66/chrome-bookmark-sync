import struct
import zlib
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / 'extension' / 'public' / 'icons'


def write_png(path: Path, size: int) -> None:
    rows = []
    for y in range(size):
        row = bytearray([0])
        for x in range(size):
            # Rounded square background #2563eb with subtle vertical gradient
            margin = max(1, size // 16)
            rad = max(2, size // 5)
            inside = True
            if x < margin or x >= size - margin or y < margin or y >= size - margin:
                inside = False
            cx = margin + rad
            cy = margin + rad
            for ccx in (margin + rad, size - margin - 1 - rad):
                for ccy in (margin + rad, size - margin - 1 - rad):
                    near_corner = (x < margin + rad if ccx == margin + rad else x >= size - margin - rad) and (
                        y < margin + rad if ccy == margin + rad else y >= size - margin - rad
                    )
                    if near_corner and (x - ccx) ** 2 + (y - ccy) ** 2 > rad * rad:
                        inside = False
            if not inside:
                row.extend((0, 0, 0, 0))
                continue

            t = y / max(1, size - 1)
            r = int(0x25 + (0x1d - 0x25) * t)
            g = int(0x63 + (0x4e - 0x63) * t)
            b = int(0xeb + (0xd8 - 0xeb) * t)

            # White bookmark ribbon in center
            bx0, bx1 = int(size * 0.30), int(size * 0.70)
            by0, by1 = int(size * 0.22), int(size * 0.80)
            in_ribbon = bx0 <= x < bx1 and by0 <= y < by1
            notch_y = by1 - int(size * 0.16)
            if in_ribbon and y >= notch_y:
                mid = (bx0 + bx1) / 2.0
                half = (bx1 - bx0) / 2.0
                cut = (y - notch_y) / max(1.0, (by1 - notch_y)) * half
                if abs(x - mid) < cut:
                    in_ribbon = False
            if in_ribbon:
                r, g, b = 255, 255, 255

            row.extend((r, g, b, 255))
        rows.append(bytes(row))

    raw = b''.join(rows)

    def chunk(tag: bytes, data: bytes) -> bytes:
        return (
            struct.pack('>I', len(data))
            + tag
            + data
            + struct.pack('>I', zlib.crc32(tag + data) & 0xFFFFFFFF)
        )

    ihdr = struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0)
    png = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b'')
    path.write_bytes(png)


OUT.mkdir(parents=True, exist_ok=True)
for s in (16, 48, 128):
    write_png(OUT / f'icon{s}.png', s)
print('icons generated:', sorted(p.name for p in OUT.iterdir()))
