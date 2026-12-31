-- S3 Browser Database Schema
-- PostgreSQL 16+
--
-- Runs on every deployment (`./app.sh migrate`), so every statement must be safe
-- to run again on a live database: never drop or overwrite data. A column added
-- to an existing table also needs an ALTER TABLE ... ADD COLUMN IF NOT EXISTS.

-- Enable UUID extension (optional, for future use)
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- Users Table
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  username VARCHAR(50) UNIQUE NOT NULL,
  password_hash TEXT,              -- empty for directory ('ad') accounts only
  role VARCHAR(20) NOT NULL DEFAULT 'viewer',
  is_active BOOLEAN DEFAULT true,
  must_change_password BOOLEAN DEFAULT false,
  last_password_change TIMESTAMP,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  source VARCHAR(10) NOT NULL DEFAULT 'local',
  display_name TEXT,
  email TEXT,
  CONSTRAINT users_source_check CHECK (source IN ('local', 'ad')),
  CONSTRAINT users_password_source_check CHECK ((password_hash IS NULL) = (source = 'ad'))
);

-- Upgrade older installations
ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_password_change TIMESTAMP;
ALTER TABLE users ADD COLUMN IF NOT EXISTS source VARCHAR(10) NOT NULL DEFAULT 'local';
ALTER TABLE users ADD COLUMN IF NOT EXISTS display_name TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_source_check;
ALTER TABLE users ADD CONSTRAINT users_source_check CHECK (source IN ('local', 'ad'));
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_password_source_check;
ALTER TABLE users ADD CONSTRAINT users_password_source_check
  CHECK ((password_hash IS NULL) = (source = 'ad'));

CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_ad_username_lower ON users (lower(username)) WHERE source = 'ad';

-- Buckets Table
CREATE TABLE IF NOT EXISTS buckets (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  alias VARCHAR(100) NOT NULL,
  bucket_name VARCHAR(255) NOT NULL,
  region VARCHAR(50) NOT NULL,
  root_folder VARCHAR(500),
  access_key_id TEXT,
  secret_access_key TEXT,
  session_token TEXT,
  max_upload_size BIGINT,          -- per-bucket max file size in bytes; NULL = app default (10MB)
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Upgrade older installations
ALTER TABLE buckets ADD COLUMN IF NOT EXISTS max_upload_size BIGINT;

CREATE INDEX IF NOT EXISTS idx_buckets_user_id ON buckets(user_id);
CREATE INDEX IF NOT EXISTS idx_buckets_alias ON buckets(alias);

-- Unscanned Objects Table (fail-open malware scan: records objects uploaded
-- without a successful scan so the UI can flag them). Absence of a row = clean/normal.
CREATE TABLE IF NOT EXISTS unscanned_objects (
  id SERIAL PRIMARY KEY,
  bucket_id INTEGER NOT NULL REFERENCES buckets(id) ON DELETE CASCADE,
  object_key TEXT NOT NULL,
  reason TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(bucket_id, object_key)
);

CREATE INDEX IF NOT EXISTS idx_unscanned_objects_lookup ON unscanned_objects(bucket_id, object_key);

-- Scanned-Clean Objects Table (positive record: object was malware-scanned and
-- came back clean, so the UI can show a "safe" icon). Absence of a row here AND
-- in unscanned_objects = unknown (e.g. uploaded before scanning existed).
CREATE TABLE IF NOT EXISTS scanned_clean_objects (
  id SERIAL PRIMARY KEY,
  bucket_id INTEGER NOT NULL REFERENCES buckets(id) ON DELETE CASCADE,
  object_key TEXT NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(bucket_id, object_key)
);

CREATE INDEX IF NOT EXISTS idx_scanned_clean_objects_lookup ON scanned_clean_objects(bucket_id, object_key);

-- Bucket Assignments Table (for sharing buckets between users)
CREATE TABLE IF NOT EXISTS bucket_assignments (
  id SERIAL PRIMARY KEY,
  bucket_id INTEGER NOT NULL REFERENCES buckets(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  permission VARCHAR(20) NOT NULL DEFAULT 'read',
  assigned_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(bucket_id, user_id)
);

-- Upgrade older installations
ALTER TABLE bucket_assignments DROP CONSTRAINT IF EXISTS bucket_assignments_assigned_by_fkey;
ALTER TABLE bucket_assignments ADD CONSTRAINT bucket_assignments_assigned_by_fkey
  FOREIGN KEY (assigned_by) REFERENCES users(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_bucket_assignments_bucket_id ON bucket_assignments(bucket_id);
CREATE INDEX IF NOT EXISTS idx_bucket_assignments_user_id ON bucket_assignments(user_id);

-- Audit Logs Table (PCI-DSS compliance)
CREATE TABLE IF NOT EXISTS audit_logs (
  id SERIAL PRIMARY KEY,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  username VARCHAR(50),
  action VARCHAR(50) NOT NULL,
  resource_type VARCHAR(50),
  resource_id VARCHAR(255),
  details JSONB,
  ip_address VARCHAR(45),
  user_agent TEXT,
  status VARCHAR(20) DEFAULT 'success',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_user_id ON audit_logs(user_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs(action);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_resource ON audit_logs(resource_type, resource_id);

-- Application Settings Table
CREATE TABLE IF NOT EXISTS app_settings (
  id SERIAL PRIMARY KEY,
  key VARCHAR(100) UNIQUE NOT NULL,
  value JSONB,
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Upgrade older installations
ALTER TABLE app_settings DROP CONSTRAINT IF EXISTS app_settings_updated_by_fkey;
ALTER TABLE app_settings ADD CONSTRAINT app_settings_updated_by_fkey
  FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_app_settings_key ON app_settings(key);

-- Sessions Table (for NextAuth or custom session management)
CREATE TABLE IF NOT EXISTS sessions (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_token VARCHAR(255) UNIQUE NOT NULL,
  expires_at TIMESTAMP NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(session_token);
CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);

-- Function to automatically update updated_at timestamp
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = CURRENT_TIMESTAMP;
  RETURN NEW;
END;
$$ language 'plpgsql';

-- Triggers for updated_at
CREATE OR REPLACE TRIGGER update_users_updated_at BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE OR REPLACE TRIGGER update_buckets_updated_at BEFORE UPDATE ON buckets
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE OR REPLACE TRIGGER update_app_settings_updated_at BEFORE UPDATE ON app_settings
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- Comments for documentation
COMMENT ON TABLE users IS 'Application users with role-based access';
COMMENT ON TABLE buckets IS 'S3 bucket configurations owned by users';
COMMENT ON TABLE bucket_assignments IS 'Bucket sharing and permissions between users';
COMMENT ON TABLE audit_logs IS 'PCI-DSS compliant audit trail';
COMMENT ON TABLE app_settings IS 'Application-wide configuration (logo, branding, etc.)';
COMMENT ON TABLE sessions IS 'User session tokens';

COMMENT ON COLUMN users.role IS 'Roles: viewer, uploader, bucket-creator, admin';
COMMENT ON COLUMN bucket_assignments.permission IS 'Permissions: read, write, admin';
COMMENT ON COLUMN audit_logs.action IS 'Actions: login, logout, bucket.create, bucket.delete, file.upload, etc.';
