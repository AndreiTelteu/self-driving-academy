---
id: "309"
title: "Sănătatea flotei, fapte închise și reset de scenariu"
status: "To Do"
phase: "B"
release: "V1"
priority: "P1"
module: "Flotă și taxi"
depends_on: ["308"]
owner: null
started_at: null
completed_at: null
---

# 309 Sănătatea flotei, fapte închise și reset de scenariu

## Obiectiv

Disponibilitatea fiecărui vehicul este derivată din fapte externe închise, iar resetul de scenariu eliberează cursele și revendicările o singură dată.

## Starea actuală și ce lipsește

- Implementează stările `AVAILABLE`, `BLOCKED`, `DAMAGED`, `OFFLINE` și faptele externe idempotente.
- Cooperează cu claims/cursele pentru eliberare deterministă și păstrează statistici/profiluri conform politicii.
- Implementează resetul de scenariu fără dubluri și fără teleportare.

## Context și plan

- [Docs/FLEET.md](../../Docs/FLEET.md)
- [Docs/TAXI.md](../../Docs/TAXI.md)
- [Docs/ECONOMY.md](../../Docs/ECONOMY.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 308 — Registru de flotă cu identități, clase și configurări deterministe; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Fiecare fapt produce exact o tranziție și un motiv închis; un fapt necunoscut nu schimbă starea.
- [ ] Un taxi blocat/avariat/offline nu poate fi propus de dispatcher și nu păstrează curse active.
- [ ] Resetul închide fiecare cursă o dată, eliberează claims-urile și nu creează duplicate la repetare.
- [ ] Un taxi dispărut din registry nu poate păstra o cursă alocată.

## Verificare

- `npm test -- fleet-health`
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
