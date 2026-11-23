#!/usr/bin/env python3
"""Generate the Xcode brand settings from the shared JSON brand contract.

The JSON file is the source of truth.  This small adapter keeps Xcode's
xcconfig syntax out of the public brand contract and makes a new brand
selectable without editing the project file.
"""

from __future__ import annotations

import json
import re
import shutil
import sys
from pathlib import Path
from urllib.parse import urlparse


REQUIRED = {
    "name",
    "bundleId",
    "buildNumber",
    "serverUrl",
    "pushTopic",
    "icon",
    "features",
}
IDENTIFIER = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
SCHEME = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*$")
CHANNELS = ("release", "canary", "dev", "proto")


def fail(message: str) -> None:
    raise SystemExit(f"brand config error: {message}")


def load_brand(path: Path) -> dict[str, object]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        fail(f"cannot read {path}: {exc}")
    if not isinstance(value, dict):
        fail("top-level JSON value must be an object")
    missing = REQUIRED - value.keys()
    if missing:
        fail("missing fields: " + ", ".join(sorted(missing)))
    for key in ("name", "bundleId", "buildNumber", "serverUrl", "pushTopic", "icon"):
        if not isinstance(value[key], str) or not value[key].strip():
            fail(f"{key} must be a non-empty string")
    if not isinstance(value["features"], dict) or any(not isinstance(v, bool) for v in value["features"].values()):
        fail("features must be an object of boolean values")
    if not IDENTIFIER.fullmatch(str(value["bundleId"])):
        fail("bundleId contains unsupported characters")
    scheme_value = value.get("urlScheme", "")
    if scheme_value and (not isinstance(scheme_value, str) or not SCHEME.fullmatch(scheme_value)):
        fail("urlScheme must be a URI scheme such as exampleapp")
    return value


def host(url: str) -> str:
    parsed = urlparse(url)
    if parsed.scheme != "https" or not parsed.hostname:
        fail("serverUrl must use https://")
    try:
        port = parsed.port
    except ValueError:
        fail("serverUrl has an invalid port")
    if port not in (None, 443):
        fail("serverUrl must use HTTPS on the standard port 443 (a non-default port is not supported)")
    if parsed.path not in ("", "/") or parsed.query or parsed.fragment or any(ch.isspace() for ch in parsed.hostname):
        fail("serverUrl must contain only an HTTPS host and optional standard port 443")
    return parsed.hostname


def xcconfig(brand: dict[str, object], brand_name: str) -> str:
    app_name = str(brand["name"])
    server_host = host(str(brand["serverUrl"]))
    url_scheme = str(brand.get("urlScheme", ""))
    lines = [
        f"// Generated from {brand_name}/brand.json; do not put signing values here.",
        f"NWEB_BRAND = {brand_name}",
        f"NWEB_BUNDLE_ID = {brand['bundleId']}",
        f"NWEB_VERSION = {(Path(__file__).resolve().parents[3] / 'VERSION').read_text(encoding='utf-8').strip()}",
        f"NWEB_BUILD_NUMBER = {brand['buildNumber']}",
        f"NWEB_PUSH_TOPIC = {brand['pushTopic']}",
        # MPVKit's helper targets inherit PRODUCT_NAME; keep that identifier
        # filesystem-safe while the user-visible name comes from the JSON.
        "NWEB_PRODUCT_NAME = NWEBApp",
        f"NWEB_USAGE_NAME = {app_name}",
        f"NWEB_ICON_PREFIX = AppIcon-{brand_name}",
        f"NWEB_HAS_URL_SCHEME = {1 if url_scheme else 0}",
        f"NWEB_URL_SCHEME = {url_scheme}" if url_scheme else "NWEB_URL_SCHEME =",
        "",
        f"NWEB_HOST_RELEASE = {server_host}",
        f"NWEB_HOST_CANARY = {server_host}",
        f"NWEB_HOST_DEV = {server_host}",
        f"NWEB_HOST_PROTO = {server_host}",
        "",
        f"NWEB_DISPLAY_NAME_RELEASE = {app_name}",
        f"NWEB_DISPLAY_NAME_CANARY = {app_name}",
        f"NWEB_DISPLAY_NAME_DEV = {app_name}",
        f"NWEB_DISPLAY_NAME_PROTO = {app_name}",
    ]
    features = brand["features"]
    assert isinstance(features, dict)
    for key, enabled in sorted(features.items()):
        setting = re.sub(r"[^A-Za-z0-9]", "_", str(key)).upper()
        if not setting or setting[0].isdigit():
            fail(f"feature name is not a valid build setting: {key}")
        lines.append(f"NWEB_FEATURE_{setting} = {'YES' if enabled else 'NO'}")
    lines.append("")
    return "\n".join(lines)


def write_assets(brand: dict[str, object], brand_dir: Path, asset_root: Path, brand_name: str) -> None:
    """Create the selected brand's icon sets in a temporary staged project."""
    icon = brand_dir / str(brand["icon"])
    if not icon.is_file() or icon.suffix.lower() != ".png":
        fail("icon must be an existing PNG file")
    contents = {
        "images": [
            {"filename": "icon-1024.png", "idiom": "universal", "platform": "ios", "size": "1024x1024"}
        ],
        "info": {"author": "xcode", "version": 1},
    }
    for channel in CHANNELS:
        directory = asset_root / f"AppIcon-{brand_name}-{channel}.appiconset"
        directory.mkdir(parents=True, exist_ok=True)
        (directory / "Contents.json").write_text(json.dumps(contents, indent=2) + "\n", encoding="utf-8")
        shutil.copyfile(icon, directory / "icon-1024.png")


def main() -> None:
    if len(sys.argv) not in (3, 4):
        raise SystemExit("usage: generate-brand-xcconfig.py BRAND_JSON OUTPUT_XCCONFIG [ASSET_CATALOG_DIR]")
    source = Path(sys.argv[1]).resolve()
    output = Path(sys.argv[2])
    brand = load_brand(source)
    icon = source.parent / str(brand["icon"])
    if not icon.is_file():
        fail(f"icon does not exist: {icon}")
    brand_name = source.parent.name
    if not IDENTIFIER.fullmatch(brand_name):
        fail("brand directory name must contain only letters, digits, dot, underscore, or hyphen")
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(xcconfig(brand, brand_name), encoding="utf-8")
    if len(sys.argv) == 4:
        write_assets(brand, source.parent, Path(sys.argv[3]), brand_name)


if __name__ == "__main__":
    main()
