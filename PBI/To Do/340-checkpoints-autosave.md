---
id: "340"
title: "Checkpoint-uri coerente, capture/restore și autosave la tick"
status: "To Do"
phase: "E"
release: "V1"
priority: "P2"
module: "Persistență"
depends_on: ["337", "338", "339", "310", "316", "321", "322", "323", "325", "326", "328", "329", "333", "334", "335"]
owner: null
started_at: null
completed_at: null
---

# 340 Checkpoint-uri coerente, capture/restore și autosave la tick

## Obiectiv

Jocul poate captura și restaura un checkpoint coerent al lumii/progresului la o graniță de tick și poate rula autosave mărginit.

## Starea actuală și ce lipsește

- Implementează captura snapshot-urilor de domeniu și ordinea progres→checkpoint într-o singură generație.
- Implementează autosave-ul la multipli de 1.800 tick-uri (15 s), fără save la tick 0, cu o generație pregătită și una în commit.
- Implementează restore-ul care alege cea mai nouă generație validă, pornește pauzat/AUTO și invalidează job-urile străine.

## Context și plan

- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/ECONOMY.md](../../Docs/ECONOMY.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 337 — Repository IndexedDB: store-uri, rol unic de scriere și tranzacții; trebuie să fie Done înainte de începere.
- 338 — Persistența profilului și activării în aceeași tranzacție; trebuie să fie Done înainte de începere.
- 339 — Stocarea segmentelor și telemetriei cu coadă de scriere mărginită; trebuie să fie Done înainte de începere.
- 310 — Actori live de flotă, politică comună și selecție/preluare; trebuie să fie Done înainte de începere.
- 316 — Ciclul de viață al cursei: stare, evenimente și snapshot; trebuie să fie Done înainte de începere.
- 321 — Compunerea curselor live, preluare/manual și continuitate; trebuie să fie Done înainte de începere.
- 322 — Ceas economic simulat, zi/lună și epoch-uri; trebuie să fie Done înainte de începere.
- 323 — Tarife versionate, quote înghețat și decontare terminală; trebuie să fie Done înainte de începere.
- 325 — Bucket-uri KPI pe zi/lună, istoric și proiecții; trebuie să fie Done înainte de începere.
- 326 — Ledger companie: costuri, profit, cash și P&L; trebuie să fie Done înainte de începere.
- 328 — Schema misiunii, tracker, FSM și idempotență; trebuie să fie Done înainte de începere.
- 329 — Recompense, deblocări, XP fără pierdere și nivelul jucătorului; trebuie să fie Done înainte de începere.
- 333 — Trei misiuni zilnice, calendar local și recompense idempotente; trebuie să fie Done înainte de începere.
- 334 — Catalogul V1 de provocări: 12 șabloane și evaluatori puri; trebuie să fie Done înainte de începere.
- 335 — Director de provocări: oferte, viață, recorduri, retry și reacții; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Autosave-ul nu rulează pe tick-uri ne-due și nu blochează bucla; I/O lent coalescează în siguranță.
- [ ] Restart-ul restaurează ultimul checkpoint coerent și nu reaplică recompense sau creditează timp offline.
- [ ] Segmentele deschise devin `INCOMPLETE/reload`; job-urile se reiau doar cu `profileId`/`learningEpoch` potrivite.
- [ ] Un eșec de commit nu publică un checkpoint mai nou peste date vechi.

## Verificare

- `npm test -- checkpoints`
- `node tools/verify.mjs`
- probe browser reload/checkpoint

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
