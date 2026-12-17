---
id: "354"
title: "Feedback de distrugere: audio, fragmente, HUD și replay"
status: "To Do"
phase: "F"
release: "V1"
priority: "P2"
module: "Haos și conținut"
depends_on: ["311", "340", "353"]
owner: null
started_at: null
completed_at: null
---

# 354 Feedback de distrugere: audio, fragmente, HUD și replay

## Obiectiv

Distrugerea are feedback vizual/audio procedural corelat cu materialul, fragmente cosmetice și replay care nu rulează simularea.

## Starea actuală și ce lipsește

- Implementează playback-ul procedural pe materiale, intensitatea, vocea și comportamentul înainte de gesture.
- Implementează fragmente cosmetice, shock ring, feedback HUD fără promisiuni XP și pool-uri mărginite.
- Implementează replay-ul din chunk-ul înregistrat, cu zero simulare/fizică/learning și reacții la evenimente absente.

## Context și plan

- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- [Docs/ARCHITECTURE.md](../../Docs/ARCHITECTURE.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 311 — Adaptor live pentru regulile de trafic și observația jucătorului; trebuie să fie Done înainte de începere.
- 340 — Checkpoint-uri coerente, capture/restore și autosave la tick; trebuie să fie Done înainte de începere.
- 353 — Decor destructibil și zone de joacă: fizică, stări și evenimente; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Calitatea low reduce doar fragmentele, niciodată obiectele, evenimentele sau obstacolele.
- [ ] Audio-ul și feedback-ul vizual nu depind unul de altul; lipsa gesture-ului nu ascunde impactul.
- [ ] Replay-ul reproduce doar `DESTRUCTIBLE_BROKEN`/`WORLD_RESET` în ordine și nu modifică starea jocului.
- [ ] Pool-urile și vocile rămân în limite; evenimentele duplicate nu produc reacții duplicate.

## Verificare

- `npm test -- destruction-feedback`
- `node tools/verify.mjs`
- probe browser audio/replay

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
