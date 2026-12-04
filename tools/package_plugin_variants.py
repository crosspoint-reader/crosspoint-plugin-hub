#!/usr/bin/env python3
"""Author-side packer for the optional Plugin Hub package-variant contract."""
from __future__ import annotations

import argparse
import io
import json
import sys
import zipfile
from pathlib import Path

from build_catalog import (
    CatalogError,
    MAX_PLUGIN_FILE_BYTES,
    MAX_PLUGIN_TOTAL_BYTES,
    MAX_RELEASE_ASSET_BYTES,
    PLUGIN_DIRECTORY_SUFFIX,
    PLUGIN_ID_RE,
    RELEASE_ASSET_SUFFIX,
    inspect_release_asset,
    normalize_compatibility,
    normalize_version,
    parse_variant_specs,
    safe_runtime_files,
    validate_variant_device,
    validate_variant_manifest,
    variant_files,
)


def read_payload(root: Path, version: str) -> tuple[dict, dict[str, bytes]]:
    if not root.is_dir() or root.is_symlink():
        raise CatalogError(f"missing or unsafe payload directory: {root}")
    paths = list(root.rglob("*"))
    if any(path.is_symlink() for path in paths):
        raise CatalogError(f"symbolic links are not allowed: {root}")
    manifest_path = root / "manifest.json"
    if not manifest_path.is_file() or manifest_path.stat().st_size > MAX_PLUGIN_FILE_BYTES:
        raise CatalogError(f"missing or oversized manifest: {root}")
    manifest = json.loads(manifest_path.read_bytes())
    if not isinstance(manifest, dict) or manifest.get("version") != version:
        raise CatalogError(f"manifest version must match tag: {root}")
    actual = {p.relative_to(root).as_posix(): p for p in paths if p.is_file()}
    files = safe_runtime_files(manifest, set(actual))
    if files is None:
        raise CatalogError(f"invalid runtime file list: {root}")
    variant_files(manifest, files)
    normalize_compatibility(manifest.get("compatibility"))
    if set(files) != set(actual):
        raise CatalogError(f"payload must contain exactly its declared files: {root}")
    total = 0
    payloads = {}
    for file in files:
        size = actual[file].stat().st_size
        total += size
        if size > MAX_PLUGIN_FILE_BYTES or total > MAX_PLUGIN_TOTAL_BYTES:
            raise CatalogError(f"payload size limit exceeded: {root}")
        payloads[file] = actual[file].read_bytes()
    validate_variant_device(payloads, version)
    return manifest, payloads


def package_variants(repository: Path, tag: str, output: Path) -> list[Path]:
    version = normalize_version(tag)
    if version is None:
        raise CatalogError("tag must be a three-part version")
    roots = sorted(p for p in repository.iterdir() if p.is_dir() and p.name.endswith(PLUGIN_DIRECTORY_SUFFIX))
    if len(roots) != 1:
        raise CatalogError("expected exactly one direct-child plugin payload")
    root = roots[0]
    plugin_id = root.name[:-len(PLUGIN_DIRECTORY_SUFFIX)]
    if PLUGIN_ID_RE.fullmatch(plugin_id) is None:
        raise CatalogError("invalid plugin ID")
    universal, fallback = read_payload(root, version)
    if universal.get("name") != plugin_id:
        raise CatalogError("universal manifest name must match directory")
    specs = parse_variant_specs(universal, plugin_id, version)
    packages = [(f"{plugin_id}-universal-{version}{RELEASE_ASSET_SUFFIX}", universal, fallback)]
    for spec in specs:
        parent = repository / "variants" / spec["id"]
        if parent.is_symlink() or parent.parent.is_symlink():
            raise CatalogError("variant directory cannot be a symbolic link")
        manifest, payloads = read_payload(parent / root.name, version)
        validate_variant_manifest(universal, manifest, list(payloads))
        packages.append((spec["asset"], manifest, payloads))
    archives = []
    for name, manifest, payloads in packages:
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
            for path, payload in sorted(payloads.items()):
                info = zipfile.ZipInfo(f"{root.name}/{path}")
                info.create_system = 3
                info.external_attr = 0o100644 << 16
                archive.writestr(info, payload, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
        data = buffer.getvalue()
        if len(data) > MAX_RELEASE_ASSET_BYTES:
            raise CatalogError(f"compressed asset exceeds size limit: {name}")
        verified, _, extracted = inspect_release_asset(data, "local package", name, strict_root=root.name + "/")
        if verified != manifest or extracted != payloads:
            raise CatalogError(f"archive round-trip verification failed: {name}")
        archives.append((output / name, data))
    if any(path.exists() for path, _ in archives):
        raise CatalogError("refusing to overwrite existing release archives; use an empty output directory")
    output.mkdir(parents=True, exist_ok=True)
    for path, data in archives:
        with path.open("xb") as f:
            f.write(data)
    return [path for path, _ in archives]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repository", type=Path, required=True)
    parser.add_argument("--tag", required=True, help="exact release tag of the checked-out payload")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    try:
        for path in package_variants(args.repository, args.tag, args.output):
            print(path)
    except (CatalogError, OSError, ValueError) as exc:
        print(f"package validation failed: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
