# S3 Navigator

A modern, self-hosted S3 bucket browser built with Next.js 14. Browse, download, and upload files across multiple S3-compatible buckets with a clean UI — no CORS issues, no credentials in the browser.

## Features

### Core Features
- 🗂️ **Multi-bucket management** — Add, edit, and delete multiple S3 bucket configs
- 👤 **Multi-user support** — Role-based access control (viewer/uploader/bucket-creator/admin)
- 🔐 **Database-backed authentication** — Secure session management with forced password change
- 🔑 **Encrypted credentials** — AWS keys encrypted at rest with AES-256-GCM
- 📁 **Folder navigation** — Browse nested folders with breadcrumb navigation
- 🔍 **Search** — Filter files and folders within any directory
- ⬇️ **Downloads** — Single files, multi-select, or entire folders as ZIP
- ⬆️ **Uploads** — Upload files up to 100MB into any folder
- 📄 **Pagination** — Configurable items per page (10/25/50/100)
- ✅ **Connection testing** — Validate credentials before browsing
- 🌐 **Root folder scoping** — Optionally restrict a bucket config to a specific folder path

### Security & Compliance
- 🔒 **Encrypted storage** — AWS credentials encrypted with AES-256-GCM
- 🔐 **Session management** — HTTP-only secure cookies, 24-hour expiration
- 🔑 **Password policy** — Strong password requirements enforced
- 📝 **Audit trail** — PCI-DSS compliant logging of all operations
- 👥 **Role-based access** — Granular permissions per user role
- 🚫 **Server-side only** — All AWS API calls run server-side; no credentials in browser

## Tech Stack

- **Framework:** Next.js 15 (App Router)
- **Language:** TypeScript
- **Database:** PostgreSQL 16 with encrypted storage
- **Authentication:** bcrypt password hashing, session-based auth
- **Encryption:** AES-256-GCM for AWS credentials
- **Styling:** Tailwind CSS + shadcn/ui
- **AWS SDK:** `@aws-sdk/client-s3` (server-side only)
- **Management:** pgAdmin 4 for database administration

## Getting Started

> **⚡ Quick Start:** See [QUICKSTART.md](QUICKSTART.md) for 5-minute setup  
> **📚 Complete Guide:** See [SETUP.md](docs/SETUP.md) for detailed instructions

### Prerequisites

- Node.js 20 or later
- Docker & Docker Compose
- npm or yarn

### Quick Setup (Database-backed)

```bash
# 1. Clone and install
git clone https://github.com/screwgoth/s3-browser.git
cd s3-browser
git checkout database-implementation
npm install

# 2. Generate encryption keys
npm run generate-keys

# 3. Configure environment
cp .env.example .env
# Edit .env with your generated keys

# 4. Setup database
./db.sh setup

# 5. Start application
npm run dev
```
Or if you want to Build and run
```bash
npm run build
pm2 start npm --name "s3-browser" -- run start
```

Or let `app.sh` handle the database and PM2 together:
```bash
./app.sh setup        # install + database + build + start (prod, port 3000)
./app.sh start dev    # development mode on port 5000
./app.sh status       # PM2 + database status
./app.sh stop         # stop app and database
./app.sh purge        # remove PM2 process, database data, .next, node_modules
```

Open [http://localhost:5000](http://localhost:5000)

**Default login:** `admin` / `admin` (you'll be forced to change password)

### Legacy Setup (localStorage)

**Prerequisites:**
- Node.js 20 or later
- npm or yarn

**Installation:**

```bash
git clone https://github.com/screwgoth/s3-browser.git
cd s3-browser
npm install
```

**Running Locally:**

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

**Production Build:**

```bash
npm run build
npm start
```

## Usage

### Default Login

| Username | Password | Role  |
|----------|----------|-------|
| `admin`  | `admin`  | Admin |

> ⚠️ Change the default credentials before exposing this app publicly.

### Adding a Bucket

1. Click **Add S3 Bucket**
2. Fill in:
   - **Alias** — a friendly name for the bucket
   - **S3 Bucket Name** — the actual bucket name
   - **AWS Region** — e.g. `us-east-1`, `ap-south-1`
   - **Root Folder** *(optional)* — restrict access to a subfolder
   - **AWS Access Key ID** *(optional)* — leave empty for public buckets or IAM role environments
   - **AWS Secret Access Key** *(optional)*
   - **AWS Session Token** *(optional)* — required for temporary credentials (STS, IAM roles, AWS SSO)
3. Click **Test** to validate the connection
4. Click **Browse** once connected

When you **edit** a bucket, the credential fields start blank: stored keys are never sent back to the browser. Leave them blank to keep the stored values, or type new values to replace them.

### AWS Session Token

Session tokens are required when using temporary credentials from:
- AWS STS (`AssumeRole`, `GetSessionToken`)
- AWS IAM Identity Center (SSO)
- EC2/ECS instance profiles via STS

All three fields (Access Key, Secret Key, Session Token) must be filled in together for temporary credentials to work.

### Per-Bucket Upload Size Limit

Each bucket has a configurable maximum file size (default **10MB**). Only **admins** can change it via the bucket create/edit form ("Max Upload Size (MB)"). The limit is capped at 50MB to stay within the Next.js Server Action `bodySizeLimit`. It is enforced both client-side (UX) and server-side (authoritative) in `uploadObject`.

### Malware Scanning (ClamAV)

Uploads can be scanned for malware **before** they reach S3 using a ClamAV `clamd` daemon.

- **Infected files are rejected** and never uploaded (audit action `file.upload.blocked`).
- **Fail-open:** if the scanner is disabled or unreachable, the upload still proceeds, a warning is logged, an audit entry records `scan_status: unscanned`, and the file is flagged in the browser with an amber ⚠ "not scanned" indicator.

Setup on the host (PM2/EC2 deploy):

```bash
sudo apt install clamav clamav-daemon
sudo freshclam                     # update signature database
sudo systemctl enable --now clamav-daemon
```

Then set in `.env`:

```bash
CLAMAV_ENABLED="true"
# Debian/Ubuntu clamav-daemon uses a Unix socket by default:
CLAMAV_SOCKET="/var/run/clamav/clamd.ctl"
# ...or TCP if you configure clamd for it:
# CLAMAV_HOST="127.0.0.1"
# CLAMAV_PORT="3310"
```

> **Docker note:** the Alpine app image does not include ClamAV. Run a ClamAV sidecar container and point `CLAMAV_HOST`/`CLAMAV_PORT` (or a shared socket) at it. Leaving `CLAMAV_ENABLED` unset means all uploads are treated as unscanned (fail-open).

## Architecture

All S3 operations run exclusively as **Next.js Server Actions** — no AWS SDK code runs in the browser. This eliminates:
- CORS issues (no browser→S3 requests)
- Credential exposure: AWS keys are stored encrypted in PostgreSQL and are never sent to the browser

**How a request is authorized.** The browser passes only a **bucket ID** to each Server Action. On the server, `resolveBucketAccess` (`src/lib/s3-authz.ts`) checks the session, the user's role, and that the user owns or is assigned the bucket, then loads and decrypts the bucket's keys itself. Keys and prefixes are also checked against the bucket's **root folder**, so a user cannot read or write outside it. Denials are written to the audit log. Bucket API responses (`/api/buckets`) return `has_credentials` / `has_session_token` flags instead of key values.

| Operation            | Implementation          | Minimum role |
|----------------------|-------------------------|--------------|
| List folder contents | Server action           | viewer       |
| Download file        | Server action (base64)  | viewer       |
| Download folder/ZIP  | Server action (base64)  | viewer       |
| Bulk download        | Server action (base64)  | viewer       |
| Test connection      | Server action           | viewer       |
| Upload file          | Server action           | uploader     |
| Create folder / move | Server action           | uploader     |
| Delete               | Server action           | admin        |

Users, sessions, bucket configurations (with encrypted credentials), bucket assignments and audit logs are stored in **PostgreSQL** (see `scripts/schema.sql`).

## Active Directory (LDAP) settings

An admin sets up the directory under **Admin Settings → Active Directory (LDAP)**. Directory sign-in is off until it is switched on there.

| Field | Value |
|---|---|
| Server URL | `ldaps://host:636` with LDAPS, `ldap://host:389` with StartTLS. There is no unencrypted option. |
| Sign-in format | `user@domain` or `DOMAIN\user`, whichever works for all staff |
| Domain | The domain used in that format |
| Search base | Where to look up a user's name and email, for example `DC=example,DC=com` |
| Timeout (ms) | 1000 to 30000, default 5000 |
| CA certificate | Optional PEM, for a server signed by your own authority. It is trusted in addition to the built-in roots. |

- **Node.js 20 or later** is required on the server (`node -v`). The `Dockerfile` uses Node 22.
- **Firewall:** the app server needs outbound access to the domain controller on TCP 636 (LDAPS) or 389 (StartTLS).
- **Certificate:** it must name the host used in the Server URL. Verification cannot be turned off.
- **Test connection** checks the settings as typed, without saving them, with a short username (no `@` or `\`) and its password. The password is not stored or logged.

### Directory sign-in

Once the card is switched on, staff sign in with their short name (`jsmith`) and directory password. The first successful sign-in creates an `AD` account with role `viewer` and no buckets. A local account with exactly the typed name is always checked against its local password only.

- **HTTPS is required.** The sign-in form carries the directory password: put a reverse proxy with TLS in front of the app and make sure port 3000 cannot be reached except through it (bind it to the proxy or close it in the firewall).
- **AD lockout policy:** before switching on, confirm with the AD team that the lockout threshold is comfortably above 5 and that its reset window is 15 minutes or less. The app stops asking AD about a name for 15 minutes after 5 wrong passwords within 15 minutes. Anyone can cause this block for a name by guessing. The count is held in memory, so run one instance; a restart clears it.
- **Names:** only plain ASCII names can sign in. A name with accented or other non-ASCII letters, surrounding spaces, or any of `" / \ [ ] : ; | = , + * ? < > @` is refused.
- **"Directory unavailable":** use **Test connection** on the card and read the server log (`./app.sh logs`) for the `[Directory]` line, which names the failure (`unreachable` or `untrusted_certificate`). The audit page shows these sign-ins as `login.failed` with reason `unavailable`.

### OpenLDAP check

An opt-in check of LDAPS and StartTLS against a throwaway OpenLDAP container: good and wrong password, untrusted certificate (refused, and accepted with **Trust all certificates**) and wrong host name. Run it before a release (it is not needed before merging). It needs Docker and `openssl`, and does not cover behaviour specific to Active Directory.

```bash
# 1. A certificate that names only "localhost"
export LDAP_CHECK_DIR=$(mktemp -d)
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=localhost \
  -addext subjectAltName=DNS:localhost \
  -keyout "$LDAP_CHECK_DIR/ldap.key" -out "$LDAP_CHECK_DIR/ldap.crt"
cp "$LDAP_CHECK_DIR/ldap.crt" "$LDAP_CHECK_DIR/ca.crt"

# 2. The directory
docker run -d --rm --name s3nav-ldap -p 1389:389 -p 1636:636 \
  -e LDAP_DOMAIN=example.org -e LDAP_ADMIN_PASSWORD=admin-password \
  -e LDAP_TLS_CRT_FILENAME=ldap.crt -e LDAP_TLS_KEY_FILENAME=ldap.key \
  -e LDAP_TLS_CA_CRT_FILENAME=ca.crt -e LDAP_TLS_VERIFY_CLIENT=never \
  -v "$LDAP_CHECK_DIR":/container/service/slapd/assets/certs \
  osixia/openldap:1.5.0 --copy-service
sleep 10

# 3. The test user
docker exec -i s3nav-ldap ldapadd -x -H ldap://localhost \
  -D cn=admin,dc=example,dc=org -w admin-password <<'LDIF'
dn: cn=jsmith@check,dc=example,dc=org
objectClass: organizationalRole
objectClass: simpleSecurityObject
cn: jsmith@check
userPassword: check-password
LDIF

# 4. The check: all 10 tests must pass (none skipped)
LDAP_CHECK=1 LDAP_CHECK_CA="$LDAP_CHECK_DIR/ca.crt" npx vitest run src/lib/directory-gateway.live.test.ts

# 5. Clean up
docker stop s3nav-ldap
```

## Upgrading an existing installation (account source)

This release needs Node.js 20 or later (check with `node -v` first) and changes the database. `./app.sh migrate` / `npm run db:migrate` do **not** upgrade an existing database, and `./app.sh restart` neither rebuilds nor upgrades. Follow these steps in order, from the application folder:

```bash
# 1. Record the commit that is deployed now (needed to go back)
git rev-parse HEAD

# 2. Back up the database (writes backup_<date>_<time>.sql here; keep it)
./db.sh backup

# 3. Stop the app (the database stays up)
pm2 stop s3-browser

# 4. Get the new code
git pull
npm install

# 5. Upgrade the database (safe to run again)
npm run db:migrate:accounts

# 6. Build, then start
./app.sh build
./app.sh restart
```

7. **Check:** sign in as an admin and open the Users page; existing accounts show source `Local`. If everyone appears signed out or sign-in fails with an internal error, step 5 was missed.

**If the upgrade (step 5) fails,** nothing in the database was changed. Go back to the recorded commit and start it (see below); no restore is needed.

**If the build (step 6) fails,** do not start the new code. Return to the old commit; the upgraded database works with it, so no restore is needed:

```bash
git checkout <recorded commit>
npm install
./app.sh build
./app.sh restart
```

### Rolling back

First switch the directory card off (**Admin Settings → Active Directory (LDAP)**), so no new `AD` accounts or sessions appear while you roll back. To stop using the directory without going back to older code, this is enough for new sign-ins; end open `AD` sessions by deactivating or deleting those accounts.

1. While the new version is still running, delete every account whose source is `AD` on the Users page (transfer their buckets first). The old code cannot handle accounts without a password.
2. Run the four commands above (`git checkout <recorded commit>` to `./app.sh restart`). The added columns can stay.
3. To upgrade again later, return to your branch first (for example `git checkout master`), then follow the upgrade steps.

### Restoring the backup

Only needed if the data itself is damaged. `./db.sh restore` alone does not work on a database that already has the tables, so recreate the database first. **This discards everything written since the backup.**

```bash
pm2 stop s3-browser
docker exec s3-browser-postgres dropdb -U s3admin --force s3browser
docker exec s3-browser-postgres createdb -U s3admin s3browser
docker exec -i s3-browser-postgres psql -U s3admin -v ON_ERROR_STOP=1 s3browser < backup_<date>_<time>.sql
./app.sh restart     # with the code version you want to run
```

A backup taken before the upgrade needs either the old code, or `npm run db:migrate:accounts` again before starting the new code.

## Manual database check (account upgrade)

The unit tests mock the database, so constraints, the repeat upgrade and row locking are checked by hand on a **disposable** PostgreSQL (never on live data). `<old-commit>` is the commit that was deployed before the upgrade.

```bash
# 1. Throwaway database with the OLD schema and the default admin
docker run --rm -d --name s3nav-check -e POSTGRES_PASSWORD=check -p 55432:5432 postgres:16-alpine
sleep 5
git show <old-commit>:scripts/schema.sql | docker exec -i s3nav-check psql -U postgres -v ON_ERROR_STOP=1
export DATABASE_URL=postgresql://postgres:check@localhost:55432/postgres   # takes priority over .env
npm run db:seed

# 2. Upgrade twice: both runs must succeed
npm run db:migrate:accounts
npm run db:migrate:accounts
docker exec s3nav-check psql -U postgres -c "SELECT username, source FROM users;"   # admin is 'local'

# 3. Bad rows: each of these must be REJECTED
docker exec s3nav-check psql -U postgres -c "INSERT INTO users (username, password_hash, source) VALUES ('bad1', NULL, 'local');"
docker exec s3nav-check psql -U postgres -c "INSERT INTO users (username, password_hash, source) VALUES ('bad2', 'x', 'ad');"
docker exec s3nav-check psql -U postgres -c "INSERT INTO users (username, source) VALUES ('Jdoe', 'ad');"   # accepted
docker exec s3nav-check psql -U postgres -c "INSERT INTO users (username, source) VALUES ('jdoe', 'ad');"   # rejected
```

**Two admin requests at once.** Start the app against the same database (`DATABASE_URL` still exported, `npm run dev`). Sign in as `admin`, change the password, and create two local admins, `a1` and `a2`. Sign in once as each so their first passwords are changed. Deactivate `admin`, leaving `a1` and `a2` as the only active local admins. Then deactivate each other at the same moment:

```bash
curl -s -c a1.txt -H 'Content-Type: application/json' -d '{"username":"a1","password":"<a1 password>"}' http://localhost:5000/api/auth/login
curl -s -c a2.txt -H 'Content-Type: application/json' -d '{"username":"a2","password":"<a2 password>"}' http://localhost:5000/api/auth/login
# use the ids of a1 and a2 from: docker exec s3nav-check psql -U postgres -c "SELECT id, username FROM users;"
curl -s -b a1.txt -X POST http://localhost:5000/api/users/<a2 id>/toggle-status &
curl -s -b a2.txt -X POST http://localhost:5000/api/users/<a1 id>/toggle-status &
wait
docker exec s3nav-check psql -U postgres -c "SELECT COUNT(*) FROM users WHERE role='admin' AND source='local' AND is_active;"   # must be 1
rm a1.txt a2.txt
docker stop s3nav-check
unset DATABASE_URL
```

Exactly one of the two requests succeeds; the other is refused (the last local admin rule, or "not authenticated" if the first one already ended its session).

## Limitations

- **File upload limit:** configurable per bucket (default 10MB, max 50MB)
- **Large file downloads:** Files are buffered in server memory before streaming to the client. Very large files (>500MB) may be slow or time out.
- **Credential-less buckets:** a bucket saved without keys uses the server's own AWS credential chain (instance role, env vars). Only grant the server role access to buckets every bucket-creator may see.

## License

MIT
