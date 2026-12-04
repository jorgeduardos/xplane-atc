import { z } from 'zod';
import type { AtcEngine } from '../../atc/AtcEngine';
import { slotText } from '../../atc/render';
import type { IssueOutcome } from '../../atc/types';
import type { ToolContext, ToolResult, ToolSpec } from './types';

// ATC tools (Phase 4). The model proposes; AtcEngine validates and renders
// the exact words. A rejected proposal returns the reasons, and the model
// answers "unable" or "stand by" instead of inventing an instruction.

const meta = (ctx: ToolContext, units: Record<string, string> = {}): ToolResult['meta'] => ({
  at: new Date(ctx.nowMs()).toISOString(),
  sources: ['engine'],
  units,
});

function engine(ctx: ToolContext): AtcEngine | null {
  return ctx.atc?.() ?? null;
}

function unavailable(ctx: ToolContext): ToolResult {
  return {
    ok: false,
    error: { code: 'atc_unavailable', message: 'The ATC engine is not running.' },
    meta: meta(ctx),
  };
}

const SPEAK =
  'Transmit `say` exactly as written, word for word. Add nothing before or after it (no "roger", "thanks", "got it", "readback correct").';

function outcome(ctx: ToolContext, o: IssueOutcome, tool = 'clearance'): ToolResult {
  if (!o.ok) {
    engine(ctx)?.noteRefusal(tool, o.reasons);
    return {
      ok: false,
      error: { code: 'rejected', message: o.reasons.join('; ') },
      data: o.say
        ? { say: o.say, instruction: SPEAK }
        : {
            reply:
              'Tell the pilot "unable", briefly. Never say "stand by" for this: nothing will follow. Do not issue any other instruction instead.',
          },
      meta: meta(ctx),
    };
  }
  const c = o.clearance;
  return {
    ok: true,
    data: {
      clearance_id: c.id,
      say: c.say,
      instruction: SPEAK,
      expect_readback: c.required,
      reissued: o.reissued,
      notes: c.notes,
    },
    meta: meta(ctx),
  };
}

const NoArgs = z.object({}).strict();

/** Keeps each tool's args typed, then widens for the router list. */
const spec = <A extends z.ZodType>(t: ToolSpec<A>): ToolSpec => t as unknown as ToolSpec;

export const ATC_TOOLS: ToolSpec[] = [
  spec({
    name: 'get_active_clearances',
    class: 'read',
    description:
      'What ATC has assigned this aircraft so far: IFR clearance, altitude, squawk, direct-to, and readback status of each clearance.',
    args: NoArgs,
    run: (_a, ctx) => {
      const e = engine(ctx);
      if (!e) return unavailable(ctx);
      return {
        ok: true,
        data: {
          active: e.active(),
          clearances: e
            .all()
            .slice(-6)
            .map((c) => ({
              id: c.id,
              kind: c.kind,
              status: c.status,
              issued_by: c.issuedBy.name,
              values: Object.fromEntries(Object.entries(c.slots).map(([k, s]) => [k, slotText(s)])),
              said: c.say,
            })),
        },
        meta: meta(ctx, { altitudeFt: 'ft', departureFreqKhz: 'kHz' }),
      };
    },
  }),
  spec({
    name: 'issue_ifr_clearance',
    class: 'mutation',
    description:
      'Issue the IFR clearance for the filed flight plan when the pilot on the ground requests it ("request IFR clearance", "ready to copy"). The engine builds the whole clearance (limit, route, altitude, departure frequency, squawk) from the flight plan and navdata. Also use it when the pilot asks you to say the clearance again.',
    args: NoArgs,
    run: (_a, ctx) => {
      const e = engine(ctx);
      return e ? outcome(ctx, e.issueIfrClearance(), 'IFR clearance') : unavailable(ctx);
    },
  }),
  spec({
    name: 'assign_altitude',
    class: 'mutation',
    description:
      'Assign a new altitude (climb, descend or maintain) when the pilot requests one or ATC needs to change it. The engine checks it and returns the words to say.',
    args: z
      .object({
        altitude_ft: z.number().int().min(0).max(60000).describe('Altitude in feet MSL, e.g. 5000'),
      })
      .strict(),
    run: (a, ctx) => {
      const e = engine(ctx);
      return e ? outcome(ctx, e.assignAltitude(a.altitude_ft), 'altitude') : unavailable(ctx);
    },
  }),
  spec({
    name: 'clear_direct',
    class: 'mutation',
    description:
      'Clear the aircraft direct to a waypoint ahead on its cleared route, e.g. when the pilot requests direct. The engine checks it and returns the words to say.',
    args: z
      .object({
        fix: z
          .string()
          .trim()
          .regex(/^[A-Za-z0-9]{2,7}$/, 'fix: 2-7 letters or digits')
          .describe('Waypoint identifier, e.g. as spelled in get_flight_plan'),
      })
      .strict(),
    run: (a, ctx) => {
      const e = engine(ctx);
      return e ? outcome(ctx, e.clearDirect(a.fix), 'direct') : unavailable(ctx);
    },
  }),
  spec({
    name: 'clear_for_takeoff',
    class: 'mutation',
    description:
      'Tower only: clear the aircraft for takeoff when it reports ready for departure. The engine checks the runway, the IFR clearance and the frequency, and returns the words to say.',
    args: NoArgs,
    run: (_a, ctx) => {
      const e = engine(ctx);
      return e ? outcome(ctx, e.clearTakeoff(), 'takeoff') : unavailable(ctx);
    },
  }),
  spec({
    name: 'clear_to_land',
    class: 'mutation',
    description:
      'Destination tower only: clear the aircraft to land when it checks in inbound or on final. The engine checks the runway and distance, and returns the words to say.',
    args: NoArgs,
    run: (_a, ctx) => {
      const e = engine(ctx);
      return e ? outcome(ctx, e.clearLanding(), 'landing') : unavailable(ctx);
    },
  }),
  spec({
    name: 'clear_approach',
    class: 'mutation',
    description:
      'Approach or center only: clear the aircraft for an instrument approach at its destination when the pilot requests one ("request the RNAV 14"). Leave approach empty for the filed approach. The engine checks that the approach starts at a published fix on the route ahead; if not, it gives radar vectors when MVA charts are imported. Returns the words to say.',
    args: z
      .object({
        approach: z
          .string()
          .trim()
          .max(40)
          .regex(/^[A-Za-z0-9 ()/-]*$/, 'approach: letters, digits, spaces')
          .nullable()
          .optional()
          .describe(
            'Approach as the pilot named it ("RNAV 14", "ILS 35") or its ident from get_approaches; null for the filed one',
          ),
      })
      .strict(),
    run: (a, ctx) => {
      const e = engine(ctx);
      return e ? outcome(ctx, e.clearApproach(a.approach || null), 'approach') : unavailable(ctx);
    },
  }),
  spec({
    name: 'vectors_to_final',
    class: 'mutation',
    description:
      'Approach or center only: when the pilot requests vectors ("request vectors for the RNAV 14", "vectors to final"). The engine plans the heading and altitude from the imported MVA charts and returns the words to say; it turns the aircraft onto final by itself later. Leave approach empty for the filed approach.',
    args: z
      .object({
        approach: z
          .string()
          .trim()
          .max(40)
          .regex(/^[A-Za-z0-9 ()/-]*$/, 'approach: letters, digits, spaces')
          .nullable()
          .optional()
          .describe('Approach as the pilot named it ("RNAV 14"), or null for the filed one'),
      })
      .strict(),
    run: (a, ctx) => {
      const e = engine(ctx);
      return e ? outcome(ctx, e.vectorsToFinal(a.approach || null), 'vectors') : unavailable(ctx);
    },
  }),
  spec({
    name: 'report_missed_approach',
    class: 'mutation',
    description:
      'Call when the pilot reports a missed approach or go-around while cleared for an approach. The engine cancels the approach and landing clearances and returns the words to say (from the tower, including the frequency change back to approach).',
    args: NoArgs,
    run: (_a, ctx) => {
      const e = engine(ctx);
      return e ? outcome(ctx, e.missedApproach(), 'missed approach') : unavailable(ctx);
    },
  }),
  spec({
    name: 'record_pilot_readback',
    class: 'mutation',
    description:
      'Call after EVERY pilot readback of a clearance or instruction. Fill only the values the pilot actually said (null for anything not said). The engine compares them with what was issued and returns what to say (a correction, "readback correct", or nothing).',
    args: z
      .object({
        altitude_ft: z
          .number()
          .int()
          .min(0)
          .max(60000)
          .nullable()
          .optional()
          .describe('Altitude the pilot read back, feet'),
        squawk: z
          .string()
          .regex(/^[0-9]{4}$/, 'squawk: 4 digits')
          .nullable()
          .optional()
          .describe('Squawk code the pilot read back, 4 digits'),
        frequency_mhz: z
          .number()
          .min(118)
          .max(137)
          .nullable()
          .optional()
          .describe('Frequency the pilot read back, MHz'),
        fix: z
          .string()
          .regex(/^[A-Za-z0-9]{2,7}$/)
          .nullable()
          .optional()
          .describe('Waypoint the pilot read back'),
        runway: z
          .string()
          .regex(/^[0-9]{1,2}\s?[LRClrc]?$/, 'runway: e.g. 17R')
          .nullable()
          .optional()
          .describe('Runway the pilot read back, e.g. 17R'),
        approach: z
          .string()
          .trim()
          .max(40)
          .regex(/^[A-Za-z0-9 ()/-]*$/)
          .nullable()
          .optional()
          .describe('Approach the pilot read back, e.g. "RNAV 14"'),
        heading_deg: z
          .number()
          .int()
          .min(1)
          .max(360)
          .nullable()
          .optional()
          .describe('Heading the pilot read back, degrees ("heading zero niner zero" = 90)'),
        transcript: z
          .string()
          .max(300)
          .nullable()
          .optional()
          .describe('What the pilot said, briefly'),
      })
      .strict(),
    run: (a, ctx) => {
      const e = engine(ctx);
      if (!e) return unavailable(ctx);
      const r = e.recordReadback(
        {
          altitudeFt: a.altitude_ft ?? null,
          squawk: a.squawk ?? null,
          frequencyKhz: a.frequency_mhz == null ? null : Math.round(a.frequency_mhz * 1000),
          fix: a.fix ?? null,
          runway: a.runway ?? null,
          approach: a.approach ?? null,
          headingDeg: a.heading_deg ?? null,
        },
        a.transcript ?? null,
      );
      if (!r)
        return {
          ok: true,
          data: {
            result: 'nothing_pending',
            say: null,
            instruction: 'No clearance is waiting for a readback. Answer normally.',
          },
          meta: meta(ctx),
        };
      return {
        ok: true,
        data: {
          result: r.result.kind,
          ...(r.result.kind === 'incorrect'
            ? { wrong: r.result.wrong, missing: r.result.missing }
            : {}),
          say: r.say,
          instruction:
            r.say === null ? 'Readback is correct. Say nothing: controllers stay silent.' : SPEAK,
        },
        // A correct readback needs no reply (only IFR clearances get "readback correct").
        ...(r.say === null ? { end_turn: true } : {}),
        meta: meta(ctx),
      };
    },
  }),
];
