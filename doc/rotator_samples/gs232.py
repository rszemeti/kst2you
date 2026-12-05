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
