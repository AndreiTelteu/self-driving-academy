---
id: "349"
title: "Panoul companiei: profit, costuri, cash, flotă și investiții"
status: "Done"
phase: "C"
release: "V1"
priority: "P2"
module: "Interfață"
depends_on: ["326", "327", "336"]
owner: "orchestrator"
started_at: "2026-12-19T16:55:07.541Z"
completed_at: "2026-12-19T17:30:58.264Z"
---

# 349 Panoul companiei: profit, costuri, cash, flotă și investiții

## Obiectiv

Panoul Companie expune indicatorii, lunile, costurile, ofertele și upgrade-urile reale, cu confirmare și refuzuri explicite.

## Starea actuală și ce lipsește

- Implementează panoul read-only peste ledgerul companiei și evoluția acesteia.
- Afișează profitul negativ explicit, lunile fără date, costurile pe categorii și starea fiecărei investiții.
- Trimite achizițiile/upgrade-urile prin portul de evoluție și confirmă explicit înainte de acțiune.

## Context și plan

- [Docs/ECONOMY.md](../../Docs/ECONOMY.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 326 — Ledger companie: costuri, profit, cash și P&L; trebuie să fie Done înainte de începere.
- 327 — Evoluția companiei: nivel, achiziții, upgrade-uri și refuzuri; trebuie să fie Done înainte de începere.
- 336 — Fundația de panouri accesibile și dialoguri read-only; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Acțiunile dezactivate explică motivul (cash/nivel/deținere) și nu inventează oferte.
- [x] Refuzurile sunt afișate cu codul real și nu schimbă ledgerul/flota.
- [x] Panoul respectă accesibilitatea și nu scrie XP/profil/tarife.
- [x] Vizualizarea este exactă pentru luni reale și nu mediază medii.

## Verificare

- `npm test -- company-ui`
- `node tools/verify.mjs`
- probe browser achiziție/upgrade

## Dovezi de finalizare

Rezultat implementare: Am implementat panoul Companie accesibil în `src/ui/company-panel.js` pe host-ul de panouri PBI 336, cu buton nativ `Company` (fără hotkey dedicat, ca să nu intre în coliziune cu tastele existente), proiecții read-only peste read model-urile reale de companie și evoluție și serviciu UI care trimite intențiile exclusiv prin portul real de evoluție. Indicatorii (venit, costuri operaționale nete, profit cu negativul afișat explicit, cash, valoare flotă cu `UNAVAILABLE`/motiv când baza lipsește, nivel companie) sunt copiați din read model-urile reale; lunile implicite 12/max 24 sunt cronologice cu `NO_DATA`/null explicit vs zero real `0 SDA` și profit negativ real, graficele și tabelele folosesc aceeași listă și sume exacte (fără medii de medii); costurile acoperă toate cele șapte categorii cu ultima lună, total fereastră și cotă din totaluri exacte plus ultima cursă costată. Toate ofertele și upgrade-urile versionate apar cu cost, efect/cap real și stare; acțiunile disponibile cer confirmare explicită, cele dezactivate explică motivul real (`INSUFFICIENT_CASH`, `LEVEL_REQUIRED`, `ALREADY_OWNED`, `PENDING_NEXT_MONTH`), refuzurile reale sunt afișate cu cod închis și detaliu și lasă ledgerul/flota neschimbate; upgrade-ul acceptat apare pending pentru luna următoare și nu rescrie istoricul. Dialogul are focus pe Close, Tab/Shift+Tab trap, Escape prin host cu restaurare focus, zero listener-e globale, zero citiri/randări când e închis (`SKIPPED_CLOSED`), refresh ≤10 Hz doar deschis și zero scrieri XP/profil/tarife (contoare structurale zero pentru `historyScans`/`xpWrites`/`economyWrites`/`profileWrites`/`tariffWrites`/`styleWrites`). Compoziția minimă reală in-memory este în `src/main.js` peste ledgerul companiei și evoluția reală cu flota live (`sim.company`/`sim.companyPanel`/`sim.companyUi`) și sincronizare la 10 Hz a evoluției. Am adăugat 8 teste deterministe și proba browser `tools/probe-company-panel.mjs`.

Verificări executate și rezultat: `npm test -- company-ui` → PASS 8/8; `npm test` → PASS 956/956 pe starea integrată; `node tools/verify.mjs` → PASS (10 pack-uri, 112 module, importuri/exporturi, globals interzise, referințe asset); `npm run docs:map` → PASS (112 module în `Docs/CODE_MAP.md`); `npm run test:smoke` → PASS (primul cadru atins, `artifacts/smoke.png`); `node tools/probe-company-panel.mjs` → PASS (`failures: []`, `consoleErrors: []`, inclusiv purchase/upgrade/refusal/throttle/Escape/flux flotă live); `node tools/probe-kpi-city-ui.mjs` → PASS; probe existente secvențial → PASS: `probe-missions-ui`, `probe-panel-foundation`, `probe-settings`, `probe-learning-ui`, `probe-fleet-actors`, `probe-passenger`, `probe-campaign`, `probe-live-rides`, `probe-taxi-autopilot`, `probe-traffic-adapter`.

Fișiere și documente actualizate: `src/ui/company-panel.js`, `tests/company-ui.test.mjs`, `tools/probe-company-panel.mjs` (noi); `src/main.js`, `src/ui/styles.css`, `tools/probe-kpi-city-ui.mjs`, `Docs/ECONOMY.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md` (regenerat cu `npm run docs:map`).

Limitări sau follow-up: Ingestia live a costurilor de cursă, programarea costurilor fixe lunare și persistența durabilă rămân planificate; compoziția este in-memory minimă peste flota live. Valoarea flotei rămâne `UNAVAILABLE [INITIAL_FLEET_ACQUISITION_BASIS_OPEN]` până la configurarea bazei inițiale, cu valoarea achizițiilor deținute raportată separat. Panoul nu are hotkey dedicat, doar butonul nativ `Company`.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-19: Claim → In Progress; prima rulare a subagentului a eșuat din cauza epuizării RAM cauzate de un proces de test extern, reluată cu succes în același worktree (commit `8b946715`); integrat în main, verificat pe starea integrată, `finish` → Done.
