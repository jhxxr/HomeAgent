# Release preparation

[简体中文](OPEN_SOURCE.zh-CN.md)

Run `npm ci`, `npm run verify`, `npm run notices:check` and `npm audit --omit=dev --audit-level=high`. Build local packages with `npm run release:npm`, then exercise isolated installations with `npm run test:package`. With a reviewed clean commit, `npm run release:source` produces the source archive and manifest. The scripts enforce file lists, versions and archive integrity.

Review the actual files for private material and permission to redistribute. Pattern checks cannot establish the absence of all secrets. Keep notices and upstream license terms when incorporating code. Original project code uses the [MIT License](../LICENSE).

Publishing, tagging and deployment are distinct operator decisions. [.github/workflows/release.yml](../.github/workflows/release.yml) defines the release automation. Restrict who may trigger it, configure credentials only through the hosting provider's secret or trusted-publisher facilities, and check that provider's current account policy. Never move an already published version tag to repair a release; inspect an uncertain publish result before retrying.
