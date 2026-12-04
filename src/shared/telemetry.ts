import { z } from 'zod';

// Normalized, simulator-agnostic telemetry. The zod schema is the source of
// truth; see ARCHITECTURE.md §4.3. Units are part of every field name.
// `null` always means "not available from the simulator", never zero.

const num = z.number().finite();
const nnum = num.nullable();

export const XpdrModeSchema = z.enum([
  'off',
  'standby',
  'on',
  'alt',
  'test',
  'ground',
  'ta',
  'tara',
  'unknown',
]);
export type XpdrMode = z.infer<typeof XpdrModeSchema>;

const ComRadioSchema = z.object({
  activeKhz: nnum,
  standbyKhz: nnum,
  powered: z.boolean().nullable(),
});

export const NormalizedTelemetrySchema = z.object({
  seq: z.number().int().nonnegative(),
  source: z.enum(['xplane-web', 'mock', 'replay']),
  t: z.object({
    monoMs: num,
    epochMs: num,
    simZuluSec: nnum,
    simLocalDateDays: nnum,
  }),
  quality: z.object({
    ageMs: num,
    stale: z.boolean(),
    missing: z.array(z.string()),
    paused: z.boolean(),
    simSpeed: num,
    groundSpeedMultiplier: num,
  }),
  aircraft: z.object({
    icaoType: z.string().nullable(),
    tailNumber: z.string().nullable(),
    uiName: z.string().nullable(),
  }),
  position: z.object({
    latDeg: num,
    lonDeg: num,
    altMslTrueFt: num,
    altIndicatedFt: nnum,
    altPressureFt: nnum,
    altAglFt: num,
    vsFpm: nnum,
  }),
  attitude: z.object({ pitchDeg: nnum, rollDeg: nnum, slipDeg: nnum }),
  motion: z.object({
    headingTrueDeg: num,
    headingMagDeg: nnum,
    trackTrueDeg: nnum,
    trackMagDeg: nnum,
    magVarDeg: nnum,
    gsKt: num,
    iasKt: nnum,
    tasKt: nnum,
  }),
  state: z.object({
    onGround: z.boolean(),
    gearDownRatio: nnum,
    enginesRunning: z.array(z.boolean()),
  }),
  radios: z.object({
    com1: ComRadioSchema,
    com2: ComRadioSchema,
    txSelect: z.enum(['com1', 'com2', 'unknown']),
    nav1Khz: nnum,
    nav2Khz: nnum,
    xpdr: z.object({ code: z.string().nullable(), mode: XpdrModeSchema }),
    altimeterInHg: nnum,
  }),
  nav: z.object({
    hsiSource: z.enum(['nav1', 'nav2', 'gps1', 'gps2', 'unknown']),
    gps: z.object({
      activeWaypointId: z.string().nullable(),
      distNm: nnum,
      bearingMagDeg: nnum,
      xtkDots: nnum,
    }),
    cdiDots: nnum,
    gsDots: nnum,
    obsMagDeg: nnum,
    autopilot: z.object({
      engaged: z.boolean().nullable(),
      lateralMode: nnum,
      verticalMode: nnum,
      selectedAltFt: nnum,
      approachStatus: nnum,
      gsStatus: nnum,
    }),
  }),
  environment: z.object({
    windDirTrueDeg: nnum,
    windKt: nnum,
    /** Surface layer (layer 0) of the sim's wind model near the aircraft. */
    surfaceWindDirTrueDeg: nnum,
    surfaceWindKt: nnum,
    visibilitySm: nnum,
    oatC: nnum,
    qnhInHg: nnum,
  }),
});

export type NormalizedTelemetry = z.infer<typeof NormalizedTelemetrySchema>;
