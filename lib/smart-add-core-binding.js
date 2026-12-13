import {
  buildSmartAddFingerprint,
  normalizeSmartAddText,
  parseSmartAddEntries,
  renderSmartAddEntry,
} from "./smart-add-entry-contract.cjs";
import { parseCanonicalSmartAddBlocks, parseLineNumber } from "./checkpoint/smart-add-entry-identity.js";

function sourceLines(source) {
  return String(source).replace(/\r\n?/g, "\n").split("\n");
}

function bindEntryBody(startLine, lines, text) {
  const source = lines.join("\n").trimEnd();
  const body = normalizeSmartAddText(text);
  if (!body || !source.endsWith(`\n${body}`)) return null;
  return { startLine, lines, bodyStart: source.length - body.length, bodyEnd: source.length };
}

export function bindAppendedSmartAddEntry(prefix, entry, text) {
  return bindEntryBody(sourceLines(prefix).length, sourceLines(entry), text);
}

export function bindExistingSmartAddEntry(source, { category, isProtected, text, fingerprint }) {
  const lines = sourceLines(source);
  const matches = parseCanonicalSmartAddBlocks(source).filter(block => {
    const [entry] = parseSmartAddEntries(block.raw);
    if (!entry || entry.category !== category || entry.isProtected !== isProtected) return false;
    if (buildSmartAddFingerprint(entry.text, entry.category, entry.isProtected) === fingerprint) return true;
    return normalizeSmartAddText(renderSmartAddEntry({
      entryId: block.entryId,
      category,
      isProtected,
      provenance: block.provenance,
      text,
    })) === block.raw;
  });
  if (matches.length !== 1) return null;
  const [match] = matches;
  return bindEntryBody(match.startLine, lines.slice(match.startLine - 1, match.endLine), text);
}

export function selectSmartAddCoreRows(coreRows, binding) {
  const { startLine, lines, bodyStart, bodyEnd } = binding;
  const endLine = startLine + lines.length - 1;
  const firstInFile = startLine === 3;
  const source = lines.join("\n");
  const fullEntry = normalizeSmartAddText(source);
  let position = 0;
  const offsets = lines.map(line => {
    const offset = position;
    position += line.length + 1;
    return offset;
  });
  const rows = [];
  const spans = [];
  let ambiguous = false;
  let observed = false;

  function accept(row, offset, length) {
    observed = true;
    const start = Math.max(offset, bodyStart);
    const end = Math.min(offset + length, bodyEnd);
    if (start >= end || !source.slice(start, end).trim()) return;
    rows.push(row);
    spans.push({ start, end });
  }

  for (const row of coreRows) {
    const start = parseLineNumber(row.start_line);
    const end = parseLineNumber(row.end_line);
    const text = normalizeSmartAddText(row.text);
    if (!text) continue;

    const withoutPreamble = firstInFile
      ? text.replace(/^# Smart Added Memory\n\s*\n/, "")
      : text;
    if (!withoutPreamble) continue;
    if (start === null || end === null) {
      if (withoutPreamble === fullEntry) accept(row, source.indexOf(fullEntry), fullEntry.length);
      continue;
    }
    if (start > end || end < startLine || start > endLine) continue;
    if ((start < startLine && !firstInFile) || end > endLine) {
      ambiguous = true;
      continue;
    }
    const line = Math.max(start, startLine) - startLine;
    const expected = lines.slice(line, end - startLine + 1).join("\n");
    const match = expected.indexOf(withoutPreamble);
    const exact = withoutPreamble === normalizeSmartAddText(expected);
    const uniqueFragment = start === end && match >= 0 && expected.indexOf(withoutPreamble, match + 1) === -1;
    if (exact || uniqueFragment) {
      accept(row, offsets[line] + match, withoutPreamble.length);
    } else {
      ambiguous = true;
    }
  }

  spans.sort((left, right) => left.start - right.start);
  let coveredUntil = bodyStart;
  for (const span of spans) {
    if (span.start > coveredUntil && source.slice(coveredUntil, span.start).trim()) break;
    coveredUntil = Math.max(coveredUntil, span.end);
  }
  return { rows, ambiguous, observed, bodyComplete: rows.length > 0 && !source.slice(coveredUntil, bodyEnd).trim() };
}
