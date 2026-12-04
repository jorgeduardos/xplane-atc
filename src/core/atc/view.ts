// Dependency-free ATC view types so the renderer can import them
// (type imports reaching navdata would pull node:sqlite into svelte-check).

/** What the controller currently expects of the aircraft. */
export interface ActiveAssignments {
  clearedTo: string | null;
  altitudeFt: number | null;
  squawk: string | null;
  directTo: string | null;
  departureFreqKhz: number | null;
  /** Facility ATC last told the pilot to contact, until the pilot checks in. */
  contact: { name: string; khz: number } | null;
  runway: string | null;
  /** Assigned radar heading (magnetic) until the aircraft is established or cleared direct. */
  headingDeg: number | null;
  /** Cleared approach (published name) and where it starts (null = established on final via vectors). */
  approach: { name: string; fix: string | null } | null;
  /** Altitude monitoring is off: flying a published approach or missed approach. */
  onProcedure: boolean;
}

export interface AtcView {
  active: ActiveAssignments;
  clearances: {
    id: string;
    kind:
      | 'ifr_clearance'
      | 'altitude'
      | 'direct'
      | 'frequency'
      | 'takeoff'
      | 'landing'
      | 'approach'
      | 'missed_approach'
      | 'heading';
    status: string;
    issuedBy: string;
    issuedAtMs: number;
    say: string;
    readbacks: number;
  }[];
  /** Why ATC did not do something it normally would (no frequency, refused clearance…). */
  notes: string[];
}
