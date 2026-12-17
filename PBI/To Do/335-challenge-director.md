---
id: "335"
title: "Director de provocări: oferte, viață, recorduri, retry și reacții"
status: "To Do"
phase: "D"
release: "V1"
priority: "P2"
module: "Misiuni și progres"
depends_on: ["310", "315", "316", "329", "334"]
owner: null
started_at: null
completed_at: null
---

# 335 Director de provocări: oferte, viață, recorduri, retry și reacții

## Obiectiv

Directorul pur gestionează oferte, acceptare/respingere, expirare, instanțe active, recorduri personale, retry rapid și reacții deterministe.

## Starea actuală și ce lipsește

- Implementează ciclul `OFFERED → ACCEPTED → ACTIVE → COMPLETED/FAILED/CANCELLED` plus `DECLINED/EXPIRED` și anti-repetiția.
- Implementează cooldown-uri la 120 Hz, fereastra de ofertă, capul de 8 încercări și preflight-ul de fezabilitate.
- Implementează recordurile personale, recompensele pe familie/zi, retry-ul și reacțiile închise fără pedepse XP.

## Context și plan

- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 310 — Actori live de flotă, politică comună și selecție/preluare; trebuie să fie Done înainte de începere.
- 315 — Dispatcher de taxiuri cu cost real și revendicări; trebuie să fie Done înainte de începere.
- 316 — Ciclul de viață al cursei: stare, evenimente și snapshot; trebuie să fie Done înainte de începere.
- 329 — Recompense, deblocări, XP fără pierdere și nivelul jucătorului; trebuie să fie Done înainte de începere.
- 334 — Catalogul V1 de provocări: 12 șabloane și evaluatori puri; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] O ofertă nu întrerupe o cursă cu pasager și cere un taxi liber; acceptarea folosește `rideRequestId` real.
- [ ] Expirarea, refuzul și eșecul nu produc XP negativ; recompensa se acordă o dată per familie/zi.
- [ ] Snapshot/restore păstrează identitatea, timpul rămas, verdictul și recompensa; snapshot-ul forjat este refuzat.
- [ ] Decline/expiry/failure reacționează determinist și nu promit XP pierdut.

## Verificare

- `npm test -- challenge-director`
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
