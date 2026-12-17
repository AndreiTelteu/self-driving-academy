---
id: "288"
title: "Harness de testare determinist pentru domenii pure"
status: "To Do"
phase: "A"
release: "V1"
priority: "P1"
module: "Fundație"
depends_on: []
owner: null
started_at: null
completed_at: null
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

- [ ] `npm test` rulează testele Node și iese cu cod 0 fără DOM, browser, rețea sau ceas de perete.
- [ ] Testele pot rula același scenariu de două ori cu aceleași intrări și obțin rezultate identice.
- [ ] Nu se adaugă nicio dependență npm și `npm run verify` rămâne verde.

## Verificare

- `npm test`
- `node tools/verify.mjs`
- `npm run test:smoke` după prima integrare care atinge bucla de joc

## Dovezi de finalizare

Rezultat implementare: De completat.

Verificări executate și rezultat: De completat.

Fișiere și documente actualizate: De completat.

Limitări sau follow-up: De completat.

## Definition of Done

- [ ] Criterii îndeplinite și verificate.
- [ ] Dovezi completate și documentație actualizată.
- [ ] Status Done și `completed_at` completat.
- [ ] Fișier mutat fizic în Done și absent din celelalte coloane.

Verificare finală: `bun "<skill>/scripts/loop-pbi.ts" validate --root . --allow-project-commands` după mutarea în Done.

## Istoric

- 2026-12-17: Creat în To Do la refacerea backlogului pe baza documentației țintă SHUTO / EDENFALL.
