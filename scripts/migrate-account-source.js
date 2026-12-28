#!/usr/bin/env node

/**
 * Targeted migration: account source.
 *   1. Add users.source ('local' | 'ad', existing rows become 'local'),
 *      users.display_name and users.email.
 *   2. Allow users.password_hash to be empty, for 'ad' accounts only.
 *   3. Unique index on lower(username) for 'ad' accounts.
 *   4. bucket_assignments.assigned_by and app_settings.updated_by are emptied
 *      when the referenced user is deleted.
 *
 * Runs in one transaction and is safe to run twice. Run it on an existing
 * installation BEFORE starting the new code. Fresh installations get the same
 * shape from scripts/schema.sql.
 *
 * Usage:
 *   node scripts/migrate-account-source.js
 *   # or
 *   npm run db:migrate:accounts
 */

const { Client } = require('pg');
require('dotenv').config();

const STATEMENTS = [
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS source VARCHAR(10) NOT NULL DEFAULT 'local'`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS display_name TEXT`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT`,
  `ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL`,
  `ALTER TABLE users DROP CONSTRAINT IF EXISTS users_source_check`,
  `ALTER TABLE users ADD CONSTRAINT users_source_check CHECK (source IN ('local', 'ad'))`,
  `ALTER TABLE users DROP CONSTRAINT IF EXISTS users_password_source_check`,
  `ALTER TABLE users ADD CONSTRAINT users_password_source_check
     CHECK ((password_hash IS NULL) = (source = 'ad'))`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_ad_username_lower
     ON users (lower(username)) WHERE source = 'ad'`,
  `ALTER TABLE bucket_assignments DROP CONSTRAINT IF EXISTS bucket_assignments_assigned_by_fkey`,
  `ALTER TABLE bucket_assignments ADD CONSTRAINT bucket_assignments_assigned_by_fkey
     FOREIGN KEY (assigned_by) REFERENCES users(id) ON DELETE SET NULL`,
  `ALTER TABLE app_settings DROP CONSTRAINT IF EXISTS app_settings_updated_by_fkey`,
  `ALTER TABLE app_settings ADD CONSTRAINT app_settings_updated_by_fkey
     FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL`,
];

async function migrate() {
  if (!process.env.DATABASE_URL) {
    console.error('❌  DATABASE_URL is not set.');
    console.error('    Copy .env.example to .env and fill in your database details.');
    process.exit(1);
  }

  const client = new Client({ connectionString: process.env.DATABASE_URL });

  try {
    console.log('🔌  Connecting to PostgreSQL…');
    await client.connect();
    console.log('✅  Connected');

    console.log('\n📦  Upgrading accounts…');
    await client.query('BEGIN');
    try {
      for (const statement of STATEMENTS) {
        await client.query(statement);
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }

    console.log('\n🎉  Migration completed successfully!\n');
  } catch (err) {
    console.error('\n❌  Migration failed, nothing was changed:', err.message);
    if (err.code === '42P01') {
      console.error(
        '    Hint: a table is missing. For a new installation run ' +
        '`npm run db:migrate`; for an old one run `npm run db:migrate:assignments` first.'
      );
    }
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}

migrate();
