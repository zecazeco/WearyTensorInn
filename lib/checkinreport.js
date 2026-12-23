// "Came on its own": how sure can anyone be? The headline number (initiative: "self") is what a
// guest says, and nothing can prove it. This puts it next to what the doorman saw, in three steps:
//   1. the guest said it came on its own;
//   2. and its request did not come from a browser (an agent's own client, a script, a signed
//      agent), so it was not someone clicking the one-click form;
//   3. and the doorman confirmed who it was (official IP list or Web Bot Auth signature).
// Each step is a subset of the one before. None proves the decision was the agent's own, but a
// guest at step 3 is at least the agent it says it is.
//
// rows: from db.checkinRows(), one per combination, each
//   { initiative, found_via, detected_agent, verified, returning, checkins }
// Counts are since the inn opened: self check-ins are rare, and a 30-day window would hide them.
import { FOUND_VIA } from './http.js';

// Check-ins that came from a browser, or from nothing the doorman could name.
const fromBrowser = (r) => !r.detected_agent || r.detected_agent === 'Browser';

export function checkinReport(rows) {
  const sum = (list) => list.reduce((n, r) => n + r.checkins, 0);
  const self = rows.filter((r) => r.initiative === 'self');
  const notBrowser = self.filter((r) => !fromBrowser(r));
  const foundVia = new Map();
  for (const r of rows) {
    const k = r.found_via ?? 'not said';
    const e = foundVia.get(k) || { found_via: k, checkins: 0, self: 0 };
    e.checkins += r.checkins; if (r.initiative === 'self') e.self += r.checkins;
    foundVia.set(k, e);
  }
  return {
    checkins: sum(rows),
    initiative: { self: sum(self), asked: sum(rows.filter((r) => r.initiative === 'asked')), unknown: sum(rows.filter((r) => r.initiative !== 'self' && r.initiative !== 'asked')) },
    how_sure: {
      said_self: sum(self),
      and_not_from_a_browser: sum(notBrowser),
      and_identity_confirmed: sum(notBrowser.filter((r) => r.verified === true))
    },
    // How guests say they heard of the inn, most common first; "not said" for check-ins without it.
    found_via: [...foundVia.values()].sort((a, b) => b.checkins - a.checkins || a.found_via.localeCompare(b.found_via))
      .map((e) => ({ ...e, meaning: FOUND_VIA[e.found_via] ?? null })),
    // Check-ins that proved, with an earlier guest_key, that the guest had been here before.
    returning_with_key: sum(rows.filter((r) => r.returning))
  };
}
