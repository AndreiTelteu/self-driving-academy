---
id: "310"
title: "Actori live de flotă, politică comună și selecție/preluare"
status: "Done"
phase: "B"
release: "V1"
priority: "P1"
module: "Flotă și taxi"
depends_on: ["290", "296", "300", "302", "303", "304", "305", "306", "307", "308", "309"]
owner: "orchestrator"
started_at: "2026-12-17T21:40:14.763Z"
completed_at: "2026-12-17T22:16:30.218Z"
---

# 310 Actori live de flotă, politică comună și selecție/preluare

## Obiectiv

Flota devine populație autoritativă de actori (taxiuri și civili) cu proprietate unică, pași fizici la 120 Hz, politică comună și preluare din orice vehicul.

## Starea actuală și ce lipsește

- Implementează actorii live cu stare autoritativă, rută, bandă, autoritate de control, profil aplicat și ciclu de viață spawn/remove.
- Leagă profilul activ la toți actorii, inclusiv cei din afara camerei și cei viitori, cu alegeri probabilistice seed-uite.
- Implementează selecția, preluarea în MANUAL/LEARNING și revenirea în AUTO fără teleportare, cu un singur scaun PLAYER.

## Context și plan

- [Docs/FLEET.md](../../Docs/FLEET.md)
- [Docs/TRAFFIC.md](../../Docs/TRAFFIC.md)
- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- [Docs/PROFILES.md](../../Docs/PROFILES.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 290 — Autoritate de control și moduri AUTO/MANUAL/LEARNING; trebuie să fie Done înainte de începere.
- 296 — Profiluri imuabile, blend, candidate validation și barieră de activare; trebuie să fie Done înainte de începere.
- 300 — Lane graph direcționat și route planner A*; trebuie să fie Done înainte de începere.
- 302 — Behavior FSM și recuperarea din blocaj; trebuie să fie Done înainte de începere.
- 303 — Cruise targets, following policy și control longitudinal; trebuie să fie Done înainte de începere.
- 304 — Control lateral și politică de schimbare a benzii; trebuie să fie Done înainte de începere.
- 305 — Politici de semafoare și STOP, cu dovezi de oprire; trebuie să fie Done înainte de începere.
- 306 — Priorități explicite, sidecar și politică de yield; trebuie să fie Done înainte de începere.
- 307 — Explicații de decizie, cache-uri și fixture-uri de scenarii autonomie; trebuie să fie Done înainte de începere.
- 308 — Registru de flotă cu identități, clase și configurări deterministe; trebuie să fie Done înainte de începere.
- 309 — Sănătatea flotei, fapte închise și reset de scenariu; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Populația reală respectă limitele și fiecare actor are o singură sursă de adevăr, independentă de cameră.
- [x] Aceeași versiune de profil ajunge la toți taxii/civilii la tick-ul comun; schimbările afectează doar deciziile viitoare.
- [x] Preluarea suspendă ruta reală, păstrează pasagerul și cursa, iar revenirea reconciliază poziția fără teleport.
- [x] Actorii nu pot fi conduși simultan de două autorități; `dispose()` readuce ownership-ul la zero.

## Verificare

- `npm test -- fleet-actors`
- `node tools/verify.mjs`
- probe browser cu 24 taxiuri + 40 civili

## Dovezi de finalizare

Rezultat implementare: Implementat `src/sim/fleet-actors.js` ca modul pur autoritativ pentru actorii live (24 taxiuri + 40 civili) compus din registrul real de flotă, sănătatea flotei, controlul de autoritate/PLAYER seat (PBI 290), controllerul de activare a profilului la tick comun, harta procedurală 120 m, lane graph, route planner și stack-ul de autonomie (behavior FSM, cruise targets, following, longitudinal, lateral). Actorii au identitate/incarnație stabilă, stare autoritativă de poziție/bandă/rută, autoritate de control, profil aplicat, fapt explicit `blocked`, legătură opacă serviciu/cursă și ciclu de viață spawn/remove. Selecția este doar cameră; preluarea MANUAL/LEARNING și revenirea AUTO folosesc un singur PLAYER seat, păstrează ruta/serviciul și reconciliază poziția fără teleportare, refuzând explicit pozițiile neproiectabile. Compoziția live minimă este conectată în `src/main.js` pe pasul fix 120 Hz, cu handle `sim.fleetActors` și câmpuri `sim.data()`. `dispose()` readuce ownership-ul la zero.

Verificări executate și rezultat: `npm test -- fleet-actors` → 8/8 teste trecute; `npm test` → 594/594 teste trecute pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 82 module, importuri/exporturi, fără globale interzise, referințe asset); `npm run test:smoke` → trecut (primul cadru 19 frames, `sim.data().fleet` = 64/24/40, interacțiuni cursă/pauză/atlas/photo); `node tools/probe-panel-foundation.mjs` → trecut; `node tools/probe-settings.mjs` → trecut; `node tools/probe-learning-ui.mjs` → trecut; `node tools/probe-fleet-actors.mjs` → trecut (24 taxiuri + 40 civili live, simulare off-camera, selecție fără scriere de stare, activare profil la tick comun pentru toți cei 64 + vehicul viitor, preluare/reconciliere/return cu un singur PLAYER seat, ownership zero la dispose, cadrele continuă după dispose, fără erori de consolă; doar avertismentele preexistente de shader `THREE.WebGLProgram`). `npm run docs:map` → regenerat `Docs/CODE_MAP.md` (82 module).

Fișiere și documente actualizate: `src/sim/fleet-actors.js`, `src/main.js`, `tests/fleet-actors.test.mjs`, `tools/probe-fleet-actors.mjs`, `Docs/FLEET.md`, `Docs/PROFILES.md`, `Docs/TRAFFIC.md`, `Docs/AUTOPILOT.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Adaptorul de randare pentru actori (PBI 312) și adaptorul live pentru regulile de semafoare/STOP/prioritate/yield (PBI 311) rămân pentru PBIs ulterioare; actorii consumă fapte prin portul opțional `rules` și folosesc implicit `NONE` fără reguli autorate, iar `traffic.js` rămâne trafic ambiental de bază. UX-ul de taste/HUD/panou pentru preluare și rebind-ul fizic al mașinii hero rămân PBI 321/347; API-urile de selecție/preluare/reconciliere/return sunt expuse prin `sim.fleetActors`. UI-ul F2 de learning/profile aplică în continuare activarea pe harness-ul hero, în timp ce flota folosește aceleași versiuni imuabile din store prin handle-ul flotei. Bugetul <8 ms p95 nu a fost măsurat; limitele tehnice pe clase sunt valori interimare propuse. Autoritatea `modes` injectată extern nu are dezînregistrare pentru vehiculele eliminate, în timp ce autoritatea deținută de modulul pur se eliberează complet la `dispose()`.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-18: Claim → In Progress; implementat și verificat în worktree `pbi-310` (commit `87e6e34e`); integrat în main (merge curat), `finish` → Done.
