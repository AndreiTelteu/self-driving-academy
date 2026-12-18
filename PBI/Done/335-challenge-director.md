---
id: "335"
title: "Director de provocări: oferte, viață, recorduri, retry și reacții"
status: "Done"
phase: "D"
release: "V1"
priority: "P2"
module: "Misiuni și progres"
depends_on: ["310", "315", "316", "329", "334"]
owner: "orchestrator"
started_at: "2026-12-18T11:00:20.262Z"
completed_at: "2026-12-18T11:45:17.565Z"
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

- [x] O ofertă nu întrerupe o cursă cu pasager și cere un taxi liber; acceptarea folosește `rideRequestId` real.
- [x] Expirarea, refuzul și eșecul nu produc XP negativ; recompensa se acordă o dată per familie/zi.
- [x] Snapshot/restore păstrează identitatea, timpul rămas, verdictul și recompensa; snapshot-ul forjat este refuzat.
- [x] Decline/expiry/failure reacționează determinist și nu promit XP pierdut.

## Verificare

- `npm test -- challenge-director`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementat directorul pur de provocări în `src/sim/challenge-director.js` (PBI 335): ciclul de viață închis OFERED/ACCEPTED/ACTIVE/COMPLETED/FAILED/CANCELLED/DECLINED/EXPIRED, oferte read-only cu gate de taxi liber și acceptare cu `rideRequestId` real, ferestre/cooldown-uri/limită de 8 încercări la 120 Hz, integrare plan/preflight PBI 334 cu maximum 8 probe de rută pe ofertă, anti-repetiție și istoric mărginit, recorduri personale cu vectori de rang lexicografici, recompense idempotente familie/zi prin PBI 329 fără XP negativ, reguli de calendar/rollback PBI 333, retry rapid, reacții deterministe închise, hook-uri read-only `challenge-panel-v1` și snapshot/restore verificat cu digest care refuză snapshot-urile forjate.

Verificări executate și rezultat: `npm test -- challenge-director` → 31/31 teste trecute; `npm test` → 778/778 teste trecute pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 94 module, fără globale interzise); `npm run docs:map` → `Docs/CODE_MAP.md` regenerat (94 module). Commit `1422a08e` pe `loop-pbi/pbi-335`.

Fișiere și documente actualizate: `src/sim/challenge-director.js`, `tests/challenge-director.test.mjs`, `Docs/MISSIONS.md`, `Docs/ROADMAP.md`, `Docs/ARCHITECTURE.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: modul pur, nu este cablat în `src/main.js`/UI; panoul de provocări și consumul live la ≤10 Hz rămân PBI-uri ulterioare; porturile `progress` (PBI 329) și `routePort`/world snapshot sunt injectate de gazdă; snapshot-ul directorului nu este încă persistat în repository/checkpoint.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-18: Claim → In Progress; implementat și verificat în worktree `pbi-335` (commit `1422a08e`); integrat în main (conflicte ARCHITECTURE/ROADMAP combinate), `finish` → Done.
