# TASKS

## M3 gate: run from your normal WSL terminal

Tirion is never nested inside the agent session. Run this yourself:

```sh
cd ~/strict-ratchet
npm ci && npm run build
# 1. one-time: open the CI-workflow PR on your fork, then merge it by hand and set SONAR_TOKEN on the fork
node dist/cli.js init-fork --repo ananyasaras/obsidian-linter --sonar-org ananyasaras --sonar-project <FORK_SONAR_PROJECT_KEY>
# 2. the gate: one item, harvest queue picks the file
node dist/cli.js run --repo ananyasaras/obsidian-linter --sonar-org ananyasaras --sonar-project <FORK_SONAR_PROJECT_KEY> --max-items 1 --wait
```

`ratchet` is the same as `node dist/cli.js` (bin `ratchet`). Needs `tirion` and `gh` (logged in) on PATH; set `TIRION_BIN` to override. `SONAR_TOKEN` in `.env` is optional (public project reads work without it).

Blocked on you: the **fork's SonarQube project key** (still `<PUT KEY HERE>`; the CLI refuses to run until set) and the fork's SonarQube PR analysis (SONAR_TOKEN secret on the fork).

Resume after a usage limit: re-run the same `run` command. State lives in `runs/state` (ledger, queue, per-item checkpoints); `waiting_for_reset` items resume after the recorded reset time.
