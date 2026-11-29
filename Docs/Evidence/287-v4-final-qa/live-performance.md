# PBI 287 — jocul live, FPS pe hardware real

- Revizie: `c2e04256ac927e5580b3bf48d3f0e03006719bc9`
- Build: dist production (1920×1080, DPR 1)
- Metodă: headed Chrome, production dist, real shell (Joacă), requestAnimationFrame p50/p95; shell costs from __v3Composition.read().shellCosts
- Rezultat: **29.9 FPS p50**, 27.7 FPS mediu (p50 33.4 ms, p95 50.1 ms, max 66.9 ms)
- Tick shell: p50 9.2 ms; world p50 6.9 ms

Limitări:
- O singură mașină și un singur profil de browser; nu înlocuiește un playtest cu participanți.
- Ecranul de start rămâne același build de producție; se măsoară doar fereastra de joc.
- Gate-ul 220 măsoară un harness de flotă cu cameră fixă, nu shell-ul complet.
