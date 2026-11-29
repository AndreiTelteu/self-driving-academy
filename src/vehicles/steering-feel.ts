import { KEYBOARD_MAPPING, keyboardSteeringFactor, mapKeyboardRates } from '../settings';
import type { ControlPreferences } from '../settings';

/**
 * 287 handling QA — one progressive steering shaper shared by the 025 keyboard filter and the live
 * composition. The authority grows with the square of the hold progress; releasing or changing
 * direction resets the hold. The ramp stretches with speed, while the existing speed envelope keeps
 * the maximum authority. Physics and tyre response are untouched.
 */
export const STEERING_FEEL_VERSION = '287-steering-feel-v1' as const;

export interface SteeringShape {
  readonly steering: number;
  readonly factor: number;
}

export interface SteeringFeel {
  readonly version: typeof STEERING_FEEL_VERSION;
  step(rawSteering: number, speedMps: number, dtSeconds: number): SteeringShape;
  setPreferences(value: ControlPreferences): void;
  clear(): void;
}

export function createSteeringFeel(value: ControlPreferences): SteeringFeel {
  let rates = mapKeyboardRates(value);
  let steering = 0;
  let holdSeconds = 0;
  let direction = 0;
  const referenceRise =
    (KEYBOARD_MAPPING.steeringRisePerSecond[0] + KEYBOARD_MAPPING.steeringRisePerSecond[1]) / 2;
  const assertInput = (raw: number, speedMps: number, dtSeconds: number): void => {
    if (!Number.isFinite(raw) || raw < -1 || raw > 1)
      throw new Error('Invalid steering feel command');
    if (!Number.isFinite(speedMps) || !Number.isFinite(dtSeconds) || dtSeconds <= 0)
      throw new Error('Invalid steering feel frame');
  };
  return Object.freeze({
    version: STEERING_FEEL_VERSION,
    step(rawSteering: number, speedMps: number, dtSeconds: number): SteeringShape {
      assertInput(rawSteering, speedMps, dtSeconds);
      const factor = keyboardSteeringFactor(rates, speedMps);
      const speedRatio = Math.min(Math.abs(speedMps) / KEYBOARD_MAPPING.attenuationSpeedMps, 1);
      const rampSeconds =
        ((KEYBOARD_MAPPING.steeringHoldRampSeconds * referenceRise) / rates.steeringRisePerSecond) *
        (1 + KEYBOARD_MAPPING.steeringHoldSpeedRamp * speedRatio);
      const nextDirection = Math.sign(rawSteering);
      const sameDirection = nextDirection !== 0 && nextDirection === direction;
      if (nextDirection === 0 || nextDirection !== direction) holdSeconds = 0;
      direction = nextDirection;
      if (nextDirection !== 0) holdSeconds = Math.min(holdSeconds + dtSeconds, 10);
      const progress = Math.min(holdSeconds / rampSeconds, 1);
      const authority =
        KEYBOARD_MAPPING.steeringHoldBaseAuthority +
        (1 - KEYBOARD_MAPPING.steeringHoldBaseAuthority) * progress * progress;
      // The speed envelope clamps an existing turn immediately; never retain yesterday's wider turn.
      steering = Math.max(-factor, Math.min(factor, steering));
      let target = rawSteering * factor * authority;
      // While the same direction is held, the progressive target can only grow the existing turn;
      // it never commands a smaller angle just because the hold clock advanced.
      if (sameDirection && steering * nextDirection > 0)
        target = nextDirection * Math.max(Math.abs(target), Math.abs(steering));
      const returning = target === 0 || steering * target < 0;
      const step =
        (returning ? rates.steeringReturnPerSecond : rates.steeringRisePerSecond) * dtSeconds;
      steering =
        steering < target ? Math.min(steering + step, target) : Math.max(steering - step, target);
      return Object.freeze({ steering, factor });
    },
    setPreferences(next: ControlPreferences): void {
      rates = mapKeyboardRates(next);
      steering = 0;
      holdSeconds = 0;
      direction = 0;
    },
    clear(): void {
      steering = 0;
      holdSeconds = 0;
      direction = 0;
    },
  });
}
