---
id: "299"
title: "Metrici de comportament, confort, serviciu și adaptoare KPI"
status: "To Do"
phase: "A"
release: "V1"
priority: "P1"
module: "Moduri și learning"
depends_on: ["291", "292"]
owner: null
started_at: null
completed_at: null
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

- [ ] Aceleași fapte de simulare produc aceleași metrici; nicio medie nu este calculată ca medie de medii.
- [ ] O fereastră fără date nu este raportată ca zero real; valorile lipsă au motiv închis.
- [ ] Metricile pot fi consumate la cel mult 10 Hz fără scanarea istoricului complet.
- [ ] Nu există cale din metrici către XP sau către profiluri.

## Verificare

- `npm test -- metrics`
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
