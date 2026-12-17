---
id: "298"
title: "Versiuni MANUAL_TUNING pentru sliderele de stil"
status: "To Do"
phase: "A"
release: "V1"
priority: "P1"
module: "Moduri și learning"
depends_on: ["290", "296"]
owner: null
started_at: null
completed_at: null
---

# 298 Versiuni MANUAL_TUNING pentru sliderele de stil

## Obiectiv

Sliderele pot crea versiuni de profil cu proveniență `MANUAL_TUNING`, fără dovezi sau observații fabricate și fără a declanșa learning.

## Starea actuală și ce lipsește

- Leagă un draft de `baseVersionId`, validează delta-ul și invalidează epoch-ul deschis la aplicare.
- Refuză anularea fără diferențe, valorile invalide și aplicarea peste o bază stale.
- Nu acordă XP, nu completează misiuni și nu scrie în ledgerul de dovezi.

## Context și plan

- [Docs/PROFILES.md](../../Docs/PROFILES.md)
- [Docs/LEARNING.md](../../Docs/LEARNING.md)
- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 290 — Autoritate de control și moduri AUTO/MANUAL/LEARNING; trebuie să fie Done înainte de începere.
- 296 — Profiluri imuabile, blend, candidate validation și barieră de activare; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] O aplicare validă creează o versiune versionată cu proveniență `MANUAL_TUNING` și fără intrări de observații.
- [ ] Cancel sau delta zero nu creează versiune; o bază schimbată între timp este refuzată explicit.
- [ ] Segmentele deschise sunt închise/invalidate conform contractului de epoch.
- [ ] Nicio operație de slider nu modifică XP, misiunile sau dovezile de learning.

## Verificare

- `npm test -- manual-tuning`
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
