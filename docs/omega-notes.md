# Omega notes

## M2: Omega API check (installed 1.5.0 vs. the docs/typings)

Packages: `@future-agi/omega-core`, `-sdk`, `-memory` 1.5.0 (never the `@omega` scope). `omega-memory` is installed but unused in M2.

Differences found while checking the installed API against the docs and typings:

1. **`omega_handoff` argument name.** The docs and the `HandoffRequest` type say `toAgentId`. The tool's real input schema takes `agent`. A call with `toAgentId` fails with "Handoff target is missing or not in the agent's handoffs allowlist". We use `agent`.
2. **Approval handler is the only record.** With `handoffPolicies[].requireApproval`, `app.run` calls `approveHandoff(req)`. Without a handler the hop is not routed. A refusal shows up as `metadata.handoffBlocked` and `metadata.handoffApprovals`, and the doc says no trace event carries it. So we log `handoff.approval` ourselves from the handler.
3. **Run output shape.** `RunOutput` has `id, agentId, sessionId, content, metadata`. There is no `output` or `text` field.
4. **Model on a blocked hop.** After a refused handoff the runtime sends the model a further turn, so a scripted model must answer a second call.
5. **No-key models.** `scriptedModel` / `functionModel` come from `@future-agi/omega-core/testing`, not the root export. We use `functionModel`; tests need no network and no Ollama.
6. **Durable queue.** It is `createWorkQueue({ filePath })` under the `harness-os/process-queue` module, re-exported from the core root. Priority has only four levels, so ordering "fewest errors first" is done by enqueue order, with `idempotencyKey = fileId` for dedup.
7. **Handoff has no success hook.** A routed (ungated) handoff gives no callback, so the Harvester model function logs `handoff.request` itself.

## M2 decisions

- Unclear = more than 10 and at most 30 strict-only errors with no rule hit; those go to `qwen3:4b` via Ollama. Any Ollama failure answers "park", never "fix".
- Added the ledger transition `queued -> pr_for_human` so risky items can end there directly.
- `typescript` moved from devDependencies to dependencies (the harvester uses the compiler API at runtime).

## M3: Omega workflow / run controller API notes

1. `defineWorkflow` returns a wrapper `{ workflow, agents, tools }`, not an `AgentWorkflow`. `AgentWorkflowRunner.run/resume` take `wf.workflow`.
2. Checkpoints have `phase` (not `status`). A failed tool step yields a `failed` checkpoint; `resume` re-runs only the failed node, completed nodes are skipped.
3. Without a tool journal Omega warns `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT`: tool steps re-run on resume. Our steps are idempotent (they check the world first) and we persist checkpoints through `onCheckpoint`.
4. `DurableRunController` runs agents, not graphs. It keeps the lifecycle record per item run (submit, claim, complete, fail, pause); the graph runs under `AgentWorkflowRunner`.
5. `FileDurableRunStore` encrypts with a key file under `$OMEGA_HOME` (default `~/.omega`); we point `OMEGA_HOME` into the gitignored state dir.
3a. **Journal absent, how we cover it.** Every side effect checks the world first: `ensureClone`/`ensureWorktree` reuse what exists, `push` skips when the remote sha matches, `ensurePr` finds the open PR, `merge` skips a non-open PR, the ledger refuses repeated transitions, and a re-run fixer step simply re-diagnoses the worktree. A re-run tool node repeats no external effect. **M4 needs** (not built): an Omega tool journal, or our own per-step result record keyed by fileId and attempt, so a resumed run skips the paid Tirion call instead of repeating it, and a stored PR number and gate verdict so resume does not poll twice.
6. Added ledger transition `gate_pending -> fixing` for the one gate-failure retry.
