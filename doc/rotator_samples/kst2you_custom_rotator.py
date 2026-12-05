#!/usr/bin/env python3
"""
kst2you_custom_rotator.py: KST2You rotator controller, Custom (JSON API) protocol.

  GET     /status    discovery probe, returns current position
  OPTIONS /station   CORS preflight
  POST    /station   {"callsign": "...", "locator": "..."}  or  {"az": .., "el": ..}

Run:  python kst2you_custom_rotator.py --home IO91WM [--port 5000]
"""
import argparse
import json
import math
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

# ── Your hardware goes here ────────────────────────────────────────────────

_state = {"az": 0.0, "el": 0.0}
_lock = threading.Lock()

def move_rotator(az: float, el: float = 0.0) -> None:
    """Send the rotator to az (0..360) and el (0..90)."""
    az, el = az % 360, max(0.0, min(90.0, el))
    with _lock:
        _state.update(az=az, el=el)
    print(f"-> rotator az={az:6.1f} el={el:4.1f}")
    # e.g. gs232.move(az, el)   (see the GS-232 example in ROTATOR_PROTOCOLS.md)

# ── Maidenhead locator -> bearing ──────────────────────────────────────────

def locator_to_latlon(loc: str) -> tuple[float, float]:
    """(lat, lon) of the centre of a 2/4/6/8/10-character Maidenhead locator."""
    loc = loc.strip().upper()
    if len(loc) % 2 or not 2 <= len(loc) <= 10:
        raise ValueError(f"bad locator {loc!r}")
    if len(loc) < 10:                    # pad to the centre, as Maidenhead.js does
        loc = (loc + "55LL55LL55LL"[len(loc) - 2:])[:10]
    a = [ord(c) - ord("A") for c in loc]
    for i in (2, 3, 6, 7):               # the digit pairs
        a[i] = int(loc[i])
    lon = a[0]*20 + a[2]*2 + a[4]/12 + a[6]/120 + a[8]/2880 - 180
    lat = a[1]*10 + a[3] + a[5]/24 + a[7]/240 + a[9]/5760 - 90
    return lat, lon

def bearing_deg(frm: tuple[float, float], to: tuple[float, float]) -> float:
    """Initial great-circle bearing from frm to to, degrees 0..360."""
    lat1, lon1 = map(math.radians, frm)
    lat2, lon2 = map(math.radians, to)
    d = lon2 - lon1
    y = math.sin(d) * math.cos(lat2)
    x = math.cos(lat1)*math.sin(lat2) - math.sin(lat1)*math.cos(lat2)*math.cos(d)
    return (math.degrees(math.atan2(y, x)) + 360) % 360

HOME = (0.0, 0.0)                        # set from --home at start-up

# ── HTTP server ────────────────────────────────────────────────────────────

CORS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Private-Network": "true",
}

class Handler(BaseHTTPRequestHandler):
    def _send(self, code, obj=None):
        body = b"" if obj is None else json.dumps(obj).encode()
        self.send_response(code)
        for k, v in CORS.items():        # on EVERY response, or detection fails
            self.send_header(k, v)
        if body:
            self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):                # CORS preflight before each POST
        self._send(204)

    def do_GET(self):
        if urlparse(self.path).path == "/status":
            with _lock:
                return self._send(200, {"ok": True, **_state})
        self._send(404, {"error": "not found"})

    def do_POST(self):
        if urlparse(self.path).path != "/station":
            return self._send(404, {"error": "not found"})
        try:
            n = int(self.headers.get("Content-Length") or 0)
            data = json.loads(self.rfile.read(n) or b"{}")
            if "az" in data:                                   # tracking form
                move_rotator(float(data["az"]), float(data.get("el") or 0))
            elif data.get("locator"):                          # station form
                az = bearing_deg(HOME, locator_to_latlon(data["locator"]))
                print(f"   {data.get('callsign') or '?'} @ {data['locator']}")
                move_rotator(az, 0.0)
            else:
                return self._send(400, {"error": "need az or locator"})
        except (ValueError, TypeError) as e:                   # includes bad JSON
            return self._send(400, {"error": str(e)})
        with _lock:
            self._send(200, {"ok": True, **_state})

    def log_message(self, *args):        # keep the console quiet
        pass

def main():
    global HOME
    p = argparse.ArgumentParser()
    p.add_argument("--home", required=True, help="your Maidenhead locator, e.g. IO91WM")
    p.add_argument("--port", type=int, default=5000,
                   help="5000, 5001, 8000, 8001 or 3000 for auto-detect")
    args = p.parse_args()
    HOME = locator_to_latlon(args.home)
    srv = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)   # loopback only
    print(f"Custom rotator API on http://localhost:{args.port}  (home {args.home.upper()})")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass

if __name__ == "__main__":
    main()
