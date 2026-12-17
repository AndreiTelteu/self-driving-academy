---
id: "341"
title: "Retenție, cote pe domenii și ștergere cu export prealabil"
status: "To Do"
phase: "E"
release: "V1"
priority: "P2"
module: "Persistență"
depends_on: ["291", "296", "337", "339", "340"]
owner: null
started_at: null
completed_at: null
---

# 341 Retenție, cote pe domenii și ștergere cu export prealabil

## Obiectiv

Spațiul de stocare este guvernat de cote separate pentru telemetrie și recorder, cu ștergeri sigure și export obligatoriu înainte de delete.

## Starea actuală și ce lipsește

- Implementează inventarul de artefacte, cotele pe domenii, criteriile de evicție și planurile deterministe.
- Protejează profilurile, progresul, checkpoint-ul activ și ledger-urile dedup; implementează `EXPORT_REQUIRED` și `PROTECTED_OVERFLOW`.
- Implementează marcarea clipurilor parțiale după evicție și raportarea lipsurilor.

## Context și plan

- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 291 — Telemetrie pe tick, segmente, filtre de artefacte și normalizare; trebuie să fie Done înainte de începere.
- 296 — Profiluri imuabile, blend, candidate validation și barieră de activare; trebuie să fie Done înainte de începere.
- 337 — Repository IndexedDB: store-uri, rol unic de scriere și tranzacții; trebuie să fie Done înainte de începere.
- 339 — Stocarea segmentelor și telemetriei cu coadă de scriere mărginită; trebuie să fie Done înainte de începere.
- 340 — Checkpoint-uri coerente, capture/restore și autosave la tick; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Evicția nu atinge niciodată rândurile protejate; overflow-ul protejat este raportat explicit.
- [ ] Exportul prealabil este verificat prin digest și un plan stale/unknown este refuzat.
- [ ] Evicțiile sunt deterministe și păstrează clipurile parțiale corect declarate.
- [ ] Nicio ștergere nu elimină profilul curent, progresul, XP-ul sau dovada de deduplicare.

## Verificare

- `npm test -- retention`
- `node tools/verify.mjs`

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
