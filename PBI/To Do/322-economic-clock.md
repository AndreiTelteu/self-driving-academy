---
id: "322"
title: "Ceas economic simulat, zi/lună și epoch-uri"
status: "To Do"
phase: "C"
release: "V1"
priority: "P2"
module: "Economie și companie"
depends_on: ["289", "316"]
owner: null
started_at: null
completed_at: null
---

# 322 Ceas economic simulat, zi/lună și epoch-uri

## Obiectiv

Economia are un ceas simulat deterministic (1.200 s/zi, 30 zile/lună), oprit de pauză/focus și fără venit offline.

## Starea actuală și ce lipsește

- Implementează ceasul, tranzițiile de zi/lună, pauza/focus și epoch-urile economice.
- Separă resetul de ledger de deschiderea unui epoch nou și păstrează istoricul după resetul de sesiune.
- Expune tick-ul și data curentă fără `Date` pentru logica de joc.

## Context și plan

- [Docs/ECONOMY.md](../../Docs/ECONOMY.md)
- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 289 — Event bus validat și scheduler pe tick fix; trebuie să fie Done înainte de începere.
- 316 — Ciclul de viață al cursei: stare, evenimente și snapshot; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Un anumit număr de tick-uri active avansează exact ziua/luna; pauza/focus-ul nu avansează ceasul.
- [ ] Offline/reload nu produce venit, review-uri sau timp creditat.
- [ ] Resetul de epoch păstrează istoricul, iar resetul complet este explicit și separat.
- [ ] Nu există `Math.random` sau ceas de perete în deciziile economice.

## Verificare

- `npm test -- economy-clock`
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
