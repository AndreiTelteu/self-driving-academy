---
id: "297"
title: "Worker serial, coadă de joburi și bucla live de learning"
status: "To Do"
phase: "A"
release: "V1"
priority: "P1"
module: "Moduri și learning"
depends_on: ["291", "295", "296"]
owner: null
started_at: null
completed_at: null
---

# 297 Worker serial, coadă de joburi și bucla live de learning

## Obiectiv

Segmentele eligibile închise intră într-o coadă serială și pot publica un profil nou prin bucla live, cu explicații și notificări verificabile.

## Starea actuală și ce lipsește

- Implementează coada serială de joburi, stările închise și worker-ul fără a bloca pasul de simulare.
- Conectează segmentele LIVE la pipeline-ul de dovezi/estimatori/profil și invalidarea epoch-ului.
- Expune explicații persistente și notificări tranzitorii, plus contoarele de cost și starea joburilor.

## Context și plan

- [Docs/LEARNING.md](../../Docs/LEARNING.md)
- [Docs/PROFILES.md](../../Docs/PROFILES.md)
- [Docs/TELEMETRY.md](../../Docs/TELEMETRY.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 291 — Telemetrie pe tick, segmente, filtre de artefacte și normalizare; trebuie să fie Done înainte de începere.
- 295 — Estimatori V1 pentru cele 24 de chei de stil; trebuie să fie Done înainte de începere.
- 296 — Profiluri imuabile, blend, candidate validation și barieră de activare; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Un segment închis eligibil produce cel mult un job și cel mult o versiune; relivrarea sau job-ul stale este duplicat/refuzat.
- [ ] Rezultatele dintr-un epoch, profil sau bază stale nu pot publica și sunt explicate.
- [ ] Pauza/reluarea și resetul de sesiune nu lasă job-uri orfane; coada și istoricul au limite finite.
- [ ] Notificările spun `candidate validat, nu publicat` până la activarea reală.

## Verificare

- `npm test -- learning`
- `node tools/verify.mjs`
- probe browser pentru notificări după integrarea UI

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
