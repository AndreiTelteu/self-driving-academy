---
id: "346"
title: "UI learning/profil: explicații, notificări, istoric, restore și slidere"
status: "To Do"
phase: "A"
release: "V1"
priority: "P1"
module: "Interfață"
depends_on: ["296", "297", "298", "336"]
owner: null
started_at: null
completed_at: null
---

# 346 UI learning/profil: explicații, notificări, istoric, restore și slidere

## Obiectiv

Jucătorul vede explicații și notificări reale, poate inspecta/restaura profiluri și poate folosi sliderele MANUAL_TUNING fără a contamina learning-ul.

## Starea actuală și ce lipsește

- Montează notificările tranzitorii și panoul de explicații/istoric profile din read model-urile reale.
- Implementează controalele de restore/new profile și sliderele cu proveniență MANUAL_TUNING și confirmare.
- Respectă refresh open-only, limitele de cost și accesibilitatea comună.

## Context și plan

- [Docs/LEARNING.md](../../Docs/LEARNING.md)
- [Docs/PROFILES.md](../../Docs/PROFILES.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 296 — Profiluri imuabile, blend, candidate validation și barieră de activare; trebuie să fie Done înainte de începere.
- 297 — Worker serial, coadă de joburi și bucla live de learning; trebuie să fie Done înainte de începere.
- 298 — Versiuni MANUAL_TUNING pentru sliderele de stil; trebuie să fie Done înainte de începere.
- 336 — Fundația de panouri accesibile și dialoguri read-only; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] Notificările nu spun publicat decât după activarea reală; explicațiile folosesc chei și valori consumate.
- [ ] Restore/new/style reset nu modifică XP/progresul și afișează motivele reale de refuz.
- [ ] Sliderele creează versiuni MANUAL_TUNING fără dovezi/XP și refuză cancel/no-diff/stale.
- [ ] Panoul nu citește când este închis și nu adaugă listener-e globale.

## Verificare

- `npm test -- learning-ui`
- `node tools/verify.mjs`
- probe browser explicații/slidere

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
