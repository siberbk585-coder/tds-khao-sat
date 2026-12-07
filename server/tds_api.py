#!/usr/bin/env python3
"""Nhận số đo TDS và phục vụ trang khảo sát.

Khóa nằm trong biến môi trường TDS_UPLOAD_TOKEN và TDS_CLEAR_PIN, không ghi trong file này.
"""

import json
import os
import sqlite3
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

DB_PATH = os.environ.get("TDS_DB", "/var/lib/tds/readings.db")
TOKEN = os.environ.get("TDS_UPLOAD_TOKEN", "")
CLEAR_PIN = os.environ.get("TDS_CLEAR_PIN", "")
HOST = "127.0.0.1"
PORT = int(os.environ.get("TDS_PORT", "8795"))


def connect():
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    con = sqlite3.connect(DB_PATH, timeout=5)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA journal_mode=WAL")
    con.execute(
        """
        CREATE TABLE IF NOT EXISTS readings (
            id INTEGER PRIMARY KEY,
            device TEXT NOT NULL,
            seq INTEGER NOT NULL,
            boot_ms INTEGER NOT NULL,
            unix INTEGER NOT NULL,
            mv REAL NOT NULL,
            ppm REAL NOT NULL,
            range TEXT NOT NULL,
            received INTEGER NOT NULL,
            UNIQUE(device, seq, boot_ms)
        )
        """
    )
    con.execute(
        """
        CREATE TABLE IF NOT EXISTS commands (
            device TEXT PRIMARY KEY,
            op TEXT NOT NULL,
            created INTEGER NOT NULL
        )
        """
    )
    con.commit()
    return con


def row_out(row):
    return {
        "device": row["device"],
        "seq": row["seq"],
        "boot_ms": row["boot_ms"],
        "unix": row["unix"],
        "received": row["received"],
        "mv": row["mv"],
        "ppm": row["ppm"],
        "range": row["range"],
    }


CLEAR_HOLD_SEC = 45


def pending_clear(con, device):
    row = con.execute("SELECT op, created FROM commands WHERE device = ?", (device,)).fetchone()
    if not row or row["op"] != "clear":
        return False
    if int(time.time()) - int(row["created"] or 0) > CLEAR_HOLD_SEC:
        drop_pending(con, device)
        con.commit()
        return False
    return True


def set_pending_clear(con, device):
    con.execute(
        "INSERT OR REPLACE INTO commands (device, op, created) VALUES (?, 'clear', ?)",
        (device, int(time.time())),
    )


def drop_pending(con, device):
    con.execute("DELETE FROM commands WHERE device = ?", (device,))


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        print("%s %s" % (self.address_string(), fmt % args))

    def _send(self, code, payload):
        body = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/latest":
            con = connect()
            row = con.execute("SELECT * FROM readings ORDER BY id DESC LIMIT 1").fetchone()
            con.close()
            self._send(200, {"record": row_out(row) if row else None})
            return
        if parsed.path == "/history":
            limit = 2000
            query = parse_qs(parsed.query)
            if "limit" in query:
                try:
                    limit = max(1, min(5000, int(query["limit"][0])))
                except ValueError:
                    limit = 2000
            con = connect()
            rows = con.execute("SELECT * FROM readings ORDER BY id DESC LIMIT ?", (limit,)).fetchall()
            con.close()
            self._send(200, {"records": [row_out(row) for row in reversed(rows)]})
            return
        if parsed.path == "/inbox":
            query = parse_qs(parsed.query)
            device = (query.get("id") or [""])[0][:16]
            con = connect()
            flagged = pending_clear(con, device) if device else False
            con.close()
            self._send(200, {"clear": flagged})
            return
        self._send(404, {"error": "not_found"})

    def do_POST(self):
        path = urlparse(self.path).path
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self._send(400, {"error": "bad_length"})
            return
        if length <= 0 or length > 20000:
            self._send(400, {"error": "bad_length"})
            return
        try:
            body = json.loads(self.rfile.read(length))
        except json.JSONDecodeError:
            self._send(400, {"error": "bad_json"})
            return
        if path == "/clear":
            device = str(body.get("id") or "")[:16]
            pin = str(body.get("pin") or "")
            if not device or not CLEAR_PIN or pin != CLEAR_PIN:
                self._send(401, {"error": "unauthorized"})
                return
            con = connect()
            con.execute("DELETE FROM readings WHERE device = ?", (device,))
            set_pending_clear(con, device)
            con.commit()
            con.close()
            self._send(200, {"ok": True, "cleared": True, "clear": True})
            return
        if path != "/readings":
            self._send(404, {"error": "not_found"})
            return
        if not TOKEN or body.get("token") != TOKEN:
            self._send(401, {"error": "unauthorized"})
            return
        device = str(body.get("id") or "")[:16]
        if not device:
            self._send(400, {"error": "missing_id"})
            return
        con = connect()
        try:
            flagged = pending_clear(con, device)
            if body.get("op") == "clear":
                con.execute("DELETE FROM readings WHERE device = ?", (device,))
                drop_pending(con, device)
                con.commit()
                self._send(200, {"ok": True, "cleared": True, "clear": False})
                return
            if flagged:
                self._send(200, {"ok": True, "accepted": 0, "clear": True})
                return
            readings = body.get("readings") or []
            if not isinstance(readings, list) or len(readings) > 20:
                self._send(400, {"error": "bad_readings"})
                return
            now = int(time.time())
            accepted = 0
            for item in readings:
                try:
                    cursor = con.execute(
                        """
                        INSERT OR IGNORE INTO readings
                        (device, seq, boot_ms, unix, mv, ppm, range, received)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            device,
                            int(item["seq"]),
                            int(item.get("boot_ms") or 0),
                            int(item.get("unix") or 0),
                            float(item["mv"]),
                            float(item["ppm"]),
                            str(item.get("range") or "direct")[:8],
                            now,
                        ),
                    )
                except (KeyError, TypeError, ValueError):
                    continue
                if cursor.rowcount == 1:
                    accepted += 1
            con.commit()
            self._send(200, {"ok": True, "accepted": accepted, "clear": False})
        finally:
            con.close()


def main():
    if not TOKEN:
        raise SystemExit("TDS_UPLOAD_TOKEN is empty")
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
