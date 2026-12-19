---
id: "344"
title: "UI pentru salvare/încărcare/export/import profil și confirmare"
status: "Done"
phase: "E"
release: "V1"
priority: "P2"
module: "Interfață"
depends_on: ["336", "337", "338", "340", "342", "343"]
owner: "orchestrator"
started_at: "2026-12-19T19:04:54.521Z"
completed_at: "2026-12-19T23:45:40.862Z"
---

# 344 UI pentru salvare/încărcare/export/import profil și confirmare

## Obiectiv

Jucătorul are dialoguri accesibile pentru save/load/export/import savefile și profil, cu progres, preview, cancel și confirmare reală.

## Starea actuală și ce lipsește

- Montează acțiunile native pentru salvare, încărcare, export și import în shell-ul existent, fără a dubla butoanele.
- Afișează sumarul preview-ului, progresul, cancel și erorile reale din tranzacție.
- Respectă focus trap, Escape, zero listener-e globale și refresh doar cu panoul deschis.

## Context și plan

- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- [Docs/PROFILES.md](../../Docs/PROFILES.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 336 — Fundația de panouri accesibile și dialoguri read-only; trebuie să fie Done înainte de începere.
- 337 — Repository IndexedDB: store-uri, rol unic de scriere și tranzacții; trebuie să fie Done înainte de începere.
- 338 — Persistența profilului și activării în aceeași tranzacție; trebuie să fie Done înainte de începere.
- 340 — Checkpoint-uri coerente, capture/restore și autosave la tick; trebuie să fie Done înainte de începere.
- 342 — Formatul `.sdasave`: envelope, checksum, export, preview și import atomic; trebuie să fie Done înainte de începere.
- 343 — Export/import de profil de condus cu activare explicită; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] UI-ul nu raportează „salvat” înainte de commit-ul durabil și fără tick-uri nesalvate.
- [x] Confirmarea importului este explicită și se aplică exact preview-ului afișat.
- [x] Erorile sunt afișate cu cod/motiv real și nu ascund un eșec de salvare.
- [x] Toate dialogurile sunt accesibile și nu blochează tastele de condus când sunt închise.

## Verificare

- `npm test -- persistence-ui`
- `node tools/verify.mjs`
- probe browser export/import/focus

## Dovezi de finalizare

Rezultat implementare: Am implementat dialogurile accesibile de persistență în `src/ui/persistence-panel.js` (calea reală a planificatului `save-panel.js`): proiecții pure și servicii UI pentru savefile și profil peste contractele reale PBI 342/343. Am montat patru rânduri native în meniul de pauză Pit Lane (Save game to file, Load game from file, Export profile, Import profile), fără butoane duplicate în bara de triggeri și fără hotkey-uri noi; `src/main.js` compune serviciul real de savefile și serviciul real de profile-transfer peste rândurile durabile `createProfilePersistence` și un host real de barieră PBI 296 peste porturile live de activare/segmente/fizică/job-uri, expunând `sim.persistenceUi` și `sim.profileTransfer` sub `?test`. Statusul durabil afișează `SAVED` doar când `claimsCompletedSave === true` și `unsavedTicks === 0`, cu cod/mesaj/tick reale la eșec; exportul afișează pașii reali `CAPTURE`/`ASSEMBLE`/`CHECKSUM`/`READY`, fracția, Cancel cooperativ și textul „File ready for download” cu mențiunea explicită că browserul nu poate confirma scrierea pe disc (`claimsBrowserWrite: false`). Load dialog-ul afișează sumarul real al preview-ului cu `previewId` exact și cere o a doua confirmare explicită de înlocuire, distinctă de o penalizare XP; un preview stale sau alt fișier este refuzat `PREVIEW_STALE` fără nicio scriere în DB/lume. Importul de profil cere confirmare explicită, arată `activated: false`/`activation: null` și nu modifică progresul/setările/economia; activarea este o acțiune separată confirmată, prin host-ul real de barieră, cu `PENDING`/`TICK_NOT_REACHED` apoi `COMMITTED` la granița de tick cu pointer/epoch persistate, `physicalStateUnchanged: true`, `progressionCalls: 0` și poziții de vehicule neschimbate. Toate erorile reale (save durabil, export/import, staging/cancel, store/preview profil, refuzuri de barieră) sunt randate cu cod/motiv/stage în regiuni `role="alert"`/status; dialogurile sunt native `type="button"`/`role="dialog"`/`aria-modal`/etichetate/descrise, cu focus trap prin host, Escape prin portul pause-focus, restaurare focus, zero listener-e globale, zero citiri/randări închis (`SKIPPED_CLOSED`), refresh ≤10 Hz doar deschis și tastele de condus funcționale când sunt închise. Am adăugat 11 teste deterministe și proba browser `tools/probe-persistence-ui.mjs`.

Verificări executate și rezultat: `npm test -- persistence-ui` → PASS 11/11; `npm test` → PASS 1103/1103 pe starea integrată; `node tools/verify.mjs` → PASS (10 pack-uri, 124 module, fără globals implicite, referințe assets valide); `npm run docs:map` → PASS (124 module în `Docs/CODE_MAP.md`); `npm run test:smoke` → PASS (primul cadru atins, `artifacts/smoke.png`); `node tools/probe-persistence-ui.mjs` → PASS (`failures: []`, `consoleErrors: []`, export/import/focus/activate); probe browser secvențial pe starea integrată → PASS: `probe-savefile`, `probe-checkpoints`, `probe-v2-contexts`, `probe-kpi-city-ui`, `probe-fleet-ui`, `probe-company-panel`, `probe-missions-ui`, `probe-panel-foundation`, `probe-settings`, `probe-learning-ui`, `probe-fleet-actors`, `probe-passenger`, `probe-campaign`, `probe-live-rides`, `probe-taxi-autopilot`, `probe-traffic-adapter`.

Fișiere și documente actualizate: `src/ui/persistence-panel.js`, `tests/persistence-ui.test.mjs`, `tools/probe-persistence-ui.mjs` (noi); `src/main.js`, `src/ui/hud.js`, `src/ui/styles.css`, `Docs/PERSISTENCE.md`, `Docs/PROFILES.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md` (regenerat cu `npm run docs:map`).

Limitări sau follow-up: Transferul live de profil folosește rânduri durabile reale `profilePersistence` alimentate/mirrorate non-distructiv din versiunile live reale, plus un host real de barieră PBI 296 peste porturile live de activare/segmente/fizică/job-uri; bariera/epoch-ul în memorie din panoul learning PBI 346 rămâne separată până la reload, iar ID-urile de profil străine necesită un host-pinned barrier. Refresh-ul serviciilor panou/HUD existente PBI 342 și rehidratarea fizică completă a lumii după importul savefile necesită în continuare reload-ul programat; UI-ul de curățare retention rămâne planificat. Exportul brut de telemetrie de profil rămâne disponibil doar prin opt-in-ul explicit al builder-ului pur; exporturile repository/UI sunt reference-only implicit. Catalogul runtime V2 de profiluri rămâne planificat.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-19: Claim → In Progress; implementat și verificat în worktree `pbi-344` (commit `669bd744`); integrat în main (conflicte ARCHITECTURE/PERSISTENCE/PROFILES/ROADMAP/main.js combinate cu PBI 352/355/356), verificat pe starea integrată, `finish` → Done.
