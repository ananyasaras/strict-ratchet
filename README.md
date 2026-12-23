<div align="center">

# strict-ratchet

**An overnight agent crew that turns on TypeScript `strict` mode, one file and one pull request at a time.**

[![ci](https://github.com/ananyasaras/strict-ratchet/actions/workflows/ci.yml/badge.svg)](https://github.com/ananyasaras/strict-ratchet/actions/workflows/ci.yml)
[![Quality Gate](https://sonarcloud.io/api/project_badges/measure?project=ananyasaras_strict-ratchet&metric=alert_status)](https://sonarcloud.io/summary/overall?id=ananyasaras_strict-ratchet)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Built for the WeMakeDevs **Night Shift** hackathon · Fixes by [Tirion](https://github.com/tirioncode/tirion) · Agents on [Omega](https://github.com/future-agi/omega) · Gated by [SonarQube Cloud](https://sonarcloud.io)

[**Demo video**](https://youtu.be/BZ9S1sfen8s) · [**Morning report**](https://ananyasaras.github.io/strict-ratchet/runs/board.html) · [**6-hour run log**](runs/2026-12-22T17-05-39-737Z.readable.log)

<img src="docs/images/morning-report.png" alt="The morning report after the final night: 41 files went strict, 12 are waiting on you" width="900">

</div>

---

## In one paragraph

You go to bed. The crew works through your repo's strict-mode errors one file at a time: Tirion writes each fix,
plain code proves it changed nothing at runtime, CI and the SonarQube quality gate check it, and only then does it
merge. You wake up to small, reviewed-by-machine pull requests that are already merged, and a morning report that
tells you exactly which calls it left for you, and why.

**Across two real open-source codebases it merged 41 files and removed 127 strict errors (847 → 720), with no
broken build, no failed test, and no duplicate pull request, even after being killed mid-fix.**

## The problem

`TypeError: Cannot read properties of undefined` is one of the most common crashes in JavaScript. TypeScript can
catch it before it ships, but only with `strict` mode on.

Projects that started without `strict` almost never turn it on later. In our fork of
[obsidian-linter](https://github.com/ananyasaras/obsidian-linter), switching it on surfaces over 500 errors, about
8 in 10 of them about values that may be `null` or `undefined`. Fixing them all at once means one huge pull request
nobody can review, so `strict` stays off, and the crashes it would have caught keep shipping.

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

The option always has a default, so Tirion removed one character, the `?`, and TypeScript can now check every use
of it. Same JavaScript, byte for byte. CI and the gate passed, and the crew merged it on its own:
[obsidian-linter#12](https://github.com/ananyasaras/obsidian-linter/pull/12).

## Why it's useful

- **It turns a project nobody starts into a background chore.** No one has to block a week to "do strict mode".
  The work happens overnight, in pull requests small enough to read in a minute.
- **Every merge is safe by construction.** The compiled JavaScript must be identical before and after, so a fix can't
  change what the program does. Then the project's own build, tests and lint, CI, and the SonarQube gate all have to
  pass.
- **Progress can't slip back.** Once a file is strict-clean, the fork's CI fails any later change that adds a strict
  error, so the count only goes down. That's the ratchet.
- **It knows when to stop.** Big files, public type definitions and fixes that would need a lint rule broken go to a
  person, each with a plain reason. The morning report becomes the next day's to-do list.
- **It survives the night.** Kill it mid-fix and it picks up the same file on restart, without repeating work or
  opening a second pull request.

## Results

Forks of two real open-source TypeScript projects, 19 to 23 December 2026:

| Project | Strict errors | Files merged | Waiting for a person | Left alone, with reason |
| --- | ---: | ---: | ---: | ---: |
| [obsidian-linter](https://github.com/ananyasaras/obsidian-linter) | 515 → **443** | 28 | 6 | 11 |
| [express-openapi-validator](https://github.com/ananyasaras/express-openapi-validator) | 332 → **277** | 13 | 6 | 0 |
| **Total** | 847 → **720** | **41** | **12** | **11** |

- **Two full 6-hour unattended runs**, with readable logs:
  [GPT-6 Luna, 14:37 → 20:37 IST](runs/2026-12-22T09-07-48-072Z.readable.log) and
  [Claude Sonnet 5.5, 22:35 → 04:35 IST](runs/2026-12-22T17-05-39-737Z.readable.log). The full, unfiltered logs sit
  next to them in [`runs/`](runs/).
- **23 runs in total, 11 crashes recovered, 0 duplicate pull requests.**
- **Every merged file has proven identical JavaScript output.**

### Night two: a stronger model, the same rules

The first night left 8 files behind: the Verifier had refused GPT-6 Luna's fixes ("transpiled JS differs", tests
failed, or a banned `!`). For night two we requeued exactly those 8 and switched the Fixer to Claude Sonnet 5.5,
changing nothing else. Within 30 minutes it fixed 7 of them, through exactly the same checks
([#30](https://github.com/ananyasaras/obsidian-linter/pull/30) to
[#34](https://github.com/ananyasaras/obsidian-linter/pull/34),
[express#14](https://github.com/ananyasaras/express-openapi-validator/pull/14),
[express#15](https://github.com/ananyasaras/express-openapi-validator/pull/15)). The eighth was fixed during the
pull-the-plug test. The crew's checks don't care which model wrote a fix, so you can swap in a better one without
trusting it any more.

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
| **Harvester** | Compiles the project with and without `strict` and keeps the difference, per file, fewest errors first. | none (TypeScript compiler API) |
| **Triage** | Receives each file by Omega handoff. Rules route generated code, public `.d.ts` files and files over 30 errors to a person; for the unclear middle, an Omega agent asks a local model. | `qwen3:4b` via Ollama, through Omega |
| **Fixer** | Runs `tirion` headless in the file's own git worktree, with workspace-only access and permission prompts failing closed. It never pushes. | through Tirion |
| **Verifier** | Proves the fix is safe (see below). A refused fix goes back to the Fixer once, with the reason. | none |
| **Merger** | Opens the pull request, waits for CI and the SonarQube gate, and merges only when every check is green. | none |

Omega runs each file as a checkpointed workflow, `prepare → fix → verify → publish → gate`, on a durable queue.
Every git and GitHub action is plain, deterministic code; no model ever pushes or merges.

## Why a merge can be trusted

A fix is published only if **all** of these hold:

- the target file has no strict errors left, and no other file gained one;
- only the target file changed;
- the compiled JavaScript is identical before and after, so runtime behaviour cannot have changed;
- the diff adds no `any`, non-null `!`, `as unknown as`, `@ts-ignore` or `@ts-expect-error`;
- the project's own build, tests, typecheck and lint pass.

It is merged only when CI is green **and** the SonarQube quality gate passes on the pull request. If the gate fails,
its new issues go back to Tirion for one more try ([docs/sonarqube.md](docs/sonarqube.md)). Force pushes are never
used, and upstream repositories are never touched.

## Pull the plug

The crew is built to be killed mid-job. On restart it:

- stops any fixer left over from the dead run and resets that file's worktree;
- reuses a fix it already committed instead of paying for it twice;
- finds the existing pull request instead of opening a second one;
- reconciles its ledger with what GitHub says actually happened.

```sh
bash scripts/pull-the-plug.sh   # kill -9 the night loop while Tirion is fixing a file, restart, check the same file finishes
```

In the demo, the loop is killed while Tirion is fixing `openapi.metadata.ts`. On restart the same file is taken
back, verified and merged, and it still has exactly one pull request
([express#16](https://github.com/ananyasaras/express-openapi-validator/pull/16)).

## The morning report

Every night ends with a report you can read in a minute: **[open the latest one](https://ananyasaras.github.io/strict-ratchet/runs/board.html)**.

- **The headline first:** how many files went strict, and how many are waiting on you.
- **Needs you:** each pull request or file the crew left for a person, with the reason and a one-click action.
- **Left alone:** every file it refused, grouped by reason, so you can see patterns (for example, one lint rule
  blocking nine files).
- **The night:** every run on one timeline, merges and crash recoveries marked, and a readable log of any run.
- Click any file to see its full trail, from the first attempt to the merge, and its diff.

It's built from the run logs alone, and the same data is also written as Markdown
([example](runs/report-2026-12-22T23-48-01-654Z.md)). Each run log comes twice: `runs/*.jsonl` for machines and
`runs/*.log`, one plain sentence per event, for people.

## Try it on your repo

See your own strict-mode debt in seconds. No tokens, no network, nothing is changed:

```sh
node dist/cli.js scan /path/to/your/typescript/repo
```

It lists every file's strict-only errors, fewest first, with totals.

## Quick start

**Requirements:** Node.js 22.18+, [`tirion`](https://github.com/tirioncode/tirion) signed in to a model provider,
[`gh`](https://cli.github.com) signed in to GitHub, and a SonarQube Cloud project for each fork.
[Ollama](https://ollama.com) with `qwen3:4b` is optional; without it, unclear files go straight to the Fixer and the
checks decide.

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
| `requeue <fileId>` | Puts a file that was left alone back in the queue, for example to retry it with a stronger model. |
| `requeue --match "<text>" --since <ISO date>` | Requeues every file whose failure in the logs matches the text. |
| `requeue --untried` / `--fixer-failed` | Requeues files held back before the Fixer ran, or files the Fixer couldn't finish. |
| `scan <path>` | Lists strict-only errors per file for any local TypeScript repo. No tokens needed. |
| `init-fork --repo … --sonar-org … --sonar-project …` | Adds the ratchet check and SonarQube analysis to a fork. |
| `plug-test [--runs N]` | Crash-recovery test with stubbed workers, killing a run at different steps. |

## Hackathon requirements

| Requirement | Where |
| --- | --- |
| Built with Tirion | Tirion wrote the agents, tests and CI, and is the Fixer; see [Tools used](#tools-used) |
| SonarQube Cloud, gate passing on `main` | [Quality gate](https://sonarcloud.io/summary/overall?id=ananyasaras_strict-ratchet); findings fixed and how the gate feeds Tirion: [docs/sonarqube.md](docs/sonarqube.md) |
| Agents running on Omega | [`src/omega/`](src/omega), [`src/item/flow.ts`](src/item/flow.ts), notes in [docs/omega-notes.md](docs/omega-notes.md) |
| 6 hours unattended, timestamped log | [`runs/2026-12-22T17-05-39-737Z.readable.log`](runs/2026-12-22T17-05-39-737Z.readable.log) and [`runs/2026-12-22T09-07-48-072Z.readable.log`](runs/2026-12-22T09-07-48-072Z.readable.log), full logs and `.jsonl` twins alongside |
| Pull-the-plug test | [`scripts/pull-the-plug.sh`](scripts/pull-the-plug.sh), shown in the demo video |
| Demo video, 3 minutes or less | [youtu.be/BZ9S1sfen8s](https://youtu.be/BZ9S1sfen8s) |

## Design choices

- **Types only.** A fix that would change the compiled JavaScript is never merged, even if it's correct. Behaviour
  changes are a person's call.
- **Lint rules win.** When strict mode needs a type assertion the project's own linter forbids, the crew leaves the
  file for a person instead of breaking the rule.
- **Small files first.** Files with more than 30 strict errors, and public `.d.ts` files, go straight to a person.
- **The gate is polled.** SonarQube Cloud Free has no webhooks, so the crew polls the gate; a gate that never answers
  leaves the pull request for a person rather than merging blind.
- **Routing is deterministic.** Harvester-to-Triage routing in Omega follows fixed rules; only the decision on unclear
  files uses a model.

## Tools used

- **[Tirion](https://github.com/tirioncode/tirion)** was the main tool: it wrote the agents, the tests and the CI, and
  it is the Fixer that writes every strict fix at night.
- **[Omega](https://github.com/future-agi/omega)** runs the agents, handoffs, checkpoints and durable queue.
- **[SonarQube Cloud](https://sonarcloud.io)** gates this repository's `main` and every fix pull request.
- **Models, through Tirion:** Claude Sonnet 5.5 and GPT-6 Luna for fixes; `qwen3:4b` locally through Ollama for triage.
- **Other AI tools:** Claude for explainer videos

## License

[MIT](LICENSE)
