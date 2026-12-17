---
id: "307"
title: "Explicații de decizie, cache-uri și fixture-uri de scenarii autonomie"
status: "To Do"
phase: "B"
release: "V1"
priority: "P1"
module: "Autonomie și trafic"
depends_on: ["302", "303", "304", "305", "306"]
owner: null
started_at: null
completed_at: null
---

# 307 Explicații de decizie, cache-uri și fixture-uri de scenarii autonomie

## Obiectiv

Fiecare decizie autonomă importantă poate fi explicată din motive și cantități reale, iar stack-ul are scenarii deterministe și negative reproductibile.

## Starea actuală și ce lipsește

- Implementează builderul de explicații imuabile și cache-ul mărginit per actor/tick.
- Adaugă fixture-uri scene-free pentru toate politicile și scenariile negative (context invalid, rută blocată, coadă, deadlock, semnal).
- Măsoară și documentează costul per decizie fără a bloca tick-ul.

## Context și plan

- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- [Docs/TRAFFIC.md](../../Docs/TRAFFIC.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 302 — Behavior FSM și recuperarea din blocaj; trebuie să fie Done înainte de începere.
- 303 — Cruise targets, following policy și control longitudinal; trebuie să fie Done înainte de începere.
- 304 — Control lateral și politică de schimbare a benzii; trebuie să fie Done înainte de începere.
- 305 — Politici de semafoare și STOP, cu dovezi de oprire; trebuie să fie Done înainte de începere.
- 306 — Priorități explicite, sidecar și politică de yield; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Explicația conține numai motive și chei consumate efectiv; cheile neimplementate sunt respinse.
- [ ] `NO_DECISION` este raportat explicit când nu există decizie; nu se inventează un motiv.
- [ ] Fixture-urile rulează determinist și acoperă cel puțin un caz pozitiv și un caz negativ pentru fiecare politică.
- [ ] Bugetul de cost și memoria cache-ului sunt în limitele documentate.

## Verificare

- `npm test -- autonomy-scenarios`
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
