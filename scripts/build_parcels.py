#!/usr/bin/env python3
"""Build the public survey-parcel layer from a traced village-map KMZ.

    python scripts/build_parcels.py scripts/private/Moti_Chirai_survey_numbers.kmz

Input: a KMZ (or KML) with one polygon per parcel, named by its survey number as printed on
the re-survey village map (e.g. "55", "260/1"), plus optional label points, outlines named
"?" (number unreadable), named land ("Road", "Check", "Talav"…) and a GroundOverlay of the
original map image.

Output (committed, public):
  public/land/<village>/parcels.json       every parcel as a neutral outline: number, area, label point
  public/land/<village>/resurvey-map.webp  the original map image, downscaled (only if the KMZ has one)
  src/data/land/parcels.json               small manifest the app reads (urls, image corners, counts)

Privacy: the input KMZ may carry folders for the owner's own land or neighbours, styles and
notes. None of that is copied: every shape is classified by its own name
only, all numbered parcels are written the same way, and no description, folder or style is kept.
Highlighting the owner's land happens in the browser from their private "My land" list.
Keep the KMZ itself in scripts/private/ (git-ignored).
"""

from __future__ import annotations

import argparse
import io
import json
import math
import re
import sys
import zipfile
import xml.etree.ElementTree as ET
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
AMBIGUOUS_M = 250
NS = "{http://www.opengis.net/kml/2.2}"
GX = "{http://www.google.com/kml/ext/2.2}"
GU_DIGITS = str.maketrans("૦૧૨૩૪૫૬૭૮૯", "0123456789")
# A survey number as printed: 55, 260/1, 260/1/2, 674/p, 13/p2, 1003/19.
SURVEY = re.compile(r"^\d+[a-z]?(?:/(?:p?\d*[a-z]?))*$")
# Named land printed on village maps. Anything else (e.g. a personal "my plot" trace) is dropped.
MAP_WORDS = re.compile(
    r"^(road|rasto|check(\s*dam)?|kotar|talav|tank|pond|river|nadi|nala|canal|kenal|gamtal|gauchar|gaucher|"
    r"railway|rail|school|temple|mandir|well|kuvo|bandh|khari|tower|panchayat|smashan|kabrastan)\b[\w\s./-]*$",
    re.I,
)


def norm(name: str) -> str:
    return re.sub(r"\s+", "", name.translate(GU_DIGITS).lower()).replace("પૈકી", "p")


def village_slug_and_id() -> tuple[str, str]:
    text = (ROOT / "src/data/land/villages.ts").read_text(encoding="utf-8")
    get = lambda key: re.search(rf"^\s*{key}: '([^']+)'", text, re.M).group(1)  # noqa: E731
    en = re.search(r"en: \{[^}]*village: '([^']+)'", text).group(1)
    return en.lower().replace(" ", "-"), f"{get('district')}|{get('taluka')}|{get('village')}"


def read_kml(path: Path) -> tuple[bytes, zipfile.ZipFile | None]:
    if zipfile.is_zipfile(path):
        z = zipfile.ZipFile(path)
        kml = next((n for n in z.namelist() if n.lower().endswith("doc.kml")), None) or next(n for n in z.namelist() if n.lower().endswith(".kml"))
        return z.read(kml), z
    return path.read_bytes(), None


def coords(text: str | None) -> list[list[float]]:
    out = []
    for tok in (text or "").split():
        parts = tok.split(",")
        if len(parts) >= 2:
            out.append([round(float(parts[0]), 6), round(float(parts[1]), 6)])
    return out


def ring_area_m2(ring: list[list[float]]) -> float:
    lat0 = sum(p[1] for p in ring) / len(ring)
    kx, ky = 111320 * math.cos(math.radians(lat0)), 110574
    s = 0.0
    for (x1, y1), (x2, y2) in zip(ring, ring[1:] + ring[:1]):
        s += x1 * kx * y2 * ky - x2 * kx * y1 * ky
    return abs(s) / 2


def inside(pt: list[float], ring: list[list[float]]) -> bool:
    x, y = pt
    hit = False
    j = len(ring) - 1
    for i in range(len(ring)):
        xi, yi = ring[i]
        xj, yj = ring[j]
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi:
            hit = not hit
        j = i
    return hit


def overlaps(a: list[list[float]], b: list[list[float]]) -> bool:
    """True when two outlines are the same parcel drawn twice (either's centre lies in the other)."""
    ca = [sum(p[0] for p in a) / len(a), sum(p[1] for p in a) / len(a)]
    cb = [sum(p[0] for p in b) / len(b), sum(p[1] for p in b) / len(b)]
    return inside(ca, b) or inside(cb, a)


def main() -> None:
    ap = argparse.ArgumentParser(description="Build the public survey-parcel layer from a village-map KMZ.")
    ap.add_argument("kmz", type=Path)
    ap.add_argument("--image-width", type=int, default=4000, help="max width of the map image in pixels (default 4000)")
    args = ap.parse_args()

    slug, village_id = village_slug_and_id()
    raw, z = read_kml(args.kmz)
    root = ET.fromstring(raw)

    parcels: dict[str, list[list[list[float]]]] = {}
    labels: dict[str, list[list[float]]] = {}
    unnumbered: list[list[list[float]]] = []
    named: list[tuple[str, list[list[float]]]] = []
    dropped: list[str] = []

    for pm in root.iter(NS + "Placemark"):
        name = (pm.findtext(NS + "name") or "").strip()
        key = norm(name)
        for pt in pm.iter(NS + "Point"):
            c = coords(pt.findtext(NS + "coordinates"))
            if c and SURVEY.match(key):
                labels.setdefault(key, []).append(c[0])
        for poly in pm.iter(NS + "Polygon"):
            outer = poly.find(f"{NS}outerBoundaryIs/{NS}LinearRing/{NS}coordinates")
            ring = coords(outer.text if outer is not None else None)
            if len(ring) < 4:
                continue
            if ring[0] == ring[-1]:
                ring = ring[:-1]
            if SURVEY.match(key):
                rings = parcels.setdefault(key, [])
                # The same parcel can be traced twice (e.g. in two folders of the source): keep the
                # first outline. Non-overlapping pieces with one number stay as separate parts.
                if not any(overlaps(ring, r) for r in rings):
                    rings.append(ring)
            elif key in ("", "?"):
                unnumbered.append(ring)
            elif MAP_WORDS.match(name.rstrip("?").strip()):
                named.append((name.rstrip("?").strip(), ring))
            else:
                dropped.append(name)

    def label_for(key: str, rings: list[list[list[float]]]) -> list[float]:
        for p in labels.get(key, []):
            if any(inside(p, r) for r in rings):
                return p
        big = max(rings, key=ring_area_m2)
        return [round(sum(p[0] for p in big) / len(big), 6), round(sum(p[1] for p in big) / len(big), 6)]

    def sort_key(k: str):
        m = re.match(r"(\d+)", k)
        return (int(m.group(1)) if m else 0, k)

    def spread_m(rings: list[list[list[float]]]) -> float:
        cs = [(sum(p[0] for p in r) / len(r), sum(p[1] for p in r) / len(r)) for r in rings]
        kx = 111320 * math.cos(math.radians(cs[0][1]))
        return max((math.hypot((a[0] - b[0]) * kx, (a[1] - b[1]) * 110574) for a in cs for b in cs), default=0.0)

    out_parcels = []
    for k, rings in sorted(parcels.items(), key=lambda kv: sort_key(kv[0])):
        item = {"n": k, "a": round(sum(ring_area_m2(r) for r in rings)), "l": label_for(k, rings), "r": rings}
        # One number in places far apart (a misread, or a number reused in another block): the
        # app must not guess which one a notice means.
        if spread_m(rings) > AMBIGUOUS_M:
            item["x"] = 1
        out_parcels.append(item)

    doc_name = root.findtext(f"{NS}Document/{NS}name") or ""
    data = {
        "version": 1,
        "village": village_id,
        "source": "Re-survey village map of the village (marked Not Promulgated), parcels traced and pinned to the National Highway line on OpenStreetMap",
        "caveat": "The source map is marked Not Promulgated: numbers and boundaries can still change. Traced outlines, typically 5–15 m off and more near the map edges. Areas are measured from the drawing. Not a legal or measured survey.",
        "built": date.today().isoformat(),
        "parcels": out_parcels,
        "unnumbered": [{"a": round(ring_area_m2(r)), "r": [r]} for r in unnumbered],
        "named": [{"name": n, "a": round(ring_area_m2(r)), "r": [r]} for n, r in named],
    }

    out_dir = ROOT / "public" / "land" / slug
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "parcels.json").write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")

    manifest = {
        "village": village_id,
        "parcelsUrl": f"/land/{slug}/parcels.json",
        "counts": {"parcels": len(out_parcels), "unnumbered": len(unnumbered), "named": len(named)},
        "source": data["source"],
        "caveat": data["caveat"],
        "built": data["built"],
    }

    overlay = next(root.iter(NS + "GroundOverlay"), None)
    if overlay is not None and z is not None:
        href = overlay.findtext(f"{NS}Icon/{NS}href")
        quad = overlay.find(f"{GX}LatLonQuad/{NS}coordinates")
        if href and quad is not None:
            try:
                from PIL import Image
            except ImportError:
                sys.exit("The KMZ has a map image; converting it needs Pillow: pip install pillow")
            im = Image.open(io.BytesIO(z.read(href)))
            im.thumbnail((args.image_width, args.image_width))
            im.save(out_dir / "resurvey-map.webp", "WEBP", quality=60, method=6)
            corners = coords(quad.text)  # KML order: lower-left, lower-right, upper-right, upper-left
            manifest["image"] = {
                "url": f"/land/{slug}/resurvey-map.webp",
                "width": im.width,
                "height": im.height,
                "corners": {"ll": corners[0], "lr": corners[1], "ur": corners[2], "ul": corners[3]},
            }

    manifest_path = ROOT / "src" / "data" / "land" / "parcels.json"
    all_manifests = json.loads(manifest_path.read_text(encoding="utf-8")) if manifest_path.exists() else {}
    all_manifests[village_id] = manifest
    manifest_path.write_text(json.dumps(all_manifests, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")

    size = (out_dir / "parcels.json").stat().st_size // 1024
    print(f"{sum(1 for p in out_parcels if p.get('x'))} numbers appear in places more than {AMBIGUOUS_M} m apart and are marked ambiguous")
    print(f"{doc_name}: {len(out_parcels)} numbered parcels, {len(unnumbered)} without a number, {len(named)} roads/ponds/other")
    if dropped:
        print(f"left out {len(dropped)} shape(s) whose names are not survey numbers or map words (kept private): {', '.join(sorted(set(dropped)))}")
    print(f"wrote public/land/{slug}/parcels.json ({size} KB)" + (", resurvey-map.webp" if "image" in manifest else "") + " and src/data/land/parcels.json")


if __name__ == "__main__":
    main()
