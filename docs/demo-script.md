# Demo video script (3 minutes or less)

Record the screen. Cut the waiting; keep the clock or log timestamps visible so cuts are honest.

| Time | On screen | Say |
| --- | --- | --- |
| 0:00 | README title and diagram on GitHub | "Turning on TypeScript strict mode means hundreds of errors. strict-ratchet fixes them overnight, one pull request per file." |
| 0:20 | Tirion, with this project's session open, asking for a change and showing the Sonar check | "I built it with Tirion, and SonarQube checks what it writes." |
| 0:45 | Terminal: `bash scripts/demo.sh 20`, events scrolling | "Omega hands each file from harvester to triage to fixer. The fixer is headless Tirion." |
| 1:10 | A merged fix pull request: the diff, then its checks | "Types only: the emitted JavaScript is identical. It merged because CI and the Sonar gate passed." |
| 1:35 | Terminal: `bash scripts/pull-the-plug.sh` | "Now I kill it in the middle of a fix." |
| 1:55 | `kill -9`, restart, `fixer.orphan_recovered`, verdict | "It restarts, clears the orphaned worker and carries on with the same file." |
| 2:20 | Morning report HTML | "In the morning: what merged, what is parked and why." |
| 2:40 | SonarQube Cloud dashboard and the 6-hour log | "Quality gate passed, and six hours unattended." |

Pages to open before recording:

- https://github.com/ananyasaras/express-openapi-validator/pull/6
- https://sonarcloud.io/summary/overall?id=ananyasaras_strict-ratchet
