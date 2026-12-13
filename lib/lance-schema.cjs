"use strict";
const IDENTITY_COLUMNS = ["doc_uuid", "embedding_fingerprint", "source_content_hash"];
async function ensureLanceIdentityColumns(table, { apply = false } = {}) {
  const schema = await table.schema();
  const names = new Set(schema.fields.map(field => field.name));
  const missing = IDENTITY_COLUMNS.filter(name => !names.has(name));
  if (apply && missing.length) {
    await table.addColumns(missing.map(name => ({ name, valueSql: "CAST(NULL AS STRING)" })));
  }
  return missing;
}
module.exports = { ensureLanceIdentityColumns };
