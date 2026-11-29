# PBI 155 — verificarea hardware și a bugetelor fixate

Raport determinist derivat din măsurătorile comise (155-hardware-budget-v1); bugetele sunt citate din manifestul `203-initial-1` și **nu** sunt modificate.

- Build curent: `2cce112c31ccacb1f8456d1f159ab4cf64a361ce`
- Sumar: **27 PASS**, **0 FAIL**, 3 NOT_MEASURED, 0 STRUCTURAL, 1 REPORTED
- Verdict: `MEASURED_CONFIGURATIONS_PASS`; gate hardware al jocului complet: `NOT_VALIDATED`

Coloanele min/p50/p95/p99/max ale fiecărui rând sunt statistica valorii metricii pe cele cinci repetări; distribuția per cadru (p50/p95/p99, histogramă, cadre peste buget) a fiecărei rulări este în `report.json`.

## Configurațiile măsurate

| Configurație | Workload | Backend | Coloană | Preset | CSS | Intern | DPR | Repetări | Build | Protocol |
| --- | --- | --- | --- | --- | --- | --- | ---: | ---: | --- | --- |
| laptop-webgpu-maximum-30 | maxim V1: 30 taxiuri / 40 civili | WEBGPU | laptop | LOW_FIXED_220_FLEET | 1920×1080 | 1920×1080 | 1 | 5 | 2cce112c31cc · artifact 83d5859fd825 | 5 × (30 s warmup + 120 s măsurare) |
| laptop-webgl2-maximum-30 | maxim V1: 30 taxiuri / 40 civili | WEBGL2 | laptop | LOW_FIXED_220_FLEET | 1920×1080 | 1920×1080 | 1 | 5 | 2cce112c31cc · artifact 83d5859fd825 | 5 × (30 s warmup + 120 s măsurare) |

## Cadru, main thread și cadență

| Metrică | Configurație | min | p50 | p95 | p99 | max | Buget | Verdict |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| interval de cadru p95 | laptop · WEBGPU · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 16.9 | 16.9 | 16.9 | 16.9 | 16.9 | 35 ms (≤) | PASS |
| interval de cadru p99 | laptop · WEBGPU · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 17.1 | 17.2 | 17.2 | 17.2 | 17.2 | 50 ms (≤) | PASS |
| lucru pe firul principal p95 | laptop · WEBGPU · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 7.1 | 7.2 | 7.4 | 7.4 | 7.4 | 20 ms (≤) | PASS |
| tick autoritar p95 | laptop · WEBGPU · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 6.4 | 6.5 | 6.7 | 6.7 | 6.7 | 8 ms (≤) | PASS |
| pas Rapier p95 | laptop · WEBGPU · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 0.4 | 0.5 | 0.6 | 0.6 | 0.6 | 5 ms (≤) | PASS |
| cadență derivată din intervalul p50 | laptop · WEBGPU · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 59.88 | 59.88 | 59.88 | 59.88 | 59.88 | 30 fps (≥) | PASS |
| lucru GPU p95 | laptop · WEBGPU · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | — | — | — | — | — | 28 ms (≤) | NOT_MEASURED |
| Long Task maxim de aplicație | laptop · WEBGPU · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 0 | 0 | 0 | 0 | 0 | 50 ms (≤) | PASS |
| interval de cadru p95 | laptop · WEBGL2 · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 17 | 17.1 | 17.1 | 17.1 | 17.1 | 35 ms (≤) | PASS |
| interval de cadru p99 | laptop · WEBGL2 · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 17.3 | 17.4 | 17.4 | 17.4 | 17.4 | 50 ms (≤) | PASS |
| lucru pe firul principal p95 | laptop · WEBGL2 · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 5.2 | 5.7 | 6.9 | 6.9 | 6.9 | 20 ms (≤) | PASS |
| tick autoritar p95 | laptop · WEBGL2 · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 4.8 | 5.2 | 6.3 | 6.3 | 6.3 | 8 ms (≤) | PASS |
| pas Rapier p95 | laptop · WEBGL2 · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 0.4 | 0.4 | 0.5 | 0.5 | 0.5 | 5 ms (≤) | PASS |
| cadență derivată din intervalul p50 | laptop · WEBGL2 · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 59.88 | 59.88 | 59.88 | 59.88 | 59.88 | 30 fps (≥) | PASS |
| lucru GPU p95 | laptop · WEBGL2 · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 1.012 | 1.033 | 1.072 | 1.072 | 1.072 | 28 ms (≤) | PASS |
| Long Task maxim de aplicație | laptop · WEBGL2 · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 0 | 0 | 0 | 0 | 0 | 50 ms (≤) | PASS |

## Simulare, tick și learning

| Metrică | Configurație | min | p50 | p95 | p99 | max | Buget | Verdict |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| închidere segment → activare learning p95 | laptop · WEBGPU · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 17.6 | 17.9 | 18.6 | 18.6 | 18.6 | 2000 ms (≤) | PASS |
| timp simulat / timp real activ | laptop · WEBGPU · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 0.99998 | 0.99998 | 0.99998 | 0.99998 | 0.99998 | 0.98 ratio (≥) | PASS |
| vehicule fizice păstrate | laptop · WEBGPU · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | — | — | — | — | — | fără buget | PASS |
| cleanup fără resurse deținute | laptop · WEBGPU · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | — | — | — | — | — | fără buget | PASS |
| închidere segment → activare learning p95 | laptop · WEBGL2 · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 17.6 | 18 | 32.2 | 32.2 | 32.2 | 2000 ms (≤) | PASS |
| timp simulat / timp real activ | laptop · WEBGL2 · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 0.99997 | 0.99998 | 0.99998 | 0.99998 | 0.99998 | 0.98 ratio (≥) | PASS |
| vehicule fizice păstrate | laptop · WEBGL2 · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | — | — | — | — | — | fără buget | PASS |
| cleanup fără resurse deținute | laptop · WEBGL2 · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | — | — | — | — | — | fără buget | PASS |

## Input

| Metrică | Configurație | min | p50 | p95 | p99 | max | Buget | Verdict |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| input → aplicarea comenzii p95 | laptop · WEBGPU · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 3.1 | 3.1 | 3.4 | 3.4 | 3.4 | 80 ms (≤) | PASS |
| input → aplicarea comenzii p95 | laptop · WEBGL2 · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30 | 2.5 | 2.7 | 3 | 3 | 3 | 80 ms (≤) | PASS |

## Memorie

| Metrică | Configurație | min | p50 | p95 | p99 | max | Buget | Verdict |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| heap JS al paginii (performance.memory) | laptop · WEBGPU · toate rulările comise | 45.124 | 64.7 | 87.318 | 87.318 | 87.318 | fără buget | REPORTED |
| vârf de bytes încărcați în recorder | recorder real peste 70 vehicule | 1.331 | 1.331 | 1.331 | 1.331 | 1.331 | 32 MiB (≤) | PASS |
| memoria exactă a paginii și a GPU | laptop | — | — | — | — | — | fără buget | NOT_MEASURED |

## Încărcare

| Metrică | Configurație | min | p50 | p95 | p99 | max | Buget | Verdict |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| JS+WASM critice transferate (build de producție) | build 2cce112c31cc · 204 artefacte | 7.388 | 7.388 | 7.388 | 7.388 | 7.388 | 8 MiB (≤) | PASS |
| pornire la prima comandă acceptată, cold p95 | joc complet | — | — | — | — | — | 12000 ms (≤) | NOT_MEASURED |

## Costul fiecărui sistem peste baseline

| Sistem | Cadență | Invocări/eșantion | Δ ms/invocare p95 | Δ ms/tick p95 | Δ ms/secundă simulată p95 | % din bugetul de tick | % din bugetul main-thread | Contoare reale | Eșantioane | Zgomot |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | --- |
| learning | o închidere de segment la fiecare 5 s simulate (două pe eșantion) | 2 | 5.885 | 0.02 | 1.177 | 0.25% | 0.1% | segments=2; activations=2 | 5 | peste zgomot |
| recorder | un apel pe tick; recorderul decimează intern la 20 Hz | 600 | 0.112 | 0.112 | 6.723 | 1.4% | 0.56% | peakChargedBytes=1395200; samplesRecorded=200 | 5 | peste zgomot |
| kpi | settle + review la fiecare 1 s simulată, snapshot agregat la 10 Hz | 120 | 0.134 | 0.027 | 1.61 | 0.34% | 0.14% | settlements=10; reviews=10 | 5 | peste zgomot |
| xp | fereastră activă de 30 s + citire la 10 Hz | 102 | 0.058 | 0.01 | 0.591 | 0.13% | 0.05% | windows=2; entries=2 | 5 | peste zgomot |
| challenges | advance per tick + o încercare completă la fiecare 10 s simulate | 603 | 0.023 | 0.023 | 1.36 | 0.29% | 0.12% | attempts=1; credits=1 | 5 | peste zgomot |
| destruction | advance per tick + un impact la fiecare 50 de tick-uri | 612 | 0.013 | 0.013 | 0.767 | 0.16% | 0.07% | impacts=12; objects=35; brokenObjects=7 | 5 | peste zgomot |

## Baseline înainte de optimizări

Captura `20261022T005309189Z` din 2026-10-22T01:06:04.388Z, commit `2d68b43c8cdf`, sourceHash `4df3a6ba76c6`.

Build de producție pe laptopul identificat (Ryzen 7 7735U / Radeon 680M), preset LOW fix, 1920×1080 CSS și intern, DPR 1, cinci repetări 30 s + 120 s; captură din 22 octombrie 2026, **înainte** de corecțiile 220 (priming înainte de warmup, context 044 la 10 Hz fazat, cache de rutare mărginit).

| Metrică | Valori pe repetări | Buget | Verdict |
| --- | ---: | ---: | --- |
| tick autoritar p95, workload maxim V1 30/40, WEBGPU | p50 7.6, p95 10.4, max 10.4 | ≤ 8 ms | FAIL |

baseline-ul documentat depășește bugetul (10.4 > 8); se păstrează ca dovadă a stării dinainte de optimizare

## Abateri

Niciuna dintre metricile măsurate nu depășește bugetul citat.

## Ce nu a putut fi măsurat

| Metrică | Motiv | Măsurat în schimb |
| --- | --- | --- |
| lucru GPU p95 (laptop · WEBGPU · LOW_FIXED_220_FLEET · 1920×1080 intern · maximum-30) | timer GPU indisponibil: unavailable: timer query unsupported; valoarea rămâne null, nu 0 | distribuțiile celorlalte metrici din aceeași configurație |
| memoria exactă a paginii și a GPU (laptop) | API-ul de memorie exactă (page/GPU) nu este disponibil; se raportează heap-ul JS și contoarele de ownership, fără însumarea categoriilor suprapuse | performance.memory.usedJSHeapSize și contoare de ownership |
| pornire la prima comandă acceptată, cold p95 (joc complet) | intrarea de producție src/main.ts nu compune o cursă completă (scenă de bootstrap); nu există „prima comandă acceptată” de măsurat fără a inventa pagina de joc | bytes reali ai build-ului de producție |

Verdictul acoperă numai metricile măsurate pe configurația fixată; gate-ul hardware al jocului complet rămâne NOT_VALIDATED.
