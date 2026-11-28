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

## Limitări

- Nu există încă playtest uman cu cinci participanți (0/5) și nici FPS/frame pe hardware-ul de
  referință al release-ului; măsurătorile de aici sunt pe mașina de dezvoltare și nu închid
  `fps-hardware`.
- Verificarea este vizuală și prin starea de debug a compoziției; nu înlocuiește un playtest.
- Rămân cele 3 findinguri `STRESS` din 153 la zoom 200% (fleet/notifications în afara viewport-ului).
