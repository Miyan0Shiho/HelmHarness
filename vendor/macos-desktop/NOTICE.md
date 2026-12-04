# Vendored macOS desktop helper — provenance and license

This directory contains a selectively vendored, adapted copy of the standalone
Swift macOS helper from the DeepSeek Harness source checkout:

- Source path: `packages/experimental/cua-macos/native`
- Source commit: `4b399c39a6d1479cd84ca591b4d7c88e24d38a96` (2026-11-22)
- Upstream provenance: `upstream.json` (trycua/cua, tag cua-driver-rs-v0.28.0,
  commit 1b50c02e2d34734f64d2d22f54eb76cc97b4a663, MIT)

The helper is a standalone native process. It does not import, link or reuse
the DeepSeek Harness host, agent or model runtime. Only the native helper
runtime sources are vendored; upstream tests, fixtures, icons, packaging and
documentation are not copied.

## Local adaptations

- Rebranded bundle identifier, executable name, process/dispatch labels,
  runtime socket directory and application-support cache directory to
  HelmHarness. Permission grants therefore belong to
  `com.helmharness.desktop-helper`, not to another application.
- Removed the upstream icon reference (no third-party icon is redistributed).
- Dropped the upstream Swift test target and build/packaging scripts. Build and
  signing are owned by `scripts/desktop/build-helper.mjs`.
- `Sources/CuaNative/AXWorker.swift`: read enclosing-window AX bounds before
  the geometry closure so the actor-isolated element is not captured by a
  concurrently usable closure (Swift 6.1 strict-concurrency build fix). The
  ordering relative to the CG before/after reads is otherwise unchanged.
- Generated protocol field/enum table retained from the pinned source; the
  generated comment now records the local provenance instead of the internal
  npm package name.

## License

The adapted Cua Driver behavior is MIT licensed; the full notice is preserved
in `LICENSE.cua-driver`. The upstream icon license is preserved in
`LICENSE.computer-use-icon` for completeness even though the icon is not
redistributed. `upstream.json` keeps the per-file adaptation record supplied by
the source checkout.
