---
id: "295"
title: "Estimatori V1 pentru cele 24 de chei de stil"
status: "Done"
phase: "A"
release: "V1"
priority: "P1"
module: "Moduri și learning"
depends_on: ["292", "293", "294"]
owner: "orchestrator"
started_at: "2026-12-17T18:02:45.738Z"
completed_at: "2026-12-17T18:50:48.428Z"
---

# 295 Estimatori V1 pentru cele 24 de chei de stil

## Obiectiv

Estimatorii V1 produc candidați explicați pentru toate cele 24 de chei, doar din dovezi suficiente și cu motive de refuz închise.

## Starea actuală și ce lipsește

- Implementează familiile de estimatori pentru viteză/ritm, accelerație/frânare, urmărire, semafoare, STOP/yield și schimbare de bandă.
- Separă headway de minimum gap și refuză identificarea când datele nu acoperă parametrul (`UNIDENTIFIED`, `INSUFFICIENT_EVIDENCE`).
- Păstrează candidații nepublicați și nu modifică profilul în timpul estimării.

## Context și plan

- [Docs/LEARNING.md](../../Docs/LEARNING.md)
- [Docs/PARAMETERS.md](../../Docs/PARAMETERS.md)
- [Docs/TELEMETRY.md](../../Docs/TELEMETRY.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 292 — Registru de oportunități, denominatori și ferestre de eligibilitate; trebuie să fie Done înainte de începere.
- 293 — Catalog și registru de parametri (schema 80 chei, V1 24); trebuie să fie Done înainte de începere.
- 294 — Ledger de dovezi, număr efectiv și încredere/contradicții; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Toate cele 24 de chei au cel puțin un estimator valid și fiecare candidat conține valoare, cheie, unitate, dovezi și motiv.
- [x] O singură observație sau o fereastră incompletă nu produce o valoare stabilă; formulele robuste documentate sunt respectate.
- [x] Estimatorii nu importă DOM, renderer, ceas sau surse ascunse de adevăr și sunt determiniști.
- [x] Rezultatele sunt validate împotriva catalogului și pot fi respinse atomic.

## Verificare

- `npm test -- estimators`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementat modulul pur `src/sim/estimators.js` cu estimatori V1 determiniști pentru toate cele 24 de chei M (familiile viteză/ritm, accelerație/frânare, urmărire, semafoare, STOP/yield și schimbare de bandă), formule robuste documentate (mediană, p50 nearest-rank cu trunchiere 10%, OLS pentru headway/min gap cu RMS rezidual și separare clară, limite/intervale pentru praguri, conversii la 120 Hz), utilizarea opțională a ledgerului de dovezi PBI 294 pentru suficiență/confidence/contradicții, statusuri și motive închise (`UNIDENTIFIED`, `INSUFFICIENT_EVIDENCE`, `WEAK_IDENTIFICATION_SPEED_VARIATION_REQUIRED` etc.), candidați înghețați nepublicați (`published: false`, `mutatesProfile: false`) fără mutarea profilului și validare atomică împotriva catalogului PBI 293 (`validateEstimatorCandidate`, `validateEstimatorCandidates`, `estimateAll`).

Verificări executate și rezultat: `npm test -- estimators` → 37 trecute, 0 eșuate; `npm test` → 305 trecute, 0 eșuate pe starea integrată; `node tools/verify.mjs` → toate verificările au trecut (10 pack-uri, 53 module, importuri/exporturi, fără globals interzise, referințe asset valide); `npm run docs:map` → `Docs/CODE_MAP.md` regenerat (53 module).

Fișiere și documente actualizate: `src/sim/estimators.js` (nou), `tests/estimators.test.mjs` (nou), `Docs/LEARNING.md`, `Docs/PARAMETERS.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Modul pur domeniu, neconectat la bucla live/worker; blend-ul, validarea de compatibilitate a delta-urilor de profil, store-ul/publicarea profilurilor și bucla live rămân PBI 296/297. `SEDAN_REFERENCE_CLASS` (4/8/10 m/s²) este valoare provizorie de pornire până la catalogul de clase auto și poate fi suprascrisă prin `referenceClass` validat. Media aritmetică pentru semnale rămâne limitarea de calibrare documentată.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-295` (commit `26ff870d`); integrat în main (merge curat), `finish` → Done.
