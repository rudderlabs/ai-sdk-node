# Releasing @rudderstack/ai

Releases are automated with [release-please](https://github.com/googleapis/release-please) and npm [trusted publishing](https://docs.npmjs.com/trusted-publishers). Every version after 0.1.0 is published by `publish.yml` through trusted publishing.

## One-time setup (repository admins)

1. **GitHub App for release-please.** `release-please.yml` uses a GitHub App token, as in `rudder-sdk-node`, so release PRs get CI checks and published releases trigger the publish workflow. `vars.RELEASE_APP_CLIENT_ID` and `secrets.RELEASE_PRIVATE_KEY` are available to this repository as organization-level values; the app must also be **installed on this repository** (contents and pull-requests write).
2. **Branch protection** on `main`: require pull requests and the CI checks. Pull requests are squash-merged, so the PR title becomes the commit release-please reads.
3. **npm trusted publisher:** on npmjs.com, open `@rudderstack/ai` → Settings → Trusted publishing → GitHub Actions, with organization `rudderlabs`, repository `ai-sdk-node`, workflow file `publish.yml`, environment `npm`. Then set "Publishing access" to require two-factor authentication and disallow tokens.
4. **`npm` environment:** the publish job runs in the `npm` environment (Settings, Environments), restricted to `main` and `v*` tags. Keep the workflow file name `publish.yml` and the environment name `npm`: the trusted publisher matches both.
5. **Live examples (optional):** secrets `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `RUDDERSTACK_WRITE_KEY`, `RUDDERSTACK_DATA_PLANE_URL` enable the manual `Live examples` workflow.

## First release (0.1.0, historical)

0.1.0 was published by hand from the `v0.1.0` tag (`npm publish --access public`, no provenance), because trusted publishing can only be configured for a package that already exists on npm. `release-please-config.json` pinned it with `"release-as": "0.1.0"`; that pin is removed, so later versions follow the commits.

## How release-please takes over

- On every push to `main`, release-please opens or updates a `chore: release x.y.z` PR that bumps `package.json`, `src/version.ts` (`x-release-please-version` marker) and the manifest, and updates `CHANGELOG.md`. Before 1.0, `feat` and breaking changes bump the minor version and `fix` the patch version.
- Merging that PR tags `vX.Y.Z` and publishes a GitHub release. `publish.yml` then checks that the tag matches `package.json`, skips if that version is already on npm, runs the tests and package checks, and publishes through trusted publishing (OIDC; no npm token), without `--provenance`: npm adds provenance itself when the repo is public, and rejects it from internal or private repos. Versions with a pre-release suffix go to the `next` dist-tag.
- To publish an existing tag again (for example after fixing the npm setup), run `Publish to npm` manually with that tag; it skips versions that are already published.

If release-please ever starts from the wrong commit, set `"bootstrap-sha"` in `release-please-config.json` to the commit of the last release and remove it after the next release PR.
