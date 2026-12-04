# Pi Subagent package maintenance

`build.mjs` assembles the npm package into the ignored `dist/` directory from the runtime modules, skill, guides, root `README.md`, and `LICENSE`; its `packageFiles` list is the exact file set. `manifest.json` supplies the authoritative package version, and `index.ts` is the package-only root entry point that forwards to the extension. The build uses the repository-root `README.md` for the npm landing page, rewriting relative links to version-matched GitHub URLs. Images stay in the source repository and load from the matching release tag.

## Verify a package candidate

`npm --prefix extensions/pi-subagent run check` includes `package:check`, which rebuilds `dist/` and validates the tarball, documentation, and offline Pi resource discovery; the test names in `packaging/pi-subagent/*.test.mjs` list what it covers. It creates no model session or provider request. Before publishing, inspect the generated manifest and dry-run report:

```bash
npm pack --dry-run --json ./packaging/pi-subagent/dist
```

## Trusted Publishing setup

Before each release, verify npm's actual publisher settings and confirm that the selected version is unused. npm connections cannot be edited in place: if a connection needs to change, create the new one and remove the superseded one, retaining only the intended release connection.

The package publishes through `.github/workflows/npm-publish.yml` without an npm token. Configure its single trusted publisher on the npm package settings page with:

- provider: GitHub Actions;
- organization or user: `MDGChamomile`;
- repository: `pi-subagent`;
- workflow filename: `npm-publish.yml`;
- environment: none;
- allowed action: `npm publish`.

The workflow must exist on the default branch before this relationship is configured. It uses a GitHub-hosted runner, grants only `contents: read` and `id-token: write`, verifies that the stable package version matches the tag and that the tagged commit is on `main`, then reruns typecheck, tests, and package validation before publishing through OIDC.

## Release

1. Set the new immutable version in `manifest.json`. Assembly automatically pins the generated gallery image and README release URLs to the matching version tag; no manual URL version edits are needed. The matching tag must contain the referenced assets and guides before the package is published.
2. Run the verification above. Check whether the SHA-pinned actions in `npm-publish.yml` have newer releases than their commented versions, and update the SHA and comment together if so.
3. Merge the release commit into `main` and wait for `validation` to pass.
4. Push the matching `v<version>` tag. The tag triggers `npm-publish.yml`. All `v*` tags are reserved for package releases; a tag that does not exactly match the stable manifest version fails before installation or publishing. Use a non-`v*` tag name for non-package milestones; those tags do not trigger npm publishing.
5. Wait for the publish workflow to pass, then confirm the registry metadata and Pi package manifest:

   ```bash
   npm view @mdgchamomile/pi-subagent name version keywords pi
   ```

6. Create the matching GitHub Release after the npm version is visible publicly.

Never reuse or overwrite a version that has reached the public registry. Do not store registry tokens in the repository or GitHub Actions; Trusted Publishing supplies a short-lived OIDC credential for each release.
