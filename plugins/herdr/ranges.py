"""SemVer precedence and explicit range endpoints, shared with qualification."""
import json
import os
import re
import stat

MAX_JSON_BYTES = 1024 * 1024


def pairs(items):
    result = {}
    for k, v in items:
        if k in result:
            raise ValueError(f"duplicate key: {k}")
        result[k] = v
    return result


def read(path):
    with open(path, "rb") as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("JSON path is not a regular file")
        if info.st_size > MAX_JSON_BYTES:
            raise ValueError(f"JSON file exceeds {MAX_JSON_BYTES} bytes")
        data = handle.read(MAX_JSON_BYTES + 1)
    if len(data) > MAX_JSON_BYTES:
        raise ValueError(f"JSON file exceeds {MAX_JSON_BYTES} bytes")
    return json.loads(data.decode("utf-8"), object_pairs_hook=pairs)


def semver(text):
    match = re.fullmatch(
        r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?",
        text,
        re.ASCII,
    )
    if not match:
        raise ValueError("invalid SemVer: " + text)
    pre = match[4].split(".") if match[4] else []
    if any(x.isdigit() and len(x) > 1 and x.startswith("0") for x in pre):
        raise ValueError("invalid SemVer: " + text)
    return (
        *map(int, match.groups()[:3]),
        not pre,
        tuple((0, int(x)) if x.isdigit() else (1, x) for x in pre),
    )


def in_range(bounds, text, parse=semver):
    v = parse(text)
    if "exact" in bounds:
        return v == parse(bounds["exact"])
    a, b = (parse(bounds[k]) for k in ("lower", "upper"))
    if a >= b:
        raise ValueError("range needs increasing endpoints")
    return (v > a or v == a and bounds["lower_inclusive"]) and (
        v < b or v == b and bounds["upper_inclusive"]
    )
