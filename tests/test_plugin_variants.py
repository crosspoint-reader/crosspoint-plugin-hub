"""End-to-end opt-in variant publication and author packaging fixtures."""
import copy
import hashlib
import io
import json
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
import build_catalog as catalog
from package_plugin_variants import package_variants

ID = "example-plugin"
ROOT = ID + ".crosspoint-plugin"
REPO = "owner/" + ROOT
VERSION = "1.2.0"
TAG = "v" + VERSION
RAW = f"https://raw.githubusercontent.com/{REPO}/{TAG}/"
RELEASE = f"https://github.com/{REPO}/releases/download/{TAG}/"
FILES = ["manifest.json", "device.json", "plugin.js", "app.bin", "assets/640x800.pbm"]


def zip_payload(payload, root=ROOT, extra=None):
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, "w", zipfile.ZIP_DEFLATED) as archive:
        for path, data in payload.items():
            archive.writestr(f"{root}/{path}", data)
        if extra:
            archive.writestr(*extra)
    return stream.getvalue()


class VariantClient:
    def __init__(self):
        self.manifest = {
            "name": ID, "version": VERSION, "title": "Example Plugin",
            "description": "Example", "author": "Author",
            "compatibility": {"firmware_family": ["crosspoint"], "plugin_api_min": 1},
            "files": FILES.copy(),
            "variants": [{
                "id": "full", "asset": f"{ID}-full-{VERSION}.crosspoint-plugin.zip",
                "priority": 20, "min_psram_mb": 2,
                "devices": ["picco", "xteink_x4_pro"],
                "requires": ["example.capability.v1"],
            }],
        }
        self.repo = {"full_name": REPO, "name": ROOT}
        self.release = {"tag_name": TAG, "assets": []}
        self.downloads = {}
        self.requests = []
        self.fallback = {
            "device.json": json.dumps({"version": VERSION, "dessen": {"entry": "app.bin"}}).encode(),
            "plugin.js": b"universal web code",
            "app.bin": b"universal application",
            "assets/640x800.pbm": b"asset",
        }
        self.refresh_fallback()
        self.alt = copy.deepcopy(self.manifest)
        del self.alt["variants"]
        self.full = {**self.fallback, "app.bin": b"full application", "manifest.json": json.dumps(self.alt).encode()}
        self.set_asset(self.manifest["variants"][0]["asset"], self.full)
        self.set_tag("variants/full/" + ROOT + "/", self.full)

    def set_tag(self, path, payload):
        for name, data in payload.items():
            self.downloads[RAW + path + name] = data

    def set_asset(self, name, payload, root=ROOT, extra=None):
        url = RELEASE + name
        self.release["assets"] = [a for a in self.release["assets"] if a["name"] != name]
        self.release["assets"].append({"name": name, "browser_download_url": url})
        self.downloads[url] = zip_payload(payload, root, extra)

    def refresh_fallback(self):
        self.fallback["manifest.json"] = json.dumps(self.manifest).encode()
        self.set_tag(ROOT + "/", self.fallback)
        self.set_asset(f"{ID}-universal-{VERSION}.crosspoint-plugin.zip", self.fallback)

    def root_contents(self, *_):
        return [{"name": ROOT, "type": "dir"}, {"name": "variants", "type": "dir"}]

    def directory_contents(self, *args):
        return [{"name": name, "type": "file"} for name in self.fallback if "/" not in name]

    def json_file(self, *_):
        return self.manifest

    def fetch_bytes_url(self, url, max_bytes=catalog.MAX_RELEASE_ASSET_BYTES):
        self.requests.append(url)
        if url not in self.downloads:
            raise catalog.CatalogError("missing fixture " + url)
        data = self.downloads[url]
        if len(data) > max_bytes:
            raise catalog.CatalogError("fixture too large")
        return data

    def entry(self):
        return catalog.build_entry(self, self.repo, self.release)

    def update_alt(self, **fields):
        self.alt.update(fields)
        self.full["manifest.json"] = json.dumps(self.alt).encode()
        self.set_tag("variants/full/" + ROOT + "/", self.full)
        self.set_asset(self.manifest["variants"][0]["asset"], self.full)


class HardwarePackageTests(unittest.TestCase):
    def test_one_catalog_entry_and_legacy_fallback_is_unchanged(self):
        client = VariantClient()
        entry = client.entry()
        self.assertEqual(entry["name"], ID)
        self.assertEqual(entry["base"], RAW + ROOT + "/")
        self.assertEqual(entry["files"], FILES)
        self.assertEqual(entry["compatibility"], {"firmware_family": "crosspoint", "plugin_api_min": 1})
        variant, = entry["variants"]
        self.assertEqual(variant["base"], RAW + "variants/full/" + ROOT + "/")
        self.assertEqual(variant["files"], FILES)
        self.assertEqual(variant["min_psram_mb"], 2)
        self.assertEqual(variant["devices"], ["picco", "xteink_x4_pro"])
        self.assertEqual(variant["requires"], ["example.capability.v1"])
        data = client.downloads[RELEASE + variant["asset"]]
        self.assertEqual(variant["sha256"], hashlib.sha256(data).hexdigest())
        self.assertEqual(variant["bytes"], len(data))
        self.assertEqual(catalog.merge_plugins([entry], [], []), [entry])
        # The normal legacy client never needs to inspect variants.
        self.assertEqual(client.downloads[entry["base"] + "app.bin"], b"universal application")
        self.assertEqual(client.downloads[variant["base"] + "app.bin"], b"full application")
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "catalog.json"
            catalog.write_catalog(path, [entry])
            self.assertEqual(json.loads(path.read_text())["plugins"], [entry])

    def test_ordinary_plugins_do_not_fetch_archives_or_payloads(self):
        c = VariantClient()
        del c.manifest["variants"]
        e = c.entry()
        self.assertNotIn("variants", e)
        self.assertEqual(c.requests, [])

    def test_invalid_variant_spec_retains_universal(self):
        invalid = [
            {"id": "../escape"}, {"id": "universal"}, {"id": "UPPER"},
            {"priority": True}, {"priority": 0}, {"priority": 101},
            {"min_psram_mb": True}, {"min_psram_mb": 0}, {"min_psram_mb": 65},
            {"devices": ["../bad"]}, {"requires": ["bad token"]},
            {"asset": "https://example.test/evil.zip"}, {"base": "https://example.test/"},
            {"requires": []}, {"devices": ["picco", "picco"]},
        ]
        for patch in invalid:
            with self.subTest(patch=patch):
                c = VariantClient()
                c.manifest["variants"][0].update(patch)
                c.refresh_fallback()
                self.assertNotIn("variants", c.entry())

    def test_duplicate_priorities_and_ids_rejected(self):
        c = VariantClient()
        c.manifest["variants"].append(copy.deepcopy(c.manifest["variants"][0]))
        c.refresh_fallback()
        self.assertNotIn("variants", c.entry())
        c.manifest["variants"][1].update(id="other", asset=f"{ID}-other-{VERSION}.crosspoint-plugin.zip")
        c.refresh_fallback()
        self.assertNotIn("variants", c.entry())

    def test_missing_wrong_or_duplicate_asset_keeps_fallback(self):
        for mutation in ("missing", "wrong-url", "duplicate", "missing-universal"):
            with self.subTest(mutation=mutation):
                c = VariantClient()
                if mutation == "missing":
                    c.release["assets"].pop()
                elif mutation == "wrong-url":
                    c.release["assets"][-1]["browser_download_url"] = "https://example.test/unsafe"
                elif mutation == "duplicate":
                    c.release["assets"].append(copy.deepcopy(c.release["assets"][-1]))
                else:
                    c.release["assets"].pop(0)
                self.assertNotIn("variants", c.entry())
                self.assertNotIn("https://example.test/unsafe", c.requests)

    def test_alt_identity_version_metadata_or_compatibility_must_match(self):
        for patch in (
            {"name": "different"}, {"version": "1.2.1"}, {"title": "Different"},
            {"author": "Other"}, {"description": "Other"},
            {"compatibility": {"requires": ["extra"]}}, {"variants": []},
            {"name": None},
        ):
            with self.subTest(patch=patch):
                c = VariantClient()
                c.update_alt(**patch)
                self.assertNotIn("variants", c.entry())

    def test_mismatched_file_set_and_unsafe_archive_rejected(self):
        c = VariantClient()
        c.full["extra.bin"] = b"extra"
        c.update_alt(files=FILES + ["extra.bin"])
        self.assertNotIn("variants", c.entry())
        for root, extra in (("wrong.crosspoint-plugin", None), (ROOT, ("undeclared", b"extra")), (ROOT, ("../escape", b"x"))):
            with self.subTest(root=root, extra=extra):
                c = VariantClient()
                c.set_asset(c.manifest["variants"][0]["asset"], c.full, root, extra)
                self.assertNotIn("variants", c.entry())
        c = VariantClient()
        c.downloads[RELEASE + c.manifest["variants"][0]["asset"]] = b"not a zip"
        self.assertNotIn("variants", c.entry())

    def test_tag_bytes_and_device_version_validated(self):
        c = VariantClient()
        c.downloads[RAW + "variants/full/" + ROOT + "/app.bin"] = b"different build"
        self.assertNotIn("variants", c.entry())
        c = VariantClient()
        c.full["device.json"] = b'{"version":"1.2.1"}'
        c.update_alt()
        self.assertNotIn("variants", c.entry())
        c = VariantClient()
        del c.downloads[RAW + ROOT + "/app.bin"]
        with self.assertRaises(catalog.CatalogError):
            c.entry()

    def test_device_json_recursion_error_rejects_optional_variant_only(self):
        c = VariantClient()
        depth = sys.getrecursionlimit() + 100
        nested = b'{"nested":' + b"[" * depth + b"0" + b"]" * depth + b"}"
        c.full["device.json"] = nested
        c.update_alt()
        # JSON decoder nesting limits differ across Python versions.
        loads = json.loads

        def decode(data, *args, **kwargs):
            if data == nested:
                raise RecursionError("JSON nesting limit exceeded")
            return loads(data, *args, **kwargs)

        with patch.object(catalog.json, "loads", side_effect=decode):
            entry = c.entry()
        self.assertNotIn("variants", entry)
        self.assertEqual(entry["base"], RAW + ROOT + "/")
        self.assertEqual(entry["files"], FILES)
        # Ordinary shallow device manifests remain accepted.
        c.full["device.json"] = b'{"version":"1.2.0","nested":[0]}'
        c.update_alt()
        self.assertEqual(len(c.entry()["variants"]), 1)

    def test_bad_universal_zip_disables_variants(self):
        c = VariantClient()
        c.set_asset(f"{ID}-universal-{VERSION}.crosspoint-plugin.zip",
                    {**c.fallback, "app.bin": b"not the tagged universal"})
        self.assertNotIn("variants", c.entry())

    def test_no_partial_variants_and_deterministic_priority(self):
        c = VariantClient()
        other = {"id": "medium", "priority": 10, "min_psram_mb": 1,
                 "asset": f"{ID}-medium-{VERSION}.crosspoint-plugin.zip"}
        c.manifest["variants"].insert(0, other)
        c.refresh_fallback()
        self.assertNotIn("variants", c.entry())
        payload = {**c.full, "app.bin": b"medium application"}
        c.set_asset(other["asset"], payload)
        c.set_tag("variants/medium/" + ROOT + "/", payload)
        self.assertEqual([v["id"] for v in c.entry()["variants"]], ["full", "medium"])

    def test_unsafe_fat_names_and_duplicate_files(self):
        for extra in ("nested//file", "nested/./file", "token.json", "data/TOKEN.JSON",
                      " app.bin", "app.bin.", "APP.BIN", "app.bin/nested", "nested/file:bad"):
            with self.subTest(extra=extra):
                c = VariantClient()
                c.manifest["files"].append(extra)
                c.refresh_fallback()
                with self.assertRaises(catalog.CatalogError):
                    c.entry()

    def test_author_packer_creates_exact_release_assets_and_refuses_overwrite(self):
        c = VariantClient()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name, payload in ((ROOT, c.fallback), ("variants/full/" + ROOT, c.full)):
                for path, data in payload.items():
                    target = root / name / path
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(data)
            output = root / "dist"
            archives = package_variants(root, TAG, output)
            self.assertEqual(len(archives), 2)
            for file in archives:
                c.downloads[RELEASE + file.name] = file.read_bytes()
            self.assertEqual(len(c.entry()["variants"]), 1)
            with self.assertRaises(catalog.CatalogError):
                package_variants(root, TAG, output)
            (root / "variants/full" / ROOT / "unlisted.txt").write_text("not installed")
            with self.assertRaises(catalog.CatalogError):
                package_variants(root, TAG, root / "invalid")
            self.assertFalse((root / "invalid").exists())


if __name__ == "__main__":
    unittest.main()
