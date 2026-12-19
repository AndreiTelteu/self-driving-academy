---
id: "347"
title: "UI flotă/curse/mod: listă, filtre, preluare, HUD și hartă"
status: "Done"
phase: "B"
release: "V1"
priority: "P1"
module: "Interfață"
depends_on: ["290", "310", "316", "318", "319", "321", "336"]
owner: "orchestrator"
started_at: "2026-12-19T16:54:54.765Z"
completed_at: "2026-12-19T17:38:57.468Z"
---

# 347 UI flotă/curse/mod: listă, filtre, preluare, HUD și hartă

## Obiectiv

Jucătorul poate selecta orice taxi/civil, prelua/elibera controlul și vedea starea reală a cursei, ETA și modul în HUD/panou/atlas.

## Starea actuală și ce lipsește

- Implementează panoul Flotă/Curse cu ID, mod, etapă, pickup/dropoff, ETA, profil aplicat și motiv blocaj, cu filtre și sortare stabilă.
- Implementează comenzile propuse `E`/`U`/`Z`/`N`/`K` fără coliziuni cu tastele curente și indicatorul de mod în HUD.
- Integrează HUD-ul de cursă, progresul ETA, markerele și atlasul/minimapa fără a inventa valori când lipsesc.

## Context și plan

- [Docs/FLEET.md](../../Docs/FLEET.md)
- [Docs/TAXI.md](../../Docs/TAXI.md)
- [Docs/TRAFFIC.md](../../Docs/TRAFFIC.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 290 — Autoritate de control și moduri AUTO/MANUAL/LEARNING; trebuie să fie Done înainte de începere.
- 310 — Actori live de flotă, politică comună și selecție/preluare; trebuie să fie Done înainte de începere.
- 316 — Ciclul de viață al cursei: stare, evenimente și snapshot; trebuie să fie Done înainte de începere.
- 318 — ETA cu interval și progres certificat al rutei; trebuie să fie Done înainte de începere.
- 319 — Fazele pasagerului, ocupare și markere în lume; trebuie să fie Done înainte de începere.
- 321 — Compunerea curselor live, preluare/manual și continuitate; trebuie să fie Done înainte de începere.
- 336 — Fundația de panouri accesibile și dialoguri read-only; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Lista reflectă starea autoritativă a flotei și nu permite selectarea unui vehicul inexistent.
- [x] Preluarea/eliberarea acționează prin porturile domeniului și raportează refuzurile reale.
- [x] HUD-ul afișează motivele indisponibile în loc de `0 s` sau valori inventate.
- [x] Panoul respectă focus/Escape/refresh 10 Hz și nu deține starea jocului.

## Verificare

- `npm test -- fleet-ui`
- `node tools/verify.mjs`
- probe browser selecție/preluare/HUD

## Dovezi de finalizare

Rezultat implementare: Am implementat panoul accesibil Flotă/Curse în `src/ui/fleet-panel.js` pe host-ul PBI 336, cu trigger nativ `Fleet/Rides` și hotkey host `N` (aplicat doar dacă `N` nu e remapat pe o acțiune de mod; `E`/`U`/`Z` rămân acțiuni de mod remapabile, `K` rămâne dialogul KPI, `F2`/`F4`/`O`/`B` neatinse). Lista afișează toate taxiurile și civilele din starea autoritativă `fleetActors.list()` + `taxiService.readModel()`/claims + `passengers.frame()`, cu ID stabil, clasă, mod, etapă cursă, pickup/dropoff, ETA cu motiv explicit de indisponibilitate (`ETA_MISSING`, `ETA_INVALID`, motive de domeniu, `ARRIVED`), profil aplicat, sănătate și motiv blocaj; filtrele și sortarea stabilă păstrează rândurile filtrate, selecția schimbă doar ținta camerei, iar vehiculele inexistente/invalide sunt refuzate cu coduri închise. Preluarea/eliberarea trec exclusiv prin porturile host către `taxiService`/`fleetActors` și afișează refuzurile reale (`UNKNOWN_VEHICLE`, `UNKNOWN_TAXI`, `NOT_TAXI`, `NOT_PLAYER_DRIVEN` etc.); panoul nu deține stare, are focus/Escape prin host, zero listener-e globale, zero citiri/randări închis (`SKIPPED_CLOSED`) și refresh ≤10 Hz. HUD-ul read-only de mod/cursă/ETA/pasager/serviciu (`src/ui/taxi-hud.js`, integrat în `src/ui/hud.js`) și stratul de markere din atlas/minimapă (`src/ui/atlas.js`) folosesc pozițiile reale ale actorilor/ancorelor, cu `ACTIVE_RIDE_LOCK` pentru fast-travel în timpul cursei active și fără valori inventate. Am adăugat 12 teste deterministe, proba browser `tools/probe-fleet-ui.mjs` și am actualizat așteptările de triggeri din probele KPI/City și Company la cele patru butoane native (`Fleet/Rides`, `KPIs`, `City`, `Company`).

Verificări executate și rezultat: `npm test -- fleet-ui` → PASS 12/12; `npm test -- company-ui` → PASS 8/8; `npm test` → PASS 968/968 pe starea integrată; `node tools/verify.mjs` → PASS (10 pack-uri, 114 module, fără globals implicite, referințe assets valide); `npm run docs:map` → PASS (114 module în `Docs/CODE_MAP.md`); `npm run test:smoke` → PASS (primul cadru atins, `artifacts/smoke.png`); `node tools/probe-fleet-ui.mjs` → PASS (`failures: []`, zero erori consolă); `node tools/probe-company-panel.mjs` → PASS; `node tools/probe-kpi-city-ui.mjs` → PASS; probe existente secvențial → PASS: `probe-missions-ui`, `probe-panel-foundation`, `probe-settings`, `probe-learning-ui`, `probe-fleet-actors`, `probe-passenger`, `probe-campaign`, `probe-live-rides`, `probe-taxi-autopilot`, `probe-traffic-adapter`.

Fișiere și documente actualizate: `src/ui/fleet-panel.js`, `src/ui/taxi-hud.js`, `tests/fleet-ui.test.mjs`, `tools/probe-fleet-ui.mjs` (noi); `src/main.js`, `src/ui/hud.js`, `src/ui/atlas.js`, `src/ui/styles.css`, `tools/probe-kpi-city-ui.mjs`, `tools/probe-fleet-ui.mjs` (4 triggeri), `Docs/FLEET.md`, `Docs/TAXI.md`, `Docs/TRAFFIC.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md` (regenerat).

Limitări sau follow-up: Portul live de takeover/eliberare este doar pentru taxiuri, deci rândurile civile sunt listate și selectabile (țintă cameră) dar takeover/eliberare este refuzat cu `NOT_TAXI`; fizica de condus host pentru civile rămâne planificată. Panoul folosește politica host de pauză modală (fără mod live de observație); persistența flotei/save-restore și consumul complet al profilelor învățate rămân planificate. Nu s-a măsurat certificarea de performanță (<8 ms), doar corectitudinea deterministă și probele browser.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-19: Claim → In Progress; implementat și verificat în worktree `pbi-347` (commit `ae35b934`); integrat în main (conflicte `main.js`/`styles.css`/`probe-kpi-city-ui.mjs`/docs combinate cu PBI 349; probele actualizate la 4 triggeri), verificat pe starea integrată, `finish` → Done.
