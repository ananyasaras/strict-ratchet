# TASKS

## M3 gate: run from your normal WSL terminal

Tirion is never nested inside the agent session. Run this yourself:

```sh
cd ~/strict-ratchet
npm ci && npm run build
# 1. one-time: open the CI-workflow PR on your fork, then merge it by hand and set SONAR_TOKEN on the fork
node dist/cli.js init-fork --repo ananyasaras/obsidian-linter --sonar-org ananyasaras --sonar-project ananyasaras_obsidian-linter
# 2. the gate: one item, harvest queue picks the file
node dist/cli.js run --repo ananyasaras/obsidian-linter --sonar-org ananyasaras --sonar-project ananyasaras_obsidian-linter --max-items 1 --wait
```

`ratchet` is the same as `node dist/cli.js` (bin `ratchet`). Needs `tirion` and `gh` (logged in) on PATH; set `TIRION_BIN` to override. `SONAR_TOKEN` in `.env` is optional (public project reads work without it).

The fork's SonarQube project key is `ananyasaras_obsidian-linter`. Still needed on your side: SONAR_TOKEN as a secret on the fork, and PR analysis enabled for it.

Resume after a usage limit: re-run the same `run` command. State lives in `runs/state` (ledger, queue, per-item checkpoints); `waiting_for_reset` items resume after the recorded reset time.
