# 274 — proba de browser a interfeței live de learning și profil

Generată de `npm run learning:profile:probe`; Chromium 157.0.8103.51, viewport 1440x900.
Fixture: `274-live-learning-profile-browser-v1`. Rulează modulele reale 272/273/103/109/110/205/079/104/274 peste
harta reală; numai transportul `worker_threads` este harness-ul determinist folosit și de 273.

Capturi: [screenshots/profile-dialog.png](screenshots/profile-dialog.png), [screenshots/notifications.png](screenshots/notifications.png).

## Rezultat

| Fapt | Valoare |
| --- | --- |
| Notificări | ANALYZING, RESULT, PUBLISHED |
| Versiune publicată | `browser-274-composed~112` |
| Profil | 80 rânduri, 24 observate, 0 neobservate, 56 rezervate |
| Istoric | 2 versiuni, 1 modificări, restore PENDING |
| Import invalid | REJECTED · 2 → 2 versiuni |

## Verificări

| Check | Verdict | Expected | Actual | Detaliu |
| --- | --- | --- | --- | --- |
| `analyzing-kind` | PASS | ANALYZING | ANALYZING | queue admission is visible |
| `candidate-kind` | PASS | RESULT | RESULT | candidate is not published |
| `candidate-no-publication` | PASS | false | false | 110 has not applied the version yet |
| `candidate-explanation` | PASS | CHANGED | CHANGED | real evidence |
| `candidate-notification-dom` | PASS | true | true | the live DOM shows the unpublished candidate |
| `publication-kind` | PASS | PUBLISHED | PUBLISHED | applied 110 command |
| `publication-version` | PASS | browser-274-composed~112 | browser-274-composed~112 | immutable version |
| `publication-notification-dom` | PASS | true | true | the live DOM shows the publication |
| `profile-rows` | PASS | 80 | 80 | all 80 catalog keys |
| `profile-zero` | PASS | OBSERVED | OBSERVED | real zero |
| `profile-reserved` | PASS | 56 | 56 | R keys reserved |
| `history-versions` | PASS | true | true | immutable versions listed |
| `history-changes` | PASS | true | true | parent/child delta visible |
| `restore-not-before-confirmation` | PASS | NONE | NONE | first click only asks |
| `restore-requested` | PASS | PENDING | PENDING | explicit confirmation calls 114 |
| `restore-head` | PASS | profile-v1 | profile-v1 | the immutable base is active |
| `import-invalid-status` | PASS | REJECTED | REJECTED | invalid file is refused |
| `import-invalid-no-write` | PASS | 2 | 2 | profile unchanged |
| `import-invalid-disabled` | PASS | true | true | confirmation blocked |
| `fixture-status` | PASS | PASS | PASS | terminal fixture status PASS |
| `no-page-errors` | PASS | 0 | 0 | no page errors |
| `no-console-errors` | PASS | 0 | 0 | no console errors |

Final: **PASS** — toate verificările reale au trecut.
