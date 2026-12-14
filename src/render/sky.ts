/**
 * Light over the garden through the day.
 *
 * One key light (the sun by day, the moon by night) plus ambient light from
 * the sky and a little bounce from the ground. The sun rises upper-left,
 * passes overhead and sets upper-right, so shadows always fall towards the
 * viewer — the way relief reads most naturally on a screen.
 *
 * Exposure is set automatically so that open, level sand always lands on a
 * chosen brightness for the hour; what changes through the day is the
 * character of the light — its colour, its angle, how deep the shadows are.
 */

export type Vec3 = [number, number, number];

export interface Lighting {
  /** Unit vector from the ground towards the key light (x right, y down, z up). */
  dir: Vec3;
  /** Key light radiance, linear RGB. */
  key: Vec3;
  /** Ambient light arriving from above, linear RGB. */
  sky: Vec3;
  /** Ambient light bounced from below, linear RGB. */
  ground: Vec3;
  /** Angular softness of shadow edges (radians, roughly the light's apparent size). */
  softness: number;
  exposure: number;
  /** 0 by day … 1 in the dead of night. */
  night: number;
}

const DEG = Math.PI / 180;
export const SUNRISE = 5.5;
export const SUNSET = 18.5;

/** Luminance of the sand's base colour (see the scene shader). */
const SAND_LUMA = 0.58;

function smoothstep(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

function mix(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function mix3(a: Vec3, b: Vec3, t: number): Vec3 {
  return [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)];
}

function scale3(a: Vec3, s: number): Vec3 {
  return [a[0] * s, a[1] * s, a[2] * s];
}

function luminance(c: Vec3): number {
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

function direction(azimuthDeg: number, elevationDeg: number): Vec3 {
  const az = azimuthDeg * DEG;
  const el = elevationDeg * DEG;
  return [Math.cos(az) * Math.cos(el), Math.sin(az) * Math.cos(el), Math.sin(el)];
}

/** Wrap any number of hours into [0, 24). */
export function wrapHour(hour: number): number {
  return ((hour % 24) + 24) % 24;
}

/** Lighting for a time of day given in hours (0…24, fractional). */
export function lightingAt(hourOfDay: number): Lighting {
  const hour = wrapHour(hourOfDay);

  // ── Sun ────────────────────────────────────────────────────────────
  const arc = Math.min(1, Math.max(0, (hour - SUNRISE) / (SUNSET - SUNRISE)));
  const elevation = 7 + 38 * Math.sin(Math.PI * arc);
  const azimuth = 204 + 132 * arc;
  // Strength fades in over the first hour of the day and out over the last.
  const sunUp = smoothstep(SUNRISE, SUNRISE + 1, hour) * (1 - smoothstep(SUNSET - 1, SUNSET, hour));
  // Low sun is amber, high sun a warm white.
  const low = 1 - smoothstep(9, 34, elevation);
  const sunColor = mix3([1.0, 0.9, 0.76], [1.0, 0.58, 0.27], low);
  const sunKey = scale3(sunColor, sunUp * mix(1.0, 1.8, low));

  // ── Moon ───────────────────────────────────────────────────────────
  const moonUp =
    1 -
    smoothstep(SUNRISE - 1.2, SUNRISE - 0.1, hour) +
    smoothstep(SUNSET + 0.1, SUNSET + 1.2, hour);
  const moonKey = scale3([0.52, 0.66, 1.0], 0.085 * moonUp);

  const useSun = luminance(sunKey) >= luminance(moonKey);
  const dir = useSun ? direction(azimuth, elevation) : direction(300, 42);
  const key = useSun ? sunKey : moonKey;

  // ── Sky ────────────────────────────────────────────────────────────
  // Deep blue at night, rose and violet around dawn and dusk, clear blue by day.
  const daylight =
    smoothstep(SUNRISE - 0.9, SUNRISE + 0.8, hour) *
    (1 - smoothstep(SUNSET - 0.8, SUNSET + 0.9, hour));
  const daySky = mix3([0.2, 0.245, 0.33], [0.2, 0.2, 0.33], low);
  const sky = mix3([0.012, 0.019, 0.042], daySky, daylight);
  const ground = scale3(mix3(sky, key, 0.25), 0.3);

  // ── Exposure ───────────────────────────────────────────────────────
  // Bright at noon, hushed at the ends of the day, dim but legible at night.
  const night = 1 - daylight;
  const dusk = mix(0.115, 0.23, smoothstep(0, 1, daylight));
  const mood = mix(dusk, 0.4 - 0.05 * low, sunUp);
  const flat = luminance([
    key[0] * dir[2] + sky[0],
    key[1] * dir[2] + sky[1],
    key[2] * dir[2] + sky[2],
  ]);
  const exposure = mood / (SAND_LUMA * flat);

  return { dir, key, sky, ground, softness: useSun ? 0.05 : 0.1, exposure, night };
}

/** The current local time as fractional hours. */
export function hourNow(date = new Date()): number {
  return date.getHours() + date.getMinutes() / 60 + date.getSeconds() / 3600;
}
