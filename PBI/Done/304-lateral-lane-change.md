---
id: "304"
title: "Control lateral și politică de schimbare a benzii"
status: "Done"
phase: "B"
release: "V1"
priority: "P1"
module: "Autonomie și trafic"
depends_on: ["300", "301", "302", "303"]
owner: "orchestrator"
started_at: "2026-12-17T20:11:52.737Z"
completed_at: "2026-12-17T20:32:35.747Z"
---

# 304 Control lateral și politică de schimbare a benzii

## Obiectiv

Vehiculul urmărește banda și poate schimba banda opțional pe baza gap-ului, avantajului de viteză și cooldown-ului, cu continuitate.

## Starea actuală și ce lipsește

- Implementează compilarea traseului în direcții și control lateral la 120 Hz cu limite fizice.
- Implementează decizia de schimbare a benzii, latch-ul de continuitate și cooldown-ul.
- Tratează manevrele nefezabile ca limitări raportate, nu ca evidență de comportament prudent.

## Context și plan

- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- [Docs/TRAFFIC.md](../../Docs/TRAFFIC.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 300 — Lane graph direcționat și route planner A*; trebuie să fie Done înainte de începere.
- 301 — Road context autoritativ și index spațial semantic; trebuie să fie Done înainte de începere.
- 302 — Behavior FSM și recuperarea din blocaj; trebuie să fie Done înainte de începere.
- 303 — Cruise targets, following policy și control longitudinal; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Manevra începută are continuitate și nu este re-validată/resetată la fiecare tick.
- [x] Gap-ul și avantajul de viteză schimbă decizia; cooldown-ul este respectat.
- [x] Fără suport de bandă/manevră, refuzul este explicit și nu se produce o traiectorie invalidă.
- [x] Controlul lateral nu introduce frânare longitudinală ascunsă.

## Verificare

- `npm test -- lane-change`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementate modulele pure `src/sim/autonomy/lateral.js` (compilarea traseului în direcții/curburi cu geometrie exactă pentru `TURN`, validare endpoint `1e-6 m`, pas unghiular `20°`, limită pantă `0.08`, plafon 256 vârfuri, control lateral pur la 120 Hz cu preview `3 + 0.45 * viteză`, limită consultativă de viraj `3.5 m/s²`, verificări de coridor/înălțime/direcție/mers înapoi/sfârșit de rută și controller mărginit 110 actori/28.160 vârfuri/1024 identități) și `src/sim/autonomy/lane-change.js` (poartă explicită `OPTIONAL_OVERTAKE`, acoperire `COMPLETE`, cooldown 120 Hz inclusiv la limită `ceil(lane_change_cooldown*120-1e-9)` ticks, gap față/spate, avantaj de viteză, latch de continuitate `{ targetLaneId, startTick, lastChangeTick }` fără revalidarea porților de start, eliberare explicită cu păstrarea cooldown-ului și fapt `VALIDATED`/`NONE`/`UNKNOWN`). Controlul lateral nu emite frânare/throttle și nu scrie poziția.

Verificări executate și rezultat: `npm test -- lane-change` → 17 teste selectate (14 noi în `lane-change.test.mjs` + 3 din `estimators` cu „lane-change" în nume), 17 trecute, 0 eșuate; `npm test` → 439 teste, 439 trecute pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 64 module, importuri/exporturi, fără globals interzise, referințe asset); `npm run docs:map` → `Docs/CODE_MAP.md` regenerat (64 module).

Fișiere și documente actualizate: `src/sim/autonomy/lateral.js`, `src/sim/autonomy/lane-change.js`, `tests/lane-change.test.mjs`, `Docs/AUTOPILOT.md` (§6.3/§6.4 trecute la `Status: Partial` cu convenția 120 Hz și contractele implementate), `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md` (regenerat).

Limitări sau follow-up: Modulele sunt pure și nu sunt cablate în `src/main.js`, `src/core/runtime.js`, actorii live, FSM sau HUD; integrarea live rămâne planificată pentru PBI-urile ulterioare.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-304` (commit `5501dc8f`); integrat în main (merge curat), `finish` → Done.
