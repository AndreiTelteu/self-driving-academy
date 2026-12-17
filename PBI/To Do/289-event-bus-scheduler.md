---
id: "289"
title: "Event bus validat și scheduler pe tick fix"
status: "To Do"
phase: "A"
release: "V1"
priority: "P1"
module: "Fundație"
depends_on: ["288"]
owner: null
started_at: null
completed_at: null
---

# 289 Event bus validat și scheduler pe tick fix

## Obiectiv

Există un event bus cu identitate validată și un scheduler deterministic peste pasul fix de 120 Hz, folosit de toate domeniile.

## Starea actuală și ce lipsește

- Definește evenimente versionate cu `eventId`, tick, sesiune, epoch, entități și payload tipat; validează și refuză câmpurile necunoscute sau duplicate.
- Oferă decizii periodice și urgente fără drift, cu invalidare de context/cache și fără muncă dependentă de renderer.
- Integrează punctul de compunere din `src/main.js` fără a introduce stări globale în afara `src/core/runtime.js`.

## Context și plan

- [Docs/ARCHITECTURE.md](../../Docs/ARCHITECTURE.md)
- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- [Docs/TELEMETRY.md](../../Docs/TELEMETRY.md)
- [Docs/ROADMAP.md](../../Docs/ROADMAP.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 288 — Harness de testare determinist pentru domenii pure; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Evenimentele invalide, cu tick stale, entități străine sau câmpuri extra sunt refuzate înainte de orice efect.
- [ ] Două rulări cu aceleași seed-uri, tick-uri și intrări produc aceleași evenimente și decizii.
- [ ] Schedulerul respectă frecvențele declarate la 120 Hz; nu folosește `Date`, `performance.now` sau DOM pentru decizii.
- [ ] Buștenii/cozile au limite finite și nu cresc nemărginit în timpul unei sesiuni.

## Verificare

- `npm test -- events`
- `node tools/verify.mjs`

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
