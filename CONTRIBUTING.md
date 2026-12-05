# Contributing

Use the runtime version in [.nvmrc](.nvmrc), then run `npm ci` and `npm run verify`. Python is needed for the optional Python workflow fixture; `HOMEAGENT_TEST_PYTHON` can select an interpreter. These checks start local servers and mock child processes. Real-account and phone acceptance are separate.

Types, schemas, architecture lint, generated-contract checks and behavioral tests enforce repository contracts. Review changed behavior and choose meaningful regression coverage. Regenerate the interface reference with `npm run contracts` after building; regenerate notices after production dependency changes.

Include a concrete reproduction, platform and sanitized diagnostics in bug reports. Use [private security reporting](SECURITY.md) for exploitable issues. Preserve the operator's edits and inspect uncertain mutations before retrying.

Contributions use the [MIT License](LICENSE). Submit only material you have permission to share. Packaging and publishing are separate actions; see [release preparation](docs/OPEN_SOURCE.md).
