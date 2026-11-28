# 274 — Interfața live de learning și profil

Dovezile PBI 274 pentru dialogul `Profil`, notificările 079, explicația 104, istoricul 078 și importul
validat. Toate modulele rulează peste read model-urile reale 109/110/205/272/273; nu există un al
doilea store, ledger sau pipeline.

## Fișiere de dovezi

- [report.json](report.json) — transcript determinist: 44/44 verificări, 5 scenarii.
- [report.md](report.md) — tabelul verificărilor.
- [browser.json](browser.json) — proba Chromium: 22/22 verificări.
- [browser.md](browser.md) — rezumatul probei de browser.
- [screenshots/profile-dialog.png](screenshots/profile-dialog.png) — dialogul cu profil, explicație, istoric și import.
- [screenshots/notifications.png](screenshots/notifications.png) — notificările live.

## Comenzi

```powershell
npm run learning:profile
npm run learning:profile -- --check
$env:PLAYWRIGHT_MODULE='C:/Users/aandr/Sites/exim-pilot/web/node_modules/playwright'
npm run learning:profile:probe
```

## Numere reale

| Fapt | Valoare |
| --- | --- |
| Verificări deterministe | 44/44 |
| Scenarii deterministe | 5 |
| Verificări browser | 22/22 |
| Notificări live | `ANALYZING`, `RESULT`, `PUBLISHED` |
| Chei de profil | 80 (24 observate, 0 neobservate, 56 rezervate în fixture-ul Academy; proiecția `null` este verificată separat) |
| Versiuni în istoric | 2 (bază + copil) |
| Restaurare | primul clic cere, al doilea confirmă; rezultat `PENDING`, apoi baza imuabilă devine activă |
| Import invalid | `REJECTED`, 2 versiuni înainte și după |
| Citiri când dialogul este închis | 0 |

## Ce este verificat

- `RESULT` este „Candidat validat, nepublicat”; `PUBLISHED` apare numai după comanda 110 `LEARNED`
  aplicată, cu `publicationVersionId` real.
- `INSUFFICIENT_EVIDENCE` are observații lipsă concrete și `versionId: null`; `ERROR` nu devine
  publicare; niciun rezultat nu inventează o versiune.
- Fiecare schimbare din explicație are episoade efective, contexte, calitate și încredere reale.
- Panoul afișează 80 de chei; `null` este `Neobservat`, zero real rămâne `0`, cheile R rămân
  `RESERVED`/`null`.
- Istoricul afișează versiunile imuabile și delta; restaurarea are confirmare în doi pași.
- Previzualizarea importului nu scrie; un fișier invalid lasă profilul și istoricul neschimbate.
- Focusul intră în dialog, Tab rămâne în interior, Escape închide prin suprafața 070, nu există
  listeneri globali, iar dialogul închis nu citește nimic.

## Limitări

- Proba de browser este un fixture determinist în Chromium peste modulele reale, nu o sesiune live
  condusă cu tastatura și nu o măsurătoare FPS/GPU/hardware.
- Persistența durabilă (278), setările (279) și QA final (287) rămân în afara acestui PBI.
- În profilul Academy de bază toate cele 80 de chei au valori; starea `UNOBSERVED` este dovedită pe
  proiecția deterministă cu un record 109 incomplet, nu pretinsă în fixture-ul live.
