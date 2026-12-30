"""Canon LBP 2900 Cloud Print Relay & ESP32-S3 Web Flasher Studio.

Self-hosted, open-source (GNU GPL v3.0) production FastAPI server providing:
  1. Remote Cloud Print Relay over HTTPS (zero router port forwarding).
  2. Device heartbeat, live Canon LBP 2900 status, and print job queue (SQLite WAL).
  3. Self-hosted ESP32-S3 Web Serial Flasher firmware catalog & OTA endpoint.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

from fastapi import FastAPI, File, Form, Header, HTTPException, Request, Response, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
FIRMWARES_DIR = BASE_DIR / "firmwares"
DATA_DIR = Path(os.environ.get("DATA_DIR", str(BASE_DIR / "data")))
JOBS_DIR = DATA_DIR / "jobs"
DB_PATH = DATA_DIR / "cloud_print.db"

ONLINE_THRESHOLD_S = 25.0
JOB_TTL_S = 1800.0  # 30 minutes max retention for unprinted jobs
MAX_UPLOAD_BYTES = 25 * 1024 * 1024  # 25 MB max URF upload
SAFE_NAME_RE = re.compile(r"^[A-Za-z0-9._-]{1,80}$")
DEVICE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{3,40}$")
PIN_RE = re.compile(r"^[A-Za-z0-9_-]{4,24}$")

DATA_DIR.mkdir(parents=True, exist_ok=True)
JOBS_DIR.mkdir(parents=True, exist_ok=True)


def hash_pin(device_id: str, pin: str) -> str:
    return hashlib.sha256(f"lbp2900-cloud:{device_id.upper()}:{pin}".encode("utf-8")).hexdigest()


def normalize_device_id(device_id: str) -> str:
    cleaned = device_id.strip().upper()
    if not DEVICE_ID_RE.match(cleaned):
        raise HTTPException(status_code=400, detail="Mã thiết bị (Device ID) không hợp lệ.")
    return cleaned


def validate_pin(pin: str) -> str:
    cleaned = pin.strip()
    if not PIN_RE.match(cleaned):
        raise HTTPException(status_code=400, detail="Mã PIN phải dài 4–24 ký tự (chữ, số, -, _).")
    return cleaned


@contextmanager
def get_db() -> Iterator[sqlite3.Connection]:
    conn = sqlite3.connect(str(DB_PATH), timeout=15.0)
    conn.row_factory = sqlite3.Row
    try:
        yield conn
        conn.commit()
    finally:
        conn.close()


def init_db() -> None:
    with get_db() as conn:
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS devices (
                device_id TEXT PRIMARY KEY,
                pin_hash TEXT NOT NULL,
                firmware TEXT DEFAULT '',
                printer_connected INTEGER DEFAULT 0,
                printer_busy INTEGER DEFAULT 0,
                printer_name TEXT DEFAULT 'Canon LBP2900',
                printer_state INTEGER DEFAULT 3,
                printer_message TEXT DEFAULT '',
                ip TEXT DEFAULT '',
                rssi INTEGER DEFAULT 0,
                free_heap INTEGER DEFAULT 0,
                free_psram INTEGER DEFAULT 0,
                last_seen REAL DEFAULT 0
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS jobs (
                id TEXT PRIMARY KEY,
                device_id TEXT NOT NULL,
                name TEXT NOT NULL,
                format TEXT NOT NULL,
                size INTEGER NOT NULL DEFAULT 0,
                pages INTEGER NOT NULL DEFAULT 1,
                copies INTEGER NOT NULL DEFAULT 1,
                paper TEXT NOT NULL DEFAULT 'A4',
                dpi INTEGER NOT NULL DEFAULT 600,
                status TEXT NOT NULL DEFAULT 'pending',
                message TEXT NOT NULL DEFAULT '',
                file_path TEXT NOT NULL DEFAULT '',
                created_at REAL NOT NULL,
                updated_at REAL NOT NULL
            )
            """
        )
        conn.execute("CREATE INDEX IF NOT EXISTS idx_jobs_device_created ON jobs(device_id, created_at DESC)")


def delete_job_file(file_path: str) -> None:
    if not file_path:
        return
    try:
        p = Path(file_path).resolve()
        if JOBS_DIR.resolve() in p.parents and p.is_file():
            p.unlink(missing_ok=True)
    except OSError:
        pass


def cleanup_stale_jobs(conn: sqlite3.Connection) -> None:
    cutoff = time.time() - JOB_TTL_S
    stale = conn.execute(
        "SELECT id, file_path FROM jobs WHERE status IN ('pending', 'downloading') AND updated_at < ?",
        (cutoff,),
    ).fetchall()
    for row in stale:
        delete_job_file(row["file_path"])
        conn.execute(
            "UPDATE jobs SET status = 'failed', message = ?, file_path = '', updated_at = ? WHERE id = ?",
            ("Hết thời gian chờ (30 phút) — mạch ESP32 không nhận lệnh.", time.time(), row["id"]),
        )


def verify_device_auth(conn: sqlite3.Connection, device_id: str, pin: str) -> sqlite3.Row:
    did = normalize_device_id(device_id)
    cleaned_pin = validate_pin(pin)
    row = conn.execute("SELECT * FROM devices WHERE device_id = ?", (did,)).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Chưa thấy mạch ESP32 này kết nối lên Cloud. Hãy bật nguồn & nối Wi-Fi cho mạch trước.")
    expected = hash_pin(did, cleaned_pin)
    if not hmac.compare_digest(row["pin_hash"], expected):
        raise HTTPException(status_code=403, detail="Sai mã PIN ghép nối (Pair PIN) của thiết bị.")
    return row


def serialize_device(row: sqlite3.Row) -> dict[str, Any]:
    now = time.time()
    ago = max(0.0, now - float(row["last_seen"] or 0.0))
    online = bool(row["last_seen"]) and ago <= ONLINE_THRESHOLD_S
    return {
        "device_id": row["device_id"],
        "online": online,
        "last_seen": row["last_seen"],
        "last_seen_ago_s": round(ago, 1) if row["last_seen"] else None,
        "firmware": row["firmware"],
        "printer_connected": bool(row["printer_connected"]),
        "printer_busy": bool(row["printer_busy"]),
        "printer_name": row["printer_name"] or "Canon LBP2900",
        "printer_state": row["printer_state"],
        "printer_message": row["printer_message"] or "",
        "ip": row["ip"] or "",
        "rssi": row["rssi"],
        "free_heap": row["free_heap"],
        "free_psram": row["free_psram"],
    }


def serialize_job(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "device_id": row["device_id"],
        "name": row["name"],
        "format": row["format"],
        "size": row["size"],
        "pages": row["pages"],
        "copies": row["copies"],
        "paper": row["paper"],
        "dpi": row["dpi"],
        "status": row["status"],
        "message": row["message"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def file_sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


# ---------------------------------------------------------------------------
# Request Schemas

class DevicePollRequest(BaseModel):
    device_id: str = Field(..., min_length=3, max_length=40)
    pin: str = Field(..., min_length=4, max_length=24)
    firmware: str = ""
    printer_connected: bool = False
    printer_busy: bool = False
    printer_name: str = "Canon LBP2900"
    printer_state: int = 3
    printer_message: str = ""
    ip: str = ""
    rssi: int = 0
    free_heap: int = 0
    free_psram: int = 0


class DeviceJobStatusRequest(BaseModel):
    device_id: str = Field(..., min_length=3, max_length=40)
    pin: str = Field(..., min_length=4, max_length=24)
    status: str = Field(..., pattern=r"^(downloading|printing|completed|failed|canceled)$")
    message: str = ""


class PortalPairRequest(BaseModel):
    device_id: str = Field(..., min_length=3, max_length=40)
    pin: str = Field(..., min_length=4, max_length=24)


# ---------------------------------------------------------------------------
# FastAPI App

init_db()

app = FastAPI(
    title="Canon LBP 2900 Cloud Print & ESP32-S3 Web Flasher",
    version="1.0.0",
    docs_url=None,
    redoc_url=None,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["GET", "POST", "DELETE", "HEAD", "OPTIONS"],
    allow_headers=["*"],
)


@app.middleware("http")
async def security_headers(request: Request, call_next):
    resp = await call_next(request)
    resp.headers.setdefault("X-Content-Type-Options", "nosniff")
    resp.headers.setdefault("Referrer-Policy", "same-origin")
    # Allow Web Serial API explicitly
    resp.headers.setdefault("Permissions-Policy", "serial=(self)")
    return resp


@app.api_route("/api/health", methods=["GET", "HEAD"])
def health_check(request: Request):
    now = time.time()
    with get_db() as conn:
        online = conn.execute(
            "SELECT COUNT(*) FROM devices WHERE last_seen >= ?", (now - ONLINE_THRESHOLD_S,)
        ).fetchone()[0]
        pending = conn.execute(
            "SELECT COUNT(*) FROM jobs WHERE status IN ('pending', 'downloading', 'printing')"
        ).fetchone()[0]
    if request.method == "HEAD":
        return Response(status_code=200)
    return {
        "ok": True,
        "service": "canon-lbp2900-cloud",
        "version": "1.0.0",
        "devices_online": online,
        "jobs_active": pending,
    }


# ---------------------------------------------------------------------------
# ESP32-S3 Device Endpoints (Outbound HTTPS from ESP32)

@app.post("/api/device/poll")
def device_poll(req: DevicePollRequest):
    did = normalize_device_id(req.device_id)
    pin = validate_pin(req.pin)
    p_hash = hash_pin(did, pin)
    now = time.time()

    with get_db() as conn:
        cleanup_stale_jobs(conn)
        conn.execute(
            """
            INSERT INTO devices (
                device_id, pin_hash, firmware, printer_connected, printer_busy,
                printer_name, printer_state, printer_message, ip, rssi,
                free_heap, free_psram, last_seen
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(device_id) DO UPDATE SET
                pin_hash = excluded.pin_hash,
                firmware = excluded.firmware,
                printer_connected = excluded.printer_connected,
                printer_busy = excluded.printer_busy,
                printer_name = excluded.printer_name,
                printer_state = excluded.printer_state,
                printer_message = excluded.printer_message,
                ip = excluded.ip,
                rssi = excluded.rssi,
                free_heap = excluded.free_heap,
                free_psram = excluded.free_psram,
                last_seen = excluded.last_seen
            """,
            (
                did,
                p_hash,
                req.firmware[:48],
                1 if req.printer_connected else 0,
                1 if req.printer_busy else 0,
                req.printer_name[:80],
                int(req.printer_state),
                req.printer_message[:128],
                req.ip[:32],
                int(req.rssi),
                int(req.free_heap),
                int(req.free_psram),
                now,
            ),
        )

        next_job = None
        if not req.printer_busy:
            row = conn.execute(
                """
                SELECT id, name, format, size FROM jobs
                WHERE device_id = ? AND status = 'pending'
                ORDER BY created_at ASC LIMIT 1
                """,
                (did,),
            ).fetchone()
            if row:
                next_job = {
                    "id": row["id"],
                    "name": row["name"],
                    "format": row["format"],
                    "size": row["size"],
                }

    return {"ok": True, "server_time": int(now), "job": next_job}


@app.get("/api/device/jobs/{job_id}/data")
def device_download_job(
    job_id: str,
    x_device_id: str = Header(..., alias="X-Device-Id"),
    x_device_pin: str = Header(..., alias="X-Device-Pin"),
):
    if not SAFE_NAME_RE.match(job_id):
        raise HTTPException(status_code=400, detail="Invalid job id")
    with get_db() as conn:
        dev = verify_device_auth(conn, x_device_id, x_device_pin)
        row = conn.execute(
            "SELECT id, device_id, format, file_path FROM jobs WHERE id = ?", (job_id,)
        ).fetchone()
        if not row or row["device_id"] != dev["device_id"]:
            raise HTTPException(status_code=404, detail="Job not found")
        fp = Path(row["file_path"]) if row["file_path"] else None
        if not fp or not fp.is_file():
            raise HTTPException(status_code=404, detail="Job payload missing or already cleaned up")
        media = row["format"] if row["format"] in ("image/urf", "image/pwg-raster") else "application/octet-stream"
    return FileResponse(str(fp), media_type=media)


@app.post("/api/device/jobs/{job_id}/status")
def device_update_job_status(job_id: str, req: DeviceJobStatusRequest):
    if not SAFE_NAME_RE.match(job_id):
        raise HTTPException(status_code=400, detail="Invalid job id")
    now = time.time()
    with get_db() as conn:
        dev = verify_device_auth(conn, req.device_id, req.pin)
        row = conn.execute(
            "SELECT id, device_id, file_path FROM jobs WHERE id = ?", (job_id,)
        ).fetchone()
        if not row or row["device_id"] != dev["device_id"]:
            raise HTTPException(status_code=404, detail="Job not found")

        file_path = row["file_path"]
        if req.status in ("completed", "failed", "canceled"):
            delete_job_file(file_path)
            file_path = ""

        conn.execute(
            "UPDATE jobs SET status = ?, message = ?, file_path = ?, updated_at = ? WHERE id = ?",
            (req.status, req.message[:240], file_path, now, job_id),
        )
    return {"ok": True}


# ---------------------------------------------------------------------------
# User Web Portal Endpoints (Authenticated with Device ID + Pair PIN)

@app.post("/api/portal/pair")
def portal_pair(req: PortalPairRequest):
    did = normalize_device_id(req.device_id)
    pin = validate_pin(req.pin)
    with get_db() as conn:
        row = conn.execute("SELECT * FROM devices WHERE device_id = ?", (did,)).fetchone()
        if not row:
            return {
                "ok": True,
                "paired": True,
                "waiting_device": True,
                "device": {
                    "device_id": did,
                    "online": False,
                    "printer_connected": False,
                    "printer_name": "Canon LBP2900",
                    "printer_message": "Chờ mạch ESP32-S3 kết nối Wi-Fi lần đầu...",
                },
                "message": "Đã lưu mã thiết bị. Khi ESP32-S3 kết nối Wi-Fi sẽ tự động hiện Online!",
            }
        expected = hash_pin(did, pin)
        if not hmac.compare_digest(row["pin_hash"], expected):
            raise HTTPException(status_code=403, detail="Sai mã PIN ghép nối (Pair PIN). Kiểm tra lại trên http://<IP-ESP>/cloud hoặc Serial Monitor.")
        return {
            "ok": True,
            "paired": True,
            "waiting_device": False,
            "device": serialize_device(row),
            "message": "Ghép nối thành công với mạch ESP32-S3!",
        }


@app.get("/api/portal/device")
def portal_get_device(
    x_device_id: str = Header(..., alias="X-Device-Id"),
    x_device_pin: str = Header(..., alias="X-Device-Pin"),
):
    did = normalize_device_id(x_device_id)
    pin = validate_pin(x_device_pin)
    with get_db() as conn:
        cleanup_stale_jobs(conn)
        row = conn.execute("SELECT * FROM devices WHERE device_id = ?", (did,)).fetchone()
        if not row:
            return {
                "ok": True,
                "device": {
                    "device_id": did,
                    "online": False,
                    "last_seen": None,
                    "last_seen_ago_s": None,
                    "firmware": "",
                    "printer_connected": False,
                    "printer_busy": False,
                    "printer_name": "Canon LBP2900",
                    "printer_state": 5,
                    "printer_message": "Mạch ESP32 chưa từng kết nối tới server Cloud này.",
                    "ip": "",
                    "rssi": 0,
                    "free_heap": 0,
                    "free_psram": 0,
                },
                "jobs": [],
            }
        expected = hash_pin(did, pin)
        if not hmac.compare_digest(row["pin_hash"], expected):
            raise HTTPException(status_code=403, detail="Sai mã PIN ghép nối.")
        job_rows = conn.execute(
            "SELECT * FROM jobs WHERE device_id = ? ORDER BY created_at DESC LIMIT 20", (did,)
        ).fetchall()
    return {
        "ok": True,
        "device": serialize_device(row),
        "jobs": [serialize_job(j) for j in job_rows],
    }


@app.post("/api/portal/jobs/upload")
async def portal_upload_job(
    file: UploadFile = File(...),
    name: str = Form("Tài liệu in từ xa"),
    pages: int = Form(1),
    copies: int = Form(1),
    paper: str = Form("A4"),
    dpi: int = Form(600),
    doc_format: str = Form("image/urf"),
    x_device_id: str = Header(..., alias="X-Device-Id"),
    x_device_pin: str = Header(..., alias="X-Device-Pin"),
):
    if doc_format not in ("image/urf", "image/pwg-raster"):
        raise HTTPException(status_code=400, detail="Định dạng raster không hợp lệ (chỉ hỗ trợ image/urf hoặc image/pwg-raster).")

    data = await file.read(MAX_UPLOAD_BYTES + 1)
    if not data:
        raise HTTPException(status_code=400, detail="Dữ liệu bản in trống.")
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="Bản in quá lớn (tối đa 25 MB). Hãy giảm DPI xuống 300 DPI hoặc chia nhỏ số trang.")

    if doc_format == "image/urf" and not data.startswith(b"UNIRAST\x00"):
        raise HTTPException(status_code=400, detail="File URF không đúng chuẩn UNIRAST.")

    job_id = f"job_{secrets.token_hex(8)}"
    out_path = JOBS_DIR / f"{job_id}.urf"
    now = time.time()

    with get_db() as conn:
        dev = verify_device_auth(conn, x_device_id, x_device_pin)
        out_path.write_bytes(data)
        conn.execute(
            """
            INSERT INTO jobs (
                id, device_id, name, format, size, pages, copies, paper, dpi,
                status, message, file_path, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)
            """,
            (
                job_id,
                dev["device_id"],
                (name.strip() or "Tài liệu in từ xa")[:80],
                doc_format,
                len(data),
                max(1, min(200, int(pages))),
                max(1, min(20, int(copies))),
                paper[:24],
                600 if int(dpi) >= 600 else 300,
                "Đã lên hàng đợi Cloud — đang chờ mạch ESP32-S3 nhận lệnh...",
                str(out_path),
                now,
                now,
            ),
        )
        row = conn.execute("SELECT * FROM jobs WHERE id = ?", (job_id,)).fetchone()
    return {"ok": True, "job": serialize_job(row)}


@app.post("/api/portal/jobs/testpage")
def portal_testpage_job(
    x_device_id: str = Header(..., alias="X-Device-Id"),
    x_device_pin: str = Header(..., alias="X-Device-Pin"),
):
    job_id = f"job_{secrets.token_hex(8)}"
    now = time.time()
    with get_db() as conn:
        dev = verify_device_auth(conn, x_device_id, x_device_pin)
        conn.execute(
            """
            INSERT INTO jobs (
                id, device_id, name, format, size, pages, copies, paper, dpi,
                status, message, file_path, created_at, updated_at
            ) VALUES (?, ?, 'Trang thử nghiệm Canon LBP2900', 'testpage', 0, 1, 1, 'A4', 600,
                      'pending', 'Đã gửi lệnh in trang thử nghiệm từ xa...', '', ?, ?)
            """,
            (job_id, dev["device_id"], now, now),
        )
        row = conn.execute("SELECT * FROM jobs WHERE id = ?", (job_id,)).fetchone()
    return {"ok": True, "job": serialize_job(row)}


@app.post("/api/portal/jobs/{job_id}/cancel")
def portal_cancel_job(
    job_id: str,
    x_device_id: str = Header(..., alias="X-Device-Id"),
    x_device_pin: str = Header(..., alias="X-Device-Pin"),
):
    if not SAFE_NAME_RE.match(job_id):
        raise HTTPException(status_code=400, detail="Invalid job id")
    with get_db() as conn:
        dev = verify_device_auth(conn, x_device_id, x_device_pin)
        row = conn.execute(
            "SELECT id, device_id, status, file_path FROM jobs WHERE id = ?", (job_id,)
        ).fetchone()
        if not row or row["device_id"] != dev["device_id"]:
            raise HTTPException(status_code=404, detail="Không tìm thấy lệnh in.")
        if row["status"] not in ("pending", "downloading"):
            raise HTTPException(status_code=409, detail="Lệnh in đã bắt đầu in hoặc đã kết thúc, không thể hủy.")
        delete_job_file(row["file_path"])
        conn.execute(
            "UPDATE jobs SET status = 'canceled', message = 'Đã hủy bởi người dùng.', file_path = '', updated_at = ? WHERE id = ?",
            (time.time(), job_id),
        )
    return {"ok": True}


@app.delete("/api/portal/jobs")
def portal_clear_history(
    x_device_id: str = Header(..., alias="X-Device-Id"),
    x_device_pin: str = Header(..., alias="X-Device-Pin"),
):
    with get_db() as conn:
        dev = verify_device_auth(conn, x_device_id, x_device_pin)
        conn.execute(
            "DELETE FROM jobs WHERE device_id = ? AND status IN ('completed', 'failed', 'canceled')",
            (dev["device_id"],),
        )
    return {"ok": True}


# ---------------------------------------------------------------------------
# Self-Hosted Firmware Catalog & OTA Endpoints (100% Independent)

@app.get("/api/firmwares/catalog")
def get_firmware_catalog():
    catalog_path = FIRMWARES_DIR / "catalog.json"
    if not catalog_path.is_file():
        return {"ok": True, "profiles": []}
    raw = json.loads(catalog_path.read_text(encoding="utf-8"))
    profiles = []
    for item in raw.get("profiles", []):
        pid = item.get("id", "")
        pdir = (FIRMWARES_DIR / pid).resolve()
        if FIRMWARES_DIR.resolve() not in pdir.parents or not pdir.is_dir():
            continue
        parts_out = []
        ready = True
        for part in item.get("parts", []):
            fname = part.get("file", "")
            fpath = pdir / fname
            if not fpath.is_file():
                ready = False
                continue
            parts_out.append(
                {
                    "file": fname,
                    "offset": part["offset"],
                    "offset_hex": hex(int(part["offset"])),
                    "size": fpath.stat().st_size,
                    "url": f"/api/firmwares/{pid}/{fname}",
                }
            )
        if not ready or not parts_out:
            continue
        entry = dict(item)
        entry["parts"] = parts_out
        entry["total_size"] = sum(p["size"] for p in parts_out)
        profiles.append(entry)
    return {"ok": True, "profiles": profiles}


@app.get("/api/firmwares/{profile_id}/{filename}")
def download_firmware_file(profile_id: str, filename: str):
    if not SAFE_NAME_RE.match(profile_id) or not SAFE_NAME_RE.match(filename):
        raise HTTPException(status_code=400, detail="Invalid path")
    target = (FIRMWARES_DIR / profile_id / filename).resolve()
    if FIRMWARES_DIR.resolve() not in target.parents or not target.is_file():
        raise HTTPException(status_code=404, detail="Firmware file not found")
    media = "application/octet-stream"
    if filename.endswith(".json"):
        media = "application/json"
    elif filename.endswith((".md", ".txt")) or filename == "LICENSE":
        media = "text/plain; charset=utf-8"
    return FileResponse(str(target), media_type=media, headers={"Cache-Control": "no-cache"})


@app.get("/api/ota/firmware/canon/lbp2900/{filename}")
def ota_cloud_edition(filename: str):
    """Self-hosted OTA endpoint matching ESP32 cloud_update.c path structure."""
    if filename not in ("version.json", "firmware.bin"):
        raise HTTPException(status_code=404, detail="Not found")
    cloud_dir = FIRMWARES_DIR / "canon-lbp2900-cloud"
    fw_bin = cloud_dir / "firmware.bin"
    if not fw_bin.is_file():
        raise HTTPException(status_code=404, detail="Cloud firmware not built")
    if filename == "firmware.bin":
        return FileResponse(str(fw_bin), media_type="application/octet-stream", headers={"Cache-Control": "no-cache"})
    vpath = cloud_dir / "version.json"
    if vpath.is_file():
        return JSONResponse(json.loads(vpath.read_text(encoding="utf-8")))
    return {
        "profile": "canon",
        "model": "lbp2900",
        "name": "Canon LBP2900 Cloud + AirPrint ESP32-S3",
        "version": "30/12/2026.1",
        "file": "firmware.bin",
        "size": fw_bin.stat().st_size,
        "sha256": file_sha256(fw_bin),
        "notes": "Bản mã nguồn mở GPL v3.0 tích hợp In Từ Xa (Cloud Print) + AirPrint nội bộ.",
    }


# ---------------------------------------------------------------------------
# Static Frontend SPA

@app.get("/")
def serve_index():
    return FileResponse(str(STATIC_DIR / "index.html"), headers={"Cache-Control": "no-cache"})


app.mount("/", StaticFiles(directory=str(STATIC_DIR)), name="static")
