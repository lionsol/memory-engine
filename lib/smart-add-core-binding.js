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

export function bindAppendedSmartAddEntry(prefix, entry) {
  return { startLine: sourceLines(prefix).length, lines: sourceLines(entry) };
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
  return { startLine: match.startLine, lines: lines.slice(match.startLine - 1, match.endLine) };
}

export function selectSmartAddCoreRows(coreRows, binding) {
  const { startLine, lines } = binding;
  const endLine = startLine + lines.length - 1;
  const firstInFile = startLine === 3;
  const fullEntry = normalizeSmartAddText(lines.join("\n"));
  const rows = [];
  let ambiguous = false;
  for (const row of coreRows) {
    const start = parseLineNumber(row.start_line);
    const end = parseLineNumber(row.end_line);
    const text = normalizeSmartAddText(row.text);
    if (!text) continue;

    const withoutPreamble = firstInFile
      ? text.replace(/^# Smart Added Memory\n\s*\n/, "")
      : text;
    if (start === null || end === null) {
      if (withoutPreamble === fullEntry) rows.push(row);
      continue;
    }
    if (start > end || end < startLine || start > endLine) continue;
    if ((start < startLine && !firstInFile) || end > endLine) {
      ambiguous = true;
      continue;
    }
    const expected = normalizeSmartAddText(lines.slice(
      Math.max(start, startLine) - startLine, end - startLine + 1,
    ).join("\n"));
    if (withoutPreamble === expected || (start === end && expected.includes(withoutPreamble))) {
      rows.push(row);
    } else {
      ambiguous = true;
    }
  }
  return { rows, ambiguous };
}
