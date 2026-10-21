#!/usr/bin/env python3
"""Attach What to Test notes to the latest processing/ready Cirrus build."""
import argparse, json, os, sys, time, urllib.request
from pathlib import Path
import jwt

def token():
    kid = os.environ["APP_STORE_CONNECT_API_KEY_ID"]
    iss = os.environ["APP_STORE_CONNECT_ISSUER_ID"]
    key = os.environ["APP_STORE_CONNECT_API_PRIVATE_KEY"]
    now = int(time.time())
    return jwt.encode(
        {"iss": iss, "iat": now, "exp": now + 1200, "aud": "appstoreconnect-v1"},
        key, algorithm="ES256", headers={"kid": kid, "typ": "JWT"},
    )

def api(method, path, body=None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(
        f"https://api.appstoreconnect.apple.com{path}",
        data=data, method=method,
        headers={"Authorization": f"Bearer {token()}", "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req) as r:
        raw = r.read()
        return json.loads(raw) if raw else {}

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--notes-file", required=True)
    ap.add_argument("--bundle-id", required=True)
    args = ap.parse_args()
    notes = Path(args.notes_file).read_text()[:4000]
    apps = api("GET", f"/v1/apps?filter[bundleId]={args.bundle_id}&limit=1")
    app_id = apps["data"][0]["id"]
    # Poll builds briefly
    for _ in range(30):
        builds = api("GET", f"/v1/builds?filter[app]={app_id}&sort=-uploadedDate&limit=5")
        for b in builds.get("data", []):
            bid = b["id"]
            # localization
            locs = api("GET", f"/v1/builds/{bid}/betaBuildLocalizations")
            if locs.get("data"):
                loc_id = locs["data"][0]["id"]
                api("PATCH", f"/v1/betaBuildLocalizations/{loc_id}", {
                    "data": {"type": "betaBuildLocalizations", "id": loc_id,
                             "attributes": {"whatsNew": notes}}
                })
                print("updated notes for", bid, b.get("attributes", {}).get("version"))
                return
            else:
                created = api("POST", "/v1/betaBuildLocalizations", {
                    "data": {"type": "betaBuildLocalizations",
                             "attributes": {"locale": "en-US", "whatsNew": notes},
                             "relationships": {"build": {"data": {"type": "builds", "id": bid}}}}
                })
                print("created notes", created.get("data", {}).get("id"))
                return
        time.sleep(20)
    print("no build found yet", file=sys.stderr)
    sys.exit(1)

if __name__ == "__main__":
    main()
