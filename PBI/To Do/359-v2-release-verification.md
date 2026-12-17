---
id: "359"
title: "Verificare finală V2: catalog extins, contexte și provocări"
status: "To Do"
phase: "G"
release: "V2"
priority: "P3"
module: "Release"
depends_on: ["355", "356", "357", "358"]
owner: null
started_at: null
completed_at: null
---

# 359 Verificare finală V2: catalog extins, contexte și provocări

## Obiectiv

Extensiile V2 sunt integrate și verificate fără a afecta progresul, accesul sau salvările V1.

## Starea actuală și ce lipsește

- Rulează verificările complete după V2 și probele pentru contexte extinse și cele 15 provocări.
- Confirmă migrarea V1→V2, rollback-ul și compatibilitatea tuturor salvărilor/profile-urilor V1.
- Verifică explicit că toate taxiurile/mașinile existente rămân accesibile și că V3/walking nu este cerut.

## Context și plan

- [Docs/ROADMAP.md](../../Docs/ROADMAP.md)
- [Docs/PARAMETERS.md](../../Docs/PARAMETERS.md)
- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 355 — Catalogul V2: 56 chei R, migrare V1→V2 și rollback; trebuie să fie Done înainte de începere.
- 356 — Contexte V2 extinse: pietoni, pericole, rutare și opriri de serviciu; trebuie să fie Done înainte de începere.
- 357 — Provocări V2: 15 șabloane extinse și catalog compus; trebuie să fie Done înainte de începere.
- 358 — Verificare finală V1: integrare, teste, browser și bugete; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] PBI-urile V2 355–357 sunt Done și acceptările lor sunt verificate.
- [ ] Progresul, XP, deblocările și vehiculele V1 sunt identice înainte/după V2.
- [ ] Catalogul compus 27 de provocări și contextele extinse rulează determinist la 120 Hz.
- [ ] Verificările proiectului și probele browser trec fără regresii.

## Verificare

- `npm run verify`
- `npm run test:smoke`
- `npm test`
- probe browser V2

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
