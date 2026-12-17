---
id: "352"
title: "Recuperare, reset lume și restore stil ca operații separate"
status: "To Do"
phase: "F"
release: "V1"
priority: "P2"
module: "Haos și conținut"
depends_on: ["290", "296", "310", "316", "321", "340", "351"]
owner: null
started_at: null
completed_at: null
---

# 352 Recuperare, reset lume și restore stil ca operații separate

## Obiectiv

Recuperarea vehiculului, resetul lumii cu păstrarea stilului și restaurarea stilului sunt trei operații distincte, sigure și idempotente.

## Starea actuală și ce lipsește

- Implementează `R` ca recuperare a unui vehicul la un punct sigur validat, fără teleport arbitrar.
- Implementează „Fresh city, keep style” cu închiderea activităților și checkpoint durabil înainte de commit.
- Implementează restore style prin bariera de epoch, fără repararea lumii și fără modificarea progresului.

## Context și plan

- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/TAXI.md](../../Docs/TAXI.md)
- [Docs/PROFILES.md](../../Docs/PROFILES.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 290 — Autoritate de control și moduri AUTO/MANUAL/LEARNING; trebuie să fie Done înainte de începere.
- 296 — Profiluri imuabile, blend, candidate validation și barieră de activare; trebuie să fie Done înainte de începere.
- 310 — Actori live de flotă, politică comună și selecție/preluare; trebuie să fie Done înainte de începere.
- 316 — Ciclul de viață al cursei: stare, evenimente și snapshot; trebuie să fie Done înainte de începere.
- 321 — Compunerea curselor live, preluare/manual și continuitate; trebuie să fie Done înainte de începere.
- 340 — Checkpoint-uri coerente, capture/restore și autosave la tick; trebuie să fie Done înainte de începere.
- 351 — Sesiuni ACADEMY/CHAOS, izolare și copiere profil/checkpoint; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] `R` cu pasager termină cursa o singură dată ca `FAILED/RECOVERED_WITH_PASSENGER`, revenue zero; un al doilea `R` nu face nimic.
- [ ] Resetul păstrează profilul, XP-ul, zilnicele și recompensele, dar nu completează misiuni și nu inventează venit.
- [ ] Un reset eșuat păstrează checkpoint-ul și lumea anterioară; repetarea este idempotentă.
- [ ] Restore style schimbă doar profilul activ și nu repară lumea.

## Verificare

- `npm test -- recovery-reset`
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
