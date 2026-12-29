#!/usr/bin/env python3
"""
HelmHarness M3 document processing worker.

Reads one JSON request from stdin and writes one JSON response to stdout.
Reuses mature local libraries and CLI tools (PyMuPDF, pypdf, ReportLab,
python-docx, python-pptx, Pillow, lxml, Poppler, LibreOffice, Tesseract,
Pandoc, TeX Live) with explicit dependency checks and corrupt-file detection.
"""
import csv
import datetime
import inspect
import io
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path
from typing import Any, BinaryIO, Dict, List, Optional, Tuple

MAX_RESULT_BYTES = 8 * 1024 * 1024
REPLY: BinaryIO


def disabled_deps() -> set:
    raw = os.environ.get("HELMHARNESS_DISABLE_DEPS", "")
    return {item.strip().lower() for item in raw.split(",") if item.strip()}


def has_cmd(name: str) -> Optional[str]:
    if name.lower() in disabled_deps():
        return None
    if os.name == "nt":
        # Only native executables. Never hand document paths to a .bat/.cmd shim.
        found = shutil.which(name + ".exe")
        if found and found.lower().endswith(".exe"):
            return found
        extra = {"soffice": "LibreOffice/program", "tesseract": "Tesseract-OCR"}.get(name)
        if extra:
            candidate = Path(os.environ["ProgramFiles"]) / extra / (name + ".exe")
            if candidate.is_file():
                return str(candidate)
        return None
    found = shutil.which(name)
    if found:
        return found
    for extra in ("/Library/TeX/texbin", "/opt/homebrew/bin", "/usr/local/bin"):
        candidate = os.path.join(extra, name)
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def has_py(mod: str) -> bool:
    if mod.lower() in disabled_deps():
        return False
    try:
        __import__(mod)
        return True
    except Exception:
        return False


def fail(code: str, message: str, detail: Optional[Dict[str, Any]] = None) -> None:
    out: Dict[str, Any] = {"ok": False, "code": code, "message": message}
    if detail:
        out["detail"] = detail
    REPLY.write(json.dumps(out, ensure_ascii=False).encode("utf-8"))
    sys.exit(0)


def succeed(data: Dict[str, Any]) -> None:
    # Match the parent process byte budget. Do not write a partial JSON
    # response or include the beginning of a document in an overflow error.
    encoder = json.JSONEncoder(ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    out = bytearray()
    try:
        for chunk in encoder.iterencode({"ok": True, "data": data}):
            encoded = chunk.encode("utf-8")
            if len(out) + len(encoded) > MAX_RESULT_BYTES:
                fail("FILE_TOO_LARGE", "Document result exceeds 8 MiB. Request a smaller range.")
            out.extend(encoded)
    except ValueError:
        fail("FILE_CORRUPTED", "Document result contains invalid JSON values.")
    REPLY.write(out)
    sys.exit(0)


def office_command() -> Optional[str]:
    if "soffice" in disabled_deps():
        return None
    return has_cmd("soffice") or has_cmd("libreoffice")


def probe_dependencies() -> Dict[str, Any]:
    cmds = {
        "pdftoppm": has_cmd("pdftoppm"),
        "pdftotext": has_cmd("pdftotext"),
        "soffice": office_command(),
        "tesseract": has_cmd("tesseract"),
        "pandoc": has_cmd("pandoc"),
        "pdflatex": has_cmd("pdflatex"),
        "xelatex": has_cmd("xelatex"),
    }
    py = {
        "pymupdf": has_py("fitz") or has_py("pymupdf"),
        "pypdf": has_py("pypdf"),
        "reportlab": has_py("reportlab"),
        "docx": has_py("docx"),
        "pptx": has_py("pptx"),
        "pillow": has_py("PIL"),
        "lxml": has_py("lxml"),
    }
    return {
        "python": sys.version.split()[0],
        "commands": {k: bool(v) for k, v in cmds.items()},
        "pythonPackages": py,
    }


def detect_format(path: str) -> str:
    ext = Path(path).suffix.lower().lstrip(".")
    mapping = {
        "pdf": "pdf",
        "docx": "docx",
        "xlsx": "xlsx",
        "pptx": "pptx",
        "png": "image",
        "jpg": "image",
        "jpeg": "image",
        "webp": "image",
        "gif": "image",
        "md": "markdown",
        "markdown": "markdown",
        "csv": "csv",
        "tsv": "csv",
        "json": "json",
        "tex": "latex",
        "latex": "latex",
        "txt": "text",
    }
    return mapping.get(ext, "unknown")


def require_py(mod: str, label: str) -> None:
    if not has_py(mod):
        fail("MISSING_DEPENDENCY", f"Required Python package '{label}' is not available.", {"dependency": label})


def require_cmd(name: str, label: Optional[str] = None) -> str:
    path = office_command() if name == "soffice" else has_cmd(name)
    if not path:
        fail("MISSING_DEPENDENCY", f"Required system tool '{label or name}' is not installed.", {"dependency": label or name})
    return path


# ---- PDF ---------------------------------------------------------------------

def open_pdf_fitz(path: str):
    if has_py("pymupdf"):
        import pymupdf
        return pymupdf.open(path)
    if has_py("fitz"):
        import fitz
        return fitz.open(path)
    fail("MISSING_DEPENDENCY", "PyMuPDF (pymupdf/fitz) is required for PDF inspection/reading.", {"dependency": "pymupdf"})


def _pdf_tables(page: Any) -> List[List[List[str]]]:
    def detect(**options):
        finder = page.find_tables(**options)
        # PyMuPDF may log a failure and return None without raising.
        if finder is None or not isinstance(finder.tables, (list, tuple)):
            raise ValueError("Invalid table detection result")
        return finder.tables

    tables = detect()
    if not tables:
        # A layout model can miss small ruled grids. PyMuPDF 2.3 forwards
        # Page.find_tables(**kwargs) to table.find_tables. Older versions
        # without use_layout already perform the full line-based search.
        module = inspect.getmodule(page.find_tables)
        implementation = getattr(getattr(module, "table", None), "find_tables", page.find_tables)
        try:
            supports_layout = "use_layout" in inspect.signature(implementation).parameters
        except (ValueError, TypeError):
            supports_layout = False
        if supports_layout:
            tables = detect(use_layout=False)
    return [
        [[("" if cell is None else str(cell)).strip() for cell in row] for row in table.extract()]
        for table in tables[:10]
    ]


def read_pdf(path: str, req: Dict[str, Any]) -> Dict[str, Any]:
    try:
        doc = open_pdf_fitz(path)
    except Exception as exc:
        fail("FILE_CORRUPTED", f"Failed to open PDF: {exc}")

    page_count = len(doc)
    start = max(1, int(req.get("pageStart", 1)))
    end = min(page_count, int(req.get("pageEnd", min(page_count, start + 9))))
    use_ocr = bool(req.get("ocr", False))
    extract_tables = bool(req.get("extractTables", True))

    pages: List[Dict[str, Any]] = []
    for pno in range(start, end + 1):
        page = doc[pno - 1]
        text = page.get_text("text") or ""
        images = page.get_images(full=True)
        tables: List[List[List[str]]] = []
        table_error = None
        if extract_tables:
            if not callable(getattr(page, "find_tables", None)):
                table_error = {
                    "code": "MISSING_DEPENDENCY", "message": "PyMuPDF with table extraction support is required.",
                    "detail": {"page": pno, "dependency": "pymupdf"},
                }
            else:
                try:
                    tables = _pdf_tables(page)
                except Exception:
                    table_error = {
                        "code": "TABLE_EXTRACTION_FAILED",
                        "message": "PDF table extraction failed. Check PyMuPDF or set extractTables=false to skip tables.",
                        "detail": {"page": pno},
                    }
            # Default reads can still provide the page text. If tables were
            # explicitly requested, do not deliver a partial result as success.
            if table_error and req.get("extractTables"):
                fail(**table_error)
        ocr_text = None
        if use_ocr or (len(text.strip()) == 0 and len(images) > 0 and req.get("autoOcr", False)):
            tess = require_cmd("tesseract")
            pdftoppm = require_cmd("pdftoppm")
            with tempfile.TemporaryDirectory() as tmp:
                prefix = os.path.join(tmp, "page")
                subprocess.run(
                    [pdftoppm, "-png", "-f", str(pno), "-l", str(pno), "-r", "180", path, prefix],
                    check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30,
                )
                rendered = sorted(Path(tmp).glob("page*.png"))
                if rendered:
                    proc = subprocess.run(
                        [tess, str(rendered[0]), "stdout"],
                        check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30,
                    )
                    ocr_text = proc.stdout.decode("utf-8", errors="replace").strip()
        pages.append({
            "page": pno,
            "width": round(float(page.rect.width), 2),
            "height": round(float(page.rect.height), 2),
            "text": text[:20000],
            "ocrText": ocr_text[:20000] if ocr_text else None,
            "imageCount": len(images),
            "tables": tables,
            **({"tableError": table_error} if table_error else {}),
        })
    doc.close()
    return {
        "format": "pdf",
        "pageCount": page_count,
        "pageStart": start,
        "pageEnd": end,
        "hasMore": end < page_count,
        "pages": pages,
    }


def _register_cjk_font() -> Optional[str]:
    """Register a system CJK TTF/TTC font for ReportLab so Chinese/Japanese/Korean render cleanly."""
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont

    candidates: List[Tuple[str, Optional[int]]] = [
        ("/System/Library/Fonts/Supplemental/Arial Unicode.ttf", None),
        ("/Library/Fonts/Arial Unicode.ttf", None),
        ("/System/Library/Fonts/PingFang.ttc", 0),
        ("/System/Library/Fonts/STHeiti Light.ttc", 0),
        ("/System/Library/Fonts/Hiragino Sans GB.ttc", 0),
        ("/System/Library/Fonts/Songti.ttc", 0),
        ("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", 0),
        ("/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc", 0),
    ]
    if os.name == "nt":
        fonts = Path(os.environ["SystemRoot"]) / "Fonts"
        candidates = [(str(fonts / name), 0) for name in ("msyh.ttc", "simsun.ttc", "YuGothM.ttc")]
    for font_path, subfont_idx in candidates:
        if not os.path.isfile(font_path):
            continue
        try:
            kwargs: Dict[str, Any] = {}
            if subfont_idx is not None:
                kwargs["subfontIndex"] = subfont_idx
            pdfmetrics.registerFont(TTFont("HelmCJK", font_path, **kwargs))
            return "HelmCJK"
        except Exception:
            continue
    return None


def _pdf_escape(text: Any) -> str:
    return (
        str(text)
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
    )


def generate_pdf(out_path: str, spec: Dict[str, Any]) -> Dict[str, Any]:
    require_py("reportlab", "reportlab")
    from reportlab.lib import colors
    from reportlab.lib.pagesizes import letter
    from reportlab.lib.styles import getSampleStyleSheet
    from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

    Path(out_path).parent.mkdir(parents=True, exist_ok=True)
    doc = SimpleDocTemplate(out_path, pagesize=letter, title=str(spec.get("title", "HelmHarness Document")))
    styles = getSampleStyleSheet()
    cjk_font = _register_cjk_font()
    if cjk_font:
        for style_name in ("Title", "Heading1", "Heading2", "Heading3", "BodyText", "Normal"):
            if style_name in styles:
                styles[style_name].fontName = cjk_font
                styles[style_name].wordWrap = "CJK"
    story: List[Any] = []

    title = spec.get("title")
    if title:
        story.append(Paragraph(_pdf_escape(title), styles["Title"]))
        story.append(Spacer(1, 12))

    for sec in spec.get("sections", []):
        if isinstance(sec, dict):
            heading = sec.get("heading")
            if heading:
                story.append(Paragraph(_pdf_escape(heading), styles["Heading2"]))
                story.append(Spacer(1, 6))
            for para in sec.get("paragraphs", []):
                story.append(Paragraph(_pdf_escape(para), styles["BodyText"]))
                story.append(Spacer(1, 6))
            table_data = sec.get("table")
            if isinstance(table_data, list) and len(table_data) > 0:
                tbl = Table([[str(c) for c in r] for r in table_data])
                tbl_style = [
                    ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#e5e7eb")),
                    ("TEXTCOLOR", (0, 0), (-1, 0), colors.black),
                    ("GRID", (0, 0), (-1, -1), 0.5, colors.HexColor("#9ca3af")),
                    ("FONTSIZE", (0, 0), (-1, -1), 9),
                    ("PADDING", (0, 0), (-1, -1), 5),
                ]
                if cjk_font:
                    tbl_style.append(("FONTNAME", (0, 0), (-1, -1), cjk_font))
                tbl.setStyle(TableStyle(tbl_style))
                story.append(tbl)
                story.append(Spacer(1, 10))
    for para in spec.get("paragraphs", []):
        story.append(Paragraph(_pdf_escape(para), styles["BodyText"]))
        story.append(Spacer(1, 6))
    if not story:
        story.append(Paragraph("Empty document.", styles["BodyText"]))

    doc.build(story)
    return {"format": "pdf", "path": out_path, "sizeBytes": os.path.getsize(out_path), "cjkFont": cjk_font}


# ---- DOCX (with real OOXML tracked changes w:ins / w:del) --------------------

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"


def _w(tag: str) -> str:
    return f"{{{W_NS}}}{tag}"


def read_docx(path: str, req: Dict[str, Any]) -> Dict[str, Any]:
    require_py("docx", "python-docx")
    require_py("lxml", "lxml")
    import docx
    from lxml import etree

    try:
        document = docx.Document(path)
    except Exception as exc:
        fail("FILE_CORRUPTED", f"Failed to open DOCX: {exc}")

    offset = max(0, int(req.get("offset", 0)))
    limit = min(500, max(1, int(req.get("limit", 200))))
    paragraphs: List[Dict[str, Any]] = []
    revisions: List[Dict[str, Any]] = []

    body = document.element.body
    all_p = body.findall(_w("p"))
    for idx, p_el in enumerate(all_p):
        # Collect plain visible text AND tracked changes
        texts: List[str] = []
        for child in p_el:
            tag = child.tag
            if tag == _w("r"):
                for t in child.findall(_w("t")):
                    if t.text:
                        texts.append(t.text)
            elif tag == _w("ins"):
                ins_text = "".join(t.text or "" for t in child.findall(f".//{_w('t')}"))
                texts.append(ins_text)
                revisions.append({
                    "type": "insert",
                    "paragraphIndex": idx,
                    "author": child.get(_w("author"), ""),
                    "date": child.get(_w("date"), ""),
                    "text": ins_text,
                })
            elif tag == _w("del"):
                del_text = "".join(t.text or "" for t in child.findall(f".//{_w('delText')}"))
                revisions.append({
                    "type": "delete",
                    "paragraphIndex": idx,
                    "author": child.get(_w("author"), ""),
                    "date": child.get(_w("date"), ""),
                    "text": del_text,
                })
        if offset <= idx < offset + limit:
            p_style = ""
            pPr = p_el.find(_w("pPr"))
            if pPr is not None:
                st = pPr.find(_w("pStyle"))
                if st is not None:
                    p_style = st.get(_w("val"), "")
            paragraphs.append({"index": idx, "style": p_style, "text": "".join(texts)})

    tables: List[List[List[str]]] = []
    for table in document.tables[:20]:
        tables.append([[cell.text.strip() for cell in row.cells] for row in table.rows])

    return {
        "format": "docx",
        "paragraphCount": len(all_p),
        "offset": offset,
        "limit": limit,
        "hasMore": offset + limit < len(all_p),
        "paragraphs": paragraphs,
        "tables": tables,
        "revisions": revisions,
    }


def _append_tracked_change(p_el, old_text: str, new_text: str, author: str, date_iso: str, rev_id: int) -> bool:
    from lxml import etree

    # Concatenate current run texts to find match
    full = "".join(t.text or "" for t in p_el.findall(f".//{_w('t')}"))
    pos = full.find(old_text)
    if pos < 0:
        return False

    before = full[:pos]
    after = full[pos + len(old_text):]

    # Preserve pPr (paragraph formatting/style) and first run rPr (run formatting)
    pPr = p_el.find(_w("pPr"))
    first_r = p_el.find(_w("r"))
    rPr_copy = None
    if first_r is not None:
        rPr = first_r.find(_w("rPr"))
        if rPr is not None:
            rPr_copy = etree.fromstring(etree.tostring(rPr))

    for child in list(p_el):
        if child is not pPr:
            p_el.remove(child)

    def make_run(text_val: str, is_del: bool = False):
        r = etree.Element(_w("r"))
        if rPr_copy is not None:
            r.append(etree.fromstring(etree.tostring(rPr_copy)))
        t = etree.SubElement(r, _w("delText") if is_del else _w("t"))
        t.set("{http://www.w3.org/XML/1998/namespace}space", "preserve")
        t.text = text_val
        return r

    if before:
        p_el.append(make_run(before))

    if old_text:
        del_el = etree.Element(_w("del"))
        del_el.set(_w("id"), str(rev_id))
        del_el.set(_w("author"), author)
        del_el.set(_w("date"), date_iso)
        del_el.append(make_run(old_text, is_del=True))
        p_el.append(del_el)

    if new_text:
        ins_el = etree.Element(_w("ins"))
        ins_el.set(_w("id"), str(rev_id + 1))
        ins_el.set(_w("author"), author)
        ins_el.set(_w("date"), date_iso)
        ins_el.append(make_run(new_text, is_del=False))
        p_el.append(ins_el)

    if after:
        p_el.append(make_run(after))
    return True


def generate_docx(out_path: str, spec: Dict[str, Any]) -> Dict[str, Any]:
    require_py("docx", "python-docx")
    require_py("lxml", "lxml")
    import docx

    Path(out_path).parent.mkdir(parents=True, exist_ok=True)
    document = docx.Document()
    title = spec.get("title")
    if title:
        document.add_heading(str(title), level=0)

    for sec in spec.get("sections", []):
        if isinstance(sec, dict):
            if sec.get("heading"):
                document.add_heading(str(sec["heading"]), level=int(sec.get("level", 1)))
            for para in sec.get("paragraphs", []):
                document.add_paragraph(str(para))
            table_data = sec.get("table")
            if isinstance(table_data, list) and len(table_data) > 0:
                cols = max(len(r) for r in table_data)
                tbl = document.add_table(rows=len(table_data), cols=cols)
                tbl.style = "Table Grid"
                for r_i, row in enumerate(table_data):
                    for c_i, val in enumerate(row):
                        tbl.cell(r_i, c_i).text = str(val)

    for para in spec.get("paragraphs", []):
        document.add_paragraph(str(para))

    # Apply optional tracked revisions right inside newly generated document
    revisions = spec.get("revisions", [])
    applied = 0
    if isinstance(revisions, list) and revisions:
        author = str(spec.get("author", "HelmHarness"))
        date_iso = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        rev_id = 100
        body = document.element.body
        for rev in revisions:
            old_text = str(rev.get("oldText", ""))
            new_text = str(rev.get("newText", ""))
            for p_el in body.findall(_w("p")):
                if _append_tracked_change(p_el, old_text, new_text, author, date_iso, rev_id):
                    applied += 1
                    rev_id += 2
                    break

    document.save(out_path)
    return {"format": "docx", "path": out_path, "sizeBytes": os.path.getsize(out_path), "revisionsApplied": applied}


def edit_docx(src_path: str, out_path: str, spec: Dict[str, Any]) -> Dict[str, Any]:
    require_py("docx", "python-docx")
    require_py("lxml", "lxml")
    import docx

    try:
        document = docx.Document(src_path)
    except Exception as exc:
        fail("FILE_CORRUPTED", f"Failed to open source DOCX: {exc}")

    author = str(spec.get("author", "HelmHarness"))
    date_iso = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    rev_id = 200
    applied = 0
    body = document.element.body

    for rev in spec.get("revisions", []):
        old_text = str(rev.get("oldText", ""))
        new_text = str(rev.get("newText", ""))
        rev_author = str(rev.get("author", author))
        if not old_text:
            continue
        matched = False
        for p_el in body.findall(_w("p")):
            if _append_tracked_change(p_el, old_text, new_text, rev_author, date_iso, rev_id):
                applied += 1
                rev_id += 2
                matched = True
                break
        if not matched:
            fail("EDIT_TARGET_NOT_FOUND", f"Could not locate text in DOCX for tracked change: {old_text[:80]}")

    for para in spec.get("appendParagraphs", []):
        document.add_paragraph(str(para))

    Path(out_path).parent.mkdir(parents=True, exist_ok=True)
    document.save(out_path)
    return {"format": "docx", "path": out_path, "sizeBytes": os.path.getsize(out_path), "revisionsApplied": applied}


# ---- XLSX (pure OOXML via zipfile + lxml: sheets, formulas, charts) ----------

S_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"


def _col_letters(idx: int) -> str:
    letters = ""
    n = idx + 1
    while n > 0:
        n, rem = divmod(n - 1, 26)
        letters = chr(65 + rem) + letters
    return letters


def _col_index(cell_ref: str, next_column: int) -> int:
    # OOXML allows the cell address to be omitted. Never expand a sparse row
    # until its explicit or inferred column falls within the worksheet grid.
    idx = next_column
    if cell_ref:
        match = re.fullmatch(r"([A-Za-z]{1,3})([1-9][0-9]{0,6})", cell_ref)
        if not match or int(match.group(2)) > 1048576:
            fail("FILE_CORRUPTED", "Invalid worksheet cell address.")
        number = 0
        for ch in match.group(1).upper():
            number = number * 26 + (ord(ch) - 64)
        idx = number - 1
    if idx < 0 or idx >= 16384:
        fail("FILE_CORRUPTED", "Worksheet column exceeds XFD.")
    return idx


class NumericStats:
    def __init__(self) -> None:
        self.count = 0
        self._sum = 0.0
        self._correction = 0.0
        self.minimum = float("inf")
        self.maximum = float("-inf")

    @property
    def total(self) -> float:
        return self._sum + self._correction

    def add(self, value: float) -> None:
        self.count += 1
        # Neumaier summation preserves small values across large, opposing
        # inputs without retaining a list of all values in the column.
        updated = self._sum + value
        if abs(self._sum) >= abs(value):
            self._correction += (self._sum - updated) + value
        else:
            self._correction += (value - updated) + self._sum
        self._sum = updated
        self.minimum = min(self.minimum, value)
        self.maximum = max(self.maximum, value)

    def result(self) -> Dict[str, Any]:
        return {
            "count": self.count,
            "sum": round(self.total, 4),
            "avg": round(self.total / self.count, 4),
            "min": self.minimum,
            "max": self.maximum,
        }


MAX_ZIP_XML_BYTES = 50 * 1024 * 1024


def _read_zip_xml_safe(zf: zipfile.ZipFile, member: str, parser: Any) -> Any:
    from lxml import etree

    info = zf.getinfo(member)
    if info.file_size > MAX_ZIP_XML_BYTES:
        fail("FILE_CORRUPTED", f"Archive member '{member}' exceeds 50 MiB decompressed limit.")
    with zf.open(info, "r") as stream:
        raw = stream.read(MAX_ZIP_XML_BYTES + 1)
    if len(raw) > MAX_ZIP_XML_BYTES:
        fail("FILE_CORRUPTED", f"Archive member '{member}' exceeds 50 MiB decompressed limit.")
    return etree.fromstring(raw, parser=parser)


def read_xlsx(path: str, req: Dict[str, Any]) -> Dict[str, Any]:
    require_py("lxml", "lxml")
    from lxml import etree

    safe_parser = etree.XMLParser(resolve_entities=False, no_network=True, huge_tree=False)
    try:
        zf = zipfile.ZipFile(path, "r")
    except Exception as exc:
        fail("FILE_CORRUPTED", f"Failed to open XLSX zip archive: {exc}")

    with zf:
        names = set(zf.namelist())
        if "xl/workbook.xml" not in names:
            fail("FILE_CORRUPTED", "Invalid XLSX: missing xl/workbook.xml")

        shared: List[str] = []
        if "xl/sharedStrings.xml" in names:
            ss_root = _read_zip_xml_safe(zf, "xl/sharedStrings.xml", safe_parser)
            for si in ss_root.findall(f"{{{S_NS}}}si"):
                shared.append("".join(t.text or "" for t in si.findall(f".//{{{S_NS}}}t")))

        wb_root = _read_zip_xml_safe(zf, "xl/workbook.xml", safe_parser)
        rels_map: Dict[str, str] = {}
        if "xl/_rels/workbook.xml.rels" in names:
            rels_root = _read_zip_xml_safe(zf, "xl/_rels/workbook.xml.rels", safe_parser)
            for rel in rels_root:
                rels_map[rel.get("Id", "")] = rel.get("Target", "")

        sheets_info: List[Dict[str, Any]] = []
        target_sheet = req.get("sheet")
        row_limit = min(500, max(1, int(req.get("limit", 100))))
        output_cells = 0

        chart_files = [n for n in names if n.startswith("xl/charts/") and n.endswith(".xml")]

        for sheet_el in wb_root.findall(f".//{{{S_NS}}}sheet"):
            name = sheet_el.get("name", "Sheet")
            rid = sheet_el.get(f"{{{R_NS}}}id", "")
            raw_target = rels_map.get(rid, "").lstrip("/")
            if not raw_target.startswith("xl/"):
                target = "xl/" + raw_target
            else:
                target = raw_target
            if target not in names:
                continue
            if target_sheet and name != target_sheet:
                continue

            s_root = _read_zip_xml_safe(zf, target, safe_parser)
            rows: List[List[Any]] = []
            formulas: List[Dict[str, Any]] = []
            numeric_cols: Dict[int, NumericStats] = {}
            row_count = 0

            for row_el in s_root.iterfind(f".//{{{S_NS}}}sheetData/{{{S_NS}}}row"):
                row_vals: List[Any] = []
                next_column = 0
                row_count += 1
                for c_el in row_el.findall(f"{{{S_NS}}}c"):
                    ref = c_el.get("r", "")
                    ci = _col_index(ref, next_column)
                    next_column = ci + 1
                    if row_count <= row_limit and len(row_vals) <= ci:
                        missing = ci + 1 - len(row_vals)
                        output_cells += missing
                        if output_cells > MAX_RESULT_BYTES // 2:
                            fail("FILE_TOO_LARGE", "Worksheet result exceeds 8 MiB. Request fewer rows.")
                        row_vals.extend([None] * missing)
                    c_type = c_el.get("t", "")
                    f_el = c_el.find(f"{{{S_NS}}}f")
                    v_el = c_el.find(f"{{{S_NS}}}v")
                    is_el = c_el.find(f"{{{S_NS}}}is")
                    val: Any = None
                    if c_type == "s" and v_el is not None and v_el.text is not None:
                        idx = int(v_el.text)
                        val = shared[idx] if 0 <= idx < len(shared) else v_el.text
                    elif c_type == "inlineStr" and is_el is not None:
                        val = "".join(t.text or "" for t in is_el.findall(f".//{{{S_NS}}}t"))
                    elif c_type == "str" and v_el is not None:
                        val = v_el.text or ""
                    elif c_type == "b" and v_el is not None:
                        val = v_el.text == "1"
                    elif v_el is not None and v_el.text is not None:
                        try:
                            num = float(v_el.text)
                            if not math.isfinite(num):
                                raise ValueError("non-finite number")
                            val = int(num) if num.is_integer() else num
                            if ci not in numeric_cols:
                                numeric_cols[ci] = NumericStats()
                            numeric_cols[ci].add(num)
                        except ValueError:
                            val = v_el.text
                    if f_el is not None and f_el.text:
                        formulas.append({"cell": ref, "formula": "=" + f_el.text, "cachedValue": val})
                    if row_count <= row_limit:
                        row_vals[ci] = val
                if row_count <= row_limit:
                    rows.append(row_vals)

            stats: Dict[str, Any] = {}
            headers = rows[0] if rows else []
            for ci, vals in numeric_cols.items():
                label = str(headers[ci]) if ci < len(headers) and headers[ci] is not None else _col_letters(ci)
                if math.isfinite(vals.total):
                    stats[label] = vals.result()

            sheets_info.append({
                "name": name,
                "rowCount": row_count,
                "rows": rows,
                "hasMore": row_count > row_limit,
                "formulas": formulas,
                "numericStats": stats,
            })

    return {
        "format": "xlsx",
        "sheetCount": len(sheets_info),
        "chartCount": len(chart_files),
        "sheets": sheets_info,
    }


def _xml_escape(text: str) -> str:
    return (
        text.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
    )


def generate_xlsx(out_path: str, spec: Dict[str, Any]) -> Dict[str, Any]:
    """Generate a standards-compliant OOXML .xlsx with formulas and optional embedded chart."""
    Path(out_path).parent.mkdir(parents=True, exist_ok=True)
    sheets = spec.get("sheets") or [{"name": "Data", "rows": spec.get("rows", [])}]
    chart_spec = spec.get("chart")
    has_chart = isinstance(chart_spec, dict)

    content_types = [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
        '<Default Extension="xml" ContentType="application/xml"/>',
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
    ]
    wb_sheets_xml: List[str] = []
    wb_rels_xml: List[str] = []
    sheet_payloads: List[Tuple[str, str]] = []

    for idx, sh in enumerate(sheets, start=1):
        name = str(sh.get("name", f"Sheet{idx}"))[:31]
        rows = sh.get("rows", [])
        wb_sheets_xml.append(f'<sheet name="{_xml_escape(name)}" sheetId="{idx}" r:id="rId{idx}"/>')
        wb_rels_xml.append(
            f'<Relationship Id="rId{idx}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet{idx}.xml"/>'
        )
        content_types.append(
            f'<Override PartName="/xl/worksheets/sheet{idx}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
        )

        row_xml_list: List[str] = []
        for r_idx, row in enumerate(rows, start=1):
            if r_idx > 1048576 or len(row) > 16384:
                fail("INVALID_INPUT", "The requested worksheet exceeds the XLSX grid.")
            cells_xml: List[str] = []
            for c_idx, val in enumerate(row):
                ref = f"{_col_letters(c_idx)}{r_idx}"
                if val is None:
                    continue
                if isinstance(val, str) and val.startswith("="):
                    formula = _xml_escape(val[1:])
                    cells_xml.append(f'<c r="{ref}"><f>{formula}</f></c>')
                elif isinstance(val, bool):
                    cells_xml.append(f'<c r="{ref}" t="b"><v>{1 if val else 0}</v></c>')
                elif isinstance(val, (int, float)):
                    cells_xml.append(f'<c r="{ref}"><v>{val}</v></c>')
                else:
                    cells_xml.append(f'<c r="{ref}" t="inlineStr"><is><t>{_xml_escape(str(val))}</t></is></c>')
            row_xml_list.append(f'<row r="{r_idx}">{"".join(cells_xml)}</row>')

        drawing_ref = '<drawing r:id="rId1"/>' if (has_chart and idx == 1) else ""
        sheet_xml = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
            'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
            f'<sheetData>{"".join(row_xml_list)}</sheetData>'
            f'{drawing_ref}'
            '</worksheet>'
        )
        sheet_payloads.append((f"xl/worksheets/sheet{idx}.xml", sheet_xml))

    if has_chart:
        content_types.append('<Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>')
        content_types.append('<Override PartName="/xl/charts/chart1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>')

    content_types.append("</Types>")

    root_rels = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
        '</Relationships>'
    )
    workbook_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        f'<sheets>{"".join(wb_sheets_xml)}</sheets>'
        '</workbook>'
    )
    workbook_rels = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        f'{"".join(wb_rels_xml)}'
        '</Relationships>'
    )

    with zipfile.ZipFile(out_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", "".join(content_types))
        zf.writestr("_rels/.rels", root_rels)
        zf.writestr("xl/workbook.xml", workbook_xml)
        zf.writestr("xl/_rels/workbook.xml.rels", workbook_rels)
        for path_in_zip, xml_body in sheet_payloads:
            zf.writestr(path_in_zip, xml_body)

        if has_chart:
            first_sheet_name = str(sheets[0].get("name", "Sheet1"))[:31]
            chart_title = _xml_escape(str(chart_spec.get("title", "Chart")))
            cat_range = _xml_escape(str(chart_spec.get("categoriesRange", f"{first_sheet_name}!$A$2:$A$4")))
            val_range = _xml_escape(str(chart_spec.get("valuesRange", f"{first_sheet_name}!$B$2:$B$4")))
            series_name = _xml_escape(str(chart_spec.get("seriesName", "Series 1")))

            sheet1_rels = (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/>'
                '</Relationships>'
            )
            drawing_xml = (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" '
                'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
                '<xdr:twoCellAnchor>'
                '<xdr:from><xdr:col>4</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>1</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>'
                '<xdr:to><xdr:col>11</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>15</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>'
                '<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="2" name="Chart 1"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>'
                '<xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>'
                '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">'
                '<c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" '
                'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rId1"/>'
                '</a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor></xdr:wsDr>'
            )
            drawing_rels = (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/>'
                '</Relationships>'
            )
            chart_xml = (
                '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" '
                'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
                '<c:chart>'
                f'<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>{chart_title}</a:t></a:r></a:p></c:rich></c:tx></c:title>'
                '<c:plotArea><c:layout/><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>'
                '<c:ser><c:idx val="0"/><c:order val="0"/>'
                f'<c:tx><c:v>{series_name}</c:v></c:tx>'
                f'<c:cat><c:strRef><c:f>{cat_range}</c:f></c:strRef></c:cat>'
                f'<c:val><c:numRef><c:f>{val_range}</c:f></c:numRef></c:val>'
                '</c:ser><c:axId val="1"/><c:axId val="2"/></c:barChart>'
                '<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:axPos val="b"/><c:crossAx val="2"/></c:catAx>'
                '<c:valAx><c:axId val="2"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:axPos val="l"/><c:crossAx val="1"/></c:valAx>'
                '</c:plotArea></c:chart></c:chartSpace>'
            )
            zf.writestr("xl/worksheets/_rels/sheet1.xml.rels", sheet1_rels)
            zf.writestr("xl/drawings/drawing1.xml", drawing_xml)
            zf.writestr("xl/drawings/_rels/drawing1.xml.rels", drawing_rels)
            zf.writestr("xl/charts/chart1.xml", chart_xml)

    return {"format": "xlsx", "path": out_path, "sizeBytes": os.path.getsize(out_path), "hasChart": has_chart}


# ---- PPTX --------------------------------------------------------------------

def read_pptx(path: str, req: Dict[str, Any]) -> Dict[str, Any]:
    require_py("pptx", "python-pptx")
    from pptx import Presentation

    try:
        prs = Presentation(path)
    except Exception as exc:
        fail("FILE_CORRUPTED", f"Failed to open PPTX: {exc}")

    slides: List[Dict[str, Any]] = []
    for idx, slide in enumerate(prs.slides, start=1):
        texts: List[str] = []
        tables: List[List[List[str]]] = []
        for shape in slide.shapes:
            if shape.has_text_frame:
                t = shape.text_frame.text.strip()
                if t:
                    texts.append(t)
            if shape.has_table:
                tables.append([[cell.text.strip() for cell in row.cells] for row in shape.table.rows])
        notes = ""
        if slide.has_notes_slide and slide.notes_slide.notes_text_frame:
            notes = slide.notes_slide.notes_text_frame.text.strip()
        slides.append({"slide": idx, "texts": texts, "tables": tables, "notes": notes})

    return {"format": "pptx", "slideCount": len(slides), "slides": slides}


def generate_pptx(out_path: str, spec: Dict[str, Any]) -> Dict[str, Any]:
    require_py("pptx", "python-pptx")
    from pptx import Presentation

    Path(out_path).parent.mkdir(parents=True, exist_ok=True)
    prs = Presentation()
    for slide_spec in spec.get("slides", []):
        layout = prs.slide_layouts[1] if len(prs.slide_layouts) > 1 else prs.slide_layouts[0]
        slide = prs.slides.add_slide(layout)
        if slide.shapes.title and slide_spec.get("title"):
            slide.shapes.title.text = str(slide_spec["title"])
        bullets = slide_spec.get("bullets", [])
        if bullets and len(slide.placeholders) > 1:
            tf = slide.placeholders[1].text_frame
            tf.clear()
            for i, bullet in enumerate(bullets):
                p = tf.paragraphs[0] if i == 0 else tf.add_paragraph()
                p.text = str(bullet)
        if slide_spec.get("notes"):
            slide.notes_slide.notes_text_frame.text = str(slide_spec["notes"])
    prs.save(out_path)
    return {"format": "pptx", "path": out_path, "sizeBytes": os.path.getsize(out_path), "slideCount": len(prs.slides)}


def edit_pptx(src_path: str, out_path: str, spec: Dict[str, Any]) -> Dict[str, Any]:
    require_py("pptx", "python-pptx")
    from pptx import Presentation

    try:
        prs = Presentation(src_path)
    except Exception as exc:
        fail("FILE_CORRUPTED", f"Failed to open source PPTX: {exc}")

    for slide_spec in spec.get("appendSlides", []):
        layout = prs.slide_layouts[1] if len(prs.slide_layouts) > 1 else prs.slide_layouts[0]
        slide = prs.slides.add_slide(layout)
        if slide.shapes.title and slide_spec.get("title"):
            slide.shapes.title.text = str(slide_spec["title"])
        bullets = slide_spec.get("bullets", [])
        if bullets and len(slide.placeholders) > 1:
            tf = slide.placeholders[1].text_frame
            tf.clear()
            for i, bullet in enumerate(bullets):
                p = tf.paragraphs[0] if i == 0 else tf.add_paragraph()
                p.text = str(bullet)

    Path(out_path).parent.mkdir(parents=True, exist_ok=True)
    prs.save(out_path)
    return {"format": "pptx", "path": out_path, "sizeBytes": os.path.getsize(out_path), "slideCount": len(prs.slides)}


# ---- Images, CSV, JSON, Markdown, LaTeX --------------------------------------

def read_image_meta(path: str) -> Dict[str, Any]:
    require_py("PIL", "Pillow")
    from PIL import Image

    try:
        with Image.open(path) as img:
            img.verify()
        with Image.open(path) as img:
            return {
                "format": "image",
                "imageFormat": img.format,
                "mode": img.mode,
                "width": img.width,
                "height": img.height,
                "sizeBytes": os.path.getsize(path),
            }
    except Exception as exc:
        fail("FILE_CORRUPTED", f"Invalid or corrupted image file: {exc}")


def process_image(src_path: str, out_path: str, spec: Dict[str, Any]) -> Dict[str, Any]:
    require_py("PIL", "Pillow")
    from PIL import Image

    try:
        with Image.open(src_path) as img:
            out = img.copy()
            width = spec.get("width")
            height = spec.get("height")
            if width and height:
                out = out.resize((int(width), int(height)))
            if spec.get("grayscale"):
                out = out.convert("L")
            Path(out_path).parent.mkdir(parents=True, exist_ok=True)
            out.save(out_path)
            return {
                "format": "image",
                "path": out_path,
                "width": out.width,
                "height": out.height,
                "sizeBytes": os.path.getsize(out_path),
            }
    except Exception as exc:
        fail("FILE_CORRUPTED", f"Image processing failed: {exc}")


def read_csv(path: str, req: Dict[str, Any]) -> Dict[str, Any]:
    delimiter = "\t" if Path(path).suffix.lower() == ".tsv" else ","
    offset = max(0, int(req.get("offset", 0)))
    limit = min(500, max(1, int(req.get("limit", 100))))
    rows: List[List[str]] = []
    numeric_cols: Dict[int, NumericStats] = {}
    row_count = 0
    try:
        with open(path, "r", encoding="utf-8-sig", newline="") as f:
            reader = csv.reader(f, delimiter=delimiter)
            headers = next(reader, [])
            for row in reader:
                if offset <= row_count < offset + limit:
                    rows.append(row)
                row_count += 1
                for i, cell in enumerate(row):
                    try:
                        value = float(cell)
                    except ValueError:
                        continue
                    if not math.isfinite(value):
                        continue
                    if i not in numeric_cols:
                        numeric_cols[i] = NumericStats()
                    numeric_cols[i].add(value)
    except Exception as exc:
        fail("FILE_CORRUPTED", f"Failed to read CSV: {exc}")
    stats = {}
    for i, vals in numeric_cols.items():
        if vals.count == row_count and math.isfinite(vals.total):
            name = headers[i] if i < len(headers) else f"col_{i}"
            stats[name] = vals.result()
    return {
        "format": "csv",
        "headers": headers,
        "rowCount": row_count,
        "offset": offset,
        "limit": limit,
        "hasMore": offset + limit < row_count,
        "rows": rows,
        "numericStats": stats,
    }


def read_json_file(path: str, req: Dict[str, Any]) -> Dict[str, Any]:
    try:
        with open(path, "r", encoding="utf-8") as f:
            parsed = json.load(f)
    except Exception as exc:
        fail("FILE_CORRUPTED", f"Invalid JSON file: {exc}")

    summary: Dict[str, Any] = {"format": "json", "rootType": type(parsed).__name__}
    if isinstance(parsed, dict):
        keys = list(parsed.keys())
        summary["keyCount"] = len(keys)
        summary["keys"] = keys[:100]
        summary["preview"] = json.dumps(parsed, ensure_ascii=False, indent=2)[:20000]
    elif isinstance(parsed, list):
        offset = max(0, int(req.get("offset", 0)))
        limit = min(200, max(1, int(req.get("limit", 50))))
        summary["itemCount"] = len(parsed)
        summary["offset"] = offset
        summary["limit"] = limit
        summary["hasMore"] = offset + limit < len(parsed)
        summary["items"] = parsed[offset:offset + limit]
    else:
        summary["value"] = parsed
    return summary


def read_text_chunked(path: str, fmt: str, req: Dict[str, Any]) -> Dict[str, Any]:
    offset = max(0, int(req.get("offset", 0)))
    limit = min(2000, max(1, int(req.get("limit", 300))))
    chunk: List[str] = []
    remaining = 50000
    line_count = 0
    try:
        with open(path, "r", encoding="utf-8") as f:
            for raw in f:
                for line in raw.splitlines():
                    if offset <= line_count < offset + limit and remaining > 0:
                        part = (("\n" if chunk else "") + line[:remaining])[:remaining]
                        chunk.append(part)
                        remaining -= len(part)
                    line_count += 1
    except Exception as exc:
        fail("FILE_CORRUPTED", f"Failed to decode UTF-8 text: {exc}")
    return {
        "format": fmt,
        "lineCount": line_count,
        "offset": offset,
        "limit": limit,
        "hasMore": offset + limit < line_count,
        "text": "".join(chunk),
    }


def convert_markdown(src_path: str, out_path: str) -> Dict[str, Any]:
    pandoc = require_cmd("pandoc")
    Path(out_path).parent.mkdir(parents=True, exist_ok=True)
    proc = subprocess.run(
        [pandoc, src_path, "-o", out_path],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60,
    )
    if proc.returncode != 0:
        fail("CONVERSION_FAILED", f"pandoc conversion failed: {proc.stderr.decode('utf-8', errors='replace')[:500]}")
    return {"format": detect_format(out_path), "path": out_path, "sizeBytes": os.path.getsize(out_path)}


def render_preview(path: str, out_dir: str, max_pages: int = 5) -> Dict[str, Any]:
    fmt = detect_format(path)
    # The manager creates the private directory before dispatch. A session
    # deletion during startup must not cause the worker to recreate it.
    if not Path(out_dir).is_dir() or Path(out_dir).is_symlink():
        fail("PATH_FORBIDDEN", "The preview directory is no longer available.")

    if fmt == "image":
        meta = read_image_meta(path)
        dst = os.path.join(out_dir, "page-1" + Path(path).suffix.lower())
        shutil.copy2(path, dst)
        return {"format": fmt, "previewPages": [dst], "pdfPath": None, "meta": meta}

    pdf_path = path
    if fmt in ("docx", "xlsx", "pptx"):
        soffice = require_cmd("soffice")
        with tempfile.TemporaryDirectory() as profile_dir:
            proc = subprocess.run(
                [
                    soffice,
                    "--headless",
                    f"-env:UserInstallation={Path(profile_dir).resolve().as_uri()}",
                    "--convert-to", "pdf",
                    "--outdir", out_dir,
                    path,
                ],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=90,
            )
            if proc.returncode != 0:
                fail("PREVIEW_FAILED", f"LibreOffice render failed: {proc.stderr.decode('utf-8', errors='replace')[:500]}")
        candidate = os.path.join(out_dir, Path(path).stem + ".pdf")
        if not os.path.isfile(candidate):
            fail("PREVIEW_FAILED", "LibreOffice did not produce a PDF preview.")
        pdf_path = candidate
    elif fmt != "pdf":
        return {"format": fmt, "previewPages": [], "pdfPath": None}

    pdftoppm = require_cmd("pdftoppm")
    prefix = os.path.join(out_dir, "page")
    proc = subprocess.run(
        [pdftoppm, "-png", "-f", "1", "-l", str(max_pages), "-r", "130", pdf_path, prefix],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60,
    )
    if proc.returncode != 0:
        fail("PREVIEW_FAILED", f"pdftoppm render failed: {proc.stderr.decode('utf-8', errors='replace')[:500]}")
    pages = sorted(str(p) for p in Path(out_dir).glob("page*.png"))
    return {"format": fmt, "previewPages": pages, "pdfPath": pdf_path if os.path.isfile(pdf_path) else None}


def compile_latex(tex_path: str, out_dir: str, engine: str = "pdflatex") -> Dict[str, Any]:
    binary = require_cmd("xelatex" if engine == "xelatex" else "pdflatex")
    Path(out_dir).mkdir(parents=True, exist_ok=True)
    latex_env = dict(os.environ)
    latex_env["openin_any"] = "p"
    latex_env["openout_any"] = "p"
    tex_file = Path(tex_path)
    proc = subprocess.run(
        [
            binary,
            "-no-shell-escape",
            "-interaction=nonstopmode",
            "-halt-on-error",
            f"-output-directory={out_dir}",
            tex_file.name,
        ],
        cwd=str(tex_file.parent),
        env=latex_env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=90,
    )
    stdout_text = proc.stdout.decode("utf-8", errors="replace")
    stderr_text = proc.stderr.decode("utf-8", errors="replace")
    pdf_path = os.path.join(out_dir, Path(tex_path).stem + ".pdf")
    if proc.returncode != 0 or not os.path.isfile(pdf_path):
        fail("LATEX_COMPILE_FAILED", "LaTeX compilation failed.", {
            "exitCode": proc.returncode,
            "logTail": (stdout_text + "\n" + stderr_text)[-2000:],
        })
    warnings = [line for line in stdout_text.splitlines() if "Warning" in line][:20]
    return {
        "format": "pdf",
        "pdfPath": pdf_path,
        "sizeBytes": os.path.getsize(pdf_path),
        "warnings": warnings,
        "logTail": stdout_text[-1000:],
    }


def main() -> None:
    try:
        req = json.loads(sys.stdin.read() or "{}")
    except Exception as exc:
        fail("INVALID_REQUEST", f"Malformed JSON request: {exc}")

    op = req.get("op")
    if op == "probe":
        succeed(probe_dependencies())

    if op == "inspect":
        path = req.get("path", "")
        if not os.path.isfile(path):
            fail("FILE_NOT_FOUND", f"File does not exist: {path}")
        fmt = req.get("format") or detect_format(path)
        size = os.path.getsize(path)
        if fmt == "pdf":
            doc = open_pdf_fitz(path)
            info = {"format": "pdf", "sizeBytes": size, "pageCount": len(doc)}
            doc.close()
            succeed(info)
        elif fmt == "docx":
            data = read_docx(path, {"offset": 0, "limit": 5})
            succeed({"format": "docx", "sizeBytes": size, "paragraphCount": data["paragraphCount"], "tableCount": len(data["tables"]), "revisionCount": len(data["revisions"])})
        elif fmt == "xlsx":
            data = read_xlsx(path, {"limit": 5})
            succeed({"format": "xlsx", "sizeBytes": size, "sheetCount": data["sheetCount"], "chartCount": data["chartCount"], "sheets": [s["name"] for s in data["sheets"]]})
        elif fmt == "pptx":
            data = read_pptx(path, {})
            succeed({"format": "pptx", "sizeBytes": size, "slideCount": data["slideCount"]})
        elif fmt == "image":
            succeed(read_image_meta(path))
        elif fmt == "csv":
            data = read_csv(path, {"limit": 5})
            succeed({"format": "csv", "sizeBytes": size, "headers": data["headers"], "rowCount": data["rowCount"]})
        elif fmt == "json":
            data = read_json_file(path, {"limit": 5})
            succeed({"format": "json", "sizeBytes": size, "rootType": data["rootType"], "keyCount": data.get("keyCount"), "itemCount": data.get("itemCount")})
        else:
            data = read_text_chunked(path, fmt, {"offset": 0, "limit": 5})
            succeed({"format": fmt, "sizeBytes": size, "lineCount": data["lineCount"]})

    if op == "read":
        path = req.get("path", "")
        if not os.path.isfile(path):
            fail("FILE_NOT_FOUND", f"File does not exist: {path}")
        fmt = req.get("format") or detect_format(path)
        if fmt == "pdf":
            succeed(read_pdf(path, req))
        elif fmt == "docx":
            succeed(read_docx(path, req))
        elif fmt == "xlsx":
            succeed(read_xlsx(path, req))
        elif fmt == "pptx":
            succeed(read_pptx(path, req))
        elif fmt == "image":
            succeed(read_image_meta(path))
        elif fmt == "csv":
            succeed(read_csv(path, req))
        elif fmt == "json":
            succeed(read_json_file(path, req))
        elif fmt in ("markdown", "latex", "text"):
            succeed(read_text_chunked(path, fmt, req))
        else:
            fail("UNSUPPORTED_FORMAT", f"Unsupported file format for reading: {fmt}")

    if op == "generate":
        fmt = req.get("format", "")
        out_path = req.get("outputPath", "")
        spec = req.get("spec") or {}
        if fmt == "pdf":
            succeed(generate_pdf(out_path, spec))
        elif fmt == "docx":
            succeed(generate_docx(out_path, spec))
        elif fmt == "xlsx":
            succeed(generate_xlsx(out_path, spec))
        elif fmt == "pptx":
            succeed(generate_pptx(out_path, spec))
        elif fmt == "markdown_convert":
            succeed(convert_markdown(req.get("sourcePath", ""), out_path))
        elif fmt == "image_process":
            succeed(process_image(req.get("sourcePath", ""), out_path, spec))
        else:
            fail("UNSUPPORTED_FORMAT", f"Unsupported generation format: {fmt}")

    if op == "edit":
        fmt = req.get("format", "")
        src_path = req.get("sourcePath", "")
        out_path = req.get("outputPath", src_path)
        spec = req.get("spec") or {}
        if fmt == "docx":
            succeed(edit_docx(src_path, out_path, spec))
        elif fmt == "pptx":
            succeed(edit_pptx(src_path, out_path, spec))
        else:
            fail("UNSUPPORTED_FORMAT", f"Unsupported edit format: {fmt}")

    if op == "render_preview":
        succeed(render_preview(req.get("path", ""), req.get("outDir", ""), int(req.get("maxPages", 5))))

    if op == "compile_latex":
        succeed(compile_latex(req.get("texPath", ""), req.get("outDir", ""), str(req.get("engine", "pdflatex"))))

    fail("INVALID_OPERATION", f"Unknown operation: {op}")


if __name__ == "__main__":
    # Reserve the original pipe for one JSON response. Some PDF libraries
    # write diagnostics directly to fd 1. The parent drains and discards stderr.
    with os.fdopen(os.dup(sys.stdout.fileno()), "wb") as REPLY:
        os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
        main()
