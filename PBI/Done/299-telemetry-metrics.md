---
id: "299"
title: "Metrici de comportament, confort, serviciu și adaptoare KPI"
status: "Done"
phase: "A"
release: "V1"
priority: "P1"
module: "Moduri și learning"
depends_on: ["291", "292"]
owner: "orchestrator"
started_at: "2026-12-17T17:21:46.272Z"
completed_at: "2026-12-17T17:54:21.496Z"
---

# 299 Metrici de comportament, confort, serviciu și adaptoare KPI

## Obiectiv

Telemetria produce read model-e deterministe pentru comportament/conformitate, confort, serviciu și KPI, fără a inventa valori lipsă.

## Starea actuală și ce lipsește

- Implementează agregatele pe ferestre/tick-uri și separă totalurile exacte de valorile lipsă (`NOT_CERTIFIED`, `UNAVAILABLE`).
- Implementează metricile de confort pentru pasager și pe cele de serviciu/comportament cerute de economie și misiuni.
- Expune adaptoare pure pentru KPI și pentru evaluatorii de misiuni.

## Context și plan

- [Docs/TELEMETRY.md](../../Docs/TELEMETRY.md)
- [Docs/ECONOMY.md](../../Docs/ECONOMY.md)
- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 291 — Telemetrie pe tick, segmente, filtre de artefacte și normalizare; trebuie să fie Done înainte de începere.
- 292 — Registru de oportunități, denominatori și ferestre de eligibilitate; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Aceleași fapte de simulare produc aceleași metrici; nicio medie nu este calculată ca medie de medii.
- [x] O fereastră fără date nu este raportată ca zero real; valorile lipsă au motiv închis.
- [x] Metricile pot fi consumate la cel mult 10 Hz fără scanarea istoricului complet.
- [x] Nu există cale din metrici către XP sau către profiluri.

## Verificare

- `npm test -- metrics`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Am implementat modulul pur `src/sim/metrics.js` (PBI 299) cu metrice independente și deterministe pentru serviciu (17 identități), comportament/conformitate (clasificare închisă a rezultatelor, denominate separat pe tip + rând `ALL`, histograme mărginite pentru reacție/viteză/headway, `sampleTicks` declarat) și confort pasager (intervale derivate din eșantioane reale de viteză, ferestre de suprimare inclusive, praguri din catalogul de parametri `comfort_deceleration = 2 m/s²` și `acceleration_jerk = 2 m/s³`, capabilitate laterală opțională `grip × g`, scor versionat 2/2/1, impacturi acumulate separat). Fiecare metru are agregate cumulative și ferestre fixe pe tick-uri (120 Hz, implicite 1200 tick-uri / 512 ferestre), memorie FIFO mărginită pentru idempotență (8192 chei), snapshot-uri înghețate cu `historyScans: 0` și `snapshotCalls`, valori lipsă `UNAVAILABLE` cu `value: null` și motiv închis (`NO_DATA`, `NO_EXPOSURE`, `NOT_CERTIFIED`, ...), fără cale către XP sau profiluri (`sideEffects: { xpWrites: 0, profileWrites: 0, learningJobs: 0 }`). Am expus adaptoare pure pentru KPI și evaluatorii de misiuni (`adaptServiceKpi`, `adaptBehaviorKpi`, `adaptComfortKpi`, `buildKpiAdapters`, `buildMissionMetricsAdapter`, `buildMetricsReadModel`) și ajutorul `isMetricReadTick` pentru consum la cel mult 10 Hz.

Verificări executate și rezultat: `npm test -- metrics` → 20 teste selectate (19 în `tests/metrics.test.mjs` + 1 test cu „metrics" în nume din `opportunities`), 20 trecute, 0 eșuate; `npm test` → 242 teste, 242 trecute pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri conforme cu manifestul, 51 module parsate/importuri rezolvate, fără globale implicite, referințe de asset valide); `npm run docs:map` → `Docs/CODE_MAP.md` regenerat (51 module).

Fișiere și documente actualizate: `src/sim/metrics.js` (nou), `tests/metrics.test.mjs` (nou), `Docs/TELEMETRY.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Sunt implementate doar contractele pure; nu există încă integrare în `src/main.js`/`runtime`, producători live de telemetrie/curse/flotă și consumatori live (economie/KPI/UI). Compaction-ul/stocarea segmentelor, captura live a pasagerului la 10 Hz, bucket-urile KPI, recenziile și UI-ul rămân pași următori. Violările laterale de confort sunt raportate doar când apelantul furnizează capabilitatea laterală reală; altfel nu sunt inventate.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-299` (commit `ed95f62a`); integrat în main (merge curat), `finish` → Done.
