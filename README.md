<div align="center">

# strict-ratchet

**An overnight agent crew that turns on TypeScript `strict` mode, one file and one pull request at a time.**

[![ci](https://github.com/ananyasaras/strict-ratchet/actions/workflows/ci.yml/badge.svg)](https://github.com/ananyasaras/strict-ratchet/actions/workflows/ci.yml)
[![Quality Gate](https://sonarcloud.io/api/project_badges/measure?project=ananyasaras_strict-ratchet&metric=alert_status)](https://sonarcloud.io/summary/overall?id=ananyasaras_strict-ratchet)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Built for the WeMakeDevs **Night Shift** hackathon · Fixes by [Tirion](https://github.com/tirioncode/tirion) · Agents on [Omega](https://github.com/future-agi/omega) · Gated by [SonarQube Cloud](https://sonarcloud.io)

[Demo video](⟨fill in⟩) · [Latest morning report](runs/report-2026-12-21T19-13-55-688Z.md) · [Run logs](runs/)

</div>

---

## The problem

`TypeError: Cannot read properties of undefined` is one of the most common crashes in JavaScript. TypeScript can catch
it before it ships, but only with `strict` mode on.

Projects that started without `strict` rarely turn it on later. In our fork of
[obsidian-linter](https://github.com/ananyasaras/obsidian-linter), switching it on surfaces over 500 errors, about
8 in 10 of them about values that may be `null` or `undefined`. Fixing them all at once means one huge pull request
nobody can review, so `strict` stays off.

A real one, from `src/rules/remove-trailing-punctuation-in-heading.ts`:

```ts
class RemoveTrailingPunctuationInHeadingOptions {
  punctuationToRemove?: string = '.,;:!。，；：！';
}
// ...
while (endOfHeadingText > 0 && options.punctuationToRemove.includes(/* ... */)) {
//                              ~~~~~~~~~~~~~~~~~~~~~~~~~~~
// strict: 'options.punctuationToRemove' is possibly 'undefined'. (TS18048)
```

## What strict-ratchet does

Every night it works through those errors for you, one file at a time:

1. **Finds** every error that appears only with `strict` on, and queues the files with the fewest first.
2. **Fixes** one file with Tirion, running headless in its own git worktree.
3. **Proves** the fix changed types only: the compiled JavaScript must be identical.
4. **Opens** a small pull request and waits for CI and the SonarQube quality gate.
5. **Merges** only when everything passes. Anything it can't prove is left for a person, with the reason.

For the file above, Tirion removed one character: the option always has a default, so the `?` goes and TypeScript can
check every use of it. The compiled JavaScript is byte-identical, CI and the gate passed, and the crew merged it on its
own: [obsidian-linter#12](https://github.com/ananyasaras/obsidian-linter/pull/12).

Once a file is clean, the fork's CI fails any later change that adds a strict error back, so the count only goes down.

## Try it on your repo

See your own strict-mode debt in seconds. No tokens, no network, nothing is changed:

```sh
node dist/cli.js scan /path/to/your/typescript/repo
```

It lists every file's strict-only errors, fewest first, with totals.

## Results

Forks of two real open-source TypeScript projects, first runs 19 to 22 December 2026:

| Project | Strict errors | Files merged | Needs a person | Left alone, with reason |
| --- | ---: | ---: | ---: | ---: |
| [obsidian-linter](https://github.com/ananyasaras/obsidian-linter) | 515 → **476** | 19 | 5 | 31 |
| [express-openapi-validator](https://github.com/ananyasaras/express-openapi-validator) | 332 → **324** | 5 | 6 | 8 |
| **Total** | 847 → **800** | **24** | **11** | **39** |

The yield is honest, not impressive: more files were left alone than merged. The biggest causes are files where strict
mode and the project's own lint rules disagree, and files the triage step held back. Each one is listed with its reason
in the morning report, which makes it the next day's work list.

## How it works

```mermaid
flowchart LR
    H[Harvester<br/>TypeScript compiler] -->|Omega handoff| T[Triage<br/>rules + local model]
    T -->|risky| P[Needs a person]
    T -->|safe| F[Fixer<br/>headless Tirion]
    F --> V{Verifier<br/>no model}
    V -->|fail: one retry with the evidence| F
    V -->|still failing| X[Left alone, with reason]
    V -->|pass| R[Pull request]
    R --> G{CI + SonarQube<br/>quality gate}
    G -->|green| M[Merge]
    G -->|red or no verdict| P
```

| Agent | Role | Model |
| --- | --- | --- |
| **Harvester** | Compiles the project with and without `strict` and keeps the difference, per file. | none (TypeScript compiler API) |
| **Triage** | Receives each file by Omega handoff. Rules skip generated and vendored code and send public `.d.ts` files and files with more than 30 errors to a person. For the unclear middle, an Omega agent asks a local model. | `qwen3:4b` via Ollama, through Omega |
| **Fixer** | Runs `tirion` headless in the file's own worktree, with workspace-only access and permission prompts failing closed. It never pushes. | through Tirion |
| **Verifier** | Checks the fix (see below). | none |
| **Merger** | Opens the pull request, polls the SonarQube gate and merges only when every check is green. | none |

Omega runs each file as a checkpointed workflow, `prepare → fix → verify → publish → gate`, on a durable queue. Every
git and GitHub action is plain, deterministic code; no model ever pushes or merges.

## Why a merge can be trusted

A fix is published only if **all** of these hold:

- the target file has no strict errors left, and no other file gained one;
- only the target file changed;
- the compiled JavaScript is identical before and after, so runtime behaviour cannot have changed;
- the diff adds no `any`, non-null `!`, `as unknown as`, `@ts-ignore` or `@ts-expect-error`;
- the project's own build, tests, typecheck and lint pass.

It is merged only when CI is green **and** the SonarQube quality gate passes on the pull request. A failed check gets
one retry with the evidence; after that the file is left alone with its reason. Force pushes are never used, and
upstream repositories are never touched.

## Pull the plug

The crew is built to be killed mid-job. On restart it:

- stops any fixer left over from the dead run and resets that file's worktree;
- reuses a fix it already committed instead of paying for it twice;
- finds the existing pull request instead of opening a second one;
- reconciles its ledger with what GitHub says actually happened.

```sh
bash scripts/pull-the-plug.sh   # kills the night loop with kill -9 while a fixer is working, restarts it, checks the same file finishes
node dist/cli.js plug-test --runs 5   # stubbed: kills a run at different steps and checks nothing is repeated
```

## The morning report

Every run ends with a report in `runs/`: what merged, what needs you and why, what was left alone and why (lint
failures grouped by the rule that blocked them), cost per merged file, crash recoveries, heartbeats and model usage,
with a one-line verdict at the top.

The night also builds `runs/board.html`, an interactive version from the same logs: the error count over time, every
merged file with its diff and timeline, the files left alone grouped by reason, and a replay of each run.

Each run log comes twice: `runs/*.jsonl` for machines, and `runs/*.log`, one plain sentence per event, for people.

## Quick start

**Requirements:** Node.js 22.18+, [`tirion`](https://github.com/tirioncode/tirion) signed in to a model provider,
[`gh`](https://cli.github.com) signed in to GitHub, and a SonarQube Cloud project for each fork.
[Ollama](https://ollama.com) with `qwen3:4b` is optional; without it, unclear files go straight to the Fixer and the checks decide.

```sh
git clone https://github.com/ananyasaras/strict-ratchet.git
cd strict-ratchet
npm ci && npm run build
cp .env.example .env   # GitHub and SonarQube tokens go here; never commit it
```

1. List your forks in `repos.yaml` with their SonarQube organization, project key and Tirion provider profile. Only
   forks you own are accepted.
2. Add a `SONAR_TOKEN` secret to each fork and turn off SonarQube's Automatic Analysis for its project.
3. Set up each fork's CI, then merge the pull request it opens:

   ```sh
   node dist/cli.js init-fork --repo <you>/<fork> --sonar-org <org> --sonar-project <key>
   ```

4. Start the night shift from a normal terminal (the crew refuses to start inside a Tirion session):

   ```sh
   node dist/cli.js night --hours 6
   ```

## Commands

| Command | What it does |
| --- | --- |
| `night [--hours N] [--max-items N]` | Works every fork until the time is up. No new fix starts after the deadline; work in progress is saved for the next run. |
| `report [--since <ISO date>]` | Rebuilds the morning report from the ledger and logs. |
| `requeue <fileId>` | Puts a file that was left alone back in the queue. |
| `requeue --match "<text>" --since <ISO date>` | Requeues every file whose failure matches the text. |
| `requeue --untried` | Requeues files that were held back before the Fixer ever ran. |
| `scan <path>` | Lists strict-only errors per file for any local TypeScript repo. No tokens needed. |
| `init-fork --repo … --sonar-org … --sonar-project …` | Adds the ratchet check and SonarQube analysis to a fork. |
| `plug-test [--runs N]` | Crash-recovery test with stubbed workers. |

## Hackathon requirements

| Requirement | Where |
| --- | --- |
| Built with Tirion | Tirion wrote the agents, tests and CI; see [Tools used](#tools-used) |
| SonarQube Cloud, gate passing on `main` | [Quality gate](https://sonarcloud.io/summary/overall?id=ananyasaras_strict-ratchet); findings fixed and how the gate feeds Tirion: [docs/sonarqube.md](docs/sonarqube.md) |
| Agents running on Omega | [`src/omega/`](src/omega), [`src/item/flow.ts`](src/item/flow.ts), notes in [docs/omega-notes.md](docs/omega-notes.md) |
| 6 hours unattended, timestamped log | [`runs/⟨fill in⟩.log`](runs/) (readable) and its `.jsonl` twin |
| Pull-the-plug test | [`scripts/pull-the-plug.sh`](scripts/pull-the-plug.sh), shown in the demo video |
| Demo video, 3 minutes or less | [⟨fill in⟩](⟨fill in⟩) |

## Limitations

- **Low yield so far.** 24 of the 74 files handled so far were merged. Strict mode often needs a type assertion that the target
  project's lint rules reject; those files are left for a person rather than merged with a rule broken.
- **Types only, by design.** A fix that would change the compiled JavaScript is never merged, even if it is correct.
- **Large files are skipped.** Files with more than 30 strict errors, and public `.d.ts` files, go straight to a person.
- **SonarQube Cloud Free** only analyses the main branch and pull requests to it, and offers no webhooks, so the gate is
  polled; a gate that never answers leaves the pull request for a person.
- Harvester-to-Triage routing in Omega is deterministic by design (scripted routing models); only the decision on unclear
  files uses a real model.
- Three durability tests need a root-owned `/usr/bin/git`, so they fail in sandboxes that hide file ownership.

## Tools used

- **[Tirion](https://github.com/tirioncode/tirion)** was the main tool: it wrote the agents, the tests and the CI, and
  it is the Fixer that writes every strict fix at night.
- **[Omega](https://github.com/future-agi/omega)** runs the agents, handoffs, checkpoints and durable queue.
- **[SonarQube Cloud](https://sonarcloud.io)** gates this repository's `main` and every fix pull request.
- **Models, through Tirion:** Claude Sonnet 5.5 and GPT-6 Luna for fixes; `qwen3:4b` locally through Ollama for triage.
- **Other AI tools:** Claude Code, for early scouting, the morning report totals fix, test configuration and submission
  cleanup; and Claude, for planning, the morning report page design, the explainer videos and this README.

## License

[MIT](LICENSE)
