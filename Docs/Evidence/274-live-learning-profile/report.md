# 274 — interfața live de learning și profil

Generată de `npm run learning:profile`. Contract UI `274-live-learning-profile-ui-v1`, previzualizare import `274-live-profile-import-v1`.

## Scenarii

- `live-notification-and-publication`
- `insufficient-evidence`
- `error`
- `profile-panel-history-import`
- `invalid-import`

## Verificări

| Check | Verdict | Expected | Actual | Detaliu |
| --- | --- | --- | --- | --- |
| `analyzing-kind` | PASS | ANALYZING | ANALYZING | queue admission |
| `analyzing-mode` | PASS | LEARNING | LEARNING | job mode |
| `candidate-kind` | PASS | RESULT | RESULT | unpublished candidate |
| `candidate-not-published` | PASS | false | false | no 110 activation yet |
| `explanation-changed` | PASS | CHANGED | CHANGED | real delta |
| `explanation-evidence` | PASS | true | true | episodes and contexts are real |
| `publication-kind` | PASS | PUBLISHED | PUBLISHED | applied 110 command |
| `publication-version` | PASS | 274-report-composed~112 | 274-report-composed~112 | real version id |
| `publication-count` | PASS | 1 | 1 | one applied activation |
| `insufficient-kind` | PASS | INSUFFICIENT_EVIDENCE | INSUFFICIENT_EVIDENCE | missing evidence is explicit |
| `insufficient-missing` | PASS | true | true | concrete missing observations |
| `insufficient-no-version` | PASS | 0 | 0 | no version without evidence |
| `insufficient-explanation` | PASS | INSUFFICIENT_EVIDENCE | INSUFFICIENT_EVIDENCE | explanation has no version |
| `error-result` | PASS | FAILED | FAILED | closed 273 failure |
| `error-kind` | PASS | ERROR | ERROR | error is not a success |
| `error-not-published` | PASS | false | false | error never becomes publication |
| `error-no-version` | PASS | 0 | 0 | no version on error |
| `closed-no-read` | PASS | 0 | 0 | no read while closed |
| `profile-rows` | PASS | 80 | 80 | all catalog keys |
| `zero-observed` | PASS | OBSERVED | OBSERVED | real zero |
| `zero-text` | PASS | true | true | zero is visible |
| `unobserved-null` | PASS | UNOBSERVED | UNOBSERVED | null is not zero |
| `unobserved-text` | PASS | true | true | explicit text |
| `reserved-keys` | PASS | 56 | 56 | R keys stay reserved |
| `history-versions` | PASS | 2 | 2 | immutable versions |
| `history-delta` | PASS | true | true | parent-child delta |
| `restore-first-click` | PASS | 0 | 0 | first click asks only |
| `restore-confirmed` | PASS | 1 | 1 | second click restores |
| `restore-version` | PASS | profile-274-report@2 | profile-274-report@2 | selected child |
| `import-invalid` | PASS | REJECTED | REJECTED | invalid file |
| `import-invalid-no-write` | PASS | 0 | 0 | nothing written |
| `import-invalid-disabled` | PASS | true | true | confirmation blocked |
| `import-preview` | PASS | VALID | VALID | preview only |
| `import-preview-no-write` | PASS | 0 | 0 | still nothing written |
| `import-confirm-enabled` | PASS | false | false | confirmation enabled |
| `import-confirmed` | PASS | 1 | 1 | explicit confirmation writes once |
| `closed-no-listeners` | PASS | 0 | 0 | no global listener |
| `tab-moves` | PASS | true | true | Tab stays inside the dialog |
| `focus-moves` | PASS | true | true | focus entered the dialog |
| `escape-closes` | PASS | false | false | Escape closes through the surface |
| `focus-restored` | PASS | true | true | focus returned |
| `surface-calls` | PASS | 2 | 2 | open and close requested |
| `import-invalid-profile-unchanged` | PASS | 1 | 1 | store unchanged |
| `import-invalid-status` | PASS | REJECTED | REJECTED | invalid checksum shape |

**Rezultat:** 44/44 — PASS.

## Limitări

- Raportul este un transcript determinist peste modulele reale 109/110/205/273/272; nu este o captură de browser și nu măsoară FPS/GPU.
- Proba de browser este separată în `browser.json`/`browser.md` și rulează numai când Playwright este disponibil.
- Persistența durabilă (278) și setările (279) rămân în afara acestui PBI.
