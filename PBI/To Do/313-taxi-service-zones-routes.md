---
id: "313"
title: "Zone de serviciu și ancore de rute taxi"
status: "To Do"
phase: "B"
release: "V1"
priority: "P1"
module: "Flotă și taxi"
depends_on: ["300", "308"]
owner: null
started_at: null
completed_at: null
---

# 313 Zone de serviciu și ancore de rute taxi

## Obiectiv

Harta procedurală produce zone de pickup/dropoff valide și rute taxi accesibile, determinist și fără zone imposibile.

## Starea actuală și ce lipsește

- Generează determinist zone dreptunghiulare aliniate grilei, cu excluderi și verificare de accesibilitate.
- Construiește ancore de bandă/rute pentru pickup/dropoff și pentru circulația taxiurilor.
- Expune zonele și rutele ca date pure pentru demand, dispatch, ride FSM și HUD.

## Context și plan

- [Docs/TAXI.md](../../Docs/TAXI.md)
- [Docs/TRAFFIC.md](../../Docs/TRAFFIC.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 300 — Lane graph direcționat și route planner A*; trebuie să fie Done înainte de începere.
- 308 — Registru de flotă cu identități, clase și configurări deterministe; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Zonele sunt în interiorul lumii și nu se suprapun peste clădiri/ape/zone interzise.
- [ ] Fiecare zonă are cel puțin o ancoră de bandă accesibilă și o rută reală către celelalte zone relevante.
- [ ] Aceleași date de hartă/seed produc aceleași zone și rute.
- [ ] O zonă fără acces este raportată explicit și nu este folosită în cereri.

## Verificare

- `npm test -- service-zones`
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
