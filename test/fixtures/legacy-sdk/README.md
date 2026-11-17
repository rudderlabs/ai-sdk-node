This frozen ESM bundle is the real `@rudderstack/ai` SDK at
`74b11cd77155723f163fa29afec8f9a7945adee5` (version `0.14.0`), before
per-object interaction registration. It preserves the older copy’s own
Interaction class, shared state, lifecycle and recording implementation.
The pre-load regression imports it before the current span processor.
No routing proxy or replacement Interaction is used.

To regenerate, extract that revision’s `src/` tree and `package.json` into a
temporary directory inside this repository (so dependencies resolve), then run
the installed Rolldown `1.2.16` with absolute input and output paths:

```sh
npx --no-install rolldown /absolute/extracted/src/index.ts --platform node --format esm --file /absolute/repository/test/fixtures/legacy-sdk/index.mjs --banner '/* eslint-disable -- Frozen real SDK fixture; see README.md. */'
npx prettier --write test/fixtures/legacy-sdk/index.mjs
```

Normalize generated source comments to start at `src/` instead of the temporary
directory. The fixture bundles its cookie dependency; its remaining imports are
Node built-ins. It adds no package dependencies.
