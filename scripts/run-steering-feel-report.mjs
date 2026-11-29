import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createKeyboardFilter } from '../src/vehicles/keyboard-filter.ts';
import {
  createDefaultSettings,
  keyboardSteeringFactor,
  mapKeyboardRates,
} from '../src/settings/index.ts';
import { createCompositionWorld, createV3Composition } from '../src/app/index.ts';

/**
 * PBI 287 handling QA: deterministic steering-feel trace.
 *
 * Runs the real 025 keyboard filter at 60 Hz for held presses, taps and slider extremes. The report
 * proves that a short tap gets less authority than a hold, that spam cannot out-turn a hold, and that
 * the ramp stretches with speed. It is an input-contract probe, not a playtest.
 */
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const evidence = join(root, 'Docs', 'Evidence', '287-v4-final-qa');
const jsonFile = join(evidence, 'steering-feel.json');
const markdownFile = join(evidence, 'steering-feel.md');
const context = Object.freeze({
  schemaVersion: 1,
  units: 'SI',
  sessionId: 'controller-287-steering',
  worldEpoch: 0,
});
const defaults = createDefaultSettings('287-steering').input.control;
const frame = (tick, speedMps) => ({ tick, dtSeconds: 1 / 60, speedMps });

function trace(control, speedMps, pattern) {
  const filter = createKeyboardFilter(context, 'car', control);
  const values = [];
  let tick = 0;
  try {
    for (const step of pattern) {
      filter.setAction('steerRight', step.pressed);
      for (let index = 0; index < step.ticks; index += 1) {
        tick += 1;
        values.push(filter.step(frame(tick, speedMps)).command.steering);
      }
    }
  } finally {
    filter.dispose();
  }
  return values;
}

const hold = (ticks) => [{ pressed: true, ticks }];
const tapPattern = (repeats) => {
  const pattern = [];
  for (let repeat = 0; repeat < repeats; repeat += 1)
    pattern.push({ pressed: true, ticks: 6 }, { pressed: false, ticks: 6 });
  return pattern;
};
const speeds = [0, 10, 20, 30];
const holdsMs = [50, 100, 200, 400, 600, 800, 1200];
const rows = [];
for (const speed of speeds) {
  const rates = mapKeyboardRates(defaults);
  const envelope = keyboardSteeringFactor(rates, speed);
  const holds = {};
  for (const ms of holdsMs) {
    const values = trace(defaults, speed, hold(Math.round((ms / 1000) * 60)));
    holds[ms] = +values.at(-1).toFixed(4);
  }
  const spam = trace(defaults, speed, tapPattern(5));
  rows.push({
    speedMps: speed,
    envelope: +envelope.toFixed(4),
    holds,
    spam: {
      max: +Math.max(...spam).toFixed(4),
      average: +(spam.reduce((sum, value) => sum + value, 0) / spam.length).toFixed(4),
    },
    releaseReset: (() => {
      const values = trace(defaults, speed, [
        { pressed: true, ticks: 12 },
        { pressed: false, ticks: 6 },
        { pressed: true, ticks: 1 },
      ]);
      return +values.at(-1).toFixed(4);
    })(),
  });
}
const sensitivity = {};
for (const value of [0, 50, 100]) {
  const control = { ...defaults, steeringSensitivity: value };
  const values = trace(control, 0, hold(24));
  sensitivity[value] = +values.at(-1).toFixed(4);
}
const liveWorld = createCompositionWorld();
const liveModel = createV3Composition({
  layout: liveWorld.layout,
  start: liveWorld.spawn,
  control: defaults,
  context: Object.freeze({
    schemaVersion: 1,
    units: 'SI',
    sessionId: '287-steering-live',
    worldEpoch: 1,
  }),
  vehicles: liveWorld.vehicles,
});
let liveFrame;
liveModel.requestEntry('taxi-01');
liveModel.step({ tick: 1 });
liveModel.port.setAction('steerRight', true);
liveFrame = liveModel.step({ tick: 2 });
const liveFirst = liveFrame.vehicleCommand?.steering ?? null;
for (let tick = 3; tick <= 50; tick += 1) liveFrame = liveModel.step({ tick });
const liveHeld = liveFrame.vehicleCommand?.steering ?? null;
liveModel.port.setAction('steerRight', false);
for (let tick = 51; tick <= 81; tick += 1) liveFrame = liveModel.step({ tick });
const liveReleased = liveFrame.vehicleCommand?.steering ?? null;
liveModel.dispose();
const live = { first: liveFirst, held: liveHeld, released: liveReleased };

const repeat = trace(defaults, 0, hold(48));
const repeatAgain = trace(defaults, 0, hold(48));
const deterministic = repeat.every((value, index) => value === repeatAgain[index]);
const low = rows.find((row) => row.speedMps === 0);
const high = rows.find((row) => row.speedMps === 30);
const checks = [
  ['tap-100ms-light', low.holds[100] < 0.15, `${low.holds[100]} < 0.15`],
  ['hold-800ms-full', low.holds[800] > 0.9, `${low.holds[800]} > 0.9`],
  ['hold-vs-tap', low.holds[800] > low.holds[100] * 4, `${low.holds[800]} > 4 × ${low.holds[100]}`],
  ['spam-cannot-out-turn', low.spam.average < low.holds[800] / 10, `${low.spam.average}`],
  [
    'high-speed-slower-tap',
    high.holds[100] < low.holds[100],
    `${high.holds[100]} < ${low.holds[100]}`,
  ],
  [
    'high-speed-slower-hold',
    high.holds[800] < low.holds[800],
    `${high.holds[800]} < ${low.holds[800]}`,
  ],
  [
    'envelope-respected',
    rows.every((row) => Object.values(row.holds).every((value) => value <= row.envelope + 1e-12)),
    'every command within the speed envelope',
  ],
  [
    'sensitivity-monotonic',
    sensitivity[100] > sensitivity[50] && sensitivity[50] > sensitivity[0],
    `${sensitivity[0]} < ${sensitivity[50]} < ${sensitivity[100]}`,
  ],
  ['deterministic', deterministic, 'two identical 800 ms traces are byte-equal'],
  [
    'live-composition-first-tick-light',
    live.first !== null && live.first < 0.2,
    String(live.first),
  ],
  ['live-composition-hold-full', live.held !== null && live.held > 0.9, String(live.held)],
  ['live-composition-release-zero', live.released === 0, String(live.released)],
];
const failed = checks.filter(([, pass]) => !pass);
const result = {
  version: '287-steering-feel-v1',
  generatedAt: new Date().toISOString(),
  commit: (() => {
    try {
      return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    } catch {
      return null;
    }
  })(),
  status: failed.length === 0 ? 'PASS' : 'FAIL',
  model:
    'progressive hold authority = base + (1-base)·(hold/ramp)²; ramp = 0.6 s × (2/rise) × (1 + 1.1·speed/35); release/direction change resets the hold; speed envelope unchanged',
  rows,
  sensitivity,
  live,
  checks: checks.map(([id, pass, detail]) => ({ id, status: pass ? 'PASS' : 'FAIL', detail })),
  limitations: [
    'Deterministic input trace, not a human playtest.',
    'The physics/tyre response is unchanged; only the keyboard command envelope is measured here.',
  ],
};
await mkdir(evidence, { recursive: true });
await writeFile(jsonFile, JSON.stringify(result, null, 2) + '\n');
const table = [
  '| viteză | envelope | 100 ms | 400 ms | 800 ms | spam max | spam mediu |',
  '|---:|---:|---:|---:|---:|---:|---:|',
  ...rows.map(
    (row) =>
      `| ${row.speedMps} m/s | ${row.envelope.toFixed(3)} | ${row.holds[100].toFixed(3)} | ${row.holds[400].toFixed(3)} | ${row.holds[800].toFixed(3)} | ${row.spam.max.toFixed(3)} | ${row.spam.average.toFixed(3)} |`,
  ),
];
await writeFile(
  markdownFile,
  [
    '# PBI 287 — steering progresiv (input, 60 Hz)',
    '',
    `- Rezultat: **${result.status}** (${checks.filter(([, pass]) => pass).length}/${checks.length} verificări)`,
    `- Revizie: \`${result.commit}\``,
    `- Model: ${result.model}`,
    '',
    ...table,
    '',
    `Sensibilitate la 24 tick-uri (0/50/100): ${sensitivity[0]} / ${sensitivity[50]} / ${sensitivity[100]}.`,
    '',
    'Limitări:',
    ...result.limitations.map((line) => `- ${line}`),
    '',
  ].join('\n'),
);
console.log(JSON.stringify({ status: result.status, checks: result.checks }, null, 2));
if (failed.length > 0) process.exitCode = 1;
