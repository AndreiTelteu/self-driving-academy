---
id: "332"
title: "Campania în 8 etape și tutorialul în 5 pași"
status: "Done"
phase: "D"
release: "V1"
priority: "P2"
module: "Misiuni și progres"
depends_on: ["290", "316", "317", "318", "328", "329", "330", "331"]
owner: "orchestrator"
started_at: "2026-12-18T11:51:20.924Z"
completed_at: "2026-12-18T12:32:40.143Z"
---

# 332 Campania în 8 etape și tutorialul în 5 pași

## Obiectiv

Jucătorul poate parcurge campania în 8 etape și tutorialul în 5 pași, cu obiective și recompense numai din fapte reale de simulare.

## Starea actuală și ce lipsește

- Definește catalogul celor 8 misiuni de campanie cu ID-uri stabile, obiective, ferestre, buget de incidente și replay.
- Implementează tutorialul separat cu 5 pași și identitate de încercare, fără a produce learning în timpul tutorialului.
- Conectează evaluatorii specializați și recompensele la trackerul de misiuni.

## Context și plan

- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/TAXI.md](../../Docs/TAXI.md)
- [Docs/PRODUCT.md](../../Docs/PRODUCT.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 290 — Autoritate de control și moduri AUTO/MANUAL/LEARNING; trebuie să fie Done înainte de începere.
- 316 — Ciclul de viață al cursei: stare, evenimente și snapshot; trebuie să fie Done înainte de începere.
- 317 — Porți fizice de pickup/dropoff cu dovezi de viteză și staționare; trebuie să fie Done înainte de începere.
- 318 — ETA cu interval și progres certificat al rutei; trebuie să fie Done înainte de începere.
- 328 — Schema misiunii, tracker, FSM și idempotență; trebuie să fie Done înainte de începere.
- 329 — Recompense, deblocări, XP fără pierdere și nivelul jucătorului; trebuie să fie Done înainte de începere.
- 330 — Evaluatori specializați I: confort, urmărire și semafoare/STOP; trebuie să fie Done înainte de începere.
- 331 — Evaluatori specializați II: orașul te copiază, schimbarea obiceiului și provocarea flotei; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Fiecare etapă avansează numai pe fapte reale și nu poate fi sărită din HUD sau slider.
- [x] Tutorialul urmează cei 5 pași în ordine și refuză orice observație `LEARNING` eligibilă.
- [x] Rejucarea unei misiuni finalizate nu acordă din nou recompensa.
- [x] Eșecul unei etape nu șterge profilele, XP-ul sau recompensele deja acordate.

## Verificare

- `npm test -- campaign`
- probe browser tutorial + etapa 1
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementate modulele pure `src/sim/campaign.js` și `src/sim/tutorial.js`: catalog validat cu 8 etape stabile (`campaign-1-first-taxi` … `campaign-8-fleet-challenge`) plus misiunea standalone `campaign-5-comfort-ride` în namespace-ul `campaign:comfort`, ferestre/autoritare 120 Hz, bugete de incidente, politici de replay (`CURRENT` pentru etapa 1/2/4/5/6/8 și confort; `SNAPSHOT` cu snapshotId/scenarioId pentru etapele 3 și 7), obiective și gate-uri conectate la trackerul PBI 328 și la evaluatorii specializați PBI 330/331 (inclusiv dovada `learning-demonstration-proof-v1` pentru etapa 2 și inspecțiile pentru etapele 4/6), deblocare secvențială fără skip/force-complete, settlement idempotent prin PBI 329 cu XP acordat o singură dată prin `PlayerProgress.creditMission`, replay `NO_REWARD`, jurnal `SETTLE`/`RESET` și snapshot/restore verificat atomic. Tutorialul separat în 5 pași (`SELECT_TAXI`, `MODE_MANUAL`, `MODE_LEARNING`, `MODE_AUTO`, `COMPLETE_RIDE`) are identitate de încercare, refuză și numără observațiile `LEARNING` cu `learningEligible` true/null la orice pas, tratează `PROFILE_ACTIVATE` doar ca dovadă, suportă pauză/reluare/skip/retry și snapshot/restore verificat, fără API de learning.

Verificări executate și rezultat: `npm test -- campaign` → 12 pass / 0 fail; `npm test` → 841 pass / 0 fail pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 101 module); `npm run docs:map` → Docs/CODE_MAP.md regenerat; `npm run test:smoke` → trecut; `node tools/probe-campaign.mjs` → trecut (tutorial 5 pași, refuz `LEARNING` numărat, etapa 1 COMPLETED, etapa 2 unlocked, 100 XP exact, replay NO_REWARD, restore OK, snapshot falsificat respins, jocul live continuă 12→29 cadre, zero erori consolă).

Fișiere și documente actualizate: `src/sim/campaign.js`, `src/sim/tutorial.js`, `tests/campaign.test.mjs`, `tools/probe-campaign.mjs`, `Docs/MISSIONS.md`, `Docs/ROADMAP.md`, `Docs/ARCHITECTURE.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Module pure; cablarea în bucla live `src/main.js`, panourile (PBI 350) și persistența durabilă (PBI 340) rămân planificate. Ferestrele/bugetele/XP nedocumentate explicit sunt propuneri de calibrare (etapa 8 folosește 43.200 ticks și buget 0 documentate). Proba browser importă modulele reale în pagina `/?test` și verifică menținerea jocului live, fără integrare live a campaniei/tutorialului.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-18: Claim → In Progress; implementat și verificat în worktree `pbi-332` (commit `fcc3959f`); integrat în main (conflict ROADMAP rezolvat păstrând ambele rânduri), `finish` → Done.
