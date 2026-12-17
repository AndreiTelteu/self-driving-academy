---
id: "350"
title: "Panouri pentru campanie, tutorial, zilnice, progres și provocări"
status: "To Do"
phase: "D"
release: "V1"
priority: "P2"
module: "Interfață"
depends_on: ["328", "329", "332", "333", "334", "335", "336"]
owner: null
started_at: null
completed_at: null
---

# 350 Panouri pentru campanie, tutorial, zilnice, progres și provocări

## Obiectiv

Toate suprafețele de misiuni/progres/provocări sunt proiecții read-only accesibile peste read model-urile reale, fără a executa direct starea.

## Starea actuală și ce lipsește

- Implementează panourile pentru campanie/tutorial, misiuni zilnice, progres/XP și provocări.
- Afișează obiective, recompense, termene, stări, reacții și motive reale; butoanele trimit intenții prin porturi.
- Menține costul 0 când sunt închise, refresh ≤10 Hz când sunt deschise și focusul corect.

## Context și plan

- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 328 — Schema misiunii, tracker, FSM și idempotență; trebuie să fie Done înainte de începere.
- 329 — Recompense, deblocări, XP fără pierdere și nivelul jucătorului; trebuie să fie Done înainte de începere.
- 332 — Campania în 8 etape și tutorialul în 5 pași; trebuie să fie Done înainte de începere.
- 333 — Trei misiuni zilnice, calendar local și recompense idempotente; trebuie să fie Done înainte de începere.
- 334 — Catalogul V1 de provocări: 12 șabloane și evaluatori puri; trebuie să fie Done înainte de începere.
- 335 — Director de provocări: oferte, viață, recorduri, retry și reacții; trebuie să fie Done înainte de începere.
- 336 — Fundația de panouri accesibile și dialoguri read-only; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Niciun panou nu calculează obiective/XP/verdicte local și nu afișează date inventate.
- [ ] Acțiunile declanșează porturile reale și afișează refuzurile/duplicatele primite.
- [ ] Textele nu promit XP pierdut, pedepse sau recompense neacordate.
- [ ] Toate dialogurile sunt accesibile, Escape le închide și nu au listener-e globale.

## Verificare

- `npm test -- missions-ui`
- `node tools/verify.mjs`
- probe browser misiuni/zilnice/provocări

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
