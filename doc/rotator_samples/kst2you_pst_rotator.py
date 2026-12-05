#!/usr/bin/env python3
"""
kst2you_pst_rotator.py: KST2You rotator controller, PstRotator-compatible protocol.

  GET /PstRotator.htm?get=az             discovery probe
  GET /PstRotator.htm?az=<deg>&el=<deg>  move the rotator

Run:  python kst2you_pst_rotator.py [--port 8089]
"""
import argparse
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

# ── Your hardware goes here ────────────────────────────────────────────────

_state = {"az": 0.0, "el": 0.0}
_lock = threading.Lock()

def move_rotator(az: float, el: float | None = None) -> None:
    """Send the rotator to az (0..360) and, if given, el (0..90)."""
    az = az % 360
    with _lock:
        _state["az"] = az
        if el is not None:
            _state["el"] = max(0.0, min(90.0, el))
    print(f"-> rotator az={az:6.1f}" + (f" el={el:4.1f}" if el is not None else ""))
    # e.g. gs232.move(az, el)   (see the GS-232 example in ROTATOR_PROTOCOLS.md)

# ── HTTP server ────────────────────────────────────────────────────────────

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        u = urlparse(self.path)
        if u.path.lower() != "/pstrotator.htm":
            self.send_error(404)
            return
        q = parse_qs(u.query)
        if "az" in q:
            try:
                el = float(q["el"][0]) if "el" in q else None
                move_rotator(float(q["az"][0]), el)
            except ValueError:
                pass                     # KST2You can't see errors anyway
        # Any valid HTTP reply will do; KST2You uses no-cors and can't read it.
        # Returning the position is handy when testing with curl or a browser.
        with _lock:
            body = f"AZ:{_state['az']:.1f} EL:{_state['el']:.1f}".encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass

def main():
    p = argparse.ArgumentParser()
    p.add_argument("--port", type=int, default=8089,
                   help="8089, 8090 or 8091 for auto-detect")
    args = p.parse_args()
    srv = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)   # loopback only
    print(f"PstRotator-style API on http://127.0.0.1:{args.port}")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass

if __name__ == "__main__":
    main()
