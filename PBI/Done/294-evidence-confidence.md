---
id: "294"
title: "Ledger de dovezi, număr efectiv și încredere/contradicții"
status: "Done"
phase: "A"
release: "V1"
priority: "P1"
module: "Moduri și learning"
depends_on: ["292", "293"]
owner: "orchestrator"
started_at: "2026-12-17T17:21:40.654Z"
completed_at: "2026-12-17T18:02:26.812Z"
---

# 294 Ledger de dovezi, număr efectiv și încredere/contradicții

## Obiectiv

Dovezile pe fiecare parametru sunt agregate determinist, cu număr efectiv de observații, calitate, incertitudine și contradicții explicite.

## Starea actuală și ce lipsește

- Implementează ledgerul de dovezi per cheie din oportunități și episoade, fără duplicate și fără cadre ca unitate.
- Implementează numărul efectiv de eșantioane, stările `UNOBSERVED`/`WEAK`/`ZERO`/`OBSERVED`, calitatea și contradicțiile.
- Expune pragurile de suficiență pentru estimatori fără a publica sau activa profiluri.

## Context și plan

- [Docs/LEARNING.md](../../Docs/LEARNING.md)
- [Docs/TELEMETRY.md](../../Docs/TELEMETRY.md)
- [Docs/PROFILES.md](../../Docs/PROFILES.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 292 — Registru de oportunități, denominatori și ferestre de eligibilitate; trebuie să fie Done înainte de începere.
- 293 — Catalog și registru de parametri (schema 80 chei, V1 24); trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Numărul efectiv de observații nu este numărul de cadre și tratează corect aparițiile corelate.
- [x] `ZERO` observat cu dovezi suficiente rămâne distinct de `UNOBSERVED`; contradicțiile severe nu sunt medii ascunse.
- [x] Aceleași oportunități și seed-uri produc aceleași dovezi și aceeași stare de încredere.
- [x] Ledgerul nu creează job-uri, profiluri sau versiuni și respectă limitele de memorie.

## Verificare

- `npm test -- evidence`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: `src/sim/evidence.js` implementează ledgerul pur și mărginit de dovezi per cheie: calificare din oportunități rezolvate și eligibile pentru learning, ferestre de eligibilitate `FREE_TRAFFIC`/`ELIGIBLE`, prefix de artefact utilizabil, potrivire de identitate și cerințe specifice cheii (feature normalizat intenționat, rază de curbă cunoscută, STOP-necesar, stimulus observabil cu `reactionTicks` întregi); deduplicare pe `(opportunityId, occurrence)` cu păstrarea expunerii maxime; număr efectiv de episoade cu pliere pe cadre și corelații (`correlatedWith`), praguri de expunere la 120 Hz (1200 tick-uri pentru viteză, 30 tick-uri pentru restul), rotunjire la 3 zecimale și `exposureSeconds = tick-uri reprezentante / 120`; stări de dovezi închise `NO_EVIDENCE`/`INSUFFICIENT`/`READY`/`EXCLUDED`; praguri de suficiență expuse read-only pentru cele 24 de chei M (`EVIDENCE_THRESHOLDS`, `getSufficiencyThresholds`, `listSufficiencyThresholds`); strat de încredere cu stări `UNOBSERVED`/`WEAK`/`ZERO`/`OBSERVED`, calitate derivată din `min(1, effective/required) × penalizare`, incertitudine și contradicții explicite (`DISPERSED_EPISODE_VALUES`, `CONTRADICTORY_EPISODE_VALUES`, `ACCEPTED_AND_REFUSED_OVERLAP`, `INVERTED_ESTIMATOR_INTERVAL`), fără medii ascunse la contradicții severe; limite de memorie (`maxEpisodes` 32..4096, plafon 4096 × 1184 B sub bugetul de 8 MiB), refuzuri închise și `dispose` idempotent; ledgerul nu creează job-uri, profiluri sau versiuni și nu publică/activează nimic.

Verificări executate și rezultat: `npm test -- evidence` → 27/27 trecute (26 teste în `tests/evidence.test.mjs` + 1 test din `tests/parameters.test.mjs` selectat după nume); `npm test` → 268/268 trecute pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 52 module, importuri/exporturi, pack-uri, globale interzise, referințe asset); `npm run docs:map` → `Docs/CODE_MAP.md` regenerat (52 module); `git diff --check` fără probleme.

Fișiere și documente actualizate: `src/sim/evidence.js` (nou), `tests/evidence.test.mjs` (nou), `Docs/LEARNING.md`, `Docs/PARAMETERS.md`, `Docs/ROADMAP.md`, `Docs/ARCHITECTURE.md`, `Docs/README.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Modul pur de domeniu; cablarea live a producătorilor de telemetrie, estimatorii per cheie, blend-ul, validarea atomică a candidaților, coada/workerul, store-ul de profiluri și publicarea rămân planificate (PBI 295+). Ledgerul nu expune `snapshot`/`restore` (nu a fost cerut de PBI 294).

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-294` (commit `f3414a46`); integrat în main (conflicte ARCHITECTURE/ROADMAP combinate), `finish` → Done.
