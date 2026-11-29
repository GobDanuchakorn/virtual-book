"""Automated tests for the Virtual Book Flask application."""

import io
from pathlib import Path
import sys

import fitz
from PIL import Image
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from app import create_app


@pytest.fixture()
def client(tmp_path: Path):
    app = create_app(books_dir=tmp_path / "books")
    app.config["TESTING"] = True
    with app.test_client() as test_client:
        yield test_client


def _make_sample_pdf_bytes() -> bytes:
    doc = fitz.open()
    for idx, text in enumerate(["Welcome Cover Page", "Cardiology Screening Guide", "Summary Checklist"], start=1):
        page = doc.new_page(width=400, height=560)
        page.insert_text((40, 80), f"Page {idx}: {text}", fontsize=16)
    buf = doc.tobytes()
    doc.close()
    return buf


def _make_png_bytes(color: tuple[int, int, int]) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (300, 400), color).save(buf, format="PNG")
    buf.seek(0)
    return buf.read()


def test_demo_book_created_and_listed(client):
    res = client.get("/api/books")
    assert res.status_code == 200
    books = res.get_json()["books"]
    assert any(b["id"] == "demo-wellness-guide" and b["page_count"] == 4 for b in books)

    detail = client.get("/api/books/demo-wellness-guide")
    assert detail.status_code == 200
    assert len(detail.get_json()["pages"]) == 4


def test_pdf_upload_search_and_download(client):
    pdf_bytes = _make_sample_pdf_bytes()
    res = client.post(
        "/api/books/upload-pdf",
        data={"title": "Test PDF Book", "file": (io.BytesIO(pdf_bytes), "sample.pdf")},
        content_type="multipart/form-data",
    )
    assert res.status_code == 201
    book = res.get_json()
    assert book["title"] == "Test PDF Book"
    assert book["page_count"] == 3

    # Search for text on page 2
    search_res = client.get(f"/api/books/{book['id']}/search?q=Cardiology")
    assert search_res.status_code == 200
    hits = search_res.get_json()["results"]
    assert len(hits) == 1
    assert hits[0]["page"] == 2

    # Page image & download
    assert client.get(f"/api/books/{book['id']}/pages/1").status_code == 200
    dl_res = client.get(f"/api/books/{book['id']}/download")
    assert dl_res.status_code == 200


def test_image_batch_upload_and_session(client):
    res = client.post(
        "/api/books/upload-images",
        data={
            "title": "Photo Album",
            "files": [
                (io.BytesIO(_make_png_bytes((255, 0, 0))), "page10.png"),
                (io.BytesIO(_make_png_bytes((0, 255, 0))), "page2.png"),
            ],
        },
        content_type="multipart/form-data",
    )
    assert res.status_code == 201
    book = res.get_json()
    assert book["page_count"] == 2

    # Co-reading session sync
    sess_post = client.post(
        f"/api/books/{book['id']}/session",
        json={"reader": "Dan", "page": 2},
    )
    assert sess_post.status_code == 200
    sess_get = client.get(f"/api/books/{book['id']}/session")
    assert sess_get.status_code == 200
    assert sess_get.get_json()["readers"]["Dan"]["page"] == 2
    assert "notes" not in sess_get.get_json()


def test_enterprise_security_and_room_isolation(client):
    # Security headers present on HTML response
    home = client.get("/")
    assert home.status_code == 200
    assert home.headers.get("X-Content-Type-Options") == "nosniff"
    assert home.headers.get("Referrer-Policy") == "no-referrer"
    assert "Content-Security-Policy" in home.headers

    # Co-reading rooms are isolated
    client.post("/api/books/demo-wellness-guide/session", json={"reader": "PatientA", "page": 1, "room": "room-a"})
    client.post("/api/books/demo-wellness-guide/session", json={"reader": "PatientB", "page": 3, "room": "room-b"})
    room_a = client.get("/api/books/demo-wellness-guide/session?room=room-a").get_json()["readers"]
    room_b = client.get("/api/books/demo-wellness-guide/session?room=room-b").get_json()["readers"]
    assert "PatientA" in room_a and "PatientB" not in room_a
    assert "PatientB" in room_b and "PatientA" not in room_b


def test_notes_feature_removed(client):
    """Pins and notes are gone: no notes in book data, no note or export routes."""
    detail = client.get("/api/books/demo-wellness-guide").get_json()
    assert "notes" not in detail
    assert client.post("/api/books/demo-wellness-guide/notes", json={"page": 1, "text": "x"}).status_code in (404, 405)
    assert client.get("/api/books/demo-wellness-guide/export-annotated-pdf").status_code == 404
    home = client.get("/").get_data(as_text=True)
    for gone in ("btn-pin-mode", "btn-add-note-pill", "btn-notes", "right-sidebar", "pins-layer"):
        assert gone not in home
