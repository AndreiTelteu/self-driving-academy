---
id: "311"
title: "Adaptor live pentru regulile de trafic și observația jucătorului"
status: "Done"
phase: "B"
release: "V1"
priority: "P1"
module: "Autonomie și trafic"
depends_on: ["301", "302", "305", "306", "310"]
owner: "orchestrator"
started_at: "2026-12-17T22:16:52.928Z"
completed_at: "2026-12-17T23:03:49.241Z"
---

# 311 Adaptor live pentru regulile de trafic și observația jucătorului

## Obiectiv

Traficul civil folosește regulile live de semafor, STOP, prioritate, yield, schimbare de bandă și recuperare, iar încălcările jucătorului sunt observate din fapte.

## Starea actuală și ce lipsește

- Implementează adaptorul care publică semnalele, regulile STOP, prioritățile, yield-ul și canalele de schimbare de bandă către actori.
- Detectează și raportează încălcările jucătorului fără a modifica fizica sau a inventa evenimente.
- Gestionează deadlock-urile, stagnarea și costul per pas cu limite măsurabile.

## Context și plan

- [Docs/TRAFFIC.md](../../Docs/TRAFFIC.md)
- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 301 — Road context autoritativ și index spațial semantic; trebuie să fie Done înainte de începere.
- 302 — Behavior FSM și recuperarea din blocaj; trebuie să fie Done înainte de începere.
- 305 — Politici de semafoare și STOP, cu dovezi de oprire; trebuie să fie Done înainte de începere.
- 306 — Priorități explicite, sidecar și politică de yield; trebuie să fie Done înainte de începere.
- 310 — Actori live de flotă, politică comună și selecție/preluare; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Fiecare actor civil aplică aceleași reguli ca taxiurile și poate fi preluat fără schimbarea regulilor.
- [x] Un semnal/STOP/conflict este evaluat din contextul real, cu motiv închis și fără dublă numărare.
- [x] Încălcările jucătorului apar o singură dată per oportunitate și nu depind de HUD.
- [x] Sistemul raportează deadlock/stagnare și rămâne în bugetul de cost documentat.

## Verificare

- `npm test -- traffic-rules`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementat adaptorul live pur CPU pentru regulile de trafic în `src/sim/autonomy/live-rules.js` (`createLiveRules` / `createLiveRulesAdapter`), cu un singur controller de semafoare, un singur producător de oportunități STOP, validare strictă a sidecar-ului de prioritate, evaluare yield/queue din context real, actualizare de rută prin planner real la schimbarea benzii (origine = banda țintă, destinație păstrată, fără teleportare), recuperare din blocaj pe domeniul 120 Hz, observație jucător pentru trecere pe roșu / STOP din fapte (o dată per oportunitate, independent de HUD/cameră, fără modificarea fizicii), eliberări 45 s / breaker 8 s cu protecție pentru semafor și raportare bounded a costului (fereastră 600 mostre, work units deterministe, buget 3600 pentru 40 actori / 4880 pentru 56 actori). Adaptorul este compatibil cu portul `rules` din fleet-actors; taxiurile și civilele aplică aceleași reguli, iar preluarea MANUAL→AUTO păstrează ruta și încarnarea. Integrarea în bucla live din `src/main.js` rămâne planificată (PBI 312/321), conform wiring-ului pur documentat.

Verificări executate și rezultat: `npm test -- traffic-rules` → PASS (17/17 teste); `npm test` → PASS (627/627 teste, 0 eșuate) pe starea integrată; `node tools/verify.mjs` → PASS (10 pack-uri, 86 module, importuri/exporturi, fără globaluri interzise, referințe asset valide); `npm run docs:map` → PASS (86 module, `Docs/CODE_MAP.md` regenerat). Testele acoperă publicarea semafoarelor și citirea propriei mișcări, STOP FULL/ROLLING și dovada unică de dwell, prioritate/yield din context real cu eșec închis local-only, coada all-way cu breaker 8 s și protecție semafor, actualizarea originii/destinației la lane change, evenimente jucător roșu/STOP o dată per oportunitate și fără eveniment pe verde, eliberarea 45 s cu `blocked.stalledRecoveries`, reroute prin comandă BLOCKED, simetrie taxi/civil + integrare fleet-actors cu preluare, fereastra de cost 600 și rulări de 5/10 minute cu 40/56 actori fără deadlockStalls.

Fișiere și documente actualizate: `src/sim/autonomy/live-rules.js` (nou), `tests/traffic-rules.test.mjs` (nou), `Docs/TRAFFIC.md`, `Docs/AUTOPILOT.md`, `Docs/FLEET.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: `src/main.js` nu a fost modificat (adaptorul pur este verificat prin portul `rules` al fleet-actors; compunerea live în bucla principală rămâne pentru PBI 312/321). Costul este raportat în work units deterministe în loc de ceas real (țintele legacy ms/tick rămân doar referință). `REQUEST_REROUTE` este transmis ca decizie/comandă BLOCKED cu context de planner, aplicarea fizică/rerutarea rămânând în sarcina hostului/civil. Observația jucătorului necesită trimiterea poziției/vitezei reale de către host în fiecare tick.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-18: Claim → In Progress; implementat și verificat în worktree `pbi-311` (commit `cacc886a`); integrat în main (merge curat), `finish` → Done.
