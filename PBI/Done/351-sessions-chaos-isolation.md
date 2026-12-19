---
id: "351"
title: "Sesiuni ACADEMY/CHAOS, izolare și copiere profil/checkpoint"
status: "Done"
phase: "F"
release: "V1"
priority: "P2"
module: "Haos și conținut"
depends_on: ["296", "310", "322", "325", "326", "329", "338", "340", "341"]
owner: "orchestrator"
started_at: "2026-12-19T18:18:41.503Z"
completed_at: "2026-12-19T18:43:15.452Z"
---

# 351 Sesiuni ACADEMY/CHAOS, izolare și copiere profil/checkpoint

## Obiectiv

Există sesiuni izolate ACADEMY și CHAOS cu capabilități egale, profil copiat independent și tranziții sigure prin checkpoint.

## Starea actuală și ce lipsește

- Implementează `SessionKind` ortogonal modurilor și porțile de izolare pentru XP/campanie/economie.
- La prima intrare în Chaos copiază profilul ales într-un profil independent, fără segmente/progres.
- Comută o singură lume activă printr-un checkpoint commit și invalidare job-uri/epoch-uri.

## Context și plan

- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/PRODUCT.md](../../Docs/PRODUCT.md)
- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 296 — Profiluri imuabile, blend, candidate validation și barieră de activare; trebuie să fie Done înainte de începere.
- 310 — Actori live de flotă, politică comună și selecție/preluare; trebuie să fie Done înainte de începere.
- 322 — Ceas economic simulat, zi/lună și epoch-uri; trebuie să fie Done înainte de începere.
- 325 — Bucket-uri KPI pe zi/lună, istoric și proiecții; trebuie să fie Done înainte de începere.
- 326 — Ledger companie: costuri, profit, cash și P&L; trebuie să fie Done înainte de începere.
- 329 — Recompense, deblocări, XP fără pierdere și nivelul jucătorului; trebuie să fie Done înainte de începere.
- 338 — Persistența profilului și activării în aceeași tranzacție; trebuie să fie Done înainte de începere.
- 340 — Checkpoint-uri coerente, capture/restore și autosave la tick; trebuie să fie Done înainte de începere.
- 341 — Retenție, cote pe domenii și ștergere cu export prealabil; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [x] 20 de tranziții Academy↔Chaos păstrează amprenta progresului Academy identică și nu lasă job-uri/checkpoint-uri orfane.
- [x] Un eșec de commit lasă lumea curentă, inputul și epoch-urile neschimbate.
- [x] Profilurile Chaos nu modifică Academy și invers; transferurile nepermise sunt refuzate.
- [x] Ambele sesiuni expun aceleași capabilități și snapshot-uri validate pentru decor/checkpoint.

## Verificare

- `npm test -- sessions-chaos`
- `node tools/verify.mjs`

## Dovezi de finalizare

Rezultat implementare: Am implementat fundația pură deterministă de sesiuni în `src/core/sessions.js`: `SessionKind` (`ACADEMY`/`CHAOS`) ortogonal modurilor `AUTO`/`MANUAL`/`LEARNING`, cu paritate de capabilități și snapshot-uri validate per sesiune; porți de izolare pentru XP/daily/campanie/economie/provocări/recompense (`SESSION_KIND_ISOLATED`/`FOREIGN_SESSION`), sloturi de sesiune `null`-absente și refuz al proprietății duplicate (`DUPLICATE_SESSION`), rapoarte XP separate (suma soldurilor, fără fuziune), snapshot-uri decor cu checksum legate de `sessionId`/`sessionKind`/`worldEpoch` (`DECOR_SESSION_MISMATCH`/`CHECKSUM_MISMATCH`/`INVALID_DECOR`) și validare checkpoint PBI 340 per sesiune. La prima intrare în Chaos, profilul ales este copiat independent cu proveniență `BASE` și checksum/istoric propriu, fără segmente/progres/XP/daily/economie, sursa rămânând identică; copierea inversă/style-copy trece doar prin bariera reală de epoch (`createProfileBarrier`) cu zero transfer de progres (`PROGRESS_TRANSFER_REFUSED`/`PROMOTION_REFUSED`). `createSessionCoordinator` compune serviciul real de checkpoint/repository/registrul de fapte protejate: comută o singură lume activă printr-o singură tranzacție checkpoint (`progressRows: []`, zero scrieri parțiale), avansează `worldEpoch`/`learningEpoch`, pornește ținta `PAUSED`/`AUTO` cu input eliberat, întoarce `SAVE_FAILED` cu rollback la eșec de commit lăsând lumea/inputul/epoch-urile/job-urile neschimbate, invalidează job-urile vechi și refuză rezultatele târzii (`LATE_RESULT`), cu audit de orfani. 20 de tranziții Academy↔Chaos păstrează amprenta progresului Academy identică și lasă zero checkpoint-uri/job-uri/decor orfane, cu zero recompense reaplicate și zero tick-uri offline. Am adăugat 11 teste deterministe peste contractele reale de checkpoint/profil/segmente/progres/economie/companie.

Verificări executate și rezultat: `npm test -- sessions-chaos` → PASS 11/11; `npm test` → PASS 1027/1027 pe starea integrată; `node tools/verify.mjs` → PASS (10 pack-uri, 118 module, fără globals implicite, referințe assets valide); `npm run docs:map` → PASS (118 module în `Docs/CODE_MAP.md`). PBI-ul nu modifică runtime/UI, deci nu s-a rulat smoke/browser probe.

Fișiere și documente actualizate: `src/core/sessions.js`, `tests/sessions-chaos.test.mjs` (noi); `Docs/MISSIONS.md`, `Docs/PERSISTENCE.md`, `Docs/ARCHITECTURE.md`, `Docs/ROADMAP.md`, `Docs/CODE_MAP.md` (regenerat cu `npm run docs:map`).

Limitări sau follow-up: Fundație pură, neconectată încă în `src/main.js`, UI/fluxul de primă intrare sau parser-ul/writer-ul `.sdasave` (PBI 352/353 și integrarea de release rămân planificate). Comutarea folosește o singură tranzacție checkpoint cu `progressRows: []` pentru zero scrieri parțiale; snapshot-urile de progres/domenii sunt purtate în sloturile checkpoint, iar comportamentul normal de autosave cu rânduri de progres în `checkpoints.js` rămâne neschimbat. Dacă restore-ul țintei eșuează după ce checkpoint-ul sesiunii părăsite a fost deja durabil, calea explicită raportează `SAVE_FAILED` (`TARGET_RESTORE_FAILED`) fără a putea anula checkpoint-ul durabil vechi. Suportul decor este doar contractul validat de snapshot/checksum/legare; simularea destructibilă, zonele de joacă și recovery/world-reset rămân planificate.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-19: Claim → In Progress; implementat și verificat în worktree `pbi-351` (commit `58be4b5f`); integrat în main (conflicte ARCHITECTURE/ROADMAP rezolvate păstrând PBI 343), verificat pe starea integrată, `finish` → Done.
