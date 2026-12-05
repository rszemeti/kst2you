import requests
import csv
from collections import defaultdict
from io import StringIO
from google.cloud import firestore
from google.cloud import storage
import json

headers = {
    "User-Agent": "Mozilla/5.0",
    "Accept-Language": "en-US,en;q=0.5",
    "Accept-Encoding": "gzip, deflate, br",
    "Connection": "keep-alive",
    "Upgrade-Insecure-Requests": "1",
    "Referer": "https://ukrepeater.net",
}

# Columns: Band,Beacon,Frequency,Locator,Location,Lat,Lon,Antenna,
#          Heading,Power,Status,DateLastSpot
# followed by a trailer line "--- End of Beacon List BSDL <date> ---".
#
# Without a band parameter the API returns most bands in one CSV, including
# odd ones (1298, 75976, ...), but it leaves out 40 MHz. So we fetch the
# all-bands list *and* each known band, then de-duplicate.
base_url = "https://beaconspot.uk/test/api/bsdl.php"

BANDS = [40, 50, 70, 144, 432, 1296, 1297, 2320, 3400, 5760, 10368,
         24048, 47088, 76032]


def to_float(value):
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def clean(value):
    value = (value or "").strip()
    return value or None


def fetch_all_beacons():
    seen = set()
    beacons = []
    for band in [None] + BANDS:
        try:
            fetched = fetch_beacons(band)
        except Exception as e:
            print(f"Error fetching band {band or 'all'}: {e}")
            continue
        for b in fetched:
            key = (b["band"], b["callsign"], b["frequency"])
            if key not in seen:
                seen.add(key)
                beacons.append(b)
    return beacons


def fetch_beacons(band=None):
    params = {"band": band} if band else None
    response = requests.get(base_url, params=params, headers=headers, timeout=60)
    response.raise_for_status()

    reader = csv.DictReader(StringIO(response.text))
    beacons = []
    for row in reader:
        row_band = (row.get('Band') or '').strip()
        if not row_band.isdigit():  # skips blank lines and the trailer line
            continue
        if band and str(band) != row_band:
            continue
        frequency = to_float(row.get('Frequency'))
        if frequency is None or not clean(row.get('Beacon')):
            continue
        status_text = clean(row.get('Status'))
        beacons.append({
            "band": row_band,
            "callsign": row['Beacon'].strip(),
            "frequency": frequency,
            "locator": clean(row.get('Locator')),
            "location": clean(row.get('Location')),
            "lat": to_float(row.get('Lat')),
            "lon": to_float(row.get('Lon')),
            "antenna": clean(row.get('Antenna')),
            "heading": clean(row.get('Heading')),
            "power": to_float(row.get('Power')),
            "status": 'O' if status_text == 'QRV' else 'X',
            "status_text": status_text,
            "date_last_spot": clean(row.get('DateLastSpot')),
        })
    return beacons


def update_firestore(beacons, band):
    db = firestore.Client()
    collection = db.collection('beacons')

    # Delete existing documents for that band
    existing_docs = collection.where("band", "==", str(band)).stream()
    for doc in existing_docs:
        doc.reference.delete()

    for beacon in beacons:
        doc_id = f"{beacon['band']}_{beacon['callsign'].replace('/', '_')}"
        collection.document(doc_id).set(beacon)


def upload_summary_to_bucket(data, bucket_name, filename):
    storage_client = storage.Client()
    bucket = storage_client.bucket(bucket_name)
    blob = bucket.blob(filename)

    json_str = json.dumps(data, indent=4)
    blob.upload_from_string(json_str, content_type='application/json')
    print(f"Uploaded JSON summary to gs://{bucket_name}/{filename}")


def main(request):
    all_collected_beacons = fetch_all_beacons()
    print(f"Fetched {len(all_collected_beacons)} beacons")
    if not all_collected_beacons:
        # Don't wipe the published list if the upstream feed is empty/broken
        return "No beacons fetched", 502

    by_band = defaultdict(list)
    for b in all_collected_beacons:
        by_band[b["band"]].append(b)

    for band, beacons in sorted(by_band.items(), key=lambda kv: int(kv[0])):
        try:
            print(f"Band {band}: {len(beacons)} beacons")
            update_firestore(beacons, band)
        except Exception as e:
            print(f"Error updating band {band}: {e}")

    # Full beacon list. "comment" is kept (same as "location") so older
    # clients that read it keep working.
    all_beacons_summary = [
        {**b, "comment": b["location"]}
        for b in all_collected_beacons
    ]

    upload_summary_to_bucket(
        data=all_beacons_summary,
        bucket_name="kst2you",
        filename="BeaconList.json"
    )

    print("Beacon update complete")
    return "OK"
