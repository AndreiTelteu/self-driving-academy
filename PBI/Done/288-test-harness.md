---
id: "288"
title: "Harness de testare determinist pentru domenii pure"
status: "Done"
phase: "A"
release: "V1"
priority: "P1"
module: "Fundație"
depends_on: []
owner: "orchestrator"
started_at: "2026-12-17T14:53:36.548Z"
completed_at: "2026-12-17T15:07:00.954Z"
---

# 288 Harness de testare determinist pentru domenii pure

## Obiectiv

Proiectul are un harness de teste determinist, fără dependențe npm, pentru modulele pure și pentru integrările care nu necesită browser.

## Starea actuală și ce lipsește

- Adaugă un runner Node built-in (`node --test`) cu script npm `test`, fără bundler sau pachete externe.
- Furnizează utilitare pentru seed explicit, tick fix 120 Hz, comparații canonice și fixture-uri scene-free.
- Păstrează testele existente de tip `verify` și `smoke` neatinse și documentează convenția în `Docs/MODULE_CONVENTIONS.md` dacă se schimbă.

## Context și plan

- [Docs/ROADMAP.md](../../Docs/ROADMAP.md)
- [Docs/MODULE_CONVENTIONS.md](../../Docs/MODULE_CONVENTIONS.md)
- [Docs/ARCHITECTURE.md](../../Docs/ARCHITECTURE.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- Niciuna.

## Criterii de acceptare

- [x] `npm test` rulează testele Node și iese cu cod 0 fără DOM, browser, rețea sau ceas de perete.
- [x] Testele pot rula același scenariu de două ori cu aceleași intrări și obțin rezultate identice.
- [x] Nu se adaugă nicio dependență npm și `npm run verify` rămâne verde.

## Verificare

- `npm test`
- `node tools/verify.mjs`
- `npm run test:smoke` după prima integrare care atinge bucla de joc

## Dovezi de finalizare

Rezultat implementare: Harness determinist fără dependențe npm peste `node --test`: `tools/test.mjs` descoperă sortat `tests/**/*.test.mjs`, rulează cu `--test-concurrency=1`, acceptă filtre substring pe cale/nume de test (OR, case-insensitive) și iese non-zero dacă filtrul nu potrivește nimic; `tools/test-reporter.mjs` produce output determinist fără durate. Utilitare reutilizabile în `tests/helpers/index.mjs`: `createRng`/`hashSeed`, `TICK_HZ`/`FIXED_DT`/`createStepper`/`runTicks`, `canonicalJSON`/`canonicalClone`/`canonicalEqual`, `nearlyEqual`/`assertClose`/`assertCanonicalEqual`/`assertDeterministic`, `createFixture`. Teste: 6 self-teste harness + 2 teste de rejucare deterministă `createDriver` la 120 Hz.

Verificări executate și rezultat: `npm test` → 8 teste, 8 trecute, 0 eșuate, exit 0; `npm test -- harness` → 6 trecute, exit 0; `npm test -- "seeded PRNG"` → 2 trecute, exit 0; `npm test -- parameters` → 0 potriviri, mesaj explicit, exit 1 (fail-closed intenționat până apare testul); `node tools/verify.mjs` → toate verificările trecute (packs 10, 29 module, imports, globals, assets), exit 0; `node --check` pe tools/test*.mjs și tests/**/*.mjs → curat. Re-verificat pe starea integrată în main: `npm test` 8/8 verde, `node tools/verify.mjs` verde.

Fișiere și documente actualizate: `package.json` (script `test`), `tools/test.mjs`, `tools/test-reporter.mjs`, `tests/helpers/{index,random,tick,canonical,assert,fixture}.mjs`, `tests/harness.test.mjs`, `tests/determinism.test.mjs`, `Docs/MODULE_CONVENTIONS.md` (secțiunea 6). Fără modificări în `src/`, pe board sau la `tools/verify.mjs`/`tools/smoke.mjs`.

Limitări sau follow-up: Niciuna pentru PBI 288. `npm run test:smoke` nu s-a rulat deoarece nu s-a atins `src/` sau bucla de joc; nu s-au adăugat dependențe npm.

## Definition of Done

- [x] Criterii îndeplinite și verificate.
- [x] Dovezi completate și documentație actualizată.
- [x] Status Done și `completed_at` completat.
- [x] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
- 2026-12-17: Claim → In Progress; implementat și verificat în worktree `pbi-288` (commit `704d9d3`); integrat în main, `finish` → Done.
