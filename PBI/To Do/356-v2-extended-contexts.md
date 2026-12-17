---
id: "356"
title: "Contexte V2 extinse: pietoni, pericole, rutare și opriri de serviciu"
status: "To Do"
phase: "G"
release: "V2"
priority: "P3"
module: "Extensii V2"
depends_on: ["301", "306", "310", "311", "313", "355"]
owner: null
started_at: null
completed_at: null
---

# 356 Contexte V2 extinse: pietoni, pericole, rutare și opriri de serviciu

## Obiectiv

Politica comună consumă contexte V2 reale (pietoni, pericole, rutare avansată, semnale/yield extins, opriri de serviciu) fără a introduce personalități ascunse.

## Starea actuală și ce lipsește

- Extinde contextul rutier și indexul cu pietoni, pericole, zone de traversare și contexte extinse de rutare/serviciu.
- Aplică aceeași politică/profil tuturor actorilor, cu fapte la 120 Hz și explicații pentru noile decizii.
- Asigură compatibilitatea cu V1 și absența oricărei cerințe de walking/pietoni pentru V1.

## Context și plan

- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- [Docs/TRAFFIC.md](../../Docs/TRAFFIC.md)
- [Docs/PARAMETERS.md](../../Docs/PARAMETERS.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 301 — Road context autoritativ și index spațial semantic; trebuie să fie Done înainte de începere.
- 306 — Priorități explicite, sidecar și politică de yield; trebuie să fie Done înainte de începere.
- 310 — Actori live de flotă, politică comună și selecție/preluare; trebuie să fie Done înainte de începere.
- 311 — Adaptor live pentru regulile de trafic și observația jucătorului; trebuie să fie Done înainte de începere.
- 313 — Zone de serviciu și ancore de rute taxi; trebuie să fie Done înainte de începere.
- 355 — Catalogul V2: 56 chei R, migrare V1→V2 și rollback; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Pietonii/pericolele sunt fapte autoritative și nu depind de cameră sau randare.
- [ ] Politica V2 nu schimbă rezultatele V1 când cheile R nu sunt folosite.
- [ ] Toate refuzurile și explicațiile noilor contexte au motive închise.
- [ ] Nicio capabilitate V1 nu depinde de implementarea V2.

## Verificare

- `npm test -- v2-contexts`
- probe browser cu pietoni/pericole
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
