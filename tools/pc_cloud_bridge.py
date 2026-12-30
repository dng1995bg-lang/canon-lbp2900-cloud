#!/usr/bin/env python3
"""Optional PC/Mac/Raspberry Pi Cloud Print Bridge for Canon LBP 2900.

Use this if you want to test Remote Cloud Printing TODAY while waiting for an
ESP32-S3-N16R8 board (or when your Canon LBP 2900 is plugged into a Mac/Linux/Pi).

Usage:
  python3 tools/pc_cloud_bridge.py \
      --server https://canon-lbp2900-cloud.onrender.com \
      --device-id LBP2900-MAC01 \
      --pin 123456 \
      --printer Canon_LBP2900
"""

from __future__ import annotations

import argparse
import json
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path


def post_json(url: str, payload: dict, headers: dict[str, str]) -> dict | None:
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        method="POST",
        headers={"Content-Type": "application/json", **headers},
    )
    try:
        with urllib.request.urlopen(req, timeout=25) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception as e:
        print(f"[Bridge] Lỗi kết nối {url}: {e}")
        return None


def download_job(url: str, headers: dict[str, str], dest: Path) -> bool:
    req = urllib.request.Request(url, method="GET", headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            dest.write_bytes(resp.read())
        return True
    except Exception as e:
        print(f"[Bridge] Lỗi tải bản in: {e}")
        return False


def main() -> None:
    ap = argparse.ArgumentParser(description="Canon LBP 2900 Cloud Print PC/Mac Bridge")
    ap.add_argument("--server", default="https://canon-lbp2900-cloud.onrender.com")
    ap.add_argument("--device-id", default="LBP2900-MAC01")
    ap.add_argument("--pin", default="290099")
    ap.add_argument("--printer", default="", help="Tên máy in CUPS (trống = máy in mặc định)")
    args = ap.parse_args()

    base = args.server.rstrip("/")
    hdrs = {"X-Device-Id": args.device_id, "X-Device-Pin": args.pin}
    local_ip = socket.gethostbyname(socket.gethostname())
    print("================================================")
    print(f"[CLOUD BRIDGE] Device ID : {args.device_id}")
    print(f"[CLOUD BRIDGE] Pair PIN  : {args.pin}")
    print(f"[CLOUD BRIDGE] Server    : {base}")
    print(f"[CLOUD BRIDGE] Printer   : {args.printer or '(CUPS default)'}")
    print("================================================")

    while True:
        res = post_json(
            f"{base}/api/device/poll",
            {
                "device_id": args.device_id,
                "pin": args.pin,
                "firmware": "PC-Bridge-1.0",
                "printer_connected": True,
                "printer_busy": False,
                "printer_name": args.printer or "Canon LBP2900 (PC Bridge)",
                "ip": local_ip,
                "rssi": -40,
            },
            hdrs,
        )
        job = (res or {}).get("job")
        if job:
            jid = job["id"]
            print(f"[Bridge] Nhận lệnh in từ xa: {job['name']} ({jid})")
            post_json(
                f"{base}/api/device/jobs/{jid}/status",
                {"device_id": args.device_id, "pin": args.pin, "status": "printing", "message": "Đang gửi tới máy in qua CUPS..."},
                hdrs,
            )
            try:
                if job["format"] == "testpage":
                    cmd = ["lp"] + (["-d", args.printer] if args.printer else []) + ["-t", "Canon Test Page"]
                    p = subprocess.run(cmd, input=b"Canon LBP 2900 Cloud Print Test Page - OK!\n", capture_output=True)
                else:
                    with tempfile.NamedTemporaryFile(suffix=".urf", delete=False) as tf:
                        tmp = Path(tf.name)
                    ok_dl = download_job(f"{base}/api/device/jobs/{jid}/data", hdrs, tmp)
                    if not ok_dl:
                        raise RuntimeError("Không tải được file URF từ server.")
                    cmd = ["lp"] + (["-d", args.printer] if args.printer else []) + ["-o", "document-format=image/urf", str(tmp)]
                    p = subprocess.run(cmd, capture_output=True)
                    tmp.unlink(missing_ok=True)
                if p.returncode == 0:
                    post_json(
                        f"{base}/api/device/jobs/{jid}/status",
                        {"device_id": args.device_id, "pin": args.pin, "status": "completed", "message": "Đã in xong qua PC Bridge!"},
                        hdrs,
                    )
                    print(f"[Bridge] ✅ In xong {jid}")
                else:
                    err = (p.stderr or p.stdout).decode("utf-8", errors="ignore").strip()
                    raise RuntimeError(err or f"lp exit {p.returncode}")
            except Exception as exc:
                post_json(
                    f"{base}/api/device/jobs/{jid}/status",
                    {"device_id": args.device_id, "pin": args.pin, "status": "failed", "message": str(exc)[:200]},
                    hdrs,
                )
                print(f"[Bridge] ❌ Lỗi in {jid}: {exc}")
        time.sleep(4)


if __name__ == "__main__":
    main()
