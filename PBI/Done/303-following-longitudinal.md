---
id: "303"
title: "Cruise targets, following policy și control longitudinal"
status: "Done"
phase: "B"
release: "V1"
priority: "P1"
module: "Autonomie și trafic"
depends_on: ["293", "296", "301", "302"]
owner: "orchestrator"
started_at: "2026-12-17T19:56:35.809Z"
completed_at: "2026-12-17T20:11:32.651Z"
---

# 303 Cruise targets, following policy și control longitudinal

## Obiectiv

Politica de urmărire transformă țintele de viteză și gap-urile în accelerație/decizii de frânare la 120 Hz, folosind parametrii profilului activ.

## Starea actuală și ce lipsește

- Implementează țintele de croazieră urbane/rezidențiale, viteza preferată, gap-ul de urmărire și semantica de coadă.
- Implementează controllerul longitudinal cu limite tehnice, fără clamp-uri ascunse de siguranță care ar ascunde stilul.
- Separă headway de minimum gap și folosește viteze variate pentru identificare.

## Context și plan

- [Docs/AUTOPILOT.md](../../Docs/AUTOPILOT.md)
- [Docs/PARAMETERS.md](../../Docs/PARAMETERS.md)
- [Docs/LEARNING.md](../../Docs/LEARNING.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 293 — Catalog și registru de parametri (schema 80 chei, V1 24); trebuie să fie Done înainte de începere.
- 296 — Profiluri imuabile, blend, candidate validation și barieră de activare; trebuie să fie Done înainte de începere.
- 301 — Road context autoritativ și index spațial semantic; trebuie să fie Done înainte de începere.
- 302 — Behavior FSM și recuperarea din blocaj; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] Patru chei de urmărire produc diferențe observabile cu aceleași fapte și profile diferite.
- [x] Un lider staționar folosește preferința de coadă; un lider schimbat este tratat din snapshot-ul curent.
- [x] Comanda rezultată este deterministă și nu depășește limitele tehnice ale vehiculului.
- [x] Nu există valori hardcodate care să înlocuiască parametrul învățat.

## Verificare

- `npm test -- following`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Implementate modulele pure `src/sim/autonomy/policy-profile.js`, `src/sim/autonomy/cruise-targets.js`, `src/sim/autonomy/following.js` și `src/sim/autonomy/longitudinal.js`. `policy-profile.js` compilează fail-closed profilul publicat față de catalogul real (chei/valori, schemă/catalog/unități, checksum când există, limite de evidence/source IDs, chei obligatorii, fără valori implicite hardcodate). `cruise-targets.js` calculează referința de croazieră din fapte rutiere validate (urban/rezidențial, curbă, apropiere intersecție, plafon 30 m/s), diagnostic `MECHANICALLY_INFEASIBLE_CURVE` sub raza de bracaj maxim, zero pentru categorii necunoscute/fapte lipsă și pentru stări de comportament validate `STOP`/`YIELD`/`BLOCKED`/`SERVICE`, cu legare scope/actor/incarnație/bandă/sourceTick, prospețime ≤ 6 tick-uri și verificare versiune profil. `following.js` separă `following_min_gap` de `following_time_headway * v`, folosește `queue_standstill_gap` pentru lider staționar (`u <= 0.1 m/s`), aplică formula vitezei preferate și `min(cruiseTarget, preferredSpeed)`, reia ținta de croazieră la lider `NONE` și tratează orice schimbare de lider din snapshot-ul curent, fără istoric. `longitudinal.js` implementează controllerul la 120 Hz: eroare `2 * e`, deadband `0.1 m/s`, limitare jerk pentru creșteri pozitive și revenire din frânare, întârziere de reacție rotunjită în sus la tick-uri și nerestartată de refresh-ul țintei, fereastra adoptată de 12 tick-uri `decisionTick..decisionTick+11`, limite tehnice `min(forceCap, power/|v|)` și frână de serviciu 8/9 m/s² sedan/compact, inhibare accelerație la viteză negativă, control neutru cu diagnostic explicit pentru context invalid/învechit, schimbare autoritate, suspendare, pierdere profil sau tick neconsecutiv. Toate ieșirile sunt deterministe și înghețate.

Verificări executate și rezultat: `npm test -- following` → 19 teste trecute (18 în `following.test.mjs` + 1 test cu „following" în nume din `estimators`), 0 eșuate; `npm test` → 361 teste trecute, 0 eșuate pe starea integrată; `node tools/verify.mjs` → toate verificările trecute (10 pack-uri, 58 module, importuri/exporturi, fără globals interzise, referințe asset valide); `npm run docs:map` → `Docs/CODE_MAP.md` regenerat (58 module).

Fișiere și documente actualizate: `src/sim/autonomy/policy-profile.js`, `src/sim/autonomy/cruise-targets.js`, `src/sim/autonomy/following.js`, `src/sim/autonomy/longitudinal.js`, `tests/following.test.mjs`, `Docs/AUTOPILOT.md`, `Docs/PARAMETERS.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md`.

Limitări sau follow-up: Modulele sunt pure CPU și nu sunt încă integrate în `src/main.js`, actorii live, planta fizică a vehiculului sau activarea live a profilului (PBI-uri ulterioare 304–307, 310, 320–321, 356). Limitele tehnice `forceCap` și `power` sunt furnizate de apelant; catalogul mecanic `src/sim/vehicle-classes.js` rămâne planificat. Flag-urile din capability registry rămân neschimbate până la compunerea live. `AUTO` nu are manevră de mers înapoi, iar țintele negative sunt respinse cu `INVALID_TARGET`. Nu a fost rulat smoke browser deoarece nu s-au modificat UI, `main.js` sau runtime-ul.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-303` (commit `080a3feb`); integrat în main (merge curat), `finish` → Done.
