# Synthetic MVA fixture

`ZZZ_MVA_FUS3.xml` has the structure of the FAA AIXM 5.1 MVA files (D-008), but
every value is **invented**: facility "ZZZ", three sectors in the open South
Atlantic test area (around 30°S 20°W):
- A: 2000 ft, square lon -21..-19, lat -31..-29, with a hole lon -20.5..-19.5, lat -30.5..-29.5
- B: 3500 ft, fills the hole
- C: 2500 ft, lon -19..-18, lat -31..-29

Coordinates are in CRS84 lon-lat order, as in the FAA files. Not aviation data (CLAUDE.md rule 1).
