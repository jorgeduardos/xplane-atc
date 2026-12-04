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
}

export interface AtcView {
  active: ActiveAssignments;
  clearances: {
    id: string;
    kind: 'ifr_clearance' | 'altitude' | 'direct' | 'frequency' | 'takeoff' | 'landing';
    status: string;
    issuedBy: string;
    issuedAtMs: number;
    say: string;
    readbacks: number;
  }[];
}
