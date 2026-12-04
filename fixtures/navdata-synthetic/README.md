# Synthetic navdata fixtures

Every identifier, frequency, coordinate and altitude in this folder is **invented** for parser
tests: ZZ*/QQ* idents in the open South Atlantic (around 30°S 20°W) that match no
real facility. They exist only to exercise the file formats; they are not aviation data and
must never be used outside tests (CLAUDE.md rule 1). Real-value checks run against the user's
installed X-Plane data in `tests/integration/installed-navdata.test.ts` (opt-in, `XPLANE_ROOT`).

atc.dat also has an invented center `SYNTH` (ZZZC, 133.000, lon -23..-21) for handoff tests.
earth_fix.dat has invented approach fixes ZZINT, ZZFAF, ZZHLD so the invented ZZAA R09 approach in CIFP resolves (approach-clearance tests).
