---
id: "358"
title: "Verificare finală V1: integrare, teste, browser și bugete"
status: "To Do"
phase: "F"
release: "V1"
priority: "P2"
module: "Release"
depends_on: ["288", "289", "290", "291", "292", "293", "294", "295", "296", "297", "298", "299", "300", "301", "302", "303", "304", "305", "306", "307", "308", "309", "310", "311", "312", "313", "314", "315", "316", "317", "318", "319", "320", "321", "322", "323", "324", "325", "326", "327", "328", "329", "330", "331", "332", "333", "334", "335", "336", "337", "338", "339", "340", "341", "342", "343", "344", "345", "346", "347", "348", "349", "350", "351", "352", "353", "354"]
owner: null
started_at: null
completed_at: null
---

# 358 Verificare finală V1: integrare, teste, browser și bugete

## Obiectiv

Toate capabilitățile V1 sunt integrate în jocul jucabil și verificate end-to-end înainte de declararea release-ului.

## Starea actuală și ce lipsește

- Rulează verificările complete pe buildul candidat: `npm run verify`, `npm run docs:map`, `npm test`, `npm run test:smoke`.
- Verifică în browser fluxurile V1: free drive, cursă, LEARNING/profil, flotă/taxi/economie/companie, misiuni/zilnice/provocări, salvare/încărcare, Chaos.
- Măsoară bugetele reale de performanță/stocare și consemnează limitările fără a ascunde eșecuri.

## Context și plan

- [Docs/ROADMAP.md](../../Docs/ROADMAP.md)
- [Docs/PRODUCT.md](../../Docs/PRODUCT.md)
- [Docs/ARCHITECTURE.md](../../Docs/ARCHITECTURE.md)
- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- [Docs/ECONOMY.md](../../Docs/ECONOMY.md)
- [Docs/TAXI.md](../../Docs/TAXI.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 288 — Harness de testare determinist pentru domenii pure; trebuie să fie Done înainte de începere.
- 289 — Event bus validat și scheduler pe tick fix; trebuie să fie Done înainte de începere.
- 290 — Autoritate de control și moduri AUTO/MANUAL/LEARNING; trebuie să fie Done înainte de începere.
- 291 — Telemetrie pe tick, segmente, filtre de artefacte și normalizare; trebuie să fie Done înainte de începere.
- 292 — Registru de oportunități, denominatori și ferestre de eligibilitate; trebuie să fie Done înainte de începere.
- 293 — Catalog și registru de parametri (schema 80 chei, V1 24); trebuie să fie Done înainte de începere.
- 294 — Ledger de dovezi, număr efectiv și încredere/contradicții; trebuie să fie Done înainte de începere.
- 295 — Estimatori V1 pentru cele 24 de chei de stil; trebuie să fie Done înainte de începere.
- 296 — Profiluri imuabile, blend, candidate validation și barieră de activare; trebuie să fie Done înainte de începere.
- 297 — Worker serial, coadă de joburi și bucla live de learning; trebuie să fie Done înainte de începere.
- 298 — Versiuni MANUAL_TUNING pentru sliderele de stil; trebuie să fie Done înainte de începere.
- 299 — Metrici de comportament, confort, serviciu și adaptoare KPI; trebuie să fie Done înainte de începere.
- 300 — Lane graph direcționat și route planner A*; trebuie să fie Done înainte de începere.
- 301 — Road context autoritativ și index spațial semantic; trebuie să fie Done înainte de începere.
- 302 — Behavior FSM și recuperarea din blocaj; trebuie să fie Done înainte de începere.
- 303 — Cruise targets, following policy și control longitudinal; trebuie să fie Done înainte de începere.
- 304 — Control lateral și politică de schimbare a benzii; trebuie să fie Done înainte de începere.
- 305 — Politici de semafoare și STOP, cu dovezi de oprire; trebuie să fie Done înainte de începere.
- 306 — Priorități explicite, sidecar și politică de yield; trebuie să fie Done înainte de începere.
- 307 — Explicații de decizie, cache-uri și fixture-uri de scenarii autonomie; trebuie să fie Done înainte de începere.
- 308 — Registru de flotă cu identități, clase și configurări deterministe; trebuie să fie Done înainte de începere.
- 309 — Sănătatea flotei, fapte închise și reset de scenariu; trebuie să fie Done înainte de începere.
- 310 — Actori live de flotă, politică comună și selecție/preluare; trebuie să fie Done înainte de începere.
- 311 — Adaptor live pentru regulile de trafic și observația jucătorului; trebuie să fie Done înainte de începere.
- 312 — Migrarea `traffic.js` la adaptorul instanțiat al flotei; trebuie să fie Done înainte de începere.
- 313 — Zone de serviciu și ancore de rute taxi; trebuie să fie Done înainte de începere.
- 314 — Program de cereri, validare și coadă mărginită de curse; trebuie să fie Done înainte de începere.
- 315 — Dispatcher de taxiuri cu cost real și revendicări; trebuie să fie Done înainte de începere.
- 316 — Ciclul de viață al cursei: stare, evenimente și snapshot; trebuie să fie Done înainte de începere.
- 317 — Porți fizice de pickup/dropoff cu dovezi de viteză și staționare; trebuie să fie Done înainte de începere.
- 318 — ETA cu interval și progres certificat al rutei; trebuie să fie Done înainte de începere.
- 319 — Fazele pasagerului, ocupare și markere în lume; trebuie să fie Done înainte de începere.
- 320 — Autopilot taxi: urmărire rută, ancore și staționare; trebuie să fie Done înainte de începere.
- 321 — Compunerea curselor live, preluare/manual și continuitate; trebuie să fie Done înainte de începere.
- 322 — Ceas economic simulat, zi/lună și epoch-uri; trebuie să fie Done înainte de începere.
- 323 — Tarife versionate, quote înghețat și decontare terminală; trebuie să fie Done înainte de începere.
- 324 — Recenzii simulate 0–5 din confort, incidente și eșecuri; trebuie să fie Done înainte de începere.
- 325 — Bucket-uri KPI pe zi/lună, istoric și proiecții; trebuie să fie Done înainte de începere.
- 326 — Ledger companie: costuri, profit, cash și P&L; trebuie să fie Done înainte de începere.
- 327 — Evoluția companiei: nivel, achiziții, upgrade-uri și refuzuri; trebuie să fie Done înainte de începere.
- 328 — Schema misiunii, tracker, FSM și idempotență; trebuie să fie Done înainte de începere.
- 329 — Recompense, deblocări, XP fără pierdere și nivelul jucătorului; trebuie să fie Done înainte de începere.
- 330 — Evaluatori specializați I: confort, urmărire și semafoare/STOP; trebuie să fie Done înainte de începere.
- 331 — Evaluatori specializați II: orașul te copiază, schimbarea obiceiului și provocarea flotei; trebuie să fie Done înainte de începere.
- 332 — Campania în 8 etape și tutorialul în 5 pași; trebuie să fie Done înainte de începere.
- 333 — Trei misiuni zilnice, calendar local și recompense idempotente; trebuie să fie Done înainte de începere.
- 334 — Catalogul V1 de provocări: 12 șabloane și evaluatori puri; trebuie să fie Done înainte de începere.
- 335 — Director de provocări: oferte, viață, recorduri, retry și reacții; trebuie să fie Done înainte de începere.
- 336 — Fundația de panouri accesibile și dialoguri read-only; trebuie să fie Done înainte de începere.
- 337 — Repository IndexedDB: store-uri, rol unic de scriere și tranzacții; trebuie să fie Done înainte de începere.
- 338 — Persistența profilului și activării în aceeași tranzacție; trebuie să fie Done înainte de începere.
- 339 — Stocarea segmentelor și telemetriei cu coadă de scriere mărginită; trebuie să fie Done înainte de începere.
- 340 — Checkpoint-uri coerente, capture/restore și autosave la tick; trebuie să fie Done înainte de începere.
- 341 — Retenție, cote pe domenii și ștergere cu export prealabil; trebuie să fie Done înainte de începere.
- 342 — Formatul `.sdasave`: envelope, checksum, export, preview și import atomic; trebuie să fie Done înainte de începere.
- 343 — Export/import de profil de condus cu activare explicită; trebuie să fie Done înainte de începere.
- 344 — UI pentru salvare/încărcare/export/import profil și confirmare; trebuie să fie Done înainte de începere.
- 345 — Setări persistate, preferințe și remapare taste/acțiuni; trebuie să fie Done înainte de începere.
- 346 — UI learning/profil: explicații, notificări, istoric, restore și slidere; trebuie să fie Done înainte de începere.
- 347 — UI flotă/curse/mod: listă, filtre, preluare, HUD și hartă; trebuie să fie Done înainte de începere.
- 348 — HUD economie live, panou KPI și tablou consecințe oraș; trebuie să fie Done înainte de începere.
- 349 — Panoul companiei: profit, costuri, cash, flotă și investiții; trebuie să fie Done înainte de începere.
- 350 — Panouri pentru campanie, tutorial, zilnice, progres și provocări; trebuie să fie Done înainte de începere.
- 351 — Sesiuni ACADEMY/CHAOS, izolare și copiere profil/checkpoint; trebuie să fie Done înainte de începere.
- 352 — Recuperare, reset lume și restore stil ca operații separate; trebuie să fie Done înainte de începere.
- 353 — Decor destructibil și zone de joacă: fizică, stări și evenimente; trebuie să fie Done înainte de începere.
- 354 — Feedback de distrugere: audio, fragmente, HUD și replay; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Toate PBI-urile V1 288–354 sunt Done, iar toate acceptările lor sunt verificate.
- [ ] Verificările proiectului trec pe starea integrată; probele browser și bugetele au dovezi reale, nu placeholder.
- [ ] Nu există regresii ale bazei (fizică, randare, sunet, assets, API `?test`).
- [ ] Limitările rămase sunt documentate și niciun criteriu nu este marcat Done fără dovadă.

## Verificare

- `npm run verify`
- `npm run test:smoke`
- `npm test` (cu scriptul adăugat în 288)
- probe browser pentru fluxurile V1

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
