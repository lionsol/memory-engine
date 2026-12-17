import { readFileSync, readdirSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const entries = ["index.js", "lib/services/memory-engine-cli-service.js", "lib/recall/hybrid-search.js"];
const sourceFile = /\.(?:js|mjs|cjs)$/;
const offlineFiles = new Set([
  "lib/ops/recent-rollout-readiness-audit.js",
  "lib/quality/recent-shadow-audit.js",
  "lib/recall/hybrid/offline-rerank-profile.js",
  "lib/recall/hybrid/recent-performance-probe.js",
  "lib/recall/hybrid/recent-rollout-readiness-audit.js",
  "lib/recall/hybrid/recent-shadow-audit.js",
]);

function isOfflineModule(file) {
  return file.startsWith("lib/benchmark/") || offlineFiles.has(file);
}

// Source inventory for the repository's literal import conventions. No module is executed.
export function specifiers(source) {
  const found = new Set();
  const text = source.replace(/^\s*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
  const literals = /\b(?:import\s*(?:\(\s*)?|require\s*\(\s*|(?:import|export)\s+[^;'"()]*?\s+from\s*)["']([^'"\r\n]+)["']/g;
  for (const match of text.matchAll(literals)) found.add(match[1]);
  return [...found];
}

function resolveLocal(from, spec, known) {
  const base = posix.normalize(posix.join(posix.dirname(from), spec));
  for (const path of [base, base + ".js", base + ".cjs", base + "/index.js"]) {
    if (sourceFile.test(path) && !path.startsWith("../") && known.has(path)) return path;
  }
  return base;
}

export function inventory() {
  const files = readdirSync(root).filter(name => sourceFile.test(name));
  for (const dir of ["lib", "bin"]) {
    for (const name of readdirSync(join(root, dir), { recursive: true })) {
      if (sourceFile.test(name)) files.push(dir + "/" + name.replaceAll("\\", "/"));
    }
  }
  const graph = new Map();
  const known = new Set(files);
  for (const file of files.sort()) {
    const text = readFileSync(join(root, file), "utf8");
    const targets = specifiers(text).map(spec => spec.startsWith(".") ? resolveLocal(file, spec, known) : spec);
    if (file.startsWith("lib/tools/") && /\.prepare\s*\(/.test(text)) targets.push("SQL.prepare");
    if (file.startsWith("lib/domain/") && /\b(?:process\.env|Date\.now\s*\(|new Date\s*\(\s*\))/.test(text))
      targets.push("implicit runtime state");
    graph.set(file, new Set(targets));
  }
  return graph;
}

export function reachable(graph, start) {
  const seen = new Set([start]);
  for (const file of seen) {
    for (const next of graph.get(file) || []) if (graph.has(next)) seen.add(next);
  }
  return seen;
}

export function violations(graph, roots = entries) {
  const violations = new Set();
  const production = new Set();
  for (const entry of roots) {
    if (!graph.has(entry)) throw new Error("Missing entry " + entry);
    for (const file of reachable(graph, entry)) production.add(file);
  }
  for (const [from, targets] of graph) {
    for (const to of targets) {
      const edge = from + " -> " + to;
      if (production.has(from) && isOfflineModule(to)) violations.add("offline " + edge);
      if (from.startsWith("lib/domain/") && !/^lib\/(domain|contracts)\//.test(to))
        violations.add("domain " + edge);
      if (from.startsWith("lib/contracts/") && !to.startsWith("lib/contracts/"))
        violations.add("contracts " + edge);
      if (!isOfflineModule(from) && /^lib\/(application|recall|db)\//.test(from) && /^lib\/(tools|services|benchmark)\//.test(to))
        violations.add("reverse " + edge);
      if (from.startsWith("lib/tools/") && /^(SQL\.prepare|lib\/db\/|better-sqlite3|@lancedb\/)/.test(to))
        violations.add("storage " + edge);
      if (graph.has(to) && reachable(graph, to).has(from)) violations.add("cycle " + edge);
    }
  }
  return [...violations].sort();
}
