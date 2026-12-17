---
id: "357"
title: "Provocări V2: 15 șabloane extinse și catalog compus"
status: "To Do"
phase: "G"
release: "V2"
priority: "P3"
module: "Extensii V2"
depends_on: ["335", "336", "350", "355", "356"]
owner: null
started_at: null
completed_at: null
---

# 357 Provocări V2: 15 șabloane extinse și catalog compus

## Obiectiv

Catalogul de provocări se extinde cu 15 șabloane V2 (pietoni, rutare, semnale, pericole, serviciu), integrate în directorul și panoul existent.

## Starea actuală și ce lipsește

- Adaugă câte trei șabloane pentru fiecare familie V2, cu chei/unități reale și praguri derivate.
- Compune catalogul 12+15=27 fără coliziuni de ID și cu preflight fail-closed.
- Integrează șabloanele în director, experiență, recompense, recorduri și panoul de provocări.

## Context și plan

- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/PARAMETERS.md](../../Docs/PARAMETERS.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 335 — Director de provocări: oferte, viață, recorduri, retry și reacții; trebuie să fie Done înainte de începere.
- 336 — Fundația de panouri accesibile și dialoguri read-only; trebuie să fie Done înainte de începere.
- 350 — Panouri pentru campanie, tutorial, zilnice, progres și provocări; trebuie să fie Done înainte de începere.
- 355 — Catalogul V2: 56 chei R, migrare V1→V2 și rollback; trebuie să fie Done înainte de începere.
- 356 — Contexte V2 extinse: pietoni, pericole, rutare și opriri de serviciu; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Toate cele 15 șabloane validează și au evaluatori puri; un șablon cu unitate greșită este respins.
- [ ] Catalogul compus păstrează șabloanele V1 și identitatea recompenselor/recordurilor.
- [ ] Cheile V2 neacoperite de provocări sunt raportate explicit, nu ascunse.
- [ ] Directorul și panoul funcționează fără duplicate și fără XP pierdut.

## Verificare

- `npm test -- v2-challenges`
- `node tools/verify.mjs`
- probe browser provocări V2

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
