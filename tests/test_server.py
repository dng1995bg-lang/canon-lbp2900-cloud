"""Automated end-to-end API tests for Canon LBP 2900 Cloud Print & Web Flasher."""

from __future__ import annotations

import os
import tempfile
import unittest

from fastapi.testclient import TestClient

_TMP = tempfile.TemporaryDirectory()
os.environ["DATA_DIR"] = _TMP.name

import server  # noqa: E402


class CloudPrintServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        server.init_db()
        cls.client = TestClient(server.app)

    def _login(self, username: str = "admin", password: str = "canon2900") -> TestClient:
        c = TestClient(server.app)
        r = c.post("/api/auth/login", json={"username": username, "password": password, "remember": True})
        self.assertEqual(r.status_code, 200)
        self.assertTrue(r.json()["authenticated"])
        return c

    def test_health_get_and_head(self) -> None:
        r_get = self.client.get("/api/health")
        self.assertEqual(r_get.status_code, 200)
        self.assertTrue(r_get.json()["ok"])
        self.assertEqual(self.client.head("/api/health").status_code, 200)

    def test_auth_gate_and_admin_settings(self) -> None:
        anon = TestClient(server.app)
        st = anon.get("/api/auth/status")
        self.assertEqual(st.status_code, 200)
        self.assertFalse(st.json()["authenticated"])

        # Unauthenticated portal access must be blocked (401)
        blocked = anon.post("/api/portal/pair", json={"device_id": "LBP2900-112233", "pin": "123456"})
        self.assertEqual(blocked.status_code, 401)

        # Wrong password returns 401
        bad = anon.post("/api/auth/login", json={"username": "admin", "password": "wrong"})
        self.assertEqual(bad.status_code, 401)

        # Correct login succeeds & allows updating site settings
        authed = self._login("admin", "canon2900")
        upd = authed.post(
            "/api/admin/settings",
            json={
                "site_title": "Máy In Canon Văn Phòng",
                "default_dpi": 300,
                "default_paper": "A5",
            },
        )
        self.assertEqual(upd.status_code, 200)
        self.assertEqual(upd.json()["settings"]["site_title"], "Máy In Canon Văn Phòng")
        self.assertEqual(upd.json()["settings"]["default_dpi"], 300)

        # Reset back for subsequent tests
        authed.post(
            "/api/admin/settings",
            json={"site_title": "Canon LBP 2900 Cloud Studio", "default_dpi": 600, "default_paper": "A4"},
        )

    def test_full_remote_print_lifecycle(self) -> None:
        did = "LBP2900-AA11BB"
        pin = "654321"
        authed = self._login()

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

        # 2. Wrong device PIN must be rejected with 403
        bad_pair = authed.post("/api/portal/pair", json={"device_id": did, "pin": "000000"})
        self.assertEqual(bad_pair.status_code, 403)

        # 3. Correct PIN pairs cleanly
        good_pair = authed.post("/api/portal/pair", json={"device_id": did, "pin": pin})
        self.assertEqual(good_pair.status_code, 200)
        self.assertTrue(good_pair.json()["device"]["online"])

        # 4. Invalid URF payload rejected
        bad_urf = authed.post(
            "/api/portal/jobs/upload",
            headers={"X-Device-Id": did, "X-Device-Pin": pin},
            files={"file": ("bad.urf", b"NOT_URF_DATA", "image/urf")},
            data={"name": "Bad Doc", "pages": "1", "copies": "1", "paper": "A4", "dpi": "600"},
        )
        self.assertEqual(bad_urf.status_code, 400)

        # 5. Valid UNIRAST URF upload queues job
        urf_payload = b"UNIRAST\x00\x00\x00\x00\x01" + bytes(32) + b"\x00\x80"
        up = authed.post(
            "/api/portal/jobs/upload",
            headers={"X-Device-Id": did, "X-Device-Pin": pin},
            files={"file": ("hop-dong.urf", urf_payload, "image/urf")},
            data={"name": "Hợp đồng.pdf", "pages": "1", "copies": "1", "paper": "A4", "dpi": "600"},
        )
        self.assertEqual(up.status_code, 200)
        job_id = up.json()["job"]["id"]

        # 6. ESP32 polls & downloads exact URF bytes
        poll2 = self.client.post(
            "/api/device/poll",
            json={"device_id": did, "pin": pin, "printer_connected": True, "printer_busy": False},
        )
        self.assertEqual(poll2.json()["job"]["id"], job_id)
        dl = self.client.get(
            f"/api/device/jobs/{job_id}/data",
            headers={"X-Device-Id": did, "X-Device-Pin": pin},
        )
        self.assertEqual(dl.status_code, 200)
        self.assertEqual(dl.content, urf_payload)

        # 7. ESP32 completes job -> payload file deleted for privacy
        st = self.client.post(
            f"/api/device/jobs/{job_id}/status",
            json={"device_id": did, "pin": pin, "status": "completed", "message": "In xong!"},
        )
        self.assertEqual(st.status_code, 200)
        self.assertEqual(
            self.client.get(f"/api/device/jobs/{job_id}/data", headers={"X-Device-Id": did, "X-Device-Pin": pin}).status_code,
            404,
        )

    def test_firmware_catalog_and_static_ui(self) -> None:
        cat = self.client.get("/api/firmwares/catalog")
        self.assertEqual(cat.status_code, 200)
        profiles = cat.json()["profiles"]
        self.assertEqual(len(profiles), 4)
        self.assertEqual(profiles[0]["id"], "canon-lbp2900-cloud")

        idx = self.client.get("/")
        self.assertEqual(idx.status_code, 200)
        self.assertIn("lockOverlay", idx.text)

    def test_long_poll_instant_wakeup_latency(self) -> None:
        import asyncio
        import time

        did = "LBP2900-FAST01"
        pin = "112233"
        authed = self._login()

        # Register device first
        r0 = self.client.post("/api/device/poll", json={"device_id": did, "pin": pin, "printer_connected": True})
        self.assertEqual(r0.status_code, 200)

        async def run_instant_check() -> float:
            req = server.DevicePollRequest(device_id=did, pin=pin, printer_connected=True, printer_busy=False)
            poll_task = asyncio.create_task(server.device_poll(req, wait=10))
            await asyncio.sleep(0.05)  # Ensure ESP32 waiter is parked on asyncio.Event
            t0 = time.perf_counter()
            urf_payload = b"UNIRAST\x00\x00\x00\x00\x01" + bytes(32) + b"\x00\x80"
            # Enqueue job via FastAPI TestClient in worker thread while event loop serves poll_task
            up = await asyncio.to_thread(
                authed.post,
                "/api/portal/jobs/upload",
                headers={"X-Device-Id": did, "X-Device-Pin": pin},
                files={"file": ("instant.urf", urf_payload, "image/urf")},
                data={"name": "Instant Doc", "pages": "1", "copies": "1", "paper": "A4", "dpi": "300"},
            )
            self.assertEqual(up.status_code, 200)
            res = await poll_task
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            self.assertIsNotNone(res["job"])
            self.assertEqual(res["job"]["name"], "Instant Doc")
            return elapsed_ms

        ms = asyncio.run(run_instant_check())
        self.assertLess(ms, 500.0, f"Long-poll wakeup took {ms:.1f} ms (expected < 500 ms)")


if __name__ == "__main__":
    unittest.main()
