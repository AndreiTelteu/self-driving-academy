---
id: "319"
title: "Fazele pasagerului, ocupare și markere în lume"
status: "Done"
phase: "B"
release: "V1"
priority: "P1"
module: "Flotă și taxi"
depends_on: ["316", "317"]
owner: "orchestrator"
started_at: "2026-12-18T11:25:29.564Z"
completed_at: "2026-12-18T11:59:17.296Z"
---

# 319 Fazele pasagerului, ocupare și markere în lume

## Obiectiv

Pasagerul are stare explicită (așteaptă, la bord, coborât) și markere vizuale `P`/`S`/`D` corelate cu cursa, fără ca randarea să decidă logica.

## Starea actuală și ce lipsește

- Implementează fazele de pasager și starea de ocupare din evenimentele cursei.
- Implementează randarea markerilor și a indicatorului de pasager în scena Three.js, cu pool-uri și fără mesh-uri per cadru.
- Ascunde/corectează markerii la reset, schimbare de sesiune sau curse terminale.

## Context și plan

- [Docs/TAXI.md](../../Docs/TAXI.md)
- [Docs/TRAFFIC.md](../../Docs/TRAFFIC.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 316 — Ciclul de viață al cursei: stare, evenimente și snapshot; trebuie să fie Done înainte de începere.
- 317 — Porți fizice de pickup/dropoff cu dovezi de viteză și staționare; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Markerii reflectă starea reală a cursei și nu pot finaliza singuri pickup/dropoff.
- [x] Un pasager nu există simultan în două taxiuri; resetul șterge markerele orfane.
- [x] Randarea folosește resurse prealocate și nu blochează tick-ul.
- [x] HUD-ul poate afișa faza și ocuparea din read model-ul pasagerului.

## Verificare

- `npm test -- passenger`
- `npm run test:smoke`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementat modelul read-only al pasagerului în `src/sim/passengers.js` (`createPassengerState`, `projectPassengerRide`, `createPassengerMarkerPool`, `passengerMarkerId`) cu tabelul exact de faze/ocupare/vizibilitate din `Docs/TAXI.md` §9, markere stabile `P`/`S`/`D` pe ID `(rideId, role)`, poziții doar din ancorele reale ale zonelor de serviciu, omisiuni `ZONE_MISSING`/`ANCHOR_MISSING` cu text accesibil și fără poziție inventată, refuz pentru curse străine, gardă împotriva dublării pasagerului în două taxiuri, text final păstrat pentru curse terminale și reset unic (`reset: true` → un singur `clear()`, apoi NONE gol nu scrie nimic). Implementat stratul Three.js `src/world/taxi-markers.js` cu pool fix (2 sprite-uri + 1 indicator pasager), actualizare render-only fără resurse per cadru, ascundere în spatele camerei la coordonata reală și respectarea vizibilității HUD/photo/cinema. Integrare minimă în `src/main.js` (sync 120 Hz, update render-only, reset Home, handle `?test` `sim.passengers`/`sim.passengerMarkers` și câmpuri `sim.data().passenger*`) și strip HUD phase/occupancy din read model în `src/ui/hud.js`.

Verificări executate și rezultat: `npm test -- passenger` → 18 teste selectate trecute (14 noi în `tests/passenger.test.mjs` + potriviri existente); `npm test` → 811/811 trecute pe starea integrată; `node tools/verify.mjs` → trecut (10 pack-uri, 97 module); `npm run test:smoke` → trecut (primul cadru atins, 0 erori consolă/shader); probe browser `panel-foundation`, `settings`, `learning-ui`, `fleet-actors`, `traffic-adapter`, `passenger` — toate trecute (proba passenger: `WAITING_PICKUP -> BOARDING -> ONBOARD -> DROPPING_OFF -> COMPLETED -> reset`, pool de 3 obiecte reutilizat, ≤5 comenzi/cadru, 0 erori consolă). `npm run docs:map` → 97 module regenerate.

Fișiere și documente actualizate: `src/sim/passengers.js` (nou), `src/world/taxi-markers.js` (nou), `src/main.js`, `src/ui/hud.js`, `tests/passenger.test.mjs` (nou), `tools/probe-passenger.mjs` (nou), `Docs/TAXI.md` (§1, §2, §9.3, §11.1), `Docs/ROADMAP.md`, `Docs/ARCHITECTURE.md`, `Docs/CODE_MAP.md` (regenerat cu `npm run docs:map`).

Limitări sau follow-up: Compunerea live a curselor/dispatch-ului/autopilotului rămâne PBI 321, deci în free drive normal starea pasagerului rămâne `NONE` până la compunerea curselor live; proba browser atașează un FSM real de cursă + porți pickup/dropoff prin handle-urile `?test`. Arta markerilor/indicatorului este procedurală simplă (fără modificări de pack); HUD-ul complet de cursă/ETA și panoul flotă rămân PBI 347.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-18: Claim → In Progress; implementat și verificat în worktree `pbi-319` (commit `8e242ec8`); integrat în main (conflicte ARCHITECTURE/ROADMAP/TAXI combinate), `finish` → Done.
