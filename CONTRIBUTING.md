# Contributing

## Setup

<https://marcalexiei.github.io/contribute/setup-pnpm-nvm.html>

```bash
pnpm install
pnpm typecheck
pnpm test          # unit tests; the playground integration test needs that repo checked out and readable by gh
pnpm lint:js       # oxlint; `pnpm lint:js:fix` applies what it can
pnpm format:check  # oxfmt; `pnpm format` rewrites
pnpm build         # rolldown -> dist/index.js
```

## Tests

Unit tests sit next to the code in `src/`. Anything that needs a real repository lives in `test/`,
against fixtures in `test/fixtures/`: each shape is built once per run and copied per test, so a
test may commit and tag freely without paying to rebuild the history.

`test/integration.local.test.ts` drives the playground checkout and skips itself when that
repository is absent or `gh` cannot read it (it is private), so it runs locally and not in CI.

## Changesets

Every user-facing change needs a [changeset](https://marcalexiei.github.io/contribute/release-changesets.html#add-a-changeset): this action
reads them to attribute a release, so a missing one means the PR goes unmentioned in its own comments.

Its summary opens with a conventional-commit title. Add a short description only if the title leaves
something unsaid.

## Commit rules

<https://marcalexiei.github.io/contribute/commit-rules.html>

## Releasing

`dist/` is gitignored and never lives on `main`. A release commits it through the API as a child of
`main`'s HEAD, so GitHub signs it, and tags that commit `vX.Y.Z`. Publishing the release moves the
`vX` tag to it, so the major ref always points at a built bundle.

`pnpm bump` and `pnpm release` drive that from CI; neither is meant to be run by hand on a clone.
Publishing also opens a PR that pins the README example to the new tag's commit, and the release
workflow then runs the action, pinned to an earlier release, to comment on the PRs it shipped.
