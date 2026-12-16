#!/usr/bin/env python3
"""dsh-wfxm PDF 文本 / 表格抽取（Slice S-AB）+ 扫描件渲染（Slice S-AC）。

协议：从 stdin 读一个 JSON，向 stdout 写一个 JSON；任何异常都转成
`{"ok":false,...}`，栈只留在 stderr（或干脆吞掉），不污染 stdout。

只读 PDF 本身：打开 PDF、取文本与表格，不改 PDF、不联网。
扫描件（页面上只有图）没有文本层：这类页用 `pypdfium2` 渲染成 PNG 写进
`imageDir`（由 Node 建好的临时目录），把路径回给 Node，由上层调视觉模型做 OCR。
本脚本不做 OCR、不调任何模型。

输入：
  {"path":"/abs/file.pdf","mode":"both","maxPages":20,"maxRows":100,
   "ocr":"auto","maxOcrPages":3,"imageDir":"/abs/tmp"}

输出：
  {"ok":true,"pages":1,"tables":[{"page":1,"rows":[["Name","Amount"]]}],
   "text":"...","truncated":false,
   "ocrPages":[{"page":1,"path":"/abs/tmp/page-1.png"}],"ocrSkipped":0,
   "ocrAvailable":true}
"""

from __future__ import annotations

import json
import os
import sys

DEFAULT_MODE = "both"
MODES = ("both", "tables", "text")
DEFAULT_MAX_PAGES = 20
MAX_PAGES_CAP = 50
DEFAULT_MAX_ROWS = 100
MAX_ROWS_CAP = 500
MAX_CELL_CHARS = 500
MAX_TEXT_CHARS = 6000
# Slice S-AC：扫描件渲染。上限压得低是因为每页要多一次视觉模型调用（要花钱）。
DEFAULT_OCR_MODE = "auto"
OCR_MODES = ("auto", "off")
DEFAULT_MAX_OCR_PAGES = 3
MAX_OCR_PAGES_CAP = 10
OCR_RENDER_SCALE = 2


def emit(payload: dict) -> None:
    """唯一出口：一行 JSON 到 stdout，其余一概不打印。"""
    sys.stdout.write(json.dumps(payload, ensure_ascii=False))
    sys.stdout.flush()


def fail(code: str, message: str) -> dict:
    return {"ok": False, "code": code, "message": message}


def read_int(value: object, fallback: int, low: int, high: int) -> int:
    """整数夹取；非整数或越界就回落默认值（Node 侧已先做过校验）。"""
    if isinstance(value, bool) or not isinstance(value, int):
        return fallback
    if value < low or value > high:
        return fallback
    return value


def clean_cell(value: object) -> str:
    """单元格规整：None → 空串，去首尾空白，长文本截断到 500 字。"""
    if value is None:
        return ""
    text = str(value).strip()
    return text[:MAX_CELL_CHARS]


def clean_rows(table: object) -> list[list[str]]:
    """去掉全空行，其余按单元格规整。"""
    rows: list[list[str]] = []
    if not isinstance(table, list):
        return rows
    for raw in table:
        if not isinstance(raw, list):
            continue
        cells = [clean_cell(cell) for cell in raw]
        if all(cell == "" for cell in cells):
            continue
        rows.append(cells)
    return rows


def extract(payload: dict) -> dict:
    path = payload.get("path")
    if not isinstance(path, str) or path.strip() == "":
        return fail("input", "缺少 path")

    mode = payload.get("mode")
    if mode not in MODES:
        mode = DEFAULT_MODE
    max_pages = read_int(payload.get("maxPages"), DEFAULT_MAX_PAGES, 1, MAX_PAGES_CAP)
    max_rows = read_int(payload.get("maxRows"), DEFAULT_MAX_ROWS, 1, MAX_ROWS_CAP)
    ocr_mode = payload.get("ocr")
    if ocr_mode not in OCR_MODES:
        ocr_mode = DEFAULT_OCR_MODE
    max_ocr_pages = read_int(payload.get("maxOcrPages"), DEFAULT_MAX_OCR_PAGES, 1, MAX_OCR_PAGES_CAP)
    # 图片只能写到 Node 给的绝对目录里；目录不合法就当渲染不可用，不失败。
    image_dir = payload.get("imageDir")
    if not isinstance(image_dir, str) or not os.path.isabs(image_dir):
        image_dir = None

    ocr_pages: list[dict] = []
    ocr_skipped = 0
    ocr_available = False
    pdfium = None
    pdfium_doc = None
    if ocr_mode != "off" and image_dir is not None:
        try:
            import pypdfium2  # noqa: PLC0415 —— 缺库时降级，不影响文本/表格抽取

            pdfium = pypdfium2
            ocr_available = True
        except Exception:
            ocr_available = False

    try:
        import pdfplumber  # noqa: PLC0415 —— 缺库时给可读的 dependency 错误
    except Exception:
        return fail("dependency", "需要 python3 pdfplumber")

    try:
        pdf = pdfplumber.open(path)
    except Exception as error:  # 加密 / 损坏 / 不是 PDF
        return fail("pdf", f"无法打开 PDF：{error}")

    tables: list[dict] = []
    rows_total = 0
    text = ""
    truncated = False
    scanned = 0

    try:
        total = len(pdf.pages)
        target = min(total, max_pages)
        # 页数被上限截掉同样算截断：剩下的页既没抽表也没取正文。
        if total > max_pages:
            truncated = True

        for index in range(target):
            page = pdf.pages[index]
            scanned = index + 1
            page_tables = 0
            if mode in ("both", "tables"):
                for table in page.extract_tables() or []:
                    rows = clean_rows(table)
                    if not rows:
                        continue
                    room = max_rows - rows_total
                    if room <= 0:
                        truncated = True
                        continue
                    if len(rows) > room:
                        rows = rows[:room]
                        truncated = True
                    tables.append({"page": index + 1, "rows": rows})
                    page_tables += 1
                    rows_total += len(rows)
                    if rows_total >= max_rows:
                        truncated = True
            page_text = ""
            if mode in ("both", "text"):
                page_text = (page.extract_text() or "").strip()
                if page_text != "":
                    text = page_text if text == "" else f"{text}\n\n{page_text}"
                    if len(text) > MAX_TEXT_CHARS:
                        text = text[:MAX_TEXT_CHARS]
                        truncated = True
                        break
            # 扫描件判定：该页既没正文也没表格 → 交给上层用视觉模型读图。
            # `mode=tables` 时压根没测文本层，不能据此判成图片页，直接跳过。
            if ocr_mode == "off" or mode == "tables":
                continue
            if page_text != "" or page_tables > 0:
                continue
            if len(ocr_pages) >= max_ocr_pages or pdfium is None or image_dir is None:
                ocr_skipped += 1
                continue
            try:
                if pdfium_doc is None:
                    pdfium_doc = pdfium.PdfDocument(path)
                image = pdfium_doc[index].render(scale=OCR_RENDER_SCALE).to_pil()
                png_path = os.path.join(image_dir, f"page-{scanned}.png")
                image.save(png_path, format="PNG")
                ocr_pages.append({"page": scanned, "path": png_path})
            except Exception:  # 渲染失败只是这页没图可读，不影响其它页与已抽内容
                ocr_skipped += 1
    except Exception as error:  # 解析中途坏页：已抽到的部分照实返回
        return fail("pdf", f"解析 PDF 失败：{error}")
    finally:
        try:
            pdf.close()
        except Exception:
            pass
        if pdfium_doc is not None:
            try:
                pdfium_doc.close()
            except Exception:
                pass

    return {
        "ok": True,
        "pages": scanned,
        "tables": tables,
        "text": text,
        "truncated": truncated,
        "ocrPages": ocr_pages,
        "ocrSkipped": ocr_skipped,
        "ocrAvailable": ocr_available,
    }


def main() -> int:
    try:
        raw = sys.stdin.read()
    except Exception:
        emit(fail("input", "读取 stdin 失败"))
        return 0

    try:
        payload = json.loads(raw) if raw.strip() != "" else {}
    except Exception:
        emit(fail("input", "stdin 不是 JSON"))
        return 0
    if not isinstance(payload, dict):
        emit(fail("input", "stdin 不是 JSON 对象"))
        return 0

    try:
        emit(extract(payload))
    except Exception as error:  # 兜底：任何未预期异常也必须是 JSON
        emit(fail("unknown", f"抽取失败：{error}"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
