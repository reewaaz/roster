/* Roster Analysis + balanced draft generator.
   Pure analysis helpers live at the top (no DOM) so they can be unit-tested;
   the modal UI at the bottom wires the "Roster Analysis" settings button. */
import { getRoster, getMeta, saveRoster, deriveDayType, validateRosterData } from './roster.js';
import {
  getLocalRosterCache, listStoreRosters, fetchStoreRoster, rosterFileName, parseMonthYear,
} from './rosters.js';
import { triggerHaptic, showToast, escapeHtml } from './utils.js';

export const DUTY_FIELDS = [
  { key: 'ward', label: 'Ward/ER 24h', short: 'Ward', weight: 3, is24h: true, single: true },
  { key: 'nicu', label: 'NICU 24h', short: 'NICU', weight: 3, is24h: true, single: true },
  { key: 'picu', label: 'PICU 24h', short: 'PICU', weight: 3, is24h: true, single: true },
  { key: 'er', label: 'ER Day', short: 'ER', weight: 2, is24h: false, single: true },
  { key: 'second', label: '2nd On Call', short: '2nd', weight: 1.5, is24h: false, single: true },
  { key: 'opd', label: 'OPD', short: 'OPD', weight: 1, is24h: false, single: false },
  { key: 'nagarHospital', label: 'Nagar Hospital', short: 'Nagar', weight: 1.5, is24h: false, single: true },
];

const FIELD_BY_KEY = Object.fromEntries(DUTY_FIELDS.map((f) => [f.key, f]));

function splitNames(value) {
  if (value == null) return [];
  const s = String(value).trim();
  if (!s || s === '—') return [];
  return s.split(/,\s*/).map((n) => n.trim()).filter((n) => n && n !== '—');
}

function isOffDay(day) {
  if (!day) return false;
  if (day.type === 'post-off') return true;
  return deriveDayType(day) === 'off';
}

function isHolidayOrWeekend(day) {
  if (!day) return false;
  if (day.day === 'Sat') return true;
  const title = String(day.title || '').trim();
  return !!title && !/off/i.test(title);
}

function round1(n) { return Math.round(n * 10) / 10; }
function pct(n) { return Math.round(n * 100); }

function distribution(values) {
  if (!values.length) return { mean: 0, std: 0, cv: 0, min: 0, max: 0, range: 0 };
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length;
  const std = Math.sqrt(variance);
  return {
    mean,
    std,
    cv: mean > 0 ? std / mean : 0,
    min: Math.min(...values),
    max: Math.max(...values),
    range: Math.max(...values) - Math.min(...values),
  };
}

function editDistance(a, b) {
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

function normalizedName(name) {
  return String(name || '').toLowerCase().replace(/[^a-z]/g, '');
}

/* ---- CORE ANALYSIS ---- */

export function analyzeRoster(rosterData, options = {}) {
  const days = Array.isArray(rosterData && rosterData.days) ? rosterData.days : [];
  const meta = {
    month: (rosterData && rosterData.month) || (options.label || 'Roster'),
    startDate: (rosterData && rosterData.startDate) || '',
    days: days.length,
  };

  const peopleMap = new Map();
  const getPerson = (name) => {
    if (!peopleMap.has(name)) {
      const byField = {};
      DUTY_FIELDS.forEach((f) => { byField[f.key] = 0; });
      peopleMap.set(name, {
        name,
        byField,
        totalAssignments: 0,
        weightedLoad: 0,
        duties24h: 0,
        weekendDuties: 0,
        dayFields: new Map(),
      });
    }
    return peopleMap.get(name);
  };

  const dayFieldNames = []; // [{ field: Set(names) }]
  const roleFilledDays = {};
  DUTY_FIELDS.forEach((f) => { roleFilledDays[f.key] = 0; });

  const duplicateCellEntries = [];
  const multiNameSingleFields = [];

  days.forEach((day, index) => {
    const perDay = {};
    const off = isOffDay(day);
    const titleUpper = String((day && day.title) || '').trim().toUpperCase();
    DUTY_FIELDS.forEach((fd) => {
      let names = splitNames(day && day[fd.key]);
      if (fd.key === 'opd') {
        if (off) names = [];
        else names = names.filter((n) => !(titleUpper && n.toUpperCase() === titleUpper));
      }
      const unique = [];
      names.forEach((n) => {
        if (unique.includes(n)) duplicateCellEntries.push({ date: day.date, field: fd.key, name: n });
        else unique.push(n);
      });
      if (fd.single && unique.length > 1) {
        multiNameSingleFields.push({ date: day.date, field: fd.key, names: unique });
      }
      perDay[fd.key] = unique;
      if (unique.length) roleFilledDays[fd.key] += 1;
      unique.forEach((name) => {
        const p = getPerson(name);
        p.byField[fd.key] += 1;
        p.totalAssignments += 1;
        p.weightedLoad += fd.weight;
        if (fd.is24h) p.duties24h += 1;
        if (isHolidayOrWeekend(day)) p.weekendDuties += 1;
        if (!p.dayFields.has(index)) p.dayFields.set(index, []);
        p.dayFields.get(index).push(fd.key);
      });
    });
    dayFieldNames.push(perDay);
  });

  const people = [...peopleMap.values()].map((p) => {
    p.weightedLoad = round1(p.weightedLoad);
    return p;
  });

  /* Occurrence collectors */
  const post24 = [];
  const consecutive24 = [];
  const doubleBookings = [];
  const had24 = (person, index) => {
    const fields = person.dayFields.get(index) || [];
    return fields.some((f) => FIELD_BY_KEY[f].is24h);
  };

  people.forEach((p) => {
    for (let i = 0; i < days.length; i++) {
      const fields = p.dayFields.get(i) || [];
      if (fields.length > 1) {
        doubleBookings.push({
          date: days[i].date,
          name: p.name,
          fields: fields.slice(),
          labels: fields.map((f) => FIELD_BY_KEY[f].label),
          has24: fields.some((f) => FIELD_BY_KEY[f].is24h),
        });
      }
      if (i > 0 && had24(p, i - 1) && fields.length) {
        post24.push({
          date: days[i].date,
          prevDate: days[i - 1].date,
          name: p.name,
          fields: fields.slice(),
          labels: fields.map((f) => FIELD_BY_KEY[f].label),
        });
      }
      if (i > 0 && had24(p, i - 1) && fields.some((f) => FIELD_BY_KEY[f].is24h)) {
        consecutive24.push({
          date: days[i].date,
          prevDate: days[i - 1].date,
          name: p.name,
          fields: fields.filter((f) => FIELD_BY_KEY[f].is24h),
        });
      }
    }
  });

  /* Coverage gaps */
  const coverageGaps = [];
  const unusedRoles = [];
  DUTY_FIELDS.forEach((fd) => {
    const filled = roleFilledDays[fd.key];
    if (filled === 0) {
      if (fd.key !== 'nagarHospital') unusedRoles.push(fd);
      return;
    }
    if (fd.key === 'nagarHospital') return; // optional posting
    const expected = [];
    days.forEach((day, i) => {
      if ((fd.key === 'er' || fd.key === 'opd')
        && (isOffDay(day) || String((day && day.title) || '').trim())) return;
      if (!dayFieldNames[i][fd.key].length) expected.push(day.date);
    });
    if (expected.length) coverageGaps.push({ field: fd.key, label: fd.label, dates: expected });
  });

  /* Name quality checks */
  const names = people.map((p) => p.name);
  const nameByLower = new Map(names.map((n) => [n.toLowerCase(), n]));
  const mergedIssues = [];
  const mergedNameSet = new Set();
  names.forEach((name) => {
    const parts = name.trim().split(/\s+/);
    if (parts.length < 2) return;
    for (let k = 1; k < parts.length; k++) {
      const left = parts.slice(0, k).join(' ');
      const right = parts.slice(k).join(' ');
      if (nameByLower.has(left.toLowerCase()) && nameByLower.has(right.toLowerCase())) {
        mergedIssues.push({ name, parts: [nameByLower.get(left.toLowerCase()), nameByLower.get(right.toLowerCase())] });
        mergedNameSet.add(name);
        break;
      }
    }
  });

  const variantPairs = [];
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      const a = names[i];
      const b = names[j];
      if (mergedNameSet.has(a) || mergedNameSet.has(b)) continue;
      const na = normalizedName(a);
      const nb = normalizedName(b);
      if (!na || !nb) continue;
      const firstA = a.trim().toLowerCase().split(/\s+/)[0];
      const firstB = b.trim().toLowerCase().split(/\s+/)[0];
      let reason = '';
      if (na === nb) reason = 'same name with different spacing';
      else if (Math.min(na.length, nb.length) >= 4 && editDistance(na, nb) <= 1) reason = 'spelling differs by one letter';
      else if (Math.min(na.length, nb.length) >= 4 && (na.startsWith(nb) || nb.startsWith(na))) reason = 'one name is a short form of the other';
      else if (firstA === firstB && firstA.length >= 4 && (a.includes(' ') || b.includes(' '))) reason = 'same first name';
      if (reason) variantPairs.push({ a, b, reason });
    }
  }
  const variantGroups = [];
  if (variantPairs.length) {
    const adj = new Map(names.map((n) => [n, new Set()]));
    variantPairs.forEach(({ a, b }) => { adj.get(a).add(b); adj.get(b).add(a); });
    const seen = new Set();
    names.forEach((n) => {
      if (seen.has(n) || !adj.get(n).size) return;
      const stack = [n];
      const group = [];
      seen.add(n);
      while (stack.length) {
        const cur = stack.pop();
        group.push(cur);
        for (const nxt of adj.get(cur)) {
          if (!seen.has(nxt)) { seen.add(nxt); stack.push(nxt); }
        }
      }
      if (group.length > 1) variantGroups.push(group);
    });
  }

  /* Peer groups + distributions */
  const duty24Pool = people.filter((p) => p.duties24h > 0);
  const onCallOnly = (p) => p.totalAssignments > 0 && p.byField.second > 0
    && p.totalAssignments === p.byField.second;
  const rotationPool = people.filter((p) => p.totalAssignments > 1 && !onCallOnly(p));

  const dist24 = distribution(duty24Pool.map((p) => p.duties24h));
  const distWeighted = distribution(rotationPool.map((p) => p.weightedLoad));
  const weekendPool = duty24Pool.length ? duty24Pool : rotationPool;
  const distWeekend = distribution(weekendPool.map((p) => p.weekendDuties));

  const issues = [];
  const addIssue = (severity, type, title, detail, extra = {}) => {
    issues.push({ severity, type, title, detail, ...extra });
  };

  const extremes = (arr, field) => {
    const max = Math.max(...arr.map(field));
    const min = Math.min(...arr.map(field));
    return {
      top: arr.filter((p) => field(p) === max).map((p) => p.name),
      bottom: arr.filter((p) => field(p) === min).map((p) => p.name),
      max,
      min,
    };
  };

  if (duty24Pool.length > 1 && (dist24.range >= 2 || dist24.cv > 0.15)) {
    const ex = extremes(duty24Pool, (p) => p.duties24h);
    const severe = dist24.range >= 5 || dist24.cv > 0.35;
    addIssue(
      severe ? 'high' : 'medium',
      'imbalance-24h',
      '24h duty distribution is uneven',
      `24h shifts range from ${ex.min} (${ex.bottom.join(', ')}) to ${ex.max} (${ex.top.join(', ')}); peer average is ${round1(dist24.mean)} per person.`,
      { metric: 'duties24h', top: ex.top, bottom: ex.bottom },
    );
  }

  if (rotationPool.length > 1 && distWeighted.cv > 0.15) {
    const ex = extremes(rotationPool, (p) => p.weightedLoad);
    const severe = distWeighted.cv > 0.3;
    addIssue(
      severe ? 'high' : 'medium',
      'imbalance-weighted',
      'Overall workload is uneven',
      `Weighted load ranges from ${ex.min} (${ex.bottom.join(', ')}) to ${ex.max} (${ex.top.join(', ')}); average is ${round1(distWeighted.mean)} (CV ${pct(distWeighted.cv)}%).`,
      { metric: 'weightedLoad', top: ex.top, bottom: ex.bottom },
    );
  }

  if (weekendPool.length > 1 && distWeekend.mean > 0 && distWeekend.range >= 2 && distWeekend.cv > 0.2) {
    const ex = extremes(weekendPool, (p) => p.weekendDuties);
    addIssue(
      'medium',
      'imbalance-weekend',
      'Weekend / holiday duties are uneven',
      `Weekend or holiday duty counts range from ${ex.min} (${ex.bottom.join(', ')}) to ${ex.max} (${ex.top.join(', ')}); average is ${round1(distWeekend.mean)}.`,
      { metric: 'weekendDuties', top: ex.top, bottom: ex.bottom },
    );
  }

  const overloaded = rotationPool
    .filter((p) => p.weightedLoad >= distWeighted.mean + Math.max(5, distWeighted.mean * 0.25))
    .sort((a, b) => b.weightedLoad - a.weightedLoad)
    .slice(0, 3);
  overloaded.forEach((p) => {
    const ratio = distWeighted.mean > 0 ? p.weightedLoad / distWeighted.mean : 1;
    addIssue(
      ratio >= 1.45 ? 'high' : 'medium',
      'overload',
      `${p.name} is carrying a heavy load`,
      `Weighted load ${p.weightedLoad} vs peer average ${round1(distWeighted.mean)} (+${pct(ratio - 1)}%) across ${p.totalAssignments} duties, including ${p.duties24h}× 24h.`,
      { name: p.name },
    );
  });

  const underloaded = rotationPool
    .filter((p) => p.weightedLoad <= distWeighted.mean - Math.max(5, distWeighted.mean * 0.25))
    .sort((a, b) => a.weightedLoad - b.weightedLoad)
    .slice(0, 3);
  underloaded.forEach((p) => {
    const ratio = distWeighted.mean > 0 ? p.weightedLoad / distWeighted.mean : 1;
    addIssue(
      'medium',
      'underload',
      `${p.name} has a lighter load`,
      `Weighted load ${p.weightedLoad} vs peer average ${round1(distWeighted.mean)} (${pct((1 - ratio) * 100)}% below) across ${p.totalAssignments} duties.`,
      { name: p.name },
    );
  });

  if (post24.length) {
    const sample = post24.slice(0, 8).map((o) => `${o.name} on ${o.date} (${o.labels.join(' + ')}) after 24h on ${o.prevDate}`);
    const more = post24.length > 8 ? `; +${post24.length - 8} more` : '';
    addIssue(
      'high',
      'rest',
      `${post24.length} ${post24.length === 1 ? 'duty' : 'duties'} scheduled immediately after a 24h shift`,
      `${sample.join('; ')}${more}. A post-24h recovery day should stay duty-free.`,
      { occurrences: post24 },
    );
  }

  if (consecutive24.length) {
    const sample = consecutive24.slice(0, 6).map((o) => `${o.name} on ${o.prevDate} → ${o.date}`);
    const more = consecutive24.length > 6 ? `; +${consecutive24.length - 6} more` : '';
    addIssue(
      'high',
      'consecutive-24h',
      `${consecutive24.length} back-to-back 24h shift${consecutive24.length === 1 ? '' : 's'}`,
      `${sample.join('; ')}${more}.`,
      { occurrences: consecutive24 },
    );
  }

  if (doubleBookings.length) {
    const has24Count = doubleBookings.filter((o) => o.has24).length;
    const combos = new Map();
    doubleBookings.forEach((o) => {
      const k = o.labels.join(' + ');
      combos.set(k, (combos.get(k) || 0) + 1);
    });
    const topCombos = [...combos.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)
      .map(([k, c]) => `${k} ×${c}`).join(', ');
    const sample = doubleBookings.slice(0, 8).map((o) => `${o.name} on ${o.date} (${o.labels.join(' + ')})`);
    const more = doubleBookings.length > 8 ? `; +${doubleBookings.length - 8} more` : '';
    addIssue(
      has24Count ? 'high' : 'medium',
      'double-booking',
      `${doubleBookings.length} double-booked person-day${doubleBookings.length === 1 ? '' : 's'}`,
      `${topCombos}. ${sample.join('; ')}${more}.${has24Count ? ` ${has24Count} involve a 24h duty.` : ''}`,
      { occurrences: doubleBookings },
    );
  }

  coverageGaps.forEach((gap) => {
    const sample = gap.dates.slice(0, 10).join(', ');
    const more = gap.dates.length > 10 ? `, +${gap.dates.length - 10} more` : '';
    addIssue(
      ['ward', 'nicu', 'picu'].includes(gap.field) ? 'high' : 'medium',
      'coverage',
      `${gap.label} has ${gap.dates.length} uncovered day${gap.dates.length === 1 ? '' : 's'}`,
      `No one is assigned on ${sample}${more}.`,
      { field: gap.field, dates: gap.dates },
    );
  });

  if (unusedRoles.length) {
    addIssue(
      'low',
      'unused-role',
      `${unusedRoles.map((r) => r.label).join(', ')} not used this month`,
      `That column has no assignments in ${meta.month}, so it is left out of the fairness comparison.`,
      { infoOnly: true },
    );
  }

  if (variantGroups.length) {
    addIssue(
      'medium',
      'name-variants',
      'Possible duplicate name variants',
      `${variantGroups.map((g) => g.map((n) => `"${n}"`).join(' / ')).join('; ')}. These may be the same person spelled differently — verify before trusting the split counts.`,
      { groups: variantGroups },
    );
  }

  if (mergedIssues.length) {
    addIssue(
      'medium',
      'merged-names',
      'Suspicious merged name entries',
      `${mergedIssues.map((m) => `"${m.name}" looks like ${m.parts.join(' + ')}`).join('; ')}. Probably two people typed into one cell.`,
      { merged: mergedIssues },
    );
  }

  if (duplicateCellEntries.length) {
    addIssue(
      'low',
      'duplicate-entry',
      'Duplicate name inside a day cell',
      duplicateCellEntries.map((d) => `${d.name} repeated in ${FIELD_BY_KEY[d.field].label} on ${d.date}`).join('; '),
    );
  }

  if (multiNameSingleFields.length) {
    addIssue(
      'low',
      'multi-name-field',
      'Multiple names in a single-slot duty',
      multiNameSingleFields.map((d) => `${d.date} ${FIELD_BY_KEY[d.field].label}: ${d.names.join(', ')}`).join('; '),
    );
  }

  /* Fairness score (0–100) with transparent penalty breakdown */
  const penalties = [];
  const addPenalty = (key, label, points, max) => {
    const p = Math.max(0, Math.min(max, points));
    penalties.push({ key, label, points: round1(p), max });
  };
  if (duty24Pool.length > 1) addPenalty('duties24h', '24h duty spread', dist24.cv * 50, 20);
  if (rotationPool.length > 1) addPenalty('weighted', 'Workload spread', distWeighted.cv * 60, 20);
  if (weekendPool.length > 1 && distWeekend.mean > 0) {
    const weekendExcess = Math.max(0, distWeekend.range - 1);
    addPenalty('weekend', 'Weekend/holiday spread', weekendExcess * 7 + Math.max(0, distWeekend.cv - 0.6) * 5, 12);
  }
  if (days.length) addPenalty('rest', 'Post-24h rest clashes', (post24.length / days.length) * 30, 15);
  addPenalty('consecutive', 'Back-to-back 24h shifts', consecutive24.length * 4, 8);
  addPenalty('double', 'Double-bookings', doubleBookings.length * 0.5, 10);
  const gapCount = coverageGaps.reduce((sum, g) => sum + g.dates.length, 0);
  addPenalty('coverage', 'Coverage gaps', gapCount * 2, 10);

  const totalPenalty = penalties.reduce((s, p) => s + p.points, 0);
  const score = Math.max(0, Math.min(100, Math.round(100 - totalPenalty)));
  const grade = score >= 85 ? 'Balanced' : score >= 70 ? 'Mostly fair' : score >= 55 ? 'Needs attention' : 'Unfair';

  /* Concrete suggestions */
  const suggestions = [];
  const has24OnDay = (name, index) => {
    const p = peopleMap.get(name);
    return !!(p && p.dayFields.has(index) && p.dayFields.get(index).some((f) => FIELD_BY_KEY[f].is24h));
  };
  const isBusy = (name, index) => {
    const p = peopleMap.get(name);
    return !!(p && p.dayFields.has(index) && p.dayFields.get(index).length);
  };
  const canTake24h = (name, index) => {
    if (isBusy(name, index)) return false;
    if (index > 0 && has24OnDay(name, index - 1)) return false;
    if (index < days.length - 1 && isBusy(name, index + 1)) return false;
    return true;
  };
  const canTakeDuty = (name, index) => {
    if (isBusy(name, index)) return false;
    if (index > 0 && has24OnDay(name, index - 1)) return false;
    return true;
  };

  if (duty24Pool.length > 1 && (dist24.range >= 2 || dist24.cv > 0.15)) {
    const sorted24 = [...duty24Pool].sort((a, b) => b.duties24h - a.duties24h);
    const top = sorted24[0];
    const bottom = sorted24[sorted24.length - 1];
    let concrete = null;
    for (let i = 0; i < days.length && !concrete; i++) {
      const fields = top.dayFields.get(i) || [];
      const f = fields.find((k) => FIELD_BY_KEY[k].is24h);
      if (f && canTake24h(bottom.name, i)) {
        concrete = `On ${days[i].date}, move ${top.name}'s ${FIELD_BY_KEY[f].label} to ${bottom.name} — ${top.name} drops to ${top.duties24h - 1} 24h shifts and ${bottom.name} rises to ${bottom.duties24h + 1}, with a free rest day either side.`;
      }
    }
    suggestions.push(concrete || `Rebalance 24h shifts: ${top.name} has ${top.duties24h} vs ${bottom.name}'s ${bottom.duties24h} — move one 24h duty from ${top.name} to ${bottom.name} on a day both can rest around it.`);
  }

  if (overloaded.length && underloaded.length) {
    const heavy = overloaded[0];
    const light = underloaded[0];
    let moved = false;
    for (let i = 0; i < days.length && !moved; i++) {
      const fields = heavy.dayFields.get(i) || [];
      const f = fields.find((k) => !FIELD_BY_KEY[k].is24h && k !== 'second');
      if (f && canTakeDuty(light.name, i)) {
        suggestions.push(`Shift ${heavy.name}'s ${FIELD_BY_KEY[f].label} on ${days[i].date} to ${light.name} to narrow the workload gap (${heavy.weightedLoad} vs ${light.weightedLoad}).`);
        moved = true;
      }
    }
    if (!moved) {
      suggestions.push(`Move one OPD or ER day from ${heavy.name} to ${light.name} on a day ${light.name} is free and not post-duty.`);
    }
  }

  if (post24.length) {
    post24.slice(0, 2).forEach((occ) => {
      const idx = days.findIndex((d) => d.date === occ.date);
      const peer = rotationPool
        .filter((p) => p.name !== occ.name && idx >= 0 && !isBusy(p.name, idx) && !(idx > 0 && has24OnDay(p.name, idx - 1)))
        .sort((a, b) => a.weightedLoad - b.weightedLoad)[0];
      suggestions.push(`Give ${occ.name} a recovery day on ${occ.date} after 24h on ${occ.prevDate}: reassign ${occ.labels.join(' + ')}${peer ? ` to ${peer.name} (free, lighter load)` : ' to a free colleague'}.`);
    });
  }

  if (doubleBookings.length) {
    const first = doubleBookings[0];
    suggestions.push(`Remove the overlap on ${first.date}: ${first.name} is listed in ${first.labels.join(' + ')} — keep one assignment and cover the other with a free peer.`);
  }

  if (variantGroups.length) {
    suggestions.push(`Normalize spelling variants (${variantGroups.map((g) => g.join(' / ')).join('; ')}) so everyone's totals are counted under one name.`);
  }
  if (mergedIssues.length) {
    suggestions.push(`Split merged cells: ${mergedIssues.map((m) => `"${m.name}" → ${m.parts.join(' + ')}`).join('; ')}.`);
  }
  if (coverageGaps.length) {
    suggestions.push(`Fill open coverage: ${coverageGaps.slice(0, 3).map((g) => `${g.label} on ${g.dates.slice(0, 4).join(', ')}${g.dates.length > 4 ? '…' : ''}`).join('; ')}.`);
  }
  if (!suggestions.length) {
    suggestions.push('Duty spread, rest days and coverage look balanced this month — no corrective swaps suggested.');
  }

  const metrics = {
    post24Count: post24.length,
    consecutive24Count: consecutive24.length,
    doubleBookingCount: doubleBookings.length,
    coverageGapCount: gapCount,
  };

  people.sort((a, b) => b.weightedLoad - a.weightedLoad || b.totalAssignments - a.totalAssignments || a.name.localeCompare(b.name));

  return {
    meta,
    people,
    totals: {
      people: people.length,
      assignments: people.reduce((s, p) => s + p.totalAssignments, 0),
      duties24h: people.reduce((s, p) => s + p.duties24h, 0),
      roleFilledDays: { ...roleFilledDays },
    },
    fairness: {
      score,
      grade,
      penalties,
      stats: {
        duties24h: dist24,
        weighted: distWeighted,
        weekend: distWeekend,
      },
    },
    metrics,
    issues,
    suggestions,
    coverageGaps,
  };
}

/* ---- BALANCED GENERATOR ---- */

function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function cloneDay(day) {
  return {
    date: day.date,
    day: day.day,
    title: day.title || '',
    ward: '',
    nicu: '',
    picu: '',
    er: '',
    second: '',
    opd: '',
    nagarHospital: '',
  };
}

function buildCandidateDays(rosterData, assignments) {
  return rosterData.days.map((day, i) => {
    const out = cloneDay(day);
    const a = assignments[i];
    DUTY_FIELDS.forEach((fd) => {
      const list = a[fd.key] || [];
      out[fd.key] = fd.single ? (list[0] || '') : list.join(', ');
    });
    return out;
  });
}

export function generateBalancedRoster(rosterData, options = {}) {
  if (!rosterData || !Array.isArray(rosterData.days) || !rosterData.month || !rosterData.startDate) {
    throw new Error('A complete month roster is required to generate a draft.');
  }
  const restarts = Math.max(1, Number(options.restarts) || 24);
  const baseSeed = Number(options.seed) || 2083;
  const original = analyzeRoster(rosterData);
  const people = original.people;
  if (!people.length) throw new Error('No duties found to rebalance in this roster.');

  const names = people.map((p) => p.name);
  const onCallOnly = new Set(people.filter((p) => p.totalAssignments > 0 && p.byField.second > 0
    && p.totalAssignments === p.byField.second).map((p) => p.name));
  const rotationNames = names.filter((n) => !onCallOnly.has(n));

  const activeRotation = people.filter((p) => p.totalAssignments > 1 && !onCallOnly.has(p.name)).map((p) => p.name);
  const rotationPoolNames = activeRotation.length ? activeRotation : rotationNames;
  const duty24Names = people.filter((p) => p.duties24h > 0).map((p) => p.name);
  const primaryPool = {};
  DUTY_FIELDS.forEach((fd) => {
    const observed = people.filter((p) => p.byField[fd.key] > 0).map((p) => p.name);
    primaryPool[fd.key] = new Set(observed);
  });
  const basePoolFor = (field) => {
    if (field === 'ward' || field === 'nicu' || field === 'picu') {
      return duty24Names.length ? duty24Names : rotationPoolNames;
    }
    if (field === 'er' || field === 'opd') return rotationPoolNames;
    if (field === 'second') return [...primaryPool.second];
    return [...primaryPool[field]];
  };
  const fallbackFor = (field) => {
    if (field === 'second') return names;
    if (rotationPoolNames.length) return rotationPoolNames;
    return names;
  };

  const dayPlans = rosterData.days.map((day) => {
    const off = isOffDay(day);
    const titleUpper = String(day.title || '').trim().toUpperCase();
    const slots = [];
    const order = ['ward', 'nicu', 'picu', 'er', 'second', 'nagarHospital', 'opd'];
    order.forEach((key) => {
      const fd = FIELD_BY_KEY[key];
      let list = splitNames(day[key]);
      if (key === 'opd') {
        if (off) list = [];
        else list = list.filter((n) => !(titleUpper && n.toUpperCase() === titleUpper));
      }
      const uniq = [...new Set(list)];
      const count = fd.single ? (uniq.length ? 1 : 0) : uniq.length;
      for (let k = 0; k < count; k++) slots.push(key);
    });
    return { day, slots };
  });

  let best = null;

  for (let r = 0; r < restarts; r++) {
    const rng = mulberry32(baseSeed + r * 9973);
    const stats = new Map(names.map((n) => [n, {
      byField: Object.fromEntries(DUTY_FIELDS.map((f) => [f.key, 0])),
      weightedLoad: 0,
      duties24h: 0,
      weekendDuties: 0,
      streak: 0,
    }]));
    const assignments = dayPlans.map(() => {
      const o = {};
      DUTY_FIELDS.forEach((f) => { o[f.key] = []; });
      return o;
    });
    let prev24 = new Set();
    let penaltyViolations = 0;

    const scoreCandidate = (name, field, day, busy, prev) => {
      const fd = FIELD_BY_KEY[field];
      const st = stats.get(name);
      let cost = 0;
      if (!primaryPool[field].has(name)) {
        cost += field === 'second' ? 60 : field === 'nagarHospital' ? 45 : 12;
      }
      if (fd.is24h && onCallOnly.has(name)) cost += 12000;
      if (!fd.is24h && field !== 'second' && onCallOnly.has(name)) cost += 6000;
      if (prev) cost += 5000;
      if (busy) cost += 15000;

      if (fd.is24h) {
        cost += 110 * (st.byField[field] + 1) ** 2;
        cost += 240 * (st.duties24h + 1) ** 2;
      } else if (field === 'er') {
        cost += 26 * (st.byField.er + 1) ** 2;
      } else if (field === 'second') {
        cost += 30 * (st.byField.second + 1) ** 2;
      } else if (field === 'opd') {
        cost += 7 * (st.byField.opd + 1) ** 2;
      } else if (field === 'nagarHospital') {
        cost += 18 * (st.byField.nagarHospital + 1) ** 2;
      }

      const weightFactor = onCallOnly.has(name) ? 3 : 8;
      cost += weightFactor * (st.weightedLoad + fd.weight) ** 2;
      if (isHolidayOrWeekend(day)) cost += 240 * (st.weekendDuties + 1) ** 2;
      if (st.streak > 0) cost += 2.5 * (st.streak + 1) ** 2;
      cost += rng() * 0.4;
      return cost;
    };

    for (let i = 0; i < dayPlans.length; i++) {
      const { day, slots } = dayPlans[i];
      const busyToday = new Set();
      const today24 = new Set();
      const workedToday = new Set();

      for (const field of slots) {
        const base = basePoolFor(field);
        const primary = base.length ? base : fallbackFor(field);
        const fallback = fallbackFor(field).filter((n) => !primary.includes(n));
        const pickFrom = (list, allowPrev, allowBusy) => list.filter((n) => (allowBusy || !busyToday.has(n))
          && (allowPrev || !prev24.has(n)));

        /* Prefer the observed role pool and hard rest-day rules; only relax
           when that pool has nobody available (e.g. single-person posts). */
        let pool = pickFrom(primary, false, false);
        let usedFallback = false;
        let relaxed = false;
        if (!pool.length) { pool = pickFrom(fallback, false, false); usedFallback = pool.length > 0; }
        if (!pool.length) { pool = pickFrom(primary, true, false); relaxed = pool.length > 0; }
        if (!pool.length) { pool = pickFrom(fallback, true, false); usedFallback = pool.length > 0; relaxed = pool.length > 0; }
        if (!pool.length) { pool = pickFrom(primary.concat(fallback), true, true); relaxed = pool.length > 0; }
        if (!pool.length) continue;
        if (relaxed) penaltyViolations += 1;
        if (usedFallback) penaltyViolations += 0.01;

        let chosen = pool[0];
        let bestCost = Infinity;
        for (const name of pool) {
          const isPrev = prev24.has(name);
          const isBusy = busyToday.has(name);
          const c = scoreCandidate(name, field, day, isBusy, isPrev);
          if (c < bestCost) { bestCost = c; chosen = name; }
        }

        assignments[i][field].push(chosen);
        busyToday.add(chosen);
        workedToday.add(chosen);
        if (FIELD_BY_KEY[field].is24h) today24.add(chosen);

        const st = stats.get(chosen);
        st.byField[field] += 1;
        st.weightedLoad += FIELD_BY_KEY[field].weight;
        if (FIELD_BY_KEY[field].is24h) st.duties24h += 1;
        if (isHolidayOrWeekend(day)) st.weekendDuties += 1;
      }

      stats.forEach((st, name) => {
        if (workedToday.has(name)) st.streak += 1;
        else st.streak = 0;
      });
      prev24 = today24;
    }

    const candidate = {
      month: rosterData.month,
      startDate: rosterData.startDate,
      days: buildCandidateDays(rosterData, assignments),
    };
    const evaluation = analyzeRoster(candidate);
    const constraintIssues = evaluation.metrics.post24Count
      + evaluation.metrics.consecutive24Count + evaluation.metrics.doubleBookingCount;
    const rank = penaltyViolations * 1000 + constraintIssues * 100 - evaluation.fairness.score;
    if (!best || rank < best.rank) {
      best = { rank, data: candidate, evaluation };
    }
  }

  return best.data;
}

/* ---- MODAL UI ---- */

let state = null;

function makeEntry(data, source) {
  return {
    key: data.month,
    label: data.month,
    startDate: data.startDate,
    source,
    data: {
      month: data.month,
      startDate: data.startDate,
      days: data.days.map((d) => ({ ...d })),
    },
  };
}

function initState() {
  const meta = getMeta();
  const activeData = {
    month: meta.month,
    startDate: meta.startDate,
    days: getRoster().map((d) => ({ ...d })),
  };
  const months = new Map();
  const activeEntry = makeEntry(activeData, 'current');
  months.set(activeEntry.key, activeEntry);

  const cache = getLocalRosterCache();
  Object.values(cache.files).forEach((c) => {
    if (!c || !c.month || !Array.isArray(c.days) || !c.days.length) return;
    if (months.has(c.month)) return;
    months.set(c.month, makeEntry({ month: c.month, startDate: c.startDate, days: c.days }, 'saved'));
  });

  state = {
    months,
    selectedKey: activeEntry.key,
    activeKey: activeEntry.key,
    analysisCache: new Map(),
    drafts: new Map(),
    discovering: false,
    session: {},
  };
}

function sortedMonths() {
  return [...state.months.values()].sort((a, b) => {
    if (a.key === state.activeKey) return -1;
    if (b.key === state.activeKey) return 1;
    return String(a.startDate).localeCompare(String(b.startDate)) || a.label.localeCompare(b.label);
  });
}

function getAnalysis(entry) {
  if (!state.analysisCache.has(entry.key)) {
    state.analysisCache.set(entry.key, analyzeRoster(entry.data));
  }
  return state.analysisCache.get(entry.key);
}

function gradeClass(score) {
  return score >= 85 ? 'good' : score >= 70 ? 'ok' : score >= 55 ? 'warn' : 'bad';
}

function severityClass(sev) {
  return sev === 'high' ? 'high' : sev === 'medium' ? 'medium' : 'low';
}

function renderSourceStatus() {
  const el = document.getElementById('ra-source-status');
  if (!el) return;
  const sources = new Set([...state.months.values()].map((m) => m.source));
  const labels = [];
  if (sources.has('current')) labels.push('current');
  if (sources.has('saved')) labels.push('saved');
  if (sources.has('local')) labels.push('local');
  if (sources.has('github')) labels.push('GitHub');
  if (sources.has('generated')) labels.push('generated');
  const discovering = state.discovering ? ' · checking for more months…' : '';
  el.textContent = `${state.months.size} month${state.months.size === 1 ? '' : 's'} (${labels.join(', ') || 'current'})${discovering}`;
}

function renderMonthSelect() {
  const sel = document.getElementById('ra-month-select');
  if (!sel) return;
  const opts = sortedMonths();
  sel.innerHTML = opts.map((m) => {
    const tag = m.key === state.activeKey ? ' · current' : m.source === 'saved' ? ' · saved' : m.source === 'local' ? ' · local' : m.source === 'github' ? ' · GitHub' : '';
    return `<option value="${escapeHtml(m.key)}"${m.key === state.selectedKey ? ' selected' : ''}>${escapeHtml(m.label + tag)}</option>`;
  }).join('');
}

function renderOverview() {
  const el = document.getElementById('ra-overview');
  if (!el) return;
  const months = sortedMonths();
  if (months.length <= 1) { el.innerHTML = ''; return; }
  el.innerHTML = `
    <div class="ra-section-title">Each month at a glance</div>
    <div class="ra-month-chips">
      ${months.map((m) => {
        const a = getAnalysis(m);
        return `<button type="button" class="ra-month-chip${m.key === state.selectedKey ? ' active' : ''}" data-ra-action="select-month" data-month="${escapeHtml(m.key)}">
          <span class="ra-chip-name">${escapeHtml(m.label)}</span>
          <span class="ra-chip-score ra-grade-${gradeClass(a.fairness.score)}">${a.fairness.score}</span>
        </button>`;
      }).join('')}
    </div>`;
}

function renderAnalysis() {
  const el = document.getElementById('ra-analysis');
  if (!el) return;
  const entry = state.months.get(state.selectedKey) || sortedMonths()[0];
  if (!entry) { el.innerHTML = ''; return; }
  const a = getAnalysis(entry);
  const gc = gradeClass(a.fairness.score);
  const s24 = a.fairness.stats.duties24h;
  const sw = a.fairness.stats.weighted;
  const totalIssues = a.issues.filter((i) => !i.infoOnly).length;

  const peopleRows = a.people.map((p) => {
    const isHigh = sw.mean > 0 && p.weightedLoad >= sw.mean + Math.max(5, sw.mean * 0.25);
    const isLow = sw.mean > 0 && p.weightedLoad <= sw.mean - Math.max(5, sw.mean * 0.25);
    const rowCls = isHigh ? ' ra-row-high' : isLow ? ' ra-row-low' : '';
    return `<tr class="${rowCls.trim()}">
      <td class="ra-person">${escapeHtml(p.name)}</td>
      <td>${p.totalAssignments}</td>
      <td>${p.duties24h}</td>
      <td>${p.byField.ward}</td>
      <td>${p.byField.nicu}</td>
      <td>${p.byField.picu}</td>
      <td>${p.byField.er}</td>
      <td>${p.byField.second}</td>
      <td>${p.byField.opd}</td>
      <td>${p.byField.nagarHospital}</td>
      <td>${p.weekendDuties}</td>
      <td class="ra-strong">${p.weightedLoad}</td>
    </tr>`;
  }).join('');

  const issuesHtml = a.issues.length
    ? a.issues.map((issue) => `
      <div class="ra-issue ra-sev-${severityClass(issue.severity)}${issue.infoOnly ? ' ra-info' : ''}">
        <div class="ra-issue-head">
          <span class="ra-sev-badge">${escapeHtml(issue.infoOnly ? 'info' : issue.severity)}</span>
          <span class="ra-issue-title">${escapeHtml(issue.title)}</span>
        </div>
        <div class="ra-issue-detail">${escapeHtml(issue.detail)}</div>
      </div>`).join('')
    : '<div class="ra-empty ra-ok">No unfairness or data issues detected for this month.</div>';

  const suggestionsHtml = a.suggestions.length
    ? `<ul class="ra-suggestions">${a.suggestions.map((s) => `<li>${escapeHtml(s)}</li>`).join('')}</ul>`
    : '<div class="ra-empty">No suggestions.</div>';

  el.innerHTML = `
    <div class="ra-summary">
      <div class="ra-score-box ra-grade-${gc}">
        <div class="ra-score-num">${a.fairness.score}</div>
        <div class="ra-score-den">/ 100</div>
        <div class="ra-score-grade">${escapeHtml(a.fairness.grade)}</div>
      </div>
      <div class="ra-summary-main">
        <div class="ra-summary-title">${escapeHtml(entry.label)} · ${a.totals.people} people · ${a.totals.duties24h}× 24h duties</div>
        <div class="ra-summary-sub">Fairness score combines 24h &amp; workload spread, weekend spread, post-24h rest clashes, double-bookings and coverage gaps.</div>
        <div class="ra-kpis">
          <span class="ra-kpi"><b>${round1(s24.mean)}</b> avg 24h <small>(range ${s24.min}–${s24.max})</small></span>
          <span class="ra-kpi"><b>${round1(sw.mean)}</b> avg load</span>
          <span class="ra-kpi"><b>${a.metrics.post24Count}</b> rest clashes</span>
          <span class="ra-kpi"><b>${a.metrics.doubleBookingCount}</b> double-booked</span>
          <span class="ra-kpi"><b>${totalIssues}</b> issue${totalIssues === 1 ? '' : 's'}</span>
        </div>
      </div>
    </div>

    <div class="ra-section-title">Unfairness &amp; findings</div>
    <div class="ra-issues">${issuesHtml}</div>

    <div class="ra-section-title">Suggestions</div>
    ${suggestionsHtml}

    <div class="ra-section-title">Duties by person</div>
    <div class="ra-table-wrap">
      <table class="ra-table">
        <thead><tr>
          <th>Person</th><th>Total</th><th>24h</th><th>Ward</th><th>NICU</th><th>PICU</th>
          <th>ER</th><th>2nd</th><th>OPD</th><th>Nagar</th><th>Wknd/Hol</th><th>Load</th>
        </tr></thead>
        <tbody>${peopleRows}</tbody>
      </table>
    </div>
    <div class="ra-footnote">Load weights: 24h duty ×3 · ER day ×2 · 2nd on call ×1.5 · Nagar ×1.5 · OPD ×1. Highlighted rows are clearly above or below the peer average. Post-24h recovery days are treated as unavailable.</div>
  `;
}

function renderGeneration() {
  const el = document.getElementById('ra-generation');
  if (!el) return;
  const entry = state.months.get(state.selectedKey);
  if (!entry) { el.innerHTML = ''; return; }
  const draft = state.drafts.get(entry.key);
  const before = getAnalysis(entry);

  const controls = `
    <div class="ra-section-title">Roster generation (test before applying)</div>
    <div class="ra-gen-intro">Build a balanced draft for <b>${escapeHtml(entry.label)}</b> that keeps the same dates, holidays, duty columns and OPD team sizes, while enforcing rest days, avoiding double-bookings and equalising the workload. Nothing is saved until you tap <b>Apply to app</b>.</div>
    <div class="ra-gen-actions">
      <button type="button" class="modal-btn btn-save ra-gen-btn" data-ra-action="generate">${draft ? '✨ Regenerate &amp; test draft' : '✨ Generate &amp; test balanced draft'}</button>
    </div>`;

  if (!draft) {
    el.innerHTML = controls;
    return;
  }

  const after = draft.analysis;
  const delta = after.fairness.score - before.fairness.score;
  const sign = delta > 0 ? '+' : '';
  const metricRow = (label, b, a) => `<tr><td>${label}</td><td>${b}</td><td>${a}</td></tr>`;
  const b24 = before.fairness.stats.duties24h;
  const a24 = after.fairness.stats.duties24h;
  const bsw = before.fairness.stats.weighted;
  const asw = after.fairness.stats.weighted;

  const previewRows = draft.data.days.map((d) => `<tr>
    <td class="ra-nowrap">${escapeHtml(d.date)}<br><small>${escapeHtml(d.day)}</small></td>
    <td>${escapeHtml(d.ward || '—')}</td>
    <td>${escapeHtml(d.nicu || '—')}</td>
    <td>${escapeHtml(d.picu || '—')}</td>
    <td>${escapeHtml(d.er || '—')}</td>
    <td>${escapeHtml(d.second || '—')}</td>
    <td>${escapeHtml(d.opd || '—')}</td>
    <td>${escapeHtml(d.nagarHospital || '—')}</td>
  </tr>`).join('');

  el.innerHTML = `
    ${controls}
    <div class="ra-gen-result">
      <div class="ra-gen-compare-head">
        <div class="ra-gen-before">
          <div class="ra-mini-label">Current</div>
          <div class="ra-mini-score ra-grade-${gradeClass(before.fairness.score)}">${before.fairness.score}</div>
          <div class="ra-mini-grade">${escapeHtml(before.fairness.grade)}</div>
        </div>
        <div class="ra-gen-arrow">→</div>
        <div class="ra-gen-after">
          <div class="ra-mini-label">Draft (tested)</div>
          <div class="ra-mini-score ra-grade-${gradeClass(after.fairness.score)}">${after.fairness.score}</div>
          <div class="ra-mini-grade">${escapeHtml(after.fairness.grade)}</div>
        </div>
        <div class="ra-gen-delta ${delta >= 0 ? 'ra-delta-up' : 'ra-delta-down'}">${sign}${delta} pts</div>
      </div>
      <div class="ra-table-wrap">
        <table class="ra-table ra-compare-table">
          <thead><tr><th>Check</th><th>Current</th><th>Draft</th></tr></thead>
          <tbody>
            ${metricRow('Fairness score', before.fairness.score, after.fairness.score)}
            ${metricRow('24h shifts per person', `${b24.min}–${b24.max} (avg ${round1(b24.mean)})`, `${a24.min}–${a24.max} (avg ${round1(a24.mean)})`)}
            ${metricRow('Workload spread (CV)', `${pct(bsw.cv)}%`, `${pct(asw.cv)}%`)}
            ${metricRow('Post-24h rest clashes', before.metrics.post24Count, after.metrics.post24Count)}
            ${metricRow('Double-booked person-days', before.metrics.doubleBookingCount, after.metrics.doubleBookingCount)}
            ${metricRow('Coverage gaps', before.metrics.coverageGapCount, after.metrics.coverageGapCount)}
          </tbody>
        </table>
      </div>
      <div class="ra-section-title" style="margin-top:14px;">Draft preview</div>
      <div class="ra-table-wrap ra-draft-wrap">
        <table class="ra-table ra-draft-table">
          <thead><tr><th>Date</th><th>Ward</th><th>NICU</th><th>PICU</th><th>ER</th><th>2nd</th><th>OPD</th><th>Nagar</th></tr></thead>
          <tbody>${previewRows}</tbody>
        </table>
      </div>
      <div class="ra-gen-actions">
        <button type="button" class="modal-btn btn-cancel ra-gen-btn" data-ra-action="download-draft">⬇️ Download JSON</button>
        <button type="button" class="modal-btn btn-save ra-gen-btn" data-ra-action="apply-draft">✅ Apply to app</button>
      </div>
      <div class="ra-footnote">Draft is only stored in memory for testing. Download it as JSON or apply it to replace this month's roster (existing swaps are cleared on apply).</div>
    </div>`;
}

function renderAll() {
  if (!state) return;
  renderMonthSelect();
  renderSourceStatus();
  renderOverview();
  renderAnalysis();
  renderGeneration();
}

function addDiscovered(data, source) {
  if (!data || typeof data.month !== 'string' || !data.month.trim()) return false;
  if (!Array.isArray(data.days) || !data.days.length) return false;
  if (state.months.has(data.month)) return false;
  state.months.set(data.month, makeEntry(data, source));
  return true;
}

function probeLocalNames() {
  const meta = getMeta();
  const parsed = parseMonthYear(meta.month);
  const names = new Set();
  if (parsed) {
    const year = Number(parsed.year);
    for (let m = 1; m <= 12; m++) names.add(`${year}${String(m).padStart(2, '0')}.json`);
  }
  const activeName = rosterFileName(meta);
  if (activeName) names.delete(activeName);
  return [...names];
}

async function discoverMonths() {
  const session = state;
  session.discovering = true;
  renderSourceStatus();

  /* 1) Bundled / locally hosted rosters folder (works on static source hosts). */
  const localNames = probeLocalNames();
  const localResults = await Promise.all(localNames.map(async (name) => {
    try {
      const res = await fetch(`./rosters/${name}`, { cache: 'no-store' });
      if (!res.ok) return null;
      const data = await res.json();
      if (!data || validateRosterData(data)) return null;
      return data;
    } catch (e) { return null; }
  }));
  if (state !== session) return;
  let added = 0;
  localResults.forEach((data) => { if (addDiscovered(data, 'local')) added += 1; });
  if (added) {
    renderMonthSelect();
    renderOverview();
    renderSourceStatus();
  }

  /* 2) GitHub roster store (adds any newer months). */
  try {
    const files = await listStoreRosters(true);
    if (state !== session) return;
    const existingNames = new Set();
    [...state.months.values()].forEach((m) => {
      const n = rosterFileName(m.data);
      if (n) existingNames.add(n);
    });
    const missing = files.filter((f) => !existingNames.has(f.name));
    const fetched = await Promise.all(missing.map(async (f) => {
      try { return await fetchStoreRoster(f.name); } catch (e) { return null; }
    }));
    if (state !== session) return;
    let githubAdded = 0;
    fetched.forEach((data) => { if (addDiscovered(data, 'github')) githubAdded += 1; });
    if (githubAdded) {
      renderMonthSelect();
      renderOverview();
      renderSourceStatus();
    }
  } catch (e) { /* offline — local/current months still work */ }

  if (state !== session) return;
  session.discovering = false;
  renderSourceStatus();
}

async function handleAction(action, target) {
  if (!state) return;
  if (action === 'select-month') {
    const key = target.dataset.month;
    if (key && state.months.has(key)) {
      state.selectedKey = key;
      renderAll();
      triggerHaptic(10);
    }
    return;
  }
  if (action === 'generate') {
    const entry = state.months.get(state.selectedKey);
    if (!entry) return;
    target.disabled = true;
    target.textContent = 'Generating…';
    setTimeout(() => {
      try {
        const data = generateBalancedRoster(entry.data);
        const analysis = analyzeRoster(data);
        state.drafts.set(entry.key, { data, analysis });
        renderGeneration();
        showToast(`Draft generated — score ${analysis.fairness.score}/100`);
      } catch (e) {
        renderGeneration();
        showToast(e.message || 'Generation failed');
      }
      triggerHaptic(30);
    }, 30);
    return;
  }
  if (action === 'download-draft') {
    const draft = state.drafts.get(state.selectedKey);
    if (!draft) return;
    const blob = new Blob([JSON.stringify(draft.data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = rosterFileName(draft.data) || `${draft.data.startDate || 'roster'}-balanced.json`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 800);
    showToast('Balanced draft downloaded');
    return;
  }
  if (action === 'apply-draft') {
    const entry = state.months.get(state.selectedKey);
    const draft = state.drafts.get(state.selectedKey);
    if (!entry || !draft) return;
    const ok = confirm(`Replace "${entry.label}" with the generated balanced draft?\n\nThis updates the roster in the app and clears existing swaps. Download a backup first if you need the original.`);
    if (!ok) return;
    try {
      const { clearSwaps } = await import('./swaps.js');
      clearSwaps();
      saveRoster(
        { month: draft.data.month.trim(), startDate: draft.data.startDate, userGenerated: true },
        draft.data.days.map((d) => ({ ...d })),
      );
      if (window.__recomputeAndRender) window.__recomputeAndRender();
      import('./alerts.js').then((m) => m.scheduleDutyAlerts && m.scheduleDutyAlerts()).catch(() => {});
      const applied = makeEntry(draft.data, 'generated');
      state.months.set(applied.key, applied);
      state.analysisCache.delete(applied.key);
      state.drafts.delete(applied.key);
      renderAll();
      showToast('Balanced roster applied ✓');
      triggerHaptic(40);
    } catch (e) {
      showToast(e.message || 'Could not apply draft');
    }
  }
}

function buildShell(body) {
  body.innerHTML = `
    <div class="ra-intro">Review how duties are spread across every person in a month, spot unfairness and rest-day clashes, and test a balanced generated draft before changing anything.</div>
    <div class="ra-toolbar">
      <label class="ra-select-wrap">
        <span class="ra-select-label">Month</span>
        <select class="ra-select" id="ra-month-select"></select>
      </label>
      <div class="ra-source" id="ra-source-status"></div>
    </div>
    <div id="ra-overview"></div>
    <div id="ra-analysis"></div>
    <div id="ra-generation"></div>
  `;
  const sel = body.querySelector('#ra-month-select');
  if (sel) {
    sel.addEventListener('change', () => {
      state.selectedKey = sel.value;
      renderAll();
    });
  }
  body.onclick = (e) => {
    const target = e.target.closest('[data-ra-action]');
    if (!target) return;
    handleAction(target.dataset.raAction, target);
  };
}

export function openAnalysisModal() {
  triggerHaptic(20);
  const modal = document.getElementById('analysis-modal');
  if (!modal) return;
  const body = document.getElementById('analysis-body');
  if (!body) return;
  initState();
  buildShell(body);
  renderAll();
  modal.classList.add('show');
  discoverMonths();
}

export function closeAnalysisModal() {
  const modal = document.getElementById('analysis-modal');
  if (modal) modal.classList.remove('show');
}
