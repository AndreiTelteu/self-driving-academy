---
id: "346"
title: "UI learning/profil: explicații, notificări, istoric, restore și slidere"
status: "Done"
phase: "A"
release: "V1"
priority: "P1"
module: "Interfață"
depends_on: ["296", "297", "298", "336"]
owner: "orchestrator"
started_at: "2026-12-17T20:50:34.640Z"
completed_at: "2026-12-17T21:33:30.199Z"
---

# 346 UI learning/profil: explicații, notificări, istoric, restore și slidere

## Obiectiv

Jucătorul vede explicații și notificări reale, poate inspecta/restaura profiluri și poate folosi sliderele MANUAL_TUNING fără a contamina learning-ul.

## Starea actuală și ce lipsește

- Montează notificările tranzitorii și panoul de explicații/istoric profile din read model-urile reale.
- Implementează controalele de restore/new profile și sliderele cu proveniență MANUAL_TUNING și confirmare.
- Respectă refresh open-only, limitele de cost și accesibilitatea comună.

## Context și plan

- [Docs/LEARNING.md](../../Docs/LEARNING.md)
- [Docs/PROFILES.md](../../Docs/PROFILES.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 296 — Profiluri imuabile, blend, candidate validation și barieră de activare; trebuie să fie Done înainte de începere.
- 297 — Worker serial, coadă de joburi și bucla live de learning; trebuie să fie Done înainte de începere.
- 298 — Versiuni MANUAL_TUNING pentru sliderele de stil; trebuie să fie Done înainte de începere.
- 336 — Fundația de panouri accesibile și dialoguri read-only; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Notificările nu spun publicat decât după activarea reală; explicațiile folosesc chei și valori consumate.
- [x] Restore/new/style reset nu modifică XP/progresul și afișează motivele reale de refuz.
- [x] Sliderele creează versiuni MANUAL_TUNING fără dovezi/XP și refuză cancel/no-diff/stale.
- [x] Panoul nu citește când este închis și nu adaugă listener-e globale.

## Verificare

- `npm test -- learning-ui`
- `node tools/verify.mjs`
- probe browser explicații/slidere

## Dovezi de finalizare

Rezultat implementare: Implementată UI-ul learning/profil în `src/ui/learning-panel.js` peste hostul comun `panels.js`: proiecții pure pentru explicații (cadru agregat pe generație/epoch, chei/valori/delta/context/episoade/surse, text exact „No new version — evidence does not justify a change", erori/rejected cu motiv real și `ERROR/STALE_JOB` pentru joburi străine/fără efect asupra rezultatului curent), notificări tranzitorii (`role="status"`, `aria-live="polite"`, maximum 3 rânduri, deduplicare/stabilizare noduri, scrieri limitate cu bypass doar pentru schimbare de tip/segment, `RESULT = „candidate validat, nu publicat"` cu `data-published="false"`, `PUBLISHED` doar din payload real `APPLIED`), panou accesibil de profil (profil/versiune activă și pending, istoric imuabil base→head cu restore prin barieră, 80 rânduri de chei în ordinea catalogului cu `RESERVED`/`null`, `UNOBSERVED`, `NO_EVIDENCE_RECORD`, `MISSING_VERSION`), controale confirmate restore/new profile/style reset cu avertisment de rotație a epoch-ului și XP/misiuni/progres neatinse și coduri reale de refuz, respectiv slidere `MANUAL_TUNING` confirmate cu versiuni fără dovezi/XP, refuzuri reale `NO_DIFFERENCES`/`CANCEL_WITHOUT_DIFFERENCES`/`CANCELLED`/`STALE_BASE` și afișarea contoarelor zero. `src/main.js` compune în memorie store-ul de profil, routerul de activare, hostul de barieră (adoptă baza la activări learning aplicate), bucla live de learning și controllerul manual-tuning în bucla fixă 120 Hz pentru fluxul UI (comandă `F2` + rând Pit Lane), cu refresh open-only 10 Hz prin host, zero citiri/randări când panoul este închis și zero listener-e globale; notificările și explicațiile consumă exclusiv rezultate reale din `src/sim/learning.js`, `src/sim/profiles.js`, `src/sim/manual-tuning.js`.

Verificări executate și rezultat: `npm test -- learning-ui` → 12/12 pass, 0 fail; `npm test` → 579/579 pass, 0 fail pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 79 module, importuri/exporturi valide, zero globals interzise, referințe asset valide); `npm run docs:map` → `Docs/CODE_MAP.md` regenerat (79 module); `npm run test:smoke` → passed (primul frame 18 frames, overlay ascuns, interacțiuni race/pause/atlas/photo valide, `artifacts/smoke.png`); `node tools/probe-panel-foundation.mjs` → passed, `failures: []`; `node tools/probe-settings.mjs` → passed, `failures: []`; `node tools/probe-learning-ui.mjs` → passed, `failures: []` (F2/ARIA/focus/Escape, zero reads când este închis, zero global adds, RESULT `candidate validat, nu publicat` cu `data-published="false"` înainte de activare și PUBLISHED cu `data-published="true"` + versionId real după `APPLIED`, explicații cu chei/valori/context/surse consumate, slidere `MANUAL_TUNING` cu confirmare și refuzuri `NO_DIFFERENCES`/`CANCEL_WITHOUT_DIFFERENCES`/`CANCELLED`/`STALE_BASE` fără dovezi/XP, restore/reset/new profile prin barieră cu `ALREADY_ACTIVE`/`HOST_PINNED_BARRIER_REQUIRED` și istoric vechi neatins).

Fișiere și documente actualizate: `src/ui/learning-panel.js` (nou), `src/main.js`, `src/sim/modes.js`, `src/ui/hud.js`, `src/ui/styles.css`, `tests/learning-ui.test.mjs` (nou), `tools/probe-learning-ui.mjs` (nou), `Docs/LEARNING.md`, `Docs/PROFILES.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/FLEET.md`, `README.md`, `Docs/README.md`, `Docs/CODE_MAP.md` (regenerat).

Limitări sau follow-up: Fluxul UI este compus în memorie peste cele două vehicule hero; wiring-ul live al telemetriei/actorilor de flotă, persistența live și export/import-ul de profil rămân planificate pentru PBI-uri ulterioare. Schimbarea către alt profil existent cere o barieră fixată de host (`HOST_PINNED_BARRIER_REQUIRED`); crearea unui profil nou funcționează prin reretinerea routerului de activare. Hostul de barieră recreează instanța barierei la adoptarea unei baze învățate (istoricul/checksum-urile din store rămân neatinse; contoarele locale ale barierei repornesc). Identitățile live de notificare folosesc `:` ca delimitator, deci id-urile de profil pentru learning live nu trebuie să conțină `:` (sugestiile sunt sanitizate, iar id-urile cu `:` sunt refuzate cu `INVALID_PROFILE_ID`). Deduplicarea existentă PBI 297 pe `segmentId + jobKey + state` (30 s) poate suprima un al doilea rând PUBLISHED identic generat de activări succesive prin aceeași identitate fallback; UI afișează exact feed-ul fără a inventa rânduri. Baza nu are încă un ledger de progres/XP, deci efectul zero asupra XP/progresului este verificat prin contoarele de domeniu zero (`progressionCalls`, `xpDelta`, `xpGranted`, `evidenceWrites`, `observationEntries`) și printr-un sentinel de progres neatins în teste.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-346` (commit `c98b1dfb`); integrat în main (merge curat), `finish` → Done.
