# PBI 287 — steering progresiv (input, 60 Hz)

- Rezultat: **PASS** (12/12 verificări)
- Revizie: `eb420c5ee5c06986ffce5da624ff564c017f3bed`
- Model: progressive hold authority = base + (1-base)·(hold/ramp)²; ramp = 0.6 s × (2/rise) × (1 + 1.1·speed/35); release/direction change resets the hold; speed envelope unchanged

| viteză | envelope | 100 ms | 400 ms | 800 ms | spam max | spam mediu |
|---:|---:|---:|---:|---:|---:|---:|
| 0 m/s | 1.000 | 0.106 | 0.489 | 1.000 | 0.106 | 0.044 |
| 10 m/s | 0.967 | 0.092 | 0.306 | 0.967 | 0.092 | 0.040 |
| 20 m/s | 0.869 | 0.078 | 0.204 | 0.606 | 0.078 | 0.035 |
| 30 m/s | 0.706 | 0.061 | 0.133 | 0.362 | 0.061 | 0.028 |

Sensibilitate la 24 tick-uri (0/50/100): 0.1454 / 0.4889 / 0.9689.

Limitări:
- Deterministic input trace, not a human playtest.
- The physics/tyre response is unchanged; only the keyboard command envelope is measured here.
