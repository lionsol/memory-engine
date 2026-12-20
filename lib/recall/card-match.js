import { prepareGateQuery, shouldInjectCandidate } from "../../auto-recall.js";
import markers from "../checkpoint/episode-items.cjs";

function windows(text, profile) {
  const starts = new Set([0]);
  if (text.length > 240) {
    const lower = text.toLowerCase();
    for (const term of [...profile.informativeTerms, ...profile.exactFragments]) {
      if (!term) continue;
      for (let at = lower.indexOf(term); at >= 0; at = lower.indexOf(term, at + term.length)) {
        starts.add(Math.min(at, text.length - 240));
        starts.add(Math.max(0, Math.min(text.length - 240, at + term.length - 240)));
      }
    }
  }
  return starts;
}

// Use canonical body evidence only for relevance. Eligibility, relaxed-source
// detection, score and lifecycle always use the original bounded result.
export function createCardMatcher(query, config, budget) {
  const profile = prepareGateQuery(query);
  function gate(row, text) {
    return shouldInjectCandidate(row, query, config, { text }, profile);
  }
  function match(row, memory) {
    const { text, path } = memory.source;
    const items = markers.episodeItems(path, text);
    const original = shouldInjectCandidate(row, query, config, row, profile);
    const hash = memory.content_ref.content_hash;
    if (!items && original.inject) return { gate: original, hash };
    let best;
    let rejected;
    for (const unit of items ?? [{ body: text, start: 0, key: null }]) {
      for (const at of windows(unit.body, profile)) {
        budget?.throwIfCancelled("card_match");
        const end = at + 240;
        // Avoid manufacturing numeric boundaries by cutting through digits.
        if ((/\d/u.test(unit.body[at-1]) && /\d/u.test(unit.body[at])) ||
            (/\d/u.test(unit.body[end-1]) && /\d/u.test(unit.body[end]))) continue;
        const decision = gate(row, unit.body.slice(at, end));
        if (!decision.inject) {
          rejected ??= decision;
          continue;
        }
        const offset = unit.start + at;
        if (!best || decision.exact_bonus > best.gate.exact_bonus ||
            (decision.exact_bonus === best.gate.exact_bonus &&
             (decision.token_coverage > best.gate.token_coverage ||
              (decision.token_coverage === best.gate.token_coverage && offset < best.offset)))) {
          best = { gate: decision, hash, key: unit.key, offset, checkVisible: true };
        }
      }
    }
    if (best) return best;
    const deny = { ...original, inject: false, reinforcement_allowed: false,
      reason: "checkpoint_item_unavailable", rejected_reason: "checkpoint_item_unavailable" };
    return { hash, gate: rejected ?? (original.inject ? deny : original) };
  }
  function visible(row, payload, legacyItem = false) {
    const text = legacyItem ? payload.summary.replace(markers.PREFIX, "")
      : payload.title + "\n" + payload.summary;
    return gate(row, text).inject;
  }
  return { match, visible };
}
