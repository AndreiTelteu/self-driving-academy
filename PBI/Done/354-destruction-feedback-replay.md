---
id: "354"
title: "Feedback de distrugere: audio, fragmente, HUD și replay"
status: "Done"
phase: "F"
release: "V1"
priority: "P2"
module: "Haos și conținut"
depends_on: ["311", "340", "353"]
owner: "orchestrator"
started_at: "2026-12-19T23:52:33.155Z"
completed_at: "2026-12-20T00:22:03.302Z"
---

# 354 Feedback de distrugere: audio, fragmente, HUD și replay

## Obiectiv

Distrugerea are feedback vizual/audio procedural corelat cu materialul, fragmente cosmetice și replay care nu rulează simularea.

## Starea actuală și ce lipsește

- Implementează playback-ul procedural pe materiale, intensitatea, vocea și comportamentul înainte de gesture.
- Implementează fragmente cosmetice, shock ring, feedback HUD fără promisiuni XP și pool-uri mărginite.
- Implementează replay-ul din chunk-ul înregistrat, cu zero simulare/fizică/learning și reacții la evenimente absente.

## Context și plan

- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- [Docs/ARCHITECTURE.md](../../Docs/ARCHITECTURE.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 311 — Adaptor live pentru regulile de trafic și observația jucătorului; trebuie să fie Done înainte de începere.
- 340 — Checkpoint-uri coerente, capture/restore și autosave la tick; trebuie să fie Done înainte de începere.
- 353 — Decor destructibil și zone de joacă: fizică, stări și evenimente; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Calitatea low reduce doar fragmentele, niciodată obiectele, evenimentele sau obstacolele.
- [x] Audio-ul și feedback-ul vizual nu depind unul de altul; lipsa gesture-ului nu ascunde impactul.
- [x] Replay-ul reproduce doar `DESTRUCTIBLE_BROKEN`/`WORLD_RESET` în ordine și nu modifică starea jocului.
- [x] Pool-urile și vocile rămân în limite; evenimentele duplicate nu produc reacții duplicate.

## Verificare

- `npm test -- destruction-feedback`
- `node tools/verify.mjs`
- probe browser audio/replay

## Dovezi de finalizare

Rezultat implementare: Am implementat controller-ul pur determinist de feedback și replay în `src/sim/destruction-feedback.js` peste evenimentele/datelor reale PBI 353: ratele procedurale pe cele șase materiale (WOOD 0.82/0.70, PLASTIC 1.25, METAL 1.05/0.60, GLASS 1.45), intensitatea normalizată `min(1, impulse / breakImpulseNs)` cu prag `light < 0.85`, starea `AWAITING_GESTURE` cu `SHOCK_RING` și text explicit de efect vizual înainte de gesture, apoi playback procedural după unlock, cu feedback vizual independent de audio și audio independent de vizual. Am extins `src/fx/sound.js` cu buffere procedurale WOOD/PLASTIC/METAL/GLASS și playback mărginit de 4 voci de impact (14 voci totale, 8 buffere) pe singurul `AudioContext` existent, cu unlock la gest real, fără fișiere audio. Pool-urile cosmetice prealocate în `src/world/destruction-fx.js` (două `InstancedMesh` ascunse până la eveniment, fără alocări per cadru) acoperă fragmente (cap 192, viață 120 tick-uri, drop counter, LOW 1 vs HIGH 3 doar vizual, `blocksTraffic:false`/`producesScore:false`/`createsCollisions:false`) și shock rings (32), fără fizică/coliziuni/scor; obiectele/evenimentele/obstacolele rămân identice între calități. HUD-ul `src/ui/destruction-hud.js` este un singur `role="status"` ascuns până la primul eveniment, fără listener-e, cu text de efect vizual/material fără promisiuni de XP pierdut sau pedepse și fără dependență de audio. Replay-ul citește doar chunk-ul sigilat PBI 353, reproduce exclusiv `DESTRUCTIBLE_BROKEN`/`WORLD_RESET` în ordine, suprimă duplicatele, resetează la `WORLD_RESET`, nu produce reacție pentru evenimente absente și nu apelează simulare/fizică/politică/award/learning și nu modifică starea live; chunk-urile neacceptate/tampered sunt refuzate fail-closed. `src/main.js` abonează controller-ul la event bus-ul real pe bucla fixă 120 Hz, resetează prezentarea la schimbarea generației decor și expune `sim.destructionFeedback`/`sim.destructionReplay` sub `?test`. Am adăugat 9 teste deterministe și proba browser `tools/probe-destruction-feedback.mjs`.

Verificări executate și rezultat: `npm test -- destruction-feedback` → PASS 9/9; `npm test` → PASS 1128/1128 pe starea integrată; `node tools/verify.mjs` → PASS (10 pack-uri, 128 module, fără globals implicite, referințe assets valide); `npm run docs:map` → PASS (128 module în `Docs/CODE_MAP.md`); `npm run test:smoke` → PASS (primul cadru atins, `artifacts/smoke.png`); `node tools/probe-destruction-feedback.mjs` → PASS (pre-gesture `AWAITING_GESTURE`/`SHOCK_RING`/HUD vizibil/3 fragmente/1 ring/zero audio; HIGH 3 vs LOW 1 cu obiecte/evenimente/obstacole neschimbate, duplicate `DUPLICATE`, toate cele șase rate; unlock real CDP cu context `running`, 4 voci `PLAYBACK`, a 5-a `VOICE_LIMIT`, 4 buffere; replay doar `DESTRUCTIBLE_BROKEN`/`WORLD_RESET` în ordine, zero artefacte, live neschimbat, absent `null`, zero console errors); probe browser secvențial pe starea integrată → PASS: `probe-destructible`, `probe-v2-contexts`, `probe-persistence-ui`; celelalte probe existente au trecut pe ramura PBI.

Fișiere și documente actualizate: `src/sim/destruction-feedback.js`, `src/world/destruction-fx.js`, `src/ui/destruction-hud.js`, `tests/destruction-feedback.test.mjs`, `tools/probe-destruction-feedback.mjs` (noi); `src/fx/sound.js`, `src/main.js`, `src/ui/styles.css`, `Docs/MISSIONS.md`, `Docs/PERSISTENCE.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md` (regenerat cu `npm run docs:map`).

Limitări sau follow-up: Producătorii live automați de impacturi din fizica/incidentele controller-ului de condus/flotă care apelează `applyImpact` rămân planificați; impacturile sunt conduse prin calea reală runtime/bus. Sunt randate doar fragmentele cosmetice și shock rings; corpurile decorului păstrează reprezentarea existentă. Replay-ul este proiector/handle read-only fără UI de slot/controle de playback în savefile. Verificarea audio acoperă bufferele/vocile/contextul procedural și programarea în Chrome headless; nu există aserțiune subiectivă de waveform/ascultare.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-19: Claim → In Progress; implementat și verificat în worktree `pbi-354` (commit `aad02ace`); integrat în main, verificat pe starea integrată, `finish` → Done.
