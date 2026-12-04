# Build and publish hardware-aware plugin variants

This optional publishing contract prepares Plugin Hub for future Dessen
applications with different device memory requirements. It does **not** require
Dessen to be released, nor imply that existing firmware can select variants.
See the authoritative [Plugin Hub contract](../PLUGIN_HUB_CONTRACT.md).

Ordinary plugins and dual-mode plugins need no changes. Use variants only when
different builds of the same application are genuinely necessary. The universal
package must remain usable on firmware and devices supported by its compatibility
declaration.

## Repository layout

Keep the normal direct-child plugin payload as the universal fallback. Put
each alternative in a nested directory; never create a second top-level plugin
identity.

~~~text
example-plugin.crosspoint-plugin/       # public repository
  example-plugin.crosspoint-plugin/     # universal payload
    manifest.json
    device.json
    plugin.js
    app.bin
    README.md
    DETAILS.md
  variants/
    full/
      example-plugin.crosspoint-plugin/
        manifest.json
        device.json
        plugin.js
        app.bin
        README.md
        DETAILS.md
  src/
  tools/
  tests/
  .github/workflows/
~~~

Build the universal and full payloads from a shared source tree where practical.
Include both complete payloads in the release tag. ZIPs are generated from these
tagged files, not from an uncommitted or independently rebuilt working copy.

## Manifest example

The universal manifest declares its optional alternatives:

~~~json
{
  "name": "example-plugin",
  "title": "Example Plugin",
  "description": "Example application with an optional larger native build.",
  "author": "Example Author",
  "version": "1.2.0",
  "compatibility": {
    "firmware_family": ["crosspoint"],
    "plugin_api_min": 1
  },
  "files": [
    "manifest.json",
    "device.json",
    "plugin.js",
    "app.bin",
    "README.md",
    "DETAILS.md"
  ],
  "variants": [
    {
      "id": "full",
      "asset": "example-plugin-full-1.2.0.crosspoint-plugin.zip",
      "priority": 100,
      "min_psram_mb": 2
    }
  ]
}
~~~

The full payload uses the **same manifest identity, version, title, description,
author, compatibility, and installed file paths**, omitting only the distribution
field named `variants`. Other runtime fields may differ as needed for that build.
Both builds can replace `app.bin` without changing the installed directory.

Device manifests, when they declare a version, must use the same version as the
release. Keep native entry points and browser interfaces valid for the actual
firmware APIs. A dual-mode plugin still needs its browser functionality to work
independently of its native entry point; distributing a native executable does
not make unreleased runtime APIs available to older firmware.

The optional alternatives may declare a minimum PSRAM size, supported device
IDs, and required firmware capability tokens. These conditions are **selection
requirements**, not advisory hardware recommendations. Use the actual identifiers
advertised by firmware, never invented capability names or marketing labels.
See the contract for the complete field rules.

## Package validation and release

Run the shared author-side packaging tool from a trusted checkout of Plugin Hub:

~~~sh
python /path/to/plugin-hub/tools/package_plugin_variants.py \
  --repository . --tag v1.2.0 --output dist
~~~

This validates both payloads, verifies the archive members and refuses to
overwrite existing release archives. For the example, it produces:

~~~text
example-plugin-universal-1.2.0.crosspoint-plugin.zip
example-plugin-full-1.2.0.crosspoint-plugin.zip
~~~

Both archives contain the stable root `example-plugin.crosspoint-plugin/`.
Each ZIP contains exactly the files declared in its own manifest, and both
manifests declare the same installed file paths. Do not include another package,
development sources, runtime-generated caches, private configuration, credentials,
or `token.json`.

For the initial version of this contract, keeping identical installed paths is
mandatory. This prevents obsolete files being left behind when switching builds
or reinstalling the universal package with an older client.

Publish both archives on the **same** GitHub Release for the tag `v1.2.0`.
Create the release as a draft, attach all validated archives, and publish it only
when everything is present. The normal `crosspoint-plugin` topic and discovery
requirements still apply. No special allowlist entry is required.

Use a new version and tag for any change to either build or the selection
metadata. Never replace a published archive or move a published tag.

### Example CI workflow

Place the following workflow in the author repository after configuring the
repository variable `PLUGIN_HUB_PACKER_REF` to a reviewed, immutable commit SHA
containing this contract and packaging tool. Adapt the application-specific
build and test steps to your project. Commit the exact distributable payloads
before tagging; this workflow validates and packages the tag, not new binaries.

~~~yaml
name: Validate and package plugin variants
on:
  push:
    tags:
      - 'v*'
permissions:
  contents: read
jobs:
  package:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/checkout@v7
        with:
          repository: crosspoint-reader/crosspoint-plugin-hub
          ref: ${{ vars.PLUGIN_HUB_PACKER_REF }}
          path: .hub-contract
          persist-credentials: false
      - uses: actions/setup-python@v7
        with:
          python-version: '3.12'
      # Insert the project's actual tests here; test both build profiles.
      - name: Validate and package exact tagged payloads
        run: |
          python .hub-contract/tools/package_plugin_variants.py \
            --repository . --tag "$GITHUB_REF_NAME" --output dist
      - uses: actions/upload-artifact@v4
        with:
          name: plugin-variant-release-assets
          path: dist/*.crosspoint-plugin.zip
          if-no-files-found: error
~~~

Download the validated CI artifacts and attach them to the draft GitHub Release.
This example deliberately does not publish releases automatically.

## Acceptance checklist for developers and AI agents

- Inspect the repository, existing application memory requirements and actual
  device capabilities before selecting a build strategy.
- Keep one plugin ID, version, installation directory and normal discovery path.
- Retain a complete, independently functional universal package. Do not put a
  PSRAM-only restriction on its ordinary compatibility declaration.
- Only add optional variant metadata for verified hardware/runtime requirements.
- Keep both installed file lists identical and validate all manifests and ZIPs.
- Test the universal build on memory-constrained hardware and every alternative
  on hardware meeting its requirements. Validate executable allocation and
  available contiguous memory separately; catalog checks cannot establish
  runtime memory safety.
- Verify the old installer still receives only universal `base`/`files`. Unknown
  hardware must not result in automatic selection of a restricted alternative.
- Verify existing settings and state survive an update or reinstall; do not
  publish credentials or user data.
- Run the application tests and author-side packer, inspect the exact tagged
  payloads and generated assets, and report the result.
- Do not claim automatic hardware selection on firmware or WebUI clients that
  have not implemented the variant selection contract.
- Do not publish, tag, push, or release until authorized by the repository owner.
