---
id: "287"
title: "Gate V4, QA final, playtest și release verificat"
status: "In Progress"
release: "V4"
module: "Release"
depends_on: ["259","260","261","262","263","264","265","266","267","268","269","270","271","272","273","274","275","276","277","278","279","280","281","282","283","284","285","286"]
performance_checks: ["frame","memory","workers","storage","assets","soak"]
owner: "loop-pbi/deepseek-287"
started_at: "2026-11-28T17:02:44.459Z"
completed_at: null
---

# 287 Gate V4, QA final, playtest și release verificat

## Obiectiv

Jocul complet este verificat vizual, funcțional și pe performanță, iar release-ul este declarat numai cu dovezi reale, fără criterii deschise ascunse.

## Starea actuală și ce lipsește

- Nu există un playtest end-to-end al Academiei în browser.
- FPS/frame pe hardware real rămâne `NOT_VALIDATED`.
- Capturile V4 nu acoperă toate preseturile și backendurile.
- Release checklist-ul vechi are FAIL/NOT_RUN și nu mai corespunde boardului.
- Nu există soak cu toate sistemele montate.
- Nu există o regulă care să împiedice marcarea Done cu criterii deschise.

## Context și plan

- [Calitate vizuală V4](../../Docs/30-calitate-vizuala-v4.md)
- [Validare și release](../../Docs/18-validare-si-release.md)
- [Contracte de performanță](../../Docs/25-performanta-contracte-si-benchmark.md)
- [Politica de validare](../../Docs/validation-policy.md)
- [Harness de performanță](../../Docs/performance-harness.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Refolosește contractele existente; nu crea un al doilea model de simulare, ledger sau store.

## Dependențe

- 259 trebuie să fie Done înainte de începere.
- 260 trebuie să fie Done înainte de începere.
- 261 trebuie să fie Done înainte de începere.
- 262 trebuie să fie Done înainte de începere.
- 263 trebuie să fie Done înainte de începere.
- 264 trebuie să fie Done înainte de începere.
- 265 trebuie să fie Done înainte de începere.
- 266 trebuie să fie Done înainte de începere.
- 267 trebuie să fie Done înainte de începere.
- 268 trebuie să fie Done înainte de începere.
- 269 trebuie să fie Done înainte de începere.
- 270 trebuie să fie Done înainte de începere.
- 271 trebuie să fie Done înainte de începere.
- 272 trebuie să fie Done înainte de începere.
- 273 trebuie să fie Done înainte de începere.
- 274 trebuie să fie Done înainte de începere.
- 275 trebuie să fie Done înainte de începere.
- 276 trebuie să fie Done înainte de începere.
- 277 trebuie să fie Done înainte de începere.
- 278 trebuie să fie Done înainte de începere.
- 279 trebuie să fie Done înainte de începere.
- 280 trebuie să fie Done înainte de începere.
- 281 trebuie să fie Done înainte de începere.
- 282 trebuie să fie Done înainte de începere.
- 283 trebuie să fie Done înainte de începere.
- 284 trebuie să fie Done înainte de începere.
- 285 trebuie să fie Done înainte de începere.
- 286 trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Toate capturile V4 sunt comparate pe LOW/MEDIUM/HIGH și pe WebGPU/WebGL2, fără regresii vizuale neexplicate.
- [ ] Bugetele de frame, memorie, asseturi, workers și storage sunt măsurate pe buildul canditatului.
- [ ] Un playtest uman cu minimum cinci participanți acoperă Academie, LEARNING, curse, provocări și Haos; dacă nu poate fi executat, PBI rămâne In Progress.
- [ ] FPS/frame pe hardware real este măsurat pe aceeași revizie; lipsa lui blochează release-ul.
- [ ] Soak-ul și ciclurile de reset/sesiune nu cresc memoria sau numărul de resurse.
- [ ] Release checklist-ul este PASS sau are numai `NOT_RUN` justificat; niciun FAIL nu este ascuns sub Done.

## Verificare

- `npm run build`, `npm test`, `npm run perf:gate`, `npm run qa:fun`, `npm run release:checklist`.
- Capturi și playtest în browser real pe hardware/backend agreat.
- Verifică boardul cu `Validate-Board.ps1` și `loop-pbi validate`.

## Dovezi de finalizare

Rezultat implementare: Gate-ul final a fost rulat pe buildul curent, dar **nu este închis**. `npm run release:checklist` a produs verdictul `NOT_VALIDATED`: 4 PASS, 7 FAIL, 0 NOT_VALIDATED, 2 NOT_RUN, 26 deschise. Sunt PASS typecheck, lint, format, architecture, parameter-catalog, suita de teste (3.861 teste, 3.847 pass, 0 fail, 14 skip), boardul curent (29 taskuri, 287 In Progress), pipeline-ul 160, compatibilitatea 154 și documentația. Sunt FAIL: `assets:manifest` (manifest învechit), `perf:gate` (16 PASS, 0 FAIL, 1 `NOT_VALIDATED` pentru `fps-hardware`), `qa:fun` (C1 FAIL pe datoria de board a vechiului 216, C5 `NOT_RUN`, playtest 0/5), `build:report` (raport de livrare învechit) și boardul vechiului checklist (162 nu mai există pe board). `qa:ui` a fost reparat după prima rulare: textul de 11–11,52 px a fost ridicat la 12 px, valorile KPI nu mai sunt clipped, iar verdictul este acum **PASS** cu 305/308 verificări, 0 eșecuri de contract și 3 findinguri `STRESS` la zoom 200% (fleet/notifications în afara viewport-ului). `hardware-demo` este `NOT_RUN` (0 rulări pe hardware agreat; doar Node și Chromium headless pe SwiftShader pe această mașină), iar `human-playtest` este `NOT_RUN` (0/5 participanți, retenție 24 h/7 zile nemăsurată). Verificarea live în Chrome (CDP, build de producție) a găsit și reparat două defecte reale: jocul își dădea pauză singur cu `reason: "overload"` după primul hitch de warm-up, iar roțile GLB orbitau mașina (centre world la y −2,5…+3,2). După reparație, buildul rulează `PLAYING` peste 8 s și prin conducere, iar roțile stau la nivelul șoselei (y −0,07…0,71).

Verificări executate și rezultat: `npm run release:checklist` — `NOT_VALIDATED`, 13 criterii, 4 PASS, 7 FAIL, 2 NOT_RUN, 26 deschise; artefactele au fost scrise în `Docs/Evidence/162-release-v1/checklist.json`, `checklist.md` și `artifact.json`. `npm test` în cadrul checklist-ului: 3.861 teste, 3.847 pass, 0 fail, 14 skip. `perf:gate`: 17 rânduri, 16 PASS, 0 FAIL, 1 `NOT_VALIDATED` (`fps-hardware`), structural PASS, release `NOT_VALIDATED`. `qa:fun`: 6 criterii, 4 PASS, 1 FAIL (C1, datoria de board a vechiului 216), 1 `NOT_RUN` (C5), 16 sonde, playtest 0/5. `qa:ui`: după reparație, 22 capturi, 305/308 verificări, 0 eșecuri de contract, 3 findinguri `STRESS` la zoom 200%; textul KPI/camera și clippingul au fost reparate. `qa:compat`: 9/9 combinații reale, 11/11 verificări deterministe, 11 combinații `NOT_RUN`. Build: 130 artefacte, 6.172.078 B, JS+WASM 6.125.279 B = 73,02% din capacitate, gzip 1.769.518 B, arbore SHA-256 `81e33b1d…d3a9`, 132 cereri HTTP, 130 payloaduri verificate.

Fișiere și documente actualizate: `Docs/Evidence/162-release-v1/checklist.json`, `checklist.md`, `artifact.json`; `Docs/31-stare-implementare-si-lacune.md`; `Docs/19-roadmap-si-decizii.md`; `Docs/30-calitate-vizuala-v4.md`; `PBI/AGENTS.md`; `PBI/In Progress/287-v4-final-qa-release.md`.

Limitări sau follow-up: **Blocaje explicite de release**: (1) playtest uman cu minimum cinci participanți pentru Academie, LEARNING, curse, provocări și Haos — 0/5, plus retenție 24 h/7 zile nemăsurată; (2) FPS/frame pe hardware real — **PASS** pe buildul `2cce112c`, ambele backenduri: capturile 220 `20261129T005500000Z` (WEBGPU) și `20261129T011000000Z` (WEBGL2), 5 repetări maxim V1 30/40, frame p95 **16,9 / 17,1 ms**, GPU 1,072 ms pe WebGL2; `perf:gate` raportează `fps-hardware` PASS. Captura WEBGL2 are un avertisment de reproductibilitate 220 pe main/tick/learning (29/29/81% spread, în bugetele absolute); este raportat, nu ascuns. (3) Checklist-ul disponibil este cel V1 162, cu dependențe 001–258 retrase și FAIL-uri istorice; un checklist V4 trebuie construit pe cele 29 taskuri curente înainte de verdict. (4) Defectele de contract din 153 au fost reparate (text 12 px, KPI fără clipping, zoom-ul contractului este PASS); rămân 3 findinguri `STRESS` la zoom 200% pentru fleet/notifications. Verificarea live a reparat și auto-pauza `overload` pe un hitch de warm-up (hostul admite maximum 100 ms de datorie per cadru și auto-recuperează), orbita roților GLB (recentrare pe cutia locală, regresie `tests/rendering/vehicle-glb.test.ts`) și refuzul AUTO off-road (preflight `findAutoDriveOrigin`, mesaj în HUD în loc de ecran fatal; regresie `tests/app/live-three-modes.test.ts`). (5) `assets:manifest` și `build:report` trebuie regenerate pe revizia candidatului; C1 din 235 păstrează datoria istorică a boardului 216, nu un eșec de gameplay. (6) Performanța jocului live la MEDIUM pe GPU integrat a fost ridicată de la **13,8–15,3 FPS** la **29,9 FPS p50 (27,7 FPS mediu)** pe laptopul de referință (1904×985, WebGPU, 24 taxiuri + 40 civili + 96 pietoni), prin șase optimizări reale: cache-ul hărților de zone/noduri pentru cadrele de pasager (înainte se reconstruiau două hărți ale întregii hărți pentru fiecare cursă activă, la fiecare tick), snapshot-ul de curse redus la stările 061 pentru portul de misiuni, index de benzi în loc de `layout.lanes.find` per actor per tick, cale `trusted` pentru contextul rutier construit intern și reducerea adaptivă a catch-up-ului hostului la doi pași (după 8 cadre peste 40 ms, cu renunțarea pasului rămas; revenire după 120 de cadre rapide). Tick-ul shell a scăzut de la ~11,6 la ~9,3 ms, iar cadrul de la 50–66 la ~33–35 ms. Gate-ul 220 rămâne valid pentru ce măsoară (harness de flotă cu cameră fixă), dar **nu este FPS-ul shell-ului complet**; proba live este în `Docs/Evidence/287-v4-final-qa/live-performance.json`. Re-măsurarea pe commitul de steering `9e88f285` a rulat cu o a doua fereastră de joc deschisă și a dat 10 FPS (tick 26 ms); nu este o comparație validă și nu se folosește ca dovadă. Rămâne o re-măsurare curată pe commitul final, cu o singură fereastră de joc, înainte de release. (7) Bugetul de transfer critic JS+WASM — **PASS** pe `2cce112c` după split: entry 4,25 MB, transfer critic **7,39 MiB** (5,10 MiB JS + 2,65 MiB WASM; gzip 2,26 MiB) din 8 MiB, cu Rapier și loader-ul glTF încărcate lazy după ecranul de start; `perf:gate` este **17 PASS, 0 FAIL, 0 NOT_VALIDATED**, structural și release PASS, iar 155 este `MEASURED_CONFIGURATIONS_PASS` (27 PASS). (8) Handling: direcția de tastatură are acum rampă progresivă pe durata ținerii (100 ms ≈ 0,106; 800 ms = 1,0 la 0 m/s) și rampă mai lungă la viteză (la 30 m/s: 0,061 / 0,362, envelope 0,706); spam-ul de A/D dă media 0,044 și nu poate depăși o ținere. Raportul `npm run feel:steering` este **PASS 12/12**, în `Docs/Evidence/287-v4-final-qa/steering-feel.json`; fizica și anvelopele sunt neschimbate. Limitarea este că proba este deterministă, nu un playtest uman. (9) Ieșirea refuzată după impact nu mai produce ecran fatal: `InterventionLifecycle.reject` acceptă tick-ul fizic avansat când autoritatea este încă cea acceptată, iar o eroare reală de compunere folosește `abandon`. Regresie `tests/app/live-three-modes.test.ts` (ieșire refuzată în mișcare) 8/8; HUD-ul explică `VEHICLE_MOVING` și `IMMOBILIZED`. Nu se declară release-ul închis și nu se mută 287 în Done cât timp aceste criterii sunt deschise.

## Definition of Done

- [ ] Criterii îndeplinite și verificate.
- [ ] Dovezi completate și documentație actualizată.
- [ ] Status Done și completed_at completat.
- [ ] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `PBI/Validate-Board.ps1 -RequireDone '287'`.

## Istoric

- 2026-11-29: Ridicată performanța **jocului live** (nu doar a harness-ului 220) de la 13,8–15,3 FPS la 29,9 FPS p50 (27,7 mediu) pe laptopul de referință, 1904×985, WebGPU, MEDIUM, 24 taxiuri + 40 civili + 96 pietoni. Cauze găsite cu profil CPU/CDP: (a) fiecare cadru de pasager reconstruia hărțile de zone și noduri ale întregii hărți pentru fiecare cursă activă; (b) `trafficActorVehicle` făcea `layout.lanes.find` per actor per tick; (c) contextul rutier revalida și copia integral cadrul intern la fiecare tick; (d) hostul urca la 3 pași per cadru și rămânea în cadenta de 50 ms. Reparat prin cache `WeakMap` pentru hărți, `rideStates()` fără cadrele 147, index de benzi, cale `trusted` pentru contextul rutier construit intern, index pentru boardings/completions și reducerea adaptivă a catch-up-ului hostului la 2 pași (după 8 cadre peste 40 ms, cu renunțarea pasului rămas; revenire după 120 de cadre rapide). Tick shell ~11,6 → ~9,3 ms; cadru 50–66 → ~33–35 ms. Adăugat cost pe fiecare port în `GameShellStatus.costs.systems` și sonda `npm run perf:live-fps` care scrie `Docs/Evidence/287-v4-final-qa/live-performance.json`. Gate-ul 220 rămâne valid doar pentru harness-ul de flotă; nu se citează ca FPS al shell-ului complet.
- 2026-11-26: Creat în To Do la resetarea boardului; înlocuiește munca rămasă din generația 001–258.
- 2026-11-28: Rulat gate-ul final; `release:checklist` a ieșit `NOT_VALIDATED`. Taskul rămâne In Progress pe playtest uman 0/5, FPS hardware `NOT_VALIDATED`, checklist V4 inexistent și defecte UI reale.
- 2026-11-29: Închise FPS-ul și bundle-ul pe `2cce112c`. Rapier și loader-ul glTF au fost scoase din entry (8,59 MB → 4,25 MB), măsurătoarea 155/224 urmărește graful critic static (entry + modulepreload + WASM de shader) și raportează separat chunk-urile lazy. Transfer critic **7,39 MiB** din 8 MiB; capturile 220 `20261129T005500000Z` (WEBGPU, frame p95 **16,9 ms**) și `20261129T011000000Z` (WEBGL2, **17,1 ms**, GPU 1,072 ms); `perf:gate` **17 PASS, 0 FAIL, 0 NOT_VALIDATED**, structural și release **PASS**. Captura WEBGL2 are un avertisment de reproductibilitate 220 pe main/tick/learning (29/29/81% spread, în bugetele absolute). Rămân playtest-ul 0/5, checklist-ul V4, cele 3 findinguri `STRESS` din 153 și regenerarea `assets:manifest`/`build:report`.
- 2026-11-29: Handling QA — steering progresiv la tastatură. Filtrul 025 crește autoritatea cu pătratul progresului ținerii peste 0,6 s la sensibilitatea implicită, cu rampă mai lungă la viteză; release-ul și schimbarea direcției resetează ținerea, iar plafonul de viteză rămâne neschimbat. La 0 m/s: 100 ms ≈ 0,106, 400 ms ≈ 0,489, 800 ms = 1,000, spam mediu 0,044; la 30 m/s: 0,061 / 0,362 din envelope-ul 0,706. Raport `feel:steering` PASS 12/12, dovezi `steering-feel.json/md`. Fizica și anvelopele nu au fost modificate; senzația rămâne de validat în playtest.
- 2026-11-29: Reparat ecranul fatal `Intervention phase authority changed` după un impact. Când G era apăsat cât timp mașina încă se mișca, ieșirea era refuzată corect (`VEHICLE_MOVING`), dar `rejectTick` verifica fence-ul de autoritate dinaintea tick-ului după ce tick-ul fusese acceptat. Acum `InterventionLifecycle.reject` acceptă tick-ul fizic avansat dacă autoritatea este neschimbată și avansează `acceptedTick`; erorile reale folosesc `abandon`. Regresie `live-three-modes` 8/8; HUD: „Oprește mașina înainte să cobori.” / „Mașina este imobilizată — alege alt taxi sau recupereaz-o cu R.”
- 2026-11-29: Rulat gate-ul hardware 220 pe `332c0d23` (`maximum-30`, 5 × 30 s warmup + 120 s, `LOW_FIXED_220_FLEET`, 1920×1080): capturile `20261128T231853603Z` (WEBGPU) și `20261128T233220762Z` (WEBGL2), frame p95 **17,0 / 17,1 ms**, GPU **1,1 ms** pe WebGL2; `perf:gate` raportează `fps-hardware` **PASS**. Condițiile: 0 browsere străine, High performance, load 4,9 / 5,8%, `machineCheck: SKIPPED_BY_OPERATOR` (hostul agentului ține pragul de idle peste 10%). Apoi `perf:hardware-budget -- --measure` a măsurat **12,66 MiB** transfer critic JS+WASM (10,62 JS + 2,65 WASM; gzip 4,01 MiB) față de capacitatea de 8 MiB, deci `perf:gate` este structural **FAIL** (15 PASS, 2 FAIL) și raportul 155 este `FAILED`. Noul blocaj este bundle-ul, nu FPS-ul.
- 2026-11-28: Reparată căderea prin hartă raportată live. Minimapa utilizatorului indică nordul la `x≈180–230, z≈510–545`; harta are bounds `-40…760`, dar planșeul Rapier era un cuboid fix de `±500 m`, deci banda `500…748` nu avea podea. Acum planșeul se derivă din `layout.boundsM` plus 120 m (acoperă `-160…880`), validarea recuperării 030 folosește aceleași dimensiuni, iar o plasă de siguranță auto-recuperează orice mașină sub `y=-2`. Regresie: `tests/vehicles/physics.test.ts` (mașină la 700, 700 rămâne pe sol după 120 de tick-uri). Dovezi: [Evidence/287-v4-final-qa](../../Docs/Evidence/287-v4-final-qa/README.md).
- 2026-11-28: Optimizare după raportul „15 FPS cu o singură fereastră”. AO-ul este limitat la lumea statică și la erou (nu mai dublează draw call-urile flotei), caroseria GLB este contopită pe material (taxi 24→15 mesh-uri, flota 1359→779), frustum culling-ul este reactivat pentru vehicule, iar harta de umbră se re-randează cel mult la fiecare al doilea cadru după warm-up. Măsurat în Chrome/WebGL2 la 1264×625, MEDIUM: draw calls 1195→673 (−44%), mesh-uri active 607→369 (−39%), `scene.render()` CPU p50 22,8→10,9 ms (−52%). FPS-ul absolut a rămas 13,8–15,3 în fereastra de diagnostic (parțial ocluzată, GPU integrat); următorul pas este instanțierea flotei. Dovezi: [Evidence/287-v4-final-qa](../../Docs/Evidence/287-v4-final-qa/README.md).
- 2026-11-28: Reparat al treilea defect raportat live: `M` pe teren verde arunca `Auto-drive start is not on a TAXI lane` și ajungea în ecranul fatal. `findAutoDriveOrigin` este acum preflight-ul comun al driverului și al hostului; `requestModeAction`/`processRelease` refuză AUTO înainte de a pregăti o graniță 069, iar `applyVehicleModeTo` păstrează un `try/catch` defensiv. HUD-ul afișează mesajul în pill-ul de hint. Regresie: `tests/app/live-three-modes.test.ts` (taxi la 5000, 5000; refuz fără excepție, modul rămâne MANUAL). Verificat live: PLAYING, MANUAL, mesaj în HUD la `(14.64, 4.26)` pe iarbă. `npm test`: 3.865 teste, 3.851 pass, 0 fail, 14 skip. Captură: [auto-refused-offroad.png](../../Docs/Evidence/287-v4-final-qa/auto-refused-offroad.png).
- 2026-11-28: Verificare live în Chrome (CDP, build de producție) după raportul utilizatorului „merge greu, își dă pauză imediat și roțile sar în sus”. Reproducere: jocul intra în `PAUSED` cu `reason: "overload"` la tick 24, iar roțile taxiului aveau centre world la y −2,5…+3,2 în loc de nivelul șoselei. Reparat: (1) hostul admite cel mult `MAX_FRAME_DELTA_MS = 100` ms de datorie per cadru și auto-recuperează `overload` la recuperarea mărginită la 4 pași, în loc să afișeze meniul de pauză pentru un hitch de warm-up/GC; (2) rig-ul GLB recentrează fiecare mesh de roată pe centrul cutiei locale, rotit cu yaw-ul modelului, nu pe `centerWorld` calculat înainte de suprascrierea rotației nodului importat. Regresie: `tests/rendering/vehicle-glb.test.ts` (centrul roții nu se mișcă pentru spin 0…112,6 rad) și testele de buclă/lifecycle. Rezultat browser: `PLAYING` continuu peste 8 s și prin conducere, roți la y −0,07…0,71. `npm test`: 3.864 teste, 3.850 pass, 0 fail, 14 skip; typecheck, lint, format, architecture și docs:check PASS. Dovada și valorile măsurate: [Evidence/287-v4-final-qa](../../Docs/Evidence/287-v4-final-qa/README.md).
