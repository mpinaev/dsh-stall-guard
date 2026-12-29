# Contributing

Thanks for helping. The plugin guards agent tool calls and must never change the
owner's limits or state without an explicit action.

## Development setup

For local work, install the checkout into a DSH profile as a link:

```sh
git clone git@github.com:mpinaev/dsh-stall-guard.git
cd dsh-stall-guard
npm test
dsh plugin --profile web add "link:$PWD"
```

Restart `dsh web` (the host half is read at startup) and reload the page (the
client half is served as a revision snapshot).

## Releases

1. Add the release entry to `CHANGELOG.md` under a heading with the release date
   and the new version.
2. Bump `version` in `package.json` **and** in the `version` assertion of
   `test/smoke.mjs`, which pins the released version on purpose.
3. `npm test` and `npm pack --dry-run`.
4. Commit, and push `master` and the tag `v<version>`.

Pushing the tag **is** the release: `.github/workflows/publish.yml` runs the test
suite, checks that the tag matches `package.json`, and publishes through npm
trusted publishing, so no token is stored in this repository, in Actions secrets,
or on anyone's machine. npm attaches provenance attestations on its own; do not
pass `--provenance`.

This relies on a trusted publisher configured once on npmjs.com for the package:
GitHub Actions, repository `mpinaev/dsh-stall-guard`, workflow file `publish.yml`,
permission "Allow npm publish".
