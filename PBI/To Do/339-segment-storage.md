---
id: "339"
title: "Stocarea segmentelor și telemetriei cu coadă de scriere mărginită"
status: "To Do"
phase: "E"
release: "V1"
priority: "P2"
module: "Persistență"
depends_on: ["291", "292", "296", "337"]
owner: null
started_at: null
completed_at: null
---

# 339 Stocarea segmentelor și telemetriei cu coadă de scriere mărginită

## Obiectiv

Segmentele și dovezile sunt persistate în chunks/manifest cu digest, coadă de scriere mărginită și fără a bloca tick-ul.

## Starea actuală și ce lipsește

- Implementează manifestul, chunk-urile de evenimente, sigiliul/digestul și compactarea.
- Implementează coada de scriere mărginită și politicile de backpressure/coalescing.
- Leagă dovezile agregate de profiluri separate de telemetria brută.

## Context și plan

- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- [Docs/TELEMETRY.md](../../Docs/TELEMETRY.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 291 — Telemetrie pe tick, segmente, filtre de artefacte și normalizare; trebuie să fie Done înainte de începere.
- 292 — Registru de oportunități, denominatori și ferestre de eligibilitate; trebuie să fie Done înainte de începere.
- 296 — Profiluri imuabile, blend, candidate validation și barieră de activare; trebuie să fie Done înainte de începere.
- 337 — Repository IndexedDB: store-uri, rol unic de scriere și tranzacții; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Un segment închis este scris o singură dată și poate fi verificat prin digest.
- [ ] Qued-ul nu crește nemărginit; depășirea limitei este raportată, nu ascunsă.
- [ ] Tick-ul de simulare nu așteaptă I/O și nu pierde segmente acceptate.
- [ ] Ștergerea/evicția nu atinge profilurile, dovezile agregate sau progresul.

## Verificare

- `npm test -- segment-storage`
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
