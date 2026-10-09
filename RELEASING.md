# Releasing @rudderstack/ai

Releases are automated with [release-please](https://github.com/googleapis/release-please) and npm [trusted publishing](https://docs.npmjs.com/trusted-publishers). The very first version is published by hand, because trusted publishing can only be configured for a package that already exists on npm.

## One-time setup (repository admins)

1. **GitHub App for release-please.** `release-please.yml` uses a GitHub App token, as in `rudder-sdk-node`, so release PRs get CI checks and published releases trigger the publish workflow. `vars.RELEASE_APP_CLIENT_ID` and `secrets.RELEASE_PRIVATE_KEY` are available to this repository as organization-level values; the app must also be **installed on this repository** (contents and pull-requests write).
2. **Branch protection** on `main`: require pull requests and the CI checks. Pull requests are squash-merged, so the PR title becomes the commit release-please reads.
3. **npm trusted publisher** (after the first release, below).
4. **Live examples (optional):** secrets `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `RUDDERSTACK_WRITE_KEY`, `RUDDERSTACK_DATA_PLANE_URL` enable the manual `Live examples` workflow.

## First release (0.1.0)

`package.json`, `src/version.ts` and `.release-please-manifest.json` say `0.0.0`, and `release-please-config.json` pins the first release with `"release-as": "0.1.0"` (so the `feat!` commits cannot push it to 1.0.0).

1. **Open a PR from `develop` to `main` titled `feat: initial release of @rudderstack/ai` and squash-merge it.** release-please reads only the squashed commit, so the 0.1.0 changelog has a single "initial release" entry.
2. **Merge the release PR.** On that push to `main`, release-please opens `chore: release 0.1.0`, which bumps the version files to 0.1.0 and writes `CHANGELOG.md`. Merging it tags `v0.1.0` and creates the GitHub release. That release triggers `publish.yml`, which skips with a notice because `@rudderstack/ai` is not on npm yet.
3. **Publish from your machine at the tag:**
   ```sh
   git fetch --tags
   git checkout v0.1.0
   npm ci
   npm run lint && npm run typecheck && npm test
   npm run check:package          # build + publint + attw + npm pack contents
   npm run test:examples
   npm login                      # an account with publish rights to the @rudderstack scope
   npm publish --access public    # no provenance: that needs a CI identity
   ```
4. **Configure the npm trusted publisher:** on npmjs.com, open `@rudderstack/ai` → Settings → Trusted publishing → GitHub Actions, with organization `rudderlabs`, repository `ai-sdk-node`, workflow file `publish.yml`, no environment. Then set "Publishing access" to require two-factor authentication and disallow tokens.
5. **Remove `"release-as": "0.1.0"`** from `release-please-config.json` in a follow-up PR (`chore: let release-please pick versions`), so later releases follow the commits.

## How release-please takes over

- On every push to `main`, release-please opens or updates a `chore: release x.y.z` PR that bumps `package.json`, `src/version.ts` (`x-release-please-version` marker) and the manifest, and updates `CHANGELOG.md`. Before 1.0, `feat` and breaking changes bump the minor version and `fix` the patch version.
- Merging that PR tags `vX.Y.Z` and publishes a GitHub release. `publish.yml` then checks that the tag matches `package.json`, skips if that version is already on npm, runs the tests and package checks, and publishes with `npm publish --provenance` through trusted publishing (OIDC; no npm token). Versions with a pre-release suffix go to the `next` dist-tag.
- To publish an existing tag again (for example after fixing the npm setup), run `Publish to npm` manually with that tag; it skips versions that are already published.

If release-please ever starts from the wrong commit, set `"bootstrap-sha"` in `release-please-config.json` to the commit of the last release and remove it after the next release PR.
