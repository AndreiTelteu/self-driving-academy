---
id: "332"
title: "Campania în 8 etape și tutorialul în 5 pași"
status: "To Do"
phase: "D"
release: "V1"
priority: "P2"
module: "Misiuni și progres"
depends_on: ["290", "316", "317", "318", "328", "329", "330", "331"]
owner: null
started_at: null
completed_at: null
---

# 332 Campania în 8 etape și tutorialul în 5 pași

## Obiectiv

Jucătorul poate parcurge campania în 8 etape și tutorialul în 5 pași, cu obiective și recompense numai din fapte reale de simulare.

## Starea actuală și ce lipsește

- Definește catalogul celor 8 misiuni de campanie cu ID-uri stabile, obiective, ferestre, buget de incidente și replay.
- Implementează tutorialul separat cu 5 pași și identitate de încercare, fără a produce learning în timpul tutorialului.
- Conectează evaluatorii specializați și recompensele la trackerul de misiuni.

## Context și plan

- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/TAXI.md](../../Docs/TAXI.md)
- [Docs/PRODUCT.md](../../Docs/PRODUCT.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 290 — Autoritate de control și moduri AUTO/MANUAL/LEARNING; trebuie să fie Done înainte de începere.
- 316 — Ciclul de viață al cursei: stare, evenimente și snapshot; trebuie să fie Done înainte de începere.
- 317 — Porți fizice de pickup/dropoff cu dovezi de viteză și staționare; trebuie să fie Done înainte de începere.
- 318 — ETA cu interval și progres certificat al rutei; trebuie să fie Done înainte de începere.
- 328 — Schema misiunii, tracker, FSM și idempotență; trebuie să fie Done înainte de începere.
- 329 — Recompense, deblocări, XP fără pierdere și nivelul jucătorului; trebuie să fie Done înainte de începere.
- 330 — Evaluatori specializați I: confort, urmărire și semafoare/STOP; trebuie să fie Done înainte de începere.
- 331 — Evaluatori specializați II: orașul te copiază, schimbarea obiceiului și provocarea flotei; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Fiecare etapă avansează numai pe fapte reale și nu poate fi sărită din HUD sau slider.
- [ ] Tutorialul urmează cei 5 pași în ordine și refuză orice observație `LEARNING` eligibilă.
- [ ] Rejucarea unei misiuni finalizate nu acordă din nou recompensa.
- [ ] Eșecul unei etape nu șterge profilele, XP-ul sau recompensele deja acordate.

## Verificare

- `npm test -- campaign`
- probe browser tutorial + etapa 1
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
