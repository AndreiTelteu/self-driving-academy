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

## 6. Gate-ul hardware 220 și bundle-ul, închise pe `2cce112c`

Pe `2cce112c`, cu laptopul de referință (Ryzen 7 7735U / Radeon 680M), preset
`LOW_FIXED_220_FLEET`, 1920×1080 CSS/intern, DPR 1, 5 repetări × (30 s warmup + 120 s),
workload `maximum-30` (30 taxiuri / 40 civili):

| Backend | Captură | frame p95 | GPU p95 |
|---|---|---:|---:|
| WEBGPU | `20261129T005500000Z` | 16,9 ms | null (fără timer) |
| WEBGL2 | `20261129T011000000Z` | 17,1 ms | 1,072 ms |

Ambele sub bugetele laptopului (35 / 28 ms), iar `perf:gate` raportează **`fps-hardware` PASS**.
Condițiile: 0 browsere străine, High performance, load redus; `machineCheck` este
`SKIPPED_BY_OPERATOR` pentru că hostul agentului ține media de idle peste 10%. Captura WEBGL2
conține un fișier `failure` pentru o încercare reluată; cele 5 rulări sunt complete, dar summary-ul
are un **avertisment de reproductibilitate 220** pe main/tick/learning (29/29/81% spread, în
bugetele absolute). Este raportat, nu ascuns.

**Bundle-ul a fost rezolvat prin split:** Rapier și loader-ul glTF se încarcă lazy după ecranul de
start; entry-ul scade de la 8,59 MB la 4,25 MB. Măsurătoarea 155/224 urmărește graful critic static
(entry + modulepreload + WASM de shader), nu toate chunk-urile, și raportează separat payload-ul
dinamic. Rezultat: **7,39 MiB** (5,10 JS + 2,65 WASM; gzip 2,26 MiB) din 8 MiB; 155 este
`MEASURED_CONFIGURATIONS_PASS` (27 PASS, 0 FAIL), iar `perf:gate` este **17 PASS / 0 FAIL /
0 NOT_VALIDATED**, structural și release **PASS**.

Rămân playtest-ul uman 0/5, checklist-ul V4, cele 3 findinguri `STRESS` din 153 și regenerarea
`assets:manifest`/`build:report`.

## 7. Jocul live, nu doar harness-ul 220

Gate-ul 220 măsoară o flotă cu cameră fixă îndepărtată și **nu** montează shell-ul complet (HUD,
curse live, misiuni, learning, economie, pietoni). Proba live `npm run perf:live-fps` pe
`c2e04256`, cu `dist` de producție, Chrome headed, 1920×1080, WebGPU, MEDIUM, 30 s, a măsurat
**29,9 FPS p50 și 27,7 FPS mediu** (833 cadre; p50 33,4 ms, p95 50,1 ms, max 66,9 ms), cu tick-ul
shell la **9,2 ms p50** și pasul lumii la **6,9 ms p50**. Înainte de optimizări, aceeași mașină
rula jocul live la **13,8–15,3 FPS** (p50 66,8 ms) la 1904×985, iar tick-ul shell era ~11,6 ms.

| Metrică | Înainte | După |
|---|---:|---:|
| frame p50 | 66,8 ms (~15 FPS) | 33,4 ms (29,9 FPS p50) |
| frame p95 | 83,5 ms | 50,1 ms |
| tick shell p50 | ~11,6 ms | 9,2 ms |
| world (V3) p50 | ~9,4 ms | 6,9 ms |
| rides p50 | — | 0,9 ms |
| learning / telemetry | — | 0,4 / 0,4 ms |

Cauzele reparate: hărțile de zone/noduri erau reconstruite pentru fiecare cursă la fiecare tick;
portul de misiuni cerea snapshot-ul vizual 147 complet pentru fiecare cursă; `trafficActorVehicle`
căuta banda liniar pentru fiecare actor; contextul rutier revalida și copia integral cadrul construit
intern; boardings/completions erau re-sortate per cursă; hostul urca la trei pași per cadru și
rămânea la 50 ms. Dovezile reproductibile sunt
[live-performance.json](live-performance.json) și [live-performance.md](live-performance.md).

**Re-măsurare pe `9e88f285` (steering).** Sonda a rulat cu o a doua fereastră de joc deschisă
(Chrome-ul utilizatorului) și a măsurat **10 FPS** (tick shell 26 ms, world 20 ms). Nu este o
comparație validă: steering-ul nu atinge tick-ul de simulare (pe jos se face doar `clear()`), iar a
doua fereastră consuma CPU/GPU. Dovada de performanță rămâne `c2e04256` (29,9 FPS p50); o
re-măsurare curată pe commitul final, cu o singură fereastră de joc, este necesară înainte de
release.

## 8. Steering progresiv la tastatură (handling QA)

Direcția ținută nu mai sare direct la factorul de viteză. Filtrul 025 și compunerea live folosesc
același shaper, care crește autoritatea cu pătratul progresului ținerii peste o rampă de 0,6 s la
sensibilitatea implicită; rampa se alungește cu viteza, iar o apăsare scurtă primește doar
autoritatea de bază (8%). Release-ul sau schimbarea direcției resetează ținerea, deci spam-ul nu
poate depăși o ținere continuă. Plafonul de viteză și fizica anvelopelor rămân neschimbate.

| Viteză | Envelope | 100 ms | 400 ms | 800 ms | Spam max | Spam mediu |
|---:|---:|---:|---:|---:|---:|---:|
| 0 m/s | 1,000 | 0,106 | 0,489 | 1,000 | 0,106 | 0,044 |
| 10 m/s | 0,967 | 0,092 | 0,306 | 0,967 | 0,092 | 0,040 |
| 20 m/s | 0,869 | 0,078 | 0,204 | 0,606 | 0,078 | 0,035 |
| 30 m/s | 0,706 | 0,061 | 0,133 | 0,362 | 0,061 | 0,028 |

Înainte, un tap de 100 ms ajungea la ~0,2 (rise 2/s), iar o ținere de 500 ms la 1,0; acum tapul
dă ~0,1, ținerea de 800 ms dă 1,0, iar la 30 m/s aceeași ținere dă 0,362 din envelope-ul 0,706.
Rampa a fost scurtată de la 0,7 la 0,6 s după feedback-ul de viraje de 90°: la 0 m/s, 400 ms dau
acum 0,489 (înainte 0,380), fără să crească tap-ul peste 0,106. Sonda `npm run feel:steering` scrie
[steering-feel.json](steering-feel.json) și [steering-feel.md](steering-feel.md); raportul este
**PASS 12/12** (tap vs hold, spam, viteză, envelope, sensibilitate monotonă, determinism și
compunerea live: primul tick 0,033, ținere 1,0, release 0,0). Senzitivitatea la 24 tick-uri
(0/50/100) este 0,145 / 0,489 / 0,969.

Limitare: proba este un trace determinist de input la 60 Hz, nu un playtest; fizica și anvelopele
nu au fost modificate, deci senzația finală se validează în joc.

## 9. Ieșire refuzată după impact (069)

Reproducere deterministă pe compunerea live cu fizică: după un impact la viteză mare, apăsarea
**G** cât timp mașina încă se mișcă refuză ieșirea (`VEHICLE_MOVING`), dar `modeOwner.rejectTick`
verifica fence-ul de autoritate **dinaintea** tick-ului după ce tick-ul fusese deja acceptat, deci
arunca `ContractValidationError: Intervention phase authority changed` și ajungea în ecranul fatal.
Refuzul era o decizie normală, nu o eroare de lume.

Reparația: `InterventionLifecycle.reject` acceptă tick-ul fizic avansat dacă autoritatea este încă
cea acceptată, eliberează resursele pending față de un fence la tick-ul curent și avansează
`acceptedTick`; doar o eroare reală de compunere folosește noul `abandon`, fără fence. Regresia
`tests/app/live-three-modes.test.ts` („a refused exit while moving keeps the accepted tick”) a trecut
8/8, iar după reparație ieșirea refuzată lasă tick-ul să avanseze, segmentul `OPEN` și autoritatea
`VEHICLE/MANUAL`. HUD-ul afișează acum „Oprește mașina înainte să cobori.” pentru
`VEHICLE_MOVING` și „Mașina este imobilizată — alege alt taxi sau recupereaz-o cu R.” pentru
`IMMOBILIZED`.

## Limitări

- Nu există încă playtest uman cu cinci participanți (0/5); `fps-hardware` este măsurat pe laptopul
  de referință, dar captura WEBGL2 are avertismentul de reproductibilitate 220 pe main/tick/learning.
- Proba live este pe o singură mașină și un singur profil de browser: 29,9 FPS p50, dar p95 50,1 ms;
  nu este un playtest și nu promite 60 FPS pe hardware integrat. Re-măsurarea pe commitul de steering
  cu o a doua fereastră de joc deschisă a dat 10 FPS și nu se folosește ca dovadă.
- Steering-feel este un trace determinist de input la 60 Hz; senzația umană rămâne de validat în
  playtest, iar fizica/anvelopele nu au fost modificate.
- Capturile 220 rămân pe `2cce112c`; optimizările live sunt pe `c2e04256` și nu au fost re-capturate
  pe cele două backenduri. Gate-ul de flotă nu a fost rerulat pe revizia live.
- Checklist-ul disponibil este încă V1 162; un checklist V4 pe 259–286 trebuie construit înainte de
  verdictul de release.
- Verificarea este vizuală și prin starea de debug a compoziției; nu înlocuiește un playtest.
- Rămân cele 3 findinguri `STRESS` din 153 la zoom 200% (fleet/notifications în afara viewport-ului).
