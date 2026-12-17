const { join } = require("node:path");
const { DRY_RUN_SCHEMA } = require("./constants.js");
const { readPlanFile } = require("./plan.js");
const { createBroker } = require("./broker-factory.js");
const { inspectPlanTools } = require("./tool-identity.js");

function plannedPaths(plan) {
  return { staging: join(plan.persistent_parent, `.staging-${plan.run_id}`), final: join(plan.persistent_parent, plan.run_id) };
}

function dryRun({ planPath, now = new Date(), toolInspector = inspectPlanTools, toolRunner, sandbox = null } = {}) {
  const loaded = readPlanFile(planPath, { now });
  try {
    const production = toolInspector === inspectPlanTools && !sandbox;
    const factory = production ? require("./factory.js").createProductionFactory({ plan: loaded.plan, toolRunner }) : null;
    const broker = factory?.broker || createBroker(loaded.plan);
    const tools = factory ? factory.inspectTools() : toolInspector({ plan: loaded.plan, broker, runner: toolRunner });
    const paths = plannedPaths(loaded.plan);
    const sandboxResult = factory ? factory.preflight({ paths, strict: true }).sandbox : (sandbox ? sandbox.probe() : null);
    if (!sandboxResult) throw new Error("sandbox capability unavailable");
    return {
      schema: DRY_RUN_SCHEMA, decision: "PASS", plan_sha256: loaded.planSha256,
      validated_bindings: { schema: loaded.plan.schema, run_id: loaded.plan.run_id, source_commit: loaded.plan.source_commit, source_tree_identity: loaded.plan.source_tree_identity, origin_remote: loaded.plan.origin_remote },
      tool_identities: tools, allowed_roots: Object.keys(broker.allowedRoots).sort(), denied_roots: broker.deniedRoots.map(path => path.replace(loaded.plan.operator_home, "<operator-home>")).sort(),
      planned_operations: ["PLAN_VALIDATED", "PREFLIGHT_PASSED", "RUN_CLAIMED", "SOURCE_ARCHIVED", "PACKAGE_PACKED", "DEPENDENCIES_INSTALLED", "CANDIDATE_VERIFIED", "CANDIDATE_ARCHIVED", "R0_CAPTURED", "R0_VERIFIED", "AUTHORITY_ASSEMBLED", "PUBLISHED"], preflight_findings: [], mutation_count: 0,
    };
  } catch (error) {
    return { schema: DRY_RUN_SCHEMA, decision: "REJECT", plan_sha256: loaded.planSha256, validated_bindings: { schema: loaded.plan.schema, run_id: loaded.plan.run_id }, allowed_roots: [], denied_roots: [], planned_operations: [], preflight_findings: [String(error.message || error)], mutation_count: 0 };
  }
}

module.exports = { createBroker, dryRun };
