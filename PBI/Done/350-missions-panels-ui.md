---
id: "350"
title: "Panouri pentru campanie, tutorial, zilnice, progres și provocări"
status: "Done"
phase: "D"
release: "V1"
priority: "P2"
module: "Interfață"
depends_on: ["328", "329", "332", "333", "334", "335", "336"]
owner: "orchestrator"
started_at: "2026-12-18T12:33:17.181Z"
completed_at: "2026-12-18T13:33:10.623Z"
---

# 350 Panouri pentru campanie, tutorial, zilnice, progres și provocări

## Obiectiv

Toate suprafețele de misiuni/progres/provocări sunt proiecții read-only accesibile peste read model-urile reale, fără a executa direct starea.

## Starea actuală și ce lipsește

- Implementează panourile pentru campanie/tutorial, misiuni zilnice, progres/XP și provocări.
- Afișează obiective, recompense, termene, stări, reacții și motive reale; butoanele trimit intenții prin porturi.
- Menține costul 0 când sunt închise, refresh ≤10 Hz când sunt deschise și focusul corect.

## Context și plan

- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 328 — Schema misiunii, tracker, FSM și idempotență; trebuie să fie Done înainte de începere.
- 329 — Recompense, deblocări, XP fără pierdere și nivelul jucătorului; trebuie să fie Done înainte de începere.
- 332 — Campania în 8 etape și tutorialul în 5 pași; trebuie să fie Done înainte de începere.
- 333 — Trei misiuni zilnice, calendar local și recompense idempotente; trebuie să fie Done înainte de începere.
- 334 — Catalogul V1 de provocări: 12 șabloane și evaluatori puri; trebuie să fie Done înainte de începere.
- 335 — Director de provocări: oferte, viață, recorduri, retry și reacții; trebuie să fie Done înainte de începere.
- 336 — Fundația de panouri accesibile și dialoguri read-only; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Niciun panou nu calculează obiective/XP/verdicte local și nu afișează date inventate.
- [x] Acțiunile declanșează porturile reale și afișează refuzurile/duplicatele primite.
- [x] Textele nu promit XP pierdut, pedepse sau recompense neacordate.
- [x] Toate dialogurile sunt accesibile, Escape le închide și nu au listener-e globale.

## Verificare

- `npm test -- missions-ui`
- `node tools/verify.mjs`
- probe browser misiuni/zilnice/provocări

## Dovezi de finalizare

Rezultat implementare: Am implementat dialogul unic accesibil `missions` (`F4` / rând în meniul de pauză) în `src/ui/missions-panel.js`, cu secțiuni read-only pentru campanie + tutorial, cele trei misiuni zilnice, progres/XP și provocări, proiecții pure peste read model-urile reale (`campaign.readModel`, `tutorial.readModel`, `daily.readModel`, `progress.readModel`, `director.panelView`). Sunt afișate obiectivele, recompensele autorate vs. acordate, ferestrele/termenele, versiunea definiției aplicate, stările, verdictele de decontare, reacțiile și declarațiile XP reale, fără calcul local de obiective/XP/verdicte și fără date inventate. Butoanele native trimit intenții prin porturile reale (start/replay campanie, start/pauză/reluare/retry/skip tutorial, revendicare XP zilnic, cerere/ofertă acceptare/refuz/retry/continuare provocare) și afișează codurile reale de succes/refuz/duplicat. Panoul are cost 0 când este închis, refresh ≤10 Hz când este deschis, focus trap/Escape/restaurare prin portul de pauză și zero listener-e globale. Compoziția in-memory minimă reală este în `src/main.js`; `F4` este rezervat în `src/sim/modes.js`, iar rândul din meniul de pauză este în `src/ui/hud.js`.

Verificări executate și rezultat: `npm test -- missions-ui` → 6/6 pass; `npm test` → 873/873 pass pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 104 module, fără globals interzise); `npm run test:smoke` → trecut (primul cadru atins, `artifacts/smoke.png`); `node tools/probe-panel-foundation.mjs` → trecut; `node tools/probe-settings.mjs` → trecut; `node tools/probe-learning-ui.mjs` → trecut; `node tools/probe-fleet-actors.mjs` → trecut; `node tools/probe-traffic-adapter.mjs` → trecut; `node tools/probe-passenger.mjs` → trecut; `node tools/probe-campaign.mjs` → trecut; `node tools/probe-taxi-autopilot.mjs` → trecut; `node tools/probe-missions-ui.mjs` → trecut (`failures: []`, `consoleErrors: []`).

Fișiere și documente actualizate: `src/ui/missions-panel.js` (nou), `tests/missions-ui.test.mjs` (nou), `tools/probe-missions-ui.mjs` (nou), `src/main.js`, `src/sim/modes.js`, `src/ui/hud.js`, `src/ui/styles.css`, `Docs/MISSIONS.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md` (regenerat cu `npm run docs:map`).

Limitări sau follow-up: Conectarea la evenimentele live ale simulării (progres campanie/zilnic/provocări din fapte de condus reale) și compoziția persistării durabile rămân planificate pentru PBI-uri ulterioare; `src/main.js` compune instanțele reale in-memory și furnizează un snapshot de lume gazdă pentru intențiile de provocare. Panoul nu calculează și nu scrie stare în afara porturilor reale.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-18: Claim → In Progress; implementat și verificat în worktree `pbi-350` (commit `02d351c9`); integrat în main (conflict ROADMAP rezolvat, inclusiv al doilea bloc), `finish` → Done.
