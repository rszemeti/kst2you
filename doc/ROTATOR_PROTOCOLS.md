# KST2You Rotator Control Protocols

KST2You can point your antenna rotator at a station, a beacon, or (in the Scatter tab) at an aircraft that's in the scatter path. It does this by sending plain HTTP requests from the browser to a small web server running on your own PC. That server then drives the rotator.

KST2You speaks two protocols:

| Protocol | Selected as | Host it calls | Ports it probes | Data it sends |
|---|---|---|---|---|
| **Custom (JSON API)** | `Custom` | `http://localhost` | 5000, 5001, 8000, 8001, 3000 | JSON over `POST` |
| **PstRotator-compatible** | `PstRotator` | `http://127.0.0.1` | 8089, 8090, 8091 | Query string over `GET` |

If you are writing your own controller, **the Custom protocol is the better choice.** It is the only one where KST2You can actually read the server's replies. It can also send the target callsign and locator, so your controller can work out the bearing itself. The PstRotator protocol is described as well, so that you can copy the PstRotator interface if you'd rather do that.

Everything below was checked against the KST2You source ([scatter.js](../docs/assets/js/scatter.js), the "Rotator server discovery", `rotatorPointTo` and "Rotator tracking" sections).

---

## 1. How KST2You finds your controller

You choose a rotator type under **Settings → Rotator**:

| Setting | Behaviour |
|---|---|
| `Auto-detect` (default) | Probes the Custom ports first, then the PstRotator ports. The first one that answers is used. |
| `None` | Rotator control is turned off. |
| `Custom` | Probes only the port you entered, or the default Custom ports if you left it blank. |
| `PstRotator` | Probes only the port you entered, or the default PstRotator ports if you left it blank. |

Things to know:

- **Probing only happens when the page loads** and whenever you change the rotator setting. If you start your controller after KST2You has loaded, reload the page or change the setting again.
- **Each probe gives up after 800 ms.** Your server must answer quickly.
- When a controller is found, the status line in the Scatter tab shows `Rotator: …` in green, and **⟳ Rotate** buttons appear in the chat popup, the beacon popups, the user list, and the Scatter target panel.
- Once one controller is found, KST2You stops looking. With Auto-detect, a Custom server on port 5000 always wins over a PstRotator one on port 8089.

### Browser security, which affects both protocols

KST2You is a public HTTPS site, and your controller is on `localhost`. Browsers allow that combination but add some rules:

- **Mixed content:** Chrome, Edge and Firefox treat `http://localhost` and `http://127.0.0.1` as trusted, so an HTTPS page may call them over plain HTTP. Safari has been stricter here in the past. If Safari won't connect, try Chrome or Firefox.
- **Local network access prompt:** recent versions of Chrome and Edge may ask *"kst2you wants to access devices on your local network"* the first time. The user must click **Allow**.
- **CORS (Custom protocol only):** KST2You reads the response, so your server must send CORS headers and must answer the `OPTIONS` preflight request. See §2.4.
- **Bind to loopback only.** Listen on `127.0.0.1` (and, if you like, `::1`), not on `0.0.0.0`. Otherwise anyone on your LAN can turn your antenna.

---

## 2. Custom (JSON API) protocol

### 2.1 Endpoints

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/status` | Discovery probe. Any **2xx** response counts as "found". The body is ignored. |
| `OPTIONS` | `/station` | CORS preflight that the browser sends automatically before every `POST`. |
| `POST` | `/station` | Rotator command. The body is JSON in one of two forms (below). |

The base URL is `http://localhost:<port>`. KST2You uses **the first port that answers**, in this order: `5000, 5001, 8000, 8001, 3000`, or just the single port set in Settings.

### 2.2 `POST /station`: "point at station" form

This is sent when the user clicks **⟳ Rotate** for a station or beacon (chat popup, beacon popup, user list, Scatter target).

```http
POST /station HTTP/1.1
Host: localhost:5000
Content-Type: application/json
Origin: https://<kst2you site>

{"callsign":"DL1ABC","locator":"JO62QM"}
```

| Field | Type | Notes |
|---|---|---|
| `callsign` | string | Target callsign as shown in KST2You. May contain `/P` and similar suffixes, and may be `""` when the target came from a locator alone (Scatter tab). |
| `locator` | string | The target's Maidenhead locator: usually 6 characters, sometimes 4, 8 or 10. Upper or lower case. |

**KST2You does not send your own locator or a bearing in this form.** Your controller must know its home locator and compute the azimuth itself (the sample controller in §2.6 shows how). This lets the controller use its own, more accurate home position, and handle any offset or calibration you need.

Elevation is not specified. Treat it as 0°, or leave elevation where it is.

### 2.3 `POST /station`: "az/el" form

This is sent every **5 seconds** while aircraft-scatter **Track** mode is active. The values are the azimuth and elevation from your station to the aircraft that is currently being tracked.

```http
POST /station HTTP/1.1
Content-Type: application/json

{"az":123.456789,"el":4.2}
```

| Field | Type | Notes |
|---|---|---|
| `az` | number | Azimuth in degrees, 0–360, true north. Full float precision, not rounded. |
| `el` | number | Elevation in degrees. Never negative (KST2You clamps it to `>= 0`). It is `0` if unknown. |

**Tell the two forms apart by their keys:** if `az` is present, it's the az/el form; if `locator` is present, it's the station form. No other forms are sent today. Ignore any extra keys, so that future versions don't break your controller.

### 2.4 Responses and CORS

KST2You ignores the body and the status code of `POST /station`, and it does not retry. Requests are fire-and-forget. Even so, return a quick `200` with a small JSON body; it makes debugging easier.

**The CORS headers are not optional.** KST2You probes `/status` with a normal (CORS) fetch, so without these headers the probe fails and the controller is never detected. Because the `POST` sends `Content-Type: application/json`, the browser also sends an `OPTIONS` preflight first, and that preflight must succeed.

Send these headers on **every** response (`GET /status`, `OPTIONS`, `POST`):

```
Access-Control-Allow-Origin: *
Access-Control-Allow-Methods: GET, POST, OPTIONS
Access-Control-Allow-Headers: Content-Type
Access-Control-Allow-Private-Network: true
```

`Access-Control-Allow-Private-Network` is harmless, and older Chrome builds need it when a public site calls `localhost`. You can replace `*` with KST2You's exact origin if you want to lock the server down.

### 2.5 Request sequence

```
Page load / settings change
  Browser ──GET /status──────────────▶ controller   (800 ms timeout)
  Browser ◀──200 + CORS headers─────── controller   → "Rotator: Custom :5000"

User clicks ⟳ Rotate on DL1ABC
  Browser ──OPTIONS /station─────────▶ controller   (preflight)
  Browser ◀──204 + CORS headers─────── controller
  Browser ──POST /station {callsign, locator}──▶    → controller works out bearing, turns rotator

Track mode on (every 5 s)
  Browser ──POST /station {az, el}───▶ controller   → turns rotator
```

### 2.6 Sample controller (Python)

**File:** [`rotator_samples/kst2you_custom_rotator.py`](rotator_samples/kst2you_custom_rotator.py)

This is a complete, standalone Custom-protocol controller that uses only the Python standard library. Run it with your home locator:

```
python kst2you_custom_rotator.py --home IO91WM            # listens on localhost:5000
python kst2you_custom_rotator.py --home IO91WM --port 8000
```

Replace the body of `move_rotator()` with code that drives your hardware (§4 has a GS-232 serial example).

The bearing maths for the "station" form is the same as KST2You's own `Maidenhead.js`. A short locator is padded out to the centre of its square, and the result is the initial great-circle bearing from your home locator. For example, IO91WM → JO62QM (London → Berlin) gives 77.8°.

```python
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
```

Notes:

- **Ports:** with Auto-detect, KST2You only finds the controller on 5000, 5001, 8000, 8001 or 3000. For any other port, choose `Custom` in Settings and enter it there.
- **`localhost` vs `127.0.0.1`:** KST2You calls this server as `localhost`. Most systems resolve that to `127.0.0.1`. If yours resolves it to `::1` first and the browser doesn't fall back, add a second listener on `::1`.
- **Users never see errors.** KST2You ignores the reply to `POST /station`, so the `400` responses are only there to help you debug with `curl`.

---

## 3. PstRotator-compatible protocol

This matches the HTTP interface of [PstRotator](https://www.qsl.net/yo3dmu/index_Page346.htm), so KST2You works with PstRotator straight away. To emulate it in your own controller, you need just one URL.

### 3.1 Endpoint

| Method | Path and query | Purpose |
|---|---|---|
| `GET` | `/PstRotator.htm?get=az` | Discovery probe |
| `GET` | `/PstRotator.htm?az=<deg>&el=<deg>` | Rotator command |

The base URL is `http://127.0.0.1:<port>` (note: `127.0.0.1`, not `localhost`). Ports are tried in the order `8089, 8090, 8091`, or just the one set in Settings.

### 3.2 Behaviour

- KST2You makes all PstRotator requests with `fetch(..., {mode: 'no-cors'})`, because PstRotator does not send CORS headers. As a result:
  - **KST2You cannot see your response.** The status code, the body and any headers are all invisible to it.
  - Discovery succeeds as long as **anything** accepts the TCP connection and returns a valid HTTP response within 800 ms, even a `404`. Discovery fails only when the connection is refused or times out.
  - You do not need any CORS headers, and no preflight is sent.
- **Point at station:** `?az=<bearing>&el=0`. KST2You computes the bearing itself from your KST locator to the target's locator, using great-circle bearing between locator centres, with one decimal place (e.g. `az=73.4`). Elevation is always `0`.
- **Track mode:** `?az=<az>&el=<el>` every 5 s, both values with one decimal place (e.g. `az=123.5&el=4.2`), and `el >= 0`.
- No callsign or locator is sent. Because KST2You does the maths, the bearing is based on the locator you logged in to KST with, not a more exact position.

### 3.3 Example requests

```
GET /PstRotator.htm?get=az              ← probe (response ignored)
GET /PstRotator.htm?az=73.4&el=0        ← point at station
GET /PstRotator.htm?az=123.5&el=4.2     ← tracking aircraft
```

The real PstRotator also accepts other query parameters. KST2You only ever sends the ones above.

### 3.4 Sample controller (Python)

**File:** [`rotator_samples/kst2you_pst_rotator.py`](rotator_samples/kst2you_pst_rotator.py)

This is a complete, standalone controller that copies the part of PstRotator's interface that KST2You uses. It needs only the Python standard library:

```
python kst2you_pst_rotator.py              # listens on 127.0.0.1:8089
python kst2you_pst_rotator.py --port 8090
```

Replace the body of `move_rotator()` with code that drives your hardware (§4). KST2You does all the bearing maths for this protocol, so the controller doesn't need to know your locator.

```python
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
```

Notes:

- **Auto-detect prefers Custom.** If a Custom controller is also running on one of its ports, KST2You uses that one instead. Choose `PstRotator` in Settings to force this protocol.
- **Don't run it alongside the real PstRotator** on the same port; only one program can listen on a port.
- **Detection only tells KST2You that the port is open.** The probe can't read the reply, so KST2You will "find" any web server on 8089–8091, even one that isn't a rotator controller.

---

## 4. Example hardware back-end: Yaesu GS-232A/B (serial)

**File:** [`rotator_samples/gs232.py`](rotator_samples/gs232.py)

Many rotator interfaces accept GS-232 commands (Yaesu GS-232, ERC, K3NG, and others). This back-end works with either sample controller. It uses `pyserial` (`pip install pyserial`):

```python
"""
gs232.py: minimal Yaesu GS-232A/B serial back-end for the KST2You sample controllers.

Many rotator interfaces accept GS-232 commands (Yaesu GS-232, ERC, K3NG, ...).
Needs pyserial:  pip install pyserial

Use from a sample controller's move_rotator():

    from gs232 import GS232
    gs232 = GS232("COM3")        # or "/dev/ttyUSB0"
    ...
    gs232.move(az, el)           # or gs232.move(az) for azimuth-only rotators
"""
import serial


class GS232:
    def __init__(self, port="COM3", baud=9600):
        self.ser = serial.Serial(port, baud, timeout=1)

    def move(self, az: float, el: float | None = None) -> None:
        az = int(round(az)) % 360
        if el is None:
            cmd = f"M{az:03d}\r"                          # azimuth only
        else:
            cmd = f"W{az:03d} {int(round(el)):03d}\r"     # az + el (GS-232B / G-5500)
        self.ser.write(cmd.encode("ascii"))

    def position(self) -> str:
        self.ser.reset_input_buffer()
        self.ser.write(b"C2\r")                           # returns e.g. "AZ=123  EL=004"
        return self.ser.readline().decode("ascii", "replace").strip()
```

To use it, put `gs232.py` next to the controller and call it from `move_rotator()`:

```python
from gs232 import GS232
gs232 = GS232("COM3")       # or "/dev/ttyUSB0"

def move_rotator(az, el=0.0):
    ...
    gs232.move(az, el)       # or gs232.move(az) for an azimuth-only rotator
```

**Rate limiting:** Track mode sends a command every 5 s, and a user can click Rotate repeatedly. If your rotator dislikes frequent commands, ignore changes smaller than its resolution (e.g. < 2°), and don't send a new target while it is still moving.

---

## 5. Testing without KST2You

```bash
# Custom protocol: start kst2you_custom_rotator.py --home <your locator> first
curl -i http://localhost:5000/status
curl -i -X OPTIONS http://localhost:5000/station \
     -H "Origin: https://example.org" -H "Access-Control-Request-Method: POST" \
     -H "Access-Control-Request-Headers: content-type"
curl -i -X POST http://localhost:5000/station -H "Content-Type: application/json" \
     -d '{"callsign":"DL1ABC","locator":"JO62QM"}'
curl -i -X POST http://localhost:5000/station -H "Content-Type: application/json" \
     -d '{"az":123.4,"el":4.2}'

# PstRotator protocol: start kst2you_pst_rotator.py first
curl -i "http://127.0.0.1:8089/PstRotator.htm?get=az"
curl -i "http://127.0.0.1:8089/PstRotator.htm?az=73.4&el=0"
```

Then open KST2You, go to **Settings → Rotator**, and check that the Scatter tab status line shows `Rotator: Custom :5000` (or `PstRotator :8089`) in green. Then click **⟳ Rotate** on any station that has a locator. If nothing is detected, open the browser's developer console: CORS errors there mean a header from §2.4 is missing.
