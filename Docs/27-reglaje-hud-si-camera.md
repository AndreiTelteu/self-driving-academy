# Reglaje simple, HUD și cameră

Versiune 0.5 · 4 octombrie 2026. Parte din [planul complet](README.md). Cerințe V1 acceptate; mapările și sensibilitățile se calibrează prin prototip.

## Popup de reglaje

Butonul „Reglaje” deschide un popup cu două taburi: „Cum controlez mașina” și „Cum conduce orașul”. Sliderul are nume obișnuit, descriere de o propoziție, valoare, capete explicite și control din tastatură. Aplică, Anulează și Revino la valorile inițiale sunt disponibile. Editarea este draft; mișcarea sliderului nu publică versiuni și nu schimbă fizica live. Popup-ul pune simularea pe pauză în toate modurile, eliberează inputul la închidere și respectă focus/Escape. Resetul tabului afectează doar draftul său.

## Preferințe pentru control și confort

| Etichetă | Domeniu UI propus | Efect |
| --- | --- | --- |
| Sensibilitatea direcției | 0–100 | Rata de creștere a comenzii de direcție |
| Revenirea volanului | Lentă–Rapidă | Viteza revenirii comenzii la neutru |
| Direcție mai calmă la viteză | 0–100 | Atenuarea inputului digital la viteză mare |
| Accelerație progresivă | 0–100 | Rampa comenzii de accelerație |
| Frânare progresivă | 0–100 | Rampa comenzii de frână |
| Mișcarea camerei | 0–100 | Amortizare și intensitatea efectelor; 0 permite cameră stabilă |
| Câmp vizual | 60–100° | FOV de bază al camerei first-person |

ControlPreferences este separat de DrivingProfile și se salvează per jucător. Valorile 0–100 se mapează monoton în limite calibrate/versionate; nu sunt unități fizice. Direcția ținută crește progresiv: o apăsare scurtă primește doar autoritatea de bază, ținerea o crește cu pătratul progresului, iar rampa se alungește cu viteza; sensibilitatea scade rampa și rata, iar atenuarea de viteză plafonează autoritatea. Preseturile Accesibil/Echilibrat/Direct și limitele sliderelor păstrează frânarea, aderența și mecanica aceleiași mașini. Nu oferă imunitate sau schimbări de masă/putere. Aplicarea directă nu schimbă stilul AI; comportamentul efectiv demonstrat ulterior în LEARNING poate furniza dovezi normale.

[025](keyboard-input.md) implementează filtrul și maparea `025-keyboard-v1`, calibrate la reglaje0/50/100 pe sedan/compact. Upgrade-ul mapării provizorii este explicit, iar înlocuirea preferințelor este adresată unui tick. Popup-ul și tranzacțiile sale draft/aplicare/anulare rămân în229; filtrul nu le simulează.

Filtrarea nu mai este o asistență fixă globală. Segmentul de telemetrie păstrează controlPreferencesVersion, inputul brut și comanda efectivă. Schimbarea preferințelor închide segmentul la un tick, aplică setările și începe un segment nou dacă se reia condusul. Estimatorul nu interpretează limita tastaturii drept oscilație intenționată. Se validează extremele reglajelor și cele două clase de vehicul.

[229](Evidence/229-control-sliders/README.md) implementează popup-ul de control: tabul „Cum controlez mașina” cu șapte slidere native (0–100; FOV 60–100°), capete simple („Lină/Directă”, „Lentă/Rapidă”, „Stabilă/Mobilă”, „Îngust/Larg”), valoare afișată și `aria-valuetext`, plus presetările Accesibil/Echilibrat/Direct. Tabul „Cum conduce orașul” este opțional: când gazda injectează editorul de stil al [230](Evidence/230-style-sliders/README.md), tabul devine funcțional; fără el, popup-ul păstrează exact placeholder-ul explicit `Indisponibil · 230`. Popup-ul se deschide ca suprafață `menu` la 070, deci suspendă AUTO/MANUAL/LEARNING și eliberează comenzile ținute; focusul intră în dialog, Tab se închide în buclă, Escape și butonul „Închide” trec prin portul injectat, iar niciun listener nu este instalat pe `window`/`document`. Mișcarea unui slider scrie doar citirea locală, plafonat la 10 Hz, și o singură revizie de draft la eliberare; nimic nu atinge dispozitivul de setări. „Aplică” închide popup-ul și reia ceasul, iar schimbarea se publică o singură dată la primul tick după reluare: `input.control.version` crește cu 1, `ControlPreferences` se salvează, filtrul 025 primește valorile pentru acel tick, iar 069 închide segmentul cu `CONTROL_PREFERENCES_CHANGE` și deschide unul nou cu `controlPreferencesVersion` nou (learningEpoch neschimbat). „Anulează” retrage o aplicare în așteptare și revine la valorile salvate; „Revino la valorile inițiale” cere confirmare și propune doar draftul. Legăturile de taste, camera, unitățile, calitatea, scenariul, clasa și mecanica 023 rămân neschimbate. La 1280×720 lista de slidere derulează, antetul și footerul rămân fixe, iar raportul determinist și playtestul sunt în dovezi.

## Editarea manuală a stilului comun

| Etichetă | Parametru existent | Afișare / sens |
| --- | --- | --- |
| Ritm pe străzile orașului | speed_delta_urban | −28,8…+54 km/h față de limita hărții; ritm mai lent/mai rapid |
| Plecare de pe loc | desired_acceleration | 0,2…6 m/s²; lină/energică |
| Frânare obișnuită | comfort_deceleration | 0,3…8 m/s²; lină/fermă |
| Distanță în mers | following_time_headway | 0,2…5 s; aproape/departe |
| Spațiu minim în mers | following_min_gap | 0,2…15 m; mic/mare |
| Oprire la roșu | red_stop_probability | 0…100%; rar/mereu |
| Oprire completă la STOP | stop_full_probability | 0…100%; rar/mereu |
| Reacție la verde | green_start_delay | 0…4 s; rapidă/lentă |

Valorile sunt convenții ale jocului, nu recomandări de condus. Conversia km/h↔m/s și %↔probabilitate este exactă; domeniile provin din [catalog](11-catalog-parametri.md). Textul simplu rămâne principal, numărul este secundar. Un slider este disponibil numai dacă parametrul este implementat în politică. M/R și starea dovezilor nu se confundă cu editabilitatea; cheile nesuportate rămân dezactivate și explicate. Nu se adaugă un parametru global ascuns de „agresivitate”.

Aplică validează numai cheile schimbate și creează o versiune imuabilă source=MANUAL_TUNING, cu baseVersionId, valori înainte/după și tuningMapVersion. Nu generează observații, încredere sau mission progress de demonstrație. Dovezile anterioare se păstrează în istoric, dar valoarea suprascrisă apare „Ajustat manual”, nu „Învățat”; schema distinge proveniența valorii de dovezile istorice. Publicarea folosește același tick comun pentru taxiuri/civili și continuitate fizică.

Aplicarea invalidează joburile vechi prin learningEpoch, ca restore/import. Un draft cu baseVersionId depășit cere actualizarea draftului, fără suprascriere tăcută. Anulează și Aplică fără diferențe nu creează versiuni sau bariere. LEARNING ulterior poate modifica din nou cheile reglate; UI spune acest lucru. Restaurarea versiunii precedente anulează reglajul prin activare nouă. În Haos se editează doar copia profilului Haos. Sliderele sunt o cale rapidă de experiment, fără să substituie obiectivele care cer demonstrații reale.

[230](Evidence/230-style-sliders/README.md) implementează acest contract ca tab „Cum conduce orașul” în popup-ul 229: opt slidere native peste cheile reale 092 (`speed_delta_urban`, `desired_acceleration`, `comfort_deceleration`, `following_time_headway`, `following_min_gap`, `red_stop_probability`, `stop_full_probability`, `green_start_delay`), cu text simplu principal, valoare secundară, capete în cuvinte și `aria-valuetext`. Conversiile sunt exacte și versionate (`230-style-map-v1`): km/h ↔ m/s prin 3,6 și % ↔ probabilitate prin 100, iar domeniile UI coincid cu `min`/`max` din catalog; cheile din afara mapei rămân vizibile, dezactivate și explicate, cu badge `R`. „Aplică” derivează numai diferențele față de `baseVersionId` cu `reason = MANUAL_TUNING 230-style-map-v1`, valori SI înainte/după, și le publică prin bariera 205 (epoch +1, segment închis cu `PROFILE_CHANGE`, joburi 103 anulate) și activarea 110 la tick comun pentru taxiuri și civili. 205 nu are motiv propriu de reglaj manual: sesiunea folosește motivul `NEW_PROFILE`, singurul pe care 110 îl publică cu originea `MANUAL_TUNING`, la fel ca 114; vocabularul 205 nu este extins. Versiunea nu inventează observații, încredere sau segmente: `sourceSegmentIds` conține doar `manual:<versionId>`, valoarea apare `MANUAL_TUNING` cu dovezi istorice separate, iar aplicarea nu creează job 103 sau progres. Un head schimbat între deschidere și aplicare produce `STALE_BASE` și Aplică blocat; „Reîncarcă baza” adoptă explicit noul head fără a contopi propunerea. Restaurarea listei mărginită la 8 versiuni cere două confirmări și rulează prin 114, publicând o activare nouă fără să editeze versiuni; LEARNING poate modifica ulterior aceleași chei. Draftul este legat de sesiunea activă (`sessionId`/`worldEpoch`/`playerId`/`profileId`), deci Haos nu atinge Academia, iar schimbarea sesiunii îl invalidează. Mișcarea sliderului scrie doar citirea locală, plafonat la 10 Hz, iar un cadru identic nu scrie nimic; o aplicare scrie o singură versiune, iar reload-ul recitește head-ul imuabil. Raportul determinist, testele și playtestul 1280×720 sunt în dovezi.

## HUD și feedback

HUD implicit: viteză, rută/minimap, mod de control cu text/simbol și următorul obiectiv. SessionKind este lizibil. ID-ul mașinii, versiunea profilului, parametrii și explicațiile complete sunt disponibile în detalii. Panourile de analiză nu sunt obligatorii pentru condus liber sau provocări. Notificările sunt scurte, deduplicate și plafonate; incidentul sau publicarea profilului are sunet/efect cu alternativă vizuală și volum reglabil.

073 implementează HUD-ul de condus ca adaptor DOM peste read-model-urile reale: viteza fizică 005, taxiul și profilul 057, modul acceptat 066/067, etapa 061 și ETA/progresul 064. Modul apare simultan prin text și simbol (`A`/„Conduce AI-ul”, `M`/„Conduci · învățare oprită”, `L`/„Conduci · orașul învață”), iar culoarea doar întărește eticheta. Rândurile implicite sunt viteză, mod, taxi (slotul flotei), etapă, obiectiv, rută, ETA, progres și serviciu; ID-ul taxiului, clasa, ID-ul/versiunea profilului, ID-ul cursei, intervalul ETA, distanța și motivul ETA stau într-un `details` închis. Viteza folosește exclusiv `km/h`, duratele au un singur format, iar ETA indisponibil sau lipsa cursei sunt stări explicite, niciodată `0 s` sau „Cursă încheiată”. Scrierile sunt plafonate la 10 Hz, un cadru identic nu scrie text, iar schimbarea modului/taxiului/etapei nu așteaptă plafonul. Contractul complet, accesibilitatea și dovezile sunt în [hud.md](hud.md).

074 implementează minimapul ca strat 2D separat, fără o a doua cameră sau o randare completă a orașului: drumurile și intersecțiile reale 032/033 sunt proiectate o singură dată nord-sus (`+Z` în sus, o singură scară din `map.bounds`), iar ruta curentă 041, taxiul și markerii de ridicare/predare se redesenează plafonat la 10 Hz, independent de tick. Ruta este exact `routeLaneIds` certificat de 064, cu mișcările reale de intersecție; o rută stale, lipsă sau invalidă este `NO_ROUTE`, fără fallback la traseul cursei. Poziția taxiului este citirea reală, nu un marker lipit de rută; lipsa poziției, lipsa cursei și cursa altui taxi sunt stări text explicite. Canvasurile sunt ascunse de cititoarele de ecran, iar descrierea „Minimapă nord-sus” include harta, taxiul, poziția, progresul, ETA, motivul și zonele. Contractul, transformarea, limitele și dovezile sunt în [minimap.md](minimap.md). Montarea live 281 adaugă markerii 076 și incidentele 065 peste aceeași cutie de hartă; un click pe marker mută doar camera, iar plafonul de 10 Hz este pe ceas de perete, nu pe tick. Dovezile sunt în [Evidence/281-minimap-hud](Evidence/281-minimap-hud/README.md).

075 implementează lista flotei ca adaptor DOM peste read-model-urile reale: toate taxiurile 057 cu slot semantic, starea serviciului, etapa 061, ETA 064 și clasa/profilul aplicat. Filtrele `ALL`/`BUSY`/`FREE`/`BLOCKED` nu ascund niciodată taxiul urmărit și păstrează mereu primul taxi blocat; sortarea `SLOT`/`STATE`/`ETA` rulează după apartenență, deci nu duplică și nu elimină rânduri. Fiecare `vehicleId` are un singur element de rând, refolosit la filtrare, sortare și redeschidere; scrierile sunt plafonate la 10 Hz, iar schimbarea taxiului urmărit, a filtrului, a sortării sau a blocajului ocolește plafonul. Un click emite doar intenția de selecție `FLEET` către 068, fără să mute vehiculul sau să preia controlul. Contractul, accesibilitatea și dovezile sunt în [fleet-panel.md](fleet-panel.md).

[Notificările 079](learning-notifications.md) afișează analiza în curs, rezultatul, dovezile lipsă și eroarea ca rânduri scurte, legate de segment și job prin text și `data-*`, cu simbol pentru fiecare stare și maximum trei rânduri deduplicate. Un rezultat `composed` rămâne „Candidat validat, nepublicat”, erorile nu devin publicare, iar un rezultat târziu este `STALE`; sunetul are mereu alternativă vizuală și este opțional.

Instrucțiunile LEARNING arată progres concret, de exemplu „2 din 3 opriri observate”, fără a garanta estimarea din număr dacă dovezile sunt ambigue. „Vezi un exemplu” păstrează contractul milestone-ului 204. Reviews pot include replici scurte amuzante determinate de evenimente reale, fără pop-up care oprește mașina și fără repetarea aceleiași replici la fiecare cursă.

[Accesibilitatea HUD și a panourilor 083](ui-accessibility.md) completează regula de focus: HUD-ul, minimapa, markerii și notificările rămân suprafețe read-only care nu blochează tastele de condus, iar panourile flotei/profilului/istoricului/tabloului se suspendă în MANUAL/LEARNING și rămân live în observare AUTO. Setările și remaparea sunt meniuri modale, cu Escape prin portul injectat. Fiecare buton are `type="button"`, fiecare control interactiv are contur `:focus-visible` de 3 px, iar contrastul textului, avertismentului, erorii, selecției și focusului este măsurat WCAG AA în `Docs/Evidence/083-ui-accessibility`.

[Layout-ul responsive 084](responsive-layout.md) păstrează aceleași ancore la 1280×720 și 1920×1080, plus la zoom 150% (~853×480 efectiv): HUD redus dar cu font de minimum 0.75rem, minimapă redusă, listă de 30 de taxiuri cu scroll intern în coloana din stânga sub HUD și profil/tablou/setări într-un modal central cu `max-height: min(90vh, …)`, antet lipicios și text care se rupe. Viteza, butoanele de mod, statusul minimap-ului și controalele de pauză/recuperare nu sunt niciodată acoperite sau ascunse; contractul, fixture-ul măsurabil și raportul determinist sunt în [responsive-layout.md](responsive-layout.md).

## Cameră first-person confirmată

V1 oferă camera din spate și first-person din poziția șoferului; C comută și preferința se salvează. First-person nu este echivalentă doar cu o cameră pe capotă. Poziția/FOV evită caroseria în câmpul vizual și clippingul la viraje/impact; dacă nu există interior complet, reprezentarea rămâne simplă. Nu presupune personaj controlabil sau mers pe jos. Mouse-ul poate privi în jur cu limită și recenter; inputul este capturat doar după acțiune explicită, iar Escape eliberează capturarea. Sliderele de mișcare și FOV permit confort fără head-bob impus. Camera nu schimbă autoritatea sau regulile și nu limitează preluarea altor mașini.

## Acoperire și verificare

017 implementează cele două camere, 025 filtrarea configurabilă, 073 HUD simplu, 079 feedbackul, 081 preferințele. 229 livrează popup-ul de control (slidere, preseturi, draft/aplică/anulează/reset, pauză 070, publicare la tick și dovezi în [Evidence/229-control-sliders](Evidence/229-control-sliders/README.md)), iar [230](Evidence/230-style-sliders/README.md) livrează tabul de stil (opt slidere 092, versiune MANUAL_TUNING cu before/after, barieră 205, activare 110, restore 114, izolare Academia/Haos și dovezi proprii). 235 verifică întregul flux: draft/anulare, profil depășit, analiză în curs, extreme de slider, focus, remapare, 1280×720, tastatură, cameră la impact și reload. Playtestul verifică dacă jucătorul înțelege ce schimbă fiecare tab fără să citească numele tehnice.

[Setările 081](game-settings.md) materializează preferințele de dispozitiv: unitățile de afișare km/h↔mph și m↔ft convertesc exclusiv pentru prezentare, camera CHASE/FIRST_PERSON și cele șapte slidere de confort rămân în `ControlPreferences`, iar grafica folosește `QualityPreferences`. Salvarea schimbă numai secțiunile editate, păstrează bindingurile, jucătorul și scenariul și incrementează revizia de control o singură dată când se schimbă confortul. Resetul propune valorile reale după confirmare, iar secțiunea audio este explicit `Indisponibil · 148`, fără volum sau mut inventat. Editorul de stil rămâne separat, iar panoul nu atinge profilul învățat, AI-ul sau stilul flotei.

## Verificarea integrată V1 (PBI 235) — HUD, cameră first-person și slidere

Consumatorii popup-ului de reglaje sunt verificați împreună de `npm run qa:fun`, care reexecută 229,
230, 084, 083 și citește dovezile de browser ale 153. Contractele de confort trec; accesibilitatea la
1280×720 are însă findings reale, raportate mai jos, pentru că PBI 235 nu are voie să modifice `src/`.

**Controlul (229): 53/53 verificări.** Șapte câmpuri (`steeringSensitivity`, `returnRate`,
`speedAttenuation`, `throttleRamp`, `brakeRamp`, `cameraMotion`, `fov`), trei preseturi
(`ACCESSIBLE`, `BALANCED`, `DIRECT`), scriere la 10 Hz, pauză 070 respectată și camera
`FIRST_PERSON`. Extremele sunt exercitate pe **două clase** (sedan și compact), iar mașina, frânarea,
aderența și stilul AI rămân neschimbate. La 1280×720 panoul încape, derulează și păstrează patru
rânduri vizibile; contrastul minim al perechilor de text este 11,13:1 față de pragul de 4,5:1.

**Stilul (230): 70/70 verificări.** Cele opt slidere 092 fac round-trip prin catalog, versiunea
MANUAL_TUNING păstrează before/after, draftul este invalidat la schimbarea sesiunii, iar un publish
stale este refuzat fără scriere. Versiunile Academie și Haos rămân separate, iar panoul nu adaugă
listeners globali și nici scrieri pe frame.

**Layout și accesibilitate.** 084 acoperă 42 de verificări de layout responsive, iar 083 acoperă 53 de
verificări de contrast, focus, ordine de tab și Escape. Ambele trec.

**Findings reale de accesibilitate (153).** Capturile comise de 153 (Chromium 156, componentele reale
din `src/ui`) au 308 verificări, 300 trecute și 5 eșecuri de contract: D4 — cel mai mic text din panoul
camerei are 11,52 px (prag 12 px); D5 și D7 — pop-up-ul KPI are text de 11 px la 1280×720 și la
1920×1080; D6 și D8 — patru etichete „fără review-uri” depășesc caseta graficului. Cele trei findings
de stres (D1–D3) apar la zoom 200% pe 640×360, unde lista flotei și notificările ies din viewport.
PBI 235 nu a recapturat aceste măsurători (worktree-ul nu are Playwright) și nu a modificat `src/`;
defectele sunt raportate cu captură și pași de reproducere în [Evidence/153-ui-qa](Evidence/153-ui-qa/README.md).

**Verificare scurtă în browser.** `npm run qa:fun -- --browser` construiește bundle-ul de producție,
îl servește local și îl randează în Chromium headless la 1280×720. Captura
[Evidence/235-fun-qa/browser-1280x720.png](Evidence/235-fun-qa/browser-1280x720.png) (20 149 B)
dovedește pornirea și linia WEBGL2; poarta de start nu a fost apăsată, deci inputul, focusul, senzația
de condus și lizibilitatea textului rămân `NOT_RUN`. Confortul subiectiv cere playtest uman, care nu a
fost executat.

## Suprafa?a live 279

Setarile montate �n joc unesc 081, 080 ?i 230 �ntr-un singur dialog cu taburi. Cele ?apte slidere de
control ?i cele opt de stil se aplica ?i se salveaza fara sa atinga profilul �nva?at; numai �Aplica�
din stil publica o versiune `MANUAL_TUNING` prin bariera 205 ?i activarea 110. Unita?ile ?i camera
schimba doar prezentarea, iar resetarea cere confirmare ?i pastreaza bindingurile. Focusul, Tab,
Escape ?i contrastul urmeaza 083. Dovezile sunt �n
[Evidence/279-live-settings](Evidence/279-live-settings/README.md).

## Camera first-person live (PBI 280)

`C` comută în joc între camera din spate 194 și camera 017 din poziția șoferului numai cât timp
jucătorul conduce; ieșirea revine la urmărirea personajului, iar reintrarea și schimbarea mașinii
reiau FIRST_PERSON. Ancora este calibrată din geometria sedan/compact, FOV-ul sliderului 009 este
aplicat exact la repaus (60/75/100° măsurate), iar la viteză rămâne extensia existentă a contractului
017. Caroseria mașinii conduse este ascunsă (15 meshuri → 0) și `minZ` coboară la 0,05 m; V3 nu are
încă interior modelat. Comutarea nu atinge autoritatea, poziția, viteza sau segmentul 069, iar
preferința se salvează în 009 și supraviețuiește reload-ului. Dovezile deterministe și cele două
backenduri reale sunt în [Evidence/280-first-person-camera](Evidence/280-first-person-camera/README.md).
