# Cutting a release

Nothing in this repository publishes by itself. No workflow calls a store API, uses a secret
(other than the token gitleaks needs to read a pull request's commits), pushes, makes a tag or makes a
GitHub release; `tests/unit/workflows.test.ts` checks every workflow file for this. The release
workflow only builds and packages the extension and leaves the result for a person to download.
Every step below that touches `main`, a tag, the Chrome Web Store or the developer account is
done by hand by the owner.

**Status.** The packaging command is in the repository: `npm run package` makes a fresh
production build, writes `release/webmcp-firewall-<version>.zip` and
`release/webmcp-firewall-<version>.zip.sha256`, and prints the path, the size and the sha256. It
checks the zip's own contents first and writes nothing if anything is wrong: a file that is not on
its allowed list, a missing file, a test build, a source map, a remote reference, a manifest unlike
the source one, or a prerelease version. `release/` is not committed. No release has been cut yet.

## The version

The version lives in `package.json` only. The build writes it into the manifest through
`manifestVersion` in `src/manifest.ts`, which takes `X.Y.Z` (each part from 0 to 65535, no
leading zeros) or a prerelease `X.Y.Z-tag`. For a prerelease the manifest's `version` is `X.Y.Z`
and its `version_name` is the full name. Any other version stops the build. The Chrome Web Store
takes only a version higher than the one it already has.

A prerelease has the same `version` as its release, so never upload a prerelease to the store:
the release would then need the next version. Chrome compares `version` only and ignores
`version_name`.

## Before a release

These are ordinary changes, made on a `feature/*` branch and merged into `develop` by pull request:

- Set the new version: `npm version <X.Y.Z> --no-git-tag-version` (it changes `package.json` and
  `package-lock.json`, and makes no commit and no tag).
- Write the changes under the top heading of `CHANGELOG.md`, `## <X.Y.Z> (not yet released)`.
- If a runtime dependency changed, run `npm run notices` and commit `THIRD_PARTY_NOTICES.txt`.
  The unit tests fail while the file is out of date.
- `npm run lint && npm run typecheck && npm test` and `npm run e2e:native` pass.

## Steps

1. **By hand, by the owner.** Open a pull request from `develop` to `main`, review it and merge
   it. Merging into `main` is the owner's decision; no workflow does it.
2. **By hand, by the owner.** On GitHub, open Actions, choose "Release package (manual)"
   (`.github/workflows/release.yml`) and run it on `main`. It runs only when started by hand,
   and it refuses any branch but `main`. It installs with `npm ci`, runs lint, the type check and
   the unit tests, runs `npm run package`, and uploads the zip and its `.sha256` file as a
   workflow artifact, kept for 14 days. It has read-only rights.
3. **By hand, by the owner.** Download the artifact `webmcp-firewall-package` from the workflow
   run. It holds `webmcp-firewall-<version>.zip` and `webmcp-firewall-<version>.zip.sha256`. The
   log of the `npm run package` step prints the same sha256 and the Node version it used.
4. **By hand, by the owner.** On your own machine, check out the same commit of `main`, use the
   same Node version as the workflow run (its log shows it, for example `Node v22.x.y`), run
   `npm ci && npm run package`, and compare the sha256 it prints with the one from the workflow
   run. They must be equal; if they are not, stop and find out why before uploading anything.
   The zip is the same byte for byte only with the same Node version: another Node version can
   bring another zlib, which compresses the same files to other bytes, so the sha256 differs even
   when the files inside are the same.
5. **By hand, by the owner.** Sign in to the Chrome Web Store developer dashboard with the
   developer account and upload the zip, following the store checklist in
   `docs/store/CHECKLIST.md` (it is written with the store texts). Submit it for review there.
6. **By hand, by the owner.** After the store accepts the version, tag the merged commit on
   `main` as `v<version>` (for example `git tag v0.4.0 <commit>`) and push the tag yourself.
7. **By hand, by the owner.** On a `feature/*` branch, change the top `CHANGELOG.md` heading from
   `(not yet released)` to the date the store published it, written `YYYY-MM-DD`, and merge that
   by pull request.

## Owner note: pinning the release workflow's actions

The workflows name each action by its major version tag (for example `actions/checkout@v4`), as
the rest of this repository does. A tag can be moved by whoever controls the action, so pinning the
release workflow's actions to full commit SHAs is the safer choice. It is a human step, by the
owner: on each action's GitHub page, open the release the tag points at, copy the full 40-character
commit SHA, and write it as `uses: actions/checkout@<sha> # v4.x.y`. Then add those exact `uses:`
values to `ACTIONS` in `tests/unit/workflows.test.ts`, which checks every action against that list.
