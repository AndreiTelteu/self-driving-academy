---
id: "290"
title: "Autoritate de control și moduri AUTO/MANUAL/LEARNING"
status: "To Do"
phase: "A"
release: "V1"
priority: "P1"
module: "Moduri și learning"
depends_on: ["289"]
owner: null
started_at: null
completed_at: null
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

- [ ] Toate cele 6 tranziții sunt acoperite; o tranziție invalidă sau în afara tick-ului este refuzată fără efecte.
- [ ] Un singur scaun PLAYER există; două claim-uri simultane sau duplicate nu produc last-writer-wins.
- [ ] Pauza în MANUAL/LEARNING păstrează poziția și viteza; reluarea nu sare tick-uri și nu pierde segmentele deschise.
- [ ] Tastele curente ale bazei rămân neatinse și acțiunile noi nu adaugă listener-e globale necontrolate.

## Verificare

- `npm test -- modes`
- `node tools/verify.mjs`
- probe manual/browser pentru etichete HUD după integrare

## Dovezi de finalizare

Rezultat implementare: De completat.

Verificări executate și rezultat: De completat.

Fișiere și documente actualizate: De completat.

Limitări sau follow-up: De completat.

## Definition of Done

- [ ] Criterii îndeplinite și verificate.
- [ ] Dovezi completate și documentație actualizată.
- [ ] Status Done și `completed_at` completat.
- [ ] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
