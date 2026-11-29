# PBI 287 — steering progresiv (input, 60 Hz)

- Rezultat: **PASS** (12/12 verificări)
- Revizie: `9e88f2850f44d67935419bf1ef877510b6fff50b`
- Model: progressive hold authority = base + (1-base)·(hold/ramp)²; ramp = 0.7 s × (2/rise) × (1 + 0.9·speed/35); release/direction change resets the hold; speed envelope unchanged

| viteză | envelope | 100 ms | 400 ms | 800 ms | spam max | spam mediu |
|---:|---:|---:|---:|---:|---:|---:|
| 0 m/s | 1.000 | 0.099 | 0.380 | 1.000 | 0.099 | 0.042 |
| 10 m/s | 0.967 | 0.089 | 0.261 | 0.813 | 0.089 | 0.039 |
| 20 m/s | 0.869 | 0.077 | 0.183 | 0.525 | 0.077 | 0.035 |
| 30 m/s | 0.706 | 0.061 | 0.124 | 0.327 | 0.061 | 0.027 |

Sensibilitate la 24 tick-uri (0/50/100): 0.1281 / 0.3804 / 0.8274.

Limitări:
- Deterministic input trace, not a human playtest.
- The physics/tyre response is unchanged; only the keyboard command envelope is measured here.
