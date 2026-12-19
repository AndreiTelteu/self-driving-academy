---
id: "340"
title: "Checkpoint-uri coerente, capture/restore și autosave la tick"
status: "Done"
phase: "E"
release: "V1"
priority: "P2"
module: "Persistență"
depends_on: ["337", "338", "339", "310", "316", "321", "322", "323", "325", "326", "328", "329", "333", "334", "335"]
owner: "orchestrator"
started_at: "2026-12-19T16:54:42.074Z"
completed_at: "2026-12-19T17:55:35.102Z"
---

# 340 Checkpoint-uri coerente, capture/restore și autosave la tick

## Obiectiv

Jocul poate captura și restaura un checkpoint coerent al lumii/progresului la o graniță de tick și poate rula autosave mărginit.

## Starea actuală și ce lipsește

- Implementează captura snapshot-urilor de domeniu și ordinea progres→checkpoint într-o singură generație.
- Implementează autosave-ul la multipli de 1.800 tick-uri (15 s), fără save la tick 0, cu o generație pregătită și una în commit.
- Implementează restore-ul care alege cea mai nouă generație validă, pornește pauzat/AUTO și invalidează job-urile străine.

## Context și plan

- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/ECONOMY.md](../../Docs/ECONOMY.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 337 — Repository IndexedDB: store-uri, rol unic de scriere și tranzacții; trebuie să fie Done înainte de începere.
- 338 — Persistența profilului și activării în aceeași tranzacție; trebuie să fie Done înainte de începere.
- 339 — Stocarea segmentelor și telemetriei cu coadă de scriere mărginită; trebuie să fie Done înainte de începere.
- 310 — Actori live de flotă, politică comună și selecție/preluare; trebuie să fie Done înainte de începere.
- 316 — Ciclul de viață al cursei: stare, evenimente și snapshot; trebuie să fie Done înainte de începere.
- 321 — Compunerea curselor live, preluare/manual și continuitate; trebuie să fie Done înainte de începere.
- 322 — Ceas economic simulat, zi/lună și epoch-uri; trebuie să fie Done înainte de începere.
- 323 — Tarife versionate, quote înghețat și decontare terminală; trebuie să fie Done înainte de începere.
- 325 — Bucket-uri KPI pe zi/lună, istoric și proiecții; trebuie să fie Done înainte de începere.
- 326 — Ledger companie: costuri, profit, cash și P&L; trebuie să fie Done înainte de începere.
- 328 — Schema misiunii, tracker, FSM și idempotență; trebuie să fie Done înainte de începere.
- 329 — Recompense, deblocări, XP fără pierdere și nivelul jucătorului; trebuie să fie Done înainte de începere.
- 333 — Trei misiuni zilnice, calendar local și recompense idempotente; trebuie să fie Done înainte de începere.
- 334 — Catalogul V1 de provocări: 12 șabloane și evaluatori puri; trebuie să fie Done înainte de începere.
- 335 — Director de provocări: oferte, viață, recorduri, retry și reacții; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Autosave-ul nu rulează pe tick-uri ne-due și nu blochează bucla; I/O lent coalescează în siguranță.
- [x] Restart-ul restaurează ultimul checkpoint coerent și nu reaplică recompense sau creditează timp offline.
- [x] Segmentele deschise devin `INCOMPLETE/reload`; job-urile se reiau doar cu `profileId`/`learningEpoch` potrivite.
- [x] Un eșec de commit nu publică un checkpoint mai nou peste date vechi.

## Verificare

- `npm test -- checkpoints`
- `node tools/verify.mjs`
- probe browser reload/checkpoint

## Dovezi de finalizare

Rezultat implementare: Am implementat contractul pur determinist de checkpoint/autosave în `src/core/checkpoints.js` (envelope SHA-256, snapshot-uri de domeniu cu digests pe sloturi, registru de fapte protejate, commit cu rândurile de progres înaintea checkpoint-ului, selecție newest-valid cu respingere corrupt/tamper, plan de restore și `createTickAutosave` mărginit la multipli de 1.800 tick-uri / 15 s, fără tick 0). Autosave-ul are o generație în commit și una pregătită, coalescează I/O lent fără tranzacții concurente, sare peste tick-urile ne-due și peste tick 0, iar un eșec de commit nu publică o generație mai nouă peste datele vechi. Restore-ul validează envelope-ul, versiunile, sesiunea/identitatea/epoch-urile și validatorii reali ai domeniilor, alege ultima generație validă, pornește `PAUSED_AUTO`, recuperează segmentele deschise ca `INCOMPLETE/RELOAD` (motiv `RELOAD` mapat în `src/sim/segments.js`) și reia doar job-urile cu `profileId`/`learningEpoch` potrivite, invalidând job-urile străine; nu reaplică recompense și nu creditează timp offline. Am adăugat helper-e de snapshot/restore fără scriere în `src/core/settings.js` și aliniere `startTick` în `src/sim/taxi-service.js`. În `src/main.js` am compus minimal repository-ul IndexedDB partajat, preload/restore la boot, autosave-ul pe bucla fixă și handle-urile `?test` `sim.checkpoints`/`sim.persistence`; probele browser au verificat capture→reload→restore cu segment MANUAL recuperat `INCOMPLETE/RELOAD`, XP/daily/economie/KPI păstrate fără recompense duplicate sau credit offline. Am adăugat 14 teste deterministe și `tools/probe-checkpoints.mjs`.

Verificări executate și rezultat: `npm test -- checkpoints` → PASS 15/15 (14 teste checkpoint + testul de respingere checkpoint din progress); `npm test` → PASS 982/982 pe starea integrată; `node tools/verify.mjs` → PASS (10 pack-uri, 115 module, fără globals implicite, referințe assets valide); `npm run docs:map` → PASS (115 module în `Docs/CODE_MAP.md`); `npm run test:smoke` → PASS (primul cadru atins, `artifacts/smoke.png`); `node tools/probe-checkpoints.mjs` → PASS (autosave real la tick 1800 în IndexedDB, reload real restore `PAUSED_AUTO`, segment `INCOMPLETE/RELOAD`, zero recompense/offline credit); probe browser secvențial pe starea integrată → PASS: `probe-fleet-ui`, `probe-company-panel`, `probe-kpi-city-ui`, `probe-missions-ui`, `probe-panel-foundation`, `probe-settings`, `probe-learning-ui`, `probe-fleet-actors`, `probe-passenger`, `probe-campaign`, `probe-live-rides`, `probe-taxi-autopilot`, `probe-traffic-adapter`.

Fișiere și documente actualizate: `src/core/checkpoints.js`, `tests/checkpoints.test.mjs`, `tools/probe-checkpoints.mjs` (noi); `src/core/settings.js`, `src/sim/segments.js`, `src/sim/taxi-service.js`, `src/main.js`, `Docs/PERSISTENCE.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md` (regenerat cu `npm run docs:map`).

Limitări sau follow-up: Rezumatul fizic live al lumii este Partial: modes/fleet actors/taxi service au snapshot-uri/read model-uri reale pentru coerență, dar nu au contract complet de snapshot/restore, astfel încât reload-ul pornește o lume proaspătă aliniată la tick/epoch-ul restaurat (vehicule `AUTO`, poziția hero restaurată), nu actori/curse/autopiloți rehidratați fizic. Telemetria brută și istoricul derivat de profile rămân planificate (main capturează metadate compacte cu checksum); payload-urile job-urilor din main nu sunt reluabile (`JOB_NOT_RELAUNCHABLE`), relansarea pe descriptor fiind testată în contractul pur; `pagehide` nu este hook-uit; reconcilierea campaign-journal/progress rows rămâne planificată; în main slotul de company finance este null (contractul pur testează snapshot-ul real company-finance).

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-19: Claim → In Progress; implementat și verificat în worktree `pbi-340` (commit `2338f9b9`); integrat în main (conflicte `main.js`/docs combinate cu PBI 349/347), verificat pe starea integrată cu toate probele, `finish` → Done.
