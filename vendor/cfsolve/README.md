# cfsolve

Upstream license and integration notes for [cfsolve](https://github.com/originalFactor/cfsolve) (MIT).
The solver binary and fingerprint profiles are not vendored; they are downloaded on first use.

- `LICENSE`: upstream MIT license (the repository does not bundle the binary or profiles).

`src/lib/solver/` downloads the latest release asset from
`https://github.com/originalFactor/cfsolve/releases/latest` on first use:

- Windows x64: `cfsolve-windows-x86_64.zip`
- Linux x64: `cfsolve-linux-x86_64.tar.gz`

The archive is extracted under `~/.magpie-autocompact/cfsolve/releases/<tag>/` (or
`CFSOLVE_CACHE_DIR`), including `challenge` / `challenge.exe` and `profiles/safari-26-ios.json`.
Later solves reuse the cached release; `CFSOLVE_TAG` pins a version and `CFSOLVE_BIN` /
`CFSOLVE_PROFILE` override the downloaded files completely.

For platforms without a release asset, build upstream and point `CFSOLVE_BIN` at the resulting
`challenge` binary (upstream requires Rust 1.98.0, CMake, NASM and libclang):

```sh
cargo build --release --bin challenge --locked
```
