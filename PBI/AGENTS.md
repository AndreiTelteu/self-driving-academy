# Reguli pentru lucrul cu PBI — SHUTO / EDENFALL

Aceste reguli se aplică task-urilor din boardul curent. Documentația sursă de
adevăr este în `Docs/` (index în `Docs/README.md`); contractele de arhitectură
sunt în `Docs/ARCHITECTURE.md`, `Docs/DATA_FORMATS.md`, `Docs/ASSETS.md` și
`Docs/MODULE_CONVENTIONS.md`, iar starea finală dorită este în documentele de
design țintă (`PRODUCT`, `ROADMAP`, `MISSIONS`, `PERSISTENCE`, `LEARNING`,
`PARAMETERS`, `PROFILES`, `TELEMETRY`, `AUTOPILOT`, `TRAFFIC`, `TAXI`, `FLEET`,
`ECONOMY`). Cerințele utilizatorului au prioritate.

## Coloane și identitate

- `PBI/To Do` — implementare neîncepută.
- `PBI/In Progress` — implementare începută, inclusiv task blocat.
- `PBI/Done` — implementare finalizată și verificată.
- Statusul din frontmatter trebuie să fie exact `To Do`, `In Progress` sau `Done` și să corespundă folderului fizic.
- Un task are un singur fișier. Mută-l fizic, nu îl copia. Nu reutiliza ID-uri și nu renumera task-urile existente.
- Boardul curent începe la **288**; ID-urile **001–287** sunt istorice din versiunea anterioară și rămân doar în Git.

## Câmpurile frontmatter

```yaml
---
id: "288"
title: "Titlu concret"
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
```

- `depends_on` este un array inline de ID-uri (`["288", "289"]` sau `[]`); fără YAML block.
- `phase` este una dintre fazele din `Docs/ROADMAP.md` (`A`–`G`).
- `release` este `V1` sau `V2`; V3/walking nu face parte din board.
- `module` este modulul afișat în tabelul de progres.

## Începerea unui PBI

Înainte de implementare, cu CLI-ul `loop-pbi` (Bun instalat; fără dependențe npm):

```sh
bun "$HOME/.agents/skills/loop-pbi/scripts/loop-pbi.ts" claim 288 --agent "<nume-agent>" --root . --allow-project-commands
```

`claim` verifică dependențele în Done, scrie `owner`/`started_at`, mută fizic
fișierul din `To Do` în `In Progress` și verifică boardul. `--allow-project-commands`
este necesar pentru validatorul configurat în `.loop-pbi.json` (`node tools/verify.mjs`)
și trebuie folosit numai după ce comenzile din configurare/evidence au fost revizuite.
Nu crea copii și nu muta manual fără să verifici sursa/destinația; orice mutare
manuală trebuie să păstreze statusul și metadatele consecvente.

## Implementare și verificare

- Respectă `AGENTS.md` din rădăcina proiectului și invarianții din `Docs/ROADMAP.md §1`.
- Baza este Three.js r160 UMD + ES modules, fără bundler/dependențe; `src/main.js` este singurul composition root; starea cross-domain doar în `src/core/runtime.js`; Three.js doar prin `src/core/three.js`.
- Simularea rulează la pas fix 120 Hz; logica deterministică nu folosește `Date`, `performance.now`, DOM, renderer sau `Math.random`.
- Nu declara implementat ceva marcat `Status: Planned` în Docs fără cod și verificare reală. Nu inventa valori de calibrare ca fiind confirmate; folosește valorile documentate sau marchează propunerile.
- Rulează verificările relevante: `npm run verify`, `npm test` (după introducerea harness-ului din PBI 288), `npm run test:smoke` pentru schimbări de joc/UI, `npm run docs:map` când se schimbă importuri/exporturi/headere, plus probele din browser cerute de PBI.
- Nu raporta teste neexecutate ca trecute și nu folosi placeholder-e drept funcționalitate terminată.

## Finalizare și mutarea fizică în Done

Un task nu este terminat până când fișierul nu este mutat fizic în `PBI/Done` și validat.

1. Completează criteriile numai după verificare.
2. Completează `Dovezi de finalizare` cu rezultatul real, comenzile/probele, fișierele/documentele modificate și limitările.
3. Actualizează documentația afectată și, dacă e cazul, `Docs/CODE_MAP.md` cu `npm run docs:map`.
4. Creează un fișier JSON de evidence în proiect (de exemplu `PBI/evidence/<id>.json`) cu `id`, `criteriaSatisfied: true`, `result`, `limitations` și `checks` (comenzi argv reale, nu text shell).
5. Rulează `finish`, care execută evidence checks + validatorul configurat și mută fizic în `Done`:

```sh
bun "$HOME/.agents/skills/loop-pbi/scripts/loop-pbi.ts" finish 288 --evidence "PBI/evidence/288.json" --root . --allow-project-commands
```

6. Verifică prezența unică a fișierului în `PBI/Done` și absența din celelalte coloane. `finish` face rollback în `In Progress` dacă verificările finale eșuează; nu forța mutarea unui task cu criterii neîndeplinite.
7. Commit-ul de integrare trebuie să conțină ID-ul taskului, mutarea lui în `Done` și metadata de Git conform skill-ului `loop-pbi` (de exemplu `PBI: <id>`, `PBI-Phase: integration`). Orquestratorul deține commit/push și boardul; subagentul nu face mutări pe boardul canonic și nu face push decât dacă brief-ul o cere explicit.

## Blocaje și reluare

- Un task blocat rămâne `In Progress` cu motivul, dovezile și următorul pas. Nu îl muta în `Done`.
- După întrerupere citește fișierul din coloana reală și inspectează modificările existente; nu recrea task-ul.
- Dependențele trebuie să fie efectiv Done în boardul canonic; existența codului nu înlocuiește dependența.
- Nu crea taskuri noi necerute explicit; dacă descoperi o lipsă în scope, raporteaz-o ca follow-up.

## Validare board

```sh
bun "$HOME/.agents/skills/loop-pbi/scripts/loop-pbi.ts" scan --root .
bun "$HOME/.agents/skills/loop-pbi/scripts/loop-pbi.ts" ready --root .
bun "$HOME/.agents/skills/loop-pbi/scripts/loop-pbi.ts" validate --root . --allow-project-commands
bun "$HOME/.agents/skills/loop-pbi/scripts/loop-pbi.ts" overview --root .
```

Tabelul de progres din `PBI/README.md` este generat de CLI între marcajele
`<!-- loop-pbi:progress:start -->` / `<!-- loop-pbi:progress:end -->`; nu-l edita
manual. `overview` se rulează după creare/mutare/ștergere/reasignare de taskuri
și înainte de commit-ul de integrare.

## Reguli de scope

- Invocarea `$loop-pbi` procesează backlogul autorizat; crearea de plan sau
  organizarea boardului nu pornește implementarea.
- Respectă scope-ul cerut (ID-uri, modul, fază) și nu extinde backlogul automat.
- Pentru subagenți, folosește modelul curent al agentului principal sau un model
  de tier mai jos din același provider, conform skill-ului `loop-pbi`.
