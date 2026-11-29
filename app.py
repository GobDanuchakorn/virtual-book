"""FlippingBook-style Virtual Book Web Application (Flask + PyMuPDF + Pillow)."""

from __future__ import annotations

import io
import json
import os
import re
import shutil
import threading
import uuid
import zipfile
from datetime import datetime, timezone
from pathlib import Path

import fitz  # PyMuPDF
from flask import Flask, jsonify, render_template, request, send_file, send_from_directory
from PIL import Image, ImageOps

BASE_DIR = Path(__file__).resolve().parent
DEMO_BOOK_SRC = BASE_DIR / "data" / "books" / "demo-wellness-guide"


def seed_demo_book(books_dir: Path) -> None:
    """Copy the committed demo book into books_dir if it is missing."""
    dst = books_dir / DEMO_BOOK_SRC.name
    if not dst.exists() and DEMO_BOOK_SRC.exists():
        shutil.copytree(DEMO_BOOK_SRC, dst)
DATA_DIR = BASE_DIR / "data"
BOOKS_DIR = DATA_DIR / "books"

ALLOWED_IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif"}
MAX_UPLOAD_MB = 100
MAX_PDF_PAGES = 120
MAX_UPLOAD_IMAGES = 120
Image.MAX_IMAGE_PIXELS = 25_000_000


def _natural_sort_key(name: str) -> list[int | str]:
    """Sort filenames naturally (e.g. page2.png before page10.png)."""
    return [int(part) if part.isdigit() else part.lower() for part in re.split(r"(\d+)", name)]


def _safe_book_id(raw_id: str) -> str | None:
    """Validate book_id to prevent directory traversal."""
    if not raw_id or not re.fullmatch(r"[a-zA-Z0-9_-]{1,80}", raw_id):
        return None
    return raw_id


def _load_json(path: Path, default):
    if not path.exists():
        return default
    return json.loads(path.read_text(encoding="utf-8"))


def _save_json(path: Path, data) -> None:
    tmp_path = path.with_suffix(f".{uuid.uuid4().hex[:8]}.tmp")
    tmp_path.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp_path, path)


def _write_audit_log(audit_path: Path, action: str, book_id: str, actor: str = "system", **extra) -> None:
    try:
        entry = {
            "ts": datetime.now(timezone.utc).isoformat(),
            "action": action,
            "book_id": book_id,
            "actor": actor,
            "ip": request.remote_addr if request else None,
            **extra,
        }
        with audit_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(entry, ensure_ascii=False) + "\n")
    except Exception:
        pass


def _book_payload(book_dir: Path) -> dict | None:
    meta_path = book_dir / "meta.json"
    if not meta_path.exists():
        return None
    meta = _load_json(meta_path, {})
    book_id = meta.get("id", book_dir.name)
    page_count = int(meta.get("page_count", 0))
    pages = [
        {
            "page": i,
            "image_url": f"/api/books/{book_id}/pages/{i}",
            "thumb_url": f"/api/books/{book_id}/thumbs/{i}",
        }
        for i in range(1, page_count + 1)
    ]
    return {
        **meta,
        "pages": pages,
        "download_url": f"/api/books/{book_id}/download",
    }


def create_app(books_dir: Path | None = None) -> Flask:
    """Create and configure the Flask application."""
    app = Flask(
        __name__,
        template_folder=str(BASE_DIR / "templates"),
        static_folder=str(BASE_DIR / "static"),
    )
    app.config["MAX_CONTENT_LENGTH"] = MAX_UPLOAD_MB * 1024 * 1024

    target_books_dir = books_dir or BOOKS_DIR
    target_books_dir.mkdir(parents=True, exist_ok=True)
    seed_demo_book(target_books_dir)

    # Isolated co-reading presence: { (book_id, room_id): { reader: { page, updated_at, ts } } }
    co_reading_sessions: dict[tuple[str, str], dict[str, dict]] = {}
    sessions_lock = threading.Lock()
    audit_log_path = target_books_dir.parent / "audit.log"

    @app.after_request
    def apply_security_headers(resp):
        resp.headers.setdefault("X-Content-Type-Options", "nosniff")
        resp.headers.setdefault("X-Frame-Options", "SAMEORIGIN")
        resp.headers.setdefault("Referrer-Policy", "no-referrer")
        resp.headers.setdefault(
            "Content-Security-Policy",
            "default-src 'self'; "
            "script-src 'self' https://cdnjs.cloudflare.com; "
            "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
            "font-src 'self' https://fonts.gstatic.com; "
            "img-src 'self' data: blob:; "
            "media-src 'self' blob:; "
            "connect-src 'self';",
        )
        return resp

    @app.get("/")
    def index():
        return render_template("index.html")

    @app.get("/api/books")
    def list_books():
        items = []
        for entry in sorted(target_books_dir.iterdir()):
            if not entry.is_dir():
                continue
            meta_path = entry / "meta.json"
            if meta_path.exists():
                items.append(_load_json(meta_path, {}))
        items.sort(key=lambda b: b.get("created_at", ""), reverse=True)
        return jsonify({"books": items})

    @app.get("/api/books/<raw_id>")
    def get_book(raw_id: str):
        book_id = _safe_book_id(raw_id)
        if not book_id:
            return jsonify({"error": "Invalid book ID"}), 400
        payload = _book_payload(target_books_dir / book_id)
        if not payload:
            return jsonify({"error": "Book not found"}), 404
        return jsonify(payload)

    @app.get("/api/books/<raw_id>/pages/<int:page_num>")
    def get_page_image(raw_id: str, page_num: int):
        book_id = _safe_book_id(raw_id)
        if not book_id or page_num < 1:
            return jsonify({"error": "Invalid request"}), 400
        pages_dir = target_books_dir / book_id / "pages"
        filename = f"page_{page_num:03d}.webp"
        if not (pages_dir / filename).exists():
            return jsonify({"error": "Page not found"}), 404
        resp = send_from_directory(pages_dir, filename)
        if book_id != "demo-wellness-guide":
            resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
        return resp

    @app.get("/api/books/<raw_id>/thumbs/<int:page_num>")
    def get_thumb_image(raw_id: str, page_num: int):
        book_id = _safe_book_id(raw_id)
        if not book_id or page_num < 1:
            return jsonify({"error": "Invalid request"}), 400
        thumbs_dir = target_books_dir / book_id / "thumbs"
        filename = f"thumb_{page_num:03d}.webp"
        if not (thumbs_dir / filename).exists():
            return jsonify({"error": "Thumbnail not found"}), 404
        resp = send_from_directory(thumbs_dir, filename)
        if book_id != "demo-wellness-guide":
            resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
        return resp

    @app.post("/api/books/upload-pdf")
    def upload_pdf():
        if "file" not in request.files:
            return jsonify({"error": "No PDF file provided"}), 400
        file = request.files["file"]
        if not file or not file.filename:
            return jsonify({"error": "Empty filename"}), 400
        if not file.filename.lower().endswith(".pdf"):
            return jsonify({"error": "Only .pdf files are supported here"}), 400

        title = (request.form.get("title") or "").strip() or Path(file.filename).stem
        book_id = f"book-{uuid.uuid4().hex[:10]}"
        book_dir = target_books_dir / book_id
        pages_dir = book_dir / "pages"
        thumbs_dir = book_dir / "thumbs"
        pages_dir.mkdir(parents=True, exist_ok=True)
        thumbs_dir.mkdir(parents=True, exist_ok=True)

        pdf_path = book_dir / "source.pdf"
        file.save(pdf_path)

        try:
            doc = fitz.open(pdf_path)
        except Exception as exc:
            shutil.rmtree(book_dir, ignore_errors=True)
            return jsonify({"error": f"Failed to read PDF: {exc}"}), 400

        if doc.page_count == 0:
            doc.close()
            shutil.rmtree(book_dir, ignore_errors=True)
            return jsonify({"error": "PDF has no pages"}), 400
        if doc.page_count > MAX_PDF_PAGES:
            doc.close()
            shutil.rmtree(book_dir, ignore_errors=True)
            return jsonify({"error": f"PDF exceeds maximum allowed {MAX_PDF_PAGES} pages"}), 400

        text_records = []
        try:
            for idx, page in enumerate(doc, start=1):
                # Render at ~2x resolution for crisp zoom without huge files
                zoom = min(2.2, 1800.0 / max(page.rect.width, 1.0))
                mat = fitz.Matrix(zoom, zoom)
                pix = page.get_pixmap(matrix=mat, alpha=False)
                img = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)

                img.save(pages_dir / f"page_{idx:03d}.webp", "WEBP", quality=88)

                thumb = img.copy()
                thumb.thumbnail((260, 360), Image.Resampling.LANCZOS)
                thumb.save(thumbs_dir / f"thumb_{idx:03d}.webp", "WEBP", quality=80)

                extracted = " ".join((page.get_text("text") or "").split())
                text_records.append({"page": idx, "text": extracted})
        finally:
            page_count = doc.page_count
            doc.close()

        meta = {
            "id": book_id,
            "title": title,
            "page_count": page_count,
            "source_type": "pdf",
            "original_filename": Path(file.filename).name,
            "created_at": datetime.now(timezone.utc).isoformat(),
        }
        _save_json(book_dir / "meta.json", meta)
        _save_json(book_dir / "text.json", text_records)
        _write_audit_log(audit_log_path, "upload_pdf", book_id, pages=page_count)

        return jsonify(_book_payload(book_dir)), 201

    @app.post("/api/books/upload-images")
    def upload_images():
        files = request.files.getlist("files")
        valid_files = [
            f for f in files if f and f.filename and Path(f.filename).suffix.lower() in ALLOWED_IMAGE_EXTS
        ]
        if not valid_files:
            return jsonify({"error": "No valid image files provided (PNG, JPG, WebP)"}), 400
        if len(valid_files) > MAX_UPLOAD_IMAGES:
            return jsonify({"error": f"Maximum {MAX_UPLOAD_IMAGES} images per upload"}), 400

        valid_files.sort(key=lambda f: _natural_sort_key(Path(f.filename).name))
        title = (request.form.get("title") or "").strip() or "Uploaded Image Book"
        book_id = f"book-{uuid.uuid4().hex[:10]}"
        book_dir = target_books_dir / book_id
        pages_dir = book_dir / "pages"
        thumbs_dir = book_dir / "thumbs"
        pages_dir.mkdir(parents=True, exist_ok=True)
        thumbs_dir.mkdir(parents=True, exist_ok=True)

        text_records = []
        try:
            for idx, f in enumerate(valid_files, start=1):
                img = Image.open(f.stream)
                img = ImageOps.exif_transpose(img).convert("RGB")
                if img.width > 2000:
                    ratio = 2000.0 / img.width
                    img = img.resize((2000, int(img.height * ratio)), Image.Resampling.LANCZOS)

                img.save(pages_dir / f"page_{idx:03d}.webp", "WEBP", quality=88)

                thumb = img.copy()
                thumb.thumbnail((260, 360), Image.Resampling.LANCZOS)
                thumb.save(thumbs_dir / f"thumb_{idx:03d}.webp", "WEBP", quality=80)

                text_records.append({"page": idx, "text": Path(f.filename).stem})
        except Exception as exc:
            shutil.rmtree(book_dir, ignore_errors=True)
            return jsonify({"error": f"Failed to process images: {exc}"}), 400

        meta = {
            "id": book_id,
            "title": title,
            "page_count": len(valid_files),
            "source_type": "images",
            "original_filename": None,
            "created_at": datetime.now(timezone.utc).isoformat(),
        }
        _save_json(book_dir / "meta.json", meta)
        _save_json(book_dir / "text.json", text_records)

        return jsonify(_book_payload(book_dir)), 201

    @app.delete("/api/books/<raw_id>")
    def delete_book(raw_id: str):
        book_id = _safe_book_id(raw_id)
        if not book_id:
            return jsonify({"error": "Invalid book ID"}), 400
        if book_id == "demo-wellness-guide":
            return jsonify({"error": "Built-in demo book cannot be deleted"}), 400
        book_dir = target_books_dir / book_id
        if not book_dir.exists():
            return jsonify({"error": "Book not found"}), 404
        shutil.rmtree(book_dir)
        return jsonify({"deleted": book_id})

    @app.get("/api/books/<raw_id>/search")
    def search_book(raw_id: str):
        book_id = _safe_book_id(raw_id)
        if not book_id:
            return jsonify({"error": "Invalid book ID"}), 400
        book_dir = target_books_dir / book_id
        if not book_dir.exists():
            return jsonify({"error": "Book not found"}), 404

        query = (request.args.get("q") or "").strip()
        if not query:
            return jsonify({"query": "", "results": []})

        text_records = _load_json(book_dir / "text.json", [])
        q_lower = query.lower()
        results = []
        for rec in text_records:
            text = rec.get("text", "")
            pos = text.lower().find(q_lower)
            if pos != -1:
                start = max(0, pos - 45)
                end = min(len(text), pos + len(query) + 65)
                snippet = ("..." if start > 0 else "") + text[start:end] + ("..." if end < len(text) else "")
                results.append({"page": rec["page"], "snippet": snippet})
        return jsonify({"query": query, "results": results})

    @app.get("/api/books/<raw_id>/session")
    def get_session(raw_id: str):
        book_id = _safe_book_id(raw_id)
        if not book_id:
            return jsonify({"error": "Invalid book ID"}), 400
        book_dir = target_books_dir / book_id
        if not book_dir.exists():
            return jsonify({"error": "Book not found"}), 404

        room_id = _safe_book_id((request.args.get("room") or "public").strip()) or "public"
        now_ts = datetime.now(timezone.utc).timestamp()
        with sessions_lock:
            readers = co_reading_sessions.get((book_id, room_id), {})
            active = {
                name: info
                for name, info in readers.items()
                if now_ts - info.get("ts", 0) <= 90
            }
            co_reading_sessions[(book_id, room_id)] = active
        return jsonify({"readers": active, "room": room_id})

    @app.post("/api/books/<raw_id>/session")
    def update_session(raw_id: str):
        book_id = _safe_book_id(raw_id)
        if not book_id:
            return jsonify({"error": "Invalid book ID"}), 400
        book_dir = target_books_dir / book_id
        if not book_dir.exists():
            return jsonify({"error": "Book not found"}), 404

        body = request.get_json(silent=True) or {}
        room_id = _safe_book_id((body.get("room") or "public").strip()) or "public"
        reader = (body.get("reader") or "Reader").strip()[:32] or "Reader"
        page = max(1, int(body.get("page") or 1))
        now = datetime.now(timezone.utc)
        with sessions_lock:
            bucket = co_reading_sessions.setdefault((book_id, room_id), {})
            bucket[reader] = {
                "page": page,
                "updated_at": now.isoformat(),
                "ts": now.timestamp(),
            }
            snapshot = dict(bucket)
        return jsonify({"ok": True, "readers": snapshot, "room": room_id})


    @app.get("/api/books/<raw_id>/download")
    def download_book(raw_id: str):
        book_id = _safe_book_id(raw_id)
        if not book_id:
            return jsonify({"error": "Invalid book ID"}), 400
        book_dir = target_books_dir / book_id
        if not book_dir.exists():
            return jsonify({"error": "Book not found"}), 404

        meta = _load_json(book_dir / "meta.json", {})
        pdf_path = book_dir / "source.pdf"
        safe_title = re.sub(r"[^a-zA-Z0-9._ -]", "_", meta.get("title", book_id)).strip() or book_id

        if pdf_path.exists():
            return send_file(
                pdf_path,
                as_attachment=True,
                download_name=meta.get("original_filename") or f"{safe_title}.pdf",
            )

        # Package pages into an in-memory ZIP for image/demo books
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            for page_file in sorted((book_dir / "pages").glob("*.webp")):
                zf.write(page_file, arcname=page_file.name)
        buf.seek(0)
        return send_file(
            buf,
            mimetype="application/zip",
            as_attachment=True,
            download_name=f"{safe_title}.zip",
        )

    return app


if __name__ == "__main__":
    from waitress import serve

    application = create_app()
    print("Virtual Book running at http://127.0.0.1:5055 (Waitress WSGI)")
    serve(application, host="127.0.0.1", port=5055, threads=6)
