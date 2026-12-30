#!/usr/bin/env python3
"""Ultra-Low-Latency PC/Mac/Raspberry Pi Cloud Print Bridge for Canon LBP 2900.

Uses persistent HTTP/HTTPS Keep-Alive + 25s Long-Polling (?wait=25) so remote print
jobs start printing within ~20–50 ms of clicking Print — indistinguishable from USB cable!

Usage:
  python3 tools/pc_cloud_bridge.py \
      --server http://localhost:8088 \
      --device-id LBP2900-MAC01 \
      --pin 290099 \
      --printer Canon_LBP2900
"""

from __future__ import annotations

import argparse
import http.client
import json
import socket
import ssl
import subprocess
import tempfile
import time
from pathlib import Path
from urllib.parse import urlparse


class KeepAliveClient:
    def __init__(self, base_url: str, device_id: str, pin: str) -> None:
        parsed = urlparse(base_url.rstrip("/"))
        self.scheme = parsed.scheme or "http"
        self.host = parsed.hostname or "127.0.0.1"
        self.port = parsed.port or (443 if self.scheme == "https" else 80)
        self.prefix = parsed.path.rstrip("/")
        self.headers = {
            "X-Device-Id": device_id,
            "X-Device-Pin": pin,
            "Connection": "keep-alive",
        }
        self.conn: http.client.HTTPConnection | None = None

    def _connect(self) -> http.client.HTTPConnection:
        if self.conn is None:
            if self.scheme == "https":
                self.conn = http.client.HTTPSConnection(
                    self.host, self.port, timeout=40, context=ssl.create_default_context()
                )
            else:
                self.conn = http.client.HTTPConnection(self.host, self.port, timeout=40)
        return self.conn

    def close(self) -> None:
        if self.conn is not None:
            try:
                self.conn.close()
            except Exception:
                pass
            self.conn = None

    def request(self, method: str, path: str, body: bytes | None = None, content_type: str | None = None) -> tuple[int, bytes]:
        hdrs = dict(self.headers)
        if content_type:
            hdrs["Content-Type"] = content_type
        for _ in range(2):
            try:
                conn = self._connect()
                conn.request(method, self.prefix + path, body=body, headers=hdrs)
                resp = conn.getresponse()
                data = resp.read()
                return resp.status, data
            except Exception:
                self.close()
        return 0, b""


def main() -> None:
    ap = argparse.ArgumentParser(description="Ultra-Low-Latency Canon LBP 2900 Cloud Print Bridge")
    ap.add_argument("--server", default="http://localhost:8088")
    ap.add_argument("--device-id", default="LBP2900-MAC01")
    ap.add_argument("--pin", default="290099")
    ap.add_argument("--printer", default="", help="Tên máy in CUPS (trống = máy in mặc định)")
    args = ap.parse_args()

    client = KeepAliveClient(args.server, args.device_id, args.pin)
    local_ip = socket.gethostbyname(socket.gethostname())
    print("================================================")
    print(f"[CLOUD BRIDGE ⚡ INSTANT] Device ID : {args.device_id}")
    print(f"[CLOUD BRIDGE ⚡ INSTANT] Pair PIN  : {args.pin}")
    print(f"[CLOUD BRIDGE ⚡ INSTANT] Server    : {args.server}")
    print(f"[CLOUD BRIDGE ⚡ INSTANT] Mode      : 25s Long-Poll + Keep-Alive")
    print("================================================")

    while True:
        payload = json.dumps(
            {
                "device_id": args.device_id,
                "pin": args.pin,
                "firmware": "PC-Bridge-Instant-1.2",
                "printer_connected": True,
                "printer_busy": False,
                "printer_name": args.printer or "Canon LBP2900 (PC Bridge)",
                "ip": local_ip,
                "rssi": -35,
            }
        ).encode("utf-8")
        status, raw = client.request("POST", "/api/device/poll?wait=25", payload, "application/json")
        if status != 200:
            time.sleep(2.5)
            continue
        job = json.loads(raw.decode("utf-8")).get("job")
        if not job:
            continue

        t0 = time.perf_counter()
        jid = job["id"]
        print(f"[Bridge ⚡] Nhận lệnh tức thời: {job['name']} ({jid})")
        try:
            if job["format"] == "testpage":
                cmd = ["lp"] + (["-d", args.printer] if args.printer else []) + ["-t", "Canon Test Page"]
                p = subprocess.run(cmd, input=b"Canon LBP 2900 Cloud Print Instant Test Page - OK!\n", capture_output=True)
                dl_ms = 0
            else:
                st_dl, urf_bytes = client.request("GET", f"/api/device/jobs/{jid}/data")
                dl_ms = int((time.perf_counter() - t0) * 1000)
                if st_dl != 200 or not urf_bytes:
                    raise RuntimeError(f"Lỗi tải URF HTTP {st_dl}")
                with tempfile.NamedTemporaryFile(suffix=".urf", delete=False) as tf:
                    tmp = Path(tf.name)
                    tf.write(urf_bytes)
                cmd = ["lp"] + (["-d", args.printer] if args.printer else []) + ["-o", "document-format=image/urf", str(tmp)]
                p = subprocess.run(cmd, capture_output=True)
                tmp.unlink(missing_ok=True)
            total_ms = int((time.perf_counter() - t0) * 1000)
            if p.returncode == 0:
                done_body = json.dumps(
                    {
                        "device_id": args.device_id,
                        "pin": args.pin,
                        "status": "completed",
                        "message": f"✅ In xong! (Tải {dl_ms} ms • Gửi máy in {total_ms} ms)",
                    }
                ).encode("utf-8")
                client.request("POST", f"/api/device/jobs/{jid}/status", done_body, "application/json")
                print(f"[Bridge ✅] Xong {jid} trong {total_ms} ms (download {dl_ms} ms)")
            else:
                err = (p.stderr or p.stdout).decode("utf-8", errors="ignore").strip()
                raise RuntimeError(err or f"lp exit {p.returncode}")
        except Exception as exc:
            err_body = json.dumps(
                {
                    "device_id": args.device_id,
                    "pin": args.pin,
                    "status": "failed",
                    "message": str(exc)[:200],
                }
            ).encode("utf-8")
            client.request("POST", f"/api/device/jobs/{jid}/status", err_body, "application/json")
            print(f"[Bridge ❌] Lỗi {jid}: {exc}")


if __name__ == "__main__":
    main()
