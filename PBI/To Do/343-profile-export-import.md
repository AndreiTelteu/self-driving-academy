---
id: "343"
title: "Export/import de profil de condus cu activare explicită"
status: "To Do"
phase: "E"
release: "V1"
priority: "P2"
module: "Persistență"
depends_on: ["296", "297", "337", "338", "341"]
owner: null
started_at: null
completed_at: null
---

# 343 Export/import de profil de condus cu activare explicită

## Obiectiv

Profilurile pot fi exportate/importate separat de savefile, cu dovezi agregate implicit și activare explicită prin bariera de epoch.

## Starea actuală și ce lipsește

- Implementează documentul de export/import al profilului, dovezile agregate și opțiunea explicită pentru telemetrie brută în limite.
- Validează schema, checksum-ul, proveniența și refuză profilurile străine/stale.
- Implementează importul fără activare implicită și activarea ulterioară explicită.

## Context și plan

- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- [Docs/PROFILES.md](../../Docs/PROFILES.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 296 — Profiluri imuabile, blend, candidate validation și barieră de activare; trebuie să fie Done înainte de începere.
- 297 — Worker serial, coadă de joburi și bucla live de learning; trebuie să fie Done înainte de începere.
- 337 — Repository IndexedDB: store-uri, rol unic de scriere și tranzacții; trebuie să fie Done înainte de începere.
- 338 — Persistența profilului și activării în aceeași tranzacție; trebuie să fie Done înainte de începere.
- 341 — Retenție, cote pe domenii și ștergere cu export prealabil; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Importul nu modifică progresul, setările sau economia și nu activează automat profilul.
- [ ] Un profil străin/corupt sau cu dovezi peste limită este refuzat.
- [ ] Activarea ulterioară respectă bariera de epoch și nu teleportează vehiculele.
- [ ] Exportul implicit conține dovezi agregate, nu telemetrie brută nejustificată.

## Verificare

- `npm test -- profile-transfer`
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
