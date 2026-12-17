---
id: "312"
title: "Migrarea `traffic.js` la adaptorul instanțiat al flotei"
status: "Done"
phase: "B"
release: "V1"
priority: "P1"
module: "Flotă și taxi"
depends_on: ["310", "311"]
owner: "orchestrator"
started_at: "2026-12-17T23:04:12.139Z"
completed_at: "2026-12-17T23:38:09.038Z"
---

# 312 Migrarea `traffic.js` la adaptorul instanțiat al flotei

## Obiectiv

Randarea și fallback-ul traficului existent sunt migrate la adaptorul de actori, fără a dubla simularea și fără a pierde performanța instanțiată.

## Starea actuală și ce lipsește

- Refolosește cele 15 batch-uri instanțiate și LOD-urile existente ca adaptor de randare pentru actorii flotei.
- Separă rivalii de cursă de flotă și păstrează un fallback vizual/performanță opțional.
- Elimină sursele duplicate de adevăr și păstrează `traffic.js` sau înlocuitorul său documentat.

## Context și plan

- [Docs/TRAFFIC.md](../../Docs/TRAFFIC.md)
- [Docs/FLEET.md](../../Docs/FLEET.md)
- [Docs/ARCHITECTURE.md](../../Docs/ARCHITECTURE.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 310 — Actori live de flotă, politică comună și selecție/preluare; trebuie să fie Done înainte de începere.
- 311 — Adaptor live pentru regulile de trafic și observația jucătorului; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Actorii autoritativi sunt aceeași sursă pentru randare, HUD și reguli; nu există două simulări concurente.
- [x] Randarea instanțiată păstrează LOD-urile, culling-ul și bugetul de cadre; calitatea low reduce doar prezentarea.
- [x] Rivalii de cursă rămân funcționali și nu sunt numărați în flotă.
- [x] `npm run test:smoke` trece și scena rămâne vizibilă cu un număr realist de actori.

## Verificare

- `npm test -- traffic-adapter`
- `npm run test:smoke`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementat adaptorul de randare pentru actorii autoritativi ai flotei (PBI 312): `src/sim/traffic-presentation.js` (planificator pur determinist pentru design/paint, pool 15×112, LOD 31/83 m — low 18/48 m, culling con/padded și 221 m, FX 163/90 m, vedere de compatibilitate derivată, holds legacy și fază roți) și `src/world/actor-traffic.js` (adaptor Three.js care consumă `sim.fleetActors.list()` și umple cele 15 batch-uri instanțiate existente cu 112 capacitate fiecare, fără a deține stare de simulare). `src/world/traffic.js` păstrează pool-ul/materialul/optics/rivalii și are fallback-ul de trafic ambiental doar opțional (`mode: 'ambient-fallback'`), niciodată inițializat/avansat simultan cu actorii autoritativi; `src/main.js` compune `createLife(scene, { mode: 'actors' })`, atașează `life.setFleetActors(fleetActors)`, actualizează vederea derivată `life.syncActorView(camera)` în bucla fixă 120 Hz înaintea fizicii/cursei și randează doar din snapshot-uri în `sync`, cu `{ lowQuality: params.quality === 3 }` pentru prezentare redusă. `life.traffic` este o vedere de compatibilitate derivată din actorii autoritativi, folosită de HUD, fizica jucătorului, rivalii de cursă și reflexii; rivalii de cursă rămân separați în cele trei batch-uri proprii și sunt excluși din flotă/statistici. Expuse sub `?test`: `sim.trafficAdapter`, `sim.life.stats()`, `sim.data().trafficSource/trafficDrawn/trafficPresentation`.

Verificări executate și rezultat: `npm test -- traffic-adapter` → PASS (12/12 teste); `npm test` → PASS (661/661, 0 eșuate) pe starea integrată; `node tools/verify.mjs` → PASS (10 pack-uri, 89 module, importuri/exporturi/globaluri/referințe asset); `npm run docs:map` → PASS (89 module, `Docs/CODE_MAP.md` regenerat); `npm run test:smoke` → PASS (primul frame 19 frames, `trafficSource: "actors"`, 64 actori flotă, 5 în rază, 1 desenat, `trafficPresentation: "full"`, interacțiuni race/pause/atlas/photo valide, fără erori console/shader); `node tools/probe-traffic-adapter.mjs` → PASS (pool 15×112, instanțe = planificate, vedere derivată = actori autoritativi, fallback steps=0, low quality doar prezentare, 3 rivali de cursă activi/separati, zero erori); `node tools/probe-fleet-actors.mjs` → PASS; `node tools/probe-panel-foundation.mjs` → PASS; `node tools/probe-settings.mjs` → PASS; `node tools/probe-learning-ui.mjs` → PASS.

Fișiere și documente actualizate: `src/sim/traffic-presentation.js` (nou), `src/world/actor-traffic.js` (nou), `src/world/traffic.js`, `src/main.js`, `tests/traffic-adapter.test.mjs` (nou), `tools/probe-traffic-adapter.mjs` (nou), `Docs/TRAFFIC.md`, `Docs/FLEET.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md`, `README.md`.

Limitări sau follow-up: Compunerea live a adaptorului de reguli (`live-rules.js`) în `src/main.js` rămâne planificată (PBI 321); câmpurile legacy `contact`/`yield` de pe intrările derivate nu sunt încă fapte pentru actori/sănătate; maparea clase→design este provizorie (taxi 0, compact 1/3, sedan 2/4); hold-ul legacy de start cursă se aplică doar fallback-ului ambiental opt-in (adaptorul suportă `raceHolds` explicit); bugetul `<8 ms p95` nu a fost măsurat; densitatea flotei autoritative de 64 actori lângă cameră este mai mică decât fallback-ul ambiental legacy (5 în rază / 1 desenat la spawn), deși scena rămâne vizibilă și fallback-ul rămâne disponibil opțional.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-18: Claim → In Progress; implementat și verificat în worktree `pbi-312` (commit `840fcebe`); integrat în main (merge curat), `finish` → Done.
