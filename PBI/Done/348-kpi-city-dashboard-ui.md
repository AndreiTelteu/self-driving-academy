---
id: "348"
title: "HUD economie live, panou KPI și tablou consecințe oraș"
status: "Done"
phase: "C"
release: "V1"
priority: "P2"
module: "Interfață"
depends_on: ["299", "310", "316", "318", "322", "323", "324", "325", "336"]
owner: "orchestrator"
started_at: "2026-12-18T13:39:27.018Z"
completed_at: "2026-12-19T16:42:38.184Z"
---

# 348 HUD economie live, panou KPI și tablou consecințe oraș

## Obiectiv

Jucătorul vede venitul live, KPI istorice și comparația zilei curente cu ziua anterioară din read model-uri exacte, accesibile.

## Starea actuală și ce lipsește

- Implementează HUD-ul live pentru ziua/luna simulată și panoul KPI cu grafice, tabele și histogramă.
- Implementează tabloul orașului cu comparație zi curentă/anterior și feedback fără promisiuni de XP pierdut.
- Respectă pragurile de proiecție, stările `NO_DATA`/`UNAVAILABLE` și refresh-ul open-only.

## Context și plan

- [Docs/ECONOMY.md](../../Docs/ECONOMY.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 299 — Metrici de comportament, confort, serviciu și adaptoare KPI; trebuie să fie Done înainte de începere.
- 310 — Actori live de flotă, politică comună și selecție/preluare; trebuie să fie Done înainte de începere.
- 316 — Ciclul de viață al cursei: stare, evenimente și snapshot; trebuie să fie Done înainte de începere.
- 318 — ETA cu interval și progres certificat al rutei; trebuie să fie Done înainte de începere.
- 322 — Ceas economic simulat, zi/lună și epoch-uri; trebuie să fie Done înainte de începere.
- 323 — Tarife versionate, quote înghețat și decontare terminală; trebuie să fie Done înainte de începere.
- 324 — Recenzii simulate 0–5 din confort, incidente și eșecuri; trebuie să fie Done înainte de începere.
- 325 — Bucket-uri KPI pe zi/lună, istoric și proiecții; trebuie să fie Done înainte de începere.
- 336 — Fundația de panouri accesibile și dialoguri read-only; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Graficele și tabelele folosesc aceleași sume exacte; mediile sunt `ratingSum / reviewCount` și lipsa review-urilor este explicită.
- [x] Prima zi cu date nu este prezentată ca declin; absența evenimentelor nu produce comparație inventată.
- [x] Panourile nu rescanează istoricul și nu au cale către XP.
- [x] Textul nu promite niciodată XP pierdut sau pedepse nedocumentate.

## Verificare

- `npm test -- kpi-ui`
- `node tools/verify.mjs`
- probe browser KPI/city

## Dovezi de finalizare

Rezultat implementare: Am implementat HUD-ul live de economie (`src/ui/economy-hud.js`), panoul KPI (`src/ui/kpi-panel.js`) și tabloul orașului cu feedback de consecințe (`src/ui/city-panel.js`), compuse în `src/main.js` peste read model-urile reale in-memory de clock economic/tarif/ledger/review/KPI și peste fleet health/passenger, cu butoane native `KPIs`/`City` și hotkey-ul `K` deținut de host. HUD-ul are un singur `role="status"`, zero listener-e, citire max 10 Hz (12 tick-uri), scrie doar liniile modificate, afișează ziua/luna simulată și valori reale cu `historyScans: 0`/`ledgerScans: 0`/`xpWrites: 0`. Panoul KPI are fereastră implicită 12 luni/max 24, sloturi doar pentru lunile scurse, `NO_DATA`/null explicit vs `0 SDA` real, luna curentă `PARTIAL` cu bară de proiecție separată, medii exacte `ratingSum / reviewCount`, `NO_REVIEWS` explicit, șase grafice/tabele accesibile cu caption/`th scope`/tooltip/tabele tastatură, downsampling doar vizual (60/90) cu sume exacte/`exactPoints`, praguri de proiecție 10 curse/300 s cu motive închise `FEW_RIDES`/`SHORT_EXPOSURE`/`NO_MONTH`, refresh open-only ≤10 Hz și `SKIPPED_CLOSED` cu zero citiri când e închis. Tabloul City raportează proprietarii lipsă ca `UNAVAILABLE` cu motiv închis (nu zero), distanță planificată certificată/`NOT_CERTIFIED`, expunere certificată, comparație zi curentă/zi anterioară din bucket-uri copiate exact cu stări/direcții/ratings și `xp` structural zero, fără promisiuni de XP pierdut sau pedepse; HUD-ul de consecințe e ascuns înainte de primul eveniment, cu zero listener-e și `historyRebuilds`/`xpLossMessages` 0. Toate dialogurile sunt accesibile, cu focus trap/Escape/restaurare prin host și zero listener-e globale.

Verificări executate și rezultat: `npm test -- kpi-ui` → PASS 8/8; `npm test` → PASS 923/923 pe starea integrată; `node tools/verify.mjs` → PASS (10 pack-uri, 109 module, importuri/exporturi, globals interzise, referințe asset); `npm run docs:map` → PASS (109 module în `Docs/CODE_MAP.md`); `npm run test:smoke` → PASS (primul cadru atins, `artifacts/smoke.png`); `node tools/probe-kpi-city-ui.mjs` → PASS (`failures: []`, `consoleErrors: []`); probe existente secvențial → PASS: `probe-panel-foundation`, `probe-settings`, `probe-learning-ui`, `probe-fleet-actors`, `probe-traffic-adapter`, `probe-passenger`, `probe-campaign`, `probe-missions-ui`, `probe-taxi-autopilot`.

Fișiere și documente actualizate: `src/ui/economy-hud.js`, `src/ui/kpi-panel.js`, `src/ui/city-panel.js`, `tests/kpi-ui.test.mjs`, `tools/probe-kpi-city-ui.mjs` (noi); `src/main.js`, `src/sim/modes.js`, `index.html`, `src/ui/styles.css`, `tests/modes.test.mjs`, `tests/settings.test.mjs`, `tools/probe-settings.mjs`, `Docs/ECONOMY.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md` (regenerat). `KeyK` a devenit hotkey rezervat hostului `K`, iar testele/proba settings remapează pe `F6`.

Limitări sau follow-up: `src/main.js` compune read model-ele reale in-memory, dar producătorii live de ciclu de viață curse/ETA nu sunt încă conectați la store-urile economice; în compoziția browser City raportează corect rides/ETA ca `UNAVAILABLE` cu `NO_RIDE_LIFECYCLE_OWNER`/`NO_ETA_OWNER`, iar proba conduce pipeline-ul real quote→settlement→review prin handle-urile `sim.economy`. Ledgerul companiei/panoul companiei, persistența checkpoint și compunerea live dispatch/settlement/review rămân PBI-uri viitoare.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-18: Claim → In Progress; implementat și verificat în worktree `pbi-348` (commit `6135a9f5`); integrat în main (conflict ROADMAP rezolvat prin combinarea rândului Economy cu PBI 326 și 348), verificat pe starea integrată, `finish` → Done.
