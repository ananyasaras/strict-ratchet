# SonarQube in strict-ratchet

SonarQube Cloud checks this repository on every push ([project](https://sonarcloud.io/summary/overall?id=ananyasaras_strict-ratchet)),
and the same check gates every pull request the crew opens on a fork.

## Findings fixed in this repository

Both commits below fixed issues SonarQube Cloud reported on this project; the issues are now closed.

### [`a5eda51`](https://github.com/ananyasaras/strict-ratchet/commit/a5eda51) fix: address Sonar reliability findings

| Rule | File | What was wrong | Fix |
| --- | --- | --- | --- |
| `typescript:S5850` | [`src/harvest/harvest.ts`](../src/harvest/harvest.ts#L141) | In the `isTestPath` regex, `\|` between unparenthesised alternatives left the operator precedence unclear. | Wrapped the alternatives in one non-capturing group. |
| `typescript:S2871` | [`src/item/flow.ts`](../src/item/flow.ts#L154) | `.sort()` with no comparator orders by UTF-16 code unit, not alphabetically. | `.sort((a, b) => a.localeCompare(b, "en"))` when listing workflow files. |

### [`3cffc7d`](https://github.com/ananyasaras/strict-ratchet/commit/3cffc7d) fix: address remaining reliability sort findings

| Rule | File | What was wrong | Fix |
| --- | --- | --- | --- |
| `typescript:S2871` | [`src/night.ts`](../src/night.ts#L48) | Reset times were sorted as plain strings, which breaks when time zone offsets differ. | New `byInstant` comparator: sorts by the parsed instant, unparseable values last, ties by `localeCompare`. A test covers offsets and bad values. |
| `typescript:S2871` | [`src/report.ts`](../src/report.ts#L90) | Run-log file names were sorted without a comparator. | `localeCompare(b, "en")`. |

## How the quality gate is used

1. Each fix is pushed as a pull request on the fork. The fork's workflow ([template](../templates/fork/ratchet-ci.yml))
   builds, runs the tests with coverage, runs the ratchet check and then the SonarQube scan.
2. [`SonarClient.waitForGate`](../src/sonar.ts#L52) polls the pull request's quality gate until it has a verdict:
   `OK`, `WARN`, `ERROR`, or `NONE` after a timeout.
3. [`decideMerge`](../src/merger.ts) merges only when the gate is `OK`, CI is green, the emitted JavaScript is
   identical and only the target file changed. `WARN` and a gate that never answers go to a person.
4. [The workflow's gate step](../src/item/flow.ts#L519) enforces a 30-minute limit and stops polling when the
   night's deadline arrives; the pull request stays pending and the next run picks it up.

## Issues go back to Tirion

When the gate is `ERROR` on a first attempt, the crew does not give up:

1. [`SonarClient.newIssues`](../src/sonar.ts#L39) reads the pull request's open issues (file, line, rule, message).
2. [The gate step](../src/item/flow.ts#L534) stores them in the item's record and sends the item back to `fixing`.
3. [`buildTask`](../src/fixer.ts#L87) adds them to Tirion's task under "SonarQube found these new issues on the
   previous attempt. Fix them too."
4. The new patch goes through verification, a new pull request update and the gate again. A second `ERROR` parks the
   item as `gate_failed`.
