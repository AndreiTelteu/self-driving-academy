---
id: "351"
title: "Sesiuni ACADEMY/CHAOS, izolare și copiere profil/checkpoint"
status: "To Do"
phase: "F"
release: "V1"
priority: "P2"
module: "Haos și conținut"
depends_on: ["296", "310", "322", "325", "326", "329", "338", "340", "341"]
owner: null
started_at: null
completed_at: null
---

# 351 Sesiuni ACADEMY/CHAOS, izolare și copiere profil/checkpoint

## Obiectiv

Există sesiuni izolate ACADEMY și CHAOS cu capabilități egale, profil copiat independent și tranziții sigure prin checkpoint.

## Starea actuală și ce lipsește

- Implementează `SessionKind` ortogonal modurilor și porțile de izolare pentru XP/campanie/economie.
- La prima intrare în Chaos copiază profilul ales într-un profil independent, fără segmente/progres.
- Comută o singură lume activă printr-un checkpoint commit și invalidare job-uri/epoch-uri.

## Context și plan

- [Docs/MISSIONS.md](../../Docs/MISSIONS.md)
- [Docs/PRODUCT.md](../../Docs/PRODUCT.md)
- [Docs/PERSISTENCE.md](../../Docs/PERSISTENCE.md)
- Citește integral documentele de mai sus și [PBI/AGENTS.md](../AGENTS.md) înainte de implementare.
- Respectă invarianții bazei din [Docs/ROADMAP.md](../../Docs/ROADMAP.md) §1 și păstrează `npm run verify` verde la fiecare pas.
- Refolosește contractele existente; nu crea o a doua sursă de adevăr, ledger, store, buclă de simulare sau renderer.

## Dependențe

- 296 — Profiluri imuabile, blend, candidate validation și barieră de activare; trebuie să fie Done înainte de începere.
- 310 — Actori live de flotă, politică comună și selecție/preluare; trebuie să fie Done înainte de începere.
- 322 — Ceas economic simulat, zi/lună și epoch-uri; trebuie să fie Done înainte de începere.
- 325 — Bucket-uri KPI pe zi/lună, istoric și proiecții; trebuie să fie Done înainte de începere.
- 326 — Ledger companie: costuri, profit, cash și P&L; trebuie să fie Done înainte de începere.
- 329 — Recompense, deblocări, XP fără pierdere și nivelul jucătorului; trebuie să fie Done înainte de începere.
- 338 — Persistența profilului și activării în aceeași tranzacție; trebuie să fie Done înainte de începere.
- 340 — Checkpoint-uri coerente, capture/restore și autosave la tick; trebuie să fie Done înainte de începere.
- 341 — Retenție, cote pe domenii și ștergere cu export prealabil; trebuie să fie Done înainte de începere.

## Criterii de acceptare

- [ ] 20 de tranziții Academy↔Chaos păstrează amprenta progresului Academy identică și nu lasă job-uri/checkpoint-uri orfane.
- [ ] Un eșec de commit lasă lumea curentă, inputul și epoch-urile neschimbate.
- [ ] Profilurile Chaos nu modifică Academy și invers; transferurile nepermise sunt refuzate.
- [ ] Ambele sesiuni expun aceleași capabilități și snapshot-uri validate pentru decor/checkpoint.

## Verificare

- `npm test -- sessions-chaos`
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
