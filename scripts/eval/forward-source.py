"""Rebuild the small time desk snapshot with Python >= 3.9, standard library only.

Explicitly online. The plan and grader never import or invoke this file.
Read only pinned data members in memory. Never extract or run archive code.
"""
import argparse
import hashlib
import http.client
import io
import json
import re
import tarfile
import urllib.error
import urllib.request
import zipfile
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo


ROOT = Path(__file__).resolve().parent
START = datetime(2026, 10, 31, tzinfo=timezone.utc)
END = datetime(2026, 11, 3, tzinfo=timezone.utc)
LICENSE = "0613408568889f5739e5ae252b722a2659c02002839ad970a63dc5e9174b27cf"
# IANA data archive SHA-256, CPython tzdata release, PyPI wheel path and SHA-256.
PINS = {
    "2026b": ("114543d9f19a6bfeb5bca43686aea173d38755a3db1f2eec112647ae92c6f544",
              "2026.2", "ce/e4/dccd7f47c4b64213ac01ef921a1337ee6e30e8c6466046018326977efd95",
              "bbe9af844f658da81a5f95019480da3a89415801f6cc966806612cc7169bffe7"),
    "2026c": ("e4a178a4477f3d0ea77cc31828ff72aa38feff8d61aa13e7e99e142e9d902be4",
              "2026.3", "e5/6d/b53b99a9f2766d095985947a5782f1702cabb129a34f7a802d7197af832f",
              "dc096730c87af6cab1b171c9d532be840741ff5d459015e7f6947bd7d7e54931"),
    "2026d": ("0cb2aa8e333c3dc049badc42a0c61f21987b8cd44e107fa900bad764aacc7767",
              "2026.4", "f9/bc/8737e8d54cf51106118039b83f485a4783112fab49ea9d044b234978a46e",
              "c2169a8b0a7a5e9674da5a135ccdfb2b3e671b333ed9fed17b41f73c34476e81"),
    "2026e": ("b26882805f26aac59d5b222978e6580484b834ccdc98be89df2f05a6dc53a652",
              "2026.5", "94/21/1e5995a1c920cce14e4bffae20c665ec10e7ed03ab25e006cd741092b718",
              "b683bd1b6659ddcd810ff02ad09ba821d4bf1065072805063eb35c49617905ac"),
    "2026f": ("01b4a91cec5167ed48c11e8ab78f2048cead78ce94b0cafcad0ae8c5a3044d3d",
              "2026.6", "0a/66/9a06c2227fedfd4919f0eaaa8b94377d9730882a7e4f95823c9a331ab5e1",
              "0a10eec6e13ef16b627fabed9a5f2ba61a62b1c67f327305f4e7e412a70b4aec"),
}
ZONES = {
    "America/Vancouver": ("northamerica", "Canada"),
    "America/Edmonton": ("northamerica", "Canada"),
    "America/Inuvik": ("northamerica", "Canada"),
    "America/Winnipeg": ("northamerica", "Canada"),
    "America/Toronto": ("northamerica", "Canada"),
    "America/St_Johns": ("northamerica", "Canada"),
    "America/Havana": ("northamerica", "Cuba"),
    "Africa/Casablanca": ("africa", "Morocco"),
    "Pacific/Kiritimati": ("australasia", None),
}
LINKS = {"Canada/Pacific", "Canada/Mountain", "America/Yellowknife",
         "Canada/Central", "Canada/Eastern", "Canada/Newfoundland", "Cuba"}


def require(ok, detail):
    if not ok:
        raise ValueError(detail)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def fetch(url, checksum):
    for n in range(3):
        try:
            with urllib.request.build_opener(NoRedirect).open(url, timeout=30) as response:
                require(response.status == 200, "Unexpected HTTP status")
                length = response.headers.get("Content-Length")
                data = response.read(1_000_000)
                if length is not None and len(data) != int(length):
                    raise OSError("Incomplete download")
            break
        except urllib.error.HTTPError:
            raise
        except (OSError, http.client.IncompleteRead):
            if n == 2:
                raise
    require(hashlib.sha256(data).hexdigest() == checksum, "Unpinned archive " + url)
    return io.BytesIO(data)


def records(text):
    for line, raw in enumerate(text.splitlines(), 1):
        fields = raw.partition("#")[0].split()
        if fields:
            yield line, fields


def evidence(text, name, family):
    current, zone, rules = None, [], []
    for number, row in records(text):
        if row[0] == "Rule":
            if row[1] == family and ((family == "Canada" and row[2] == "2007")
                                     or (family == "Morocco" and row[2] == "2026")
                                     or (family == "Cuba" and row[2] in ("2012", "2013", "2027")
                                         and row[5] in ("Nov", "Mar"))):
                rules.append([number, " ".join(row)])
            continue
        if row[0] == "Zone":
            current = row[1]
            row = row[2:]
        if current == name and row[0] != "Link" and (len(row) == 3 or row[3] == "2026"):
            zone.append([number, " ".join(row)])
    require(zone and (family is None or rules), "Incomplete rows " + name)
    return zone + rules


def utc(dt):
    return dt.strftime("%Y-%m-%dT%H:%MZ")


def offsets(wheel, name):
    # Titling uses minute resolution. Compute each UTC minute, never the
    # machine's local clock or a guessed conversion of an ambiguous wall time.
    raw = wheel.read("tzdata/zoneinfo/" + name)
    zone = ZoneInfo.from_file(io.BytesIO(raw), key=name)
    segments = []
    instant = START
    while instant < END:
        seconds = instant.astimezone(zone).utcoffset().total_seconds()
        require(seconds % 60 == 0, "Subminute offset")
        minutes = int(seconds / 60)
        if not segments or minutes != segments[-1][1]:
            segments.append([utc(instant), minutes])
        instant += timedelta(minutes=1)
    return segments


def release(version):
    sha, wheel_version, path, compiled_sha = PINS[version]
    raw = fetch("https://data.iana.org/time-zones/releases/tzdata" + version + ".tar.gz", sha)
    with tarfile.open(fileobj=raw, mode="r:gz") as archive:
        files = {name: archive.extractfile(name).read().decode("utf-8")
                 for name in ("version", "LICENSE", "NEWS", "backward", "northamerica", "africa", "australasia")}
    require(files["version"].strip() == version, "Wrong tzdb version")
    require(hashlib.sha256(files["LICENSE"].encode()).hexdigest() == LICENSE, "License changed")
    titles = re.findall(r"^Release (\w+) - (\d{4}-\d{2}-\d{2}) ", files["NEWS"], re.M)
    # The 2026b archive really has two consecutive "Release 2026a" titles.
    # Keep the discrepancy. Cross-check its correction in the following archive.
    if version == "2026b":
        require(titles[:2] == [("2026a", "2026-04-22"), ("2026a", "2026-03-01")], "Unexpected b titles")
    else:
        require(titles and titles[0][0] == version, "Missing release date")
    if version == "2026c":
        require(titles[1] == ("2026b", "2026-04-22"), "Unexpected c correction")
    links = {row[2]: [row[1], number] for number, row in records(files["backward"])
             if row[0] == "Link" and row[2] in LINKS}
    require(links.keys() == LINKS, "Missing alias")
    url = f"https://files.pythonhosted.org/packages/{path}/tzdata-{wheel_version}-py2.py3-none-any.whl"
    with zipfile.ZipFile(fetch(url, compiled_sha)) as wheel:
        # Read only the declared version string. No package code is imported.
        declaration = re.findall(rb'^IANA_VERSION = "(\w+)"$', wheel.read("tzdata/__init__.py"), re.M)
        require(declaration == [version.encode("ascii")], "Wrong declared IANA version")
        tag = wheel.read("tzdata/zoneinfo/tzdata.zi").splitlines()[0].decode()
        expected = "2026b-dirty" if version == "2026b" else version
        require(tag == "# version " + expected, "Unexpected compiled version marker")
        zones = {zone: {"file": area, "rows": evidence(files[area], zone, family),
                        "offsets": offsets(wheel, zone)} for zone, (area, family) in ZONES.items()}
        for alias, (canonical, _) in links.items():
            require(offsets(wheel, alias) == zones[canonical]["offsets"], "Alias diverged " + alias)
    return files["LICENSE"], links, {
        "release": titles[0][1], "titles": titles[:2], "sha256": sha,
        "tzdata": wheel_version, "tzdataZi": expected, "wheelSha256": compiled_sha, "zones": zones,
    }


def snapshot():
    data = {"start": utc(START), "until": utc(END), "licenseSha256": LICENSE, "releases": {}}
    prior = {}
    with ThreadPoolExecutor(max_workers=2) as pool:
        for tag, (license_text, links, item) in zip(PINS, pool.map(release, PINS)):
            if not prior:
                data["links"] = links
            require(all(target == data["links"][alias][0] for alias, (target, _) in links.items()),
                    "Alias mapping changed")
            zones = item["zones"]
            # Preserve the July Inuvik non-change to distinguish a proposal
            # in commentary from a modification to the executable rules.
            item["zones"] = {name: zone for name, zone in zones.items()
                             if prior.get(name) != zone["offsets"] or (tag, name) == ("2026c", "America/Inuvik")}
            prior = {name: zone["offsets"] for name, zone in zones.items()}
            data["releases"][tag] = item
    return {"forward-tzdb.json": json.dumps(data, indent=2) + "\n", "forward-license.txt": license_text}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--check", action="store_true", help="download and compare without writing")
    action.add_argument("--create", action="store_true", help="download and create missing snapshot files")
    args = parser.parse_args()
    for filename, value in snapshot().items():
        dest = ROOT / filename
        if args.create and not dest.exists():
            with dest.open("x", encoding="utf-8", newline="\n") as out:
                out.write(value)
        require(dest.read_text(encoding="utf-8") == value, "Snapshot mismatch " + filename)
        print(filename, hashlib.sha256(value.encode()).hexdigest())
