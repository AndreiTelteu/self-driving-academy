<!-- loop-pbi:progress:start -->
| Module | Remaining phases | To Do | In Progress | Done / Total | Progress |
|---|---|---:|---:|---:|---|
| Autonomie și trafic | Completed | 0 | 0 | 9 / 9 | `██████████` 100% |
| Economie și companie | Completed | 0 | 0 | 6 / 6 | `██████████` 100% |
| Extensii V2 | Completed | 0 | 0 | 3 / 3 | `██████████` 100% |
| Flotă și taxi | Completed | 0 | 0 | 14 / 14 | `██████████` 100% |
| Fundație | Completed | 0 | 0 | 2 / 2 | `██████████` 100% |
| Haos și conținut | Completed | 0 | 0 | 4 / 4 | `██████████` 100% |
| Interfață | Completed | 0 | 0 | 10 / 10 | `██████████` 100% |
| Misiuni și progres | Completed | 0 | 0 | 8 / 8 | `██████████` 100% |
| Moduri și learning | Completed | 0 | 0 | 10 / 10 | `██████████` 100% |
| Persistență | Completed | 0 | 0 | 7 / 7 | `██████████` 100% |
| Release | Completed | 0 | 0 | 2 / 2 | `██████████` 100% |
| Total | Completed | 0 | 0 | 75 / 75 | `██████████` 100% |
<!-- loop-pbi:progress:end -->

# Backlog Kanban SHUTO / EDENFALL

Boardul nou al proiectului **SHUTO / EDENFALL** (Three.js r160, ES modules, 120 Hz). ID-urile **001–287** rămân istorice în Git și nu se reutilizează; boardul curent începe la **288**.

Documentația sursă de adevăr este în [Docs/README.md](../Docs/README.md): baza actuală în [ARCHITECTURE.md](../Docs/ARCHITECTURE.md), [DATA_FORMATS.md](../Docs/DATA_FORMATS.md), [ASSETS.md](../Docs/ASSETS.md), iar starea finală dorită în [PRODUCT.md](../Docs/PRODUCT.md), [ROADMAP.md](../Docs/ROADMAP.md), [MISSIONS.md](../Docs/MISSIONS.md), [PERSISTENCE.md](../Docs/PERSISTENCE.md), [LEARNING.md](../Docs/LEARNING.md), [PARAMETERS.md](../Docs/PARAMETERS.md), [PROFILES.md](../Docs/PROFILES.md), [TELEMETRY.md](../Docs/TELEMETRY.md), [AUTOPILOT.md](../Docs/AUTOPILOT.md), [TRAFFIC.md](../Docs/TRAFFIC.md), [TAXI.md](../Docs/TAXI.md), [FLEET.md](../Docs/FLEET.md) și [ECONOMY.md](../Docs/ECONOMY.md).

## Cum se folosește boardul

- Coloana fizică dă starea: `PBI/To Do`, `PBI/In Progress`, `PBI/Done`. Statusul din frontmatter trebuie să corespundă folderului.
- Fiecare task are obiectiv, scope, documente, dependențe, criterii de acceptare, verificare și șablon de dovezi. Nu marca Done fără dovezi reale și mutare fizică în `Done`.
- Boardul are **75 PBI-uri** (V1 + V2), în fazele **A, B, C, D, E, F, G**, pe modulele: Autonomie și trafic, Economie și companie, Extensii V2, Flotă și taxi, Fundație, Haos și conținut, Interfață, Misiuni și progres, Moduri și learning, Persistență, Release.
- V3 (walking/character) este explicit în afara roadmap-ului și nu are PBI.
- Validare board: `bun "$HOME/.agents/skills/loop-pbi/scripts/loop-pbi.ts" scan --root .` și `bun "$HOME/.agents/skills/loop-pbi/scripts/loop-pbi.ts" validate --root . --allow-project-commands`.
- Progresul de sus este generat de CLI-ul `loop-pbi`; nu edita manual tabelul dintre marcaje.

## Faze

| Fază | Prioritate | Scop |
| --- | --- | --- |
| A | P1 | Fundație, moduri, telemetrie, learning, profiluri, panouri de bază |
| B | P1 | Autonomie, trafic, flotă live și serviciu taxi |
| C | P2 | Economie, recenzii, KPI și companie |
| D | P2 | Misiuni, tutorial, zilnice, XP și provocări |
| E | P2 | Persistență, checkpoint-uri, savefile și transfer profil |
| F | P2 | Chaos, recuperare, decor destructibil, setări și finisaj UI |
| G | P3 | Extensii V2: catalog 80 chei, contexte extinse și 15 provocări |

## Index

| ID | Titlu | Modul | Fază | Release | Dependențe |
| --- | --- | --- | --- | --- | --- |
| 288 | [Harness de testare determinist pentru domenii pure](Done/288-test-harness.md) | Fundație | A | V1 | — |
| 289 | [Event bus validat și scheduler pe tick fix](Done/289-event-bus-scheduler.md) | Fundație | A | V1 | 288 |
| 290 | [Autoritate de control și moduri AUTO/MANUAL/LEARNING](Done/290-control-authority-modes.md) | Moduri și learning | A | V1 | 289 |
| 291 | [Telemetrie pe tick, segmente, filtre de artefacte și normalizare](Done/291-telemetry-foundation.md) | Moduri și learning | A | V1 | 289, 290 |
| 292 | [Registru de oportunități, denominatori și ferestre de eligibilitate](Done/292-opportunities-eligibility.md) | Moduri și learning | A | V1 | 289, 291 |
| 293 | [Catalog și registru de parametri (schema 80 chei, V1 24)](Done/293-parameter-registry.md) | Moduri și learning | A | V1 | — |
| 294 | [Ledger de dovezi, număr efectiv și încredere/contradicții](Done/294-evidence-confidence.md) | Moduri și learning | A | V1 | 292, 293 |
| 295 | [Estimatori V1 pentru cele 24 de chei de stil](Done/295-style-estimators.md) | Moduri și learning | A | V1 | 292, 293, 294 |
| 296 | [Profiluri imuabile, blend, candidate validation și barieră de activare](Done/296-profiles-store-activation.md) | Moduri și learning | A | V1 | 293, 294, 295 |
| 297 | [Worker serial, coadă de joburi și bucla live de learning](Done/297-learning-worker-live-loop.md) | Moduri și learning | A | V1 | 291, 295, 296 |
| 298 | [Versiuni MANUAL_TUNING pentru sliderele de stil](Done/298-manual-tuning-domain.md) | Moduri și learning | A | V1 | 290, 296 |
| 299 | [Metrici de comportament, confort, serviciu și adaptoare KPI](Done/299-telemetry-metrics.md) | Moduri și learning | A | V1 | 291, 292 |
| 300 | [Lane graph direcționat și route planner A*](Done/300-lane-graph-route-planner.md) | Autonomie și trafic | B | V1 | — |
| 301 | [Road context autoritativ și index spațial semantic](Done/301-road-context-spatial-index.md) | Autonomie și trafic | B | V1 | 289, 300 |
| 302 | [Behavior FSM și recuperarea din blocaj](Done/302-behavior-fsm-recovery.md) | Autonomie și trafic | B | V1 | 301 |
| 303 | [Cruise targets, following policy și control longitudinal](Done/303-following-longitudinal.md) | Autonomie și trafic | B | V1 | 293, 296, 301, 302 |
| 304 | [Control lateral și politică de schimbare a benzii](Done/304-lateral-lane-change.md) | Autonomie și trafic | B | V1 | 300, 301, 302, 303 |
| 305 | [Politici de semafoare și STOP, cu dovezi de oprire](Done/305-signals-stops.md) | Autonomie și trafic | B | V1 | 301, 302, 303 |
| 306 | [Priorități explicite, sidecar și politică de yield](Done/306-priority-yield.md) | Autonomie și trafic | B | V1 | 301, 302, 303, 305 |
| 307 | [Explicații de decizie, cache-uri și fixture-uri de scenarii autonomie](Done/307-decision-explanation-scenarios.md) | Autonomie și trafic | B | V1 | 302, 303, 304, 305, 306 |
| 308 | [Registru de flotă cu identități, clase și configurări deterministe](Done/308-fleet-registry.md) | Flotă și taxi | B | V1 | 293 |
| 309 | [Sănătatea flotei, fapte închise și reset de scenariu](Done/309-fleet-health-reset.md) | Flotă și taxi | B | V1 | 308 |
| 310 | [Actori live de flotă, politică comună și selecție/preluare](Done/310-live-fleet-actors.md) | Flotă și taxi | B | V1 | 290–309 (11 PBI) |
| 311 | [Adaptor live pentru regulile de trafic și observația jucătorului](Done/311-civil-traffic-rules-adapter.md) | Autonomie și trafic | B | V1 | 301, 302, 305, 306, 310 |
| 312 | [Migrarea `traffic.js` la adaptorul instanțiat al flotei](Done/312-traffic-migration-adapter.md) | Flotă și taxi | B | V1 | 310, 311 |
| 313 | [Zone de serviciu și ancore de rute taxi](Done/313-taxi-service-zones-routes.md) | Flotă și taxi | B | V1 | 300, 308 |
| 314 | [Program de cereri, validare și coadă mărginită de curse](Done/314-ride-demand-queue.md) | Flotă și taxi | B | V1 | 313 |
| 315 | [Dispatcher de taxiuri cu cost real și revendicări](Done/315-dispatcher-claims.md) | Flotă și taxi | B | V1 | 310, 312, 313, 314 |
| 316 | [Ciclul de viață al cursei: stare, evenimente și snapshot](Done/316-ride-lifecycle-fsm.md) | Flotă și taxi | B | V1 | 314, 315 |
| 317 | [Porți fizice de pickup/dropoff cu dovezi de viteză și staționare](Done/317-pickup-dropoff-gates.md) | Flotă și taxi | B | V1 | 313, 316 |
| 318 | [ETA cu interval și progres certificat al rutei](Done/318-eta-certified-progress.md) | Flotă și taxi | B | V1 | 300, 316, 317 |
| 319 | [Fazele pasagerului, ocupare și markere în lume](Done/319-passenger-markers.md) | Flotă și taxi | B | V1 | 316, 317 |
| 320 | [Autopilot taxi: urmărire rută, ancore și staționare](Done/320-taxi-autopilot-route.md) | Flotă și taxi | B | V1 | 303, 304, 305, 306, 313, 316, 317 |
| 321 | [Compunerea curselor live, preluare/manual și continuitate](Done/321-live-rides-takeover.md) | Flotă și taxi | B | V1 | 290, 291, 296, 310, 315, 316, 317, 318, 319, 320 |
| 322 | [Ceas economic simulat, zi/lună și epoch-uri](Done/322-economic-clock.md) | Economie și companie | C | V1 | 289, 316 |
| 323 | [Tarife versionate, quote înghețat și decontare terminală](Done/323-tariffs-settlement.md) | Economie și companie | C | V1 | 316, 317, 318, 322 |
| 324 | [Recenzii simulate 0–5 din confort, incidente și eșecuri](Done/324-reviews-evidence.md) | Economie și companie | C | V1 | 299, 310, 317, 318, 322, 323 |
| 325 | [Bucket-uri KPI pe zi/lună, istoric și proiecții](Done/325-kpi-buckets.md) | Economie și companie | C | V1 | 296, 322, 323, 324 |
| 326 | [Ledger companie: costuri, profit, cash și P&L](Done/326-company-finance.md) | Economie și companie | C | V1 | 323, 325 |
| 327 | [Evoluția companiei: nivel, achiziții, upgrade-uri și refuzuri](Done/327-company-evolution.md) | Economie și companie | C | V1 | 308, 310, 312, 325, 326 |
| 328 | [Schema misiunii, tracker, FSM și idempotență](Done/328-mission-tracker.md) | Misiuni și progres | D | V1 | 289, 291, 292, 296 |
| 329 | [Recompense, deblocări, XP fără pierdere și nivelul jucătorului](Done/329-rewards-xp-progress.md) | Misiuni și progres | D | V1 | 289, 290, 328 |
| 330 | [Evaluatori specializați I: confort, urmărire și semafoare/STOP](Done/330-mission-evaluators-1.md) | Misiuni și progres | D | V1 | 299, 303, 305, 328 |
| 331 | [Evaluatori specializați II: orașul te copiază, schimbarea obiceiului și provocarea flotei](Done/331-mission-evaluators-2.md) | Misiuni și progres | D | V1 | 296, 297, 299, 310, 328 |
| 332 | [Campania în 8 etape și tutorialul în 5 pași](Done/332-campaign-tutorial.md) | Misiuni și progres | D | V1 | 290, 316, 317, 318, 328, 329, 330, 331 |
| 333 | [Trei misiuni zilnice, calendar local și recompense idempotente](Done/333-daily-missions.md) | Misiuni și progres | D | V1 | 328, 329, 330, 331 |
| 334 | [Catalogul V1 de provocări: 12 șabloane și evaluatori puri](Done/334-challenge-catalog-v1.md) | Misiuni și progres | D | V1 | 328, 329 |
| 335 | [Director de provocări: oferte, viață, recorduri, retry și reacții](Done/335-challenge-director.md) | Misiuni și progres | D | V1 | 310, 315, 316, 329, 334 |
| 336 | [Fundația de panouri accesibile și dialoguri read-only](Done/336-panel-foundation.md) | Interfață | A | V1 | — |
| 337 | [Repository IndexedDB: store-uri, rol unic de scriere și tranzacții](Done/337-indexeddb-repository.md) | Persistență | E | V1 | — |
| 338 | [Persistența profilului și activării în aceeași tranzacție](Done/338-profile-persistence.md) | Persistență | E | V1 | 296, 337 |
| 339 | [Stocarea segmentelor și telemetriei cu coadă de scriere mărginită](Done/339-segment-storage.md) | Persistență | E | V1 | 291, 292, 296, 337 |
| 340 | [Checkpoint-uri coerente, capture/restore și autosave la tick](Done/340-checkpoints-autosave.md) | Persistență | E | V1 | 337–335 (15 PBI) |
| 341 | [Retenție, cote pe domenii și ștergere cu export prealabil](Done/341-retention-quota.md) | Persistență | E | V1 | 291, 296, 337, 339, 340 |
| 342 | [Formatul `.sdasave`: envelope, checksum, export, preview și import atomic](Done/342-sdasave-format.md) | Persistență | E | V1 | 337–335 (17 PBI) |
| 343 | [Export/import de profil de condus cu activare explicită](Done/343-profile-export-import.md) | Persistență | E | V1 | 296, 297, 337, 338, 341 |
| 344 | [UI pentru salvare/încărcare/export/import profil și confirmare](Done/344-save-profile-ui.md) | Interfață | E | V1 | 336, 337, 338, 340, 342, 343 |
| 345 | [Setări persistate, preferințe și remapare taste/acțiuni](Done/345-settings-key-remap.md) | Interfață | F | V1 | 290, 336, 337 |
| 346 | [UI learning/profil: explicații, notificări, istoric, restore și slidere](Done/346-learning-profile-ui.md) | Interfață | A | V1 | 296, 297, 298, 336 |
| 347 | [UI flotă/curse/mod: listă, filtre, preluare, HUD și hartă](Done/347-fleet-taxi-ui.md) | Interfață | B | V1 | 290, 310, 316, 318, 319, 321, 336 |
| 348 | [HUD economie live, panou KPI și tablou consecințe oraș](Done/348-kpi-city-dashboard-ui.md) | Interfață | C | V1 | 299, 310, 316, 318, 322, 323, 324, 325, 336 |
| 349 | [Panoul companiei: profit, costuri, cash, flotă și investiții](Done/349-company-panel-ui.md) | Interfață | C | V1 | 326, 327, 336 |
| 350 | [Panouri pentru campanie, tutorial, zilnice, progres și provocări](Done/350-missions-panels-ui.md) | Interfață | D | V1 | 328, 329, 332, 333, 334, 335, 336 |
| 351 | [Sesiuni ACADEMY/CHAOS, izolare și copiere profil/checkpoint](Done/351-sessions-chaos-isolation.md) | Haos și conținut | F | V1 | 296, 310, 322, 325, 326, 329, 338, 340, 341 |
| 352 | [Recuperare, reset lume și restore stil ca operații separate](Done/352-recovery-world-reset.md) | Haos și conținut | F | V1 | 290, 296, 310, 316, 321, 340, 351 |
| 353 | [Decor destructibil și zone de joacă: fizică, stări și evenimente](Done/353-destructible-decor.md) | Haos și conținut | F | V1 | 289, 301, 310, 340, 352 |
| 354 | [Feedback de distrugere: audio, fragmente, HUD și replay](Done/354-destruction-feedback-replay.md) | Haos și conținut | F | V1 | 311, 340, 353 |
| 355 | [Catalogul V2: 56 chei R, migrare V1→V2 și rollback](Done/355-v2-parameter-catalog.md) | Extensii V2 | G | V2 | 293, 296, 338, 343 |
| 356 | [Contexte V2 extinse: pietoni, pericole, rutare și opriri de serviciu](Done/356-v2-extended-contexts.md) | Extensii V2 | G | V2 | 301, 306, 310, 311, 313, 355 |
| 357 | [Provocări V2: 15 șabloane extinse și catalog compus](Done/357-v2-challenges.md) | Extensii V2 | G | V2 | 335, 336, 350, 355, 356 |
| 358 | [Verificare finală V1: integrare, teste, browser și bugete](Done/358-v1-release-verification.md) | Release | F | V1 | 288–354 (67 PBI) |
| 359 | [Verificare finală V2: catalog extins, contexte și provocări](Done/359-v2-release-verification.md) | Release | G | V2 | 355, 356, 357, 358 |
| 360 | [Redesign complet overlay joc în stil Pit-Wall Timing Tower](Done/360-pit-wall-timing-tower-ui.md) | Interfață | F | V1 | 336, 344–350 (8 PBI) |
| 361 | [Ghidaj HUD cu săgeți pentru pickup/dropoff pasager](Done/361-ride-guidance-hud-arrows.md) | Interfață | F | V1 | 319, 347 |
| 362 | [Corecții preluare taxi: ownership HUD, vizibilitate hero, self-collision și reluare din pauză](Done/362-taxi-takeover-fixes.md) | Flotă și taxi | B | V1 | 310, 321, 347, 361 |

## Documente și validare

- [PBI/AGENTS.md](AGENTS.md) — regulile de lucru pe board.
- [PBI/TEMPLATE.md](TEMPLATE.md) — șablonul de task.
- [Docs/ROADMAP.md](../Docs/ROADMAP.md) — faze, dependențe și porți de acceptare.
- Verificările proiectului: `npm run verify`, `npm run docs:map`, `npm test`, `npm run test:smoke`.
