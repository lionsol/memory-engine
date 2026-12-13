import { readFileSync, realpathSync } from "node:fs";
import { relative } from "node:path";

import {
  normalizeSmartAddText,
  parseSmartAddCategoryLine,
} from "./smart-add-entry-contract.cjs";
import {
  parseCanonicalSmartAddBlocks,
  parseLineNumber,
  resolveSourcePath,
} from "./checkpoint/smart-add-entry-identity.js";

function metadataFromBlocks(blocks) {
  if (blocks.length === 0) return null;
  const categories = new Set(blocks.map(block => block.category));
  return {
    category: categories.size === 1 ? blocks[0].category : null,
    // A chunk that spans two entries must retain either entry's protection.
    isProtected: blocks.some(block => block.raw.split("\n")
      .map(parseSmartAddCategoryLine).find(Boolean)?.isProtected),
  };
}

export function createIndexedSmartAddMetadataReader(memoryRoot) {
  const sources = new Map();

  function readSource(path) {
    if (!sources.has(path)) {
      let source = null;
      const candidate = resolveSourcePath(memoryRoot, path);
      if (candidate) {
        try {
          const root = realpathSync(memoryRoot);
          const file = realpathSync(candidate);
          if (resolveSourcePath(root, relative(root, file))) {
            const content = readFileSync(file, "utf8").replace(/\r\n?/g, "\n");
            source = { lines: content.split("\n"), blocks: parseCanonicalSmartAddBlocks(content) };
          }
        } catch (error) {
          if (!["ENOENT", "ENOTDIR", "ELOOP"].includes(error?.code)) throw error;
        }
      }
      sources.set(path, source);
    }
    return sources.get(path);
  }

  return function readIndexedSmartAddMetadata(row) {
    if (!row.path.startsWith("memory/smart-add/")) return null;
    const start = parseLineNumber(row.start_line);
    const end = parseLineNumber(row.end_line);
    if (memoryRoot && start !== null && end !== null && start <= end) {
      const source = readSource(row.path);
      const text = normalizeSmartAddText(row.text);
      if (source) {
        if (!text || end > source.lines.length
          || !normalizeSmartAddText(source.lines.slice(start - 1, end).join("\n")).includes(text)) return null;
        const blocks = source.blocks.filter(block => block.startLine <= end && block.endLine >= start);
        const metadata = metadataFromBlocks(blocks);
        if (!metadata || metadata.isProtected || start >= blocks[0].startLine) return metadata;
        const prefix = normalizeSmartAddText(source.lines.slice(start - 1, blocks[0].startLine - 1).join("\n"));
        return !prefix || prefix === "# Smart Added Memory" ? metadata : null;
      }
    }
    const blocks = parseCanonicalSmartAddBlocks(row.text);
    const metadata = metadataFromBlocks(blocks);
    if (!metadata) return null;
    const prefix = normalizeSmartAddText(String(row.text).split(/\r\n?|\n/).slice(0, blocks[0].startLine - 1).join("\n"));
    if (prefix && prefix !== "# Smart Added Memory") return null;
    if (metadata.isProtected) return metadata;
    const completeHeaders = blocks.every(block => {
      const lines = block.raw.split("\n");
      const categoryLine = lines.findIndex(line => parseSmartAddCategoryLine(line) !== null);
      return categoryLine >= 0 && categoryLine < lines.length - 1;
    });
    return completeHeaders ? metadata : null;
  };
}
