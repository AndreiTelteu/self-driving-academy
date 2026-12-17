---
id: "296"
title: "Profiluri imuabile, blend, candidate validation și barieră de activare"
status: "To Do"
phase: "A"
release: "V1"
priority: "P1"
module: "Moduri și learning"
depends_on: ["293", "294", "295"]
owner: null
started_at: null
completed_at: null
---

# 296 Profiluri imuabile, blend, candidate validation și barieră de activare

## Obiectiv

Un profil de condus versionat, imutabil și verificabil (checksum) poate fi compus din candidați validați și activat atomic la un tick comun.

## Starea actuală și ce lipsește

- Implementează modelul `DrivingProfile`/delta, istoricul înlănțuit, limita de versiuni și verificarea checksum-ului.
- Implementează formula de blend, validarea atomică a delta-urilor, motivele de refuz și `learningEpoch`/bariera de activare.
- Implementează restaurarea/crearea unui profil nou și resetul de stil ca operații pure, fără a atinge XP sau progres.

## Context și plan

- [Docs/PROFILES.md](../../Docs/PROFILES.md)
- [Docs/LEARNING.md](../../Docs/LEARNING.md)
- [Docs/PARAMETERS.md](../../Docs/PARAMETERS.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 293 — Catalog și registru de parametri (schema 80 chei, V1 24); trebuie să fie Done înainte de începere.
- 294 — Ledger de dovezi, număr efectiv și încredere/contradicții; trebuie să fie Done înainte de începere.
- 295 — Estimatori V1 pentru cele 24 de chei de stil; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] O versiune nouă este creată numai dintr-un delta justificat și validat; fără dovezi nu se creează versiune.
- [ ] Profilurile sunt imuabile, istoricul este înlănțuit, iar un checksum sau parent invalid este refuzat.
- [ ] Activarea este planificată pentru un singur tick comun și nu teleportează, nu resetează viteza și nu re-evaluează oportunități deja decise.
- [ ] Restaurarea/importul nu fabrică valori `LEARNED` și păstrează istoricul chiar dacă migrarea nu este disponibilă.

## Verificare

- `npm test -- profiles`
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
