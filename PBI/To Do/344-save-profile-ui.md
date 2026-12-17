---
id: "344"
title: "UI pentru salvare/încărcare/export/import profil și confirmare"
status: "To Do"
phase: "E"
release: "V1"
priority: "P2"
module: "Interfață"
depends_on: ["336", "337", "338", "340", "342", "343"]
owner: null
started_at: null
completed_at: null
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

- [ ] UI-ul nu raportează „salvat” înainte de commit-ul durabil și fără tick-uri nesalvate.
- [ ] Confirmarea importului este explicită și se aplică exact preview-ului afișat.
- [ ] Erorile sunt afișate cu cod/motiv real și nu ascund un eșec de salvare.
- [ ] Toate dialogurile sunt accesibile și nu blochează tastele de condus când sunt închise.

## Verificare

- `npm test -- persistence-ui`
- `node tools/verify.mjs`
- probe browser export/import/focus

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
