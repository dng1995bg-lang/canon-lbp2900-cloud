"""Automated end-to-end API tests for Canon LBP 2900 Cloud Print & Web Flasher."""

from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

# Isolate SQLite DB and job files in a temporary directory before importing server
_TMP = tempfile.TemporaryDirectory()
os.environ["DATA_DIR"] = _TMP.name

import server  # noqa: E402


class CloudPrintServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        server.init_db()
        cls.client = TestClient(server.app)

    def test_health_get_and_head(self) -> None:
        r_get = self.client.get("/api/health")
        self.assertEqual(r_get.status_code, 200)
        body = r_get.json()
        self.assertTrue(body["ok"])
        self.assertEqual(body["service"], "canon-lbp2900-cloud")

        r_head = self.client.head("/api/health")
        self.assertEqual(r_head.status_code, 200)

    def test_full_remote_print_lifecycle(self) -> None:
        did = "LBP2900-AA11BB"
        pin = "654321"

        # 1. ESP32 polls for the first time and registers itself
        poll1 = self.client.post(
            "/api/device/poll",
            json={
                "device_id": did,
                "pin": pin,
                "firmware": "Cloud-30/12/2026",
                "printer_connected": True,
                "printer_busy": False,
                "printer_name": "Canon LBP2900",
                "ip": "192.168.1.55",
                "rssi": -54,
                "free_heap": 180000,
                "free_psram": 6800000,
            },
        )
        self.assertEqual(poll1.status_code, 200)
        self.assertIsNone(poll1.json()["job"])

        # 2. Wrong PIN must be rejected with 403
        bad_pair = self.client.post("/api/portal/pair", json={"device_id": did, "pin": "000000"})
        self.assertEqual(bad_pair.status_code, 403)

        # 3. Correct PIN pairs cleanly
        good_pair = self.client.post("/api/portal/pair", json={"device_id": did, "pin": pin})
        self.assertEqual(good_pair.status_code, 200)
        self.assertTrue(good_pair.json()["device"]["online"])
        self.assertTrue(good_pair.json()["device"]["printer_connected"])

        # 4. Invalid URF payload must be rejected
        bad_urf = self.client.post(
            "/api/portal/jobs/upload",
            headers={"X-Device-Id": did, "X-Device-Pin": pin},
            files={"file": ("bad.urf", b"NOT_URF_DATA", "image/urf")},
            data={"name": "Bad Doc", "pages": "1", "copies": "1", "paper": "A4", "dpi": "600"},
        )
        self.assertEqual(bad_urf.status_code, 400)

        # 5. Valid UNIRAST URF upload queues job
        urf_payload = b"UNIRAST\x00\x00\x00\x00\x01" + bytes(32) + b"\x00\x80"
        up = self.client.post(
            "/api/portal/jobs/upload",
            headers={"X-Device-Id": did, "X-Device-Pin": pin},
            files={"file": ("hop-dong.urf", urf_payload, "image/urf")},
            data={"name": "Hợp đồng.pdf", "pages": "1", "copies": "1", "paper": "A4", "dpi": "600"},
        )
        self.assertEqual(up.status_code, 200)
        job_id = up.json()["job"]["id"]
        self.assertEqual(up.json()["job"]["status"], "pending")

        # 6. ESP32 polls again and receives the queued job
        poll2 = self.client.post(
            "/api/device/poll",
            json={"device_id": did, "pin": pin, "printer_connected": True, "printer_busy": False},
        )
        self.assertEqual(poll2.status_code, 200)
        self.assertEqual(poll2.json()["job"]["id"], job_id)
        self.assertEqual(poll2.json()["job"]["size"], len(urf_payload))

        # 7. ESP32 downloads the exact URF payload
        dl = self.client.get(
            f"/api/device/jobs/{job_id}/data",
            headers={"X-Device-Id": did, "X-Device-Pin": pin},
        )
        self.assertEqual(dl.status_code, 200)
        self.assertEqual(dl.content, urf_payload)

        # 8. ESP32 marks job completed -> temp file must be cleaned up
        st = self.client.post(
            f"/api/device/jobs/{job_id}/status",
            json={"device_id": did, "pin": pin, "status": "completed", "message": "In xong!"},
        )
        self.assertEqual(st.status_code, 200)

        # Payload should now return 404 (deleted for privacy)
        dl_after = self.client.get(
            f"/api/device/jobs/{job_id}/data",
            headers={"X-Device-Id": did, "X-Device-Pin": pin},
        )
        self.assertEqual(dl_after.status_code, 404)

    def test_remote_testpage_and_cancel(self) -> None:
        did = "LBP2900-CC22DD"
        pin = "998877"
        self.client.post("/api/device/poll", json={"device_id": did, "pin": pin, "printer_connected": True})

        tp = self.client.post("/api/portal/jobs/testpage", headers={"X-Device-Id": did, "X-Device-Pin": pin})
        self.assertEqual(tp.status_code, 200)
        jid = tp.json()["job"]["id"]
        self.assertEqual(tp.json()["job"]["format"], "testpage")

        cancel = self.client.post(
            f"/api/portal/jobs/{jid}/cancel", headers={"X-Device-Id": did, "X-Device-Pin": pin}
        )
        self.assertEqual(cancel.status_code, 200)

    def test_firmware_catalog_and_static_ui(self) -> None:
        cat = self.client.get("/api/firmwares/catalog")
        self.assertEqual(cat.status_code, 200)
        profiles = cat.json()["profiles"]
        self.assertGreaterEqual(len(profiles), 1)

        # Download first firmware part
        first_url = profiles[0]["parts"][0]["url"]
        dl = self.client.get(first_url)
        self.assertEqual(dl.status_code, 200)
        self.assertGreater(len(dl.content), 1000)

        # Root index.html loads cleanly
        idx = self.client.get("/")
        self.assertEqual(idx.status_code, 200)
        self.assertIn("Canon LBP 2900 Cloud Studio", idx.text)


if __name__ == "__main__":
    unittest.main()
