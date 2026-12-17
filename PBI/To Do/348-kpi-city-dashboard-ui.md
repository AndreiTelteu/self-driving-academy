---
id: "348"
title: "HUD economie live, panou KPI și tablou consecințe oraș"
status: "To Do"
phase: "C"
release: "V1"
priority: "P2"
module: "Interfață"
depends_on: ["299", "310", "316", "318", "322", "323", "324", "325", "336"]
owner: null
started_at: null
completed_at: null
---

# 348 HUD economie live, panou KPI și tablou consecințe oraș

## Obiectiv

Jucătorul vede venitul live, KPI istorice și comparația zilei curente cu ziua anterioară din read model-uri exacte, accesibile.

## Starea actuală și ce lipsește

- Implementează HUD-ul live pentru ziua/luna simulată și panoul KPI cu grafice, tabele și histogramă.
- Implementează tabloul orașului cu comparație zi curentă/anterior și feedback fără promisiuni de XP pierdut.
- Respectă pragurile de proiecție, stările `NO_DATA`/`UNAVAILABLE` și refresh-ul open-only.

## Context și plan

- [Docs/ECONOMY.md](../../Docs/ECONOMY.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 299 — Metrici de comportament, confort, serviciu și adaptoare KPI; trebuie să fie Done înainte de începere.
- 310 — Actori live de flotă, politică comună și selecție/preluare; trebuie să fie Done înainte de începere.
- 316 — Ciclul de viață al cursei: stare, evenimente și snapshot; trebuie să fie Done înainte de începere.
- 318 — ETA cu interval și progres certificat al rutei; trebuie să fie Done înainte de începere.
- 322 — Ceas economic simulat, zi/lună și epoch-uri; trebuie să fie Done înainte de începere.
- 323 — Tarife versionate, quote înghețat și decontare terminală; trebuie să fie Done înainte de începere.
- 324 — Recenzii simulate 0–5 din confort, incidente și eșecuri; trebuie să fie Done înainte de începere.
- 325 — Bucket-uri KPI pe zi/lună, istoric și proiecții; trebuie să fie Done înainte de începere.
- 336 — Fundația de panouri accesibile și dialoguri read-only; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Graficele și tabelele folosesc aceleași sume exacte; mediile sunt `ratingSum / reviewCount` și lipsa review-urilor este explicită.
- [ ] Prima zi cu date nu este prezentată ca declin; absența evenimentelor nu produce comparație inventată.
- [ ] Panourile nu rescanează istoricul și nu au cale către XP.
- [ ] Textul nu promite niciodată XP pierdut sau pedepse nedocumentate.

## Verificare

- `npm test -- kpi-ui`
- `node tools/verify.mjs`
- probe browser KPI/city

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
