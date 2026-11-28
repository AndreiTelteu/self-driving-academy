# PBI 155 — verificarea hardware și a bugetelor fixate

Raport determinist derivat din măsurătorile comise (155-hardware-budget-v1); bugetele sunt citate din manifestul `203-initial-1` și **nu** sunt modificate.

- Build curent: `332c0d23bbb5496d5bdcb7be6f14cddb6ab95524`
- Sumar: **26 PASS**, **1 FAIL**, 3 NOT_MEASURED, 0 STRUCTURAL, 1 REPORTED
- Verdict: `FAILED`; gate hardware al jocului complet: `NOT_VALIDATED`

Coloanele min/p50/p95/p99/max ale fiecărui rând sunt statistica valorii metricii pe cele cinci repetări; distribuția per cadru (p50/p95/p99, histogramă, cadre peste buget) a fiecărei rulări este în `report.json`.

## Configurațiile măsurate

| Configurație | Workload | Backend | Coloană | Preset | CSS | Intern | DPR | Repetări | Build | Protocol |
| --- | --- | --- | --- | --- | --- | --- | ---: | ---: | --- | --- |
| laptop-webgpu-maximum-30 | maxim V1: 30 taxiuri / 40 civili | WEBGPU | laptop | LOW_FIXED_220_FLEET | 1920×1080 | 1920×1080 | 1 | 5 | 332c0d23bbb5 · artifact 50cfe7bc901f | 5 × (30 s warmup + 120 s măsurare) |
| laptop-webgl2-maximum-30 | maxim V1: 30 taxiuri / 40 civili | WEBGL2 | laptop | LOW_FIXED_220_FLEET | 1920×1080 | 1920×1080 | 1 | 5 | 332c0d23bbb5 · artifact 50cfe7bc901f | 5 × (30 s warmup + 120 s măsurare) |

## Cadru, main thread și cadență

| Metrică | Configurație | min | p50 | p95 | p99 | max | Buget | Verdict |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| interval de cadru p95 | laptop · WEBGPU · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 16.9 | 16.9 | 17 | 17 | 17 | 35 ms (≤) | PASS |
| interval de cadru p99 | laptop · WEBGPU · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 17.1 | 17.1 | 17.2 | 17.2 | 17.2 | 50 ms (≤) | PASS |
| lucru pe firul principal p95 | laptop · WEBGPU · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 6.9 | 7.1 | 7.4 | 7.4 | 7.4 | 20 ms (≤) | PASS |
| tick autoritar p95 | laptop · WEBGPU · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 6.3 | 6.4 | 6.6 | 6.6 | 6.6 | 8 ms (≤) | PASS |
| pas Rapier p95 | laptop · WEBGPU · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 0.4 | 0.4 | 0.5 | 0.5 | 0.5 | 5 ms (≤) | PASS |
| cadență derivată din intervalul p50 | laptop · WEBGPU · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 59.88 | 59.88 | 59.88 | 59.88 | 59.88 | 30 fps (≥) | PASS |
| lucru GPU p95 | laptop · WEBGPU · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | — | — | — | — | — | 28 ms (≤) | NOT_MEASURED |
| Long Task maxim de aplicație | laptop · WEBGPU · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 0 | 0 | 0 | 0 | 0 | 50 ms (≤) | PASS |
| interval de cadru p95 | laptop · WEBGL2 · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 17 | 17.1 | 17.1 | 17.1 | 17.1 | 35 ms (≤) | PASS |
| interval de cadru p99 | laptop · WEBGL2 · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 17.3 | 17.3 | 17.4 | 17.4 | 17.4 | 50 ms (≤) | PASS |
| lucru pe firul principal p95 | laptop · WEBGL2 · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 5.2 | 5.3 | 6.5 | 6.5 | 6.5 | 20 ms (≤) | PASS |
| tick autoritar p95 | laptop · WEBGL2 · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 4.8 | 4.9 | 5.9 | 5.9 | 5.9 | 8 ms (≤) | PASS |
| pas Rapier p95 | laptop · WEBGL2 · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 0.4 | 0.4 | 0.5 | 0.5 | 0.5 | 5 ms (≤) | PASS |
| cadență derivată din intervalul p50 | laptop · WEBGL2 · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 59.88 | 59.88 | 59.88 | 59.88 | 59.88 | 30 fps (≥) | PASS |
| lucru GPU p95 | laptop · WEBGL2 · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 1.007 | 1.012 | 1.101 | 1.101 | 1.101 | 28 ms (≤) | PASS |
| Long Task maxim de aplicație | laptop · WEBGL2 · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 0 | 0 | 0 | 0 | 0 | 50 ms (≤) | PASS |

## Simulare, tick și learning

| Metrică | Configurație | min | p50 | p95 | p99 | max | Buget | Verdict |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| închidere segment → activare learning p95 | laptop · WEBGPU · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 18 | 18.3 | 20.4 | 20.4 | 20.4 | 2000 ms (≤) | PASS |
| timp simulat / timp real activ | laptop · WEBGPU · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 0.99998 | 0.99998 | 0.99998 | 0.99998 | 0.99998 | 0.98 ratio (≥) | PASS |
| vehicule fizice păstrate | laptop · WEBGPU · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | — | — | — | — | — | fără buget | PASS |
| cleanup fără resurse deținute | laptop · WEBGPU · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | — | — | — | — | — | fără buget | PASS |
| închidere segment → activare learning p95 | laptop · WEBGL2 · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 17.5 | 17.7 | 18.2 | 18.2 | 18.2 | 2000 ms (≤) | PASS |
| timp simulat / timp real activ | laptop · WEBGL2 · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 0.99998 | 0.99998 | 0.99998 | 0.99998 | 0.99998 | 0.98 ratio (≥) | PASS |
| vehicule fizice păstrate | laptop · WEBGL2 · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | — | — | — | — | — | fără buget | PASS |
| cleanup fără resurse deținute | laptop · WEBGL2 · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | — | — | — | — | — | fără buget | PASS |

## Input

| Metrică | Configurație | min | p50 | p95 | p99 | max | Buget | Verdict |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| input → aplicarea comenzii p95 | laptop · WEBGPU · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 3.1 | 3.2 | 3.4 | 3.4 | 3.4 | 80 ms (≤) | PASS |
| input → aplicarea comenzii p95 | laptop · WEBGL2 · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 2.5 | 2.5 | 3 | 3 | 3 | 80 ms (≤) | PASS |

## Memorie

| Metrică | Configurație | min | p50 | p95 | p99 | max | Buget | Verdict |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| heap JS al paginii (performance.memory) | laptop · WEBGPU · toate rulările comise | 39.309 | 56.148 | 81.065 | 81.065 | 81.065 | fără buget | REPORTED |
| vârf de bytes încărcați în recorder | recorder real peste 70 vehicule | 1.331 | 1.331 | 1.331 | 1.331 | 1.331 | 32 MiB (≤) | PASS |
| memoria exactă a paginii și a GPU | laptop | — | — | — | — | — | fără buget | NOT_MEASURED |

## Încărcare

| Metrică | Configurație | min | p50 | p95 | p99 | max | Buget | Verdict |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| JS+WASM critice transferate (build de producție) | build 332c0d23bbb5 · 202 artefacte | 12.656 | 12.656 | 12.656 | 12.656 | 12.656 | 8 MiB (≤) | FAIL |
| pornire la prima comandă acceptată, cold p95 | joc complet | — | — | — | — | — | 12000 ms (≤) | NOT_MEASURED |

## Costul fiecărui sistem peste baseline

| Sistem | Cadență | Invocări/eșantion | Δ ms/invocare p95 | Δ ms/tick p95 | Δ ms/secundă simulată p95 | % din bugetul de tick | % din bugetul main-thread | Contoare reale | Eșantioane | Zgomot |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | --- |
| learning | o închidere de segment la fiecare 5 s simulate (două pe eșantion) | 2 | 8.352 | 0.028 | 1.67 | 0.35% | 0.14% | segments=2; activations=2 | 5 | peste zgomot |
| recorder | un apel pe tick; recorderul decimează intern la 20 Hz | 600 | 0.107 | 0.107 | 6.403 | 1.34% | 0.53% | peakChargedBytes=1395200; samplesRecorded=200 | 5 | peste zgomot |
| kpi | settle + review la fiecare 1 s simulată, snapshot agregat la 10 Hz | 120 | 0.062 | 0.012 | 0.748 | 0.15% | 0.06% | settlements=10; reviews=10 | 5 | peste zgomot |
| xp | fereastră activă de 30 s + citire la 10 Hz | 102 | 0.034 | 0.006 | 0.351 | 0.08% | 0.03% | windows=2; entries=2 | 5 | peste zgomot |
| challenges | advance per tick + o încercare completă la fiecare 10 s simulate | 603 | 0.031 | 0.032 | 1.893 | 0.4% | 0.16% | attempts=1; credits=1 | 5 | peste zgomot |
| destruction | advance per tick + un impact la fiecare 50 de tick-uri | 612 | 0.009 | 0.01 | 0.57 | 0.13% | 0.05% | impacts=12; objects=35; brokenObjects=7 | 5 | peste zgomot |

## Baseline înainte de optimizări

Captura `20261022T005309189Z` din 2026-10-22T01:06:04.388Z, commit `2d68b43c8cdf`, sourceHash `4df3a6ba76c6`.

Build de producție pe laptopul identificat (Ryzen 7 7735U / Radeon 680M), preset LOW fix, 1920×1080 CSS și intern, DPR 1, cinci repetări 30 s + 120 s; captură din 22 octombrie 2026, **înainte** de corecțiile 220 (priming înainte de warmup, context 044 la 10 Hz fazat, cache de rutare mărginit).

| Metrică | Valori pe repetări | Buget | Verdict |
| --- | ---: | ---: | --- |
| tick autoritar p95, workload maxim V1 30/40, WEBGPU | p50 7.6, p95 10.4, max 10.4 | ≤ 8 ms | FAIL |

baseline-ul documentat depășește bugetul (10.4 > 8); se păstrează ca dovadă a stării dinainte de optimizare

## Abateri

- JS+WASM critice transferate (build de producție) (build 332c0d23bbb5 · 202 artefacte): 12.656 MiB > buget 8 MiB [Docs/performance-budgets.json (203-initial-1) proposedCapacities.criticalJsWasmTransferBytes]

## Ce nu a putut fi măsurat

| Metrică | Motiv | Măsurat în schimb |
| --- | --- | --- |
| lucru GPU p95 (laptop · WEBGPU · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30) | timer GPU indisponibil: unavailable: timer query unsupported; valoarea rămâne null, nu 0 | distribuțiile celorlalte metrici din aceeași configurație |
| memoria exactă a paginii și a GPU (laptop) | API-ul de memorie exactă (page/GPU) nu este disponibil; se raportează heap-ul JS și contoarele de ownership, fără însumarea categoriilor suprapuse | performance.memory.usedJSHeapSize și contoare de ownership |
| pornire la prima comandă acceptată, cold p95 (joc complet) | intrarea de producție src/main.ts nu compune o cursă completă (scenă de bootstrap); nu există „prima comandă acceptată” de măsurat fără a inventa pagina de joc | bytes reali ai build-ului de producție |

Verdictul acoperă numai metricile măsurate pe configurația fixată; gate-ul hardware al jocului complet rămâne NOT_VALIDATED.
