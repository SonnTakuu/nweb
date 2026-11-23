#!/usr/bin/env python3
"""Offline contract checks for the i-backup native settings patch."""

from __future__ import annotations

import re
import subprocess
import tempfile
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
ENGINE = (ROOT / "NWEBApp/Backup/BackupEngine.swift").read_text()
CONTROL = (ROOT / "NWEBApp/Backup/BackupExtensionControl.swift").read_text()
BRIDGE = (ROOT / "NWEBApp/Backup/BackupBridge.swift").read_text()
PAGE = (ROOT / "NWEBApp/Backup/BackupSettingsPage.swift").read_text()


def check(condition: bool, message: str) -> None:
    if not condition:
        raise AssertionError(message)


def check_contract() -> None:
    check('X-NWEB-Favorite' in ENGINE and 'asset.isFavorite' in ENGINE,
          "ordinary uploads must carry the PhotoKit favourite marker")
    check('delaySeconds' in ENGINE and ENGINE.count('ledger.itemsReady(before: cutoff') == 3,
          "capture delay must be persisted and revisited after token advancement")
    check('albumSync' in ENGINE and 'albumSyncLastRun' in ENGINE,
          "album sync must be opt-in and visible in status")
    check('/api/photos/albums' in ENGINE and '/items' in ENGINE,
          "album sync must use the existing photos-albums protocol")
    check("resource NOT LIKE 'live-video%'" in ENGINE,
          "hidden Live Photo video must not be placed in a timeline album")
    check('backup.albums.reorganize' in BRIDGE,
          "history reorganization must have a native bridge entry")
    check('delaySeconds' in CONTROL and 'albumSync' in CONTROL,
          "extension keychain payload must carry the new settings")
    check('refreshSharedSettings' in CONTROL and 'payload["settings"]' in CONTROL,
          "active extension settings must refresh without replacing its token")
    check('data-nweb-backup-settings' in PAGE and 'data-nweb-bk-reorganize' in PAGE,
          "the private settings injection must expose the controls")


def check_delay_math() -> None:
    start = ENGINE.index("    struct Settings: Codable {")
    depth = 0
    end = start
    while end < len(ENGINE):
        if ENGINE[end] == "{":
            depth += 1
        elif ENGINE[end] == "}":
            depth -= 1
            if depth == 0:
                end += 1
                break
        end += 1
    settings = ENGINE[start:end]
    harness = f"""
import Foundation
final class Production {{
{settings}
}}
@main struct Test {{
  static func main() throws {{
    let old = try JSONDecoder().decode(Production.Settings.self, from: Data(#"{{"enabled":true,"wifiOnly":false}}"#.utf8))
    precondition(old.enabled && !old.wifiOnly && old.delaySeconds == 0 && !old.albumSync.enabled)
    let current = try JSONDecoder().decode(Production.Settings.self, from: Data(#"{{"delaySeconds":999999,"albumSync":{{"enabled":true,"include":["a"]}}}}"#.utf8))
    precondition(current.delaySeconds == 86400 && current.albumSync.enabled && current.albumSync.include == ["a"])
    print("PASS production Settings decode defaults and clamping")
  }}
}}
"""
    with tempfile.TemporaryDirectory(prefix="i-backup-settings.", dir=tempfile.gettempdir()) as temp:
        swift = Path(temp) / "settings.swift"
        binary = Path(temp) / "settings"
        swift.write_text(harness)
        result = subprocess.run(["xcrun", "swiftc", "-parse-as-library", "-module-cache-path", str(Path(temp) / "modules"), str(swift), "-o", str(binary)], capture_output=True, text=True)
        check(result.returncode == 0, f"production Settings harness did not compile: {result.stderr.strip()}")
        result = subprocess.run([str(binary)], capture_output=True, text=True)
        check(result.returncode == 0, f"production Settings harness failed: {result.stderr.strip()}")


def check_sql_and_album_result() -> None:
    with tempfile.TemporaryDirectory(prefix="i-backup-sql.", dir=tempfile.gettempdir()) as temp:
        binary = Path(temp) / "sql"
        result = subprocess.run([
            "xcrun", "swiftc", "-parse-as-library", "-module-cache-path", str(Path(temp) / "modules"),
            str(ROOT / "NWEBApp/Backup/BackupLedger.swift"),
            str(ROOT / "NWEBApp/Backup/BackupAlbumSync.swift"),
            str(ROOT / "scripts/i-backup-settings-test.swift"), "-o", str(binary)
        ], capture_output=True, text=True)
        check(result.returncode == 0, f"production SQL harness did not compile: {result.stderr.strip()}")
        result = subprocess.run([str(binary)], capture_output=True, text=True)
        check(result.returncode == 0, f"production SQL/album harness failed: {result.stderr.strip()}")


def check_js_syntax() -> None:
    match = re.search(r'static let script = #"""\n(.*?)\n    """#', PAGE, re.S)
    check(match is not None, "could not extract settings injection JavaScript")
    with tempfile.NamedTemporaryFile("w", suffix=".js", encoding="utf-8") as handle:
        handle.write(match.group(1))
        handle.flush()
        result = subprocess.run(["node", "--check", handle.name], capture_output=True, text=True)
    check(result.returncode == 0, f"settings injection JavaScript is invalid: {result.stderr.strip()}")


if __name__ == "__main__":
    check_contract()
    check_delay_math()
    check_sql_and_album_result()
    check_js_syntax()
    print("PASS i-backup settings: favorite header, production Settings decode, SQL delay filter, album result validation, opt-in sync, JS syntax")
