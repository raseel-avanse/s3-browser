import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// `./app.sh migrate` runs schema.sql on every deployment, against live data.
const sql = readFileSync('scripts/schema.sql', 'utf8').replace(/--.*$/gm, '');

describe('schema.sql can be run again', () => {
  it('creates tables, indexes and extensions only if missing', () => {
    expect(sql.match(/CREATE\s+(UNIQUE\s+)?(TABLE|INDEX|EXTENSION)(?!\s+IF NOT EXISTS).*/g)).toBeNull();
  });

  it('replaces functions and triggers', () => {
    expect(sql.match(/CREATE\s+(TRIGGER|FUNCTION).*/g)).toBeNull();
  });

  it('never drops or deletes data', () => {
    expect(sql.match(/^\s*(DROP TABLE|TRUNCATE|DELETE FROM).*|DROP COLUMN.*/gm)).toBeNull();
  });
});
