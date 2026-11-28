# 287 — verificare live în Chrome: auto-pauza și roțile GLB

Data: 28 noiembrie 2026. Build de producție (`npm run build`) servit de `vite preview` la
`http://127.0.0.1:4173/`, deschis într-un Chrome 157 real prin CDP/Playwright. Backend **WebGPU**,
GPU **AMD Radeon (RDNA 2)**, fereastră 1920×1200, vsync 30–44 FPS în fereastra de diagnostic.
Aceasta este mașina de dezvoltare, nu hardware-ul de referință al gate-ului 220.

## 1. Jocul își dădea pauză singur după ~1 s

**Reprodus:** după „Joacă”, `__v3Composition.lifecycle()` a raportat
`{ kind: 'PAUSED', reason: 'overload' }` la tick 9 (prima rulare) și tick 24 (a doua), cu
`pause.suspensions = 1`, `resumes = 1` și tick-ul înghețat. Primul pas de fizică a costat 69 ms
(`physics.stats.cost.maxMs = 69`), iar PerformanceObserver a înregistrat long tasks de 623 ms și
839 ms la warm-up (compilare de shadere/pipeline-uri WebGPU).

**Cauza:** bucla 012 (008) aduna tot timpul de perete ca datorie de simulare și, la peste 250 ms,
intra în `overload`. Gazda trata starea ca pe o pauză permanentă și afișa meniul „Pauză”; un singur
hitch de warm-up era suficient, iar la 30 Hz un șir de cadre de 66–100 ms readucea imediat datoria
peste prag.

**Reparat:**
- `createFixedTickLoop` are opțiunea `maxFrameDeltaMs`; gazda 287 trimite
  `MAX_FRAME_DELTA_MS = 100`. Timpul de perete rămâne real în telemetrie (`activeRealSeconds`), dar
  datoria de simulare admite cel mult 100 ms per cadru, deci un hitch izolat pierde timp simulat în
  loc să blocheze jocul.
- `application-lifecycle` auto-recuperează `overload` cu `loop.resume(now)`; bucla rămâne
  mărginită la 4 pași per cadru, deci datoria se drenează fără spirală și fără meniul de pauză.
  Starea `overload` și recuperarea explicită rămân în contractul 008 pentru telemetrie.

**După:** `lifecycle().kind = 'PLAYING'` continuu peste 8 s (tick 44 → 327), apoi intrare în taxi
cu `G` și conducere până la tick 756, fără nicio pauză automată. Capturi:
[before-overload-pause.png](before-overload-pause.png) (înainte, meniul „Pauză” la tick 9) și
[after-playing.png](after-playing.png) (după, `PLAYING`).

## 2. Roțile GLB „săreau” în sus

**Reprodus:** la taxiul condus, cutiile world ale anvelopelor erau la
`y ∈ [−2.52, −1.90]` (spate) și `[+2.59, +3.21]` (față) pentru o mașină cu originea la `y = −0.04`;
roțile apăreau ca niște cutii negre plutitoare deasupra și sub caroserie.

**Cauza:** fiecare mesh de roată din GLB are geometria în spațiul modelului și o rotație proprie pe
nod. Rig-ul suprascria rotația cu yaw-ul modelului, dar recentra folosind `centerWorld` citit
*înainte* de suprascriere; offset-ul rămas era rotit de nodul de spin, deci roata orbita mașina pe
măsură ce `spinRad` creștea (peste 112 rad la viteza de croazieră).

**Reparat:** centrul se citește din cutia **locală** a mesh-ului; pivotul folosește centrul rotit cu
yaw-ul modelului plus offset-ul vertical al holder-ului, iar mesh-ul este translatat cu centrul rotit
în spațiul spin-ului. Regresie: `tests/rendering/vehicle-glb.test.ts` verifică faptul că centrul
fiecărei anvelope rămâne pe pivot pentru `spinRad` 0…112,6 rad și că stânga/dreapta și față/spate
rămân corecte.

**După:** anvelopele taxiului stau la `y ∈ [−0.07, 0.71]` (nivelul șoselei), pe cele două flancuri
(`z ∈ [1.04, 1.26]` și `[2.84, 3.06]`) și la ±1,35 m față/spate de centru. Captură:
[taxi-wheels-fixed.png](taxi-wheels-fixed.png).

## 3. „M” pe teren verde ajungea în ecranul fatal

**Reprodus:** taxiul condus pe iarbă, la `(14.64, 4.26)`, apăsarea `M` a produs
`Eroare: Auto-drive start is not on a TAXI lane`. Compunerea chema `createVehicleAutoDrive`, care
aruncă atunci când nu există nicio bandă TAXI sub mașină; excepția urca prin pasul autoritar și
hostul o trata ca pe un fault fatal.

**Reparat:**
- `findAutoDriveOrigin` extrage regula de proiecție pe bandă folosită și de driver, și de preflight.
- `requestModeAction` refuză AUTO **înainte** de a pregăti o graniță 069 dacă originea lipsește;
  `processRelease` are același preflight, iar `applyVehicleModeTo` păstrează un `try/catch` defensiv
  pentru o mașină care iese de pe bandă între cerere și tick.
- HUD-ul afișează 4,5 s mesajul „AUTO nu poate porni aici: du mașina pe o bandă de taxi.” în pill-ul
  de hint, fără să schimbe layout-ul contractului 153.

**După:** `lifecycle().kind = 'PLAYING'`, modul rămâne `MANUAL`, autoritatea rămâne pe taxi, iar
mesajul este vizibil; nicio excepție nu mai ajunge în ecranul fatal. Regresie deterministă:
`tests/app/live-three-modes.test.ts` (taxi mutat la `(5000, 5000)`, `requestModeAction('M')` returnează
`false`, pasul nu aruncă, evenimentul `AUTO_UNAVAILABLE` este în frame). Captură:
[auto-refused-offroad.png](auto-refused-offroad.png).

## 4. Optimizări de performanță (aceeași revizie, WebGL2)

După raportul „am doar 15 FPS cu o singură fereastră”, am măsurat în Chrome 157 pe același AMD
Radeon integrat (ANGLE D3D11, 1264×625, MEDIUM, o singură fereastră de joc). Rezultatele sunt
**costuri de cadru**, nu FPS promis: fereastra de diagnostic este parțial ocluzată și plafonată de
compozitor, deci FPS-ul absolut rămâne 13,8–15,3 atât înainte, cât și după.

| Măsurătoare | Înainte | După | Diferență |
|---|---:|---:|---:|
| Draw calls / cadru (spawn) | 1195 | 673 | **−44%** |
| Mesh-uri active (spawn) | 607 | 369 | **−39%** |
| Mesh-uri de vehicule (58 mașini) | 1359 | 779 | **−43%** |
| `scene.render()` CPU p50 | 22,8 ms | 10,9 ms | **−52%** |
| `scene.render()` CPU p95 | 27,3 ms | 13,5 ms | **−51%** |
| Randări ale hărții de umbră | fiecare cadru | 69/92 (spawn), 100/155 (condus) | cache + cadence |

Ce s-a schimbat:
- **AO doar pe lumea statică.** Bufferul de geometrie al SSAO2 includea toate cele 1651 mesh-uri
  (inclusiv 1312 mesh-uri de vehicule) și dubla draw call-urile. Acum include orașul, clădirile,
  decorul, marginea lumii, distructibilele și personajul; vehiculele primesc umbra hărții, nu AO.
- **Merge pe material în rig-ul GLB.** Fiecare mașină are 24 de mesh-uri (bari, cabină, geamuri,
  lămpi); acestea sunt statice față de caroserie, deci se contopesc într-un mesh per material.
  Taxiul trece de la 24 la 15 mesh-uri; roțile rămân separate pe pivotul lor.
- **Frustum culling pentru vehicule.** `alwaysSelectAsActiveMesh` forța toate mașinile în randare;
  acum cele din afara frustumului sunt eliminate (active 607 → 369 la spawn, fără dispariții vizibile).
- **Cadence pentru harta de umbră.** După warm-up, harta cache-uită se re-randează cel mult la
  fiecare al doilea cadru când camera/casterii se mișcă; lagul de un cadru este invizibil pe camera
  de urmărire, iar CPU-ul scade. Harta rămâne 1024² (fără schimbare de calitate a umbrei).

Testele relevante: 32/32 (`lighting`, `shadows`, `vehicle-glb`, `render-instancing`,
`vehicle-visuals`). Bugetul CPU a devenit jumătate; **GPU-ul integrat rămâne limitarea** la acest
viewport, deci următorul pas este instanțierea flotei (un singur draw per grup de material, nu 15
per mașină) și măsurarea FPS pe hardware-ul de referință. Până atunci, pe GPU integrat se poate
folosi presetul **Scăzută** sau **Adaptare automată**.

## 5. Căderea prin hartă la marginea de nord

Poziția citită din minimapa trimisă: marcajul este la ~27% din stânga și ~27% din sus. Proiecția
074 este nord-sus, cu `x` crescând spre est și `y` desenat invers față de `z`; pentru bounds
`-40…760`, marcajul cade la **x ≈ 180–230, z ≈ 510–545**, chiar dincolo de 500.

**Cauza:** planșeul Rapier era un cuboid fix de `±500 m` în jurul originii, dar harta are bounds
`(-40, -40) … (760, 760)` și limita jucabilă `-28 … 748`. Banda `x` sau `z` între **500 și 748**
nu avea podea: mașina putea conduce normal pe acolo și apoi cădea la infinit.

**Reparat:**
- `createRapierProbe` primește un `RapierGroundSpec`; `createLiveVehiclePhysics` îl propagă, iar
  `main.ts` îl derivă din `layout.boundsM` plus 120 m de margine. Pentru harta curentă planșeul
  acoperă `x/z ∈ [-160, 880]`, centrat la `(360, 360)`. Validarea recuperării 030 folosește acum
  aceleași dimensiuni, nu valorile fixe 500/0.
- Plasă de siguranță: dacă mașina jucătorului coboară sub `y = -2`, hostul cere recuperarea 030
  pe următorul tick și afișează „Ai căzut sub hartă — te readuc pe o bandă sigură.”
- Regresie: `tests/vehicles/physics.test.ts` pune o mașină la `(700, 700)` pe un planșeu derivat
  din layout și verifică faptul că rămâne deasupra solului după 120 de tick-uri.

## 6. Gate-ul hardware 220 pe buildul curent și noul blocaj de bundle

Pe `332c0d23`, cu laptopul de referință (Ryzen 7 7735U / Radeon 680M), preset
`LOW_FIXED_220_FLEET`, 1920×1080 CSS/intern, DPR 1, 5 repetări × (30 s warmup + 120 s),
workload `maximum-30` (30 taxiuri / 40 civili):

| Backend | Captură | frame p95 | main p95 | tick p95 | GPU p95 |
|---|---|---:|---:|---:|---:|
| WEBGPU | `20261128T231853603Z` | 17,0 ms | 7,4 ms | 6,6 ms | null (fără timer) |
| WEBGL2 | `20261128T233220762Z` | 17,1 ms | 6,5 ms | 5,9 ms | 1,101 ms |

Ambele sub bugetele laptopului (35 / 20 / 8 / 28 ms), iar `perf:gate` raportează
**`fps-hardware` PASS**. Condițiile: 0 browsere străine, schema High performance, load 4,9 / 5,8%.
`machineCheck` este `SKIPPED_BY_OPERATOR` pentru că hostul agentului (OpenCode/T3) ține media de
idle peste 10%; numărul de browsere străine a fost 0, iar fereastra a fost ținută în prim-plan de
script. Captura WEBGL2 conține și un fișier `failure` pentru o încercare reluată; cele 5 rulări
valide sunt complete, iar summary-ul este `acceptance: PASS`.

**Blocaj nou:** `perf:hardware-budget -- --measure` a măsurat buildul de producție la
**12,66 MiB** JS+WASM (10,62 MiB JS + 2,65 MiB WASM; gzip 4,01 MiB, 202 artefacte) față de
capacitatea fixă de **8 MiB**. Raportul 155 este `FAILED` (26 PASS, 1 FAIL), iar `perf:gate` este
structural **FAIL** cu 15 PASS / 2 FAIL:
- `bundle-critical-transfer` FAIL: 12,66 MiB > 8 MiB;
- `probe-hardware-budget` FAIL: 155 gate FAILED.

Deci **FPS-ul hardware este închis**, dar release-ul rămâne blocat de bugetul de transfer.
Următoarele opțiuni sunt reducerea bundle-ului sub 8 MiB (code-splitting nu ajută singur, pentru că
măsurătoarea însumează toate fișierele JS/WASM) sau o decizie explicită de buget, cu dovadă.

## Limitări

- Nu există încă playtest uman cu cinci participanți (0/5) și nici FPS/frame pe hardware-ul de
  referință al release-ului; măsurătorile de aici sunt pe mașina de dezvoltare și nu închid
  `fps-hardware`.
- Verificarea este vizuală și prin starea de debug a compoziției; nu înlocuiește un playtest.
- Rămân cele 3 findinguri `STRESS` din 153 la zoom 200% (fleet/notifications în afara viewport-ului).
