---
id: "342"
title: "Formatul `.sdasave`: envelope, checksum, export, preview și import atomic"
status: "Done"
phase: "E"
release: "V1"
priority: "P2"
module: "Persistență"
depends_on: ["337", "338", "340", "341", "310", "316", "321", "322", "323", "325", "326", "327", "328", "329", "333", "334", "335"]
owner: "orchestrator"
started_at: "2026-12-19T18:18:15.822Z"
completed_at: "2026-12-19T19:04:15.565Z"
---

# 342 Formatul `.sdasave`: envelope, checksum, export, preview și import atomic

## Obiectiv

Jucătorul poate exporta și importa un savefile complet `.sdasave`, validat canonic și înlocuit atomic după preview și confirmare.

## Starea actuală și ce lipsește

- Implementează envelope-ul versionat, JSON canonic, checksum SHA-256, dimensiuni declarate și ordinea de citire.
- Implementează exportul complet, preview-ul, staging-ul, confirmarea și înlocuirea atomică.
- Implementează toate codurile de respingere pentru tampering, versiuni, dimensiuni, duplicate și conținut trailing.

## Context și plan

- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 337 — Repository IndexedDB: store-uri, rol unic de scriere și tranzacții; trebuie să fie Done înainte de începere.
- 338 — Persistența profilului și activării în aceeași tranzacție; trebuie să fie Done înainte de începere.
- 340 — Checkpoint-uri coerente, capture/restore și autosave la tick; trebuie să fie Done înainte de începere.
- 341 — Retenție, cote pe domenii și ștergere cu export prealabil; trebuie să fie Done înainte de începere.
- 310 — Actori live de flotă, politică comună și selecție/preluare; trebuie să fie Done înainte de începere.
- 316 — Ciclul de viață al cursei: stare, evenimente și snapshot; trebuie să fie Done înainte de începere.
- 321 — Compunerea curselor live, preluare/manual și continuitate; trebuie să fie Done înainte de începere.
- 322 — Ceas economic simulat, zi/lună și epoch-uri; trebuie să fie Done înainte de începere.
- 323 — Tarife versionate, quote înghețat și decontare terminală; trebuie să fie Done înainte de începere.
- 325 — Bucket-uri KPI pe zi/lună, istoric și proiecții; trebuie să fie Done înainte de începere.
- 326 — Ledger companie: costuri, profit, cash și P&L; trebuie să fie Done înainte de începere.
- 327 — Evoluția companiei: nivel, achiziții, upgrade-uri și refuzuri; trebuie să fie Done înainte de începere.
- 328 — Schema misiunii, tracker, FSM și idempotență; trebuie să fie Done înainte de începere.
- 329 — Recompense, deblocări, XP fără pierdere și nivelul jucătorului; trebuie să fie Done înainte de începere.
- 333 — Trei misiuni zilnice, calendar local și recompense idempotente; trebuie să fie Done înainte de începere.
- 334 — Catalogul V1 de provocări: 12 șabloane și evaluatori puri; trebuie să fie Done înainte de începere.
- 335 — Director de provocări: oferte, viață, recorduri, retry și reacții; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Un fișier modificat, cu chei duplicate, numere invalide sau versiune necunoscută este respins înainte de orice scriere.
- [x] Importul înlocuiește sesiunea, nu adaugă; un al doilea import identic nu schimbă XP/progresul.
- [x] Preview-ul și confirmarea se referă exact la fișierul afișat; un preview stale este refuzat.
- [x] După import jocul pornește din starea restaurată, fără timp offline sau recompense duplicate.

## Verificare

- `npm test -- sdasave`
- `node tools/verify.mjs`
- probe browser export→import

## Dovezi de finalizare

Rezultat implementare: Am implementat contractul pur determinist `.sdasave` în `src/core/savefile.js`: envelope `self-driving-academy-save` cu `formatVersion`/`integrityVersion`/`schemaVersion` explicite, JSON canonic `SDA-CJSON-1` și parser strict (chei duplicate, conținut trailing, trunchiere, literale invalide, valori non-finite/nesigure, chei periculoase, depășire depth) respinse înainte de orice valoare, checksum SHA-256 peste envelope fără `checksum`, payload cu `versions` (`engine`/`physics`/`map`/`schema`), arhive separate `sessions.ACADEMY`/`sessions.CHAOS` (`null` absent, `DUPLICATE_SESSION`, XP raportat ca sumă de solduri fără fuziune), sloturi `decor` legate prin checksum de sesiune/epoch, replay-uri opționale base64 (≤4, ≤4 MiB decodat) cu dimensiuni declarate, `sizes` canonice și tabel versionat de bugete (`SAVEFILE_BUDGET_TABLE`, cap 12.285.272 bytes), ordine exactă de citire și coduri închise §7.3 (+ coduri de profil §8), captură coerentă refolosind `buildCheckpointRecord`/`buildProgressionRows` și digests pe rânduri. Exportul este job read-only în patru pași (`CAPTURE`/`ASSEMBLE`/`CHECKSUM`/`READY`, fracție 0–1, cancel cooperativ, `claimsBrowserWrite: false`), preview-ul validează complet fără scrieri și întoarce sumar + `previewId` determinist, iar importul cere rol writer + `previewId` exact + confirmare explicită, pregătește lumea proaspătă înainte de tranzacție și înlocuiește atomic store-urile documentate (`meta`/`profiles`/`profileActivations`/`segments`/`scenarios`/`progress`/`settings`/`checkpoints`) într-o singură tranzacție cu recitirea rândurilor și digest-urilor în interiorul ei și publicare doar după commit; un al doilea import identic are `xpDelta: 0`, același număr de recompense zilnice și aceeași revizie economică, fără apeluri de settlement/creditare recompense. Planul de lansare este `PAUSED_AUTO` cu input eliberat, zero vehicule `MANUAL`, segmente deschise `INCOMPLETE/RELOAD`, relansare doar pentru job-urile cu `profileId`+`learningEpoch` potrivite, zero recompense reaplicate și zero credit offline; `wrapLegacySessionArchive` păstrează documentul/checksum-ul interior, iar arhivele legacy goale sunt refuzate `LEGACY_SAVEFILE`. Compoziția minimă reală este în `src/main.js` peste repository-ul real/adaptoarele de checkpoint și restaurările proaspete de domeniu, cu handle-uri `sim.savefile` sub `?test`; importurile aliniate la același tick publică direct starea live, iar cele cu tick diferit/segmente deschise programează reload-ul de restore. Am adăugat 21 de teste deterministe și proba browser `tools/probe-savefile.mjs`.

Verificări executate și rezultat: `npm test -- sdasave` → PASS 21/21; `npm test` → PASS 1048/1048 pe starea integrată; `node tools/verify.mjs` → PASS (10 pack-uri, 119 module, fără globals implicite, referințe assets valide); `npm run docs:map` → PASS (119 module în `Docs/CODE_MAP.md`); `npm run test:smoke` → PASS (primul cadru atins, `artifacts/smoke.png`); `node tools/probe-savefile.mjs` → PASS (export→preview→confirm import real, zero console errors); `node tools/probe-checkpoints.mjs` → PASS; `node tools/probe-fleet-ui.mjs` → PASS; `node tools/probe-company-panel.mjs` → PASS; probe existente secvențial pe ramura PBI → PASS: `probe-kpi-city-ui`, `probe-missions-ui`, `probe-settings`, `probe-panel-foundation`, `probe-learning-ui`, `probe-live-rides`, `probe-passenger`, `probe-fleet-actors`, `probe-campaign`, `probe-taxi-autopilot`, `probe-traffic-adapter`.

Fișiere și documente actualizate: `src/core/savefile.js`, `tests/sdasave.test.mjs`, `tools/probe-savefile.mjs` (noi); `src/main.js`, `Docs/PERSISTENCE.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md` (regenerat cu `npm run docs:map`).

Limitări sau follow-up: În browser, publicarea live aplică direct lumile aliniate la același tick, iar lumile compatibile cu tick diferit/segmente deschise programează un reload real de restore; rehidratarea fizică completă a flotei/controller-elor taxi rămâne parțială (limita PBI 340). Instanțele de servicii UI/HUD existente pot păstra referințe pre-import până la reload (handle-urile live de domeniu, generația checkpoint/autosave și serviciul settings sunt actualizate). Starea compoziției de evoluție a companiei nu este capturată separat dincolo de sloturile `companyFinance`/KPI; decorul destructibil este validat/purtat ca slot dar nu există încă domeniu live de decor (Faza F). Istoricul live în memorie al profilelor/learning nu este schimbat la import (limita PBI 340); rândurile/activările de profile sunt validate și persistate. Nu s-au adăugat panou UI save/load sau suprafață de boot fără renderer; export/import sunt expuse pe `sim.savefile` sub `?test`.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-19: Claim → In Progress; implementat și verificat în worktree `pbi-342` (commit `967de85c`); integrat în main (conflicte ARCHITECTURE/PERSISTENCE/ROADMAP combinate cu PBI 343/351), verificat pe starea integrată, `finish` → Done.
