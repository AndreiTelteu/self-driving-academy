---
id: "362"
title: "Corecții preluare taxi: ownership HUD, vizibilitate hero, self-collision și reluare din pauză"
status: "Done"
phase: "B"
release: "V1"
priority: "P1"
module: "Flotă și taxi"
depends_on: ["310", "321", "347", "361"]
owner: "orchestrator"
started_at: "2026-12-22T20:53:02.900Z"
completed_at: "2026-12-22T20:55:58.928Z"
---

# 362 Corecții preluare taxi: ownership HUD, vizibilitate hero, self-collision și reluare din pauză

## Obiectiv

Preluarea manuală (`Take manual`) a unui taxi din flotă funcționează corect în jocul real: HUD-ul arată doar ride-ul taxiului condus, mașina hero nu mai apare suprapusă, taxiul se conduce stabil fără alunecare la viraj, iar acceptarea din meniul PIT LANE intră direct în condus.

## Starea actuală și ce lipsește

- HUD-ul afișa ride-ul activ al flotei și când jucătorul conducea mașina hero sau alt taxi, deși ride-ul aparținea altui taxi.
- `takeProbe()` și `rearView()` forțau `car.root.visible = true`, anulând ascunderea mașinii hero în timpul condusului taxiului.
- Lista de trafic folosită ca oponenți de coliziune conținea propriul actor al taxiului condus, cauzând explozie laterală/alunecare la viraj.
- Acceptarea unui takeover dintr-un panel Fleet deschis din PIT LANE restaura pauza, lăsând jucătorul în meniu în loc să conducă.

## Context și plan

- [Docs/TAXI.md](../../Docs/TAXI.md), [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md), [Docs/ARCHITECTURE.md](../../Docs/ARCHITECTURE.md)
- Citește integral documentele relevante și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.

## Dependențe

- 310 — Actori live de flotă, politică comună și selecție/preluare; trebuie să fie Done înainte de începere.
- 321 — Compunerea curselor live, preluare/manual și continuitate; trebuie să fie Done înainte de începere.
- 347 — UI flotă/curse/mod: listă, filtre, preluare, HUD și hartă; trebuie să fie Done înainte de începere.
- 361 — Ghidaj HUD cu săgeți pentru pickup/dropoff pasager; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] HUD-ul afișează `RIDE`/`PASSENGER`/săgeata de ghidaj doar când `ride.taxiId === playerVehicleId`; în hero sau într-un taxi fără ride propriu afișează `NO RIDE` + chip separat `FLEET RIDES ...`.
- [x] Passenger read model-ul urmărește taxiul preluat (`setTaxiId`) și revine la vizualizarea globală la eliberare; contractul `taxiHud` rămâne neschimbat pentru probe.
- [x] `takeProbe()` și `rearView()` salvează/restaurează vizibilitatea; în timpul condusului taxiului `car.root.visible === false`, iar dialul afișează `FLEET TAXI`.
- [x] Șoferul taxiului preluat nu se mai ciocnește cu propriul actor din lista de trafic; virajele stânga/dreapta sunt progresive, poziția și yaw-ul actorului urmează exact starea condusă, iar coliziunile cu celelalte vehicule rămân active.
- [x] Acceptarea unui takeover/return din Fleet închide panelul și intră direct în gameplay (`params.paused === false`) chiar dacă panelul a fost deschis din PIT LANE; Escape/refuzul păstrează restaurarea exactă a pauzei.
- [x] Testele, probele de fleet/live-rides/passenger/panel-foundation și smoke trec fără regresii.

## Verificare

- `npm run verify`
- `npm test`
- `npm run test:smoke`
- `node tools/probe-fleet-ui.mjs`
- `node tools/probe-live-rides.mjs`
- `node tools/probe-passenger.mjs`
- `node tools/probe-panel-foundation.mjs`
- test live cu click Fleet → Take manual → W/A/S/D în browser normal (`/`) și din PIT LANE

## Dovezi de finalizare

Rezultat implementare: Am legat vizibilitatea ride-ului din HUD de `playerVehicleId` (ride-ul altui taxi rămâne doar în chip-ul `FLEET`), am setat focusul passenger read model-ului pe taxiul preluat și l-am resetat la eliberare, am păstrat vizibilitatea mașinii hero în `takeProbe`/`rearView`, am exclus propriul actor al taxiului condus din `driveOpponents` (fără a elimina coliziunile cu ceilalți actori) și am făcut ca acceptarea din Fleet să reia direct jocul (`resumeAfterPanel(token, closeInfo)`), păstrând restaurarea exactă a pauzei pentru Escape/refuz. Dialul afișează `FLEET TAXI` când locul PLAYER este un taxi din flotă.

Testul live în browser normal (`/`, fără `?test`) cu click pe Fleet/Rides → Take manual pe taxiul cu ride: `activeElement` rămâne triggerul, dar `W` accelerează de la 13 la 53 km/h, taxiul se mișcă pe hartă, iar `car.root.visible === false`. Testul cu viraje (`?test`, W + D + A): înainte de fix, yaw se schimba ~0.12 rad dar mașina sărea lateral ~15 m și pierdea viteză; după fix, yaw `1.57 → 1.98 → 1.33`, deplasare laterală normală ~1 m, viteză în creștere 7.7 → 21.5 m/s, actorul taxiului egal cu starea condusă la fiecare pas. Capturi: `.impeccable/review/guidance/16-before-takeover-hero.png`, `17-after-takeover.png`, `18-driving-takeover.png`, `19-direct-take-driving.png`, `21-normal-after-take.png`, `22-normal-driving.png`.

Verificări executate și rezultat: `npm run verify` → PASS (132 module); `npm test` → PASS 1142/1142; `npm run test:smoke` → PASS; `node tools/probe-fleet-ui.mjs` → PASS; `node tools/probe-live-rides.mjs` → PASS; `node tools/probe-passenger.mjs` → PASS; `node tools/probe-panel-foundation.mjs` → PASS; test live normal și PIT LANE → PASS cu zero console errors.

Fișiere și documente actualizate: `src/main.js`, `src/ui/hud.js`, `src/ui/panels.js`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Preluarea civililor rămâne refuzată (`NOT_TAXI`); ride-urile sunt în continuare ale taxiurilor din flotă, nu ale mașinii hero. Verificările live sunt observații single-run în headless Chrome, nu certificări de performanță pe GPU desktop.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-22: Creat și finalizat; validat cu teste, probe browser și sesiuni live de condus.
