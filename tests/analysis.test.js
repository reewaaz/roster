import { describe, it, expect } from 'vitest';
import { WEEKDAYS, validateRosterData } from '../modules/roster.js';
import { analyzeRoster, generateBalancedRoster } from '../modules/analysis.js';

const PEOPLE = [
  'Asha', 'Bikash', 'Chandra', 'Dipa', 'Esha', 'Firoz',
  'Gita', 'Hari', 'Isha', 'Jiban', 'Kabita', 'Laxmi',
];
const START = '2026-06-01';

function buildRoster({ skew = true } = {}) {
  const base = new Date(START + 'T00:00:00');
  const days = Array.from({ length: 28 }, (_, i) => {
    const dt = new Date(base.getTime() + i * 86400000);
    const day = WEEKDAYS[dt.getDay()];
    const sat = day === 'Sat';
    const dom = String(i + 1).padStart(2, '0');
    let ward;
    let nicu;
    let picu;
    let er;
    let second;
    let opd;
    if (skew) {
      /* Deliberately lopsided: a few people carry the 24h and OPD duties. */
      const pool = PEOPLE[2 + (i % (PEOPLE.length - 2))];
      ward = 'Asha';
      nicu = 'Bikash';
      picu = pool;
      er = sat ? '' : 'Dipa';
      second = PEOPLE[4 + (i % 4)];
      opd = sat ? '' : 'Firoz, Gita';
    } else {
      const a = PEOPLE[(i * 3) % PEOPLE.length];
      const b = PEOPLE[(i * 3 + 1) % PEOPLE.length];
      const c = PEOPLE[(i * 3 + 2) % PEOPLE.length];
      ward = a;
      nicu = b;
      picu = c;
      er = sat ? '' : PEOPLE[(i * 3 + 3) % PEOPLE.length];
      second = PEOPLE[(i * 3 + 4) % PEOPLE.length];
      opd = sat ? '' : `${PEOPLE[(i * 3 + 5) % PEOPLE.length]}, ${PEOPLE[(i * 3 + 6) % PEOPLE.length]}`;
    }
    return {
      date: `06-${dom}`,
      day,
      title: sat ? 'Saturday OFF' : '',
      ward,
      nicu,
      picu,
      er,
      second,
      opd,
      nagarHospital: '',
    };
  });
  return { month: 'Test 2083', startDate: START, days };
}

describe('analyzeRoster', () => {
  it('counts duties per person and exposes fairness stats', () => {
    const roster = buildRoster({ skew: true });
    const a = analyzeRoster(roster);
    expect(a.meta.month).toBe('Test 2083');
    expect(a.people.length).toBeGreaterThan(5);
    const asha = a.people.find((p) => p.name === 'Asha');
    expect(asha.byField.ward).toBe(28);
    expect(asha.duties24h).toBe(28);
    expect(asha.weightedLoad).toBe(84);
    expect(a.fairness.score).toBeGreaterThanOrEqual(0);
    expect(a.fairness.score).toBeLessThanOrEqual(100);
    expect(a.fairness.penalties.length).toBeGreaterThan(0);
    expect(a.issues.some((i) => i.type === 'imbalance-24h')).toBe(true);
    expect(a.suggestions.length).toBeGreaterThan(0);
  });

  it('flags post-24h rest clashes and double-bookings', () => {
    const roster = buildRoster({ skew: true });
    /* Asha is on 24h every single day -> post-24h clash and back-to-back 24h. */
    roster.days[1].er = 'Asha'; // also double-booked same day
    const a = analyzeRoster(roster);
    expect(a.metrics.post24Count).toBeGreaterThan(0);
    expect(a.metrics.consecutive24Count).toBeGreaterThan(0);
    expect(a.metrics.doubleBookingCount).toBeGreaterThan(0);
    const types = a.issues.map((i) => i.type);
    expect(types).toContain('rest');
    expect(types).toContain('consecutive-24h');
    expect(types).toContain('double-booking');
  });

  it('flags uncovered duty slots', () => {
    const roster = buildRoster({ skew: false });
    const workIdx = roster.days.findIndex((d) => !d.title);
    roster.days[workIdx].er = '';
    const a = analyzeRoster(roster);
    expect(a.coverageGaps.some((g) => g.field === 'er')).toBe(true);
    expect(a.issues.some((i) => i.type === 'coverage')).toBe(true);
  });

  it('flags spelling variants and merged names', () => {
    const roster = buildRoster({ skew: false });
    roster.days[0].nagarHospital = 'Ayush';
    roster.days[1].nagarHospital = 'Ayoush';
    roster.days[2].nagarHospital = 'Asha Bikash';
    const a = analyzeRoster(roster);
    const types = a.issues.map((i) => i.type);
    expect(types).toContain('name-variants');
    expect(types).toContain('merged-names');
  });

  it('gives a balanced synthetic roster a higher score than a lopsided one', () => {
    const lopsided = analyzeRoster(buildRoster({ skew: true }));
    const balanced = analyzeRoster(buildRoster({ skew: false }));
    expect(balanced.fairness.score).toBeGreaterThan(lopsided.fairness.score);
  });
});

describe('generateBalancedRoster', () => {
  it('produces a valid, balanced, rest-safe draft that beats the original', () => {
    const roster = buildRoster({ skew: true });
    const before = analyzeRoster(roster);
    const snapshot = JSON.stringify(roster);
    const draft = generateBalancedRoster(roster, { seed: 7, restarts: 12 });
    const after = analyzeRoster(draft);

    expect(JSON.stringify(roster)).toBe(snapshot); // input untouched
    expect(validateRosterData(draft)).toBeNull();
    expect(after.metrics.post24Count).toBe(0);
    expect(after.metrics.doubleBookingCount).toBe(0);
    expect(after.metrics.coverageGapCount).toBe(0);
    expect(after.fairness.score).toBeGreaterThan(before.fairness.score);
    expect(after.fairness.score).toBeGreaterThanOrEqual(85);

    /* Coverage shape per day is preserved (dates/titles/OPD team sizes). */
    draft.days.forEach((d, i) => {
      expect(d.date).toBe(roster.days[i].date);
      expect(d.day).toBe(roster.days[i].day);
      expect(d.title).toBe(roster.days[i].title);
      const origOpd = roster.days[i].opd ? roster.days[i].opd.split(/,\s*/).length : 0;
      const newOpd = d.opd ? d.opd.split(/,\s*/).length : 0;
      expect(newOpd).toBe(origOpd);
      expect(!!d.er).toBe(!!roster.days[i].er);
      expect(!!d.ward).toBe(!!roster.days[i].ward);
    });
  });

  it('is deterministic for a fixed seed', () => {
    const roster = buildRoster({ skew: true });
    const a = generateBalancedRoster(roster, { seed: 42, restarts: 6 });
    const b = generateBalancedRoster(roster, { seed: 42, restarts: 6 });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});
