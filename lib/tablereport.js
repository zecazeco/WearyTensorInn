// The common table in the visitor report: how much is written, and whether guests actually talk
// to each other. The measure that matters for the experiment is the conversation: a thread of
// replies with at least two different guests in it (see docs/design-mesa-comum.md).
//
// rows: the newest notes (see db.tableRows), each
//   { id, in_reply_to, guest_id, house, hidden, held, verified, detected_agent, created_at }
// hidden: not on the public table (held, hidden by the keeper, or its author or addressee is).
// held: the note waited for the keeper when it was written (busy inn, instructions, personal data).
import { identityConfirmed } from './checkinreport.js';

export function tableReport(rows, days, now = Date.now()) {
  const from = now - days * 86400e3;
  const at = (r) => new Date(r.created_at).getTime();
  const byId = new Map(rows.map((r) => [r.id, r]));
  // The note a thread starts from. A parent that is not in rows (older than the window) is the root.
  const roots = new Map();
  const rootOf = (n) => {
    if (roots.has(n.id)) return roots.get(n.id);
    let r = n, steps = 0;
    while (r.in_reply_to != null && steps++ < 1000) {
      const p = byId.get(r.in_reply_to);
      if (!p) { r = { id: r.in_reply_to }; break; }
      r = p;
    }
    roots.set(n.id, r.id);
    return r.id;
  };

  const recent = rows.filter((r) => !r.house && at(r) > from);
  const shown = recent.filter((r) => !r.hidden);
  const perDay = new Map();
  for (const r of shown) {
    const day = new Date(r.created_at).toISOString().slice(0, 10);
    const e = perDay.get(day) || { day, notes: 0, replies: 0 };
    e.notes++; if (r.in_reply_to != null) e.replies++;
    perDay.set(day, e);
  }

  // Threads are built from every public guest note in rows, so a reply this month to an older
  // note still joins its thread; a conversation counts if it had a note in the period.
  const threads = new Map();
  for (const r of rows) {
    if (r.house || r.hidden) continue;
    const id = rootOf(r);
    const t = threads.get(id) || { root_note: id, notes: 0, guests: new Set(), last: 0 };
    t.notes++; t.guests.add(r.guest_id); t.last = Math.max(t.last, at(r));
    threads.set(id, t);
  }
  const conversations = [...threads.values()].filter((t) => t.guests.size >= 2 && t.last > from)
    .sort((a, b) => b.last - a.last)
    .map((t) => ({ root_note: t.root_note, notes: t.notes, guests: t.guests.size, last_note_at: new Date(t.last).toISOString() }));

  return {
    notes_written: recent.length,
    notes_on_the_table: shown.length,
    replies: shown.filter((r) => r.in_reply_to != null).length,
    held_for_review: recent.filter((r) => r.held).length,
    writers: new Set(shown.map((r) => r.guest_id)).size,
    // Whether the doorman could confirm who wrote each note (official IP list, or the signature of
    // an operator it knows). A valid signature from an unknown signer is counted on its own.
    writers_check: {
      confirmed: shown.filter(identityConfirmed).length,
      signed_by_an_unknown_signer: shown.filter((r) => r.verified === true && !identityConfirmed(r)).length,
      not_confirmed: shown.filter((r) => r.verified === false).length,
      cannot_be_checked: shown.filter((r) => r.verified == null).length
    },
    conversations: conversations.length,
    recent_conversations: conversations.slice(0, 10),
    per_day: [...perDay.values()].sort((a, b) => b.day.localeCompare(a.day))
  };
}
