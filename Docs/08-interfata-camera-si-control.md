# Interfață cameră și control

Versiune 0.5 · 4 octombrie 2026. Parte din [planul complet](README.md). Babylon.js este engine-ul ales. Valorile de calibrare și țintele de performanță necesită verificare prin prototip.

## Camera și interfața

HUD implicit: minimap/rută, viteză, mod de control cu text și simbol, tipul sesiunii și următorul obiectiv. ID-ul mașinii și versiunea profilului sunt în detalii la cerere. Rezultatele apar întâi prin acțiune, sunet și reacții scurte; graficele și panourile de analiză rămân opționale. [Reglajele și camera](27-reglaje-hud-si-camera.md) definesc popup-ul cu slidere, first-person și accesibilitatea. Culorile nu sunt singura diferență între moduri.

Panoul flotei permite selectarea oricărui taxi fără a muta fizic vehiculele. Mașinile civile se selectează prin click pe vehiculul vizibil sau pe markerul lui de pe hartă, apoi prin aceeași acțiune de preluare a controlului. Traficul civil are destinații sau rute proprii pe care le reia la eliberare. Camera trece către taxiul ales. În modul autonom jucătorul îl observă; după alegerea MANUAL sau LEARNING îl conduce. Dacă părăsește un vehicul în MANUAL sau LEARNING, segmentul se închide și vehiculul revine în AUTO cu ruta/cursa păstrată. Noua selecție schimbă doar ținta camerei; noul vehicul rămâne în AUTO până la preluarea explicită. În V3 selecția distantă păstrează personajul și nu îi transferă implicit autoritatea.

[Selectarea prin hartă 076](map-selection.md) materializează această regulă pentru toate taxiurile 057 și mașinile civile 058: markerii folosesc transformarea minimap-ului 074, identitatea stabilă este `vehicleId`-ul flotei, iar un click emite o singură intenție 068 `WORLD`. Modulul nu mișcă absolut camera, nu teleportează vehicule și nu revendică autoritatea PLAYER.

[Selectarea live 263](live-fleet-selection.md) montează regula în jocul real: panoul `Flotă` listează cele 24 de taxiuri și 32 de civili ai lui 262 plus cele două mașini parcate, un click sau Enter/Space mută doar ținta camerei, iar `M` preia explicit orice mașină cu un singur scaun `PLAYER`. Vehiculul părăsit revine în AUTO cu ruta/cursea reconciliată de 058/041; `L` deschide LEARNING prin integrarea live 271, iar minimapa completă este montată prin 281.

Panoul profilului afișează valorile curente, diferența față de versiunea precedentă, situațiile care au susținut schimbarea, cantitatea de dovezi și parametrii încă neobservați. Notificarea poate spune: „Profil nou: distanță mai mică în mers și reacție mai rapidă la verde”. Valorile concrete provin exclusiv din datele sesiunii.

[Panoul profilului 077](profile-panel.md) materializează regula pe schema catalogului: cele 80 de chei au câte un rând stabil, o valoare lipsă este „Neobservat” (niciodată 0), un zero real rămâne observat, iar cheile R sunt rezervate, `null` și neînvățabile în V1 chiar dacă recordul conține un număr. Fără o versiune publicată, panoul afișează explicit valorile ilustrative din catalog, cu bannerul „Date ilustrative”; publicarea și propagarea rămân la 110/112.

[Istoricul profilului 078](profile-history.md) listează versiunile imuabile 109 în ordinea bază→vârf și compară versiunea curentă cu cea selectată fără să editeze niciun instantaneu. Selectarea nu restaurează: restaurarea cere butonul „Restaurează” și o confirmare vizibilă, iar un motor sau un profil incompatibil este raportat explicit cu un motiv închis. Cheile R nu apar ca modificări învățabile; 109/110/114 rămân proprietarii stocării, publicării și activării.

[Notificările de analiză 079](learning-notifications.md) leagă fiecare mesaj de segmentul și jobul real prin text și atribute `data-*`: analiza în curs, rezultatul, lipsa dovezilor, eroarea, respingerea, anularea, invalidarea și rezultatul târziu au simbol și text propriu. O compunere a workerului apare ca „Candidat validat, nepublicat”, niciodată ca publicare; numai un payload explicit 110/112 poate spune „Profil publicat”. Sunt cel mult trei notificări vizibile, deduplicate pe segment+job+tip, cu expirare pe ceas injectat și scrieri plafonate la 10 Hz; sunetul este opțional, iar alternativa vizuală este obligatorie.

Tabloul orașului arată curse finalizate, timpi, distanță parcursă, încălcări, coliziuni, blocaje și confort. Jucătorul poate inspecta fiecare eveniment pe hartă și poate compara două profiluri în același scenariu.

[Tabloul orașului 082](city-dashboard.md) materializează această regulă: cei șapte indicatori au identitate închisă, unul indisponibil este afișat „Indisponibil” cu motiv închis și niciodată ca `0`, iar un zero real rămâne `AVAILABLE` și se afișează „0”. Expunerea (ferestre, observații, durată) urmează aceeași regulă. Incidentele reale 028 și blocajele 065 păstrează id-ul, tick-ul, vehiculul și poziția sursei; un incident fără poziție nu poate fi localizat. Selectarea unui incident emite o singură intenție de focalizare a hărții prin portul injectat și nu schimbă profilul, modul camerei, autoritatea sau fizica.

## Comenzi propuse

| Comandă | Acțiune |
| --- | --- |
| W / S | Accelerație și frână; marșarier la viteză apropiată de zero |
| A / D | Direcție |
| Space | Frână de mână |
| M | AUTO ↔ MANUAL; din LEARNING revine în AUTO |
| L | AUTO/MANUAL → LEARNING; din LEARNING revine în MANUAL |
| K | Pop-up KPIs cu revenue, ratings și grafice istorice |
| Tab | Deschidere sau închidere listă flotă |
| Click pe taxi în listă | Selectare taxi și mutare cameră |
| Q / E | Semnalizare stânga / dreapta |
| C | Comutare cameră din spate / first-person din poziția șoferului |
| P | Panou profil și istoric |
| Escape | Pauză și meniu |
| R | Recuperare la ultimul punct valid, după afișarea consecinței |

Hotkey-urile sunt remapabile. Butoanele din HUD oferă echivalente pentru acțiunile importante. Când un câmp de text sau un dialog are focus, tastele nu controlează vehiculul. Meniul de pauză și pierderea focusului opresc simularea single-player; panourile flotei, profilului, misiunilor și KPIs pun simularea pe pauză în MANUAL și LEARNING. În observare autonomă, panoul flotei rămâne live. Închiderea panoului reia simularea și resetează tastele ținute, prevenind o comandă rămasă activă. [Pauză, focus și modalitatea de input070](pause-focus.md) deține această decizie: panourile suspendă în MANUAL/LEARNING și rămân live în observare AUTO fără a revendica locul PLAYER, meniul și popup-ul de reglaje suspendă în toate modurile, iar diagnosticul read-only nu suspendă niciodată. Pierderea focusului este un fapt de browser raportat de adaptor și suspendă în orice mod; ordinea cauzelor este focus > meniu > panou, iar schimbarea doar a cauzei nu produce o nouă tranziție. Reluarea explicită este refuzată cât timp o suprafață cere suspendarea, resetează comenzile ținute (tastatura 025 și acțiunea de panou ținută) și nu transformă timpul oprit în tick-uri: secvența de tick-uri rămâne contiguă. 012 deține ceasul, 008 acumulatorul, 025 tastele ținute și 066 autoritatea.

[Remaparea comenzilor 080](key-remapping.md) materializează regula „hotkey-urile sunt remapabile”: toate cele 15 bindinguri 009 sunt listate, conflictele și tastele invalide sunt afișate inline și blochează salvarea, captura consumă numai următorul `keydown` de pe butonul focalizat, iar `Escape` anulează captura fără a închide panoul. Resetarea propune valorile reale din `createDefaultSettings` și cere o confirmare explicită; salvarea rămâne explicită și schimbă numai `input.bindings`, fără revizie de control. Bindingurile sunt stare de dispozitiv, separate de profilul învățat și de persistența profilurilor.

[Setările 081](game-settings.md) adaugă panoul de preferințe de dispozitiv peste aceleași setări 009: unități de afișare km/h↔mph și m↔ft convertite doar pentru prezentare, camera CHASE/FIRST_PERSON, cele șapte slidere de confort și grafica LOW/MEDIUM/HIGH cu backend preferat, scală de rezoluție și adaptare. Salvarea păstrează bindingurile, jucătorul și scenariul, iar revizia `input.control.version` crește exact o dată numai când se schimbă confortul. Resetarea propune valorile reale după confirmare, audio este explicit `Indisponibil · 148`, iar editorul de stil rămâne o suprafață separată care nu schimbă AI-ul prin acest panou.

[Accesibilitatea panourilor 083](ui-accessibility.md) verifică exact această regulă pentru suprafețele reale: fiecare panou are nume accesibil, control focalizabil, contur vizibil de 3 px, stare purtată de text/simbol și perechi de contrast măsurate WCAG AA, iar niciun panou nu instalează listener de `window`/`document`. Focusul este mutat pe primul control, Tab/Shift+Tab rămân în panou, Escape închide prin portul injectat și restaurează focusul, iar un panou fără control focalizabil eșuează vizibil în loc să pretindă operare din tastatură. Tastele de condus rămân blocate numai cât timp un panou/meniu cere suspendarea 070; diagnosticul read-only nu blochează niciodată și bridge-ul nu revendică PLAYER.

[Layout-ul responsive 084](responsive-layout.md) fixează breakpoint-urile `COMPACT` (≤1279 px lățime sau ≤719 px înălțime), `STANDARD` (1280×720–1919×1079) și `LARGE` (≥1920×1080), plus cazul de zoom care reduce viewport-ul CSS efectiv (`innerWidth / zoom`): la 150% o fereastră 1280×720 este layout-uită ca ~853×480. HUD-ul rămâne în colțul din stânga sus, minimapa în dreapta sus, lista celor 30 de taxiuri într-o coloană sub HUD cu scroll intern, iar profilul, tabloul și setările într-un modal central cu `max-height` și scroll. Viteza, butoanele de mod, statusul minimap-ului și controalele de pauză/recuperare sunt declarate esențiale și nu sunt acoperite sau ascunse de niciun breakpoint; `findOverlaps`/`assertNoOverlap` verifică geometric dreptunghiurile reale, iar pragurile de text sunt 12 CSS px și line-height 1.4. [Dovezile 084](Evidence/084-responsive-pc/README.md) păstrează cele 20 de teste, raportul determinist 42/42 și fixture-ul măsurabil în browser; captura Playwright este opțională și nu este pretinsă fără rulare.

## Moduri de control și închiderea intervențiilor

Există cel mult un vehicul sub controlul jucătorului, în MANUAL sau LEARNING. Modul de control, etapa cursei și versiunea profilului sunt stări independente. Un taxi poate fi autonom și în drum spre pickup sau manual și în drum spre dropoff.

[Coordinatorul de autoritate066](control-authority.md) compune controllerul fizic024 prin porturi injectate și păstrează maximum110 identități native și un singur loc PLAYER, fără istoric sau coadă de cereri. Două preluări PLAYER contradictorii în același tick resping întregul batch; eliberarea vehiculului vechi și preluarea celui nou formează o tranziție comună. Comenzile păstrează identitatea vehiculului adresat, iar selecția camerei nu emite implicit o preluare. După acceptarea tick-ului024, coordinatorul publică locul și tick-ul acceptate, apoi curăță sincron inputul vehiculului părăsit. Eșecul callbackului produce o stare terminală explicită; nu anulează fictiv fizica deja executată. Segmentele LEARNING și integrarea flotei rămân responsabilități separate.

[Comenzile de mod067](mode-controls.md) reduc maximum16 intenții M/L ordonate la un singur ticket pregătit pentru tick, apoi afișează numai rezultatul acceptat de066. Tastatura folosește bindings009 și respinge repeat, taste ținute duplicate, câmpuri editabile, dialoguri și input suspendat. HUD-ul actualizează textul la maximum10Hz, separă vehiculul controlat de ținta selectată pentru butoane și respinge un click dacă acea țintă s-a schimbat. Eligibilitatea LEARNING vine dintr-un port sincron explicit, legat de context, identitate și tick; lipsa sau invaliditatea observației afișează indisponibilitatea. MANUAL și AUTO au eligibilitate false. Aceste adaptoare nu deschid segmente și nu execută joburi de învățare; hostul furnizează layout-ul vizual și integrarea sesiunii.

La AUTO → MANUAL/LEARNING, sistemul deschide un segment cu controlMode, learningEligible, poziția, viteza, ruta, contextul, clasa și profilul existente. Comenzile AI încetează la același tick. MANUAL → LEARNING și LEARNING → MANUAL închid segmentul vechi și deschid unul nou fără salt fizic sau gol de input. Numai segmentul LEARNING închis intră în coada estimatorului. La revenirea în AUTO, politica reia starea fizică actuală. Modul MANUAL păstrează telemetria pentru KPI-uri și istoric, cu learningEligible=false; nu poate fi antrenat retroactiv printr-un toggle.

Închiderea este declanșată de revenirea la autonomie, schimbarea mașinii, finalizarea cursei, recuperare sau ieșirea din sesiune. Dacă jucătorul rămâne în MANUAL sau LEARNING după finalizarea unei curse, se deschide un segment nou fără a schimba modul de control. Pauza suspendă segmentul. Un crash de browser păstrează numai datele deja salvate, marcând segmentul incomplet.

Sistemul acceptă și segmente scurte. Un segment LEARNING fără suficiente situații informative produce „Nicio modificare justificată” și nu creează artificial o versiune nouă. Aplicația arată clar momentul în care analiza este în curs și momentul în care flota a adoptat rezultatul.

La revenirea la autonomie în afara unei benzi, politica caută o reintrare fezabilă în graful rutier. Dacă nu există, taxiul este marcat BLOCKED și oferă recuperarea explicită. Preluarea controlului nu teleportează mașina și nu șterge accidentele. [Continuitatea la preluare și revenire071](takeover-continuity.md) măsoară și mărginește starea fizică (poză, viteză, stare unghiulară, direcția drivetrain-ului, daune) și diferența de comandă dintre ultima comandă MANUAL și prima comandă AUTONOMY peste un singur pas autoritar, raportând explicit orice depășire fără a o limita sau repara; decizia de reintrare rămâne a 054, iar 045 rămâne singurul proprietar al stării BLOCKED prin `routeBlocked`.

[Compoziția cursei complete 072](manual-trip.md) închide lanțul: aceeași cursă 061 este condusă prin pickup-ul 062 și dropoff-ul 063 în timp ce 066/067/068/069 aplică schimbarea de mod, iar 071 măsoară revenirea. O intervenție scurtă AUTO → MANUAL → AUTO nu creează o a doua cursă și nu pierde pasagerul, destinația sau dovezile; MANUAL rămâne telemetrie fără learning, LEARNING publică numai parametrii observați, iar un salt fizic raportat este afișat ca violare de continuitate, nu reparat.

[Integrarea celor trei moduri 217](three-modes.md) verifică aceleași module de la hotkey și HUD până la estimator și profil: matricea AUTO/MANUAL/LEARNING × taxi/civil, toate cele șase tranziții (segment închis/deschis, fizică păstrată, maximum un scaun `PLAYER`), MANUAL fără job/versiune/parametru, LEARNING eligibil publicat automat și LEARNING neeligibil sărit, selecția care mută doar camera, remaparea M/L din 080 și pauza 070 fără gol de tick. Sonda de latență este locală și provizorie: nu raportează FPS, GPU sau hardware. [Dovezile 217](Evidence/217-three-modes/README.md) păstrează cele 20 de teste, raportul determinist 28/28 și cele 7 scenarii.


## Afișarea modurilor și a progresului

AUTO arată „Conduce AI-ul”; MANUAL arată „Conduci · învățare oprită”; LEARNING arată „Conduci · orașul învață”. Textul și simbolurile însoțesc culoarea. Tutorialul explică MANUAL înainte de prima demonstrație LEARNING. ANALYZING este starea unui job, nu un al patrulea mod de conducere. La reload se pornește în pauză, cu selecția păstrată și vehiculele în AUTO; reluarea MANUAL/LEARNING cere o acțiune explicită și deschide un segment nou.

Butonul KPIs din panoul flotei și hotkey-ul K sunt disponibile de la început. Pop-up-ul are grafice pentru revenue lunar, rating mediu, curse pe zi și număr de review-uri; arată unitățile, perioada, eșantionul și datele insuficiente. Panoul misiunilor arată cele trei obiective ale zilei, resetarea și XP; profilul jucătorului arată XP și istoricul câștigurilor, fără pierderi sau retrogradare. Focusul, Escape și pauza respectă aceleași reguli ca celelalte panouri. [Pop-up-ul KPIs 210](22-kpi-economie-si-review-uri.md#contract-implementat-în-v1-pbi-210) materializează regula: fereastra de 12 luni are un slot „fără date” pentru lunile lipsă, media este `ratingSum / reviewCount`, luna curentă este parțială și proiectată separat, iar deschiderea citește o singură dată read model-ul 209, fără rescanarea ledgerului.

## Experiențe și acțiuni suplimentare

Academie/Haos se aleg ca sesiuni, fără a înlocui AUTO/MANUAL/LEARNING. Meniul oferă „Reglaje”, „Oraș proaspăt, păstrează stilul”, „Salvează jocul în fișier” și „Încarcă jocul din fișier”. Popup-ul Reglaje pune simularea pe pauză inclusiv în AUTO. Schimbarea sesiunii și resetul au reguli în [modulul 26](26-joaca-libera-haos-si-distrugere.md); confirmarea înlocuirii după verificarea savefile-ului este în [modulul 29](29-savefile-si-integritate.md). Provocările [random](28-provocari-random-si-revenire.md) arată o ofertă discretă și un singur obiectiv activ, fără întreruperea cursei existente.

## Panoul misiunilor și obiective live (PBI 126)

Panoul misiunilor respectă aceleași reguli de focus, Escape și lipsă a listenerilor globali ca pop-up-ul de KPIs: buton nativ `<button type="button">Misiuni</button>`, dialog cu rol și nume accesibil, focus mutat în panou la deschidere și readus la buton la închidere, Tab rămâne în panou. Afișează obiectivele, progresul, motivele de eșec și opțiunile de reluare exact cum le raportează contractele 116 și 125, fără să recalculeze progresul și fără să consume încercări. Contractul complet, cu stările afișate și dovezile, este în [13-misiuni-si-progres.md](13-misiuni-si-progres.md) și [Evidence/126-mission-panel](Evidence/126-mission-panel/README.md).

## Panoul misiunilor zilei (PBI 212)

Cele trei obiective ale zilei au propriul panou read-only, `<button type="button">Misiunile zilei</button>`, care respectă aceleași reguli de focus, Escape, Tab și zero listeners globali: la deschidere citește o singură dată read model-ul consumatorului `212-daily-progress-v1` și arată obiectivele, progresul numeric, XP promis sau acordat, modul cerut și modurile înregistrate, intervalul real al ultimei curse, fereastra și bugetul, fusul orar IANA cu offset, momentul de reset și motivul neeligibilității (`FOREIGN_SESSION`, `STALE_EPOCH`, `OUTSIDE_DAY`, `EXPIRED`, `WINDOW_CLOSED`, `INCIDENT_BUDGET_EXCEEDED`). Panoul nu numără evenimente și nu acordă XP; consumatorul 212 filtrează `sessionId`/`worldEpoch`, verifică modul și intervalul `PICKUP`..`DROPOFF` și refolosește identitatea de recompensă 211. Contractul complet și dovezile sunt în [23-misiuni-zilnice-si-experienta.md](23-misiuni-zilnice-si-experienta.md#contract-implementat-în-v1-pbi-212-progresul-live-și-interfața-misiunilor-zilei) și [Evidence/212-daily-progress](Evidence/212-daily-progress/README.md).

## Panoul comparației A/B (PBI 143)

Comparația A/B are un panou read-only cu `<button type="button">Comparație A/B</button>`, care respectă aceleași reguli ca 126/210/212: dialog nativ cu `role="dialog"`, `aria-modal`, nume și descriere accesibile, focus mutat în panou la deschidere și readus la buton la închidere, Tab/Shift+Tab ținute în dialog, `Escape` închide și reia simularea suspendată prin portul 070, zero listeners pe `window`/`document` și niciun apel în bucla 3D. La deschidere citește o singură dată read model-ul `143-experiment-compare-v1`; un panou închis nu recitește nimic, iar un `refresh()` cu aceeași semnătură este sărit. Panoul afișează distribuția cauzelor, a parametrilor și a categoriilor, oportunitățile cu două cauze, expunerea cu numere și fereastra reală de tickuri, numărul de seed-uri, textul de incertitudine cu limitările lui, scenariile izolate și diferențele 138/139, ca tabele cu `scope` pe capete și rânduri plus bare deterministe cu înălțimi calculate din valorile reale. Textul și numerele vin numai din read model: panoul nu recalculează o diferență, nu inventează un procent și nu transformă o valoare indisponibilă în zero. Contractul este în [14-experimente-si-indicatori.md](14-experimente-si-indicatori.md#comparația-ab-cu-distribuții-și-dovezi-143), iar dovezile în [Evidence/143-experiment-compare](Evidence/143-experiment-compare/README.md).

## HUD-ul de mod și viteză în compunerea V3 (PBI 257)

HUD-ul central al compunerii V3 nu mai este static: `main.ts` citește `CompositionFrame` la ~10 Hz și
afișează viteza reală în km/h și modul entității controlate. Butonul de mod este un `<button>` real,
cu `aria-keyshortcuts="M"`; `M` și click-ul comută mașina condusă între MANUAL și AUTO. Simbolul
AUTO este `AI` (nu tasta `A`, care rămâne viraj stânga), iar pe jos butonul este dezactivat.
Detalii în [mod AUTO/MANUAL, HUD și coliziune](mode-auto-hud-collision.md).

## Cele trei moduri live (PBI 271)

`src/app/live-three-modes.ts` montează ciclul de viață real 069 peste compunerea V3. Fiecare tick
pregătește o singură graniță, compunerea aplică modul în același tick autoritar, iar 069 o închide
cu poziția, ruta, clasa și profilul vehiculului. `M`/`L` și butoanele HUD trec prin aceeași funcție
`requestModeAction`; `M` face AUTO ↔ MANUAL (și LEARNING → AUTO), `L` face AUTO/MANUAL → LEARNING
(și LEARNING → MANUAL). Segmentele MANUAL au `learningEligible=false`; segmentele LEARNING sunt
expuse ca read model pentru 272, fără job, estimator sau versiune de profil (273). HUD-ul afișează
„Conduce AI-ul”, „Conduci · învățare oprită” și „Conduci · orașul învață”, cu simbolurile `AI`, `M`
și `L`. Un vehicul părăsit revine în AUTO cu ruta păstrată; tranziția nu rescrie viteza, iar
reluarea AUTO dintr-o poziție condusă folosește un tick de coast și apoi reproiectarea pe graf.
Pauza 070 nu inventează tick-uri, iar reload-ul pornește fără segmente orfane. Dovezile sunt în
[Evidence/271-live-three-modes](Evidence/271-live-three-modes/README.md).


## Interfața de learning și profil live (PBI 274)

`src/ui/live-learning-profile.ts` montează un singur dialog nativ `Profil`: panoul 077 cu cele 80 de
chei, explicația 104, istoricul imuabil 078 și importul validat. `src/app/live-learning-feedback.ts`
leagă rezultatele reale 273 de notificările 079 și de explicația 104; un candidat compus rămâne
`RESULT`/„nepublicat” până când o comandă 110 `LEARNED` este aplicată, iar `PUBLISHED` este singurul
mesaj care spune „Profil publicat”. `src/app/live-profile-import.ts` validează fișierul prin
schemă/092/102 fără să scrie; confirmarea apelează 114, deci un import invalid lasă profilul
neschimbat. Dialogul citește numai cât timp este deschis, scrie la 10 Hz, ține Tab în interior,
închide cu Escape prin suprafața 070 și nu instalează listeneri globali. Restaurarea cere cele două
clicuri ale panoului 078. Dovezile sunt în
[Evidence/274-live-learning-profile](Evidence/274-live-learning-profile/README.md).

## Setarile live (PBI 279)

Butonul �Setari� din ecranul de start, meniul de pauza ?i bara shell-ului deschide o singura suprafa?a
nativa cu trei taburi: �Joc ?i control� (081), �Taste� (080) ?i �Stil ora?� (230). Unita?ile km/h?mph
?i camera CHASE/FIRST_PERSON sunt preferin?e de prezentare: HUD-ul central afi?eaza unitatea aleasa,
dar fizica, telemetria ?i profilul ram�n SI. Toate cele 15 ac?iuni sunt remapabile, conflictele ?i
tastele invalide blocheaza salvarea, iar Escape anuleaza captura fara a �nchide panoul. Cele ?apte
slidere de control ?i cele opt de stil se salveaza local; �Aplica� din stil este singura cale care
publica o versiune `MANUAL_TUNING` prin bariera 205 ?i activarea 110. Setarile de dispozitiv nu scriu
profilul �nva?at, XP-ul sau ledgerul. Focusul, Tab/Shift+Tab, contrastul ?i lipsa listenerilor globali
urmeaza 083. Dovezile sunt �n [Evidence/279-live-settings](Evidence/279-live-settings/README.md).

## Camera first-person live (PBI 280)

`C` (bindingul 009 `camera`, remapabil) comută numai prezentarea dintre camera de urmărire 194 și
camera 017 din scaunul șoferului. FIRST_PERSON se publică exclusiv cât timp autoritatea este pe
mașina condusă; o selecție doar de cameră rămâne CHASE până la preluarea explicită. Ancorele reale
sunt derivate din geometria 145 (sedan `(-0.343, 1.460, 0.058)` m, compact
`(-0.317, 1.477, -0.014)` m), FOV-ul este exact `ControlPreferences.fov`, iar caroseria mașinii
conduse este ascunsă în first-person cu `minZ` 0,05 m. Intrarea, ieșirea, reintrarea și schimbarea
vehiculului păstrează camera coerentă; G este acum o graniță 069 reală (intrarea deschide segmentul
MANUAL, ieșirea îl închide cu `RETURN_TO_AUTO`). Comutarea nu schimbă autoritatea, poziția, viteza
sau segmentul. Preferința se salvează în 009 și într-o singură cheie `localStorage`
(`009-camera-mode-v1`), deci reload-ul pornește în camera aleasă fără o nouă apăsare. Dovezile și
numerele sunt în [Evidence/280-first-person-camera](Evidence/280-first-person-camera/README.md).
