#!/usr/bin/env node

const runtime = `${process.execPath} (Node ${process.version}, ABI ${process.versions.modules})`;

try {
  const Database = require("better-sqlite3");
  const db = new Database(":memory:");
  try {
    if (db.prepare("SELECT 1 AS ok").get().ok !== 1) {
      throw new Error("SQLite preflight query returned an unexpected result");
    }
  } finally {
    db.close();
  }
  console.log(`Memory Engine SQLite preflight passed with ${runtime}`);
} catch (error) {
  console.error(`Memory Engine SQLite preflight failed with ${runtime}`);
  console.error(error.message);
  process.exitCode = 1;
}
