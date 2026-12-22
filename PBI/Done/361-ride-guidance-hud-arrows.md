---
id: "361"
title: "Ghidaj HUD cu săgeți pentru pickup/dropoff pasager"
status: "Done"
phase: "F"
release: "V1"
priority: "P1"
module: "Interfață"
depends_on: ["319", "347"]
owner: "orchestrator"
started_at: "2026-12-22T20:50:57.678Z"
completed_at: "2026-12-22T20:52:37.438Z"
---

# 361 Ghidaj HUD cu săgeți pentru pickup/dropoff pasager

## Obiectiv

Când ride-ul activ al jucătorului are un pickup sau dropoff real, HUD-ul afișează săgeți clare de ghidaj în stil heads-up display: un beacon pe ecran deasupra țintei și o săgeată pe marginea ecranului când ținta este în afara camerei sau în spate, cu distanța reală până la ancora pasagerului.

## Starea actuală și ce lipsește

- Existau doar markere `P/S/D` pe hartă și sprite-uri plutitoare în lume; nu existau săgeți HUD sau indicii de direcție când ținta nu era în fața camerei.
- Proiecția trebuie să fie pură, deterministă, fără stare de domeniu, fără citiri suplimentare și fără valori inventate când markerul lipsește sau aparține altui ride.

## Context și plan

- [Docs/TAXI.md](../../Docs/TAXI.md), [Docs/ARCHITECTURE.md](../../Docs/ARCHITECTURE.md), [DESIGN.md](../../DESIGN.md)
- Citește integral documentele relevante și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.

## Dependențe

- 319 — Fazele pasagerului, ocupare și markere în lume; trebuie să fie Done înainte de începere.
- 347 — UI flotă/curse/mod: listă, filtre, preluare, HUD și hartă; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] `projectRideGuidance` pur determinist rezolvă rolul `PICKUP`/`DROPOFF` din starea/etapa reală a ride-ului și faza pasagerului, folosește poziția reală a markerului potrivit și întoarce `null` pentru marker lipsă, străin, invalid sau ride terminal.
- [x] Distanța este distanța metrică reală ancoră-mașină, iar unghiurile sunt relative la mașină și la camera yaw, normalizate în `(-PI, PI]`.
- [x] HUD-ul desenează un beacon cu chevroane + inel + etichetă `P/D PICKUP/DROPOFF · distanță` peste ținta proiectată pe ecran și o săgeată dublu-chevron pe elipsă cu aceeași etichetă când ținta este off-screen/în spate.
- [x] Ghidajul apare doar pentru ride-ul legat de vehiculul condus de jucător și este ascuns în cursă, cinema, photo studio sau când lipsește markerul; nu adaugă listener-e, stare de domeniu sau citiri suplimentare.
- [x] Testele pure noi și probele browser existente trec fără regresii.

## Verificare

- `node --test tests/ride-guidance.test.mjs`
- `npm test`
- `npm run verify`
- `node tools/probe-fleet-ui.mjs`
- capturi live on-screen / off-screen / behind

## Dovezi de finalizare

Rezultat implementare: Am adăugat `src/ui/ride-guidance.js` cu `RIDE_GUIDANCE_VERSION`, `resolveRideGuidanceRole` și `projectRideGuidance` (pur, fără DOM/timer/random, inputuri înghețate, `null` onest pentru marker lipsă/străin/invalid). `src/main.js` expune `projectHudPoint` pentru proiecția 3D→ecran folosind camera reală. `src/ui/hud.js` calculează ghidajul doar pentru ride-ul legat de `playerVehicleId`, desenează pe ecran dublu-chevron + inel pulsant + etichetă `P PICKUP 70 m` / `D DROPOFF ...` deasupra ancorei, iar când ținta este off-screen sau în spate desenează o săgeată circulară dublu-chevron pe o elipsă orientată după bearing-ul relativ la cameră, cu etichetă și distanță reală. Testul live în `?test` a confirmat proiecție on-screen (`x=0.5, y=0.428, visible=true`, țintă la 70 m), arrow în spate la 40 m și ascundere când ride-ul nu este al jucătorului.

Verificări executate și rezultat: `node --test tests/ride-guidance.test.mjs` → PASS 4/4; `npm test` → PASS 1142/1142; `npm run verify` → PASS (132 module); `node tools/probe-fleet-ui.mjs` → PASS (`failures: []`); capturi live `.impeccable/review/guidance/14-guidance-onscreen.png`, `15-guidance-behind.png`.

Fișiere și documente actualizate: `src/ui/ride-guidance.js` (nou), `tests/ride-guidance.test.mjs` (nou), `src/ui/hud.js`, `src/main.js`, `DESIGN.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Ghidajul indică direcția și distanța către ancora reală de pickup/dropoff; nu desenează încă săgeți turn-by-turn pe asfalt de-a lungul traseului rutier (ar necesita expunerea traseului real al rutei către HUD). Pentru ride-uri fără marker real nu se inventează nicio țintă.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-22: Creat și finalizat; testat live on-screen/off-screen cu markerii reali ai pasagerului.
