---
id: "342"
title: "Formatul `.sdasave`: envelope, checksum, export, preview și import atomic"
status: "To Do"
phase: "E"
release: "V1"
priority: "P2"
module: "Persistență"
depends_on: ["337", "338", "340", "341", "310", "316", "321", "322", "323", "325", "326", "327", "328", "329", "333", "334", "335"]
owner: null
started_at: null
completed_at: null
---

# 342 Formatul `.sdasave`: envelope, checksum, export, preview și import atomic

## Obiectiv

Jucătorul poate exporta și importa un savefile complet `.sdasave`, validat canonic și înlocuit atomic după preview și confirmare.

## Starea actuală și ce lipsește

- Implementează envelope-ul versionat, JSON canonic, checksum SHA-256, dimensiuni declarate și ordinea de citire.
- Implementează exportul complet, preview-ul, staging-ul, confirmarea și înlocuirea atomică.
- Implementează toate codurile de respingere pentru tampering, versiuni, dimensiuni, duplicate și conținut trailing.

## Context și plan

- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 337 — Repository IndexedDB: store-uri, rol unic de scriere și tranzacții; trebuie să fie Done înainte de începere.
- 338 — Persistența profilului și activării în aceeași tranzacție; trebuie să fie Done înainte de începere.
- 340 — Checkpoint-uri coerente, capture/restore și autosave la tick; trebuie să fie Done înainte de începere.
- 341 — Retenție, cote pe domenii și ștergere cu export prealabil; trebuie să fie Done înainte de începere.
- 310 — Actori live de flotă, politică comună și selecție/preluare; trebuie să fie Done înainte de începere.
- 316 — Ciclul de viață al cursei: stare, evenimente și snapshot; trebuie să fie Done înainte de începere.
- 321 — Compunerea curselor live, preluare/manual și continuitate; trebuie să fie Done înainte de începere.
- 322 — Ceas economic simulat, zi/lună și epoch-uri; trebuie să fie Done înainte de începere.
- 323 — Tarife versionate, quote înghețat și decontare terminală; trebuie să fie Done înainte de începere.
- 325 — Bucket-uri KPI pe zi/lună, istoric și proiecții; trebuie să fie Done înainte de începere.
- 326 — Ledger companie: costuri, profit, cash și P&L; trebuie să fie Done înainte de începere.
- 327 — Evoluția companiei: nivel, achiziții, upgrade-uri și refuzuri; trebuie să fie Done înainte de începere.
- 328 — Schema misiunii, tracker, FSM și idempotență; trebuie să fie Done înainte de începere.
- 329 — Recompense, deblocări, XP fără pierdere și nivelul jucătorului; trebuie să fie Done înainte de începere.
- 333 — Trei misiuni zilnice, calendar local și recompense idempotente; trebuie să fie Done înainte de începere.
- 334 — Catalogul V1 de provocări: 12 șabloane și evaluatori puri; trebuie să fie Done înainte de începere.
- 335 — Director de provocări: oferte, viață, recorduri, retry și reacții; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Un fișier modificat, cu chei duplicate, numere invalide sau versiune necunoscută este respins înainte de orice scriere.
- [ ] Importul înlocuiește sesiunea, nu adaugă; un al doilea import identic nu schimbă XP/progresul.
- [ ] Preview-ul și confirmarea se referă exact la fișierul afișat; un preview stale este refuzat.
- [ ] După import jocul pornește din starea restaurată, fără timp offline sau recompense duplicate.

## Verificare

- `npm test -- sdasave`
- `node tools/verify.mjs`
- probe browser export→import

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
