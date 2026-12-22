---
id: "360"
title: "Redesign complet overlay joc în stil Pit-Wall Timing Tower"
status: "Done"
phase: "F"
release: "V1"
priority: "P2"
module: "Interfață"
depends_on: ["336", "344", "345", "346", "347", "348", "349", "350"]
owner: "orchestrator"
started_at: "2026-12-22T20:48:34.666Z"
completed_at: "2026-12-22T20:50:34.893Z"
---

# 360 Redesign complet overlay joc în stil Pit-Wall Timing Tower

## Obiectiv

Înlocuiește overlay-ul dominat de texte lungi, tabele brute și statusuri aruncate în top-centru cu o interfață de joc unitară în direcția **Pit-Wall Timing Tower**: HUD compact în colțuri, dock de iconițe, dialoguri tip timing tower cu rail de iconițe, header live, tile-uri metrice reale și rânduri/carduri condensate, păstrând toate funcțiile, datele reale, scurtăturile, accesibilitatea și contractele de testare.

## Starea actuală și ce lipsește

- HUD-ul afișa un bloc de text centrat sus cu mod/ride/pasager/ETA și un strip economic lung în stânga jos; panourile erau pereți de paragrafe și tabele înghesuite.
- Lipsea un sistem vizual unitar, un set de iconițe proprii și fonturi de display/UI locale.
- Toate panourile și HUD-urile trebuie să rămână read-only față de domenii, fără listener-e globale și fără valori inventate.

## Context și plan

- [DESIGN.md](../../DESIGN.md), [PRODUCT.md](../../PRODUCT.md), `.impeccable/design.json`
- [Docs/ARCHITECTURE.md](../../Docs/ARCHITECTURE.md), [Docs/TAXI.md](../../Docs/TAXI.md), [Docs/PRODUCT.md](../../Docs/PRODUCT.md)
- Citește integral documentele relevante și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.

## Dependențe

- 336 — Fundația de panouri accesibile și dialoguri read-only; trebuie să fie Done înainte de începere.
- 344, 345, 346, 347, 348, 349, 350 — UI-urile existente pentru persistență, setări, learning, flotă, KPI/City, companie și misiuni; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] HUD-ul nu mai afișează prose persistente în top-centru; brandul/ruta/timerul stau în stânga sus, dock-ul de paneluri în dreapta sus, chip-urile economice/taxi deasupra minimapei și dialul cu mode strip în dreapta jos.
- [x] Există un set unitar de iconițe SVG 24×24 și un decorator browser-only pentru shell-ul de timing tower (rail 64px, header live, tile-uri metrice reale, chip-uri, carduri, iconițe pe butoane/triggeri) fără a schimba ID-urile, textele contractuale sau acțiunile.
- [x] Toate dialogurile (Fleet/Rides, KPI, City, Company, Missions, Learning, Settings, Save/Load, Profile Export/Import) folosesc noul limbaj vizual; PIT LANE este compact, grupat și cu iconițe.
- [x] Fonturile Barlow Condensed și Rajdhani sunt self-hosted în `public/fonts/`, cu suport `.woff2` în serverul static; fără cereri externe.
- [x] Toate funcțiile, datele reale, `no data`/`UNAVAILABLE`, refuzurile închise, focus trap/Escape, zero citiri când panoul e închis, zero listener-e globale și testele/probele existente rămân valide.
- [x] `DESIGN.md`, `.impeccable/design.json`, `PRODUCT.md` și `Docs/CODE_MAP.md` descriu sistemul livrat.

## Verificare

- `npm run verify`
- `npm test`
- `npm run test:smoke`
- probe browser UI relevante (`probe-panel-foundation`, `probe-kpi-city-ui`, `probe-fleet-ui`, `probe-company-panel`, `probe-missions-ui`, `probe-learning-ui`, `probe-persistence-ui`, `probe-settings`)

## Dovezi de finalizare

Rezultat implementare: Overlay-ul a fost reconstruit în direcția Pit-Wall Timing Tower. Am adăugat `src/ui/icons.js` (set SVG stroke 24×24), `src/ui/game-ui.js` (decorator browser-only pentru shell timing tower, rail, header live, tile-uri metrice, chip-uri de date, carduri compacte, iconițe pe triggeri/butoane) și hook-ul opțional `decorate` din `src/ui/panels.js`/`src/main.js` care nu rulează în testele fake-DOM. `src/ui/styles.css` a fost rescris ca sistem de tokenuri carbon-black/blue-slate cu verde/amber/violet rezervate stării reale, fonturi locale Barlow Condensed + Rajdhani, dialoguri 0px radius cu grid de construcție, tile-uri metrice, tabele în wells scrollabile, PIT LANE în două coloane și responsive până la 460px. `src/ui/hud.js` redesenează complet HUD-ul canvas: fără text în top-centru, chip-uri de economie/taxi/pasager în colțuri, dial cu mode strip, iconițe desenate pentru acțiuni și PIT LANE. `src/ui/economy-hud.js` păstrează cele 8 linii și semantica changed-lines-only, dar afișează chip-uri compacte. S-au adăugat `public/fonts/` (Barlow Condensed 500–800, Rajdhani 500–700) și MIME `.woff2` în `tools/serve.mjs`. Toate cele 1.138 de teste existente + 4 teste noi de ride-guidance trec; probele browser UI trec; detectorul Impeccable raportează doar două advisory-uri `codex-grid-background`, păstrate intenționat pentru că direcția aleasă cere grilă de construcție vizibilă în panouri.

Verificări executate și rezultat: `npm run verify` → PASS (10 pack-uri, 132 module, fără globals interzise); `npm test` → PASS 1142/1142; `npm run test:smoke` → PASS (primul cadru atins, zero console errors); `probe-panel-foundation`, `probe-kpi-city-ui`, `probe-fleet-ui`, `probe-company-panel`, `probe-missions-ui`, `probe-learning-ui`, `probe-persistence-ui`, `probe-settings` → PASS; capturi before/after în `.impeccable/review/` (local, ignorat de Git).

Fișiere și documente actualizate: `index.html`, `src/main.js`, `src/ui/styles.css`, `src/ui/hud.js`, `src/ui/economy-hud.js`, `src/ui/panels.js`, `src/ui/icons.js`, `src/ui/game-ui.js`, `tools/serve.mjs`, `public/fonts/*`, `DESIGN.md`, `.impeccable/design.json`, `.impeccable/surfaces/src-ui-styles-css.md`, `PRODUCT.md`, `Docs/CODE_MAP.md`, `tests/ride-guidance.test.mjs`.

Limitări sau follow-up: Fără assets raster sau comp-led build; advisory-ul de grilă decorativă este acceptat explicit prin contractul de direcție. Descrierile lungi și detaliile tehnice rămân în DOM pentru cititoarele de ecran și contractele de test, dar sunt ascunse vizual în spatele tile-urilor/rândurilor. Nu s-au schimbat contractele de domeniu sau starea jocului.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-22: Creat și finalizat în cadrul redesignului overlay-ului; validat cu teste, probe browser și smoke.
