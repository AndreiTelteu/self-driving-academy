---
id: "291"
title: "Telemetrie pe tick, segmente, filtre de artefacte și normalizare"
status: "To Do"
phase: "A"
release: "V1"
priority: "P1"
module: "Moduri și learning"
depends_on: ["289", "290"]
owner: null
started_at: null
completed_at: null
---

# 291 Telemetrie pe tick, segmente, filtre de artefacte și normalizare

## Obiectiv

Datele de condus sunt capturate la 20 Hz și în evenimente cu tick exact, grupate în segmente valide și pregătite pentru dovezi de learning.

## Starea actuală și ce lipsește

- Implementează samplele de tick (20 Hz la 120 Hz), header-ele de segment, stările de închidere și deduplicarea pe segment ID.
- Implementează filtrul de artefacte/segmente parțiale, normalizarea pe clasele de vehicul și limitele de buffer.

## Context și plan

- [Docs/TELEMETRY.md](../../Docs/TELEMETRY.md)
- [Docs/LEARNING.md](../../Docs/LEARNING.md)
- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 289 — Event bus validat și scheduler pe tick fix; trebuie să fie Done înainte de începere.
- 290 — Autoritate de control și moduri AUTO/MANUAL/LEARNING; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Fiecare eșantion și eveniment păstrează tick-ul autoritativ; nu se folosesc cadre, HUD sau ceas real.
- [ ] Segmentele au identitate, epoch, profil și motiv de închidere; duplicatele și segmentele neeligibile sunt raportate explicit.
- [ ] Ferestrele parțiale/invalide nu produc valori inventate; normalizarea produce aceleași rezultate pentru aceeași clasă și intrare.
- [ ] Consumul de memorie și lucru per tick sunt mărginite și documentate.

## Verificare

- `npm test -- telemetry`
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
