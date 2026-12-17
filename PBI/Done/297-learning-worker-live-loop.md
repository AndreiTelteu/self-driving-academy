---
id: "297"
title: "Worker serial, coadă de joburi și bucla live de learning"
status: "Done"
phase: "A"
release: "V1"
priority: "P1"
module: "Moduri și learning"
depends_on: ["291", "295", "296"]
owner: "orchestrator"
started_at: "2026-12-17T19:56:22.765Z"
completed_at: "2026-12-17T20:50:11.243Z"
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

- [x] Un segment închis eligibil produce cel mult un job și cel mult o versiune; relivrarea sau job-ul stale este duplicat/refuzat.
- [x] Rezultatele dintr-un epoch, profil sau bază stale nu pot publica și sunt explicate.
- [x] Pauza/reluarea și resetul de sesiune nu lasă job-uri orfane; coada și istoricul au limite finite.
- [x] Notificările spun `candidate validat, nu publicat` până la activarea reală.

## Verificare

- `npm test -- learning`
- `node tools/verify.mjs`
- probe browser pentru notificări după integrarea UI

## Dovezi de finalizare

Rezultat implementare: Implementat modulul pur determinist `src/sim/learning.js` (PBI 297): coadă serială mărginită de joburi cu admitere sincronă (`QUEUED`/`REJECTED`/`BACKPRESSURE`), dispatch coalescat în microtask sau stepping explicit (`step`/`drain`) sortat după `order`, handoff opțional către un governor partajat (`{ run, cancel? }`, fără a-l dispune la `dispose`), stări închise de job/pipeline (`QUEUED`/`RUNNING`/`COMPLETED`/`CANCELLED`/`STALE`/`FAILED`; `COMPOSED`/`RECOMPOSED`/`NO_CHANGE`/`INSUFFICIENT_EVIDENCE`/`DEDUPLICATED`/`SKIPPED_*`/`STALE_JOB`/`FAILED`), worker sincron mărginit (`runLearningWorkerTask`, max 4096 episoade / 1 MiB, respingere fără trunchiere), ledger pe epoch cu recompoziție serială în ordinea intervențiilor (inclusiv rezultate întârziate cu ordine mai mică), refuz explicat pentru epoch/profil/bază/sesiune/lume stale, curățare fără joburi orfane la pauză/reluare și reset de sesiune, limite finite și contoare deterministe de cost/timp pe tick-uri simulate, plus `createLiveLearningLoop` peste ledgerul de dovezi/estimanții/store-ul de profiluri/controllerul de activare (proiecție chei LIVE cu prioritate STOP → semnale/urmărire/longitudinal → urban → rezidențial, dedup store `DEDUPLICATED`, conflict pending `SEGMENT_DUPLICATE`, publicare pentru tick-ul comun următor și amânarea capului mai nou, emitere `PUBLISHED` doar din payload real `APPLIED` cu `{ published: true, versionId }`, adopția bazei active fără schimbarea epoch-ului). Explicațiile persistente (`createLearningExplanation`) și notificările tranzitorii (`createNotificationEvent`, `createNotificationFeed`, `buildMissingEvidenceItems`) respectă statusuri închise, max 4 lipsuri, max 3 vizibile, dedup pe fereastră de 3600 tick-uri, expirare 1800/480 tick-uri și eticheta exactă `candidate validat, nu publicat` pentru `RESULT` până la activarea reală. Teste deterministe adăugate în `tests/learning.test.mjs`.

Verificări executate și rezultat: `npm test -- learning` → 32 trecute, 0 eșuate (22 teste în `tests/learning.test.mjs` + potriviri de nume în alte suite); `npm test` → 477 trecute, 0 eșuate, 0 sărite pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 70 module, importuri/exporturi, fără globale interzise, referințe asset valide); `npm run docs:map` → `Docs/CODE_MAP.md` regenerat (70 module); `node --check src/sim/learning.js` / `node --check tests/learning.test.mjs` → trecute; `git diff --check` → curat.

Fișiere și documente actualizate: `src/sim/learning.js` (nou), `tests/learning.test.mjs` (nou), `Docs/LEARNING.md`, `Docs/PROFILES.md`, `Docs/TELEMETRY.md`, `Docs/PARAMETERS.md`, `Docs/ROADMAP.md`, `Docs/ARCHITECTURE.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Modul pur de domeniu, neconectat la `src/main.js`, writerul live de telemetrie, actorii de flotă sau UI; panoul UI de explicații și proba browser pentru notificări rămân pentru PBI 346 (proba browser amânată). Bariera PBI 296 nu are setter de adopție a bazei, astfel încât bucla live adoptă propria bază activă și expune `onActivationApplied` pentru host. Timpii sunt span-uri deterministe pe tick-uri simulate plus contoare de operații (fără profilare wall-clock). Adapterul live compune o singură cheie selectată determinist pe segment; compoziția multi-cheie live și compactarea completă a telemetriei rămân integrări viitoare.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-297` (commit `b497d091`); integrat în main (conflicte docs rezolvate păstrând starea curentă + notele PBI 297), `finish` → Done.
