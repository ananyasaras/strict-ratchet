# strict-ratchet

[![ci](https://github.com/ananyasaras/strict-ratchet/actions/workflows/ci.yml/badge.svg)](https://github.com/ananyasaras/strict-ratchet/actions/workflows/ci.yml)
[![Quality Gate](https://sonarcloud.io/api/project_badges/measure?project=ananyasaras_strict-ratchet&metric=alert_status)](https://sonarcloud.io/summary/overall?id=ananyasaras_strict-ratchet)

An overnight agent crew that moves TypeScript codebases to `strict` mode, one file and one pull request at a time.

Turning on `strict` in an existing project surfaces hundreds of errors, so it rarely gets done. strict-ratchet works
through them while you sleep: [Omega](https://github.com/future-agi/omega) coordinates the agents and saves their
progress, [Tirion](https://github.com/tirioncode/tirion) writes each fix, and nothing is merged unless the checks and
the SonarQube quality gate pass.

Built for the WeMakeDevs **Night Shift** hackathon, mainly with Tirion.

## Results

Measured on forks of two real TypeScript projects,
[obsidian-linter](https://github.com/ananyasaras/obsidian-linter) and
[express-openapi-validator](https://github.com/ananyasaras/express-openapi-validator), as of 21 December 2026:

| Strict-only errors removed | Files fixed and merged | Parked with a reason |
|---:|---:|---:|
| 47 of 847 (5.5%) | 24 | 39 |

Yield is low: more files were parked than merged, and the parked reasons are the work list. The full list, with a link
to each pull request, is in the [latest morning report](runs/report-2026-12-21T19-13-55-688Z.md).

## How it works

```mermaid
flowchart LR
    H[Harvester<br/>TypeScript compiler] -->|handoff| T[Triage<br/>rules + local model]
    T -->|risky| P[Human review]
    T -->|safe| F[Fixer<br/>headless Tirion]
    F --> V{Verifier}
    V -->|fail, one retry| F
    V -->|pass| R[Pull request]
    R --> G{CI + SonarQube gate}
    G -->|green| M[Merge]
    G -->|red| P
```

| Agent | Job |
| --- | --- |
| Harvester | Finds the errors that appear only with `strict` on, per file, and queues the files. |
| Triage | Takes each file by Omega handoff. Skips generated code, sends risky files (public `.d.ts`, more than 30 errors) to a person, and asks a local Ollama model about unclear ones. |
| Fixer | Runs `tirion` headless in a git worktree of its own, with permission prompts failing closed. |
| Verifier | Plain code, no model (see below). |
| Merger | Plain code. Merges only on green CI and a passing SonarQube quality gate. |

Harvester and Triage run on Omega with scripted, deterministic models. Language models are used only by the Fixer and,
for unclear files, by Triage.

## Why the morning's work can be trusted

A fix is published only if all of these hold:

- the file has no strict errors left, and no other file gained one;
- the emitted JavaScript is unchanged, so the edit is types only;
- only the target file changed;
- the diff adds no `any`, `!`, `as unknown as`, `@ts-ignore` or `@ts-expect-error`;
- the project's own build, tests, typecheck and lint pass.

It is merged only if CI is green and the SonarQube quality gate passes. Anything else is retried once with the evidence,
then parked with its reason for a person to read. Force pushes are never used.

## Surviving a crash

Each file is an Omega workflow (`prepare → fix → verify → publish → gate`) with a checkpoint and a durable tool
journal. On restart the crew:

- stops any fixer process left over from the dead run and discards its unfinished edits;
- reuses committed patches instead of paying for the same fix twice;
- finds an existing pull request instead of opening a second one;
- reconciles its ledger with what GitHub says actually happened.

`bash scripts/pull-the-plug.sh` kills the night loop while a fixer is working, restarts it and shows the recovery.

## Morning report

Every night ends with a report (Markdown and HTML) in `runs/`: files fixed, pull requests waiting for you, parked
files with reasons, crash recoveries and model usage, with an honest one-line verdict at the top.

## Try it on your repo

See how far a local TypeScript project is from `strict`, with no tokens and no network:

```sh
npm ci && npm run build
node dist/cli.js scan ~/code/my-project
```

It prints the strict-only errors per file, most first, then the totals. The project needs a `tsconfig.json`, and its
dependencies installed so types resolve.

## Setup

Requirements: Node.js 22.18 or later, [`tirion`](https://github.com/tirioncode/tirion) signed in to a model provider,
[`gh`](https://cli.github.com) signed in to GitHub, and a SonarQube Cloud project for each fork you want worked on.
[Ollama](https://ollama.com) with `qwen3:4b` is optional; without it, unclear files are skipped.

```sh
git clone https://github.com/ananyasaras/strict-ratchet.git
cd strict-ratchet
npm ci
npm run build
```

1. List your forks in `repos.yaml`, each with its SonarQube organization, project key and Tirion provider profile.
   Only forks you own are accepted; upstream repositories are never touched. The fixer model is set by
   `FIXER_BASE_MODEL` in `src/fixer.ts`, and the provider profile must serve it.
2. Add a `SONAR_TOKEN` secret to each fork on GitHub and turn off SonarQube's Automatic Analysis for its project.
3. Open the CI setup pull request on each fork, then merge it:

   ```sh
   node dist/cli.js init-fork --repo <you>/<fork> --sonar-org <org> --sonar-project <key>
   ```

## Run the night shift

Run from a normal terminal; the crew refuses to start inside a Tirion session.

```sh
node dist/cli.js night --hours 6
```

| Command | What it does |
| --- | --- |
| `night [--hours N] [--max-items N]` | Works every fork until the time is up. `--max-items` is per fork per cycle. |
| `report [--since <ISO date>]` | Rebuilds the morning report from the ledger and logs. |
| `requeue <fileId>` | Puts a parked file back in the queue. `requeue --untried` does it for every parked file the fixer never started on. |
| `scan <path>` | Strict-only errors per file for a local repo. Read-only. |
| `plug-test [--runs N]` | Kills a stubbed run at different steps and checks that nothing is repeated. |

No new fixer starts after the deadline; work in progress is saved and picked up by the next run.

## The ratchet

The fork's CI fails when strict-only errors exceed the lower of `.github/ratchet-baseline.json` and the count at the
parent commit (a pull request's base, or the previous commit on push). The count can only go down. Fix pull requests
change only their target file, so outstanding ones never conflict over a shared baseline.

## Run logs

`runs/` holds, for every night, a timestamped JSON log (one event per line), a plain-sentence `.log` beside it with local
times and one heartbeat line per ten minutes, and the morning report.

## Development

```sh
npm run typecheck
npm run lint
npm run test:coverage
```

Three durability tests require a root-owned `/usr/bin/git`, so they fail inside sandboxes that hide file ownership.
Notes on the Omega APIs, where they differ from the documentation, are in [docs/omega-notes.md](docs/omega-notes.md).

## License

[MIT](LICENSE)
