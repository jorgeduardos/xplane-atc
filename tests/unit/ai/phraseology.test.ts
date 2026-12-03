import { describe, expect, it } from 'vitest';
import {
  digits,
  spokenAltimeter,
  spokenAltitude,
  spokenCallsign,
  spokenFlightLevel,
  spokenFrequency,
  spokenHeading,
  spokenMiles,
} from '../../../src/core/atc/phraseology';

// Spoken forms per ATC_ENGINE §6 (FAA number pronunciation).
describe('phraseology spoken forms', () => {
  it('altitudes', () => {
    expect(spokenAltitude(3000)).toBe('three thousand');
    expect(spokenAltitude(3500)).toBe('three thousand five hundred');
    expect(spokenAltitude(10000)).toBe('one zero thousand');
    expect(spokenAltitude(12500)).toBe('one two thousand five hundred');
    expect(spokenAltitude(800)).toBe('eight hundred');
    expect(spokenAltitude(9000)).toBe('niner thousand');
    expect(spokenAltitude(3040)).toBe('three thousand'); // rounded to 100 ft
  });

  it('flight levels, headings, squawks', () => {
    expect(spokenFlightLevel(180)).toBe('flight level one eight zero');
    expect(spokenHeading(90)).toBe('zero niner zero');
    expect(spokenHeading(360)).toBe('three six zero');
    expect(spokenHeading(0)).toBe('three six zero');
    expect(digits('4521')).toBe('four five two one');
  });

  it('frequencies drop trailing zeros only', () => {
    expect(spokenFrequency(119700)).toBe('one one niner point seven');
    expect(spokenFrequency(125000)).toBe('one two five point zero');
    expect(spokenFrequency(125025)).toBe('one two five point zero two five');
    expect(spokenFrequency(118050)).toBe('one one eight point zero five');
  });

  it('callsigns, altimeter, miles', () => {
    expect(spokenCallsign('N31634')).toBe('November three one six three four');
    expect(spokenAltimeter(30.01)).toBe('three zero zero one');
    expect(spokenAltimeter(29.92)).toBe('two niner niner two');
    expect(spokenMiles(12.4)).toBe('one two miles');
    expect(spokenMiles(1)).toBe('one mile');
  });
});
