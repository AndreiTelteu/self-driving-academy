---
id: "347"
title: "UI flotă/curse/mod: listă, filtre, preluare, HUD și hartă"
status: "To Do"
phase: "B"
release: "V1"
priority: "P1"
module: "Interfață"
depends_on: ["290", "310", "316", "318", "319", "321", "336"]
owner: null
started_at: null
completed_at: null
---

# 347 UI flotă/curse/mod: listă, filtre, preluare, HUD și hartă

## Obiectiv

Jucătorul poate selecta orice taxi/civil, prelua/elibera controlul și vedea starea reală a cursei, ETA și modul în HUD/panou/atlas.

## Starea actuală și ce lipsește

- Implementează panoul Flotă/Curse cu ID, mod, etapă, pickup/dropoff, ETA, profil aplicat și motiv blocaj, cu filtre și sortare stabilă.
- Implementează comenzile propuse `E`/`U`/`Z`/`N`/`K` fără coliziuni cu tastele curente și indicatorul de mod în HUD.
- Integrează HUD-ul de cursă, progresul ETA, markerele și atlasul/minimapa fără a inventa valori când lipsesc.

## Context și plan

- [Docs/FLEET.md](../../Docs/FLEET.md)
- [Docs/TAXI.md](../../Docs/TAXI.md)
- [Docs/TRAFFIC.md](../../Docs/TRAFFIC.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 290 — Autoritate de control și moduri AUTO/MANUAL/LEARNING; trebuie să fie Done înainte de începere.
- 310 — Actori live de flotă, politică comună și selecție/preluare; trebuie să fie Done înainte de începere.
- 316 — Ciclul de viață al cursei: stare, evenimente și snapshot; trebuie să fie Done înainte de începere.
- 318 — ETA cu interval și progres certificat al rutei; trebuie să fie Done înainte de începere.
- 319 — Fazele pasagerului, ocupare și markere în lume; trebuie să fie Done înainte de începere.
- 321 — Compunerea curselor live, preluare/manual și continuitate; trebuie să fie Done înainte de începere.
- 336 — Fundația de panouri accesibile și dialoguri read-only; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Lista reflectă starea autoritativă a flotei și nu permite selectarea unui vehicul inexistent.
- [ ] Preluarea/eliberarea acționează prin porturile domeniului și raportează refuzurile reale.
- [ ] HUD-ul afișează motivele indisponibile în loc de `0 s` sau valori inventate.
- [ ] Panoul respectă focus/Escape/refresh 10 Hz și nu deține starea jocului.

## Verificare

- `npm test -- fleet-ui`
- `node tools/verify.mjs`
- probe browser selecție/preluare/HUD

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
