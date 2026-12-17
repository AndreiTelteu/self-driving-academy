---
id: "290"
title: "Autoritate de control și moduri AUTO/MANUAL/LEARNING"
status: "Done"
phase: "A"
release: "V1"
priority: "P1"
module: "Moduri și learning"
depends_on: ["289"]
owner: "orchestrator"
started_at: "2026-12-17T15:40:15.321Z"
completed_at: "2026-12-17T16:14:34.302Z"
---

# 290 Autoritate de control și moduri AUTO/MANUAL/LEARNING

## Obiectiv

Există autoritate de control pe vehicul cu exact un scaun PLAYER și tranziții complete între AUTO, MANUAL și LEARNING.

## Starea actuală și ce lipsește

- Implementează toate cele 6 tranziții și acțiunile abstracte remapabile (`TAKE_MANUAL`, `REQUEST_LEARNING`, `RETURN_TO_AUTO`, `LEAVE_LEARNING`); nu ocupa tastele deja folosite `M`, `L`, `G`.
- Deschide/închide segmentele pe același tick acceptat, cu `learningEligible` doar pentru LEARNING eligibil și fără teleport sau schimbare de fizică.
- Gestionează schimbarea vehiculului, selecția/camera separată de scaun, pause/focus/IME/dialog, input blocat și erorile de tranziție.

## Context și plan

- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- [Docs/LEARNING.md](../../Docs/LEARNING.md)
- [Docs/PROFILES.md](../../Docs/PROFILES.md)
- [Docs/FLEET.md](../../Docs/FLEET.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 289 — Event bus validat și scheduler pe tick fix; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Toate cele 6 tranziții sunt acoperite; o tranziție invalidă sau în afara tick-ului este refuzată fără efecte.
- [x] Un singur scaun PLAYER există; două claim-uri simultane sau duplicate nu produc last-writer-wins.
- [x] Pauza în MANUAL/LEARNING păstrează poziția și viteza; reluarea nu sare tick-uri și nu pierde segmentele deschise.
- [x] Tastele curente ale bazei rămân neatinse și acțiunile noi nu adaugă listener-e globale necontrolate.

## Verificare

- `npm test -- modes`
- `node tools/verify.mjs`
- probe manual/browser pentru etichete HUD după integrare

## Dovezi de finalizare

Rezultat implementare: Implementat `src/sim/modes.js` ca domeniu pur pentru autoritate de control și moduri `AUTO`/`MANUAL`/`LEARNING`: tabel închis cu toate cele 6 tranziții, un singur scaun `PLAYER`, batch-uri atomice pe tick exact consecutiv la 120 Hz, deschidere/închidere segmente pe același tick acceptat cu `segmentId`, `learningEpoch`, `tick` și `learningEligible` înghețat la deschidere (doar `LEARNING` eligibil; `MANUAL` mereu `false`; `AUTO` fără segment), separarea selecției/camerei de scaun, schimbare vehicul cu închidere `VEHICLE_SWITCH`, porți host pentru pauză/focus/IME/dialog/input blocat/remapare, filtre de input și ignorarea pachetelor vechi, acțiuni abstracte remapabile fără a ocupa tastele bazei (`M`, `L`, `G` etc.), raportare onestă a erorilor `KEYBOARD_CLEAR_FAULT`/`CONTROLLER_ACTUATION_FAULT`, reguli de reset și evenimente opționale validate `CONTROL_MODE_CHANGED` pe event bus. `src/main.js` compune controlerul pasiv pe tick-ul fix și expune `sim.modes`, fără taste noi, fără listener-e globale și fără modificarea comportamentului HUD/fizicii bazei.

Verificări executate și rezultat: `npm test -- modes` → 14 selectate (13 teste `modes` + 1 test cu „modes" în nume din `service-zones`), 14 trecute, 0 eșuate; `npm test` → 158 teste, 158 trecute pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 42 module, importuri/exporturi valide, fără globals interzise, referințe asset valide); `npm run docs:map` → `Docs/CODE_MAP.md` regenerat (42 module); `npm run test:smoke` → passed (primul frame 15, 493 draw calls, 2.476.639 triunghiuri, interacțiuni race/pause/atlas/photo, fără erori de consolă/pagină); `node tools/probe-panel-foundation.mjs` → passed cu 0 failures și `globalAdds` window/document = 0; probe browser CDP pe `/?test` (în worktree) → `sim.modes` prezent, `TAKE_MANUAL` aplicat live la tick-ul următor (scaun `PLAYER` `vehicle:hero:0`, mod `MANUAL`, label `HUMAN DRIVING - LEARNING OFF`, `learningEligible:false`, 1 segment deschis), apoi `RETURN_TO_AUTO` (scaun `null`, mod `AUTO`, 0 segmente deschise), fără erori de consolă; HUD-ul bazei nu are încă etichetă vizuală de mod (`bodyHasModeLabel:false`, HUD doar pe canvas).

Fișiere și documente actualizate: `src/sim/modes.js` (nou), `tests/modes.test.mjs` (nou), `src/main.js`, `Docs/AUTOPILOT.md`, `Docs/LEARNING.md`, `Docs/ROADMAP.md`, `Docs/ARCHITECTURE.md`, `Docs/FLEET.md`, `Docs/TAXI.md`, `Docs/README.md`, `Docs/CODE_MAP.md` (regenerat).

Limitări sau follow-up: Legăturile concrete de taste `E`/`U`/`Z`, eticheta vizibilă de mod în HUD, integrarea live a preluării flotei/actuării controllerului, consumatorii de telemetrie/profil/learning și bariera de epoch/profil rămân planificate (PBI 291/296/310/321/345/346/347); fizica mașinii hero din free-drive nu este încă guvernată de controlerul pasiv de moduri.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-290` (commit `8d370c0a`); integrat în main (conflict FLEET rezolvat păstrând ambele secțiuni), `finish` → Done.
