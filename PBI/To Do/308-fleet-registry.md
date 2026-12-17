---
id: "308"
title: "Registru de flotă cu identități, clase și configurări deterministe"
status: "To Do"
phase: "B"
release: "V1"
priority: "P1"
module: "Flotă și taxi"
depends_on: ["293"]
owner: null
started_at: null
completed_at: null
---

# 308 Registru de flotă cu identități, clase și configurări deterministe

## Obiectiv

Există un registru pur pentru 24 de taxiuri și 40 de civili (configurabil 20–30 / 20–40, capacitate 70), cu ID-uri stabile și clase deterministe.

## Starea actuală și ce lipsește

- Implementează configurarea validată, limitele, duplicatele, compatibilitatea clasă/tip și generarea deterministă din seed.
- Implementează identitatea stabilă, starea per vehicul și referința la profilul aplicat.
- Expune `list()`, rapoarte și `dispose()` fără a deține physics/mesh-uri.

## Context și plan

- [Docs/FLEET.md](../../Docs/FLEET.md)
- [Docs/TRAFFIC.md](../../Docs/TRAFFIC.md)
- [Docs/PARAMETERS.md](../../Docs/PARAMETERS.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 293 — Catalog și registru de parametri (schema 80 chei, V1 24); trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Configurarea cu limite încălcate, duplicate sau clase incompatibile este refuzată cu motiv.
- [ ] Aceeași configurație/seed produce aceleași ID-uri, clase și ordine; `list()` este stabilă.
- [ ] Noul vehicul primește ID unic și moștenește versiunea activă a profilului comun.
- [ ] Registry-ul nu creează obiecte Three.js și se eliberează complet la `dispose()`.

## Verificare

- `npm test -- fleet-registry`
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
