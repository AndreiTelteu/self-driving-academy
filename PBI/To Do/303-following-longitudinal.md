---
id: "303"
title: "Cruise targets, following policy și control longitudinal"
status: "To Do"
phase: "B"
release: "V1"
priority: "P1"
module: "Autonomie și trafic"
depends_on: ["293", "296", "301", "302"]
owner: null
started_at: null
completed_at: null
---

# 303 Cruise targets, following policy și control longitudinal

## Obiectiv

Politica de urmărire transformă țintele de viteză și gap-urile în accelerație/decizii de frânare la 120 Hz, folosind parametrii profilului activ.

## Starea actuală și ce lipsește

- Implementează țintele de croazieră urbane/rezidențiale, viteza preferată, gap-ul de urmărire și semantica de coadă.
- Implementează controllerul longitudinal cu limite tehnice, fără clamp-uri ascunse de siguranță care ar ascunde stilul.
- Separă headway de minimum gap și folosește viteze variate pentru identificare.

## Context și plan

- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- [Docs/PARAMETERS.md](../../Docs/PARAMETERS.md)
- [Docs/LEARNING.md](../../Docs/LEARNING.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 293 — Catalog și registru de parametri (schema 80 chei, V1 24); trebuie să fie Done înainte de începere.
- 296 — Profiluri imuabile, blend, candidate validation și barieră de activare; trebuie să fie Done înainte de începere.
- 301 — Road context autoritativ și index spațial semantic; trebuie să fie Done înainte de începere.
- 302 — Behavior FSM și recuperarea din blocaj; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Patru chei de urmărire produc diferențe observabile cu aceleași fapte și profile diferite.
- [ ] Un lider staționar folosește preferința de coadă; un lider schimbat este tratat din snapshot-ul curent.
- [ ] Comanda rezultată este deterministă și nu depășește limitele tehnice ale vehiculului.
- [ ] Nu există valori hardcodate care să înlocuiască parametrul învățat.

## Verificare

- `npm test -- following`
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
