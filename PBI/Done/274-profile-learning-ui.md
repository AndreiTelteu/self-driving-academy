---
id: "274"
title: "Interfața de learning și profil: notificări, explicații, istoric și restore"
status: "Done"
release: "V1"
module: "Interfață"
depends_on: ["273"]
performance_checks: ["ui","frame"]
owner: "loop-pbi/deepseek-274"
started_at: "2026-11-28T15:42:12.343Z"
completed_at: "2026-11-28T16:59:11.779Z"
---

# 274 Interfața de learning și profil: notificări, explicații, istoric și restore

## Obiectiv

Jucătorul vede starea analizei, delta justificat, dovezile, valorile neobservate, istoricul versiunilor și poate restaura/importa un profil.

## Starea actuală și ce lipsește

- Nu există notificări live pentru analiză, candidat, publicare, lipsă dovezi sau eroare.
- Nu există panoul profilului cu cele 80 de chei, `null` vs zero și chei R rezervate.
- Nu există istoric de versiuni, comparație părinte→copil și restore cu confirmare.
- Nu există import/export de profil în UI și nici verificarea unei versiuni incompatibile.
- Nu există explicația „ce s-a schimbat și de ce” din dovezile reale.
- Nu există reguli de focus, 10 Hz, fără listeners globali și fără citiri când panoul este închis.

## Context și plan

- [Interfață, cameră și control](../../Docs/08-interfata-camera-si-control.md)
- [Învățarea stilului](../../Docs/10-invatarea-stilului.md)
- [Notificările de analiză](../../Docs/learning-notifications.md)
- [Explicația modificărilor](../../Docs/learning-explanation.md)
- [Panoul profilului](../../Docs/profile-panel.md)
- [Istoricul profilului](../../Docs/profile-history.md)
- [Restaurarea și importul](../../Docs/profile-restore.md)
- [Legarea UI la profiluri](../../Docs/profile-ui-binding.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Refolosește contractele existente; nu crea un al doilea model de simulare, ledger sau store.

## Dependențe

- 273 trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Notificările disting analiza, candidatul nepublicat, publicarea, lipsa dovezilor și eroarea; nu apar ca publicare falsă.
- [x] Panoul profilului afișează toate cheile, `Neobservat` pentru `null`, zero real pentru zero și cheile R rezervate.
- [x] Istoricul afișează versiunile imuabile și delta părinte→copil; restaurarea cere confirmare.
- [x] Importul validează fișierul și nu scrie nimic înainte de confirmare; un import invalid nu schimbă profilul.
- [x] Explicația leagă fiecare delta de episoade, contexte, calitate și încredere.
- [x] Panourile respectă accesibilitatea, pauza și costul UI.

## Verificare

- Teste de proiecție pentru `null`/zero/R, istoric, restore și import invalid.
- Probă în browser: LEARNING, notificare, profil, istoric, restore.
- Verifică focusul, Escape, Tab și citirile când panoul este închis.

## Dovezi de finalizare

Rezultat implementare: `src/app/live-learning-feedback.ts` (`274-live-learning-feedback-v1`) reconstruiește jobul 103 din read model-ul real 273/272/093 și îl trece prin compunerile 079/104: `ANALYZING` numai pentru un segment pending, `RESULT`/„Candidat validat, nepublicat” pentru o compunere, `INSUFFICIENT_EVIDENCE` cu observațiile lipsă reale, `ERROR` pentru eșec și `PUBLISHED` numai dintr-o comandă 110 `LEARNED` aplicată. `src/app/live-profile-import.ts` (`274-live-profile-import-v1`) validează fișierul prin schema publicabilă, catalogul 092, identitatea profilului/motorului și poarta 102 fără nicio scriere; confirmarea cheamă 114. `src/ui/live-learning-profile.ts` (`274-live-learning-profile-ui-v1`) montează un singur dialog cu 077/078/104, import cu preview și confirmare, focus/Tab/Escape, citiri numai când este deschis și scrieri la 10 Hz. Shell-ul are butonul `Profil`; `main.ts` leagă store-ul 109, activarea 110, bariera 205 și pipeline-ul 273. 205 a primit `adoptBase`, astfel încât după o activare învățată restaurarea unei versiuni vechi nu mai este confundată cu un no-op.

Verificări executate și rezultat: `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm run build`, `npm run check:architecture` (497 fișiere), `npm run composition:report -- --check`, `npm run docs:check -- --check`, `npm run learning:profile -- --check` — PASS. Teste țintă 28/28. `npm test` integrat: 3.861 teste, 3.847 pass, 0 fail, 14 skip-uri istorice. Raport 44/44, 5 scenarii: 80 rânduri de profil; live Academy 24 observate/0 neobservate/56 rezervate; proiecția sparse 109 dovedește `null`→`UNOBSERVED`/„Neobservat”, `brake_reaction_delay = 0`→`OBSERVED`/`0 s` și cele 56 chei R→`RESERVED`/`null`; 2 versiuni imuabile, 1 delta părinte→copil; primul click de restore nu emite nimic, al doilea confirmă și versiunea devine activă; import invalid `REJECTED`, 2 versiuni înainte și după; preview valid nu scrie până la confirmare; `ANALYZING`→`RESULT` nepublicat→`PUBLISHED` numai după 110 aplicat; `INSUFFICIENT_EVIDENCE` și `ERROR` cu 0 versiuni. Browser probe 22/22 PASS, Chrome 157: notificări, panou cu 80 rânduri, istoric, restore confirmat și import invalid neschimbat; capturi în `Docs/Evidence/274-live-learning-profile/screenshots/`.

Fișiere și documente actualizate: `src/app/live-learning-feedback.ts`, `src/app/live-profile-import.ts`, `src/ui/live-learning-profile.ts`, `src/app/learning-epoch.ts`, `src/app/live-learning.ts`, `src/app/profile-ui-binding.ts`, `src/app/index.ts`, `src/ui/game-shell-host.ts`, `src/ui/index.ts`, `src/main.ts`, tests app/UI/browser, `scripts/run-live-learning-profile-report.mjs`, `scripts/run-live-learning-profile-probe.mjs`, `package.json`, `Docs/08`, `Docs/10`, `Docs/31`, `Docs/learning-notifications.md`, `Docs/learning-explanation.md`, `Docs/live-learning.md`, `Docs/profile-panel.md`, `Docs/profile-history.md`, `Docs/profile-restore.md`, `Docs/Evidence/274-live-learning-profile/`.

Limitări sau follow-up: Proba de browser este un fixture determinist Chromium peste modulele reale, nu o sesiune live condusă cu tastatura. Baza live Academy conține toate cele 80 de chei, deci numărul live de chei neobservate este 0; `UNOBSERVED` este dovedit pe o proiecție 109 sparse reală. Persistența 278, setările 279 și gate-ul 287 rămân separate. Node local 24.19.0.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și completed_at completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `PBI/Validate-Board.ps1 -RequireDone '274'`.

## Istoric

- 2026-11-26: Creat în To Do la resetarea boardului; înlocuiește munca rămasă din generația 001–258.
- 2026-11-28: Implementat de `loop-pbi/deepseek-274`; integrat, verificat și mutat în Done.
