---
id: "359"
title: "Verificare finală V2: catalog extins, contexte și provocări"
status: "Done"
phase: "G"
release: "V2"
priority: "P3"
module: "Release"
depends_on: ["355", "356", "357", "358"]
owner: "orchestrator"
started_at: "2026-12-20T00:58:22.526Z"
completed_at: "2026-12-20T01:39:17.218Z"
---

# 359 Verificare finală V2: catalog extins, contexte și provocări

## Obiectiv

Extensiile V2 sunt integrate și verificate fără a afecta progresul, accesul sau salvările V1.

## Starea actuală și ce lipsește

- Rulează verificările complete după V2 și probele pentru contexte extinse și cele 15 provocări.
- Confirmă migrarea V1→V2, rollback-ul și compatibilitatea tuturor salvărilor/profile-urilor V1.
- Verifică explicit că toate taxiurile/mașinile existente rămân accesibile și că V3/walking nu este cerut.

## Context și plan

- [Docs/ROADMAP.md](../../Docs/ROADMAP.md)
- [Docs/PARAMETERS.md](../../Docs/PARAMETERS.md)
- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 355 — Catalogul V2: 56 chei R, migrare V1→V2 și rollback; trebuie să fie Done înainte de începere.
- 356 — Contexte V2 extinse: pietoni, pericole, rutare și opriri de serviciu; trebuie să fie Done înainte de începere.
- 357 — Provocări V2: 15 șabloane extinse și catalog compus; trebuie să fie Done înainte de începere.
- 358 — Verificare finală V1: integrare, teste, browser și bugete; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] PBI-urile V2 355–357 sunt Done și acceptările lor sunt verificate.
- [x] Progresul, XP, deblocările și vehiculele V1 sunt identice înainte/după V2.
- [x] Catalogul compus 27 de provocări și contextele extinse rulează determinist la 120 Hz.
- [x] Verificările proiectului și probele browser trec fără regresii.

## Verificare

- `npm run verify`
- `npm run test:smoke`
- `npm test`
- probe browser V2

## Dovezi de finalizare

Rezultat implementare: Am adăugat unealta reproductibilă `tools/probe-release-v2.mjs` și raportul `Docs/RELEASE_V2.md` (linkuit din `Docs/README.md`, cu `Docs/ROADMAP.md` și `Docs/ARCHITECTURE.md` actualizate pentru statusul de release V2 și unealtă); nu am modificat cod de produs. Probe-ul auditează boardul/evidence (V1 67/67 Done + evidence, V2 355–357 3/3 Done + evidence, PBI 358 Done, toate Done 71/71 cu evidence validă, zero gaps; permite explicit evidence pentru task-uri In Progress astfel încât `finish` să poată rula probe-ul înainte de mutarea fizică), manifestul de assets exact, fluxurile browser V2 end-to-end și compatibilitatea V1, scriind `artifacts/release-v2.json`. Pe partea V2 355, probe-ul a verificat în browser catalogul 80 chei (24 M neschimbate + 56 R rezervate/neimplementate/neestimabile/neînvățabile cu `evidence: null`), exportul V1 live și un fixture real cu 3 versiuni migrat păstrând valori/unități/proveniență/istoric, cheile lipsă marcate `DEFAULT`/`CATALOG_DEFAULT` sau `RESERVED_UNSET`, rollback exact V1, refuzul editării post-migrare (`MIGRATION_NOT_REPRESENTABLE`/`POST_MIGRATION_EDIT`), refuzurile pentru cheie/unitate necunoscută și eșecul atomic `beforeCommit` cu zero scrieri/sursă neatinsă/retry/deduplicare. Pentru 356: 32 chei R acoperite compilate, 24 neconsumate refuzate `UNSUPPORTED_KEY`, baseline V1 signal/stop/yield byte-identic cu modulele V1 independente de V2, context pietoni/praguri/clearance/frână de urgență parțial identic între TAXI/CIVILIAN/PLAYER/GENERIC, întârziere hazard 60 tick, 4 alternative reale de rută, opriri de serviciu cu scală occupied plafonată, semnale/yield/STOP cu praguri și refuz la gap necunoscut, independență de cameră, refuzuri închise pentru fapte stale/unități greșite/scor ascuns. Pentru 357: catalog compus 27 (12 V1 + 15 V2) fără coliziuni păstrând ID-urile/recompensele/recordurile V1, toate cele 15 șabloane valide și evaluatori puri pozitivi/negativi/incomplete/deadline/independent de ordine, refuzuri `UNIT_MISMATCH`/`UNKNOWN_PARAMETER_KEY`/`UNSUPPORTED_PARAMETER_KEY`/`FORBIDDEN_CAPABILITY`/`CALLER_SCORE_FIELD`, acoperire exact 15 chei acoperite/41 neacoperite (15 din 32 chei de context, 17 neacoperite, 24 neconsumate) și flux real F4: panou modal/pauzat cu focus în interior, 5 secțiuni, 27 rânduri unice/11 familii, ofertă V2 `challenge-v2-allway-patience`, `ACCEPTED`/`DUPLICATE`/`ACTIVE`/`COMPLETED`, recompensă +100 XP acordată o singură dată, reacție `CELEBRATION` cu zero XP delta/pedeapsă, record `NEW_RECORD`, `debits: 0`, duplicate fără XP extra, refuz `COOLDOWN_ACTIVE`, campanie/tutorial/zilnice/unlocks/recompense/flotă/moduri neschimbate, Escape cu `SKIPPED_CLOSED` zero citiri/randări. Compatibilitatea V1: digestul nucleului V1 `5114ce57` a rămas identic după operațiile pure V2, 64/64 actori de flotă selectabili (`blockedTaxis=0`, `revoked=0`), toate taxiurile/mașinile accesibile, flow-uri V1 free drive/cursă/economie-companie/misiuni/savefile/checkpoint/distrugere trecute alături de V2, fără cerință V3/walking. Determinism și bugete reale măsurate: context V2 120 tick-uri consecutive la 120 Hz toate `DECIDED`, semnătură semantică unică 1, digest timeline `a39cc61b`, run proaspăt independent cu digest `78abdf02`/timeline identic, 85,495 ms total (avg 0,712 ms, p95 0,935 ms), 500 interogări avg 0,289 ms/p95 0,38 ms; provocări V2 8 rulări complete ale celor 15 șabloane cu digest `066112de`, 88,845 ms total (avg 11,106 ms/rulare, 0,74 ms/pereche); panou director `panelView` avg 0,062 ms/p95 0,145, proiecție 0,219 ms/p95 0,285, refresh deschis 2,238 ms/p95 3,035, finalizare V2 3,84 ms, F4 open 81 ms; boot wall 8.831 ms, free drive 133 cadre/308 tick-uri, 52,3 avg fps, p95 34,94 ms, 20,14 m/s, 25,89 m, 398 draw calls, 1.960.459 triunghiuri; memorie heap după boot 110.566.418 B/175.209.814 B, după fluxuri 154.987.655 B/211.820.379 B; `sdasave` 133.897 B vs cap 12.285.272 B (~1,09%), checkpoint 108.369 B vs 1 MiB (~10,34%), IndexedDB JSON 132.290 B, storage.estimate usage 118.784 B/quota 10.737.537.024 B; caps V2 observate 110 actori/128 pietoni/96 pericole/128 traversări/64 rute/4 alternative/4096 expansiuni/64 opriri serviciu/550 decizii stocate/6 tick-uri age, stocate 8/550, 648 evaluări, 638 decizii, 2 refuzuri, 0 evicții; provocări caps 8 încercări/șablon, 32 încercări reținute, 32 rânduri record, 64 chei recompensă, 256 zone de lucru, 32 recorduri panou, refresh 12 tick/10 Hz; API `?test` 87/87 handle-uri, 35/35 chei `sim.data()`, handle-uri V1 și diagnostice V2 prezente; zero console errors (2 warning-uri shader Three.js pre-existente).

Verificări executate și rezultat: `node tools/verify.mjs` → PASS (10 pack-uri, 129 module, fără globals implicite, referințe assets valide); `npm run docs:map` → PASS (129 module, `Docs/CODE_MAP.md` stabil); `npm test` → PASS 1138/1138; `npm run test:smoke` → PASS (primul cadru atins, WebGPU, 2 warning-uri cunoscute, 0 console errors); `node tools/probe-release-v2.mjs` → PASS pe starea integrată (board gaps 0, V1 67/67, V2 355–357 3/3, PBI 358 Done, toate Done 71/71 evidence, manifest exact, toate secțiunile 355/356/357/V1 compatibility/determinism/bugete/API verificate, zero console errors); `node tools/probe-release-v1.mjs` → PASS (V1 board/evidence 67/67, toate Done 71/71, fără regresii, zero console errors); toate cele 22 probe browser au trecut secvențial pe starea de cod identică (ramura PBI); `probe-v2-challenges` re-rulat pe main după merge → PASS.

Fișiere și documente actualizate: `tools/probe-release-v2.mjs`, `Docs/RELEASE_V2.md` (noi); `Docs/README.md`, `Docs/ROADMAP.md`, `Docs/ARCHITECTURE.md`; `artifacts/release-v2.json` generat de probă. Fără modificări de cod produs.

Limitări sau follow-up: Cheile R rămân `RESERVED`/neimplementate/neestimabile/neînvățabile cu `evidence: null`; estimatorii/evidențele/learning pentru R, consumul live în runtime V2 de politică/profil/learning, feed-urile live la 120 Hz pentru observații de provocări V2 și feedback-ul 3D/HUD pentru provocări rămân planificate. Doar 15 din 56 chei R sunt acoperite de provocări; 41 sunt raportate explicit neacoperite, inclusiv 17 din 32 chei de politică de context și toate cele 24 neconsumate; V3 walking este amânat explicit. Verificarea migrării atomice a folosit portul real de tranzacție al repository-ului în memorie din pagină (cu injecție reală `beforeCommit`) pentru a evita mutarea live a IndexedDB; migrarea V2 runtime/live IndexedDB rămâne planificată. Limitările V1 moștenite rămân cele documentate în `Docs/RELEASE_V1.md` §6 (rehidratare fizică live, refresh UI savefile/reload, distrugere condusă prin handle fără producători automați de coliziune, producători economie/companie în memorie minimali, module pure retention/session, target fleet `<8 ms p95` provisional nemăsurat). Cifrele de buget sunt observații single-run headless Chrome, nu certificări desktop-GPU.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-20: Claim → In Progress; implementat și verificat în worktree `pbi-359` (commit `66410034`); integrat în main (merge curat), verificat pe starea integrată, `finish` → Done.
