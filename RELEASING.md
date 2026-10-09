# Releasing @rudderstack/ai

Releases are automated with [release-please](https://github.com/googleapis/release-please) and npm [trusted publishing](https://docs.npmjs.com/trusted-publishers). The very first release is done by hand, because the npm package does not exist yet and trusted publishing can only be configured for an existing package.

## One-time setup (repository admins)

1. **GitHub App for release-please.** `release-please.yml` uses a GitHub App token, as in `rudder-sdk-node`, so release PRs get CI checks and published releases trigger the publish workflow. Add the repository variable `RELEASE_APP_CLIENT_ID` and the secret `RELEASE_PRIVATE_KEY` (the same app the other SDK repos use), with contents and pull-requests write access to this repository.
2. **npm trusted publisher** (after the first release, below): on npmjs.com, open `@rudderstack/ai` → Settings → Trusted publishing → GitHub Actions, with organization `rudderlabs`, repository `ai-sdk-node`, workflow file `publish.yml`, no environment. Then set "Publishing access" to require two-factor authentication and disallow tokens.
3. **Branch protection** on `main`: require pull requests and the CI checks.
4. **Live examples (optional):** secrets `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `RUDDERSTACK_WRITE_KEY`, `RUDDERSTACK_DATA_PLANE_URL` enable the manual `Live examples` workflow.

## First release (manual, 0.1.0)

Until the first release all work is committed on `develop`.

1. Merge `develop` into `main` (fast-forward) and push `main`:
   ```sh
   git checkout main
   git merge --ff-only develop
   git push origin main
   ```
   `package.json`, `src/version.ts` and `.release-please-manifest.json` already say `0.1.0`.
2. From a clean checkout of `main`, build, verify and publish from your machine:
   ```sh
   npm ci
   npm run lint && npm run typecheck && npm test
   npm run check:package          # build + publint + attw + npm pack contents
   npm run test:examples
   npm login                      # an account with publish rights to the @rudderstack scope
   npm publish --access public    # no provenance: that needs a CI identity
   ```
3. Tag the release and create the GitHub release, which also seeds release-please:
   ```sh
   git tag v0.1.0
   git push origin v0.1.0
   gh release create v0.1.0 --title "v0.1.0" --notes "Initial release"
   ```
   Creating this release also triggers `publish.yml`; it fails harmlessly because 0.1.0 is already on npm (or because trusted publishing is not configured yet).
4. Configure the npm trusted publisher (setup step 2).

## How release-please takes over

- `.release-please-manifest.json` records the last released version (`0.1.0`) and release-please finds the `v0.1.0` tag, so it only considers commits after the manual release.
- On every push to `main`, release-please opens or updates a `chore: release x.y.z` PR with the version bump in `package.json`, `src/version.ts` (`x-release-please-version` marker) and the manifest, plus `CHANGELOG.md`. Before 1.0, `feat` bumps the minor version and `fix` the patch version.
- Merging that PR tags `vX.Y.Z` and publishes a GitHub release. The `release: published` event runs `publish.yml`, which checks the tag matches `package.json`, runs the tests and package checks, and publishes with `npm publish --provenance` through trusted publishing (OIDC; no npm token). Versions with a pre-release suffix go to the `next` dist-tag.
- To publish an existing tag again (for example after fixing the npm setup), run `Publish to npm` manually with that tag.

If release-please ever starts from the wrong commit, set `"bootstrap-sha"` in `release-please-config.json` to the commit of the last release and remove it after the next release PR.
