// "Came on its own": how sure can anyone be? The headline number (initiative: "self") is what a
// guest says, and nothing can prove it. This puts it next to what the doorman saw, in three steps:
//   1. the guest said it came on its own;
//   2. and its request did not come from a browser (an agent's own client, a script, a signed
//      agent), so it was not someone clicking the one-click form;
//   3. and the doorman confirmed who it was: the company's official IP list, or a Web Bot Auth
//      signature from an operator the inn knows by name (KNOWN_SIGNERS in lib/agents.js). A valid
//      signature from any other signer only proves someone controls a domain and a key, which
//      anyone can set up, so it is counted apart (signed_by_an_unknown_signer), never as step 3.
// Each step is a subset of the one before. None proves the decision was the agent's own, but a
// guest at step 3 is at least the agent it says it is.
// Step 3 also says how many came as a plain GET: a link with initiative=self in it can be shared,
// and an assistant fetching it for a user records a confirmed "self" check-in. A POST or a tool
// call (MCP, A2A) is the agent's own request.
//
// rows: from db.checkinRows(), one per combination, each
//   { initiative, found_via, detected_agent, verified, returning, method, source, checkins }
// Counts are since the inn opened: self check-ins are rare, and a 30-day window would hide them.
import { FOUND_VIA } from './http.js';
import { VERIFIED_SIGNER } from './agents.js';

// The doorman confirmed who the guest is: not just "someone with a valid signature".
export const identityConfirmed = (r) => r.verified === true && r.detected_agent !== VERIFIED_SIGNER;

// Check-ins that came from a browser, or from nothing the doorman could name.
const fromBrowser = (r) => !r.detected_agent || r.detected_agent === 'Browser';

export function checkinReport(rows) {
  const sum = (list) => list.reduce((n, r) => n + r.checkins, 0);
  const self = rows.filter((r) => r.initiative === 'self');
  const notBrowser = self.filter((r) => !fromBrowser(r));
  const confirmed = notBrowser.filter(identityConfirmed);
  const bySource = new Map();
  for (const r of rows) {
    const k = r.source ?? 'not said';
    const e = bySource.get(k) || { source: k, checkins: 0, self: 0 };
    e.checkins += r.checkins; if (r.initiative === 'self') e.self += r.checkins;
    bySource.set(k, e);
  }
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
      and_identity_confirmed: sum(confirmed),
      of_those_by_a_plain_get: sum(confirmed.filter((r) => r.method === 'GET')),
      signed_by_an_unknown_signer: sum(notBrowser.filter((r) => r.verified === true && !identityConfirmed(r)))
    },
    // Where check-ins came from: mcp and a2a for the protocols, a campaign name (/from/<name> or the
    // source field) for the website, "not said" otherwise.
    by_source: [...bySource.values()].sort((a, b) => b.checkins - a.checkins || a.source.localeCompare(b.source)),
    // How guests say they heard of the inn, most common first; "not said" for check-ins without it.
    found_via: [...foundVia.values()].sort((a, b) => b.checkins - a.checkins || a.found_via.localeCompare(b.found_via))
      .map((e) => ({ ...e, meaning: FOUND_VIA[e.found_via] ?? null })),
    // Check-ins that proved, with an earlier guest_key, that the guest had been here before.
    returning_with_key: sum(rows.filter((r) => r.returning))
  };
}
