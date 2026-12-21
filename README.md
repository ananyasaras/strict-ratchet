# strict-ratchet

An overnight agent crew that ratchets TypeScript repos toward `strict` mode.

Status: M1 skeleton. All CLI commands are stubs.

## Ratchet baseline

The fork's CI fails when strict-only errors exceed the lower of `.github/ratchet-baseline.json` and the count at the
parent commit (a PR's base, or the previous commit on push). Item PRs change only their target file, so outstanding
PRs never conflict over the baseline. A fork that already has `ratchet-ci.yml` keeps its old script until the
workflow is updated.

## Development

```sh
npm install
npm run typecheck
npm run test:coverage
npm run lint
```

Copy `.env.example` to `.env` and fill it in locally. Never commit `.env`.
