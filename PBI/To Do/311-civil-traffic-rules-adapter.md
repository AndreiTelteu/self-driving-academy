---
id: "311"
title: "Adaptor live pentru regulile de trafic și observația jucătorului"
status: "To Do"
phase: "B"
release: "V1"
priority: "P1"
module: "Autonomie și trafic"
depends_on: ["301", "302", "305", "306", "310"]
owner: null
started_at: null
completed_at: null
---

# 311 Adaptor live pentru regulile de trafic și observația jucătorului

## Obiectiv

Traficul civil folosește regulile live de semafor, STOP, prioritate, yield, schimbare de bandă și recuperare, iar încălcările jucătorului sunt observate din fapte.

## Starea actuală și ce lipsește

- Implementează adaptorul care publică semnalele, regulile STOP, prioritățile, yield-ul și canalele de schimbare de bandă către actori.
- Detectează și raportează încălcările jucătorului fără a modifica fizica sau a inventa evenimente.
- Gestionează deadlock-urile, stagnarea și costul per pas cu limite măsurabile.

## Context și plan

- [Docs/TRAFFIC.md](../../Docs/TRAFFIC.md)
- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 301 — Road context autoritativ și index spațial semantic; trebuie să fie Done înainte de începere.
- 302 — Behavior FSM și recuperarea din blocaj; trebuie să fie Done înainte de începere.
- 305 — Politici de semafoare și STOP, cu dovezi de oprire; trebuie să fie Done înainte de începere.
- 306 — Priorități explicite, sidecar și politică de yield; trebuie să fie Done înainte de începere.
- 310 — Actori live de flotă, politică comună și selecție/preluare; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Fiecare actor civil aplică aceleași reguli ca taxiurile și poate fi preluat fără schimbarea regulilor.
- [ ] Un semnal/STOP/conflict este evaluat din contextul real, cu motiv închis și fără dublă numărare.
- [ ] Încălcările jucătorului apar o singură dată per oportunitate și nu depind de HUD.
- [ ] Sistemul raportează deadlock/stagnare și rămâne în bugetul de cost documentat.

## Verificare

- `npm test -- traffic-rules`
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
