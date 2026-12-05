# Tauri 2 desktop shell

Rust/Cargo is **not installed** on the machine this was authored on, so the
native `.exe`/`.msi` was not built here. The config, capabilities, release
profile and icons are ready.

## After installing Rust

Install Rust from <https://rustup.rs> (or `winget install Rustlang.Rustup`),
then run these two commands from the repository root:

```bat
npm.cmd install -D @tauri-apps/cli
npm.cmd run tauri build
```

Artifacts land in `src-tauri/target/release/`:

- `src-tauri/target/release/handwrite-studio.exe`
- `src-tauri/target/release/bundle/msi/*.msi`
- `src-tauri/target/release/bundle/nsis/*-setup.exe`

## Notes

- `beforeBuildCommand` runs `npm run build`, so `dist/` is always fresh.
- `withGlobalTauri` exposes `window.__TAURI__.dialog` / `.fs`; the save helper
  uses those, so the JS plugin packages are not required at build time.
- If you later drop `withGlobalTauri`, install `@tauri-apps/plugin-dialog` and
  `@tauri-apps/plugin-fs`; `src/storage/fileSave.ts` falls back to importing
  them dynamically.
- The Save As dialog adds the chosen path to the fs scope at runtime, so the
  `fs:allow-write-file` capability is enough to write the PDF.
- Release profile: `lto = true`, `codegen-units = 1`, `panic = "abort"`,
  `strip = true`, `opt-level = "s"`.
