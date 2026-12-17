---
id: "328"
title: "Schema misiunii, tracker, FSM și idempotență"
status: "To Do"
phase: "D"
release: "V1"
priority: "P2"
module: "Misiuni și progres"
depends_on: ["289", "291", "292", "296"]
owner: null
started_at: null
completed_at: null
---

# 328 Schema misiunii, tracker, FSM și idempotență

## Obiectiv

Există un tracker pur de misiuni cu definiții versionate, instanțe, obiective, ferestre în tick-uri, buget de incidente și idempotență mărginită.

## Starea actuală și ce lipsește

- Implementează schema definiției/instanței, stările `ACTIVE/COMPLETED/FAILED`, motivele de închidere și vocabularul de obiective.
- Implementează ferestrele în tick-uri autoritare, bugetul de incidente, replay-ul și identitățile de încercare.
- Implementează registrele mărginite de evenimente și recompense și snapshot/restore verificat.

## Context și plan

- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/LEARNING.md](../../Docs/LEARNING.md)
- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 289 — Event bus validat și scheduler pe tick fix; trebuie să fie Done înainte de începere.
- 291 — Telemetrie pe tick, segmente, filtre de artefacte și normalizare; trebuie să fie Done înainte de începere.
- 292 — Registru de oportunități, denominatori și ferestre de eligibilitate; trebuie să fie Done înainte de începere.
- 296 — Profiluri imuabile, blend, candidate validation și barieră de activare; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Obiectivele sunt calculate numai din evenimente validate/tick-uri, nu din HUD sau din scoruri trimise de apelant.
- [ ] Evenimentele duplicate sunt `DUPLICATE` și nu schimbă progresul; evenimentele după expirare nu completează.
- [ ] Recompensele sunt idempotente și nu se acordă de două ori la reluare.
- [ ] Trackerul nu depinde de DOM, renderer, ceas de perete sau `Math.random`.

## Verificare

- `npm test -- missions`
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
