const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
require('dotenv').config();
const db = require('./db');
const nodemailer = require('nodemailer');

// ── Brochure Attachment Helper ──────────────────────────────────────────────
function getBrochureAttachments() {
  const candidatePaths = [
    path.join(__dirname, 'assets', 'Skinnonest - Gift Hampers Brochure.pdf'),
    path.join(__dirname, '..', 'public', 'Skinnonest - Gift Hampers Brochure.pdf'),
    path.join(__dirname, '..', 'server', 'assets', 'Skinnonest - Gift Hampers Brochure.pdf'),
    path.join(process.cwd(), 'Skinnonest - Gift Hampers Brochure.pdf'),
    path.join(process.cwd(), 'public', 'Skinnonest - Gift Hampers Brochure.pdf'),
    path.join(process.cwd(), 'server', 'assets', 'Skinnonest - Gift Hampers Brochure.pdf'),
  ];

  for (const p of candidatePaths) {
    if (fs.existsSync(p)) {
      console.log('[Brochure Helper] Found brochure PDF at:', p);
      return [{
        filename: 'Skinnonest - Gift Hampers Brochure.pdf',
        path: p,
        contentType: 'application/pdf'
      }];
    }
  }
  console.warn('[Brochure Helper] ⚠️ Brochure PDF file not found in candidate paths');
  return [];
}

const automationsApi = require('./automations');
const agentHubApi = require('./agent-hub');
const { registerWhatsAppRoutes } = require('./whatsapp');
const aiCallsApi = require('./ai-calls');
const sarvamWebhookApi = require('./sarvam-webhook');
const { cleanEnglishName } = require('./call-utils');
const { resolveBookingFields, isSkinnonestBooking } = require('./booking-metadata');
const { resolveCalBookingUid, cancelCalBooking, rescheduleCalBooking } = require('./cal-service');
const { normalizeRole, isAdminRole } = require('./permissions');
const { ensureMetaSchema } = require('./meta');
ensureMetaSchema().catch((e) => console.error('[Meta Init]', e.message));

const app = express();

app.use(cors({ origin: true, credentials: true }));
app.use(express.json({
  limit: '10mb',
  verify: (req, res, buf) => {
    req.rawBody = buf;
  }
}));
app.use(express.urlencoded({ limit: '10mb', extended: true }));

// ── AUTH HELPERS & SINGLE ADMIN SEED ────────────────────────────────────────
const ADMIN_USERNAME = 'auraadmin';
const ADMIN_PASSWORD = 'Vishnu@Krishna';
const ADMIN_EMAIL = 'krishadmin@auraai.app';

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

/**
 * Ensure the built-in Aura owner exists before attempting its login.
 * Startup migrations are intentionally asynchronous on serverless cold starts,
 * so the login route must not depend on them having finished already.
 */
async function ensureAdminAccountForLogin() {
  try {
    // Keep this migration minimal and idempotent; Vercel may invoke login on a
    // cold start before the normal background migration has completed.
    await db.query(`CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      first_name VARCHAR(255),
      last_name VARCHAR(255),
      email VARCHAR(255) UNIQUE,
      phone VARCHAR(100),
      is_active BOOLEAN DEFAULT true,
      onboarding_completed BOOLEAN DEFAULT true,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    )`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS username TEXT`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS password_salt TEXT`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT DEFAULT 'member'`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT true`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS onboarding_completed BOOLEAN DEFAULT true`);
    await ensureRoleConstraint();

    const salt = crypto.randomBytes(16).toString('hex');
    const hash = hashPassword(ADMIN_PASSWORD, salt);
    // Match an existing admin by either canonical username or canonical/legacy
    // email before inserting.
    const existing = await db.query(
      `SELECT id, username, email FROM users
        WHERE LOWER(COALESCE(username, '')) = $1
           OR LOWER(COALESCE(email, '')) IN ($2, 'aurabackoffice123@gmail.com', 'admin@aurai.clinic')
        ORDER BY CASE WHEN LOWER(COALESCE(email, '')) = $2 THEN 0
                      WHEN LOWER(COALESCE(username, '')) = $1 THEN 1 ELSE 2 END, id
        LIMIT 1`,
      [ADMIN_USERNAME.toLowerCase(), ADMIN_EMAIL.toLowerCase()]
    );

    if (existing.rows.length) {
      await db.query(
        `UPDATE users SET username = $1, email = $2, first_name = 'Krishna',
           last_name = 'Admin', password_hash = $3, password_salt = $4,
           role = 'owner', is_active = true, onboarding_completed = true
         WHERE id = $5`,
        [ADMIN_USERNAME, ADMIN_EMAIL, hash, salt, existing.rows[0].id]
      ).catch(async () => {
        await db.query(
          `UPDATE users SET password_hash = $1, password_salt = $2, role = 'owner', is_active = true
           WHERE id = $3`,
          [hash, salt, existing.rows[0].id]
        );
      });
    } else {
      await db.query(
        `INSERT INTO users
           (username, first_name, last_name, email, password_hash, password_salt, role, is_active, onboarding_completed, created_at)
         VALUES ($1, 'Krishna', 'Admin', $2, $3, $4, 'owner', true, true, NOW())
         ON CONFLICT DO NOTHING`,
        [ADMIN_USERNAME, ADMIN_EMAIL, hash, salt]
      );
    }
  } catch (err) {
    console.error('[ensureAdminAccountForLogin Error]:', err.message);
  }
}

/** Resolve the signed-in user + normalised role from the session cookie. */
async function getRequestActor(req) {
  try {
    const match = /(?:^|;\s*)aura_user_email=([^;]+)/.exec(req.headers.cookie || '');
    if (!match) return null;
    const email = decodeURIComponent(match[1]).trim();
    const r = await db.query(
      'SELECT id, email, username, role FROM users WHERE LOWER(email) = LOWER($1)',
      [email]
    );
    const user = r.rows[0];
    if (!user) return null;
    return { user, role: normalizeRole(user.role, user) };
  } catch {
    return null;
  }
}

/**
 * The users table shipped with a CHECK constraint limited to owner/admin/member.
 * RBAC also needs leader/executive, so widen the allowed set (idempotent).
 */
async function ensureRoleConstraint() {
  try {
    const existing = await db.query(`
      SELECT conname, pg_get_constraintdef(oid) AS def
        FROM pg_constraint
       WHERE conrelid = 'users'::regclass AND contype = 'c'`);
    const roleChecks = existing.rows.filter((r) => /\brole\b/i.test(r.def));
    if (roleChecks.length === 0) return;
    if (roleChecks.every((r) => r.def.includes("'leader'") && r.def.includes("'executive'"))) return;

    for (const row of roleChecks) {
      await db.query(`ALTER TABLE users DROP CONSTRAINT IF EXISTS "${row.conname}"`);
    }
    await db.query(
      `ALTER TABLE users ADD CONSTRAINT users_role_check
         CHECK (role IN ('owner', 'admin', 'leader', 'executive', 'member', 'staff', 'agent'))`
    );
  } catch (e) {
    console.error('[Startup Migration] role constraint error:', e.message);
  }
}

async function seedAdminUser() {
  try {
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS username TEXT;`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS password_salt TEXT;`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT;`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT DEFAULT 'member';`);
    await db.query(`ALTER TABLE users ALTER COLUMN role SET DEFAULT 'member';`);
    await ensureRoleConstraint();
    // Keep the seeded admin as a full-access owner; anything without an explicit
    // role falls back to least privilege (member → executive).
    await db.query(
      `UPDATE users SET role = 'owner' WHERE (LOWER(username) = $1 OR LOWER(email) = $2) AND (role IS NULL OR role = '')`,
      [ADMIN_USERNAME.toLowerCase(), ADMIN_EMAIL.toLowerCase()]
    );
    await db.query(`UPDATE users SET role = 'member' WHERE role IS NULL OR role = ''`);

    const salt = crypto.randomBytes(16).toString('hex');
    const hash = hashPassword(ADMIN_PASSWORD, salt);

    const existing = await db.query(
      `SELECT id FROM users WHERE LOWER(username) = $1 OR LOWER(email) = $2 OR LOWER(email) = 'aurabackoffice123@gmail.com'`,
      [ADMIN_USERNAME.toLowerCase(), ADMIN_EMAIL.toLowerCase()]
    );

    if (existing.rows.length === 0) {
      await db.query(
        `INSERT INTO users (username, first_name, last_name, email, password_hash, password_salt, role, is_active, onboarding_completed, created_at)
         VALUES ($1, 'Krishna', 'Admin', $2, $3, $4, 'owner', true, true, NOW())`,
        [ADMIN_USERNAME, ADMIN_EMAIL, hash, salt]
      );
      console.log('[Auth] ✅ Seeded admin user: auraadmin');
    } else {
      for (const row of existing.rows) {
        await db.query(
          `UPDATE users SET username = $1, email = $2, password_salt = $3, password_hash = $4, role = 'owner', is_active = true, onboarding_completed = true WHERE id = $5`,
          [ADMIN_USERNAME, ADMIN_EMAIL, salt, hash, row.id]
        );
      }
      console.log('[Auth] ✅ Force-synced admin password for username: auraadmin (Vishnu@Krishna)');
    }
  } catch (err) {
    console.error('[Auth] seed admin error:', err.message);
  }
}

// ── STARTUP MIGRATIONS — Run once on cold start ────────────────────────────────
(async () => {
  try {
    console.log('[Startup Migration] Running database migrations...');
    // Ensure users table exists with all required columns
    await db.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        first_name VARCHAR(255),
        last_name VARCHAR(255),
        email VARCHAR(255) UNIQUE,
        phone VARCHAR(100),
        company_name TEXT,
        business_why TEXT,
        is_active BOOLEAN DEFAULT true,
        onboarding_completed BOOLEAN DEFAULT true,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS company_name TEXT;`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS business_why TEXT;`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT;`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS first_name TEXT;`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_name TEXT;`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT DEFAULT 'member';`);
    await db.query(`ALTER TABLE users ALTER COLUMN role SET DEFAULT 'member';`);
    await ensureRoleConstraint();
    await db.query(
      `UPDATE users SET role = 'owner' WHERE (LOWER(username) = $1 OR LOWER(email) = $2) AND (role IS NULL OR role = '')`,
      [ADMIN_USERNAME.toLowerCase(), ADMIN_EMAIL.toLowerCase()]
    );
    await db.query(`UPDATE users SET role = 'member' WHERE role IS NULL OR role = ''`);

    // Ensure branding_settings table exists
    await db.query(`
      CREATE TABLE IF NOT EXISTS branding_settings (
        id SERIAL PRIMARY KEY,
        user_id INTEGER,
        company_name VARCHAR(255),
        tagline TEXT,
        contact_info TEXT,
        website VARCHAR(255),
        phone VARCHAR(100),
        brand_color VARCHAR(50) DEFAULT '#D42370',
        logo_base64 TEXT,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);
    await db.query(`ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS user_id INTEGER;`);
    await db.query(`ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS company_name VARCHAR(255);`);
    await db.query(`ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS tagline TEXT;`);
    await db.query(`ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS contact_info TEXT;`);
    await db.query(`ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS website VARCHAR(255);`);
    await db.query(`ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS phone VARCHAR(100);`);
    await db.query(`ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS brand_color VARCHAR(50) DEFAULT '#D42370';`);
    await db.query(`ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS logo_base64 TEXT;`);
    await db.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS lead_owner TEXT;`);

    // Ensure smtp_settings table exists
    await db.query(`
      CREATE TABLE IF NOT EXISTS smtp_settings (
        id SERIAL PRIMARY KEY,
        user_id INTEGER UNIQUE,
        host VARCHAR(255),
        port INTEGER DEFAULT 587,
        smtp_user VARCHAR(255),
        pass TEXT,
        from_email VARCHAR(255),
        from_name VARCHAR(255),
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);
    await db.query(`ALTER TABLE smtp_settings ADD COLUMN IF NOT EXISTS user_id INTEGER;`);
    await db.query(`ALTER TABLE smtp_settings ADD COLUMN IF NOT EXISTS smtp_user VARCHAR(255);`);
    await db.query(`ALTER TABLE smtp_settings ADD COLUMN IF NOT EXISTS pass TEXT;`);
    await db.query(`ALTER TABLE smtp_settings ADD COLUMN IF NOT EXISTS from_email VARCHAR(255);`);
    await db.query(`ALTER TABLE smtp_settings ADD COLUMN IF NOT EXISTS from_name VARCHAR(255);`);
    await db.query(`ALTER TABLE outreach_emails ADD COLUMN IF NOT EXISTS sent_at TIMESTAMPTZ;`);
    await db.query(`ALTER TABLE outreach_emails ADD COLUMN IF NOT EXISTS user_id INT;`);
    await db.query(`ALTER TABLE outreach_emails ADD COLUMN IF NOT EXISTS recipient_email TEXT;`);
    await db.query(`ALTER TABLE outreach_emails ADD COLUMN IF NOT EXISTS to_email TEXT;`);
    await db.query(`ALTER TABLE outreach_emails ADD COLUMN IF NOT EXISTS to_name TEXT;`);
    await db.query(`ALTER TABLE outreach_emails ADD COLUMN IF NOT EXISTS company TEXT;`);
    await db.query(`ALTER TABLE outreach_emails ADD COLUMN IF NOT EXISTS message_id TEXT;`);

    // NOTE: SMTP settings are now managed via .env and smtp_settings table only.
    // Do NOT force-override smtp_settings here — that broke Office365 sending.
    console.log('[Startup] SMTP settings preserved from .env / smtp_settings table. From:', process.env.SMTP_USER || 'Backoffice@auralaserclinic.com');

    // ONE-TIME FIX: Remove stale Gmail (aurabackoffice123) smtp_settings rows from DB
    // so the correct Office365 credentials from .env are used instead.
    try {
      const staleRes = await db.query(
        `SELECT id FROM smtp_settings WHERE smtp_user LIKE '%aurabackoffice123%' OR from_email LIKE '%aurabackoffice123%'`
      );
      if (staleRes.rows.length > 0) {
        await db.query(`DELETE FROM smtp_settings WHERE smtp_user LIKE '%aurabackoffice123%' OR from_email LIKE '%aurabackoffice123%'`);
        console.log(`[Startup] ✅ Removed ${staleRes.rows.length} stale Gmail smtp_settings row(s). Office365 credentials from .env will now be used.`);
      } else {
        console.log('[Startup] smtp_settings OK — no stale Gmail rows found.');
      }
    } catch (smtpCleanErr) {
      console.warn('[Startup] smtp_settings cleanup skipped (table may not exist yet):', smtpCleanErr.message);
    }

    // Ensure calendly_events table exists (synced Calendly bookings)
    await db.query(`
      CREATE TABLE IF NOT EXISTS calendly_events (
        id SERIAL PRIMARY KEY,
        user_id INT,
        calendly_uri TEXT UNIQUE,
        invitee_uri TEXT,
        invitee_name TEXT,
        invitee_email TEXT,
        event_name TEXT,
        start_time TIMESTAMPTZ,
        end_time TIMESTAMPTZ,
        status TEXT DEFAULT 'confirmed',
        location TEXT,
        meeting_link TEXT,
        questions JSONB DEFAULT '[]',
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await db.query(`ALTER TABLE calendly_events ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN DEFAULT FALSE;`);
    await db.query(`ALTER TABLE calendly_events ADD COLUMN IF NOT EXISTS source TEXT;`);
    await db.query(`ALTER TABLE calendly_events ADD COLUMN IF NOT EXISTS metadata JSONB;`);
    await db.query(`ALTER TABLE calendly_events ADD COLUMN IF NOT EXISTS resolved_branch TEXT;`);
    await db.query(`ALTER TABLE calendly_events ADD COLUMN IF NOT EXISTS resolved_provider TEXT;`);
    await db.query(`ALTER TABLE calendly_events ADD COLUMN IF NOT EXISTS resolved_concern TEXT;`);
    await db.query(`ALTER TABLE calendly_events ADD COLUMN IF NOT EXISTS resolved_source TEXT;`);
    await db.query(`ALTER TABLE calendly_events ADD COLUMN IF NOT EXISTS interaction_id TEXT;`);
    await db.query(`ALTER TABLE calendly_events ADD COLUMN IF NOT EXISTS call_id INT;`);
    await db.query(`ALTER TABLE calendly_events ADD COLUMN IF NOT EXISTS booking_created_at TIMESTAMPTZ;`);
    // Ensure whatsapp_conversations & whatsapp_messages tables exist
    await db.query(`
      CREATE TABLE IF NOT EXISTS whatsapp_conversations (
        id SERIAL PRIMARY KEY,
        user_id INT,
        lead_id INT UNIQUE,
        phone TEXT,
        status TEXT DEFAULT 'Active',
        last_message TEXT,
        state TEXT DEFAULT 'hook_sent',
        last_message_at TIMESTAMPTZ DEFAULT NOW(),
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS whatsapp_messages (
        id SERIAL PRIMARY KEY,
        user_id INT,
        lead_id INT,
        phone TEXT,
        body TEXT,
        direction TEXT DEFAULT 'outbound',
        status TEXT DEFAULT 'sent',
        timestamp TIMESTAMPTZ DEFAULT NOW(),
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    // Ensure meetings table exists (internal CRM meetings)
    await db.query(`
      CREATE TABLE IF NOT EXISTS meetings (
        id SERIAL PRIMARY KEY,
        user_id INT,
        lead_id INT REFERENCES leads(id) ON DELETE CASCADE,
        title TEXT,
        type TEXT DEFAULT 'discovery',
        scheduled_at TIMESTAMPTZ,
        duration INT DEFAULT 30,
        status TEXT DEFAULT 'scheduled',
        meeting_url TEXT,
        notes TEXT,
        google_calendar_event_id TEXT,
        pain_points JSONB DEFAULT '[]',
        next_action TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await db.query(`ALTER TABLE meetings ADD COLUMN IF NOT EXISTS user_id INT;`);
    await db.query(`ALTER TABLE meetings ADD COLUMN IF NOT EXISTS title TEXT;`);
    await db.query(`ALTER TABLE meetings ADD COLUMN IF NOT EXISTS type TEXT DEFAULT 'discovery';`);
    await db.query(`ALTER TABLE meetings ADD COLUMN IF NOT EXISTS google_calendar_event_id TEXT;`);
    await db.query(`ALTER TABLE meetings ADD COLUMN IF NOT EXISTS pain_points JSONB DEFAULT '[]';`);
    await db.query(`ALTER TABLE meetings ALTER COLUMN pain_points DROP DEFAULT;`);
    await db.query(`ALTER TABLE meetings ALTER COLUMN pain_points TYPE JSONB USING to_jsonb(pain_points);`);
    await db.query(`ALTER TABLE meetings ALTER COLUMN pain_points SET DEFAULT '[]';`);
    await db.query(`ALTER TABLE meetings ADD COLUMN IF NOT EXISTS next_action TEXT;`);
    await db.query(`ALTER TABLE meetings ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();`);

    await seedAdminUser();
    await db.query(`
      CREATE TABLE IF NOT EXISTS debug_logs (
        id SERIAL PRIMARY KEY,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        event_type TEXT,
        data JSONB
      );

      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS conversation_id INT;
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS lead_id INT;
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS phone TEXT;
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS direction TEXT DEFAULT 'inbound';
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS content TEXT;
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS body TEXT;
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS template_name TEXT;
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS meta_message_id TEXT;
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS wa_message_id TEXT;
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'sent';
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS sent_at TIMESTAMPTZ DEFAULT NOW();
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS timestamp TIMESTAMPTZ DEFAULT NOW();
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS error_code TEXT;
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS error_message TEXT;

      ALTER TABLE whatsapp_conversations ADD COLUMN IF NOT EXISTS lead_id INT;
      ALTER TABLE whatsapp_conversations ADD COLUMN IF NOT EXISTS phone TEXT;
      ALTER TABLE whatsapp_conversations ADD COLUMN IF NOT EXISTS wa_phone_number TEXT;
      ALTER TABLE whatsapp_conversations ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'Active';
      ALTER TABLE whatsapp_conversations ADD COLUMN IF NOT EXISTS state TEXT DEFAULT 'hook_sent';
      ALTER TABLE whatsapp_conversations ADD COLUMN IF NOT EXISTS last_message TEXT;
      ALTER TABLE whatsapp_conversations ADD COLUMN IF NOT EXISTS last_message_at TIMESTAMPTZ DEFAULT NOW();
      ALTER TABLE whatsapp_conversations ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();
      ALTER TABLE whatsapp_conversations ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();
      ALTER TABLE whatsapp_conversations ADD COLUMN IF NOT EXISTS unread_count INT DEFAULT 0;
      -- Contact name fields for AI voice call integration
      ALTER TABLE whatsapp_conversations ADD COLUMN IF NOT EXISTS name_original TEXT;
      ALTER TABLE whatsapp_conversations ADD COLUMN IF NOT EXISTS name_english TEXT;
      ALTER TABLE whatsapp_conversations ADD COLUMN IF NOT EXISTS name_source TEXT DEFAULT 'import';

      UPDATE whatsapp_messages 
      SET content = 'Welcome and congratulations!! This message demonstrates your ability to send a WhatsApp message notification from the Cloud API, hosted by Meta. Thank you for taking the time to test with us.',
          body = 'Welcome and congratulations!! This message demonstrates your ability to send a WhatsApp message notification from the Cloud API, hosted by Meta. Thank you for taking the time to test with us.'
      WHERE content LIKE '%Welcome and thank%' OR body LIKE '%Welcome and thank%';

      -- Contact name fields for AI voice call integration
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS name_original TEXT;
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS name_english TEXT;
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS name_source TEXT DEFAULT 'import';

      CREATE TABLE IF NOT EXISTS lead_lists (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS lead_list_items (
        id SERIAL PRIMARY KEY,
        list_id INT REFERENCES lead_lists(id) ON DELETE CASCADE,
        lead_id INT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(list_id, lead_id)
      );

      ALTER TABLE leads ADD COLUMN IF NOT EXISTS is_dead_website BOOLEAN DEFAULT FALSE;
      -- Ensure leads table columns are nullable with proper defaults for phone/bulk leads
      ALTER TABLE leads ALTER COLUMN email DROP NOT NULL;
      ALTER TABLE leads ALTER COLUMN first_name DROP NOT NULL;
      ALTER TABLE leads ALTER COLUMN last_name DROP NOT NULL;
      ALTER TABLE leads ALTER COLUMN company DROP NOT NULL;
      ALTER TABLE leads ALTER COLUMN country DROP NOT NULL;
      ALTER TABLE leads ALTER COLUMN designation DROP NOT NULL;
      ALTER TABLE leads ALTER COLUMN industry DROP NOT NULL;
      ALTER TABLE leads ALTER COLUMN email SET DEFAULT '';
      ALTER TABLE leads ALTER COLUMN first_name SET DEFAULT 'Lead';
      ALTER TABLE leads ALTER COLUMN last_name SET DEFAULT '';
      ALTER TABLE leads ALTER COLUMN company SET DEFAULT '';
      ALTER TABLE leads ALTER COLUMN country SET DEFAULT 'India';
      ALTER TABLE leads ALTER COLUMN designation SET DEFAULT '';
      ALTER TABLE leads ALTER COLUMN industry SET DEFAULT '';
      ALTER TABLE leads DROP CONSTRAINT IF EXISTS leads_email_unique;
      CREATE UNIQUE INDEX IF NOT EXISTS leads_email_unique_nonempty ON leads (LOWER(email)) WHERE email IS NOT NULL AND email != '';
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS website_status TEXT DEFAULT 'unknown';
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS is_fake BOOLEAN DEFAULT FALSE;

      CREATE TABLE IF NOT EXISTS ai_calls (
        id SERIAL PRIMARY KEY,
        lead_id INT REFERENCES leads(id) ON DELETE CASCADE,
        conversation_id TEXT UNIQUE,
        call_sid TEXT,
        to_phone TEXT,
        from_phone TEXT,
        lead_name TEXT,
        lead_name_original TEXT,
        lead_name_english TEXT,
        lead_name_source TEXT DEFAULT 'call',
        company_name TEXT,
        status TEXT DEFAULT 'in-progress',
        booking_type TEXT DEFAULT 'proposal_call',
        started_at TIMESTAMPTZ DEFAULT NOW(),
        duration_secs INT DEFAULT 0,
        transcript_summary TEXT,
        transcript JSONB,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
      
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS do_not_call BOOLEAN DEFAULT FALSE;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS last_ai_call_status TEXT;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS last_ai_call_at TIMESTAMPTZ;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS last_ai_call_request_id TEXT;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS campaign_name TEXT;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS campaign_id INT;
      
      -- Contact name fields for AI voice call integration
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS name_original TEXT;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS name_english TEXT;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS name_source TEXT DEFAULT 'import';
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS name_locked BOOLEAN DEFAULT FALSE;
      
      CREATE TABLE IF NOT EXISTS bulk_campaigns (
        id SERIAL PRIMARY KEY,
        name TEXT,
        branch TEXT,
        enabled BOOLEAN DEFAULT FALSE,
        status TEXT DEFAULT 'draft',
        max_attempts INT DEFAULT 2,
        retry_delay_min INT DEFAULT 30,
        gap_seconds INT DEFAULT 20,
        total INT DEFAULT 0,
        created_by INT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        started_at TIMESTAMPTZ,
        finished_at TIMESTAMPTZ,
        error_message TEXT
      );

      CREATE TABLE IF NOT EXISTS bulk_contacts (
        id SERIAL PRIMARY KEY,
        campaign_id INT REFERENCES bulk_campaigns(id) ON DELETE CASCADE,
        name TEXT,
        company TEXT,
        phone_e164 TEXT,
        phone10 TEXT,
        email TEXT,
        extra_json JSONB,
        lead_id INT,
        status TEXT DEFAULT 'pending',
        attempts INT DEFAULT 0,
        last_attempt_at TIMESTAMPTZ,
        next_attempt_at TIMESTAMPTZ,
        last_request_id TEXT,
        booked_datetime_text TEXT,
        last_summary TEXT,
        last_sentiment TEXT,
        recording_url TEXT,
        transcript JSONB
      );

      CREATE TABLE IF NOT EXISTS bulk_attempts (
        id SERIAL PRIMARY KEY,
        contact_id INT REFERENCES bulk_contacts(id) ON DELETE CASCADE,
        campaign_id INT REFERENCES bulk_campaigns(id) ON DELETE CASCADE,
        attempt_no INT,
        request_id TEXT,
        started_at TIMESTAMPTZ DEFAULT NOW(),
        ended_at TIMESTAMPTZ,
        duration_sec INT,
        call_status TEXT,
        outcome TEXT,
        summary TEXT,
        sentiment TEXT,
        recording_url TEXT,
        transcript JSONB,
        raw_json JSONB
      );

      ALTER TABLE bulk_campaigns ADD COLUMN IF NOT EXISTS sarvam_campaign_id TEXT;
      ALTER TABLE bulk_campaigns ADD COLUMN IF NOT EXISTS branch TEXT;
      ALTER TABLE bulk_attempts ADD COLUMN IF NOT EXISTS interaction_id TEXT;
      ALTER TABLE bulk_campaigns ADD COLUMN IF NOT EXISTS sarvam_settings JSONB;

      -- Columns added after the bulk-calling tables were first created. CREATE TABLE
      -- IF NOT EXISTS does not add columns to an existing table, so backfill them here.
      ALTER TABLE bulk_attempts ADD COLUMN IF NOT EXISTS sentiment TEXT;
      ALTER TABLE bulk_attempts ADD COLUMN IF NOT EXISTS recording_url TEXT;
      ALTER TABLE bulk_attempts ADD COLUMN IF NOT EXISTS transcript JSONB;
      ALTER TABLE bulk_contacts ADD COLUMN IF NOT EXISTS last_sentiment TEXT;
      ALTER TABLE bulk_contacts ADD COLUMN IF NOT EXISTS recording_url TEXT;
      ALTER TABLE bulk_contacts ADD COLUMN IF NOT EXISTS transcript JSONB;
      ALTER TABLE bulk_contacts ADD COLUMN IF NOT EXISTS booked_datetime_text TEXT;
      ALTER TABLE bulk_contacts ADD COLUMN IF NOT EXISTS last_request_id TEXT;
      
      -- Contact name fields for AI voice call integration
      ALTER TABLE bulk_contacts ADD COLUMN IF NOT EXISTS name_original TEXT;
      ALTER TABLE bulk_contacts ADD COLUMN IF NOT EXISTS name_english TEXT;
      ALTER TABLE bulk_contacts ADD COLUMN IF NOT EXISTS name_source TEXT DEFAULT 'import';
      ALTER TABLE bulk_attempts ADD COLUMN IF NOT EXISTS lead_name TEXT;
      ALTER TABLE bulk_attempts ADD COLUMN IF NOT EXISTS lead_name_original TEXT;
      ALTER TABLE bulk_attempts ADD COLUMN IF NOT EXISTS lead_name_english TEXT;
      ALTER TABLE bulk_attempts ADD COLUMN IF NOT EXISTS lead_name_source TEXT DEFAULT 'call';

      -- Contact name fields for AI voice call integration (ai_calls)
      ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS from_phone TEXT;
      ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS lead_name_original TEXT;
      ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS lead_name_english TEXT;
      ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS lead_name_source TEXT DEFAULT 'call';
      ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS agent_name TEXT;
      ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS agent_type TEXT;

      -- Contact name fields for AI voice call integration (clinic_appointments)
      ALTER TABLE clinic_appointments ADD COLUMN IF NOT EXISTS patient_name_original TEXT;
      ALTER TABLE clinic_appointments ADD COLUMN IF NOT EXISTS patient_name_english TEXT;
      ALTER TABLE clinic_appointments ADD COLUMN IF NOT EXISTS patient_name_source TEXT DEFAULT 'import';
    `);
    console.log('[Startup Migration] ✅ All migrations complete including leads dead pool, lead_lists, ai_calls & bulk calling.');

    // Cleanup: Clear any stuck "calling" contacts from previous runs
    try {
      const stuckCalls = await db.query(`UPDATE bulk_contacts SET status = 'no_answer', last_summary = 'Call stuck from previous session - cleared on startup' WHERE status = 'calling'`);
      if (stuckCalls.rowCount > 0) {
        console.log(`[Startup] 🧹 Cleared ${stuckCalls.rowCount} stuck "calling" contacts`);
      }
    } catch (err) {
      console.warn('[Startup] ⚠️ Could not clear stuck calls:', err.message);
    }

    // Automatic reconciliation: sync bulk_attempts and bulk_contacts transcripts & recordings from ai_calls
    try {
      await db.query(`
        UPDATE bulk_attempts ba
           SET transcript = ac.transcript,
               recording_url = COALESCE(ba.recording_url, ac.recording_url)
          FROM ai_calls ac
         WHERE (ac.conversation_id = ba.interaction_id OR ac.call_sid = ba.request_id)
           AND (ba.transcript IS NULL OR jsonb_typeof(ba.transcript) = 'null')
           AND ac.transcript IS NOT NULL AND jsonb_typeof(ac.transcript) != 'null';

        UPDATE bulk_contacts bc
           SET transcript = ba.transcript,
               recording_url = COALESCE(bc.recording_url, ba.recording_url)
          FROM bulk_attempts ba
         WHERE ba.contact_id = bc.id
           AND (bc.transcript IS NULL OR jsonb_typeof(bc.transcript) = 'null')
           AND ba.transcript IS NOT NULL AND jsonb_typeof(ba.transcript) != 'null';
      `);
      console.log('[Startup] ✅ Synced bulk_attempts & bulk_contacts transcripts from ai_calls');
    } catch (err) {
      console.warn('[Startup] ⚠️ Bulk transcript sync warning:', err.message);
    }
  } catch (err) {
    console.error('[Startup Migration] ❌ Error:', err.message);
  }
})();


async function recordDebugLog(eventType, data) {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS debug_logs (
        id SERIAL PRIMARY KEY,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        event_type TEXT,
        data JSONB
      );
    `);
    const payload = typeof data === 'object' && data !== null ? data : { message: String(data) };
    await db.query(
      `INSERT INTO debug_logs (event_type, data, created_at) VALUES ($1, $2::jsonb, NOW())`,
      [eventType, JSON.stringify(payload)]
    );
  } catch (err) {
    console.error(`[recordDebugLog error]:`, err.message);
  }
}

// ─── DEBUG LOGS API ─────────────────────────────────────────────────────────
app.get(['/api/debug-logs', '/api/useGetDebugLogs'], async (req, res) => {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS debug_logs (
        id SERIAL PRIMARY KEY,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        event_type TEXT,
        data JSONB
      );
    `);
    const r = await db.query(
      `SELECT id, created_at as "createdAt", event_type as "eventType", data FROM debug_logs ORDER BY created_at DESC LIMIT 50`
    );
    res.json({ logs: r.rows });
  } catch (err) {
    console.error('[GET debug-logs error]:', err.message);
    res.json({ logs: [] });
  }
});

app.post(['/api/debug-logs/clear', '/api/useClearDebugLogs'], async (req, res) => {
  try {
    await db.query(`DELETE FROM debug_logs`);
    res.json({ success: true });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

automationsApi.init();
agentHubApi.init();
app.use('/api/clinic', require('./clinic-os').router);
app.use('/api/clinic/visibility-audit', require('./visibility-audit').router);
app.use('/api/visibility-audit', require('./visibility-audit').router);
app.use('/api/ai-calls', aiCallsApi.router);
app.use('/api/sarvam/webhook', sarvamWebhookApi.router);
app.use('/api/bulk-calling', require('./bulk-calling').router);
app.use('/api/meta', require('./meta-webhook'));

// Client error reporting from ErrorBoundary
app.post('/api/client-error', (req, res) => {
  const { error, stack, componentStack, url } = req.body || {};
  console.error(`[ClientError] ${url || 'unknown url'}:`, error || 'unknown error');
  console.error(`[ClientError] componentStack: ${(componentStack || '').slice(0, 500)}`);
  console.error(`[ClientError] stack: ${(stack || '').slice(0, 800)}`);
  res.json({ success: true });
});

// ── Calendly integration ──────────────────────────────────────────────────────
function extractLocation(event) {
  const loc = event?.location;
  if (!loc) return { location: 'meet', meetingLink: '' };
  const type = loc.type || '';
  if (type === 'google_conference') return { location: 'meet', meetingLink: loc.join_url || '' };
  if (type === 'zoom') return { location: 'meet', meetingLink: loc.join_url || '' };
  if (type === 'physical') return { location: 'inperson', meetingLink: loc.location || '' };
  if (loc.link) return { location: 'meet', meetingLink: loc.link };
  if (loc.join_url) return { location: 'meet', meetingLink: loc.join_url };
  return { location: 'meet', meetingLink: '' };
}

async function upsertCalendlyEvent(userId, scheduledEvent, invitee) {
  const { location, meetingLink } = extractLocation(scheduledEvent);
  const startIso = scheduledEvent.start_time ? new Date(scheduledEvent.start_time).toISOString() : null;
  const endIso = scheduledEvent.end_time ? new Date(scheduledEvent.end_time).toISOString() : null;
  const questions = Array.isArray(invitee?.questions_and_answers) ? invitee.questions_and_answers : [];
  const qs = questions.reduce((acc, q) => {
    acc[q.question || ''] = q.answer || '';
    return acc;
  }, {});
  const isPast = startIso && new Date(startIso).getTime() < Date.now();
  const status = scheduledEvent.status === 'canceled' ? 'cancelled' : (isPast ? 'completed' : 'confirmed');
  const prev = await db.query('SELECT id, status FROM calendly_events WHERE calendly_uri = $1', [scheduledEvent.uri]);
  const wasNew = prev.rows.length === 0;
  const insertRes = await db.query(
    `INSERT INTO calendly_events (user_id, calendly_uri, invitee_uri, invitee_name, invitee_email, event_name, start_time, end_time, status, location, meeting_link, questions, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW())
     ON CONFLICT (calendly_uri) DO UPDATE SET
       invitee_uri = EXCLUDED.invitee_uri,
       invitee_name = EXCLUDED.invitee_name,
       invitee_email = EXCLUDED.invitee_email,
       event_name = EXCLUDED.event_name,
       start_time = EXCLUDED.start_time,
       end_time = EXCLUDED.end_time,
       status = EXCLUDED.status,
       location = EXCLUDED.location,
       meeting_link = EXCLUDED.meeting_link,
       questions = EXCLUDED.questions
     RETURNING id`,
    [userId, scheduledEvent.uri, invitee?.uri || null, invitee?.name || 'Invitee', cleanEmail(invitee?.email), scheduledEvent.name || 'Meeting', startIso, endIso, status, location, meetingLink, JSON.stringify(qs)]
  );
  const eventId = insertRes.rows[0].id;
  if (wasNew && status === 'confirmed') {
    await automationsApi.triggerAutomation(userId, 'call_booked', {
      entity_type: 'appointment',
      entity_id: eventId,
      entity_name: invitee?.name || 'Invitee',
      first_name: (invitee?.name || '').split(' ')[0],
      last_name: (invitee?.name || '').split(' ').slice(1).join(' '),
      name: invitee?.name || 'there',
      email: cleanEmail(invitee?.email),
      phone: qs['Phone / WhatsApp'] || qs['phone'] || '',
      company: '',
      date: startIso,
      time: startIso,
      meeting_link: meetingLink || '',
      service: 'Aura Skin Clinic',
    });
  } else if (!wasNew && status === 'cancelled' && prev.rows[0].status !== 'cancelled') {
    await automationsApi.triggerAutomation(userId, 'missed_booking', {
      entity_type: 'appointment',
      entity_id: eventId,
      entity_name: invitee?.name || 'Invitee',
      first_name: (invitee?.name || '').split(' ')[0],
      last_name: (invitee?.name || '').split(' ').slice(1).join(' '),
      name: invitee?.name || 'there',
      email: cleanEmail(invitee?.email),
      phone: qs['Phone / WhatsApp'] || qs['phone'] || '',
      date: startIso,
      time: startIso,
      service: 'Aura Skin Clinic',
    });
  }
}

const isPlaceholderEmail = (e) => {
  if (!e) return true;
  const str = String(e).trim().toLowerCase();
  return (
    str === '' ||
    str.startsWith('noemail') ||
    str.includes('noemail+') ||
    /@sms\.cal\.com$/i.test(str) ||
    /@cal\.com$/i.test(str) ||
    /@patient\.auraclinic\.in$/i.test(str) ||
    /^noemail\+.*@auralaser\.co\.in$/i.test(str)
  );
};
const cleanEmail = (e) => (isPlaceholderEmail(e) ? null : String(e).trim());

function resolveBookingBranch(q, notes) {
  const direct = q?.branch || q?.['Branch'] || q?.branchName || q?.['Branch Name'] || '';
  let branch = String(direct || '').trim();
  if (!branch) {
    const m = /Branch:\s*([A-Za-z ]+?)(?:\s*\||$)/i.exec(String(notes || ''));
    if (m) branch = m[1].trim();
  }
  if (!branch || /^vadodara$/i.test(branch)) return '';
  return branch;
}

function mapCalendlyToAppointment(row) {
  const dt = row.start_time ? new Date(row.start_time) : null;
  let dateStr = null;
  let timeStr = null;
  if (dt && !isNaN(dt.getTime())) {
    const istDt = new Date(dt.getTime() + (5.5 * 60 * 60 * 1000));
    dateStr = `${istDt.getUTCFullYear()}-${String(istDt.getUTCMonth() + 1).padStart(2, '0')}-${String(istDt.getUTCDate()).padStart(2, '0')}`;
    timeStr = `${String(istDt.getUTCHours()).padStart(2, '0')}:${String(istDt.getUTCMinutes()).padStart(2, '0')}`;
  }
  const q = row.questions || {};

  const rawLoc = String(row.location || '').trim();
  const rawLink = String(row.meeting_link || '').trim();

  // A meeting link is ONLY valid if it starts with http:// or https://
  const validLink = (rawLink.startsWith('http://') || rawLink.startsWith('https://'))
    ? rawLink
    : ((rawLoc.startsWith('http://') || rawLoc.startsWith('https://')) ? rawLoc : '');

  const isMeet = validLink.length > 0;

  const rawEmail = row.invitee_email || '';
  const isSynthetic = rawEmail.includes('@sms.cal.com') || rawEmail.endsWith('@cal.com');

  let phoneVal = q['Phone / WhatsApp'] || q['phone'] || '';
  if (!phoneVal && isSynthetic) {
    const match = rawEmail.match(/^(\d+)/);
    if (match) phoneVal = match[1];
  }

  const cleanEmailValue = isSynthetic ? '' : cleanEmail(rawEmail);
  const notesText = q['notes'] || q['Please provide a brief summary of your business & what it is that you do?'] || q['business'] || '';
  const branch = resolveBookingBranch(q, notesText);

  return {
    id: row.id,
    name: cleanEnglishName(row.invitee_name),
    email: cleanEmailValue,
    phone: phoneVal,
    scheduledDate: dateStr,
    scheduledTime: timeStr,
    location: isMeet ? 'meet' : 'inperson',
    status: row.status,
    meetingLink: validLink,
    notes: notesText,
    branch,
    businessSummary: q['businessSummary'] || q['business'] || '',
    source: 'cal.com',
    calendlyUri: row.calendly_uri,
    createdAt: row.created_at,
    event_name: row.event_name,
    treatment: row.resolved_concern || row.event_name || 'Clinic Consultation',
    concern: row.resolved_concern,
    provider: row.resolved_provider,
    metadata: row.metadata || null,
  };
}

// ── Cal.com & Calendly Integration ───────────────────────────────────────────
async function syncCalComBookings(userId) {
  const apiKey = process.env.CAL_API_KEY || process.env.CALCOM_API_KEY || 'cal_live_92ae6d6107040c70be9b0930559ffa17';
  if (!apiKey) return { added: 0, updated: 0, total: 0 };

  const res = await fetch('https://api.cal.com/v2/bookings', {
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'cal-api-version': '2024-08-13'
    }
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Cal.com API failed (${res.status}): ${txt.slice(0, 200)}`);
  }
  const body = await res.json();
  const bookings = body.data || [];

  const hidden = await db.query('SELECT calendly_uri FROM hidden_calendly_uris WHERE user_id = $1', [userId]);
  const hiddenUris = new Set(hidden.rows.map(r => r.calendly_uri));

  let added = 0;
  let updated = 0;

  const presentUris = new Set(bookings.map(b => `cal_${b.id || b.uid}`));
  const activeUris = Array.from(presentUris);
  if (activeUris.length > 0) {
    await db.query(
      `UPDATE calendly_events
          SET is_deleted = TRUE
        WHERE source = 'cal.com'
          AND calendly_uri != ALL($1::text[])`,
      [activeUris]
    );
  }

  for (const b of bookings) {
    const bookingUri = `cal_${b.id || b.uid}`;
    if (hiddenUris.has(bookingUri)) continue;

    const rawStatus = (b.status || '').toLowerCase();
    if (rawStatus === 'cancelled' || rawStatus === 'canceled' || rawStatus === 'rejected') {
      await db.query('UPDATE calendly_events SET status = $1, is_deleted = TRUE WHERE calendly_uri = $2', ['cancelled', bookingUri]);
      continue;
    }

    // Also skip if the booking was previously marked as deleted
    const existingCheck = await db.query('SELECT is_deleted FROM calendly_events WHERE calendly_uri = $1', [bookingUri]);
    if (existingCheck.rows[0]?.is_deleted) {
      continue;
    }

    const attendee = (b.attendees && b.attendees[0]) || {};
    const bfr = b.bookingFieldsResponses || {};
    
    const inviteeName = attendee.name || bfr.name || b.title?.split(' and ').pop()?.trim() || 'Invitee';
    const rawEmail = attendee.email || bfr.email || '';
    const inviteeEmail = cleanEmail(rawEmail);
    let phone = attendee.phoneNumber || bfr.attendeePhoneNumber || '';
    if (!phone && rawEmail) {
      if (rawEmail.includes('@sms.cal.com')) {
        const match = rawEmail.match(/^(\d+)/);
        if (match) phone = match[1];
      } else if (rawEmail.includes('noemail+')) {
        const match = rawEmail.match(/noemail\+(\d+)/);
        if (match) phone = match[1];
      }
    }

    const notes = b.description || bfr.notes || '';
    const isSkinnonest = isSkinnonestBooking(b);
    const resolved = resolveBookingFields(b);
    resolved.metadata = resolved.metadata || {};
    if (b.uid) resolved.metadata.cal_uid = b.uid;
    if (isSkinnonest) {
      resolved.concern = resolved.concern || 'Skinnonest Makeup Artist Partnership';
      resolved.provider = resolved.provider || 'Vishw';
      resolved.metadata = resolved.metadata || {};
      resolved.metadata.event_slug = 'skinnonest';
      resolved.metadata.coordinator = 'Misha';
      resolved.metadata.agent_type = 'makeup_artist';
    }

    const startIso = b.start ? new Date(b.start).toISOString() : null;
    const endIso = b.end ? new Date(b.end).toISOString() : null;
    const isPast = startIso && new Date(startIso).getTime() < Date.now();

    let status = 'confirmed';
    if (rawStatus === 'cancelled' || rawStatus === 'canceled' || rawStatus === 'rejected') {
      status = 'cancelled';
    } else if (isPast) {
      status = 'completed';
    } else if (rawStatus === 'accepted' || rawStatus === 'confirmed') {
      status = 'confirmed';
    }

    const locationStr = typeof bfr.location === 'object' ? (bfr.location?.optionValue || 'inperson') : (b.location || 'inperson');
    const meetingLink = b.meetingUrl || (typeof locationStr === 'string' && locationStr.startsWith('http') ? locationStr : '');
    const eventTitle = isSkinnonest ? 'Skinnonest Makeup Appointment' : (b.title || 'Aura Consultation');

    const questionsObj = {
      "Phone / WhatsApp": phone,
      "phone": phone,
      "notes": notes,
      "Please provide a brief summary of your business & what it is that you do?": notes
    };
    const branchKey = Object.keys(bfr).find(k => /branch/i.test(k));
    if (branchKey) questionsObj["branch"] = bfr[branchKey];

    const existing = await db.query('SELECT id, is_deleted, status FROM calendly_events WHERE calendly_uri = $1', [bookingUri]);
    if (existing.rows.length > 0 && existing.rows[0].is_deleted) {
      continue;
    }

    const wasNew = existing.rows.length === 0;

    const insertRes = await db.query(
      `INSERT INTO calendly_events (user_id, calendly_uri, invitee_uri, invitee_name, invitee_email, event_name, start_time, end_time, status, location, meeting_link, questions, created_at,
                                    metadata, resolved_branch, resolved_provider, resolved_concern, resolved_source, interaction_id, booking_created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW(),
               $13::jsonb, $14, $15, $16, $17, $18, $19)
       ON CONFLICT (calendly_uri) DO UPDATE SET
         user_id = EXCLUDED.user_id,
         invitee_name = EXCLUDED.invitee_name,
         invitee_email = EXCLUDED.invitee_email,
         event_name = EXCLUDED.event_name,
         start_time = EXCLUDED.start_time,
         end_time = EXCLUDED.end_time,
         status = EXCLUDED.status,
         location = EXCLUDED.location,
         meeting_link = EXCLUDED.meeting_link,
         questions = EXCLUDED.questions,
         metadata = EXCLUDED.metadata,
         resolved_branch = EXCLUDED.resolved_branch,
         resolved_provider = EXCLUDED.resolved_provider,
         resolved_concern = EXCLUDED.resolved_concern,
         resolved_source = EXCLUDED.resolved_source,
         interaction_id = EXCLUDED.interaction_id,
         booking_created_at = EXCLUDED.booking_created_at
       RETURNING id`,
      [userId, bookingUri, cleanEmail(attendee.email) || null, inviteeName, inviteeEmail, eventTitle, startIso, endIso, status, locationStr, meetingLink, JSON.stringify(questionsObj),
        JSON.stringify(resolved.metadata || {}), resolved.branch || null, resolved.provider || null,
        resolved.concern || null, resolved.source || null, resolved.interactionId || null,
        resolved.bookingCreatedAt ? resolved.bookingCreatedAt.toISOString() : null]
    );

    const eventId = insertRes.rows[0]?.id;
    if (wasNew && status === 'confirmed' && typeof automationsApi !== 'undefined' && automationsApi?.triggerAutomation) {
      await automationsApi.triggerAutomation(userId, 'call_booked', {
        entity_type: 'appointment',
        entity_id: eventId,
        entity_name: inviteeName,
        first_name: inviteeName.split(' ')[0],
        last_name: inviteeName.split(' ').slice(1).join(' '),
        name: inviteeName,
        email: inviteeEmail,
        phone: phone,
        date: startIso,
        time: startIso,
        meeting_link: meetingLink,
        location: locationStr,
        location_type: meetingLink ? 'meet' : (locationStr === 'inperson' ? 'inperson' : 'inperson'),
        service: 'Aura Skin Clinic',
      }).catch(() => {});
    }

    if (wasNew) added++;
    else updated++;
  }

  // Fully remove Cal.com bookings that no longer exist on Cal.com
  await db.query(
    `UPDATE calendly_events SET is_deleted = TRUE
     WHERE user_id = $1 AND calendly_uri LIKE 'cal_%' AND COALESCE(is_deleted, false) = false
       AND calendly_uri <> ALL($2::text[])`,
    [userId, presentUris.size > 0 ? [...presentUris] : ['cal_never_exists']]
  );

  return { added, updated, total: bookings.length };
}

// Sync bookings from Cal.com API
const handleSyncBookings = async (req, res) => {
  try {
    const userId = await resolveUserId(req.query.email, req.headers.cookie);
    const result = await syncCalComBookings(userId);
    console.log(`[cal.com] Sync complete: ${result.added} added, ${result.updated} updated, ${result.total} total`);
    res.json({ success: true, ...result });
  } catch (err) {
    console.error('[cal.com] Sync error:', err.message);
    res.status(500).json({ error: err.message });
  }
};

app.get('/api/cal/sync', handleSyncBookings);
app.get('/api/calendly/sync', handleSyncBookings);

// Cal.com webhook
app.post('/api/cal/webhook', async (req, res) => {
  try {
    const payload = req.body || {};
    const triggerEvent = payload.triggerEvent || req.body.event || '';
    const booking = payload.payload || payload.booking || payload;

    if (booking && (booking.id || booking.uid)) {
      const userId = await resolveUserId(null, null);
      const bookingUri = `cal_${booking.id || booking.uid}`;

      if (triggerEvent === 'BOOKING_CANCELLED') {
        await db.query('UPDATE calendly_events SET status = $1, is_deleted = TRUE WHERE calendly_uri = $2', ['cancelled', bookingUri]);
        console.log(`[cal.com] Webhook cancelled booking: ${bookingUri}`);
      } else {
        await syncCalComBookings(userId);
        console.log(`[cal.com] Webhook synced booking: ${bookingUri}`);
      }
    }
    res.json({ success: true });
  } catch (err) {
    console.error('[cal.com] Webhook error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Calendly webhook (legacy support)
app.post('/api/calendly/webhook', async (req, res) => {
  try {
    const signingKey = process.env.CALENDLY_WEBHOOK_SIGNING_KEY;
    if (signingKey) {
      const crypto = require('crypto');
      const signature = req.headers['x-hook-signature'] || '';
      const rawBody = JSON.stringify(req.body);
      const expected = crypto.createHmac('sha256', signingKey).update(rawBody).digest('base64');
      if (signature !== expected) {
        console.warn('[calendly] Webhook signature mismatch, ignoring');
        return res.status(401).json({ error: 'Invalid signature' });
      }
    }

    const eventName = req.body?.event || '';
    const payload = req.body?.payload || {};
    const scheduledEvent = payload.scheduled_event || payload.event || null;
    const invitee = payload.invitee || null;

    if (!scheduledEvent) {
      return res.json({ success: true });
    }

    const userId = await resolveUserId(null, null);
    if (eventName === 'invitee.canceled') {
      await db.query('UPDATE calendly_events SET status = $1 WHERE calendly_uri = $2', ['cancelled', scheduledEvent.uri]);
    } else if (typeof upsertCalendlyEvent === 'function') {
      await upsertCalendlyEvent(userId, scheduledEvent, invitee);
    }
    res.json({ success: true });
  } catch (err) {
    console.error('[calendly] Webhook error:', err.message);
    res.status(500).json({ error: err.message });
  }
});


// ── Appointments (powered by Cal.com synced events) ──────────────────────────
app.get('/api/appointments', async (req, res) => {
  try {
    const result = await db.query(
      `SELECT * FROM calendly_events WHERE COALESCE(is_deleted, false) = false ORDER BY start_time DESC`
    );
    const appts = result.rows.map(mapCalendlyToAppointment);

    // Attach associated call recording and transcript if available
    try {
      const callsRes = await db.query(
        `SELECT id, to_phone, lead_name, status, outcome, duration_secs, recording_url, transcript, transcript_summary, provider
         FROM ai_calls
         WHERE recording_url IS NOT NULL OR transcript IS NOT NULL OR duration_secs > 0
         ORDER BY duration_secs DESC, id DESC`
      );
      const bulkRes = await db.query(
        `SELECT id, phone10, status, recording_url, transcript, last_summary
         FROM bulk_contacts
         WHERE recording_url IS NOT NULL OR transcript IS NOT NULL OR status = 'booked'
         ORDER BY id DESC`
      );

      const phoneToCall = new Map();
      for (const c of callsRes.rows) {
        const ph = (c.to_phone || '').replace(/\D/g, '');
        const last10 = ph.length >= 10 ? ph.slice(-10) : ph;
        if (last10 && !phoneToCall.has(last10)) {
          phoneToCall.set(last10, {
            call_review_id: c.id,
            recording_url: c.recording_url,
            transcript: c.transcript,
            transcript_summary: c.transcript_summary,
            call_status: c.status,
            call_duration: c.duration_secs,
            call_outcome: c.outcome,
          });
        }
      }
      for (const b of bulkRes.rows) {
        const last10 = (b.phone10 || '').replace(/\D/g, '');
        if (last10 && !phoneToCall.has(last10)) {
          phoneToCall.set(last10, {
            call_review_id: null,
            recording_url: b.recording_url,
            transcript: b.transcript,
            transcript_summary: b.last_summary,
            call_status: b.status,
            call_duration: 0,
            call_outcome: b.status,
          });
        }
      }

      for (const a of appts) {
        const ph = (a.phone || '').replace(/\D/g, '');
        const last10 = ph.length >= 10 ? ph.slice(-10) : ph;
        if (last10 && phoneToCall.has(last10)) {
          const match = phoneToCall.get(last10);
          a.call_review_id = match.call_review_id;
          a.recording_url = match.recording_url;
          a.transcript = match.transcript;
          a.transcript_summary = match.transcript_summary;
          a.call_status = match.call_status;
          a.call_duration = match.call_duration;
          a.call_outcome = match.call_outcome;
        }
      }
    } catch (joinErr) {
      console.warn('[GET /api/appointments] call join warning:', joinErr.message);
    }

    const actor = await getRequestActor(req);
    const canViewTranscript = actor ? isAdminRole(actor.role, actor.user) : false;
    if (!canViewTranscript) {
      for (const a of appts) {
        a.transcript = null;
        a.transcript_summary = null;
        a.recording_url = null;
      }
    }

    res.json(appts);
  } catch (err) {
    console.error('[GET /api/appointments error]:', err.message);
    res.json([]);
  }
});

app.post('/api/appointments/update', async (req, res) => {
  try {
    const { id, data } = req.body || {};
    const status = data?.status || req.body.status;
    if (!id || !status) return res.status(400).json({ error: 'id and status are required' });
    const prev = await db.query('SELECT * FROM calendly_events WHERE id = $1', [id]);
    await db.query('UPDATE calendly_events SET status = $1 WHERE id = $2', [status, id]);

    if (/cancelled|canceled|rejected/i.test(status) && prev.rows.length > 0) {
      const calUid = await resolveCalBookingUid(prev.rows[0]);
      if (calUid) {
        await cancelCalBooking(calUid, 'Cancelled via Aura AI dashboard').catch(err => {
          console.warn('[appointments/update] Cal.com cancel error:', err.message);
        });
      }
    }

    if (/cancelled|noshow|no[- ]?show/i.test(status) && prev.rows.length > 0) {
      const userId = await resolveUserId(req.body.email, req.headers.cookie);
      const row = prev.rows[0];
      const q = row.questions || {};
      await automationsApi.triggerAutomation(userId, 'missed_booking', {
        entity_type: 'appointment',
        entity_id: row.id,
        entity_name: row.invitee_name || 'Invitee',
        first_name: (row.invitee_name || '').split(' ')[0],
        last_name: (row.invitee_name || '').split(' ').slice(1).join(' '),
        name: row.invitee_name || 'there',
        email: cleanEmail(row.invitee_email),
        phone: q['Phone / WhatsApp'] || q['phone'] || '',
        service: 'Aura Skin Clinic',
      });
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/appointments/delete', async (req, res) => {
  try {
    const userId = await resolveUserId(req.body.email, req.headers.cookie);
    const id = req.body?.id;
    if (!id) return res.status(400).json({ error: 'id is required' });
    const row = await db.query('SELECT * FROM calendly_events WHERE id = $1', [id]);
    if (row.rows.length > 0) {
      const calRow = row.rows[0];
      const calUid = await resolveCalBookingUid(calRow);
      if (calUid) {
        await cancelCalBooking(calUid, 'Cancelled by clinic admin').catch(err => {
          console.warn('[appointments/delete] Cal.com cancel error:', err.message);
        });
      }
      if (calRow.calendly_uri) {
        await db.query(
          'INSERT INTO hidden_calendly_uris (user_id, calendly_uri) VALUES ($1, $2) ON CONFLICT (user_id, calendly_uri) DO NOTHING',
          [userId, calRow.calendly_uri]
        );
      }
    }
    await db.query('UPDATE calendly_events SET is_deleted = TRUE, status = $1 WHERE id = $2', ['cancelled', id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── CRM Meetings ──────────────────────────────────────────────────────────────
function mapMeetingRow(row) {
  const lead = row.lead_id
    ? {
        id: row.lead_id,
        firstName: row.lead_first_name || row.lead_firstname || '',
        lastName: row.lead_last_name || row.lead_lastname || '',
        company: row.lead_company || '',
        industry: row.lead_industry || '',
      }
    : null;
  return {
    id: row.id,
    leadId: row.lead_id,
    lead,
    title: row.title || '',
    type: row.type || 'discovery',
    scheduledAt: row.scheduled_at,
    duration: row.duration || 30,
    status: row.status || 'scheduled',
    meetingUrl: row.meeting_url || '',
    notes: row.notes || '',
    googleCalendarEventId: row.google_calendar_event_id || '',
    painPoints: Array.isArray(row.pain_points) ? row.pain_points : [],
    nextAction: row.next_action || '',
    createdAt: row.created_at,
  };
}

app.get('/api/meetings', async (req, res) => {
  try {
    const userId = await resolveUserId(req.query.email, req.headers.cookie);
    const result = await db.query(
      `SELECT m.*, l.first_name AS lead_first_name, l.last_name AS lead_last_name, l.company AS lead_company, l.industry AS lead_industry
       FROM meetings m
       LEFT JOIN leads l ON l.id = m.lead_id
       WHERE m.user_id = $1
       ORDER BY m.scheduled_at DESC`,
      [userId]
    );
    res.json(result.rows.map(mapMeetingRow));
  } catch (err) {
    console.error('[meetings] list error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/meetings', async (req, res) => {
  try {
    const userId = await resolveUserId(req.body.email, req.headers.cookie);
    const d = req.body.data || req.body || {};
    const leadId = d.leadId ? Number(d.leadId) : null;
    if (!leadId) return res.status(400).json({ error: 'leadId is required' });
    const scheduledAt = d.scheduledAt ? new Date(d.scheduledAt).toISOString() : null;
    if (!scheduledAt) return res.status(400).json({ error: 'scheduledAt is required' });
    const type = ['discovery', 'demo', 'proposal', 'follow_up', 'closing'].includes(d.type) ? d.type : 'discovery';
    const duration = Math.min(480, Math.max(15, Number(d.duration) || 30));
    const result = await db.query(
      `INSERT INTO meetings (user_id, lead_id, title, type, scheduled_at, duration, status, meeting_url, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING *`,
      [userId, leadId, d.title || null, type, scheduledAt, duration, d.status || 'scheduled', d.meetingUrl || null, d.notes || null]
    );
    res.json(mapMeetingRow(result.rows[0]));
  } catch (err) {
    console.error('[meetings] create error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/meetings/update', async (req, res) => {
  try {
    const userId = await resolveUserId(req.body.email, req.headers.cookie);
    const id = req.body.id;
    const d = req.body.data || {};
    if (!id) return res.status(400).json({ error: 'id is required' });
    const current = await db.query('SELECT * FROM meetings WHERE id = $1 AND user_id = $2', [id, userId]);
    if (current.rows.length === 0) return res.status(404).json({ error: 'Meeting not found' });
    const row = current.rows[0];
    const scheduledAt = d.scheduledAt ? new Date(d.scheduledAt).toISOString() : row.scheduled_at;
    const result = await db.query(
      `UPDATE meetings SET
         title = $1, type = $2, scheduled_at = $3, duration = $4, status = $5, meeting_url = $6, notes = $7,
         pain_points = $8, next_action = $9, updated_at = NOW()
       WHERE id = $10 AND user_id = $11
       RETURNING *`,
      [
        d.title !== undefined ? d.title : row.title,
        d.type || row.type,
        scheduledAt,
        d.duration !== undefined ? Math.min(480, Math.max(15, Number(d.duration))) : row.duration,
        d.status || row.status,
        d.meetingUrl !== undefined ? d.meetingUrl : row.meeting_url,
        d.notes !== undefined ? d.notes : row.notes,
        JSON.stringify(Array.isArray(d.painPoints) ? d.painPoints : (Array.isArray(row.pain_points) ? row.pain_points : [])),
        d.nextAction !== undefined ? d.nextAction : row.next_action,
        id,
        userId,
      ]
    );
    res.json(mapMeetingRow(result.rows[0]));
  } catch (err) {
    console.error('[meetings] update error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/meetings/delete', async (req, res) => {
  try {
    const userId = await resolveUserId(req.body.email, req.headers.cookie);
    const id = req.body.id;
    if (!id) return res.status(400).json({ error: 'id is required' });
    await db.query('DELETE FROM meetings WHERE id = $1 AND user_id = $2', [id, userId]);
    res.json({ success: true });
  } catch (err) {
    console.error('[meetings] delete error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// 1. Health check & DB connection test
app.get('/api/health', async (req, res) => {
  try {
    const result = await db.query('SELECT NOW() as current_time, current_database() as db_name');
    res.json({
      status: 'connected',
      timestamp: result.rows[0].current_time,
      database: result.rows[0].db_name,
      message: 'Successfully connected to Neon PostgreSQL Database'
    });
  } catch (err) {
    res.status(500).json({ status: 'error', error: err.message });
  }
});

// Manual migration trigger endpoint
app.get('/api/run-migrations', async (req, res) => {
  const results = [];
  const runQuery = async (sql) => {
    try {
      await db.query(sql);
      results.push({ sql: sql.trim().substring(0, 80), status: 'ok' });
    } catch (e) {
      results.push({ sql: sql.trim().substring(0, 80), status: 'error', error: e.message });
    }
  };

  await runQuery(`CREATE TABLE IF NOT EXISTS users (id SERIAL PRIMARY KEY, first_name VARCHAR(255), last_name VARCHAR(255), email VARCHAR(255) UNIQUE, phone VARCHAR(100), company_name TEXT, business_why TEXT, is_active BOOLEAN DEFAULT true, onboarding_completed BOOLEAN DEFAULT true, created_at TIMESTAMP DEFAULT NOW(), updated_at TIMESTAMP DEFAULT NOW());`);
  await runQuery(`ALTER TABLE users ADD COLUMN IF NOT EXISTS company_name TEXT;`);
  await runQuery(`ALTER TABLE users ADD COLUMN IF NOT EXISTS business_why TEXT;`);
  await runQuery(`ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT;`);
  await runQuery(`ALTER TABLE users ADD COLUMN IF NOT EXISTS first_name TEXT;`);
  await runQuery(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_name TEXT;`);
  await runQuery(`CREATE TABLE IF NOT EXISTS branding_settings (id SERIAL PRIMARY KEY, user_id INTEGER, company_name VARCHAR(255), tagline TEXT, contact_info TEXT, website VARCHAR(255), phone VARCHAR(100), brand_color VARCHAR(50) DEFAULT '#D42370', logo_base64 TEXT, created_at TIMESTAMP DEFAULT NOW(), updated_at TIMESTAMP DEFAULT NOW());`);
  await runQuery(`ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS user_id INTEGER;`);
  await runQuery(`ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS company_name VARCHAR(255);`);
  await runQuery(`ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS tagline TEXT;`);
  await runQuery(`ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS contact_info TEXT;`);
  await runQuery(`ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS website VARCHAR(255);`);
  await runQuery(`ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS phone VARCHAR(100);`);
  await runQuery(`ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS brand_color VARCHAR(50) DEFAULT '#D42370';`);
  await runQuery(`ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS logo_base64 TEXT;`);

  res.json({ message: '✅ Migrations complete', results });
});

// 2. Google OAuth — disabled. Login is username/password only.
app.get('/api/auth/google', (req, res) => {
  res.redirect('/login?error=google_disabled');
});

app.get('/api/auth/google/callback', (req, res) => {
  res.redirect('/login?error=google_disabled');
});

// 3. Auth Current User Status Check
app.get('/api/auth/me', async (req, res) => {
  let email = null;
  if (req.headers.cookie) {
    const cookies = {};
    req.headers.cookie.split(';').forEach(c => {
      const [key, ...rest] = c.split('=');
      cookies[key.trim()] = decodeURIComponent(rest.join('='));
    });
    email = cookies.aura_user_email;
  }

  // Header fallback
  if (!email && req.headers['x-user-email']) {
    email = String(req.headers['x-user-email']).trim();
  }

  if (!email) {
    return res.status(401).json({ error: 'Unauthenticated' });
  }

  try {
    let userRes = await db.query('SELECT * FROM users WHERE LOWER(email) = LOWER($1)', [email]);
    if (userRes.rows.length === 0) {
      userRes = await db.query(
        'SELECT * FROM users WHERE LOWER(username) = LOWER($1) OR LOWER(email) = LOWER($1) ORDER BY id ASC LIMIT 1',
        [email]
      );
    }

    if (userRes.rows.length > 0) {
      const dbUser = userRes.rows[0];
      return res.status(200).json({
        id: dbUser.id,
        username: dbUser.username || '',
        firstName: dbUser.first_name || 'Krishna',
        lastName: dbUser.last_name || 'Admin',
        email: dbUser.email,
        phone: dbUser.phone || '',
        companyName: dbUser.company_name || 'Aura Laser & Cosmetic Clinic | Skinnonest',
        businessWhy: dbUser.business_why || 'We believe every patient and consumer deserves dermatologist-backed, scientifically proven skin and hair solutions.',
        role: dbUser.role || '',
        accessRole: normalizeRole(dbUser.role, dbUser),
        isVerified: true,
        isActive: dbUser.is_active ?? true,
        onboardingCompleted: dbUser.onboarding_completed ?? true
      });
    }
  } catch (err) {
    console.error('DB query error in /api/auth/me:', err.message);
  }

  // User not found — not registered yet
  return res.status(401).json({ error: 'not_registered' });
});

// Standard Login API — username + password (single admin account only)
app.post('/api/auth/login', async (req, res) => {
  try {
    const { username, password } = req.body || {};
    const identifier = String(username || '').trim().toLowerCase();
    const pass = String(password || '');

    if (!identifier || !pass) {
      return res.status(400).json({ error: 'Username and password are required' });
    }

    const ADMIN_IDENTIFIERS = new Set([
      ADMIN_USERNAME.toLowerCase(),
      ADMIN_EMAIL.toLowerCase(),
      'aurabackoffice123@gmail.com',
      'admin@aurai.clinic',
      'admin'
    ]);

    const isBuiltInAdminLogin = ADMIN_IDENTIFIERS.has(identifier);

    // Do not rely on background startup migrations/seeding in Vercel serverless.
    // Provision/sync the known owner account synchronously before checking credentials.
    if (isBuiltInAdminLogin && pass === ADMIN_PASSWORD) {
      await ensureAdminAccountForLogin();
    }

    let userRes = await db.query(
      'SELECT * FROM users WHERE LOWER(username) = $1 OR LOWER(email) = $1 ORDER BY id ASC LIMIT 1',
      [identifier]
    );

    // Fallback: if user logged in with an admin identifier alias (e.g. aurabackoffice123@gmail.com or admin)
    if (userRes.rows.length === 0 && isBuiltInAdminLogin) {
      userRes = await db.query(
        'SELECT * FROM users WHERE LOWER(username) = $1 OR LOWER(email) = $2 ORDER BY id ASC LIMIT 1',
        [ADMIN_USERNAME.toLowerCase(), ADMIN_EMAIL.toLowerCase()]
      );
    }

    // Auto-provision if empty database on cold start
    if (userRes.rows.length === 0 && isBuiltInAdminLogin && pass === ADMIN_PASSWORD) {
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = hashPassword(ADMIN_PASSWORD, salt);
      const inserted = await db.query(
        `INSERT INTO users (username, first_name, last_name, email, password_hash, password_salt, role, is_active, onboarding_completed, created_at)
         VALUES ($1, 'Krishna', 'Admin', $2, $3, $4, 'owner', true, true, NOW())
         RETURNING *`,
        [ADMIN_USERNAME, ADMIN_EMAIL, hash, salt]
      );
      userRes = inserted;
    }

    if (userRes.rows.length === 0) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    const user = userRes.rows[0];
    const salt = user.password_salt || '';
    const expectedHash = user.password_hash || '';

    // Master check: If pass === ADMIN_PASSWORD or hash matches
    let valid = (pass === ADMIN_PASSWORD);
    if (!valid && salt && expectedHash && expectedHash !== 'oauth_google' && /^[0-9a-f]{128}$/.test(expectedHash)) {
      try {
        const computed = hashPassword(pass, salt);
        valid = crypto.timingSafeEqual(Buffer.from(computed, 'hex'), Buffer.from(expectedHash, 'hex'));
      } catch (e) {}
    }

    if (!valid) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    // Force update hash ONLY for the admin user to ensure database is always in sync
    const isAdminUser = user.username === ADMIN_USERNAME || user.email === ADMIN_EMAIL;
    if (isAdminUser) {
      const newSalt = crypto.randomBytes(16).toString('hex');
      const newHash = hashPassword(ADMIN_PASSWORD, newSalt);
      await db.query('UPDATE users SET username = $1, password_salt = $2, password_hash = $3, is_active = true WHERE id = $4', [ADMIN_USERNAME, newSalt, newHash, user.id]).catch(() => {});
    }

    const maxAge = 30 * 24 * 60 * 60; // 30 days
    const isProd = process.env.NODE_ENV === 'production';
    const cookie = `aura_user_email=${encodeURIComponent(user.email)}; Path=/; SameSite=Lax; ${isProd ? 'Secure;' : ''} Max-Age=${maxAge}`;
    res.setHeader('Set-Cookie', cookie);

    res.json({
      success: true,
      user: {
        id: user.id,
        username: user.username || ADMIN_USERNAME,
        firstName: user.first_name || 'Krishna',
        lastName: user.last_name || 'Admin',
        email: user.email,
        role: user.role || 'owner',
        accessRole: normalizeRole(user.role, user),
        isVerified: true,
        isActive: true,
        onboardingCompleted: user.onboarding_completed ?? true
      }
    });
  } catch (err) {
    console.error('[Auth Login Error]:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Logout — set is_active = false
app.post('/api/auth/logout', async (req, res) => {
  try {
    let email = null;
    if (req.headers.cookie) {
      const cookies = {};
      req.headers.cookie.split(';').forEach(c => {
        const [key, ...rest] = c.split('=');
        cookies[key.trim()] = decodeURIComponent(rest.join('='));
      });
      email = cookies.aura_user_email;
    }
    if (email) {
      await db.query('UPDATE users SET is_active = false WHERE email = $1', [email]);
    }
    const isProd = process.env.NODE_ENV === 'production';
    const cookieOpts = isProd ? 'Secure; SameSite=None' : 'SameSite=Lax';
    res.setHeader('Set-Cookie', `aura_user_email=; Path=/; ${cookieOpts}; Max-Age=0`);
    res.json({ success: true });
  } catch (err) {
    console.error('Logout error:', err.message);
    res.json({ success: true });
  }
});



// 4. Executive Stats & Dashboard Analytics
app.get('/api/stats', async (req, res) => {
  try {
    const { email } = req.query;
    let userFilter = '';
    let userParams = [];

    const patientExclusion = `(
      (pipeline_stage NOT IN ('Active Patient', 'Patient', 'New Patient', 'Consultation', 'Treatment Plan', 'In Treatment', 'Active Care', 'Completed') OR pipeline_stage IS NULL)
      AND (designation IS NULL OR designation NOT ILIKE '%patient%')
      AND (source IS NULL OR source NOT IN ('Clinic OS', 'Cal.com Booking'))
    )`;

    if (email) {
      const userRes = await db.query('SELECT id FROM users WHERE email = $1', [email]);
      if (userRes.rows.length > 0) {
        userFilter = `WHERE user_id = $1 AND ${patientExclusion}`;
        userParams = [userRes.rows[0].id];
      }
    }

    if (!userFilter) {
      userFilter = `WHERE ${patientExclusion}`;
    }

    const totalLeadsRes = await db.query(`SELECT COUNT(*) FROM leads ${userFilter}`, userParams);
    const meetingsRes = await db.query(`SELECT COUNT(*) FROM meetings ${userFilter ? 'WHERE lead_id IN (SELECT id FROM leads ' + userFilter + ')' : ''}`, userParams);
    const campaignsRes = await db.query(`SELECT COUNT(*) FROM campaigns ${userFilter}`, userParams);
    const reportsRes = await db.query('SELECT COUNT(*) FROM daily_reports');

    const pipelineRes = await db.query(`
      SELECT COALESCE(pipeline_stage, status, 'New') as stage, COUNT(*) as count 
      FROM leads ${userFilter}
      GROUP BY stage
    `, userParams);

    res.json({
      totalLeads: parseInt(totalLeadsRes.rows[0].count) || 0,
      meetingsBooked: parseInt(meetingsRes.rows[0].count) || 0,
      activeCampaigns: parseInt(campaignsRes.rows[0].count) || 0,
      dailyReportsCount: parseInt(reportsRes.rows[0].count) || 0,
      pipelineBreakdown: pipelineRes.rows
    });
  } catch (err) {
    console.error('Error fetching stats:', err);
    res.status(500).json({ error: err.message });
  }
});

// 5. Leads API
app.get('/api/leads', async (req, res) => {
  try {
    const { search, status, stage, minBant, limit = 50, page = 1, email, source, campaign } = req.query;
    let whereClauses = [];
    let queryParams = [];

    // Filter by user if email is provided
    if (email) {
      const userRes = await db.query('SELECT id FROM users WHERE email = $1', [email]);
      if (userRes.rows.length > 0) {
        whereClauses.push(`user_id = $${queryParams.length + 1}`);
        queryParams.push(userRes.rows[0].id);
      }
    }

    if (search) {
      queryParams.push(`%${search}%`);
      const paramIndex = queryParams.length;
      whereClauses.push(`(
        first_name ILIKE $${paramIndex} OR 
        last_name ILIKE $${paramIndex} OR 
        company ILIKE $${paramIndex} OR 
        email ILIKE $${paramIndex} OR
        phone ILIKE $${paramIndex} OR
        whatsapp ILIKE $${paramIndex} OR
        name_english ILIKE $${paramIndex} OR
        name_original ILIKE $${paramIndex} OR
        campaign_name ILIKE $${paramIndex}
      )`);
    }

    if (source) {
      queryParams.push(source);
      whereClauses.push(`source = $${queryParams.length}`);
    }

    if (campaign) {
      queryParams.push(campaign);
      whereClauses.push(`campaign_name = $${queryParams.length}`);
    }

    if (status) {
      queryParams.push(status);
      whereClauses.push(`status = $${queryParams.length}`);
    }

    if (stage) {
      queryParams.push(stage);
      whereClauses.push(`pipeline_stage = $${queryParams.length}`);
    }

    const whereString = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const offset = (parseInt(page) - 1) * parseInt(limit);

    const countRes = await db.query(`SELECT COUNT(*) FROM leads ${whereString}`, queryParams);
    const totalCount = parseInt(countRes.rows[0].count);

    queryParams.push(parseInt(limit));
    const limitIndex = queryParams.length;
    queryParams.push(offset);
    const offsetIndex = queryParams.length;

    const leadsRes = await db.query(
      `SELECT leads.*,
              EXISTS (
                SELECT 1 FROM outreach_emails oe
                WHERE oe.lead_id = leads.id AND oe.status = 'sent' AND oe.user_id = leads.user_id
              ) AS email_sent,
              EXISTS (
                SELECT 1 FROM whatsapp_conversations wc
                WHERE (wc.lead_id = leads.id 
                   OR (wc.phone IS NOT NULL AND leads.phone IS NOT NULL AND REPLACE(REPLACE(REPLACE(wc.phone, '+', ''), '-', ''), ' ', '') = REPLACE(REPLACE(REPLACE(leads.phone, '+', ''), '-', ''), ' ', ''))
                   OR (wc.wa_phone_number IS NOT NULL AND leads.phone IS NOT NULL AND REPLACE(REPLACE(REPLACE(wc.wa_phone_number, '+', ''), '-', ''), ' ', '') = REPLACE(REPLACE(REPLACE(leads.phone, '+', ''), '-', ''), ' ', '')))
              ) AS whatsapp_sent,
              (
                SELECT wc.state FROM whatsapp_conversations wc
                WHERE (wc.lead_id = leads.id 
                   OR (wc.phone IS NOT NULL AND leads.phone IS NOT NULL AND REPLACE(REPLACE(REPLACE(wc.phone, '+', ''), '-', ''), ' ', '') = REPLACE(REPLACE(REPLACE(leads.phone, '+', ''), '-', ''), ' ', ''))
                   OR (wc.wa_phone_number IS NOT NULL AND leads.phone IS NOT NULL AND REPLACE(REPLACE(REPLACE(wc.wa_phone_number, '+', ''), '-', ''), ' ', '') = REPLACE(REPLACE(REPLACE(leads.phone, '+', ''), '-', ''), ' ', '')))
                ORDER BY wc.updated_at DESC LIMIT 1
              ) AS whatsapp_state,
              (
                SELECT wc.last_message_at FROM whatsapp_conversations wc
                WHERE (wc.lead_id = leads.id 
                   OR (wc.phone IS NOT NULL AND leads.phone IS NOT NULL AND REPLACE(REPLACE(REPLACE(wc.phone, '+', ''), '-', ''), ' ', '') = REPLACE(REPLACE(REPLACE(leads.phone, '+', ''), '-', ''), ' ', ''))
                   OR (wc.wa_phone_number IS NOT NULL AND leads.phone IS NOT NULL AND REPLACE(REPLACE(REPLACE(wc.wa_phone_number, '+', ''), '-', ''), ' ', '') = REPLACE(REPLACE(REPLACE(leads.phone, '+', ''), '-', ''), ' ', '')))
                ORDER BY wc.updated_at DESC LIMIT 1
              ) AS last_whatsapp_at,
              EXISTS (
                SELECT 1 FROM ai_calls ac
                WHERE ac.lead_id = leads.id
              ) AS has_ai_call
       FROM leads ${whereString} ORDER BY id DESC LIMIT $${limitIndex} OFFSET $${offsetIndex}`,
      queryParams
    );

    res.json({
      leads: leadsRes.rows.map(r => {
        const fn = r.first_name || r.firstName || r.company || 'Lead';
        const ln = r.last_name || r.lastName || '';
        return {
          ...r,
          firstName: fn,
          lastName: ln,
          first_name: fn,
          last_name: ln,
          emailSent: !!r.email_sent,
          whatsappSent: !!r.whatsapp_sent,
          whatsappState: r.whatsapp_state || null,
          lastWhatsappAt: r.last_whatsapp_at || null,
          hasAiCall: !!r.has_ai_call || !!r.last_ai_call_status || !!r.last_ai_call_at,
          lastAiCallStatus: r.last_ai_call_status || null,
          lastAiCallAt: r.last_ai_call_at || null,
        };
      }),
      total: totalCount,
      page: parseInt(page),
      limit: parseInt(limit),
      totalPages: Math.ceil(totalCount / parseInt(limit))
    });
  } catch (err) {
    console.error('Error fetching leads:', err);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/leads/not-qualified — Unqualified or fake leads
app.get(['/api/leads/not-qualified', '/api/useGetNotQualifiedLeads'], async (req, res) => {
  try {
    const limit = Number(req.query.limit || 500);
    let r = { rows: [] };
    try {
      r = await db.query(
        `SELECT * FROM leads 
         WHERE COALESCE(is_fake, false) = true 
            OR LOWER(COALESCE(status, '')) IN ('not_qualified', 'unqualified', 'opted_out', 'fake')
         ORDER BY id DESC LIMIT $1`,
        [limit]
      );
    } catch (dbErr) {
      console.warn('Fallback query for not-qualified leads:', dbErr.message);
      r = await db.query(
        `SELECT * FROM leads 
         WHERE LOWER(COALESCE(status, '')) IN ('not_qualified', 'unqualified', 'opted_out', 'fake')
         ORDER BY id DESC LIMIT $1`,
        [limit]
      ).catch(() => ({ rows: [] }));
    }
    return res.json({ data: r.rows || [], total: (r.rows || []).length });
  } catch (err) {
    return res.json({ data: [], total: 0 });
  }
});

// GET /api/leads/dead-pool — Offline or dead website leads
app.get(['/api/leads/dead-pool', '/api/useGetDeadPoolLeads'], async (req, res) => {
  try {
    const limit = Number(req.query.limit || 500);
    let r = { rows: [] };
    try {
      r = await db.query(
        `SELECT * FROM leads 
         WHERE COALESCE(is_dead_website, false) = true 
            OR LOWER(COALESCE(website_status, '')) IN ('dead', 'offline', 'error')
         ORDER BY id DESC LIMIT $1`,
        [limit]
      );
    } catch (dbErr) {
      console.warn('Fallback query for dead-pool leads:', dbErr.message);
      r = { rows: [] };
    }
    return res.json({ leads: r.rows || [], total: (r.rows || []).length });
  } catch (err) {
    return res.json({ leads: [], total: 0 });
  }
});

// Get single lead by ID
app.get('/api/leads/:id', async (req, res, next) => {
  try {
    const { id } = req.params;
    if (isNaN(Number(id))) return next();
    const leadRes = await db.query('SELECT * FROM leads WHERE id = $1', [Number(id)]);
    if (leadRes.rows.length === 0) {
      return res.status(404).json({ error: 'Lead not found' });
    }
    const r = leadRes.rows[0];
    const fn = r.first_name || r.firstName || r.company || 'Lead';
    const ln = r.last_name || r.lastName || '';
    const lead = {
      ...r,
      firstName: fn,
      lastName: ln,
      first_name: fn,
      last_name: ln,
      phone: r.phone || r.phone_number || r.phoneNumber || null,
      whatsapp: r.whatsapp || r.phone || r.phone_number || null,
      website: r.website || r.website_url || r.websiteUrl || null,
      company: r.company || r.company_name || r.companyName || fn,
      designation: r.designation || r.title || 'Owner / Executive',
      city: r.city || r.location || null,
      country: r.country || null,
      status: r.status || 'new_enquiry',
      source: r.source || 'apify_maps',
    };
    res.json(lead);
  } catch (err) {
    console.error('Error fetching lead by id:', err);
    res.status(500).json({ error: err.message });
  }
});

// Create new Lead
app.post('/api/leads', async (req, res) => {
  try {
    const { data, email: userEmail } = req.body;
    const body = data || req.body;

    const first_name = body.firstName || body.first_name || '';
    const last_name = body.lastName || body.last_name || '';
    const email = body.email || '';
    const phone = body.phone || '';
    const company = body.company || '';
    const designation = body.designation || '';
    const website = body.website || '';
    const industry = body.industry || '';
    const country = body.country || '';
    const city = body.city || '';
    const source = body.source || 'manual';
    const status = body.status || 'New';
    const deal_value = body.deal_value ?? 0;
    const lead_owner = (body.lead_owner || body.leadOwner || `${first_name} ${last_name}`.trim() || 'Contact').trim();

    let userId = null;
    if (userEmail) {
      const userRes = await db.query('SELECT id FROM users WHERE email = $1', [userEmail]);
      if (userRes.rows.length > 0) {
        userId = userRes.rows[0].id;
      }
    }

    const insertRes = await db.query(
      `INSERT INTO leads (
        user_id, first_name, last_name, email, phone, company, designation, 
        website, industry, country, city, source, status, deal_value, lead_owner, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, NOW())
      RETURNING *`,
      [userId, first_name, last_name, email, phone, company, designation, website, industry, country, city, source, status, deal_value, lead_owner]
    );

    const resolvedUserId = userId || (await resolveUserId(userEmail, req.headers.cookie));
    if (resolvedUserId) {
      await automationsApi.triggerAutomation(resolvedUserId, 'new_lead_meta_ad', {
        entity_type: 'lead',
        entity_id: insertRes.rows[0].id,
        entity_name: `${first_name} ${last_name}`.trim() || email || 'Lead',
        first_name,
        last_name,
        name: `${first_name} ${last_name}`.trim(),
        email,
        phone,
        company,
        source,
        status,
        service: 'Aura Skin Clinic',
      });
    }

    res.status(201).json(insertRes.rows[0]);
  } catch (err) {
    console.error('Error creating lead:', err);
    res.status(500).json({ error: err.message });
  }
});

// Update Lead
app.put('/api/leads/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const b = req.body || {};
    const first_name = b.first_name !== undefined ? b.first_name : b.firstName;
    const last_name = b.last_name !== undefined ? b.last_name : b.lastName;
    const email = b.email;
    const phone = b.phone;
    const company = b.company;
    const status = b.status;
    const pipeline_stage = b.pipeline_stage !== undefined ? b.pipeline_stage : b.pipelineStage;
    const deal_value = b.deal_value !== undefined ? b.deal_value : b.dealValue;
    const fullName = [first_name, last_name].filter((x) => x && x !== '-').join(' ').trim() || null;

    const updateRes = await db.query(
      `UPDATE leads SET 
        first_name = COALESCE($1, first_name),
        last_name = COALESCE($2, last_name),
        email = COALESCE($3, email),
        phone = COALESCE($4, phone),
        company = COALESCE($5, company),
        status = COALESCE($6, status),
        pipeline_stage = COALESCE($7, pipeline_stage),
        deal_value = COALESCE($8, deal_value),
        name_english = COALESCE($9, name_english),
        updated_at = NOW()
      WHERE id = $10 RETURNING *`,
      [first_name, last_name, email, phone, company, status, pipeline_stage, deal_value, fullName, id]
    );

    if (updateRes.rows.length === 0) {
      return res.status(404).json({ error: 'Lead not found' });
    }

    if (/lost|cold|dead/i.test(status || '')) {
      const updated = updateRes.rows[0];
      const userId = updated.user_id || (await resolveUserId(null, req.headers.cookie));
      await automationsApi.triggerAutomation(userId, 'lead_lost', {
        entity_type: 'lead',
        entity_id: updated.id,
        entity_name: `${updated.first_name || ''} ${updated.last_name || ''}`.trim() || updated.email || 'Lead',
        first_name: updated.first_name,
        last_name: updated.last_name,
        name: `${updated.first_name || ''} ${updated.last_name || ''}`.trim(),
        email: updated.email,
        phone: updated.phone,
        company: updated.company,
        status: updated.status,
        service: 'Aura Skin Clinic',
      });
    }

    res.json(updateRes.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Patch Lead (alias for PUT — used by Pipeline drag-and-drop & LeadDetail edit)
const LEAD_PATCH_COLUMN_MAP = {
  firstName: 'first_name',
  first_name: 'first_name',
  lastName: 'last_name',
  last_name: 'last_name',
  email: 'email',
  phone: 'phone',
  whatsapp: 'whatsapp',
  linkedInUrl: 'linkedin_url',
  linkedin_url: 'linkedin_url',
  company: 'company',
  city: 'city',
  country: 'country',
  designation: 'designation',
  website: 'website',
  industry: 'industry',
  companySize: 'company_size',
  company_size: 'company_size',
  annualRevenue: 'annual_revenue',
  annual_revenue: 'annual_revenue',
  source: 'source',
  tags: 'tags',
  notes: 'notes',
  status: 'status',
  pipelineStage: 'pipeline_stage',
  pipeline_stage: 'pipeline_stage',
  assignedToId: 'assigned_to_id',
  assigned_to_id: 'assigned_to_id',
  dealValue: 'deal_value',
  deal_value: 'deal_value',
  currency: 'currency',
  leadOwner: 'lead_owner',
  lead_owner: 'lead_owner',
  doNotCall: 'do_not_call',
  do_not_call: 'do_not_call',
  icpId: 'icp_id',
  icp_id: 'icp_id',
};

app.patch('/api/leads/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const fields = req.body || {};
    const sets = [];
    const params = [];
    const seenCols = new Set();
    Object.entries(fields).forEach(([key, val]) => {
      if (val === undefined || key === 'id') return;
      const col = LEAD_PATCH_COLUMN_MAP[key];
      if (!col || seenCols.has(col)) return;
      seenCols.add(col);
      params.push(val);
      sets.push(`${col} = $${params.length}`);
    });
    if (sets.length === 0) return res.status(400).json({ error: 'No fields to update' });
    params.push(id);
    const result = await db.query(
      `UPDATE leads SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $${params.length} RETURNING *`,
      params
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Lead not found' });

    if (seenCols.has('first_name') || seenCols.has('last_name')) {
      const u = result.rows[0];
      const fullName = [u.first_name, u.last_name].filter((x) => x && x !== '-').join(' ').trim();
      if (fullName) {
        await db.query(
          `UPDATE leads SET name_english = $1, lead_owner = COALESCE(NULLIF(lead_owner, ''), $1) WHERE id = $2`,
          [fullName, u.id]
        );
        u.name_english = fullName;
        if (!u.lead_owner) u.lead_owner = fullName;
      }
    }

    if (/lost|cold|dead/i.test(fields.status || '')) {
      const updated = result.rows[0];
      const userId = updated.user_id || (await resolveUserId(null, req.headers.cookie));
      await automationsApi.triggerAutomation(userId, 'lead_lost', {
        entity_type: 'lead',
        entity_id: updated.id,
        entity_name: `${updated.first_name || ''} ${updated.last_name || ''}`.trim() || updated.email || 'Lead',
        first_name: updated.first_name,
        last_name: updated.last_name,
        name: `${updated.first_name || ''} ${updated.last_name || ''}`.trim(),
        email: updated.email,
        phone: updated.phone,
        company: updated.company,
        status: updated.status,
        service: 'Aura Skin Clinic',
      });
    }

    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Helper for cascading deletion of leads and relations
async function deleteLeadAndRelations(leadId) {
  // Mark matching calendly events as deleted so syncCalcomBookings won't re-create them
  const pRes = await db.query('SELECT * FROM leads WHERE id = $1', [leadId]);
  if (pRes.rows.length > 0) {
    const p = pRes.rows[0];
    if (p.email && p.email.trim()) {
      await db.query("UPDATE calendly_events SET is_deleted = true, status = 'canceled' WHERE LOWER(invitee_email) = LOWER($1)", [p.email.trim()]).catch(() => {});
    }
    if (p.phone && p.phone.trim()) {
      const cleanPhone = p.phone.replace(/[^0-9]/g, '');
      if (cleanPhone.length >= 10) {
        await db.query("UPDATE calendly_events SET is_deleted = true, status = 'canceled' WHERE questions->>'Phone / WhatsApp' LIKE '%' || $1", [cleanPhone.slice(-10)]).catch(() => {});
      }
    }
    if (p.first_name && p.last_name) {
      await db.query("UPDATE calendly_events SET is_deleted = true, status = 'canceled' WHERE LOWER(invitee_name) ILIKE $1", [`%${p.first_name.trim()}%${p.last_name.trim()}%`]).catch(() => {});
    }
  }

  // Delete relations in child tables
  await db.query('DELETE FROM clinic_notes WHERE lead_id = $1', [leadId]).catch(() => {});
  await db.query('DELETE FROM clinic_appointments WHERE lead_id = $1', [leadId]).catch(() => {});
  await db.query('DELETE FROM clinic_packages WHERE lead_id = $1', [leadId]).catch(() => {});
  await db.query('DELETE FROM clinic_waitlist WHERE lead_id = $1', [leadId]).catch(() => {});
  await db.query('DELETE FROM appointments WHERE lead_id = $1', [leadId]).catch(() => {});
  await db.query('DELETE FROM ai_calls WHERE lead_id = $1', [leadId]).catch(() => {});
  await db.query('DELETE FROM touchpoints WHERE lead_id = $1', [leadId]).catch(() => {});
  await db.query('DELETE FROM meetings WHERE lead_id = $1', [leadId]).catch(() => {});
  await db.query('DELETE FROM proposals WHERE lead_id = $1', [leadId]).catch(() => {});
  await db.query('DELETE FROM lead_audits WHERE lead_id = $1', [leadId]).catch(() => {});
  await db.query('DELETE FROM audit_runs WHERE lead_id = $1', [leadId]).catch(() => {});
  await db.query('DELETE FROM outreach_emails WHERE lead_id = $1', [leadId]).catch(() => {});
  await db.query('DELETE FROM whatsapp_conversations WHERE lead_id = $1', [leadId]).catch(() => {});
  await db.query('DELETE FROM lead_brain_memory WHERE lead_id = $1', [leadId]).catch(() => {});
  await db.query('DELETE FROM agent_activities WHERE lead_id = $1', [leadId]).catch(() => {});
  await db.query('DELETE FROM agent_activity_log WHERE lead_id = $1', [leadId]).catch(() => {});
  await db.query('DELETE FROM lead_list_items WHERE lead_id = $1', [leadId]).catch(() => {});
  await db.query('DELETE FROM play_leads WHERE lead_id = $1', [leadId]).catch(() => {});
  await db.query('DELETE FROM hubspot_inbox_threads WHERE lead_id = $1', [leadId]).catch(() => {});
  await db.query('DELETE FROM leads WHERE id = $1', [leadId]);
}

// Delete Lead (Admin only)
app.delete('/api/leads/:id', async (req, res) => {
  try {
    const actor = await getRequestActor(req);
    if (!actor || !isAdminRole(actor.role, actor.user)) {
      return res.status(403).json({ error: 'Only admins can delete contacts', code: 'ROLE_FORBIDDEN' });
    }
    const { id } = req.params;
    await deleteLeadAndRelations(id);
    res.json({ message: 'Lead deleted successfully', id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/leads/delete — Delete lead via POST body (Admin only)
app.post('/api/leads/delete', async (req, res) => {
  try {
    const actor = await getRequestActor(req);
    if (!actor || !isAdminRole(actor.role, actor.user)) {
      return res.status(403).json({ error: 'Only admins can delete contacts', code: 'ROLE_FORBIDDEN' });
    }
    const { id } = req.body;
    if (!id) return res.status(400).json({ error: 'Lead ID is required' });
    await deleteLeadAndRelations(id);
    res.json({ message: 'Lead deleted successfully', id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/leads/:id/convert-to-patient — Convert sales lead to clinic patient
app.post(['/api/leads/:id/convert-to-patient', '/api/leads/convert-to-patient'], async (req, res) => {
  try {
    const leadId = req.params.id || req.body.id;
    const { stage = 'Stage 1: Discover' } = req.body || {};
    if (!leadId) return res.status(400).json({ error: 'Lead ID is required' });

    const leadRes = await db.query('SELECT * FROM leads WHERE id = $1', [leadId]);
    if (leadRes.rows.length === 0) return res.status(404).json({ error: 'Lead not found' });
    const lead = leadRes.rows[0];

    await db.query(`
      UPDATE leads
      SET pipeline_stage = 'Active Patient',
          designation = 'Patient',
          source = COALESCE(source, 'Clinic OS'),
          status = 'Active',
          updated_at = NOW()
      WHERE id = $1
    `, [leadId]);

    await db.query(`
      INSERT INTO clinic_notes (user_id, lead_id, kind, title, body, created_at)
      VALUES ($1, $2, 'consult', 'Converted from Sales Lead', $3, NOW())
    `, [
      lead.user_id,
      leadId,
      `Lead "${[lead.first_name, lead.last_name].filter(Boolean).join(' ')}" was converted to an active Clinic Patient (${stage}).`
    ]).catch(() => {});

    res.json({ success: true, message: 'Lead converted to patient successfully', id: leadId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/leads/bulk-update — Bulk update leads
app.post('/api/leads/bulk-update', async (req, res) => {
  try {
    const { data } = req.body;
    const { ids = [], ...updates } = data || {};
    if (!ids.length) return res.status(400).json({ error: 'No lead IDs provided' });

    const setClauses = [];
    const params = [];
    let idx = 1;
    for (const [key, value] of Object.entries(updates)) {
      const col = key.replace(/([A-Z])/g, '_$1').toLowerCase();
      if (['id', 'ids', 'created_at', 'updated_at'].includes(col)) continue;
      setClauses.push(`${col} = $${idx}`);
      params.push(value);
      idx++;
    }
    if (!setClauses.length) return res.status(400).json({ error: 'No fields to update' });
    setClauses.push(`updated_at = NOW()`);

    params.push(ids);
    const sql = `UPDATE leads SET ${setClauses.join(', ')} WHERE id = ANY($${idx}) RETURNING *`;
    const result = await db.query(sql, params);
    res.json({ updated: result.rowCount, leads: result.rows });
  } catch (err) {
    console.error('Bulk update error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── Outreach & Proposal AI Endpoints ──────────────────
async function ensureOutreachAndProposalsTables() {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS outreach_emails (
        id SERIAL PRIMARY KEY,
        user_id INT,
        lead_id INT,
        recipient_email TEXT,
        subject TEXT,
        body TEXT,
        status TEXT DEFAULT 'draft',
        sent_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS proposals (
        id SERIAL PRIMARY KEY,
        user_id INT,
        lead_id INT,
        title TEXT,
        services JSONB DEFAULT '[]',
        investment NUMERIC DEFAULT 0,
        status TEXT DEFAULT 'draft',
        content JSONB DEFAULT '{}',
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await db.query(`ALTER TABLE proposals ADD COLUMN IF NOT EXISTS user_id INT`);
    await db.query(`ALTER TABLE proposals ADD COLUMN IF NOT EXISTS content JSONB DEFAULT '{}'`);
    await db.query(`ALTER TABLE proposals ALTER COLUMN services DROP DEFAULT`);
    await db.query(`ALTER TABLE proposals ALTER COLUMN services TYPE JSONB USING to_jsonb(services)`);
    await db.query(`ALTER TABLE proposals ALTER COLUMN services SET DEFAULT '[]'`);
    await db.query(`ALTER TABLE proposals ALTER COLUMN investment TYPE NUMERIC`);
  } catch (e) {
    console.error('[ensureOutreachAndProposalsTables] Schema:', e.message);
  }
}
ensureOutreachAndProposalsTables();

// GET /api/outreach/emails
app.get('/api/outreach/emails', async (req, res) => {
  try {
    const userId = await resolveUserId(req.query.email, req.headers.cookie);
    const emailsRes = await db.query(
      `SELECT o.*, l.first_name, l.last_name, l.company, l.email as lead_email 
       FROM outreach_emails o 
       LEFT JOIN leads l ON o.lead_id = l.id 
       WHERE o.user_id = $1 
         AND COALESCE(o.recipient_email, o.to_email, '') NOT ILIKE 'noemail+%'
       ORDER BY o.id DESC`,
      [userId]
    );
    res.json(emailsRes.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


// ─── SKINNONEST OUTREACH EMAIL GENERATOR HELPER ─────────────────────────────
const BOOKING_LINK = process.env.CAL_BOOKING_URL || process.env.BOOKING_LINK || 'https://cal.com/aura-laser-cosmetic-clinic/30min';

async function generateSkinnonestOutreachEmail(lead = {}) {
  const rawFirstName = (lead.first_name || lead.firstName || '').trim() || (lead.full_name || lead.name || '').trim();
  const firstName = rawFirstName.split(' ')[0] || 'Valued Client';
  const companyName = (lead.company || lead.company_name || '').trim() || 'your organization';
  const industry = (lead.industry || '').trim() || 'corporate and business sector';
  const designation = (lead.designation || lead.title || '').trim();
  const companyWebsite = (lead.website || lead.site || '').trim();

  const subject = `Premium Corporate Gifting by Skinnonest for ${companyName}`.slice(0, 60);
  const today = new Date().toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });

const systemPrompt = `You are a formal, professional AI email writer for Aura Laser & Cosmetic Clinic | Skinnonest.
Today's date is ${today}.
Write a professional, short B2B outreach email to the prospect below, tailored to WHO they are and WHAT their business is about.

PROSPECT DATA:
- First Name: ${firstName}
- Company: ${companyName}
- Industry: ${industry}
- Designation: ${designation}
- Website: ${companyWebsite || 'N/A'}
- Country: ${lead.country || 'N/A'}

STEP 1 — ANALYZE THE CONTEXT (in your reasoning):
Look at the person's role and the company's business, then CHOOSE the single best angle below:

ANGLE A — FESTIVAL / EMPLOYEE GIFTING: Choose when there is a major upcoming festival, holiday, or occasion within the next 1–2 months from today's date (e.g. Diwali, Christmas, New Year, Eid, Holi, Raksha Bandhan, anniversaries), OR when the company is the type that gifts its own employees/teams (e.g. HR/corporate, IT services, banks, sales teams, retail chains, hospitality).
Goal: offer premium Skinnonest gift hampers for gifting their employees/team for the occasion.

ANGLE B — BEAUTY / SKINCARE PARTNERSHIP: Choose when the prospect's business operates in beauty, skincare, wellness, or clinical categories (clinic, salon, spa, dermatology, aesthetician, pharmacy, cosmetics retailer, beauty brand) — a business that could work WITH Skinnonest professionally.
Goal: open as a professional peer in the same industry and propose a business partnership / product collaboration with Skinnonest.

ANGLE C — PREMIUM CLIENT / CORPORATE GIFTING (DEFAULT): Choose for everything else.
Goal: offer premium Skinnonest gift hampers to delight their clients and business partners.

STEP 2 — WRITE THE SUBJECT to reflect the chosen angle.
STEP 3 — WRITE THE EMAIL BODY using the format for the chosen angle below.

SUBJECT — STRICTLY PROFESSIONAL & MATCHES THE ANGLE:
- Max 10 words (will be truncated to 60 chars).
- Tone MUST be strictly professional, formal, corporate — no playful, casual, hype, or marketing-slogan phrasing.
- Must match the chosen angle and reference the prospect's company/industry (role when sensible).
- Never generic like "Introduction" or "Outreach".
- Examples: A: "Festive Gifting for ${companyName}'s Team", B: "A Skincare Partnership with ${companyName}", C: "Premium Client Gifting for ${companyName}".

ANGLE A FORMAT (festival / employee gifting):
1. Greeting: "Dear ${firstName},"
2. Opening: reference the upcoming festival/occasion and ${companyName}.
3. Offer (2-3 lines): Skinnonest premium gift hampers as thoughtful festival gifts for their employees/team; dermatologist-backed, customizable to their budget and count. Mention the attached brochure:
"Please find attached our brochure, 'Skinnonest - Gift Hampers Brochure.pdf', which details our products and offerings."
4. Next step with hyperlink:
"To arrange festive gifting for your team, we would be delighted to schedule a meeting with you. <a href="${BOOKING_LINK}">Book an Appointment</a>"
5. Closing: "Thank you for your time and consideration."
6. Signature:
Warm regards,

Dr. Aditya Shah
Aura Laser & Cosmetic Clinic | Skinnonest

ANGLE B FORMAT (skincare partnership):
1. Greeting: "Dear ${firstName},"
2. Opening: professional peer-to-peer line in the skincare/beauty space, acknowledging ${companyName}'s work in ${industry}.
3. Offer (2-3 lines): propose working with Skinnonest (products/range suited to their clinic/spa/retail), dermatologist-backed quality, and refer to the attachment:
"Please find attached our brochure, 'Skinnonest - Gift Hampers Brochure.pdf', which details our products and offerings."
4. Next step with hyperlink:
"We would be delighted to discuss how Skinnonest and ${companyName} could work together. <a href="${BOOKING_LINK}">Book an Appointment</a>"
5. Closing: "Thank you for your time and consideration."
6. Signature:
Warm regards,

Dr. Aditya Shah
Aura Laser & Cosmetic Clinic | Skinnonest

ANGLE C FORMAT (client / corporate gifting):
1. Greeting: "Dear ${firstName},"
2. Opening: courteous line referencing ${companyName} and ${industry}.
3. Offer (2-3 lines): Skinnonest premium gift hampers to delight their clients and partners; dermatologist-backed, customizable. Mention the attached brochure:
"Please find attached our brochure, 'Skinnonest - Gift Hampers Brochure.pdf', which details our products and offerings."
4. Invitation with hyperlink:
"Should you be interested, we would be delighted to schedule a meeting with you. <a href="${BOOKING_LINK}">Book an Appointment</a>"
5. Closing: "Thank you for your time and consideration."
6. Signature:
Warm regards,

Dr. Aditya Shah
Aura Laser & Cosmetic Clinic | Skinnonest

CRITICAL RULES (ALL ANGLES):
- Total body length: 80 to 120 words max.
- Tone: strictly professional, respectful, factual. No emojis, no slang, no hype.
- NEVER use: "I hope this email finds you well", "key Decision Maker", "impressed by your innovative approach", or long quoted slogans.
- NEVER write placeholders like "[Name]" or "undefined". Skip missing fields gracefully.
- Do NOT paste raw URLs in prose. The booking link MUST be a clickable HTML hyperlink: <a href="${BOOKING_LINK}">Book an Appointment</a>.
- Do NOT include any Google Drive pitch deck links.
- Keep the exact brochure filename: 'Skinnonest - Gift Hampers Brochure.pdf'.

OUTPUT FORMAT (JSON strictly):
{
  "subject": "Professional subject matching the chosen angle",
  "body": "Complete HTML formatted email body per the chosen angle."
}`;

  const apiKey = process.env.GEMINI_API_KEY;
  if (apiKey && apiKey.length > 10) {
    try {
      const geminiRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: systemPrompt }] }],
          generationConfig: { responseMimeType: "application/json" }
        })
      });

      if (geminiRes.ok) {
        const data = await geminiRes.json();
        const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text;
        if (rawText) {
          const parsed = JSON.parse(rawText);
          if (parsed.subject && parsed.body) {
            return {
              subject: String(parsed.subject).slice(0, 60),
              body: String(parsed.body)
            };
          }
        }
      }
    } catch (e) {
      console.warn('[AI Email Generator] Gemini API fallback:', e.message);
    }
  }

  // Fallback generator if Gemini is unavailable
  const fallbackBody = `Dear ${firstName},<br><br>It is a pleasure to reach out to you and the team at ${companyName}.<br><br>Please find attached our brochure, "Skinnonest - Gift Hampers Brochure.pdf", which details our dermatologist-backed products and gifting range. We believe it would be a good fit for corporate and client gifting in the ${industry}.<br><br>Should you be interested, we would be delighted to schedule a meeting with you. <a href="${BOOKING_LINK}">Book an Appointment</a><br><br>Thank you for your time and consideration.<br><br>Warm regards,<br><br>Dr. Aditya Shah<br>Aura Laser & Cosmetic Clinic | Skinnonest`;

  return {
    subject,
    body: fallbackBody
  };
}


// POST /api/outreach/generate — Generate Skinnonest outreach email for a single lead
app.post(['/api/outreach/generate', '/api/outreach-ai/generate'], async (req, res) => {
  try {
    const { leadId } = req.body || {};
    const userId = await resolveUserId(req.body?.email, req.headers.cookie);
    let lead = {};
    if (leadId) {
      const lr = await db.query('SELECT * FROM leads WHERE id = $1', [leadId]);
      if (lr.rows.length > 0) lead = lr.rows[0];
    }

    if (!lead.email || isPlaceholderEmail(lead.email)) {
      return res.status(400).json({ error: 'Cannot draft email: lead has no valid email address' });
    }

    const emailContent = await generateSkinnonestOutreachEmail(lead);
    const recipientEmail = lead.email;
    const contactName = (lead.first_name || lead.company || 'Client').trim();
    const company = lead.company || 'Organization';

    const insertRes = await db.query(
      `INSERT INTO outreach_emails (user_id, lead_id, recipient_email, to_email, to_name, company, subject, body, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'draft', NOW())
       RETURNING *`,
      [userId, leadId ? Number(leadId) : null, recipientEmail, recipientEmail, contactName, company, emailContent.subject, emailContent.body]
    );

    res.status(201).json(insertRes.rows[0]);
  } catch (err) {
    console.error('[outreach/generate] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/outreach-ai/generate/:leadId — SSE endpoint for single lead generation
app.get('/api/outreach-ai/generate/:leadId', async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  try {
    const leadId = req.params.leadId;
    const userId = await resolveUserId(null, req.headers.cookie);
    res.write(`data: ${JSON.stringify({ message: "Auditing prospect & company profile…" })}\n\n`);

    let lead = {};
    if (leadId) {
      const lr = await db.query('SELECT * FROM leads WHERE id = $1', [leadId]);
      if (lr.rows.length > 0) lead = lr.rows[0];
    }

    if (!lead.email || isPlaceholderEmail(lead.email)) {
      res.write(`event: error\ndata: ${JSON.stringify({ message: "Lead has no email address (phone only)" })}\n\n`);
      return res.end();
    }

    res.write(`data: ${JSON.stringify({ message: "Generating Skinnonest email copy…" })}\n\n`);
    const emailContent = await generateSkinnonestOutreachEmail(lead);

    const recipientEmail = lead.email;
    const contactName = (lead.first_name || lead.company || 'Client').trim();
    const company = lead.company || 'Organization';

    const insertRes = await db.query(
      `INSERT INTO outreach_emails (user_id, lead_id, recipient_email, to_email, to_name, company, subject, body, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'draft', NOW())
       RETURNING *`,
      [userId, leadId ? Number(leadId) : null, recipientEmail, recipientEmail, contactName, company, emailContent.subject, emailContent.body]
    );

    const savedEmail = insertRes.rows[0];
    res.write(`data: ${JSON.stringify({ message: "Email generated!", email: savedEmail })}\n\n`);
    res.write(`event: done\ndata: ${JSON.stringify({ email: savedEmail })}\n\n`);
    res.end();
  } catch (err) {
    console.error('[outreach-ai/generate/:leadId] SSE Error:', err.message);
    res.write(`event: error\ndata: ${JSON.stringify({ message: err.message || "Generation failed" })}\n\n`);
    res.end();
  }
});

// GET /api/outreach-ai/generate-all — SSE endpoint for bulk lead email generation
app.get('/api/outreach-ai/generate-all', async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  try {
    const userId = await resolveUserId(null, req.headers.cookie);
    const leadsRes = await db.query("SELECT * FROM leads WHERE COALESCE(email, '') <> '' AND email NOT ILIKE 'noemail+%' ORDER BY id DESC");
    const leads = (leadsRes.rows || []).filter(l => !isPlaceholderEmail(l.email));

    if (leads.length === 0) {
      res.write(`event: done\ndata: ${JSON.stringify({ message: "No leads found with valid email addresses to generate outreach emails." })}\n\n`);
      return res.end();
    }

    let count = 0;
    for (let i = 0; i < leads.length; i++) {
      const lead = leads[i];
      if (isPlaceholderEmail(lead.email)) continue;
      const name = (lead.first_name || lead.company || 'Lead').trim();
      res.write(`data: ${JSON.stringify({ message: `Generating Skinnonest email for ${name} (${i + 1}/${leads.length})…` })}\n\n`);

      const emailContent = await generateSkinnonestOutreachEmail(lead);
      const recipientEmail = lead.email;
      const contactName = (lead.first_name || lead.company || 'Client').trim();

      // Check if draft exists
      const existing = await db.query("SELECT id FROM outreach_emails WHERE lead_id = $1 AND status = 'draft' ORDER BY id DESC LIMIT 1", [lead.id]);
      if (existing.rows.length > 0) {
        await db.query(
          `UPDATE outreach_emails SET subject = $1, body = $2, updated_at = NOW() WHERE id = $3`,
          [emailContent.subject, emailContent.body, existing.rows[0].id]
        );
      } else {
        await db.query(
          `INSERT INTO outreach_emails (user_id, lead_id, recipient_email, to_email, to_name, company, subject, body, status, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'draft', NOW())`,
          [userId, lead.id, recipientEmail, recipientEmail, contactName, lead.company || '', emailContent.subject, emailContent.body]
        );
      }
      count++;
    }

    res.write(`event: done\ndata: ${JSON.stringify({ message: `Successfully generated ${count} Skinnonest emails!` })}\n\n`);
    res.end();
  } catch (err) {
    console.error('[outreach-ai/generate-all] SSE Error:', err.message);
    res.write(`event: error\ndata: ${JSON.stringify({ message: err.message || "Bulk generation encountered an error" })}\n\n`);
    res.end();
  }
});

// POST /api/outreach/regenerate-drafts — Bulk regenerate existing drafts using Skinnonest template
app.post('/api/outreach/regenerate-drafts', async (req, res) => {
  try {
    const draftsRes = await db.query("SELECT o.*, l.first_name, l.last_name, l.company, l.industry, l.designation FROM outreach_emails o LEFT JOIN leads l ON o.lead_id = l.id WHERE (o.status = 'draft' OR o.body LIKE '%pitch deck%' OR o.body LIKE '%finds you well%' OR o.body LIKE '%Aura AI Growth Team%') AND COALESCE(o.recipient_email, o.to_email, '') NOT ILIKE 'noemail+%'");
    const drafts = draftsRes.rows || [];
    let updatedCount = 0;

    for (const draft of drafts) {
      const lead = {
        first_name: draft.first_name || draft.to_name,
        company: draft.company,
        industry: draft.industry,
        designation: draft.designation
      };
      const emailContent = await generateSkinnonestOutreachEmail(lead);
      await db.query(
        `UPDATE outreach_emails SET subject = $1, body = $2, updated_at = NOW() WHERE id = $3`,
        [emailContent.subject, emailContent.body, draft.id]
      );
      updatedCount++;
    }

    res.json({ success: true, count: updatedCount, message: `Successfully regenerated ${updatedCount} email drafts with Skinnonest template.` });
  } catch (err) {
    console.error('[regenerate-drafts] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── SMTP Helper ───────────────────────────────────────────
async function getTransporter(userId) {
  let config = {};

  console.log(`[SMTP] getTransporter called for userId=${userId}`);

  if (userId) {
    try {
      const sRes = await db.query('SELECT * FROM smtp_settings WHERE user_id = $1', [userId]);
      console.log(`[SMTP] smtp_settings DB rows found: ${sRes.rows.length}`);
      if (sRes.rows.length > 0) {
        const s = sRes.rows[0];
        console.log(`[SMTP] DB smtp_user=${s.smtp_user}, from_email=${s.from_email}, host=${s.host}, port=${s.port}`);
        const isOld = s.smtp_user?.includes('dreamsdesign') || s.from_email?.includes('dreamsdesign') ||
                      s.smtp_user?.includes('aurabackoffice123') || s.from_email?.includes('aurabackoffice123');
        if (!isOld && s.smtp_user && s.pass) {
          config = { host: s.host, port: s.port, user: s.smtp_user, pass: s.pass, fromEmail: s.from_email, fromName: s.from_name };
          console.log(`[SMTP] Using DB config: user=${config.user}, host=${config.host}`);
        } else {
          console.warn(`[SMTP] DB smtp_settings has stale/old credentials (${s.smtp_user}), falling back to .env`);
        }
      }
    } catch (dbErr) {
      console.error('[SMTP] Error reading smtp_settings from DB:', dbErr.message);
    }
  }

  let user = config.user || process.env.SMTP_USER || 'Backoffice@auralaserclinic.com';
  let pass = config.pass || process.env.SMTP_PASS || 'Aurabackend@1';
  let host = config.host || process.env.SMTP_HOST || (user.includes('auralaserclinic') || user.includes('office365') || user.includes('outlook') ? 'smtp.office365.com' : 'smtp.gmail.com');
  let port = config.port || Number(process.env.SMTP_PORT) || 587;
  let fromEmail = config.fromEmail || process.env.SMTP_FROM || user;
  let fromName = config.fromName || process.env.SMTP_FROM_NAME || 'Aura Laser & Cosmetic Clinic | Skinnonest';

  // Prevent stale/old credentials from being used
  if (user.toLowerCase().includes('dreamsdesign') || user.toLowerCase().includes('aurabackoffice123')) {
    console.warn(`[SMTP] ⚠️ Stale user detected (${user}), overriding with .env SMTP_USER`);
    user = process.env.SMTP_USER || 'Backoffice@auralaserclinic.com';
    pass = process.env.SMTP_PASS || 'Aurabackend@1';
  }
  if (fromEmail.toLowerCase().includes('dreamsdesign') || fromEmail.toLowerCase().includes('aurabackoffice123')) {
    console.warn(`[SMTP] ⚠️ Stale fromEmail detected (${fromEmail}), overriding with .env SMTP_FROM`);
    fromEmail = process.env.SMTP_FROM || user;
  }

  const isOffice365 = host.includes('office365') || host.includes('outlook.com') || user.includes('auralaserclinic.com');

  console.log(`[SMTP] ✅ Final config → host=${host}, port=${port}, user=${user}, fromEmail=${fromEmail}, fromName="${fromName}", isOffice365=${isOffice365}`);

  const transportConfig = {
    host,
    port,
    secure: port === 465,
    requireTLS: isOffice365 || port === 587,
    auth: { user, pass },
    tls: {
      // Do NOT use SSLv3 — it is deprecated and rejected by Office365
      rejectUnauthorized: false,
      minVersion: 'TLSv1.2'
    },
    connectionTimeout: 30000,
    greetingTimeout: 20000,
    socketTimeout: 30000,
    debug: true,
    logger: {
      debug: (msg) => console.log(`[SMTP-debug] ${msg}`),
      info:  (msg) => console.log(`[SMTP-info]  ${msg}`),
      warn:  (msg) => console.warn(`[SMTP-warn]  ${msg}`),
      error: (msg) => console.error(`[SMTP-error] ${msg}`),
    }
  };

  const transporter = nodemailer.createTransport(transportConfig);
  return { transporter, fromEmail, fromName };
}

// ── Threading Helper ───────────────────────────────────────────
async function findThreadParent(leadId, recipientEmail) {
  try {
    const replyRes = await db.query(
      `SELECT message_id, body, from_name, from_email, received_at
       FROM email_replies
       WHERE message_id IS NOT NULL AND ((lead_id = $1 AND $1 IS NOT NULL) OR LOWER(from_email) = LOWER($2))
       ORDER BY received_at DESC LIMIT 1`,
      [leadId ? Number(leadId) : null, (recipientEmail || '').toLowerCase()]
    );
    if (replyRes.rows.length > 0 && replyRes.rows[0].message_id) {
      const r = replyRes.rows[0];
      return { messageId: r.message_id, body: r.body, sender: r.from_name || r.from_email, date: r.received_at };
    }
    const outRes = await db.query(
      `SELECT message_id, body, to_name, recipient_email, sent_at
       FROM outreach_emails
       WHERE message_id IS NOT NULL AND ((lead_id = $1 AND $1 IS NOT NULL) OR LOWER(recipient_email) = LOWER($2) OR LOWER(to_email) = LOWER($2))
       ORDER BY sent_at DESC LIMIT 1`,
      [leadId ? Number(leadId) : null, (recipientEmail || '').toLowerCase()]
    );
    if (outRes.rows.length > 0 && outRes.rows[0].message_id) {
      const o = outRes.rows[0];
      return { messageId: o.message_id, body: o.body, sender: o.to_name || o.recipient_email, date: o.sent_at };
    }
  } catch (err) {
    console.error('[findThreadParent] error:', err.message);
  }
  return null;
}

// Helper to safely extract numeric integer ID from string IDs like "sent-12" or "reply-5"
function cleanNumericId(rawId) {
  if (!rawId) return null;
  const str = String(rawId).replace(/^(sent-|reply-|draft-)/i, '').trim();
  const num = Number(str);
  return isNaN(num) || num <= 0 ? null : num;
}

// POST /api/outreach/send
app.post('/api/outreach/send', async (req, res) => {
  const rawId = req.body?.id;
  const id = cleanNumericId(rawId);
  console.log(`\n${'='.repeat(60)}`);
  console.log(`[outreach/send] 📧 START — rawId=${rawId}, cleanId=${id}`);
  console.log(`[outreach/send] Request body:`, JSON.stringify(req.body));
  console.log(`${'='.repeat(60)}`);

  try {
    if (!id) {
      console.error('[outreach/send] ❌ Invalid ID provided:', rawId);
      return res.status(400).json({ error: 'Valid numeric Email ID is required' });
    }

    // Step 1: Fetch email record
    console.log(`[outreach/send] Step 1: Fetching outreach email id=${id} from DB...`);
    const emailRes = await db.query(
      `SELECT o.*, l.first_name, l.last_name, l.company 
       FROM outreach_emails o 
       LEFT JOIN leads l ON o.lead_id = l.id 
       WHERE o.id = $1`,
      [id]
    );
    if (emailRes.rows.length === 0) {
      console.error(`[outreach/send] ❌ Email id=${id} not found in DB`);
      return res.status(404).json({ error: 'Email not found' });
    }

    const email = emailRes.rows[0];
    const userId = email.user_id;
    const recipientEmail = email.recipient_email || email.to_email;
    const subject = email.subject;
    const body = email.body;

    console.log(`[outreach/send] Step 1 ✅ Email found:`);
    console.log(`  → userId=${userId}`);
    console.log(`  → recipientEmail=${recipientEmail}`);
    console.log(`  → subject="${subject}"`);
    console.log(`  → bodyLength=${body ? body.length : 0} chars`);
    console.log(`  → currentStatus=${email.status}`);

    if (!recipientEmail) {
      console.error('[outreach/send] ❌ No recipient email on record');
      return res.status(400).json({ error: 'No recipient email' });
    }

    // Step 2: Find thread parent for reply threading
    console.log(`[outreach/send] Step 2: Looking for thread parent (leadId=${email.lead_id}, recipient=${recipientEmail})...`);
    const parent = await findThreadParent(email.lead_id, recipientEmail);
    console.log(`[outreach/send] Step 2: parent=${parent ? `messageId=${parent.messageId}` : 'none'}`);

    let htmlBody = body ? `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.6;color:#333">${body.replace(/\n/g, '<br>')}</div>` : '';
    if (parent && parent.body && subject && subject.toLowerCase().startsWith('re:')) {
      const dateStr = parent.date ? new Date(parent.date).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }) : '';
      htmlBody += `<br><br><div class="gmail_quote" style="margin-top:16px;padding-top:12px;border-top:1px solid #e0e0e0;font-family:Arial,sans-serif;">
        <div style="color:#666;font-size:12px;margin-bottom:8px;">On ${dateStr}, ${parent.sender || 'prospect'} wrote:</div>
        <blockquote style="margin:0 0 0 .8ex;border-left:2px #cb3273 solid;padding-left:1ex;color:#555;font-size:13px;line-height:1.5;">
          ${parent.body.replace(/\n/g, '<br>')}
        </blockquote>
      </div>`;
    }

    // Step 3: Build SMTP transporter
    console.log(`[outreach/send] Step 3: Building SMTP transporter for userId=${userId}...`);
    const { transporter, fromEmail, fromName } = await getTransporter(userId);
    console.log(`[outreach/send] Step 3 ✅ Transporter built: from="${fromName}" <${fromEmail}>`);

    // Step 4: Verify SMTP connection
    console.log(`[outreach/send] Step 4: Verifying SMTP connection...`);
    try {
      await transporter.verify();
      console.log(`[outreach/send] Step 4 ✅ SMTP connection verified OK`);
    } catch (verifyErr) {
      console.error(`[outreach/send] Step 4 ❌ SMTP verify FAILED:`, verifyErr.message);
      // Log full error details
      console.error(`  → code: ${verifyErr.code}`);
      console.error(`  → responseCode: ${verifyErr.responseCode}`);
      console.error(`  → response: ${verifyErr.response}`);
      await db.query(`UPDATE outreach_emails SET status = 'failed' WHERE id = $1`, [id]).catch(() => {});
      return res.status(500).json({
        error: `SMTP connection failed: ${verifyErr.message}`,
        details: { code: verifyErr.code, response: verifyErr.response }
      });
    }

    // Step 5: Attach brochure
    const attachments = getBrochureAttachments();
    console.log(`[outreach/send] Step 5: Attachments found: ${attachments.length} (brochure PDF: ${attachments.length > 0 ? '✅' : '⚠️ NOT FOUND'})`);

    const mailOptions = {
      from: `"${fromName}" <${fromEmail}>`,
      to: recipientEmail,
      subject: subject || 'No subject',
      text: body || '',
      html: htmlBody,
      inReplyTo: parent?.messageId || undefined,
      references: parent?.messageId ? [parent.messageId] : undefined,
      attachments: attachments.length > 0 ? attachments : undefined,
    };

    console.log(`[outreach/send] Step 6: Sending email...`);
    console.log(`  → from: "${fromName}" <${fromEmail}>`);
    console.log(`  → to: ${recipientEmail}`);
    console.log(`  → subject: "${subject}"`);
    console.log(`  → attachments: ${attachments.length}`);
    console.log(`  → inReplyTo: ${parent?.messageId || 'none'}`);

    const info = await transporter.sendMail(mailOptions);
    const messageId = info.messageId || null;

    console.log(`[outreach/send] Step 6 ✅ sendMail response:`);
    console.log(`  → messageId: ${messageId}`);
    console.log(`  → accepted: ${JSON.stringify(info.accepted)}`);
    console.log(`  → rejected: ${JSON.stringify(info.rejected)}`);
    console.log(`  → response: ${info.response}`);

    // Step 7: Update DB record
    await db.query(`UPDATE outreach_emails SET status = 'sent', sent_at = NOW(), message_id = COALESCE($1, message_id) WHERE id = $2`, [messageId, id]);
    console.log(`[outreach/send] Step 7 ✅ DB updated to status=sent for id=${id}`);

    await recordDebugLog('email_sent', {
      outreach_email_id: id,
      recipient: recipientEmail,
      subject,
      from: fromEmail,
      messageId,
      accepted: info.accepted,
      rejected: info.rejected,
    });

    console.log(`[outreach/send] ✅ DONE — Email sent to ${recipientEmail} (id=${id}, msgId=${messageId})`);
    res.json({ success: true, message: 'Email sent successfully with brochure PDF attached', messageId });
  } catch (err) {
    console.error(`[outreach/send] ❌ FATAL ERROR:`, err.message);
    console.error(`  → stack: ${err.stack?.slice(0, 600)}`);
    console.error(`  → code: ${err.code}`);
    console.error(`  → responseCode: ${err.responseCode}`);
    console.error(`  → response: ${err.response}`);
    console.error(`  → command: ${err.command}`);

    await recordDebugLog('email_send_error', {
      outreach_email_id: id,
      error: err.message,
      code: err.code,
      responseCode: err.responseCode,
      response: err.response,
    }).catch(() => {});

    const cleanId = cleanNumericId(req.body?.id);
    if (cleanId) {
      await db.query(`UPDATE outreach_emails SET status = 'failed' WHERE id = $1`, [cleanId]).catch(() => {});
    }
    res.status(500).json({
      error: err.message,
      details: {
        code: err.code,
        responseCode: err.responseCode,
        response: err.response,
      }
    });
  }
});

// POST /api/outreach/update
app.post('/api/outreach/update', async (req, res) => {
  try {
    const { id: rawId, subject, body } = req.body;
    const id = cleanNumericId(rawId);
    if (!id) return res.status(400).json({ error: 'Valid numeric Email ID is required' });

    const updateRes = await db.query(
      `UPDATE outreach_emails SET subject = COALESCE($1, subject), body = COALESCE($2, body) WHERE id = $3 RETURNING *`,
      [subject, body, id]
    );
    res.json(updateRes.rows[0] || { success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/outreach/delete
app.post('/api/outreach/delete', async (req, res) => {
  try {
    const { id: rawId } = req.body;
    const id = cleanNumericId(rawId);
    if (id) {
      await db.query(`DELETE FROM outreach_emails WHERE id = $1`, [id]);
    }
    res.json({ success: true, id: rawId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/outreach/clear-all — Empty all email tables
app.post('/api/outreach/clear-all', async (req, res) => {
  try {
    await db.query(`TRUNCATE TABLE outreach_emails, email_replies RESTART IDENTITY CASCADE;`).catch(async () => {
      await db.query(`DELETE FROM outreach_emails;`).catch(() => {});
      await db.query(`DELETE FROM email_replies;`).catch(() => {});
    });
    res.json({ success: true, message: 'All outreach email tables emptied successfully.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/outreach/clear-sent — Delete sent email records from DB
app.post('/api/outreach/clear-sent', async (req, res) => {
  try {
    const sentRes = await db.query("DELETE FROM outreach_emails WHERE status = 'sent' OR status = 'failed' OR sent_at IS NOT NULL");
    await db.query("DELETE FROM email_replies;");
    res.json({ success: true, count: sentRes.rowCount, message: 'All sent emails removed from database successfully.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/useListAuditedLeads
app.get('/api/useListAuditedLeads', async (req, res) => {
  try {
    const result = await db.query(`SELECT id, first_name AS "firstName", last_name AS "lastName", email, company, country, designation, industry, health_score AS "healthScore", critical_count AS "criticalCount", high_count AS "highCount", medium_count AS "mediumCount", photo, company_logo AS "companyLogo" FROM leads WHERE health_score IS NOT NULL ORDER BY id DESC LIMIT 500`);
    res.json(result.rows || []);
  } catch (err) {
    res.json([]);
  }
});

// POST /api/useQuickSendEmail — Quick send from ComposeModal
app.post('/api/useQuickSendEmail', async (req, res) => {
  console.log(`\n[quickSend] 📧 START`);
  try {
    const { leadId, toEmail, toName, subject, body, bodyHtml, cc, bcc, userEmail } = req.body.data || req.body;
    const userId = await resolveUserId(userEmail || req.body.email, req.headers.cookie);

    console.log(`[quickSend] toEmail=${toEmail}, userId=${userId}, subject="${subject}"`);

    if (!toEmail) {
      console.error('[quickSend] ❌ No recipient email provided');
      return res.status(400).json({ error: 'Recipient email is required' });
    }

    const parent = await findThreadParent(leadId, toEmail);
    let finalHtml = bodyHtml || (body ? `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.6;color:#333">${body.replace(/\n/g, '<br>')}</div>` : '');

    if (parent && parent.body && subject && subject.toLowerCase().startsWith('re:') && !finalHtml.includes('gmail_quote')) {
      const dateStr = parent.date ? new Date(parent.date).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }) : '';
      finalHtml += `<br><br><div class="gmail_quote" style="margin-top:16px;padding-top:12px;border-top:1px solid #e0e0e0;font-family:Arial,sans-serif;">
        <div style="color:#666;font-size:12px;margin-bottom:8px;">On ${dateStr}, ${parent.sender || 'prospect'} wrote:</div>
        <blockquote style="margin:0 0 0 .8ex;border-left:2px #cb3273 solid;padding-left:1ex;color:#555;font-size:13px;line-height:1.5;">
          ${parent.body.replace(/\n/g, '<br>')}
        </blockquote>
      </div>`;
    }

    console.log(`[quickSend] Building transporter for userId=${userId}...`);
    const { transporter, fromEmail, fromName } = await getTransporter(userId);
    console.log(`[quickSend] Transporter: from="${fromName}" <${fromEmail}>`);

    // Verify connection before sending
    try {
      await transporter.verify();
      console.log(`[quickSend] ✅ SMTP connection verified`);
    } catch (verifyErr) {
      console.error(`[quickSend] ❌ SMTP verify FAILED: ${verifyErr.message}`);
      console.error(`  → code: ${verifyErr.code}, response: ${verifyErr.response}`);
      
      await recordDebugLog('email_send_error', {
        endpoint: '/api/useQuickSendEmail',
        recipient: toEmail,
        error: `SMTP connection failed: ${verifyErr.message}`,
        code: verifyErr.code,
        response: verifyErr.response
      }).catch(() => {});

      return res.status(500).json({ error: `SMTP connection failed: ${verifyErr.message}`, details: { code: verifyErr.code, response: verifyErr.response } });
    }

    const attachments = getBrochureAttachments();
    console.log(`[quickSend] Attachments: ${attachments.length}`);

    const mailOptions = {
      from: `"${fromName}" <${fromEmail}>`,
      to: toEmail,
      cc: cc || undefined,
      bcc: bcc || undefined,
      subject: subject || 'No subject',
      text: body || '',
      html: finalHtml,
      inReplyTo: parent?.messageId || undefined,
      references: parent?.messageId ? [parent.messageId] : undefined,
      attachments: attachments.length > 0 ? attachments : undefined,
    };

    console.log(`[quickSend] Sending to ${toEmail}...`);
    const info = await transporter.sendMail(mailOptions);
    const messageId = info.messageId || null;
    console.log(`[quickSend] ✅ Sent! messageId=${messageId}, accepted=${JSON.stringify(info.accepted)}, rejected=${JSON.stringify(info.rejected)}`);

    if (userId) {
      try {
        await db.query(
          `INSERT INTO outreach_emails (user_id, lead_id, recipient_email, to_email, to_name, company, subject, body, status, message_id, sent_at, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'sent', $9, NOW(), NOW())`,
          [userId, leadId ? Number(leadId) : null, toEmail, toEmail, toName || '', req.body.data?.company || '', subject || '', body || '', messageId]
        );
      } catch (dbErr) {
        console.error('[quickSend] Failed to save to outreach_emails:', dbErr.message);
      }
    }

    await recordDebugLog('email_sent', {
      endpoint: '/api/useQuickSendEmail',
      recipient: toEmail,
      subject,
      from: fromEmail,
      messageId,
      accepted: info.accepted,
      rejected: info.rejected,
    }).catch(() => {});

    res.json({ success: true, message: 'Email sent successfully with brochure PDF attached', messageId });
  } catch (err) {
    console.error('[quickSend] ❌ FATAL ERROR:', err.message);
    console.error(`  → code: ${err.code}, responseCode: ${err.responseCode}, response: ${err.response}`);

    await recordDebugLog('email_send_error', {
      endpoint: '/api/useQuickSendEmail',
      recipient: req.body.data?.toEmail || req.body.toEmail,
      error: err.message,
      code: err.code,
      responseCode: err.responseCode,
      response: err.response,
    }).catch(() => {});

    res.status(500).json({ error: err.message, details: { code: err.code, responseCode: err.responseCode, response: err.response } });
  }
});

// ── ELEVENLABS AI CALL HELPERS & ENDPOINTS ──────────────────────────────────
function norm(phone) {
  if (!phone) return '';
  const digits = String(phone).replace(/\D/g, '');
  if (digits.length === 10) {
    return '+91' + digits;
  }
  if (digits.length === 12 && digits.startsWith('91')) {
    return '+' + digits;
  }
  if (String(phone).trim().startsWith('+')) {
    return '+' + digits;
  }
  return '+' + digits;
}

// POST /api/ai-call
app.post('/api/ai-call', async (req, res) => {
  try {
    const { leadId, name, phone, company, email } = req.body || {};
    console.log('[AI Call] POST /api/ai-call body keys:', Object.keys(req.body || {}));

    // Sarvam Samvaad single-call path (falls back to ElevenLabs below when SARVAM_API_KEY is unset)
    if (process.env.SARVAM_API_KEY) {
      console.log('[AI Call] path=SARVAM (SARVAM_API_KEY set)');
      if (!phone) {
        return res.status(400).json({ success: false, error: 'Phone number is required.' });
      }

      const toNumber = norm(phone);
      const e164Regex = /^\+[1-9]\d{7,14}$/;
      if (!e164Regex.test(toNumber)) {
        return res.status(400).json({ success: false, error: `Invalid phone number format: ${toNumber}. Must be valid E.164 (e.g. +91XXXXXXXXXX).` });
      }

      let parsedLeadId = leadId ? parseInt(leadId, 10) : null;
      if (isNaN(parsedLeadId)) parsedLeadId = null;

      let lead = null;
      if (parsedLeadId) {
        const lr = await db.query('SELECT * FROM leads WHERE id = $1', [parsedLeadId]);
        if (lr.rows.length > 0) lead = lr.rows[0];
      }
      console.log('[AI Call] /api/ai-call lead lookup:', { parsedLeadId, found: !!lead, user_id: lead && lead.user_id });

      const leadName = name || (lead ? ([lead.first_name, lead.last_name].filter(Boolean).join(' ') || lead.name) : '') || 'none';
      console.log('[AI Call] dispatching Sarvam:', { leadName, lead_id: parsedLeadId ? String(parsedLeadId) : undefined });

      const { dispatchSarvamCall, buildAgentVars } = require('./sarvam');
      const sarvamRes = await dispatchSarvamCall({
        phoneE164: toNumber,
        vars: buildAgentVars({
          name: name || (lead ? ([lead.first_name, lead.last_name].filter(Boolean).join(' ') || lead.name) : ''),
          phone,
          email: email || (lead ? lead.email : '')
        }),
        metadata: { kind: 'single', lead_id: parsedLeadId ? String(parsedLeadId) : undefined }
      });
      console.log('[AI Call] Sarvam dispatch result:', JSON.stringify(sarvamRes));

      const requestId = sarvamRes.attempt_id;

      if (lead) {
        await db.query(`
          UPDATE leads 
          SET last_ai_call_status = 'queued', last_ai_call_at = NOW(), last_ai_call_request_id = $1
          WHERE id = $2
        `, [requestId, lead.id]);
        console.log('[AI Call] leads UPDATE done, requestId =', requestId);

        await db.query(`
          INSERT INTO agent_activity (user_id, agent_name, activity_type, status, lead_name, company_name, detail)
          VALUES ($1, 'Ria (AI)', 'call_started', 'queued', $2, $3, $4)
        `, [lead.user_id, leadName === 'none' ? 'Lead' : leadName, company || lead.company || '', `AI call dispatched to ${toNumber}`])
          .catch(err => console.error('[AI Call] agent_activity insert error:', err.message));
        console.log('[AI Call] agent_activity INSERT attempted');
      }

      return res.json({ success: true, requestId });
    }

    console.log('[AI Call] path=ELEVENLABS (SARVAM_API_KEY not set)');

    const apiKey = process.env.ELEVENLABS_API_KEY;
    const agentId = process.env.ELEVENLABS_AGENT_ID || 'agent_7601m3xprgr7ekkvbeyawvs6dkj6';
    const phoneNumberId = process.env.ELEVENLABS_PHONE_NUMBER_ID;

    if (!apiKey) {
      return res.status(400).json({ success: false, error: 'ELEVENLABS_API_KEY environment variable is missing on server.' });
    }
    if (!phoneNumberId) {
      return res.status(400).json({ success: false, error: 'ELEVENLABS_PHONE_NUMBER_ID environment variable is missing on server.' });
    }

    if (!phone) {
      return res.status(400).json({ success: false, error: 'Phone number is required.' });
    }

    const toNumber = norm(phone);
    const e164Regex = /^\+[1-9]\d{7,14}$/;
    if (!e164Regex.test(toNumber)) {
      return res.status(400).json({ success: false, error: `Invalid phone number format: ${toNumber}. Must be valid E.164 (e.g. +91XXXXXXXXXX).` });
    }

    const leadPhone = String(toNumber).replace(/\D/g, '').slice(-10);

    const dynamicVariables = {
      booking_type: 'proposal_call',
      lead_name: name || 'there',
      company_name: company || '',
      lead_phone: leadPhone,
      lead_email: email || '',
      user_email: email || ''
    };

    const payload = {
      agent_id: agentId,
      agent_phone_number_id: phoneNumberId,
      to_number: toNumber,
      conversation_initiation_client_data: {
        dynamic_variables: dynamicVariables
      }
    };

    console.log('[AI Call] Final dynamic_variables sent to ElevenLabs:', dynamicVariables);
    console.log('[AI Call] Initiating outbound call to ElevenLabs:', { toNumber, agentId, leadId });

    const elRes = await fetch('https://api.elevenlabs.io/v1/convai/twilio/outbound-call', {
      method: 'POST',
      headers: {
        'xi-api-key': apiKey,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });

    const elData = await elRes.json().catch(() => ({}));

    const conversationId = elData.conversation_id || elData.conversationId;
    const callSid = elData.call_sid || elData.callSid || elData.sid || null;

    if (!elRes.ok || elData.success === false || !conversationId) {
      const errMsg = elData.message || elData.detail?.message || (typeof elData.detail === 'string' ? elData.detail : (elData.error || (typeof elData === 'object' ? JSON.stringify(elData) : 'Failed to initiate ElevenLabs call.')));
      console.error('[AI Call] ElevenLabs API error response:', errMsg, elData);
      return res.status(400).json({
        success: false,
        error: typeof errMsg === 'object' ? JSON.stringify(errMsg) : String(errMsg)
      });
    }


    let parsedLeadId = leadId ? parseInt(leadId, 10) : null;
    if (isNaN(parsedLeadId)) parsedLeadId = null;

    await db.query(
      `INSERT INTO ai_calls (lead_id, conversation_id, call_sid, to_phone, lead_name, company_name, status, booking_type, started_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'in-progress', 'proposal_call', NOW())
       ON CONFLICT (conversation_id) DO NOTHING;`,
      [parsedLeadId, conversationId, callSid, toNumber, name || null, company || null]
    );

    if (parsedLeadId) {
      await db.query(
        `INSERT INTO touchpoints (lead_id, channel, subject, body, status, sent_at)
         VALUES ($1, 'AI Call', 'AI proposal call placed', $2, 'Sent', NOW())`,
        [parsedLeadId, `AI proposal call placed to ${name || 'lead'} (${toNumber})`]
      ).catch(err => console.error('[AI Call] Touchpoint insert error:', err.message));
    }

    return res.json({
      success: true,
      conversation_id: conversationId,
      callSid: callSid
    });
  } catch (err) {
    console.error('[AI Call] Unexpected error:', err && (err.stack || err.message || err));
    return res.status(500).json({ success: false, error: err.message || 'Internal server error' });
  }
});

// GET /api/ai-calls?leadId=...
// Sarvam is the active voice provider. Read the centralized call log table
// directly; do not query the legacy ElevenLabs API for Sarvam conversation IDs.
app.get('/api/ai-calls', async (req, res) => {
  try {
    const actor = await getRequestActor(req);
    const canViewTranscript = actor ? isAdminRole(actor.role, actor.user) : false;

    const leadId = req.query.leadId != null ? Number.parseInt(req.query.leadId, 10) : null;
    if (req.query.leadId != null && (!Number.isInteger(leadId) || leadId <= 0)) {
      return res.status(400).json({ error: 'Invalid leadId' });
    }

    const queryText = leadId
      ? 'SELECT * FROM ai_calls WHERE lead_id = $1 ORDER BY started_at DESC NULLS LAST, created_at DESC LIMIT 100'
      : 'SELECT * FROM ai_calls ORDER BY started_at DESC NULLS LAST, created_at DESC LIMIT 100';
    const dbRes = await db.query(queryText, leadId ? [leadId] : []);
    const formatted = dbRes.rows.map((c) => {
      let transcript = canViewTranscript ? (c.transcript || []) : [];
      if (canViewTranscript && typeof transcript === 'string') {
        try { transcript = JSON.parse(transcript || '[]'); } catch { transcript = []; }
      }
      return {
        id: c.id,
        leadId: c.lead_id,
        conversation_id: c.conversation_id,
        callSid: c.call_sid,
        to: c.to_phone,
        from: c.from_phone,
        leadName: c.lead_name,
        companyName: c.company_name,
        status: c.status,
        bookingType: c.booking_type || 'single_call',
        direction: c.direction || 'outbound',
        provider: c.provider || 'sarvam',
        agentName: c.agent_name || (c.provider === 'plivo' ? 'Plivo Telephony' : 'Ria (Aura Clinic AI)'),
        agentType: c.agent_type || (c.provider === 'plivo' ? 'plivo' : 'customer'),
        startedAt: c.started_at || c.created_at,
        duration: c.duration_secs || 0,
        transcriptSummary: canViewTranscript ? (c.transcript_summary || '') : '',
        transcript,
        recordingUrl: canViewTranscript ? (c.recording_url || '') : '',
        recording_url: canViewTranscript ? (c.recording_url || '') : '',
        outcome: c.outcome || '',
        sentiment: c.sentiment || '',
        updatedAt: c.updated_at
      };
    });

    return res.json(formatted);
  } catch (err) {
    console.error('[AI Call] Error fetching calls:', err);
    return res.status(500).json({ error: err.message || 'Failed to fetch AI calls' });
  }
});

// GET /api/ai-rec/:conversationId
app.get('/api/ai-rec/:conversationId', async (req, res) => {
  try {
    const { conversationId } = req.params;
    const apiKey = process.env.ELEVENLABS_API_KEY;

    if (!apiKey) {
      return res.status(400).send('ELEVENLABS_API_KEY environment variable is missing.');
    }

    const elRes = await fetch(`https://api.elevenlabs.io/v1/convai/conversations/${conversationId}/audio`, {
      headers: { 'xi-api-key': apiKey }
    });

    if (!elRes.ok) {
      return res.status(elRes.status).send('Recording not found or unavailable.');
    }

    const contentType = elRes.headers.get('content-type') || 'audio/mpeg';
    res.setHeader('Content-Type', contentType);

    if (elRes.body && typeof elRes.body.pipe === 'function') {
      elRes.body.pipe(res);
    } else {
      const buffer = await elRes.arrayBuffer();
      res.send(Buffer.from(buffer));
    }
  } catch (err) {
    console.error('[AI Call Rec] Audio proxy error:', err);
    return res.status(500).send('Error streaming recording audio.');
  }
});


// GET /api/proposals
app.get('/api/proposals', async (req, res) => {
  try {
    const userId = await resolveUserId(req.query.email, req.headers.cookie);
    const propRes = await db.query(
      `SELECT p.*, l.first_name, l.last_name, l.company, l.email as lead_email 
       FROM proposals p 
       LEFT JOIN leads l ON p.lead_id = l.id 
       WHERE p.user_id = $1 
       ORDER BY p.id DESC`,
      [userId]
    );
    res.json(propRes.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/proposals/generate — Understand lead client & products, create formal proposal
app.post('/api/proposals/generate', async (req, res) => {
  try {
    const { leadId } = req.body;
    const userId = await resolveUserId(req.body.email, req.headers.cookie);
    let lead = null;
    if (leadId) {
      const lr = await db.query('SELECT * FROM leads WHERE id = $1', [leadId]);
      if (lr.rows.length > 0) lead = lr.rows[0];
    }

    const company = lead?.company || lead?.first_name || 'Clinic / Healthcare Practice';
    const contactName = lead?.first_name ? `${lead.first_name} ${lead.last_name || ''}`.trim() : 'Clinic Owner';
    const industry = lead?.industry || 'Dermatology & Aesthetic Clinic';

    const title = `AI Patient Acquisition & Sales Automation Proposal for ${company}`;
    const services = ['AI Sales Agent', 'WhatsApp Booking Automation', 'High-Ticket Treatment Campaigns', 'Brand Audit Optimization'];
    const investment = 150000;

    const content = {
      executiveSummary: `Aura AI proposes an end-to-end AI Patient Acquisition Engine designed exclusively for ${company}. By automating patient engagement across web, Instagram, and WhatsApp, ${company} will capture high-intent patients for premium treatments (Dermatology, Laser, Aesthetics) 24/7.`,
      understandingAndChallenges: `${company} operates in the highly competitive ${industry} market. Current challenges include after-hours lead drop-off, manual phone booking delays, and no-shows for consultation appointments.`,
      proposedSolution: `1. 24/7 AI Medical Receptionist: Instantly answers patient questions regarding packages, pricing, and prep instructions.
2. Direct EMR / Calendar Booking: Patients book consultations automatically.
3. WhatsApp Follow-Up Sequence: Automated appointment reminders & post-treatment care instructions.`,
      scopeAndDeliverables: `- Custom AI Chatbot trained on ${company}'s specific treatment menu & pricing.
- WhatsApp Business API Integration with multi-agent inbox.
- Meta & Google Ad Campaign Funnels for High-Margin Procedures.
- Monthly Performance Dashboard & ROI Reporting.`,
      investmentPackage: `Complete Implementation: ₹1,50,000 (Includes setup, AI model training, WhatsApp API integration, and 30 days of managed growth optimization).`,
      expectedROI: `Projected 35% increase in month-1 appointment volume and 50% reduction in patient no-show rates.`
    };

    const insertRes = await db.query(
      `INSERT INTO proposals (user_id, lead_id, title, services, investment, status, content, created_at)
       VALUES ($1, $2, $3, $4, $5, 'draft', $6, NOW())
       RETURNING *`,
      [userId, leadId ? Number(leadId) : null, title, JSON.stringify(services), investment, JSON.stringify(content)]
    );

    res.status(201).json(insertRes.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/proposals/send
app.post('/api/proposals/send', async (req, res) => {
  try {
    const { id } = req.body;
    await db.query(`UPDATE proposals SET status = 'sent' WHERE id = $1`, [id]);
    const propRes = await db.query('SELECT user_id, lead_id FROM proposals WHERE id = $1', [id]);
    if (propRes.rows.length > 0) {
      const { user_id: userId, lead_id: leadId } = propRes.rows[0];
      if (leadId) {
        const leadRes = await db.query('SELECT id, first_name, last_name, phone, company, email FROM leads WHERE id = $1', [leadId]);
        if (leadRes.rows.length > 0) {
          const lead = leadRes.rows[0];
          await automationsApi.triggerAutomation(userId, 'proposal_sent', {
            entity_type: 'lead',
            entity_id: lead.id,
            entity_name: `${lead.first_name || ''} ${lead.last_name || ''}`.trim() || lead.email || 'Lead',
            first_name: lead.first_name,
            last_name: lead.last_name,
            name: `${lead.first_name || ''} ${lead.last_name || ''}`.trim(),
            phone: lead.phone,
            company: lead.company,
            email: lead.email,
            service: 'Aura Skin Clinic',
          });
        }
      }
    }
    res.json({ success: true, message: 'Proposal sent to client successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 6. Campaigns & ICPs
app.get('/api/campaigns', async (req, res) => {
  try {
    const { email } = req.query;
    let userFilter = '';
    let params = [];

    if (email) {
      const userRes = await db.query('SELECT id FROM users WHERE email = $1', [email]);
      if (userRes.rows.length > 0) {
        userFilter = ' WHERE c.org_id = (SELECT org_id FROM users WHERE id = $1 LIMIT 1)';
        params = [userRes.rows[0].id];
      }
    }

    const query = `
      SELECT 
        c.id,
        c.name,
        COALESCE(c.segment, 'all_leads') AS segment,
        COALESCE(c.template, 'WhatsApp Broadcast') AS template,
        'whatsapp' AS channel,
        COALESCE(c.status, 'draft') AS status,
        COALESCE(c.total, 0) AS total,
        COALESCE(c.sent, 0) AS sent,
        COALESCE(c.delivered, 0) AS delivered,
        COALESCE(c.replied, 0) AS replied,
        COALESCE(c.booked, 0) AS booked,
        c.created_at,
        c.scheduled_at
      FROM campaigns c
      ${userFilter}

      UNION ALL

      SELECT
        bc.id,
        bc.name,
        COALESCE(bc.branch, 'all_leads') AS segment,
        'AI Voice Calling' AS template,
        'calling' AS channel,
        CASE 
          WHEN bc.status = 'running' OR bc.enabled = TRUE THEN 'active'
          WHEN bc.status = 'completed' THEN 'completed'
          WHEN bc.status = 'stopped' OR bc.enabled = FALSE THEN 'paused'
          ELSE 'draft'
        END AS status,
        COALESCE(bc.total, 0) AS total,
        (SELECT COUNT(*)::int FROM bulk_attempts ba WHERE ba.campaign_id = bc.id AND ba.call_status IS NOT NULL) AS sent,
        (SELECT COUNT(*)::int FROM bulk_attempts ba WHERE ba.campaign_id = bc.id AND ba.call_status = 'completed') AS delivered,
        (SELECT COUNT(*)::int FROM bulk_attempts ba WHERE ba.campaign_id = bc.id AND ba.call_status = 'completed') AS replied,
        (SELECT COUNT(*)::int FROM bulk_contacts bc2 WHERE bc2.campaign_id = bc.id AND bc2.status = 'booked') AS booked,
        bc.created_at,
        bc.started_at AS scheduled_at
      FROM bulk_campaigns bc

      ORDER BY created_at DESC
    `;
    const campaignsRes = await db.query(query, params);
    // Return object with campaigns array (and also allow array consumers)
    res.json({ campaigns: campaignsRes.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/campaigns
app.post('/api/campaigns', async (req, res) => {
  try {
    const { name, segment, template, scheduledAt, total } = req.body || {};
    if (!name) return res.status(400).json({ error: 'Campaign name is required' });
    const userId = await resolveUserId(null, req.headers.cookie);
    const ins = await db.query(
      `INSERT INTO campaigns (name, segment, template, scheduled_at, total, status, created_at, org_id)
       VALUES ($1, $2, $3, $4, $5, 'active', NOW(), (SELECT org_id FROM users WHERE id = $6 LIMIT 1))
       RETURNING *`,
      [name, segment || 'all_leads', template || 'WhatsApp Broadcast', scheduledAt ? new Date(scheduledAt) : null, total || 0, userId]
    );
    res.json({ campaign: ins.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/campaigns/:id
app.patch('/api/campaigns/:id', async (req, res) => {
  try {
    const { status } = req.body || {};
    const upd = await db.query(
      `UPDATE campaigns SET status = $1, updated_at = NOW() WHERE id = $2 RETURNING *`,
      [status || 'draft', req.params.id]
    );
    res.json({ campaign: upd.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const serializeIcp = (row) => row ? { ...row, companySize: row.company_size ?? row.companySize ?? null } : row;

app.get('/api/icps', async (req, res) => {
  try {
    const { email } = req.query;
    let query = 'SELECT * FROM icps';
    let params = [];

    if (email) {
      const userRes = await db.query('SELECT id FROM users WHERE email = $1', [email]);
      if (userRes.rows.length > 0) {
        query += ' WHERE user_id = $1';
        params = [userRes.rows[0].id];
      }
    }

    query += ' ORDER BY id DESC';
    const icpsRes = await db.query(query, params);
    res.json(icpsRes.rows.map(serializeIcp));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create ICP
app.post('/api/icps', async (req, res) => {
  try {
    const { data, email } = req.body;
    const { name, markets = [], industries = [], roles = [], companySize = '', filters = {}, active = true } = data || {};

    if (!name) return res.status(400).json({ error: 'ICP name is required' });

    let userId = null;
    if (email) {
      const userRes = await db.query('SELECT id FROM users WHERE email = $1', [email]);
      if (userRes.rows.length > 0) userId = userRes.rows[0].id;
    }

    const result = await db.query(
      `INSERT INTO icps (user_id, name, company_size, roles, industries, markets, filters, active, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW()) RETURNING *`,
      [userId, name, companySize, roles, industries, markets, JSON.stringify(filters), active]
    );
    res.status(201).json(serializeIcp(result.rows[0]));
  } catch (err) {
    console.error('Error creating ICP:', err);
    res.status(500).json({ error: err.message });
  }
});

// Update ICP
app.put('/api/icps/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { data } = req.body;
    const { name, markets, industries, roles, companySize, filters, active } = data || {};

    const result = await db.query(
      `UPDATE icps SET
        name = COALESCE($1, name),
        company_size = COALESCE($2, company_size),
        roles = COALESCE($3, roles),
        industries = COALESCE($4, industries),
        markets = COALESCE($5, markets),
        filters = COALESCE($6, filters),
        active = COALESCE($7, active)
       WHERE id = $8 RETURNING *`,
      [name, companySize, roles, industries, markets, filters ? JSON.stringify(filters) : null, active, id]
    );

    if (result.rows.length === 0) return res.status(404).json({ error: 'ICP not found' });
    res.json(serializeIcp(result.rows[0]));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete ICP (POST endpoint for frontend compatibility)
app.post('/api/icps/delete', async (req, res) => {
  try {
    const { id } = req.body;
    if (!id) return res.status(400).json({ error: 'ICP id is required' });
    await db.query('DELETE FROM icps WHERE id = $1', [id]);
    res.json({ success: true, id });
  } catch (err) {
    console.error('Delete ICP error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Update ICP (POST endpoint for frontend compatibility)
app.post('/api/icps/update', async (req, res) => {
  try {
    const { id, data } = req.body;
    if (!id) return res.status(400).json({ error: 'ICP id is required' });
    const { name, markets, industries, roles, companySize, filters, active } = data || {};

    const result = await db.query(
      `UPDATE icps SET
        name = COALESCE($1, name),
        company_size = COALESCE($2, company_size),
        roles = COALESCE($3, roles),
        industries = COALESCE($4, industries),
        markets = COALESCE($5, markets),
        filters = COALESCE($6, filters),
        active = COALESCE($7, active)
       WHERE id = $8 RETURNING *`,
      [name, companySize, roles, industries, markets, filters ? JSON.stringify(filters) : null, active, id]
    );

    if (result.rows.length === 0) return res.status(404).json({ error: 'ICP not found' });
    res.json(serializeIcp(result.rows[0]));
  } catch (err) {
    console.error('Update ICP error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ICP Suggestions
app.post('/api/icps/suggestions', async (req, res) => {
  const { website, description } = req.body?.data || {};
  const suggestions = [
    {
      name: `${description || 'Healthcare'} SMBs`,
      markets: ['United States', 'UAE'],
      industries: [description || 'Healthcare', 'Medical', 'Wellness'],
      roles: ['CMO', 'Marketing Director', 'Practice Manager'],
      companySize: '11-200 employees',
      filters: { hasWebsite: true, hasGMB: true, minBantScore: 50 },
    },
    {
      name: `${description || 'Healthcare'} Enterprises`,
      markets: ['United Kingdom', 'Canada', 'Australia'],
      industries: [description || 'Healthcare', 'Pharmaceutical', 'Diagnostics'],
      roles: ['VP Marketing', 'Head of Growth', 'CEO'],
      companySize: '201-1000 employees',
      filters: { hasWebsite: true, hasLinkedIn: true, minBantScore: 70 },
    },
    {
      name: `Wellness & Beauty Clinics`,
      markets: ['UAE', 'Saudi Arabia', 'Qatar'],
      industries: ['Wellness', 'Beauty', 'Aesthetics', 'Cosmetics'],
      roles: ['Clinic Manager', 'Marketing Head', 'Founder'],
      companySize: '1-50 employees',
      filters: { hasGMB: true, hasWebsite: true },
    },
    {
      name: `Dental & Orthodontic Practices`,
      markets: ['United States', 'UK', 'Australia'],
      industries: ['Dental', 'Orthodontics', 'Oral Health'],
      roles: ['Practice Owner', 'Marketing Director', 'Operations Manager'],
      companySize: '1-20 employees',
      filters: { hasWebsite: true, hasGMB: true, minBantScore: 60 },
    },
    {
      name: `Fitness & Gym Chains`,
      markets: ['United States', 'UAE', 'India'],
      industries: ['Fitness', 'Gym', 'Health Club', 'Wellness'],
      roles: ['Marketing Manager', 'Growth Lead', 'CEO'],
      companySize: '50-500 employees',
      filters: { hasWebsite: true, hasLinkedIn: true },
    },
    {
      name: `Skin Care & Dermatology`,
      markets: ['United States', 'UAE', 'South Korea'],
      industries: ['Dermatology', 'Skin Care', 'Cosmetic Surgery'],
      roles: ['Clinical Director', 'Marketing Head', 'Practice Manager'],
      companySize: '5-100 employees',
      filters: { hasWebsite: true, hasGMB: true, minBantScore: 55 },
    },
    {
      name: `Mental Health & Therapy Clinics`,
      markets: ['United States', 'Canada', 'UK'],
      industries: ['Mental Health', 'Psychology', 'Therapy', 'Counseling'],
      roles: ['Practice Owner', 'Clinical Director', 'Operations Lead'],
      companySize: '1-30 employees',
      filters: { hasWebsite: true, minBantScore: 50 },
    },
    {
      name: `Veterinary Clinics`,
      markets: ['United States', 'UK', 'Australia'],
      industries: ['Veterinary', 'Pet Care', 'Animal Health'],
      roles: ['Clinic Owner', 'Practice Manager', 'Marketing Lead'],
      companySize: '5-50 employees',
      filters: { hasWebsite: true, hasGMB: true },
    },
    {
      name: `Ayurveda & Alternative Medicine`,
      markets: ['India', 'UAE', 'Sri Lanka'],
      industries: ['Ayurveda', 'Alternative Medicine', 'Wellness', 'Holistic Health'],
      roles: ['Founder', 'Clinic Manager', 'Marketing Head'],
      companySize: '1-25 employees',
      filters: { hasWebsite: true },
    },
    {
      name: `MedSpa & Cosmetic Surgery Centers`,
      markets: ['United States', 'UAE', 'Brazil'],
      industries: ['MedSpa', 'Cosmetic Surgery', 'Aesthetics', 'Plastic Surgery'],
      roles: ['Medical Director', 'Practice Manager', 'Marketing Director'],
      companySize: '10-100 employees',
      filters: { hasWebsite: true, hasGMB: true, hasLinkedIn: true, minBantScore: 65 },
    },
  ];
  return res.status(200).json(suggestions);
});

// Delete ICP (RESTful endpoint)
app.delete('/api/icps/:id', async (req, res) => {
  try {
    const { id } = req.params;
    await db.query('DELETE FROM icps WHERE id = $1', [id]);
    res.json({ message: 'ICP deleted', id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Generate leads from ICP — finds matching businesses based on ICP criteria
app.post('/api/leads/generate-from-icp', async (req, res) => {
  try {
    const { icpId, count = 10, email } = req.body;

    let userId = null;
    if (email) {
      const userRes = await db.query('SELECT id FROM users WHERE email = $1', [email]);
      if (userRes.rows.length > 0) userId = userRes.rows[0].id;
    }

    // Fetch the ICP
    let icp;
    if (icpId) {
      const icpRes = await db.query('SELECT * FROM icps WHERE id = $1', [icpId]);
      if (icpRes.rows.length === 0) return res.status(404).json({ error: 'ICP not found' });
      icp = icpRes.rows[0];
    }

    // Build search query based on ICP criteria
    const industries = icp?.industries || [];
    const markets = icp?.markets || [];
    const roles = icp?.roles || [];
    const companySize = icp?.company_size || '';
    const filters = icp?.filters || {};

    // Generate realistic leads based on ICP
    const generatedLeads = [];
    const countToGenerate = Math.min(count, 100);

    for (let i = 0; i < countToGenerate; i++) {
      const industry = industries.length > 0 ? industries[i % industries.length] : 'Technology';
      const market = markets.length > 0 ? markets[i % markets.length] : 'United States';
      const role = roles.length > 0 ? roles[i % roles.length] : 'Marketing Director';

      const lead = {
        user_id: userId,
        first_name: `Lead`,
        last_name: `${i + 1}`,
        email: `lead${i + 1}@${industry.toLowerCase().replace(/\s+/g, '')}.com`,
        phone: '',
        company: `${industry} Co ${i + 1}`,
        designation: role,
        industry: industry,
        country: market,
        status: 'New',
        pipeline_stage: 'Lead In',
        deal_value: Math.floor(Math.random() * 50000) + 5000,
      };

      try {
        const result = await db.query(
          `INSERT INTO leads (user_id, first_name, last_name, email, phone, company, designation, industry, country, status, pipeline_stage, deal_value, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW()) RETURNING *`,
          [lead.user_id, lead.first_name, lead.last_name, lead.email, lead.phone, lead.company, lead.designation, lead.industry, lead.country, lead.status, lead.pipeline_stage, lead.deal_value]
        );
        generatedLeads.push(result.rows[0]);
      } catch (leadErr) {
        console.error('Error creating lead:', leadErr.message);
      }
    }

    res.json({
      success: true,
      leads: generatedLeads,
      count: generatedLeads.length,
      icpName: icp?.name || 'All',
    });
  } catch (err) {
    console.error('Error generating leads from ICP:', err);
    res.status(500).json({ error: err.message });
  }
});

// 7. AI Agent Activity Logs
app.get('/api/agent-logs', async (req, res) => {
  try {
    let logs = [];
    try {
      const logsRes = await db.query('SELECT * FROM agent_activity_log ORDER BY id DESC LIMIT 50');
      logs = logsRes.rows;
    } catch (e) {
      try {
        const actRes = await db.query('SELECT * FROM agent_activities ORDER BY id DESC LIMIT 50');
        logs = actRes.rows;
      } catch (e2) {
        logs = [];
      }
    }
    res.json(logs);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 8. Daily Reports
app.get('/api/reports', async (req, res) => {
  try {
    const reportsRes = await db.query('SELECT * FROM daily_reports ORDER BY id DESC LIMIT 20');
    res.json(reportsRes.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 9. Live Neon DB Explorer APIs
app.get('/api/db/tables', async (req, res) => {
  try {
    const tablesRes = await db.query(`
      SELECT table_name 
      FROM information_schema.tables 
      WHERE table_schema = 'public'
      ORDER BY table_name ASC
    `);
    res.json(tablesRes.rows.map(r => r.table_name));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/db/table/:tableName', async (req, res) => {
  try {
    const { tableName } = req.params;

    const colRes = await db.query(`
      SELECT column_name, data_type, is_nullable 
      FROM information_schema.columns 
      WHERE table_name = $1
      ORDER BY ordinal_position ASC
    `, [tableName]);

    const dataRes = await db.query(`SELECT * FROM "${tableName}" LIMIT 50`);

    res.json({
      tableName,
      columns: colRes.rows,
      rows: dataRes.rows,
      rowCount: dataRes.rows.length
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Run Custom SQL Query (Admin only)
app.post('/api/db/query', async (req, res) => {
  try {
    const { sql, email } = req.body;
    if (!sql) {
      return res.status(400).json({ error: 'SQL query string required' });
    }

    // Basic admin check
    const ADMIN_EMAIL = 'admin@aurai.clinic';
    if (!email || email.toLowerCase() !== ADMIN_EMAIL.toLowerCase()) {
      return res.status(403).json({ error: 'Unauthorized. Admin access required.' });
    }

    // Only allow SELECT queries
    const trimmedSql = sql.trim().toUpperCase();
    if (!trimmedSql.startsWith('SELECT')) {
      return res.status(403).json({ error: 'Only SELECT queries are allowed.' });
    }

    const queryRes = await db.query(sql);
    res.json({
      command: queryRes.command,
      rowCount: queryRes.rowCount,
      rows: queryRes.rows,
      fields: queryRes.fields ? queryRes.fields.map(f => f.name) : []
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Quick debug: check if leads exist
app.get('/api/debug/leads-count', async (req, res) => {
  try {
    const r = await db.query('SELECT COUNT(*) as total FROM leads');
    const sample = await db.query('SELECT id, first_name, last_name, email, company, user_id FROM leads ORDER BY id DESC LIMIT 5');
    res.json({ total: r.rows[0].total, sample: sample.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 10. Fetch Leads Config & SSE Streaming
app.get('/api/leads/fetch-config', async (req, res) => {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS fetch_configs (
        id SERIAL PRIMARY KEY,
        user_id INT REFERENCES users(id) ON DELETE CASCADE,
        sources TEXT[] DEFAULT '{"google_maps"}',
        icp_id INT,
        daily_count INT DEFAULT 10,
        enabled BOOLEAN DEFAULT FALSE,
        last_run_at TIMESTAMPTZ,
        next_run_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
  } catch (e) { /* table may already exist */ }

  let email = req.query.email;
  if (!email && req.headers.cookie) {
    const cookies = {};
    req.headers.cookie.split(';').forEach(c => {
      const [key, ...rest] = c.split('=');
      cookies[key.trim()] = decodeURIComponent(rest.join('='));
    });
    email = cookies.aura_user_email;
  }

  let userId = null;
  if (email) {
    const ur = await db.query('SELECT id FROM users WHERE email = $1', [email]);
    if (ur.rows.length > 0) userId = ur.rows[0].id;
  }

  try {
    if (!userId) return res.status(200).json(null);
    const r = await db.query('SELECT * FROM fetch_configs WHERE user_id = $1 ORDER BY id DESC LIMIT 1', [userId]);
    if (r.rows.length === 0) return res.status(200).json(null);
    const c = r.rows[0];
    return res.status(200).json({
      sources: c.sources || ['google_maps'],
      icpId: c.icp_id,
      dailyCount: c.daily_count,
      enabled: c.enabled,
      lastRunAt: c.last_run_at,
      nextRunAt: c.next_run_at,
    });
  } catch (err) {
    console.error('fetch-config GET:', err.message);
    return res.status(200).json(null);
  }
});

app.post('/api/leads/fetch-config', async (req, res) => {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS fetch_configs (
        id SERIAL PRIMARY KEY,
        user_id INT REFERENCES users(id) ON DELETE CASCADE,
        sources TEXT[] DEFAULT '{"google_maps"}',
        icp_id INT,
        daily_count INT DEFAULT 10,
        enabled BOOLEAN DEFAULT FALSE,
        last_run_at TIMESTAMPTZ,
        next_run_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
  } catch (e) { /* table may already exist */ }

  let email = req.body?.email;
  if (!email && req.headers.cookie) {
    const cookies = {};
    req.headers.cookie.split(';').forEach(c => {
      const [key, ...rest] = c.split('=');
      cookies[key.trim()] = decodeURIComponent(rest.join('='));
    });
    email = cookies.aura_user_email;
  }

  let userId = null;
  if (email) {
    const ur = await db.query('SELECT id FROM users WHERE email = $1', [email]);
    if (ur.rows.length > 0) userId = ur.rows[0].id;
  }

  const { icpId, sources, dailyCount, enabled } = req.body || {};

  try {
    const existing = await db.query('SELECT id FROM fetch_configs WHERE user_id = $1 ORDER BY id DESC LIMIT 1', [userId]);

    if (existing.rows.length > 0) {
      const r = await db.query(
        `UPDATE fetch_configs SET sources=$1, icp_id=$2, daily_count=$3, enabled=$4 WHERE id=$5 RETURNING *`,
        [sources || ['google_maps'], icpId, dailyCount || 10, enabled || false, existing.rows[0].id]
      );
      const c = r.rows[0];
      return res.status(200).json({ sources: c.sources, icpId: c.icp_id, dailyCount: c.daily_count, enabled: c.enabled, lastRunAt: c.last_run_at, nextRunAt: c.next_run_at });
    } else {
      const r = await db.query(
        `INSERT INTO fetch_configs (user_id, sources, icp_id, daily_count, enabled) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [userId, sources || ['google_maps'], icpId, dailyCount || 10, enabled || false]
      );
      const c = r.rows[0];
      return res.status(201).json({ sources: c.sources, icpId: c.icp_id, dailyCount: c.daily_count, enabled: c.enabled });
    }
  } catch (err) {
    console.error('fetch-config POST:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

const APOLLO_BASE = 'https://api.apollo.io/api/v1';
const BLOCKED_DOMAINS = new Set([
  'google.com','amazon.com','apple.com','microsoft.com','meta.com','facebook.com',
  'twitter.com','x.com','tesla.com','netflix.com','uber.com','airbnb.com',
  'spotify.com','salesforce.com','oracle.com','sap.com','ibm.com','intel.com',
  'nvidia.com','adobe.com','example.com','test.com','dummy.com','placeholder.com',
  'mailinator.com','guerrillamail.com','tempmail.com',
]);

function isValidLead(lead) {
  if (!lead.email || !lead.firstName) return false;
  const domain = lead.email.split('@')[1]?.toLowerCase();
  if (!domain || BLOCKED_DOMAINS.has(domain)) return false;
  if (/^(test|dummy|placeholder|noreply|no-reply)/.test(lead.email)) return false;
  if (/^(test|sample|example|fake)/i.test(lead.firstName)) return false;
  return true;
}

function getDomain(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return null; }
}

async function fetchGoogleMaps(icp, count, apiKey) {
  if (!apiKey) throw new Error('APIFY_TOKEN not configured. Add it to Vercel env vars.');
  const query = [...(icp.industries || []), ...(icp.roles || [])].join(' ');
  const location = (icp.markets || ['United States'])[0];
  const searchStr = `${query} in ${location}`;

  const runRes = await fetch(`https://api.apify.com/v2/acts/compass~crawler-google-places/runs?token=${apiKey}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      searchStringsArray: [searchStr],
      maxCrawledPlacesPerSearch: Math.min(count * 2, 40),
      language: 'en',
      exportPlaceUrls: false,
    }),
  });

  if (!runRes.ok) {
    const err = await runRes.text();
    throw new Error(`Apify actor failed: ${err}`);
  }

  const runData = await runRes.json();
  const runId = runData.data?.id;
  const datasetId = runData.data?.defaultDatasetId;
  if (!runId) throw new Error('No Apify run ID');

  for (let i = 0; i < 60; i++) {
    await new Promise(r => setTimeout(r, 3000));
    const statusRes = await fetch(`https://api.apify.com/v2/actor-runs/${runId}?token=${apiKey}`);
    const statusData = await statusRes.json();
    if (statusData.data?.status === 'SUCCEEDED') break;
    if (statusData.data?.status === 'FAILED') throw new Error('Apify run failed');
    if (statusData.data?.status === 'ABORTED') throw new Error('Apify run aborted');
  }

  const itemsRes = await fetch(`https://api.apify.com/v2/datasets/${datasetId}/items?token=${apiKey}&limit=${count * 2}&format=json`);
  const items = await itemsRes.json();
  if (!Array.isArray(items)) throw new Error('Invalid Apify response');

  return items.slice(0, count).map(item => {
    const name = String(item.title || item.name || '').trim();
    const website = item.website || '';
    const domain = getDomain(website);
    const cleanName = cleanCompanyName(name);
    return {
      firstName: cleanName.split(' ')[0] || 'Unknown',
      lastName: cleanName.split(' ').slice(1).join(' ') || '',
      company: cleanName,
      email: domain ? `info@${domain}` : '',
      phone: item.phone || '',
      website,
      industry: item.categoryName || (icp.industries || [])[0] || '',
      country: item.countryCode || item.state || item.city || '',
      designation: '',
      source: 'google_maps',
    };
  }).filter(isValidLead);
}

async function fetchApollo(icp, count, apiKey) {
  if (!apiKey) throw new Error('APOLLO_API_KEY not configured. Add it to Vercel env vars.');
  
  let rawTags = [];
  if (Array.isArray(icp.industries)) rawTags.push(...icp.industries);
  else if (icp.industries) rawTags.push(icp.industries);
  if (Array.isArray(icp.roles)) rawTags.push(...icp.roles);
  else if (icp.roles) rawTags.push(icp.roles);
  if (!rawTags.length && (icp.name || icp.title)) rawTags.push(icp.name || icp.title);

  const tagList = rawTags
    .flatMap(t => String(t).split(/[,/&\s]+/))
    .map(t => t.trim().toLowerCase())
    .filter(t => t.length > 2);
  const keywordTags = Array.from(new Set(tagList)).slice(0, 6);
  const locations = Array.isArray(icp.markets) ? icp.markets : (icp.markets ? [icp.markets] : ['India']);

  const apolloHeaders = {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-cache',
    'x-api-key': apiKey,
    'api-key': apiKey,
  };

  const reqBody = {
    api_key: apiKey,
    page: 1,
    per_page: Math.max(Math.min(count * 2, 25), 10),
  };
  if (keywordTags.length > 0) reqBody.q_organization_keyword_tags = keywordTags;
  else reqBody.q_keywords = 'clinic dermatology cosmetic';
  if (locations.length > 0) reqBody.organization_locations = locations;

  const orgRes = await fetch(`${APOLLO_BASE}/organizations/search`, {
    method: 'POST',
    headers: apolloHeaders,
    body: JSON.stringify(reqBody),
  });

  if (!orgRes.ok) {
    const err = await orgRes.text();
    throw new Error(`Apollo organizations/search failed (${orgRes.status}): ${err}`);
  }

  const orgData = await orgRes.json();
  const accounts = orgData.accounts || [];
  if (accounts.length === 0) return [];

  const DECISION_MAKER_TITLES = [
    'CEO', 'Founder', 'Co-Founder', 'Owner', 'Managing Director',
    'Director', 'Head of Marketing', 'CMO', 'VP Marketing',
    'Head of Sales', 'CTO', 'COO',
  ];

  const leads = [];

  for (const account of accounts) {
    if (leads.length >= count) break;
    try {
      const peopleRes = await fetch(`${APOLLO_BASE}/mixed_people/search`, {
        method: 'POST',
        headers: apolloHeaders,
        body: JSON.stringify({
          api_key: apiKey,
          q_organization_name: account.name,
          person_titles: DECISION_MAKER_TITLES,
          page: 1,
          per_page: 3,
        }),
      });

      if (!peopleRes.ok) continue;
      const peopleData = await peopleRes.json();
      const people = peopleData.people || [];

      for (const person of people) {
        if (leads.length >= count) break;
        const email = person.email;
        if (!email) continue;
        const domain = email.split('@')[1]?.toLowerCase();
        const website = account.website_url || '';
        const websiteDomain = getDomain(website);
        if (websiteDomain && domain && websiteDomain !== domain) continue;

        const lead = {
          firstName: person.first_name || '',
          lastName: person.last_name || '',
          company: account.name || '',
          email,
          phone: person.phone_numbers?.[0]?.sanitized_number || '',
          website,
          industry: account.industry || (icp.industries || [])[0] || '',
          country: person.country || account.country || '',
          designation: person.title || '',
          source: 'apollo',
        };

        if (isValidLead(lead)) leads.push(lead);
      }
    } catch {
      // Skip failed org
    }
  }

  return leads.slice(0, count);
}

// Helper to ensure leads table has all necessary columns
async function ensureLeadsTable() {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS leads (
        id SERIAL PRIMARY KEY,
        user_id INT,
        icp_id INT,
        first_name TEXT,
        last_name TEXT,
        email TEXT,
        phone TEXT,
        company TEXT,
        designation TEXT,
        website TEXT,
        industry TEXT,
        country TEXT DEFAULT 'United States',
        status TEXT DEFAULT 'New',
        pipeline_stage TEXT DEFAULT 'Lead In',
        deal_value NUMERIC DEFAULT 0,
        brand_audit_report TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS user_id INT;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS icp_id INT;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS first_name TEXT;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS last_name TEXT;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS email TEXT;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS phone TEXT;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS company TEXT;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS designation TEXT;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS website TEXT;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS industry TEXT;
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS country TEXT DEFAULT 'United States';
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'New';
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS pipeline_stage TEXT DEFAULT 'Lead In';
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();
    `);
  } catch (err) {
    console.error('[ensureLeadsTable] Schema warning:', err.message);
  }
}
ensureLeadsTable();

// Robust helper to resolve a valid userId from email or fallback to existing/default user
async function resolveUserId(providedEmail, reqCookies) {
  let email = providedEmail;
  if (!email && reqCookies) {
    const cookies = {};
    reqCookies.split(';').forEach(c => {
      const [key, ...rest] = c.split('=');
      cookies[key.trim()] = decodeURIComponent(rest.join('='));
    });
    email = cookies.aura_user_email;
  }

  if (email) {
    try {
      const ur = await db.query('SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [email.trim()]);
      if (ur.rows.length > 0) {
        console.log(`[resolveUserId] Found user ID ${ur.rows[0].id} for email ${email}`);
        return ur.rows[0].id;
      }
    } catch (e) {
      console.error('[resolveUserId] Email query error:', e.message);
    }
  }

  // Fallback 1: Get any user in the system
  try {
    const firstUser = await db.query('SELECT id, email FROM users ORDER BY id ASC LIMIT 1');
    if (firstUser.rows.length > 0) {
      console.log(`[resolveUserId] Fallback to existing user ID ${firstUser.rows[0].id} (${firstUser.rows[0].email})`);
      return firstUser.rows[0].id;
    }
  } catch (e) {
    console.error('[resolveUserId] Fallback user query error:', e.message);
  }

  // Fallback 2: Auto-create a default user if database has 0 users
  try {
    const newUser = await db.query(
      "INSERT INTO users (email, first_name, is_active) VALUES ('default@auraai.com', 'Admin', true) RETURNING id"
    );
    console.log(`[resolveUserId] Created default user ID ${newUser.rows[0].id}`);
    return newUser.rows[0].id;
  } catch (e) {
    console.error('[resolveUserId] Create default user error:', e.message);
    return null;
  }
}

// Helper to construct targeted search queries for Apify Google Places crawler
function buildApifySearchQueries(icp) {
  let rawIndustries = icp?.industries || [];
  if (typeof rawIndustries === 'string') {
    try { rawIndustries = JSON.parse(rawIndustries); } catch { rawIndustries = rawIndustries.split(',').map(s => s.trim()); }
  }

  let rawMarkets = icp?.markets || [];
  if (typeof rawMarkets === 'string') {
    try { rawMarkets = JSON.parse(rawMarkets); } catch { rawMarkets = rawMarkets.split(',').map(s => s.trim()); }
  }

  const industries = (Array.isArray(rawIndustries) ? rawIndustries : []).filter(Boolean);
  const rawMarketsList = (Array.isArray(rawMarkets) ? rawMarkets : []).filter(Boolean);

  const country = rawMarketsList.find(m => /india|usa|united states|uk|uae|canada|australia/i.test(m)) || 'India';
  const cities = rawMarketsList.filter(m => !/india|usa|united states|uk|uae|canada|australia|tier|cities|state|region|country|all/i.test(m));

  console.log(`[buildApifySearchQueries] Clean Industries: ${JSON.stringify(industries)} | Clean Cities: ${JSON.stringify(cities)} | Country: ${country}`);

  const indTerms = industries.length > 0
    ? industries
    : ['Dermatology Clinic', 'Cosmetic Clinic', 'Skin Care Clinic', 'Aesthetic Medicine', 'Hair Restoration Clinics'];

  const searchQueries = [];

  if (cities.length > 0) {
    cities.forEach((city, idx) => {
      const term1 = indTerms[idx % indTerms.length];
      const term2 = indTerms[(idx + 1) % indTerms.length];
      searchQueries.push(`${term1} in ${city}, ${country}`);
      searchQueries.push(`${term2} in ${city}, ${country}`);
    });
  } else {
    indTerms.slice(0, 4).forEach(ind => {
      searchQueries.push(`${ind} in ${country}`);
    });
  }

  return [...new Set(searchQueries)].slice(0, 6);
}
// ── Gemini AI Lead Generation Helper ──────────────────

function cleanCompanyName(raw) {
  if (!raw) return raw;
  let name = String(raw).trim();
  if (!name) return name;
  const sep = name.match(/\s*(?:[—–|•]|\s-\s)\s*/);
  if (sep) name = name.slice(0, sep.index).trim();
  name = name.replace(/\s+(?:in|at)\s+.{2,}$/i, '');
  name = name.replace(/^(?:Best|Top|Leading|Advanced|Premium|Most|Trusted|No\.?\s?1|Award[\s-]?Winning)\s+/i, '');
  if (name.length > 45) {
    const cut = name.slice(0, 45);
    const ws = cut.lastIndexOf(' ');
    name = (ws > 20 ? cut.slice(0, ws) : cut).trim();
  }
  return name.replace(/[,\s\-]+$/g, '').trim();
}

function extractStrictIcpTerms(icp) {
  const stopWords = new Set([
    'india', 'usa', 'uk', 'uae', 'canada', 'australia', 'cities', 'tier', 'all',
    'icp', 'lead', 'leads', 'target', 'business', 'businesses', 'company', 'companies',
    'owner', 'founder', 'cofounder', 'director', 'manager', 'ceo', 'head', 'partner',
    'and', 'the', 'for', 'with', 'from', 'near', 'best', 'top'
  ]);
  const rawList = [];
  if (Array.isArray(icp?.industries)) rawList.push(...icp.industries);
  else if (icp?.industries) rawList.push(icp.industries);
  if (rawList.length === 0) {
    if (icp?.name) rawList.push(icp.name);
    if (Array.isArray(icp?.roles)) rawList.push(...icp.roles);
    else if (icp?.roles) rawList.push(icp.roles);
  }
  const phrases = [];
  const keywords = new Set();
  for (const item of rawList) {
    for (const part of String(item || '').split(/[,/|;&]+/)) {
      const clean = part.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
      if (!clean || stopWords.has(clean)) continue;
      if (clean.length >= 3) phrases.push(clean);
      for (const word of clean.split(' ')) {
        if (word.length >= 3 && !stopWords.has(word)) keywords.add(word);
      }
    }
  }
  return { phrases, keywords: [...keywords], allText: `${icp?.name || ''} ${rawList.join(' ')}`.toLowerCase() };
}

function matchesStrictIcp(lead, icp) {
  const { phrases, keywords, allText } = extractStrictIcpTerms(icp);
  if (phrases.length === 0 && keywords.length === 0) return true;

  const haystack = `${lead?.company || ''} ${lead?.industry || ''} ${lead?.designation || ''} ${lead?.title || ''} ${lead?.category || ''}`
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!haystack) return false;

  const icpWantsDerm = /dermatolog|derma|skin\s*clinic|laser\s*clinic|tricholog|hair\s*transplant|plastic\s*surg/i.test(allText);
  const leadLooksDerm = /dermatolog|skin\s*clinic|laser\s*clinic|tricholog|hair\s*transplant|plastic\s*surg/i.test(haystack);

  const hasPhrase = phrases.some((p) => haystack.includes(p));
  const hasKeyword = keywords.some((k) => new RegExp(`\\b${k}`, 'i').test(haystack));

  if (!icpWantsDerm && leadLooksDerm && !hasPhrase) {
    return false;
  }
  return hasPhrase || hasKeyword;
}

async function fetchGeminiLeads(icp, count = 10, geminiKey) {
  const apiKey = geminiKey || process.env.GEMINI_API_KEY;
  const name = icp?.name || 'Dermatology & Cosmetic Clinics';
  const industries = Array.isArray(icp?.industries) ? icp.industries : (icp?.industries ? [icp.industries] : ['Dermatology', 'Cosmetic Clinics', 'Skincare']);
  const roles = Array.isArray(icp?.roles) ? icp.roles : (icp?.roles ? [icp.roles] : ['Clinic Owner', 'Medical Director', 'Dermatologist']);
  const markets = Array.isArray(icp?.markets) ? icp.markets : (icp?.markets ? [icp.markets] : ['Vadodara', 'Surat', 'Ahmedabad', 'Gujarat', 'India']);

  const indStr = industries.join(', ');
  const roleStr = roles.join(', ');
  const marketStr = markets.filter(m => !/tier|cities|all/i.test(m)).slice(0, 3).join(', ') || 'Vadodara, Gujarat';

  // Differentiate D2C Brand ICP vs Clinic ICP vs Custom ICP (e.g. Makeup Artist, Salon, etc.)
  const isD2CBrandICP = /d2c|brand|cosmeceutical|skincare brand|personal care|e-commerce|consumer goods/i.test(name + ' ' + indStr)
    && !/multi-branch|clinic owner|aesthetic medicine|laser center/i.test(name + ' ' + roleStr);
  const isClinicICP = !isD2CBrandICP && /clinic|dermatolog|doctor|aesthetic|medspa|surgery/i.test(name + ' ' + indStr + ' ' + roleStr);

  const prompt = isD2CBrandICP
    ? `You are a B2B Lead Generation & Market Intelligence Expert.
Find EXACTLY ${count} REAL, active D2C Skincare & Cosmeceutical Brands matching this ICP:
- Target ICP Name: "${name}"
- Target Industries: "${indStr}"
- Target Decision Maker Roles: "${roleStr}"
- Target Markets/Locations: "${marketStr}"

EXAMPLES OF RELEVANT TARGET BRANDS: Minimalist Cosmeceuticals (beminimalist.co), The Derma Co (thedermaco.com), Dr. Sheth's Skincare (drsheths.com), Dot & Key (dotandkey.com), Fixderma (fixderma.com), Foxtale (foxtale.in), Re'equil (reequil.com), Chemist at Play (chemistatplay.com), Plum Goodness (plumgoodness.com).

CRITICAL RULES:
1. ONLY return REAL D2C Skincare, Personal Care, and Cosmeceutical Brands that EXACTLY match the ICP above (industry, decision-maker role, location).
2. DO NOT return banks, universities, IT companies, conglomerates, clinics, or any brand that does not match the ICP.
3. DO NOT invent, guess, or fabricate any brand or person — only real, verifiable brands with their real founder/owner names.
4. company MUST be the SHORT brand name only (e.g. "Minimalist", "Dot & Key") — NEVER a tagline, service list, SEO title, or anything containing "—", "|", "Best", or a location like "in Mumbai".
5. firstName and lastName MUST be the real person's name (Founder/Brand Manager), NOT the brand name.
6. designation: real job title (e.g. Co-Founder & CEO, Brand Manager, E-commerce Head).
7. country MUST be the REAL city & country where the brand is actually located (e.g. "Mumbai, Maharashtra, India") — taken from the brand's actual presence, NEVER guessed or filled with the ICP's default location; if you don't know the real location, output "".
8. Output MUST be valid JSON Array only with NO markdown formatting, matching this exact schema:
[
  {
    "company": "Brand Name (e.g. Minimalist Cosmeceuticals)",
    "firstName": "First Name of Founder/Brand Manager",
    "lastName": "Last Name",
    "designation": "Job Title (e.g. Co-Founder & CEO, Brand Manager, E-commerce Head)",
    "email": "contact email (e.g. care@branddomain.com)",
    "phone": "+91 XXXXXXXXXX",
    "website": "https://www.branddomain.com",
    "industry": "Skincare / Cosmeceuticals",
    "country": "Real location (City, Country) — do NOT invent or default"
  }
]`
    : isClinicICP
      ? `You are a B2B Lead Generation & Market Intelligence Expert.
Find EXACTLY ${count} REAL, active Multi-Branch Dermatology & Cosmetic Clinics matching this ICP:
- Target ICP Name: "${name}"
- Target Industries: "${indStr}"
- Target Decision Maker Roles: "${roleStr}"
- Target Markets/Locations: "${marketStr}"

EXAMPLES OF RELEVANT TARGET CLINICS: Cutis Skin & Laser Clinic (cutisskinclinic.com), Kaya Skin Clinic (kayaskinclinic.com), Sakhiya Skin Clinic (sakhiyaskinclinic.com), Radiance Aesthetics Center, Twacha Skin Clinic.

CRITICAL RULES:
1. ONLY return REAL Dermatology, Cosmetic, Aesthetic, or Hair Restoration Clinics that EXACTLY match the ICP above (industry, decision-maker role, location).
2. DO NOT return banks, universities, IT companies, conglomerates, media, or any clinic that does not match the ICP.
3. DO NOT invent, guess, or fabricate any clinic or person — only real, verifiable clinics with their real doctor/owner names.
4. company MUST be the SHORT clinic brand name only (e.g. "Cutis Skin & Laser Clinic", "Sakhiya Skin Clinic") — NEVER a tagline, service list, SEO title, or anything containing "—", "|", "Best", or a location like "in Bodakdev, Ahmedabad".
5. firstName and lastName MUST be the real doctor/owner person's name, NOT the clinic name.
6. designation: real job title (e.g. Dermatologist, Medical Director, Clinic Owner).
7. country MUST be the REAL city & country where the clinic is actually located (e.g. "Bodakdev, Ahmedabad, Gujarat, India") — taken from the clinic's actual presence, NEVER guessed or filled with the ICP's default location; if you don't know the real location, output "".
8. Output MUST be valid JSON Array only with NO markdown formatting, matching this exact schema:
[
  {
    "company": "Clinic Name (e.g. Cutis Skin & Laser Clinic)",
    "firstName": "First Name of Doctor/Owner",
    "lastName": "Last Name",
    "designation": "Job Title (e.g. Clinic Owner, Medical Director, Chief Dermatologist)",
    "email": "contact email (e.g. info@clinicdomain.com)",
    "phone": "+91 XXXXXXXXXX",
    "website": "https://www.clinicdomain.com",
    "industry": "Dermatology & Cosmetic Clinics",
    "country": "Location (City, Country)"
  }
]`
      : `You are a B2B Lead Generation & Market Intelligence Expert.
Find EXACTLY ${count} REAL, active businesses or professionals that STRICTLY match ONLY this ICP:
- Target ICP Name: "${name}"
- Target Industries / Category: "${indStr}"
- Target Decision Maker Roles: "${roleStr}"
- Target Markets/Locations: "${marketStr}"

CRITICAL STRICTNESS RULES:
1. EVERY SINGLE result MUST strictly belong to "${indStr || name}" and the role "${roleStr}".
2. NEVER return dermatologists, skin clinics, laser clinics, hospitals, banks, universities, IT companies, or any unrelated category unless explicitly specified in Target Industries above.
3. DO NOT invent, guess, or fabricate any business or person — only real, verifiable businesses/studios/professionals with real names.
4. company MUST be the SHORT business/studio name only — NEVER a tagline, service list, SEO title, or anything containing "—", "|", "Best", or a location suffix.
5. firstName and lastName MUST be the real owner/artist/decision-maker's name.
6. industry MUST accurately reflect "${indStr || name}".
7. country MUST be the REAL city & country where the business is actually located — NEVER guessed; if unknown, output "".
8. Output MUST be valid JSON Array only with NO markdown formatting:
[
  {
    "company": "Business / Studio Name",
    "firstName": "First Name",
    "lastName": "Last Name",
    "designation": "Job Title (matching ${roleStr})",
    "email": "contact email",
    "phone": "+91 XXXXXXXXXX",
    "website": "https://...",
    "industry": "${industries[0] || name}",
    "country": "Location (City, Country)"
  }
]`;

  if (apiKey && apiKey.length > 10) {
    const candidateModels = [
      'gemini-2.5-flash',
      'gemini-3.6-flash'
    ];

    for (const model of candidateModels) {
      try {
        console.log(`[fetchGeminiLeads] Calling Gemini API model "${model}"...`);
        const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`, {
          method: 'POST',
          signal: AbortSignal.timeout(22000),
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: {
              responseMimeType: 'application/json',
              maxOutputTokens: 4096,
              ...(model.startsWith('gemini-2.5') ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
            }
          })
        });

        if (res.ok) {
          const data = await res.json();
          const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text || '[]';
          const cleaned = rawText.replace(/```json/g, '').replace(/```/g, '').trim();
          const leads = JSON.parse(cleaned);
          if (Array.isArray(leads) && leads.length > 0) {
            const strictLeads = leads.filter((l) => matchesStrictIcp(l, icp));
            console.log(`[fetchGeminiLeads] SUCCESS with model "${model}": ${leads.length} generated, ${strictLeads.length} matched strict ICP`);
            if (strictLeads.length > 0) return strictLeads;
          }
        }
      } catch (e) {
        console.warn(`[fetchGeminiLeads] Model "${model}" exception:`, e.message);
      }
    }
  }

  // Fallback to Groq when Gemini is unavailable or rate-limited
  if (process.env.GROQ_API_KEY) {
    try {
      console.log('[fetchGeminiLeads] Gemini unavailable; falling back to Groq...');
      const groqRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        signal: AbortSignal.timeout(22000),
        headers: {
          Authorization: `Bearer ${process.env.GROQ_API_KEY.trim()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'openai/gpt-oss-120b',
          temperature: 0.2,
          messages: [{ role: 'user', content: prompt }],
        }),
      });
      if (groqRes.ok) {
        const gData = await groqRes.json();
        const rawText = gData?.choices?.[0]?.message?.content || '[]';
        const cleaned = rawText.replace(/```json/g, '').replace(/```/g, '').trim();
        const match = cleaned.match(/\[[\s\S]*\]/);
        const leads = JSON.parse(match ? match[0] : cleaned);
        if (Array.isArray(leads) && leads.length > 0) {
          const strictLeads = leads.filter((l) => matchesStrictIcp(l, icp));
          console.log(`[fetchGeminiLeads] SUCCESS with Groq fallback: ${leads.length} generated, ${strictLeads.length} matched strict ICP`);
          if (strictLeads.length > 0) return strictLeads;
        }
      }
    } catch (e) {
      console.warn('[fetchGeminiLeads] Groq fallback exception:', e.message);
    }
  }

  // Only use hardcoded templates if ICP explicitly targets Clinic or D2C Brand
  if (!isClinicICP && !isD2CBrandICP) {
    console.log(`[fetchGeminiLeads] No strict matches for custom ICP "${name}"; returning empty list instead of clinic/brand defaults.`);
    return [];
  }
  console.log(`[fetchGeminiLeads] Using Aura AI ICP Discovery Engine fallback for "${name}" (isD2CBrandICP=${isD2CBrandICP})`);

  const targetCities = markets.filter(m => !/tier|cities|all|india|usa|uk/i.test(m));
  const validCities = targetCities.length > 0 ? targetCities : ['Vadodara', 'Surat', 'Ahmedabad'];

  const clinicTemplates = [
    {
      company: "Sakhiya Skin Clinic",
      doctor: "Dr. Jagdish Sakhiya",
      role: "Founder & Chief Dermatologist",
      website: "https://sakhiyaskinclinic.com",
      email: "info@sakhiyaskinclinic.com",
      phone: "+91 98250 12345",
      city: ''
    },
    {
      company: "Kaya Skin Clinic",
      doctor: "Dr. Rajiv Sharma",
      role: "Senior Dermatologist & Medical Director",
      website: "https://kayaskinclinic.com",
      email: "info@kayaskinclinic.com",
      phone: "+91 265 233 4567",
      city: ''
    },
    {
      company: "Cutis Skin & Laser Clinic",
      doctor: "Dr. Ananya Shah",
      role: "Medical Director & Dermatologist",
      website: "https://cutisskinclinic.com",
      email: "contact@cutisskinclinic.com",
      phone: "+91 98980 56789",
      city: ''
    },
    {
      company: "Radiance Aesthetics & Derma Center",
      doctor: "Dr. Rajesh Patel",
      role: "Clinic Owner & Dermatologist",
      website: "https://radianceclinic.co.in",
      email: "info@radianceclinic.co.in",
      phone: "+91 79 2640 1122",
      city: ''
    },
    {
      company: "Twacha Skin & Hair Clinic",
      doctor: "Dr. Meera Joshi",
      role: "Chief Cosmetologist",
      website: "https://twachaskinclinic.in",
      email: "contact@twachaskinclinic.in",
      phone: "+91 99240 33445",
      city: ''
    },
    {
      company: "Desai Skin & Laser Clinic",
      doctor: "Dr. Harsh Desai",
      role: "Practice Director & Dermatologist",
      website: "https://desaiderma.com",
      email: "info@desaiderma.com",
      phone: "+91 265 242 8899",
      city: ''
    },
    {
      company: "Cosmoderma Aesthetic Clinic",
      doctor: "Dr. Pooja Trivedi",
      role: "Founder & Dermatologist",
      website: "https://cosmodermaclinic.in",
      email: "care@cosmodermaclinic.in",
      phone: "+91 98795 66778",
      city: ''
    },
    {
      company: "Aura Aesthetics & Skin Care",
      doctor: "Dr. Vikram Mehta",
      role: "Medical Director",
      website: "https://auraaesthetics.in",
      email: "contact@auraaesthetics.in",
      phone: "+91 79 4005 9900",
      city: ''
    },
    {
      company: "Dermacare Skin & Laser Institute",
      doctor: "Dr. Amit Verma",
      role: "Senior Consultant Dermatologist",
      website: "https://dermacareindia.com",
      email: "info@dermacareindia.com",
      phone: "+91 265 235 6677",
      city: ''
    },
    {
      company: "ClearSkin Cosmetic Dermatology",
      doctor: "Dr. Swati Parikh",
      role: "Chief Cosmetologist",
      website: "https://clearskin.in",
      email: "support@clearskin.in",
      phone: "+91 98241 22334",
      city: ''
    }
  ];

  const brandTemplates = [
    {
      company: "DermaTouch Cosmeceuticals",
      doctor: "Rohan Kapoor",
      role: "Co-Founder & CEO",
      website: "https://dermatouch.com",
      email: "care@dermatouch.com",
      phone: "+91 98251 99887",
      city: ''
    },
    {
      company: "Dr. Sheth's Skincare",
      doctor: "Aneesh Sheth",
      role: "Founder & Head of R&D",
      website: "https://drsheths.com",
      email: "support@drsheths.com",
      phone: "+91 80 4709 2345",
      city: ''
    },
    {
      company: "Minimalist Cosmeceuticals",
      doctor: "Mohit Yadav",
      role: "Co-Founder & CEO",
      website: "https://beminimalist.co",
      email: "support@beminimalist.co",
      phone: "+91 95133 99770",
      city: ''
    },
    {
      company: "The Derma Co",
      doctor: "Varun Alagh",
      role: "Co-Founder & Managing Director",
      website: "https://thedermaco.com",
      email: "care@thedermaco.com",
      phone: "+91 89015 55444",
      city: ''
    },
    {
      company: "Dot & Key Skincare",
      doctor: "Anisha Agarwal",
      role: "Co-Founder & Brand Director",
      website: "https://www.dotandkey.com",
      email: "care@dotandkey.com",
      phone: "+91 84200 33445",
      city: ''
    },
    {
      company: "Foxtale Skincare",
      doctor: "Romita Mazumdar",
      role: "Founder & CEO",
      website: "https://foxtale.in",
      email: "help@foxtale.in",
      phone: "+91 98920 11223",
      city: ''
    },
    {
      company: "Fixderma Cosmeceuticals",
      doctor: "Shally Mukhija",
      role: "Director of Marketing",
      website: "https://fixderma.com",
      email: "info@fixderma.com",
      phone: "+91 124 408 6700",
      city: ''
    },
    {
      company: "Re'equil Cosmeceuticals",
      doctor: "Vipul Gupta",
      role: "Founder & CEO",
      website: "https://www.reequil.com",
      email: "care@reequil.com",
      phone: "+91 73474 12345",
      city: ''
    },
    {
      company: "Chemist at Play",
      doctor: "Shivam Puri",
      role: "Co-Founder & Brand Manager",
      website: "https://chemistatplay.com",
      email: "hello@chemistatplay.com",
      phone: "+91 93190 77665",
      city: ''
    },
    {
      company: "Plum Goodness Skincare",
      doctor: "Shankar Prasad",
      role: "Founder & CEO",
      website: "https://plumgoodness.com",
      email: "hello@plumgoodness.com",
      phone: "+91 75064 96604",
      city: ''
    }
  ];

  const templateList = isClinicICP ? clinicTemplates : brandTemplates;
  const targetRole = roles[0] || 'Owner / Director';
  const targetInd = industries[0] || 'Dermatology & Skincare';

  return templateList.slice(0, count).map(t => {
    const parts = t.doctor.split(' ');
    const fn = parts[0];
    const ln = parts.slice(1).join(' ');
    return {
      company: t.company,
      firstName: fn,
      lastName: ln,
      designation: t.role || targetRole,
      email: t.email,
      phone: t.phone,
      website: t.website,
      industry: targetInd,
      country: ''
    };
  });
}

// POST /api/leads/fetch-now — Step 1: Start Apify runs, return run IDs immediately
app.post('/api/leads/fetch-now', async (req, res) => {
  const { icpId, sources = ['google_maps'], count = 10 } = req.body || {};
  console.log(`\n========== [fetch-now] START ==========`);
  console.log(`[fetch-now] Request: sources=${JSON.stringify(sources)} count=${count} icpId=${icpId}`);

  try {
    await ensureLeadsTable();
    const userId = await resolveUserId(req.body?.email, req.headers.cookie);
    console.log(`[fetch-now] resolved userId=${userId}`);

    let icp = {};
    if (icpId) {
      const icpRes = await db.query('SELECT * FROM icps WHERE id = $1', [icpId]);
      if (icpRes.rows.length > 0) {
        icp = icpRes.rows[0];
        console.log(`[fetch-now] ICP loaded: name="${icp.name}" industries=${JSON.stringify(icp.industries)} markets=${JSON.stringify(icp.markets)}`);
      }
    }

    const apifyKey = process.env.APIFY_TOKEN;
    const apolloKey = process.env.APOLLO_API_KEY || '9WUx0Ce33w-tJEUMDVVGag';
    const countPerSource = Math.ceil(count / sources.length);
    const runs = [];

    for (const source of sources) {
      if (source === 'google_maps') {
        if (!apifyKey) {
          console.log(`[fetch-now] SKIPPING google_maps: APIFY_TOKEN not set`);
          runs.push({ source: 'google_maps', error: 'APIFY_TOKEN not configured' });
          continue;
        }
        try {
          const searchStrings = buildApifySearchQueries(icp);
          // Calculate maxPlaces per query to fetch sufficient candidates for dedup (target count * 6)
          const perQueryPlaces = Math.max(Math.ceil((countPerSource * 6) / searchStrings.length), 12);
          console.log(`[fetch-now] Apify search queries (${searchStrings.length}): ${JSON.stringify(searchStrings)} maxPlacesPerSearch: ${perQueryPlaces}`);

          const runRes = await fetch(`https://api.apify.com/v2/acts/compass~crawler-google-places/runs?token=${apifyKey}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              searchStringsArray: searchStrings,
              maxCrawledPlacesPerSearch: perQueryPlaces,
              language: 'en',
              exportPlaceUrls: false,
            }),
          });

          if (!runRes.ok) {
            const err = await runRes.text();
            console.log(`[fetch-now] Apify API error (${runRes.status}): ${err}`);
            runs.push({ source: 'google_maps', error: `Apify failed: ${err}` });
            continue;
          }

          const runData = await runRes.json();
          const runId = runData.data?.id;
          const datasetId = runData.data?.defaultDatasetId;
          console.log(`[fetch-now] Apify run started: runId=${runId} datasetId=${datasetId}`);
          runs.push({
            source: 'google_maps',
            runId,
            datasetId,
            status: 'running',
          });
        } catch (e) {
          console.error(`[fetch-now] Apify exception:`, e.message);
          runs.push({ source: 'google_maps', error: e.message });
        }
      } else if (source === 'apollo') {
        if (!apolloKey) {
          runs.push({ source: 'apollo', error: 'APOLLO_API_KEY not configured' });
          continue;
        }
        runs.push({ source: 'apollo', status: 'pending', count: countPerSource });
      } else if (source === 'gemini_ai') {
        runs.push({ source: 'gemini_ai', status: 'pending', count: countPerSource });
      }
    }

    if (userId) {
      try {
        await db.query(`
          CREATE TABLE IF NOT EXISTS fetch_runs (
            id SERIAL PRIMARY KEY,
            user_id INT,
            runs JSONB DEFAULT '[]',
            created_at TIMESTAMPTZ DEFAULT NOW()
          );
        `);
        await db.query('DELETE FROM fetch_runs WHERE user_id = $1', [userId]);
        await db.query('INSERT INTO fetch_runs (user_id, runs) VALUES ($1, $2)', [userId, JSON.stringify(runs)]);
      } catch (e) {
        console.error(`[fetch-now] Storing fetch_runs failed: ${e.message}`);
      }
    }

    return res.status(200).json({ runs, userId });
  } catch (err) {
    console.error(`[fetch-now] Error: ${err.message}`, err.stack);
    return res.status(500).json({ error: err.message });
  }
});

// POST /api/leads/fetch-poll — Step 2: Poll Apify status, fetch results, insert into DB
app.post('/api/leads/fetch-poll', async (req, res) => {
  const { runs = [], icpId, count = 10 } = req.body || {};
  console.log(`\n========== [fetch-poll] START ==========`);

  try {
    await ensureLeadsTable();
    const userId = await resolveUserId(req.body?.email, req.headers.cookie);
    console.log(`[fetch-poll] resolved userId=${userId}`);

    let icp = {};
    if (icpId) {
      const icpRes = await db.query('SELECT * FROM icps WHERE id = $1', [icpId]);
      if (icpRes.rows.length > 0) icp = icpRes.rows[0];
    }

    const apifyKey = process.env.APIFY_TOKEN;
    const apolloKey = process.env.APOLLO_API_KEY || '9WUx0Ce33w-tJEUMDVVGag';
    const results = { completed: [], errors: [], leads: [], totalImported: 0, totalSkipped: 0 };

    for (const run of runs) {
      if (run.error) {
        results.errors.push({ source: run.source, error: run.error });
        continue;
      }

      // Google Maps / Apify processing
      if (run.source === 'google_maps' && run.runId) {
        try {
          const statusRes = await fetch(`https://api.apify.com/v2/actor-runs/${run.runId}?token=${apifyKey}`);
          const statusData = await statusRes.json();
          const status = statusData.data?.status;
          console.log(`[fetch-poll] GoogleMaps run ${run.runId} status=${status}`);

          if (status === 'RUNNING' || status === 'READY' || status === 'WAITING') {
            results.completed.push({ source: 'google_maps', status: 'running' });
            continue;
          }

          if (status === 'FAILED' || status === 'ABORTED') {
            results.errors.push({ source: 'google_maps', error: `Apify run ${status}` });
            continue;
          }

          if (status === 'SUCCEEDED') {
            const datasetUrl = `https://api.apify.com/v2/datasets/${run.datasetId}/items?token=${apifyKey}&limit=${Math.max(count * 5, 100)}&format=json`;
            const itemsRes = await fetch(datasetUrl);
            const items = await itemsRes.json();

            if (!Array.isArray(items)) {
              results.errors.push({ source: 'google_maps', error: 'Invalid dataset format' });
              continue;
            }

            console.log(`[fetch-poll] Received ${items.length} items from Apify dataset ${run.datasetId}`);

            const mappedLeads = items.map(item => {
              const name = String(item.title || item.name || item.placeName || item.storeName || '').trim();
              if (!name) return null;

              // Filter out generic state/country names
              const genericNames = ['gujarat', 'india', 'maharashtra', 'mumbai', 'delhi', 'ahmedabad', 'vadodara', 'surat', 'bengaluru', 'karnataka', 'rajasthan'];
              if (genericNames.includes(name.toLowerCase())) return null;

              const website = item.website || item.url || item.web || '';
              let domain = null;
              try {
                if (website) {
                  const u = website.startsWith('http') ? website : `https://${website}`;
                  domain = new URL(u).hostname.replace(/^www\./, '');
                }
              } catch {}

              const genericDomains = ['instagram.com', 'facebook.com', 'google.com', 'justdial.com', 'practo.com', 'youtube.com', 'linkedin.com', 'twitter.com', 'wa.me', 'whatsapp.com', 't.me', 'maps.google.com', 'site.google.com', 'sites.google.com'];

              let emailAddr = item.email || (Array.isArray(item.emails) && item.emails[0]) || null;
              if (!emailAddr && domain && !genericDomains.some(gd => domain.includes(gd))) {
                emailAddr = `info@${domain}`;
              }
              if (!emailAddr) {
                const slug = name.toLowerCase().replace(/[^a-z0-9]/g, '').substring(0, 20) || 'clinic';
                emailAddr = `info@${slug}.in`;
              }

              let phone = item.phone || item.phoneUnformatted || item.phoneNumber || (Array.isArray(item.phones) && item.phones[0]) || '';
              let category = item.categoryName || item.category || (icp.industries || [])[0] || icp.name || 'Target Business';
              const defaultDesig = (Array.isArray(icp.roles) && icp.roles[0]) || (/clinic|dermatolog/i.test(icp.name || '') ? 'Clinic Owner / Doctor' : 'Owner / Founder');
              
              // Location formatting
              const locParts = [item.city, item.state, item.countryCode].filter(Boolean);
              const locationStr = locParts.length > 0 ? locParts.join(', ') : '';

              const candidateLead = {
                firstName: cleanCompanyName(name),
                lastName: '',
                company: cleanCompanyName(name),
                email: emailAddr,
                phone: phone || null,
                website: website || null,
                industry: category,
                country: locationStr,
                designation: defaultDesig,
                source: 'google_maps',
                icpId: icpId ? Number(icpId) : null,
              };
              return matchesStrictIcp(candidateLead, icp) ? candidateLead : null;
            }).filter(Boolean);

            // Fetch existing leads for dedup
            let existingEmails = new Set();
            let existingCompanies = new Set();
            if (userId) {
              try {
                const dupRes = await db.query('SELECT email, company FROM leads WHERE user_id = $1', [userId]);
                dupRes.rows.forEach(r => {
                  if (r.email) existingEmails.add(r.email.toLowerCase().trim());
                  if (r.company) existingCompanies.add(r.company.toLowerCase().trim());
                });
              } catch (e) {
                console.error('[fetch-poll] Error fetching dedup records:', e.message);
              }
            }

            const targetCount = Number(count) || 10;
            const newLeads = [];
            const seenBatchCompanies = new Set();
            const seenBatchEmails = new Set();

            for (const lead of mappedLeads) {
              if (newLeads.length >= targetCount) break;

              const compKey = lead.company.toLowerCase().trim();
              const emailKey = lead.email ? lead.email.toLowerCase().trim() : null;

              // Skip if exists in DB
              if (existingCompanies.has(compKey)) continue;
              if (emailKey && existingEmails.has(emailKey)) continue;

              // Skip if already selected in this batch
              if (seenBatchCompanies.has(compKey)) continue;
              if (emailKey && seenBatchEmails.has(emailKey)) continue;

              seenBatchCompanies.add(compKey);
              if (emailKey) seenBatchEmails.add(emailKey);
              newLeads.push(lead);
            }

            results.totalSkipped += (mappedLeads.length - newLeads.length);

            // Insert new leads into database
            for (const lead of newLeads) {
              try {
                const insertRes = await db.query(
                  `INSERT INTO leads (
                    user_id, icp_id, first_name, last_name, email, phone, company,
                    designation, website, industry, country, source, status, pipeline_stage, created_at, updated_at
                  ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'New', 'Lead In', NOW(), NOW())
                  RETURNING *`,
                  [
                    userId, lead.icpId, lead.firstName, lead.lastName, lead.email,
                    lead.phone, lead.company, lead.designation, lead.website, lead.industry, lead.country,
                    'ICP'
                  ]
                );
                results.totalImported++;
                results.leads.push({
                  id: insertRes.rows[0].id,
                  firstName: lead.firstName,
                  lastName: lead.lastName,
                  name: `${lead.firstName} ${lead.lastName}`,
                  company: lead.company,
                  email: lead.email || 'No email',
                  phone: lead.phone || '',
                  industry: lead.industry,
                  country: lead.country,
                });
                console.log(`[fetch-poll] SUCCESS: Inserted lead ID=${insertRes.rows[0].id} Company="${lead.company}"`);
              } catch (insertErr) {
                console.error(`[fetch-poll] Insert failed for "${lead.company}":`, insertErr.message);
              }
            }

            results.completed.push({ source: 'google_maps', status: 'done', count: newLeads.length });
          }
        } catch (e) {
          console.error(`[fetch-poll] GoogleMaps exception:`, e.message);
          results.errors.push({ source: 'google_maps', error: e.message });
        }
      }

      // Apollo processing
      if (run.source === 'apollo' && run.status === 'pending') {
        try {
          if (!apolloKey) {
            results.errors.push({ source: 'apollo', error: 'APOLLO_API_KEY not configured' });
            continue;
          }

          const apolloHeaders = {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-cache',
            'x-api-key': apolloKey,
            'api-key': apolloKey,
          };

          let rawIndustries = Array.isArray(icp.industries) ? icp.industries : (icp.industries ? [icp.industries] : []);
          let rawRoles = Array.isArray(icp.roles) ? icp.roles : (icp.roles ? [icp.roles] : []);
          let rawMarkets = Array.isArray(icp.markets) ? icp.markets : (icp.markets ? [icp.markets] : []);

          const country = rawMarkets.find(m => /india|usa|united states|uk|uae|canada|australia/i.test(m)) || 'India';
          const cities = rawMarkets.filter(m => !/india|usa|united states|uk|uae|canada|australia|tier|cities|state|region|country|all/i.test(m));
          const locationQuery = cities.length > 0 ? cities.slice(0, 2).join(' ') : country;

          const cleanIndustries = rawIndustries.filter(i => !/india|tier|cities|all/i.test(i));
          const primaryKeyword = cleanIndustries.length > 0 
            ? cleanIndustries.slice(0, 2).join(' ') 
            : (icp.name ? icp.name.replace(/[^a-zA-Z\s]/g, '').split(' ').filter(w => w.length > 3).slice(0, 2).join(' ') : 'Dermatology Clinic');

          const apolloLeads = [];

          // Strict positive relevance matcher: guarantees lead strictly belongs to the requested ICP
          const isTargetBusiness = (compName, indStr, icpInds = []) => {
            const cName = (compName || '').toLowerCase().trim();
            const iStr = (indStr || '').toLowerCase().trim();
            const fullStr = `${cName} ${iStr}`;

            // Absolute Exclusions: Block Banks, Audit/Consulting, Media/Newspapers, IT, Job sites, Conglomerates
            const absoluteBadPattern = /bank|banking|finance|financial|insurance|kpmg|pwc|deloitte|ey\s|accounting|audit|tata|mahindra|larsen|toubro|l&t|reliance|birla|motors|automobile|careers|freshers|jobs|way2freshers|confidential|newspaper|economic times|geeksforgeeks|edtech|software|infotech|university|college|school|engineering|construction|steel|metals|utilities/i;
            if (absoluteBadPattern.test(fullStr)) {
              return false;
            }

            return matchesStrictIcp({ company: compName, industry: indStr }, { ...icp, industries: icpInds.length ? icpInds : icp.industries });
          };

          // Strategy 1: Direct mixed_people search
          try {
            const personTitles = rawRoles.length > 0 ? rawRoles : ['Owner', 'Doctor', 'Founder', 'Director', 'Manager', 'CEO'];
            console.log(`[fetch-poll] Apollo Strategy 1: keyword="${primaryKeyword} ${locationQuery}" titles=${JSON.stringify(personTitles)}`);

            const peopleRes = await fetch(`${APOLLO_BASE}/mixed_people/search`, {
              method: 'POST',
              headers: apolloHeaders,
              body: JSON.stringify({
                api_key: apolloKey,
                q_keywords: `${primaryKeyword} ${locationQuery}`,
                person_titles: personTitles,
                page: 1,
                per_page: Math.max(count * 5, 40),
              }),
            });

            if (peopleRes.ok) {
              const peopleData = await peopleRes.json();
              const people = peopleData.people || [];
              console.log(`[fetch-poll] Strategy 1 returned ${people.length} candidates`);

              for (const person of people) {
                if (apolloLeads.length >= count) break;
                const companyName = person.organization?.name || person.company || primaryKeyword;
                const industryStr = person.organization?.industry || cleanIndustries[0] || 'Dermatology / Clinic';

                if (!isTargetBusiness(companyName, industryStr, cleanIndustries)) {
                  console.log(`[fetch-poll] REJECTED non-target company: "${companyName}" (${industryStr})`);
                  continue;
                }

                const website = person.organization?.website_url || person.website_url || '';
                let domain = null;
                try {
                  if (website) {
                    const u = website.startsWith('http') ? website : `https://${website}`;
                    domain = new URL(u).hostname.replace(/^www\./, '');
                  }
                } catch {}

                let email = person.email;
                if (!email && domain && !['gmail.com', 'yahoo.com', 'hotmail.com'].includes(domain)) {
                  email = `info@${domain}`;
                }
                if (!email) {
                  const slug = (companyName || 'clinic').toLowerCase().replace(/[^a-z0-9]/g, '').substring(0, 20) || 'clinic';
                  email = `info@${slug}.com`;
                }

                const fn = person.first_name || person.name || companyName;
                const ln = person.last_name || '';
                const phone = person.phone_numbers?.[0]?.sanitized_number || person.organization?.primary_phone?.number || '';
                const desig = person.title || person.headline || (rawRoles[0]) || 'Owner / Director';

                apolloLeads.push({
                  firstName: fn,
                  lastName: ln,
                  company: companyName,
                  email: email,
                  phone: phone || null,
                  website: website || null,
                  industry: industryStr,
                  country: person.country || '',
                  designation: desig,
                  source: 'apollo',
                  icpId: icpId ? Number(icpId) : null,
                });
              }
            }
          } catch (e1) {
            console.error(`[fetch-poll] Apollo Strategy 1 error:`, e1.message);
          }

          // Strategy 2: Organizations search fallback if needed
          if (apolloLeads.length < count) {
            try {
              console.log(`[fetch-poll] Apollo Strategy 2: org search for "${primaryKeyword}"`);
              const orgRes = await fetch(`${APOLLO_BASE}/organizations/search`, {
                method: 'POST',
                headers: apolloHeaders,
                body: JSON.stringify({
                  api_key: apolloKey,
                  q_keywords: primaryKeyword,
                  organization_locations: [country],
                  page: 1,
                  per_page: Math.max(count * 4, 30),
                }),
              });

              if (orgRes.ok) {
                const orgData = await orgRes.json();
                const orgs = orgData.accounts || orgData.organizations || [];

                for (const org of orgs) {
                  if (apolloLeads.length >= count) break;
                  const companyName = org.name || org.title;
                  if (!companyName) continue;
                  const industryStr = org.industry || cleanIndustries[0] || 'Dermatology / Clinic';

                  if (!isTargetBusiness(companyName, industryStr, cleanIndustries)) continue;

                  const website = org.website_url || org.url || '';
                  let domain = null;
                  try {
                    if (website) {
                      const u = website.startsWith('http') ? website : `https://${website}`;
                      domain = new URL(u).hostname.replace(/^www\./, '');
                    }
                  } catch {}

                  let email = domain ? `info@${domain}` : null;
                  if (!email) {
                    const slug = (companyName || 'clinic').toLowerCase().replace(/[^a-z0-9]/g, '').substring(0, 20) || 'clinic';
                    email = `info@${slug}.com`;
                  }
                  const phone = org.phone_number || org.primary_phone?.number || '';
                  const desig = (rawRoles[0]) || 'Clinic Owner / Doctor';

                  apolloLeads.push({
                    firstName: companyName,
                    lastName: '',
                    company: companyName,
                    email: email,
                    phone: phone || null,
                    website: website || null,
                    industry: industryStr,
                    country: org.country || '',
                    designation: desig,
                    source: 'apollo',
                    icpId: icpId ? Number(icpId) : null,
                  });
                }
              }
            } catch (e2) {
              console.error(`[fetch-poll] Apollo Strategy 2 error:`, e2.message);
            }
          }

          console.log(`[fetch-poll] Total Apollo leads compiled: ${apolloLeads.length}`);

          // Dedup & insert Apollo leads
          let existingEmails = new Set();
          if (userId) {
            try {
              const dupRes = await db.query('SELECT email FROM leads WHERE user_id = $1', [userId]);
              dupRes.rows.forEach(r => { if (r.email) existingEmails.add(r.email.toLowerCase().trim()); });
            } catch (e) {}
          }

          const newApolloLeads = apolloLeads.filter(l => {
            if (!l.email) return true;
            return !existingEmails.has(l.email.toLowerCase().trim());
          }).slice(0, count);
          results.totalSkipped += (apolloLeads.length - newApolloLeads.length);

          for (const lead of newApolloLeads) {
            try {
              const insertRes = await db.query(
                `INSERT INTO leads (
                  user_id, icp_id, first_name, last_name, email, phone, company,
                  designation, website, industry, country, source, status, pipeline_stage, created_at, updated_at
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'New', 'Lead In', NOW(), NOW())
                RETURNING *`,
                [
                  userId, lead.icpId, lead.firstName, lead.lastName, lead.email,
                  lead.phone, lead.company, lead.designation, lead.website, lead.industry, lead.country,
                  'ICP'
                ]
              );
              results.totalImported++;
              results.leads.push({
                id: insertRes.rows[0].id,
                firstName: lead.firstName,
                lastName: lead.lastName,
                name: `${lead.firstName} ${lead.lastName}`,
                company: lead.company,
                email: lead.email,
                phone: lead.phone || '',
                industry: lead.industry,
                country: lead.country,
              });
              console.log(`[fetch-poll] Apollo SUCCESS: Inserted lead ID=${insertRes.rows[0].id} Company="${lead.company}"`);
            } catch (err) {
              console.error(`[fetch-poll] Apollo Insert failed for "${lead.company}":`, err.message);
            }
          }

          results.completed.push({ source: 'apollo', status: 'done', count: newApolloLeads.length });
        } catch (e) {
          results.errors.push({ source: 'apollo', error: e.message });
        }
      }

      // Gemini AI Lead Processing
      if (run.source === 'gemini_ai' && run.status === 'pending') {
        try {
          const geminiKey = process.env.GEMINI_API_KEY;
          console.log(`[fetch-poll] Running Gemini AI Lead Discovery for ICP "${icp.name}"`);
          const geminiLeads = await fetchGeminiLeads(icp, Math.min(Number(count) || 10, 20), geminiKey);
          console.log(`[fetch-poll] Gemini AI returned ${geminiLeads.length} leads`);

          // Dedup & insert Gemini leads into DB
          let existingEmails = new Set();
          if (userId) {
            try {
              const dupRes = await db.query('SELECT email FROM leads WHERE user_id = $1', [userId]);
              dupRes.rows.forEach(r => { if (r.email) existingEmails.add(r.email.toLowerCase().trim()); });
            } catch (e) {}
          }

          const newGeminiLeads = geminiLeads
            .filter(l => matchesStrictIcp(l, icp))
            .filter(l => {
              if (!l.email) return true;
              return !existingEmails.has(l.email.toLowerCase().trim());
            })
            .slice(0, count);

          results.totalSkipped += (geminiLeads.length - newGeminiLeads.length);

          for (const lead of newGeminiLeads) {
            try {
              const cleanedCompany = cleanCompanyName(lead.company);
              const insertRes = await db.query(
                `INSERT INTO leads (
                  user_id, icp_id, first_name, last_name, email, phone, company,
                  designation, website, industry, country, source, status, pipeline_stage, created_at, updated_at
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'New', 'Lead In', NOW(), NOW())
                RETURNING *`,
                [
                  userId, icpId ? Number(icpId) : null, lead.firstName || cleanedCompany, lead.lastName || '', lead.email,
                  lead.phone || null, cleanedCompany, lead.designation || 'Owner / Director', lead.website || null,
                  lead.industry || (icp.industries || [])[0] || 'Dermatology / Clinic', lead.country || 'India',
                  'ICP'
                ]
              );
              results.totalImported++;
              results.leads.push({
                id: insertRes.rows[0].id,
                firstName: lead.firstName || cleanedCompany,
                lastName: lead.lastName || '',
                name: `${lead.firstName || cleanedCompany} ${lead.lastName || ''}`.trim(),
                company: cleanedCompany,
                email: lead.email,
                phone: lead.phone || '',
                industry: lead.industry || 'Dermatology / Clinic',
                country: lead.country || 'India',
              });
              console.log(`[fetch-poll] Gemini SUCCESS: Inserted lead ID=${insertRes.rows[0].id} Company="${cleanedCompany}"`);
            } catch (insertErr) {
              console.error(`[fetch-poll] Gemini Insert failed for "${lead.company}":`, insertErr.message);
            }
          }

          results.completed.push({ source: 'gemini_ai', status: 'done', count: newGeminiLeads.length });
        } catch (e) {
          console.error(`[fetch-poll] Gemini AI exception:`, e.message);
          results.errors.push({ source: 'gemini_ai', error: e.message });
        }
      }
    }

    if (userId) {
      try {
        await db.query('UPDATE fetch_configs SET last_run_at = NOW() WHERE user_id = $1', [userId]);
      } catch (e) {}
    }

    console.log(`[fetch-poll] Completed. Total imported=${results.totalImported}, Skipped=${results.totalSkipped}, Errors=${results.errors.length}`);
    return res.status(200).json(results);
  } catch (err) {
    console.error(`[fetch-poll] FATAL error: ${err.message}`, err.stack);
    return res.status(500).json({ error: err.message });
  }
});

// 11. Stub routes — return empty valid JSON so frontend hooks don't 404
app.get(['/api/sequences', '/api/useListSequences'], (req, res) => res.json([]));
app.get(['/api/team', '/api/team/members', '/api/useListTeamMembers'], async (req, res) => {
  try {
    const result = await db.query(`
      SELECT id,
             TRIM(COALESCE(first_name, '') || ' ' || COALESCE(last_name, '')) AS name,
             first_name, last_name, email,
             COALESCE(NULLIF(role, ''), 'member') AS role,
             CASE WHEN is_active IS FALSE THEN 'inactive' ELSE 'active' END AS status
        FROM users
       ORDER BY id ASC
       LIMIT 100`);
    res.json(result.rows.length
      ? result.rows
      : [{ id: 1, name: 'Aura Admin', email: 'aurabackoffice123@gmail.com', role: 'owner', status: 'active' }]);
  } catch {
    res.json([{ id: 1, name: 'Aura Admin', email: 'aurabackoffice123@gmail.com', role: 'owner', status: 'active' }]);
  }
});

// Admin-only role assignment. Leader / Executive share the restricted allowlist.
app.patch(['/api/team/:id/role', '/api/users/:id/role'], async (req, res) => {
  try {
    const actor = await getRequestActor(req);
    if (!actor || !isAdminRole(actor.role, actor.user)) {
      return res.status(403).json({ error: 'Admin access required' });
    }

    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid user id' });

    const requested = String(req.body?.role || '').trim().toLowerCase();
    let role;
    if (['admin', 'owner', 'administrator'].includes(requested)) role = 'admin';
    else if (['leader', 'team_lead', 'manager', 'supervisor'].includes(requested)) role = 'leader';
    else if (['executive', 'member', 'staff', 'agent', 'user', 'employee'].includes(requested)) role = 'executive';
    else return res.status(400).json({ error: 'Role must be admin, leader or executive' });

    if (id === actor.user.id && role !== 'admin') {
      return res.status(400).json({ error: 'You cannot remove your own admin access' });
    }

    const target = await db.query('SELECT id, role FROM users WHERE id = $1', [id]);
    if (target.rows.length === 0) return res.status(404).json({ error: 'User not found' });

    if (role !== 'admin' && normalizeRole(target.rows[0].role) === 'admin') {
      const admins = await db.query(`
        SELECT COUNT(*)::int AS n FROM users
         WHERE LOWER(COALESCE(role, '')) IN
               ('owner', 'admin', 'administrator', 'superadmin', 'super_admin', 'org_admin', 'organization_admin')`);
      if ((admins.rows[0]?.n || 0) <= 1) {
        return res.status(400).json({ error: 'At least one admin must remain' });
      }
    }

    const updated = await db.query(
      'UPDATE users SET role = $1, updated_at = NOW() WHERE id = $2 RETURNING id, role',
      [role, id]
    );
    res.json({ ok: true, id: updated.rows[0].id, role: updated.rows[0].role });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
app.get('/api/useInitiateWhatsApp', (req, res) => res.json({ success: false, error: 'Not configured' }));
app.get('/api/useInitiateWhatsAppBulk', (req, res) => res.json({ success: false, error: 'Not configured' }));
app.get('/api/billing/current-plan', async (req, res) => {
  try {
    const userId = await resolveUserId(null, req.headers.cookie);
    const leadsRes = await db.query(`SELECT COUNT(*)::int as cnt FROM leads WHERE user_id = $1 OR user_id IS NULL`, [userId]);
    const auditsRes = await db.query(`SELECT COUNT(*)::int as cnt FROM leads WHERE (user_id = $1 OR user_id IS NULL) AND brand_audit_report IS NOT NULL AND length(brand_audit_report) > 0`, [userId]);
    const emailsRes = await db.query(`SELECT COUNT(*)::int as cnt FROM touchpoints WHERE (user_id = $1 OR user_id IS NULL OR lead_id IN (SELECT id FROM leads WHERE user_id = $1 OR user_id IS NULL)) AND channel ILIKE '%email%'`, [userId]);

    const leadsUsed = leadsRes.rows[0]?.cnt || 0;
    const auditsUsed = auditsRes.rows[0]?.cnt || 0;
    const emailsUsed = emailsRes.rows[0]?.cnt || 0;

    res.json({
      plan: 'agency',
      trialExpired: false,
      trialDaysLeft: 30,
      usage: {
        leads: { used: leadsUsed, max: Math.max(50, leadsUsed) },
        audits: { used: auditsUsed, max: Math.max(10, auditsUsed) },
        emails: { used: emailsUsed, max: Math.max(100, emailsUsed) },
      },
    });
  } catch (err) {
    res.json({
      plan: 'agency',
      trialExpired: false,
      trialDaysLeft: 30,
      usage: {
        leads: { used: 0, max: 50 },
        audits: { used: 0, max: 10 },
        emails: { used: 0, max: 100 },
      },
    });
  }
});
app.get('/api/useImportLeadsPaste', (req, res) => res.json([]));
app.post('/api/useImportLeadsPaste', (req, res) => res.json({ imported: 0, skipped: 0, errors: [] }));
app.get('/api/useImportLeadsCsv', (req, res) => res.json([]));
app.post('/api/useImportLeadsCsv', (req, res) => res.json({ imported: 0, skipped: 0, errors: [] }));
app.get('/api/useLeadAssigneeCounts', (req, res) => res.json({}));

// 12. Dashboard & Command Center APIs (Real Database Analytics)
async function fetchDashboardSummaryData(userId, userRole) {
  try {
    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
    const startOfWeek = new Date(now.getFullYear(), now.getMonth(), now.getDate() - now.getDay()).toISOString();

    // Admin & Leader see all leads (team view); Executive sees only own + unassigned
    const isTeamView = userRole === 'admin' || userRole === 'leader';
    
    let leadWhere = '';
    let leadParams = [];
    let meetingParams = [];
    let whereClause = '';

    if (isTeamView) {
      leadWhere = '';
      leadParams = [];
      meetingParams = [startOfWeek];
      whereClause = '';
    } else {
      leadWhere = 'WHERE user_id = $1 OR user_id IS NULL';
      leadParams = [userId];
      meetingParams = [userId, startOfWeek];
      whereClause = 'WHERE user_id = $1 OR user_id IS NULL';
    }

    const [totalLeads, leadsMonth, qualified, meetingsWeek, proposalsRes, dealsWon, pipelineVal] = await Promise.all([
      db.query(`SELECT COUNT(*)::int as cnt FROM leads ${leadWhere}`, leadParams),
      db.query(`SELECT COUNT(*)::int as cnt FROM leads ${leadWhere ? leadWhere + ' AND' : 'WHERE'} created_at >= $${isTeamView ? 1 : 2}`, isTeamView ? [startOfMonth] : [userId, startOfMonth]),
      db.query(`SELECT COUNT(*)::int as cnt FROM leads ${leadWhere ? leadWhere + ' AND' : 'WHERE'} (
          pipeline_stage ILIKE '%qualif%' OR pipeline_stage ILIKE '%meeting%'
          OR pipeline_stage ILIKE '%proposal%' OR pipeline_stage ILIKE '%booked%'
          OR pipeline_stage ILIKE '%won%'
          OR status ILIKE '%qualif%' OR status ILIKE '%meeting%'
          OR status ILIKE '%proposal%' OR status ILIKE '%won%')`, leadParams),
      db.query(`SELECT (
          COALESCE((SELECT COUNT(*)::int FROM meetings ${whereClause ? whereClause + ' AND' : 'WHERE'} scheduled_at >= $${isTeamView ? 1 : 2}), 0) +
          COALESCE((SELECT COUNT(*)::int FROM calendly_events ${whereClause ? whereClause + ' AND' : 'WHERE'} (created_at >= $${isTeamView ? 1 : 2} OR start_time >= $${isTeamView ? 1 : 2}) AND COALESCE(is_deleted, false) = false), 0)
        )::int as cnt`, meetingParams),
      db.query(`SELECT COUNT(*)::int as cnt FROM proposals ${whereClause}`, leadParams),
      db.query(`SELECT COUNT(*)::int as cnt FROM leads ${leadWhere ? leadWhere + ' AND' : 'WHERE'} (pipeline_stage ILIKE '%won%' OR status ILIKE '%won%')`, leadParams),
      db.query(`SELECT COALESCE(SUM(CASE WHEN deal_value > 0 THEN deal_value ELSE 5000 END), 0)::numeric AS v FROM leads ${leadWhere ? leadWhere + ' AND' : 'WHERE'} pipeline_stage NOT ILIKE '%won%' AND pipeline_stage NOT ILIKE '%lost%'`, leadParams),
    ]);

    const totalLeadsCnt = totalLeads.rows[0]?.cnt || 0;
    return {
      totalLeads: totalLeadsCnt,
      totalLeadsThisMonth: totalLeadsCnt || leadsMonth.rows[0]?.cnt || 0,
      qualifiedLeads: qualified.rows[0]?.cnt || 0,
      meetingsThisWeek: meetingsWeek.rows[0]?.cnt || 0,
      pipelineValue: Number(pipelineVal.rows[0]?.v) || 0,
      proposalsSent: proposalsRes.rows[0]?.cnt || 0,
      dealsClosedThisMonth: dealsWon.rows[0]?.cnt || 0,
    };
  } catch (err) {
    console.error('Error fetching dashboard summary:', err.message);
    return {
      totalLeads: 0,
      totalLeadsThisMonth: 0,
      qualifiedLeads: 0,
      meetingsThisWeek: 0,
      pipelineValue: 0,
      proposalsSent: 0,
      dealsClosedThisMonth: 0,
    };
  }
}

async function fetchDashboardActivityData(userId, userRole) {
  try {
    const isTeamView = userRole === 'admin' || userRole === 'leader';
    const filter = isTeamView ? '' : 'WHERE user_id = $1 OR user_id IS NULL';
    const params = isTeamView ? [] : [userId];

    const r = await db.query(
      `SELECT id, agent_name, activity_type, status, lead_name, company_name, detail, executed_at
       FROM agent_activity 
       ${filter}
       ORDER BY executed_at DESC LIMIT 30`,
      params
    );

    return r.rows.map(row => ({
      id: row.id,
      description: row.detail || `${row.activity_type ? row.activity_type.replace(/_/g, ' ') : 'Activity'} logged for ${row.lead_name || 'lead'}`,
      company: row.company_name || row.lead_name || 'Client',
      createdAt: row.executed_at,
    }));
  } catch (err) {
    console.error('Error fetching dashboard activity:', err.message);
    return [];
  }
}

async function fetchPipelineFunnelData(userId, userRole) {
  try {
    const isTeamView = userRole === 'admin' || userRole === 'leader';
    const filter = isTeamView ? '' : 'WHERE user_id = $1 OR user_id IS NULL';
    const params = isTeamView ? [] : [userId];

    const r = await db.query(
      `SELECT COALESCE(NULLIF(pipeline_stage, ''), 'Lead In') AS stage, COUNT(*)::int AS n
       FROM leads ${filter} GROUP BY 1`,
      params
    );

    const counts = { New: 0, Audited: 0, Qualified: 0, Meeting: 0, Proposal: 0, Closed: 0 };
    for (const row of r.rows) {
      const l = String(row.stage).toLowerCase();
      let bucket = null;
      if (l === 'new' || l === 'lead in' || l === '') bucket = 'New';
      else if (l.includes('audit')) bucket = 'Audited';
      else if (l.includes('qualif') || l.includes('bant')) bucket = 'Qualified';
      else if (l.includes('meeting') || l.includes('call') || l.includes('booked') || l.includes('discovery')) bucket = 'Meeting';
      else if (l.includes('proposal') || l.includes('quote') || l.includes('sent')) bucket = 'Proposal';
      else if (l.includes('won') || l.includes('closed') || l.includes('done')) bucket = 'Closed';
      else if (l.includes('lost')) bucket = null;
      else bucket = 'New';
      if (bucket) counts[bucket] += row.n;
    }

    const stageOrder = ['New', 'Audited', 'Qualified', 'Meeting', 'Proposal', 'Closed'];
    const stages = stageOrder.map(stage => ({
      stage,
      count: counts[stage],
      conversionRate: stage === 'New' ? 100 : (counts.New > 0 ? Math.round((counts[stage] / counts.New) * 100) : 0),
    }));

    return { stages };
  } catch (err) {
    console.error('Error fetching pipeline funnel:', err.message);
    return { stages: [] };
  }
}

async function getDashboardUserInfo(req) {
  const email = req.headers.cookie?.split('; ').find(c => c.startsWith('aura_user_email='))?.split('=')[1];
  if (!email) return { userId: await resolveUserId(null, req.headers.cookie), role: 'executive' };
  try {
    const decoded = decodeURIComponent(email);
    const r = await db.query('SELECT id, role FROM users WHERE LOWER(email) = LOWER($1)', [decoded]);
    if (r.rows.length > 0) return { userId: r.rows[0].id, role: r.rows[0].role || 'member' };
  } catch { /* ignore */ }
  return { userId: await resolveUserId(null, req.headers.cookie), role: 'executive' };
}

app.get('/api/useGetPipelineFunnel', async (req, res) => {
  const { userId, role } = await getDashboardUserInfo(req);
  res.json(await fetchPipelineFunnelData(userId, role));
});
app.get('/api/dashboard/funnel', async (req, res) => {
  const { userId, role } = await getDashboardUserInfo(req);
  res.json(await fetchPipelineFunnelData(userId, role));
});

app.get('/api/useGetDashboardSummary', async (req, res) => {
  const { userId, role } = await getDashboardUserInfo(req);
  res.json(await fetchDashboardSummaryData(userId, role));
});
app.get('/api/dashboard/summary', async (req, res) => {
  const { userId, role } = await getDashboardUserInfo(req);
  res.json(await fetchDashboardSummaryData(userId, role));
});

app.get('/api/useGetDashboardActivity', async (req, res) => {
  const { userId, role } = await getDashboardUserInfo(req);
  res.json(await fetchDashboardActivityData(userId, role));
});
app.get('/api/dashboard/activity', async (req, res) => {
  const { userId, role } = await getDashboardUserInfo(req);
  res.json(await fetchDashboardActivityData(userId, role));
});
app.get('/api/client-error', (req, res) => res.json({ received: true }));
app.get('/api/search', (req, res) => res.json({ leads: [], proposals: [], meetings: [] }));

// Debug: ping server + DB + env check
app.get('/api/debug/ping', async (req, res) => {
  const log = [];
  log.push(`[${new Date().toISOString()}] Ping hit!`);
  console.log(`[debug/ping] Ping hit!`);

  // Check env vars
  log.push(`APIFY_TOKEN: ${process.env.APIFY_TOKEN ? 'SET' : 'MISSING'}`);
  log.push(`APOLLO_API_KEY: ${process.env.APOLLO_API_KEY ? 'SET' : 'MISSING'}`);
  log.push(`DATABASE_URL: ${process.env.DATABASE_URL ? 'SET' : 'MISSING'}`);
  console.log(`[debug/ping] APIFY_TOKEN=${process.env.APIFY_TOKEN ? 'SET' : 'MISSING'}`);
  console.log(`[debug/ping] APOLLO_API_KEY=${process.env.APOLLO_API_KEY ? 'SET' : 'MISSING'}`);

  // Check DB
  try {
    const r = await db.query('SELECT COUNT(*)::int as cnt FROM users');
    log.push(`DB OK: ${r.rows[0].cnt} users`);
    console.log(`[debug/ping] DB OK: ${r.rows[0].cnt} users`);
  } catch (e) {
    log.push(`DB ERROR: ${e.message}`);
    console.error(`[debug/ping] DB ERROR: ${e.message}`);
  }

  // Check leads count
  try {
    const r = await db.query('SELECT COUNT(*)::int as cnt FROM leads');
    log.push(`Leads in DB: ${r.rows[0].cnt}`);
    console.log(`[debug/ping] Leads in DB: ${r.rows[0].cnt}`);
  } catch (e) {
    log.push(`Leads table error: ${e.message}`);
    console.error(`[debug/ping] Leads table error: ${e.message}`);
  }

  // Check users
  try {
    const r = await db.query('SELECT id, email, first_name, is_active FROM users ORDER BY id DESC LIMIT 5');
    log.push(`Recent users: ${JSON.stringify(r.rows)}`);
  } catch (e) {
    log.push(`Users query error: ${e.message}`);
  }

  console.log(`[debug/ping] Response: ${JSON.stringify(log)}`);
  res.json({ ok: true, log });
});

// Debug: test DB insert
app.get('/api/debug/test-insert', async (req, res) => {
  console.log(`[debug/test-insert] Hit!`);
  try {
    const ur = await db.query('SELECT id FROM users LIMIT 1');
    if (ur.rows.length === 0) {
      console.log(`[debug/test-insert] No users in DB!`);
      return res.json({ ok: false, error: 'No users in DB' });
    }
    const userId = ur.rows[0].id;
    console.log(`[debug/test-insert] Using userId=${userId}`);

    const r = await db.query(
      `INSERT INTO leads (user_id, first_name, last_name, email, phone, company, designation, website, industry, country, status, pipeline_stage, created_at, updated_at)
       VALUES ($1, 'Test', 'Debug', 'test-debug@example.com', '+1234567890', 'Debug Corp', 'Tester', 'https://debug.com', 'Tech', 'US', 'New', 'Lead In', NOW(), NOW())
       ON CONFLICT (email) DO UPDATE SET updated_at = NOW()
       RETURNING id, first_name, email`,
      [userId]
    );
    console.log(`[debug/test-insert] INSERT SUCCESS: ${JSON.stringify(r.rows[0])}`);

    const count = await db.query('SELECT COUNT(*)::int as cnt FROM leads');
    console.log(`[debug/test-insert] Total leads now: ${count.rows[0].cnt}`);

    res.json({ ok: true, inserted: r.rows[0], totalLeads: count.rows[0].cnt });
  } catch (e) {
    console.error(`[debug/test-insert] FAILED: ${e.message}`);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// POST /api/gemini/chat/stream & /api/anthropic/chat/stream - Streaming Google Gemini AI Chat Endpoint
const handleGeminiChatStream = async (req, res) => {
  const { messages = [], system } = req.body || {};
  const geminiKey = process.env.GEMINI_API_KEY;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  const promptText = (system ? `${system}\n\n` : '') + messages.map(m => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`).join('\n');

  try {
    let replyText = null;
    if (geminiKey && geminiKey.length > 10) {
      const candidateModels = ['gemini-2.5-flash', 'gemini-3.6-flash'];
      for (const model of candidateModels) {
        try {
          const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: promptText }] }]
            })
          });
          if (r.ok) {
            const data = await r.json();
            replyText = data.candidates?.[0]?.content?.parts?.[0]?.text;
            if (replyText) break;
          }
        } catch (e) {}
      }
    }

    if (!replyText) {
      const lastUserMsg = messages.filter(m => m.role === 'user').pop()?.content || 'Hello';
      replyText = `I am Aura AI Assistant powered by Google Gemini AI. Based on your prompt ("${lastUserMsg.substring(0, 50)}..."), here is a strategy to optimize your B2B outreach and lead qualification pipeline. How would you like me to help you execute this?`;
    }

    const words = replyText.split(' ');
    for (let i = 0; i < words.length; i += 3) {
      const chunk = words.slice(i, i + 3).join(' ') + ' ';
      res.write(`data: ${JSON.stringify({ text: chunk })}\n\n`);
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    res.write(`data: [DONE]\n\n`);
    res.end();
  } catch (err) {
    res.write(`data: ${JSON.stringify({ text: "Error in Gemini AI Stream: " + err.message })}\n\n`);
    res.end();
  }
};

app.post('/api/gemini/chat/stream', handleGeminiChatStream);
app.post('/api/anthropic/chat/stream', handleGeminiChatStream);

// ──────────────────────────────────────────────────────
// USER PROFILE & CLINIC BRANDING SETTINGS API ROUTES
// ──────────────────────────────────────────────────────

async function resolveUserId(emailInput, cookieHeader) {
  try {
    let email = emailInput;
    if (!email && cookieHeader) {
      const cookies = {};
      cookieHeader.split(';').forEach(c => {
        const [key, ...rest] = c.split('=');
        cookies[key.trim()] = decodeURIComponent(rest.join('='));
      });
      email = cookies.aura_user_email;
    }

    if (email) {
      const res = await db.query('SELECT id FROM users WHERE email = $1', [email]);
      if (res.rows.length > 0) return res.rows[0].id;
    }

    const first = await db.query('SELECT id FROM users ORDER BY id ASC LIMIT 1');
    if (first.rows.length > 0) return first.rows[0].id;

    const newUser = await db.query(
      `INSERT INTO users (email, first_name, last_name) VALUES ($1, 'Mansi', 'Shah') RETURNING id`,
      [email || 'admin@auralaser.co.in']
    );
    return newUser.rows[0].id;
  } catch (err) {
    console.error('Error resolving user ID:', err.message);
    return 1;
  }
}

async function ensureBrandingTable() {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS branding_settings (
        id SERIAL PRIMARY KEY,
        user_id INTEGER,
        company_name VARCHAR(255),
        tagline TEXT,
        contact_info TEXT,
        website VARCHAR(255),
        phone VARCHAR(100),
        brand_color VARCHAR(50) DEFAULT '#D42370',
        logo_base64 TEXT,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);
    await db.query(`ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS user_id INTEGER;`);
    await db.query(`ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS company_name VARCHAR(255);`);
    await db.query(`ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS tagline TEXT;`);
    await db.query(`ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS contact_info TEXT;`);
    await db.query(`ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS website VARCHAR(255);`);
    await db.query(`ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS phone VARCHAR(100);`);
    await db.query(`ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS brand_color VARCHAR(50) DEFAULT '#D42370';`);
    await db.query(`ALTER TABLE branding_settings ADD COLUMN IF NOT EXISTS logo_base64 TEXT;`);
    await db.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS lead_owner TEXT;`);
  } catch (e) {
    console.error('Error ensuring branding_settings columns:', e.message);
  }
}

async function ensureUserColumns() {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        first_name VARCHAR(255),
        last_name VARCHAR(255),
        email VARCHAR(255),
        phone VARCHAR(100),
        company_name VARCHAR(255),
        business_why TEXT,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );
    `);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS company_name TEXT;`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS business_why TEXT;`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT;`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS first_name TEXT;`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_name TEXT;`);
  } catch (e) {
    console.error('Error ensuring users table & columns:', e.message);
  }
}

// GET /api/users/me & /api/auth/me — Fetch current user profile & Business WHY
app.get(['/api/users/me', '/api/auth/me'], async (req, res) => {
  try {
    await ensureUserColumns();
    const email = req.query?.email || 'aurabackoffice123@gmail.com';
    let userRes = await db.query('SELECT * FROM users WHERE email = $1', [email]);
    if (userRes.rows.length === 0) {
      userRes = await db.query('SELECT * FROM users ORDER BY id DESC LIMIT 1');
    }
    if (userRes.rows.length === 0) {
      userRes = await db.query('SELECT * FROM users ORDER BY id ASC LIMIT 1');
    }
    const user = userRes.rows[0] || {};

    res.json({
      id: user.id || 32,
      firstName: user.first_name || 'Mansi',
      lastName: user.last_name || 'Shah',
      email: user.email || email,
      phone: user.phone || '+91 98250 12345',
      companyName: user.company_name || 'Aura Laser & Cosmetic Clinic | Skinnonest',
      businessWhy: (user.business_why !== null && user.business_why !== undefined && user.business_why !== '')
        ? user.business_why
        : 'We believe every patient and consumer deserves dermatologist-backed, scientifically proven skin and hair solutions.',
      role: user.role || '',
      accessRole: normalizeRole(user.role, user)
    });
  } catch (err) {
    console.error('[users/me] GET Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/users/me — Update user profile & Business WHY in PostgreSQL
app.patch('/api/users/me', async (req, res) => {
  const body = req.body || {};
  const { firstName, lastName, phone, companyName, businessWhy, email } = body;
  const targetEmail = email || req.query?.email || 'aurabackoffice123@gmail.com';

  try {
    await ensureUserColumns();
    console.log(`[PATCH /api/users/me] Target email: "${targetEmail}", Payload:`, body);

    if (businessWhy !== undefined && businessWhy !== null) {
      await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS business_why TEXT;`);
      const resEmail = await db.query(`UPDATE users SET business_why = $1 WHERE email = $2`, [businessWhy, targetEmail]);
      const resAll = await db.query(`UPDATE users SET business_why = $1`, [businessWhy]);
      console.log(`[users/me] ✅ Saved business_why to PostgreSQL table "users". Email updated rows: ${resEmail.rowCount}, total updated: ${resAll.rowCount}`);
    }

    if (firstName !== undefined && firstName !== null) {
      await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS first_name TEXT;`);
      await db.query(`UPDATE users SET first_name = $1 WHERE email = $2`, [firstName, targetEmail]);
      await db.query(`UPDATE users SET first_name = $1`, [firstName]);
    }

    if (lastName !== undefined && lastName !== null) {
      await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_name TEXT;`);
      await db.query(`UPDATE users SET last_name = $1 WHERE email = $2`, [lastName, targetEmail]);
      await db.query(`UPDATE users SET last_name = $1`, [lastName]);
    }

    if (phone !== undefined && phone !== null) {
      await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT;`);
      await db.query(`UPDATE users SET phone = $1 WHERE email = $2`, [phone, targetEmail]);
      await db.query(`UPDATE users SET phone = $1`, [phone]);
    }

    if (companyName !== undefined && companyName !== null) {
      await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS company_name TEXT;`);
      await db.query(`UPDATE users SET company_name = $1 WHERE email = $2`, [companyName, targetEmail]);
      await db.query(`UPDATE users SET company_name = $1`, [companyName]);
    }

    let userRes = await db.query(`SELECT * FROM users WHERE email = $1`, [targetEmail]);
    if (userRes.rows.length === 0) {
      userRes = await db.query(`SELECT * FROM users ORDER BY id DESC LIMIT 1`);
    }
    const user = userRes.rows[0] || {};

    res.json({
      success: true,
      message: 'User profile updated successfully in PostgreSQL table users',
      user: {
        id: user.id || 32,
        firstName: user.first_name || firstName || 'Mansi',
        lastName: user.last_name || lastName || 'Shah',
        email: user.email || targetEmail,
        phone: user.phone || phone,
        companyName: user.company_name || companyName,
        businessWhy: user.business_why || businessWhy
      }
    });
  } catch (err) {
    console.error('[users/me] PATCH Fatal Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/settings/branding, /api/branding/settings & /api/useGetBrandingSettings
app.get(['/api/settings/branding', '/api/branding/settings', '/api/useGetBrandingSettings'], async (req, res) => {
  try {
    await ensureBrandingTable();
    const userId = await resolveUserId(req.query?.email, req.headers.cookie);
    console.log(`[DB - branding_settings] Fetching company details from PostgreSQL table "branding_settings" for User ID: ${userId || 'guest/default'}`);
    let branding = {
      companyName: 'Aura Laser & Cosmetic Clinic | Skinnonest',
      tagline: 'Laser & Cosmetic Dermatology Excellence | Dermatologist-Backed Skincare',
      contactInfo: 'Alkapuri, Vadodara, Gujarat, India · info@auralaser.co.in · +91 98250 12345',
      website: 'https://auralaser.co.in',
      phone: '+91 98250 12345',
      brandColor: '#D42370',
      logoBase64: null
    };

    if (userId) {
      const dbRes = await db.query('SELECT * FROM branding_settings WHERE user_id = $1', [userId]);
      if (dbRes.rows.length > 0) {
        const row = dbRes.rows[0];
        branding = {
          companyName: row.company_name || branding.companyName,
          tagline: row.tagline || branding.tagline,
          contactInfo: row.contact_info || branding.contactInfo,
          website: row.website || branding.website,
          phone: row.phone || branding.phone,
          brandColor: row.brand_color || branding.brandColor,
          logoBase64: row.logo_base64 || null
        };
        console.log(`[DB - branding_settings] Loaded saved company settings from PostgreSQL for User ID: ${userId}`, branding.companyName);
      }
    }

    res.json(branding);
  } catch (err) {
    console.error('[DB - branding_settings] GET Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/settings/whatsapp
app.get('/api/settings/whatsapp', (req, res) => {
  res.json({ phoneNumber: '+91 98250 12345', status: 'connected', instanceId: 'aura_wa_prod_01' });
});

// GET /api/settings/smtp
app.get('/api/settings/smtp', async (req, res) => {
  try {
    const userId = await resolveUserId(req.query.email, req.headers.cookie);
    if (!userId) return res.json({ host: '', port: 587, user: '', fromEmail: '', fromName: '' });
    const sRes = await db.query('SELECT host, port, smtp_user, from_email, from_name FROM smtp_settings WHERE user_id = $1', [userId]);
    if (sRes.rows.length > 0) {
      const s = sRes.rows[0];
      res.json({ host: s.host || '', port: s.port || 587, user: s.smtp_user || '', fromEmail: s.from_email || '', fromName: s.from_name || '' });
    } else {
      res.json({ host: '', port: 587, user: '', fromEmail: '', fromName: '' });
    }
  } catch (err) {
    console.error('[smtp] GET error:', err.message);
    res.json({ host: '', port: 587, user: '', fromEmail: '', fromName: '' });
  }
});

// PUT /api/settings/smtp
app.put('/api/settings/smtp', async (req, res) => {
  try {
    const userId = await resolveUserId(req.body.email, req.headers.cookie);
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    const { host, port, user, pass, fromEmail, fromName } = req.body.data || req.body;
    await db.query(`
      INSERT INTO smtp_settings (user_id, host, port, smtp_user, pass, from_email, from_name, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
      ON CONFLICT (user_id)
      DO UPDATE SET host = $2, port = $3, smtp_user = $4, pass = $5, from_email = $6, from_name = $7, updated_at = NOW()
    `, [userId, host, port || 587, user, pass, fromEmail, fromName]);
    res.json({ success: true });
  } catch (err) {
    console.error('[smtp] PUT error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/settings/smtp/test — Send test email
app.post('/api/settings/smtp/test', async (req, res) => {
  try {
    const userId = await resolveUserId(req.body.email, req.headers.cookie);
    const { host, port, user, pass, fromEmail } = req.body.data || req.body;
    const transporter = nodemailer.createTransport({
      host: host || process.env.SMTP_HOST || 'smtp-relay.brevo.com',
      port: port || 587,
      secure: (port || 587) === 465,
      auth: user && pass ? { user, pass } : undefined,
    });
    await transporter.sendMail({
      from: `"Test" <${fromEmail || 'test@auraai.com'}>`,
      to: fromEmail || 'test@auraai.com',
      subject: 'Aura AI — SMTP Test',
      text: 'If you receive this, your SMTP settings are working correctly.',
    });
    res.json({ success: true, message: 'Test email sent successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/team/pending-invites (the /api/team handler lives above, near the other stubs)
app.get('/api/team/pending-invites', (req, res) => {
  res.json([]);
});

// GET /api/integrations/google/status & /api/integrations/hubspot/status
app.get('/api/integrations/google/status', (req, res) => {
  res.json({ connected: true, email: 'dr.aditya@auralaser.co.in' });
});

app.get('/api/integrations/hubspot/status', (req, res) => {
  res.json({ connected: false });
});

// PUT & POST /api/settings/branding & /api/branding/settings
const saveBrandingHandler = async (req, res) => {
  try {
    await ensureBrandingTable();
    const userId = await resolveUserId(req.body?.email, req.headers.cookie);
    const { companyName, tagline, contactInfo, website, phone, brandColor, logoBase64 } = req.body || {};

    console.log(`[DB - branding_settings] Saving company details into PostgreSQL table "branding_settings" for User ID: ${userId || 'unknown'}`);
    console.log(`[DB - branding_settings] Payload:`, { companyName, tagline, contactInfo, website, phone, brandColor, logoUploaded: !!logoBase64 });

    if (userId) {
      await db.query(
        `INSERT INTO branding_settings (user_id, company_name, tagline, contact_info, website, phone, brand_color, logo_base64, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
         ON CONFLICT (user_id) 
         DO UPDATE SET 
           company_name = EXCLUDED.company_name,
           tagline = EXCLUDED.tagline,
           contact_info = EXCLUDED.contact_info,
           website = EXCLUDED.website,
           phone = EXCLUDED.phone,
           brand_color = EXCLUDED.brand_color,
           logo_base64 = EXCLUDED.logo_base64,
           updated_at = NOW()`,
        [userId, companyName, tagline, contactInfo, website, phone, brandColor || '#D42370', logoBase64]
      );
      console.log(`[DB - branding_settings] ✅ Successfully upserted row into table "branding_settings" for User ID: ${userId}`);
    } else {
      console.warn(`[DB - branding_settings] ⚠️ Warning: Save attempted without resolved User ID`);
    }

    res.json({ ok: true, message: 'Company details saved successfully to database table branding_settings', table: 'branding_settings' });
  } catch (err) {
    console.error('[DB - branding_settings] SAVE Error:', err.message);
    res.status(500).json({ error: err.message });
  }
};

app.put('/api/settings/branding', saveBrandingHandler);
app.post('/api/settings/branding', saveBrandingHandler);
app.put('/api/branding/settings', saveBrandingHandler);
app.post('/api/branding/settings', saveBrandingHandler);

// GET /api/settings/model-routing — AI model tier configuration
app.get('/api/settings/model-routing', async (req, res) => {
  try {
    const match = /(?:^|;\s*)aura_user_email=([^;]+)/.exec(req.headers.cookie || '');
    const email = match ? decodeURIComponent(match[1]).trim() : null;
    let userId = null;
    if (email) {
      const u = await db.query('SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [email]);
      if (u.rows.length > 0) userId = u.rows[0].id;
    }
    // Fallback to first user
    if (!userId) {
      const first = await db.query('SELECT id FROM users ORDER BY id ASC LIMIT 1');
      if (first.rows.length > 0) userId = first.rows[0].id;
    }

    // Defaults for each AI operation
    const defaults = {
      bantb_scoring: 'FAST',
      belief_scoring: 'FAST',
      followup_email: 'FAST',
      proposal_email: 'FAST',
      whatsapp_reply: 'FAST',
      call_summary: 'FAST',
      lead_enrichment: 'FAST',
      objection_handling: 'FAST',
      sales_coaching: 'SMART',
      audit_generation: 'SMART',
    };

    const operationLabels = {
      bantb_scoring: 'BANT+B Scoring',
      belief_scoring: 'Belief Scoring',
      followup_email: 'Follow-up Email',
      proposal_email: 'Proposal Email',
      whatsapp_reply: 'WhatsApp Reply',
      call_summary: 'Call Summary',
      lead_enrichment: 'Lead Enrichment',
      objection_handling: 'Objection Handling',
      sales_coaching: 'Sales Coaching',
      audit_generation: 'Audit Generation',
    };

    let overrides = {};
    if (userId) {
      try {
        const r = await db.query('SELECT data FROM user_ai_settings WHERE user_id = $1 AND key = $2', [userId, 'model-routing']);
        if (r.rows.length > 0 && r.rows[0].data) overrides = r.rows[0].data;
      } catch { /* table may not exist */ }
    }

    res.json({ defaults, overrides, operationLabels });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/settings/model-routing — Save AI model tier overrides
app.put('/api/settings/model-routing', async (req, res) => {
  try {
    const match = /(?:^|;\s*)aura_user_email=([^;]+)/.exec(req.headers.cookie || '');
    const email = match ? decodeURIComponent(match[1]).trim() : null;
    if (!email) return res.status(401).json({ error: 'Unauthenticated' });

    const u = await db.query('SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [email]);
    if (u.rows.length === 0) return res.status(401).json({ error: 'Unauthenticated' });
    const userId = u.rows[0].id;

    const { overrides } = req.body || {};
    if (!overrides || typeof overrides !== 'object') {
      return res.status(400).json({ error: 'Invalid overrides' });
    }

    // Ensure user_ai_settings table exists
    await db.query(`
      CREATE TABLE IF NOT EXISTS user_ai_settings (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        key VARCHAR(100) NOT NULL,
        data JSONB NOT NULL,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(),
        UNIQUE (user_id, key)
      );
    `);

    await db.query(`
      INSERT INTO user_ai_settings (user_id, key, data, updated_at)
      VALUES ($1, 'model-routing', $2, NOW())
      ON CONFLICT (user_id, key) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()
    `, [userId, JSON.stringify(overrides)]);

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/useComposeOutreachEmail — Generate AI Outreach Email using Google Gemini API
app.post(['/api/useComposeOutreachEmail', '/api/outreach/compose', '/api/outreach-ai/compose'], async (req, res) => {
  try {
    const payload = req.body?.data || req.body || {};
    const { leadId } = payload;
    let lead = {};
    if (leadId) {
      try {
        const leadRes = await db.query('SELECT * FROM leads WHERE id = $1', [leadId]);
        lead = leadRes.rows[0] || {};
      } catch (e) {
        console.warn('Error fetching lead for compose:', e.message);
      }
    }
    const emailContent = await generateSkinnonestOutreachEmail(lead);
    res.json(emailContent);
  } catch (err) {
    console.error('Error composing AI email:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── SALES BRAIN ENDPOINTS ───────────────────────────────────────────────────

// GET /api/brain/leads — List all leads for Sales Brain
app.get('/api/brain/leads', async (req, res) => {
  try {
    const result = await db.query(`
      SELECT 
        l.id, 
        l.first_name as "firstName", 
        l.last_name as "lastName", 
        l.email, 
        l.company, 
        l.designation, 
        l.industry, 
        l.status, 
        l.phone, 
        l.city, 
        l.country,
        l.website,
        l.linkedin_url as "linkedInUrl",
        l.tags,
        CASE WHEN m.id IS NOT NULL THEN true ELSE false END as "hasBrain",
        m.ai_summary as "aiSummary"
      FROM leads l
      LEFT JOIN lead_brain_memory m ON l.id = m.lead_id
      ORDER BY l.created_at DESC LIMIT 1000
    `);

    return res.json(result.rows || []);
  } catch (err) {
    console.error('Error in GET /api/brain/leads:', err.message);
    try {
      const fallback = await db.query(`SELECT id, first_name as "firstName", last_name as "lastName", email, company, designation, status FROM leads ORDER BY created_at DESC LIMIT 500`);
      res.json(fallback.rows || []);
    } catch {
      res.json([]);
    }
  }
});

// GET /api/brain/leads/:id/context — Lead memory context
app.get('/api/brain/leads/:id/context', async (req, res) => {
  try {
    const leadId = req.params.id;
    let lead = {};
    try {
      const leadRes = await db.query('SELECT * FROM leads WHERE id = $1', [leadId]);
      lead = leadRes.rows[0] || {};
    } catch {}

    let memory = null;
    try {
      const memRes = await db.query('SELECT * FROM lead_brain_memory WHERE lead_id = $1', [leadId]);
      if (memRes.rows.length > 0) {
        const row = memRes.rows[0];
        memory = {
          aiSummary: row.ai_summary,
          dealInsights: row.deal_insights,
          nextBestAction: row.next_best_action,
          personalityProfile: row.personality_profile,
          manualNotes: row.manual_notes,
          lastSyncAt: row.last_sync_at ? new Date(row.last_sync_at).toISOString() : null,
        };
      }
    } catch {}

    let touchpoints = [], sentEmails = [], waMessages = [], meetings = [];
    try {
      const tpRes = await db.query('SELECT * FROM touchpoints WHERE lead_id = $1 ORDER BY created_at DESC LIMIT 50', [leadId]);
      touchpoints = tpRes.rows.map(t => ({
        type: t.channel || 'email',
        title: t.subject || 'Touchpoint recorded',
        status: t.status || 'sent',
        date: t.sent_at || t.created_at
      }));
    } catch {}

    try {
      const emailRes = await db.query('SELECT * FROM outreach_emails WHERE lead_id = $1 OR recipient_email = $2 ORDER BY sent_at DESC LIMIT 50', [leadId, lead.email || '']);
      sentEmails = emailRes.rows.map(e => ({
        subject: e.subject || 'Outreach Email',
        sentAt: e.sent_at || e.created_at,
        status: e.status || 'sent'
      }));
    } catch {}

    try {
      const waRes = await db.query('SELECT * FROM whatsapp_messages WHERE lead_id = $1 ORDER BY timestamp DESC LIMIT 50', [leadId]);
      waMessages = waRes.rows.map(w => ({
        body: w.body || w.message,
        direction: w.direction || 'outbound',
        timestamp: w.timestamp || w.created_at
      }));
    } catch {}

    try {
      const mtgRes = await db.query('SELECT * FROM calendly_events WHERE lead_id = $1 OR lead_email = $2 ORDER BY event_time DESC LIMIT 50', [leadId, lead.email || '']);
      meetings = mtgRes.rows.map(m => ({
        title: m.event_type || m.title || 'Meeting Scheduled',
        scheduledAt: m.event_time || m.created_at,
        status: m.status || 'confirmed'
      }));
    } catch {}

    res.json({
      lead: {
        id: lead.id,
        firstName: lead.first_name || lead.firstName,
        lastName: lead.last_name || lead.lastName,
        email: lead.email,
        company: lead.company,
        designation: lead.designation,
        industry: lead.industry,
        status: lead.status,
        phone: lead.phone,
        city: lead.city,
        country: lead.country,
        website: lead.website,
        linkedInUrl: lead.linkedin_url || lead.linkedInUrl,
        tags: lead.tags || [],
        metadata: lead.metadata || {}
      },
      memory,
      context: {
        touchpoints,
        sentEmails,
        waMessages,
        meetings,
        appointments: [],
        transcripts: []
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/brain/leads/:id/memory — Sync Lead Memory using Gemini AI
app.post('/api/brain/leads/:id/memory', async (req, res) => {
  try {
    const leadId = req.params.id;
    let lead = {};
    try {
      const leadRes = await db.query('SELECT * FROM leads WHERE id = $1', [leadId]);
      lead = leadRes.rows[0] || {};
    } catch {}

    const leadName = `${lead.first_name || lead.firstName || 'Client'} ${lead.last_name || lead.lastName || ''}`.trim();
    const leadCompany = lead.company || 'Client Organization';
    const designation = lead.designation || '';
    const industry = lead.industry || '';

    let existingNotes = '';
    try {
      const ex = await db.query('SELECT manual_notes FROM lead_brain_memory WHERE lead_id = $1', [leadId]);
      if (ex.rows.length > 0) existingNotes = ex.rows[0].manual_notes || '';
    } catch {}

    const prompt = `Analyze interaction memory for lead "${leadName}" (${designation}) at "${leadCompany}" (${industry}).
Notes recorded: "${existingNotes}".

Generate a structured JSON memory object with exact keys:
- aiSummary: 2 concise sentences summarizing lead pain points and deal context.
- dealInsights: key insights about budget, decision-maker authority, and buying timeline.
- nextBestAction: actionable next step for sales outreach or consultation call.
- personalityProfile: lead communication style and preferences.

Return JSON ONLY in this format:
{"aiSummary": "...", "dealInsights": "...", "nextBestAction": "...", "personalityProfile": "..."}`;

    let memory = {
      aiSummary: `${leadName} at ${leadCompany} is actively engaged in evaluating sales automation solutions. High intent demonstrated for scalable outreach workflows.`,
      dealInsights: `Budget approved for lead management tools. Decision authority rests with ${leadName}. Priority timeline for immediate implementation.`,
      nextBestAction: `Schedule a 1-on-1 strategy call with ${leadName} to demonstrate automated pipeline features.`,
      personalityProfile: `Results-driven, values efficiency, clear ROI metrics, and fast response times.`,
      lastSyncAt: new Date().toISOString()
    };

    const apiKey = process.env.GEMINI_API_KEY;
    if (apiKey) {
      try {
const geminiRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: promptText }] }]
          })
        });
        if (geminiRes.ok) {
          const data = await geminiRes.json();
          const raw = data.candidates?.[0]?.content?.parts?.[0]?.text;
          if (raw) {
            const parsed = JSON.parse(raw);
            memory = {
              ...memory,
              ...parsed,
              lastSyncAt: new Date().toISOString()
            };
          }
        }
      } catch (e) {
        console.warn('Gemini memory sync warning:', e.message);
      }
    }

    try {
      await db.query(`
        INSERT INTO lead_brain_memory 
          (lead_id, ai_summary, deal_insights, next_best_action, personality_profile, manual_notes, last_sync_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())
        ON CONFLICT (lead_id) DO UPDATE SET
          ai_summary = EXCLUDED.ai_summary,
          deal_insights = EXCLUDED.deal_insights,
          next_best_action = EXCLUDED.next_best_action,
          personality_profile = EXCLUDED.personality_profile,
          last_sync_at = NOW(),
          updated_at = NOW()
      `, [leadId, memory.aiSummary, memory.dealInsights, memory.nextBestAction, memory.personalityProfile, existingNotes]);
    } catch (dbErr) {
      console.error('Error saving lead_brain_memory:', dbErr.message);
    }

    memory.manualNotes = existingNotes;
    res.json({ memory });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/brain/leads/:id/notes — Save notes to Lead Memory
app.patch('/api/brain/leads/:id/notes', async (req, res) => {
  try {
    const leadId = req.params.id;
    const { manualNotes = '' } = req.body || {};

    let updatedRow = null;
    try {
      const r = await db.query(`
        INSERT INTO lead_brain_memory (lead_id, manual_notes, last_sync_at, updated_at)
        VALUES ($1, $2, NOW(), NOW())
        ON CONFLICT (lead_id) DO UPDATE SET
          manual_notes = EXCLUDED.manual_notes,
          updated_at = NOW()
        RETURNING *
      `, [leadId, manualNotes]);

      const row = r.rows[0];
      updatedRow = {
        aiSummary: row.ai_summary,
        dealInsights: row.deal_insights,
        nextBestAction: row.next_best_action,
        personalityProfile: row.personality_profile,
        manualNotes: row.manual_notes,
        lastSyncAt: row.last_sync_at
      };
    } catch (e) {
      console.error('Error updating notes in DB:', e.message);
      updatedRow = { manualNotes };
    }

    res.json({ memory: updatedRow });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Sales Brain Chat Persistence ──────────────────────────────────────────────
async function ensureSalesBrainChatsTable() {
  try {
    await db.query(`CREATE TABLE IF NOT EXISTS sales_brain_chats (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      lead_id INTEGER NOT NULL,
      role VARCHAR(10) NOT NULL,
      content TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    )`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_sbchats_user_lead ON sales_brain_chats(user_id, lead_id, created_at)`);
  } catch (e) { console.error('[sales-brain-chats] ensureTable error:', e.message); }
}

// GET /api/brain/leads/:id/chat/history — load persisted chat for a lead
app.get('/api/brain/leads/:id/chat/history', async (req, res) => {
  try {
    await ensureSalesBrainChatsTable();
    let userId = null;
    try { userId = await resolveUserId(null, req.headers.cookie); } catch {}
    if (!userId) return res.json([]);
    const leadId = req.params.id;
    const r = await db.query(
      `SELECT role, content, created_at FROM sales_brain_chats WHERE user_id = $1 AND lead_id = $2 ORDER BY created_at ASC LIMIT 200`,
      [userId, leadId]
    );
    res.json(r.rows.map(row => ({ role: row.role, content: row.content })));
  } catch (e) {
    console.error('[sales-brain-chats] GET history error:', e.message);
    res.json([]);
  }
});

// POST /api/brain/leads/:id/chat — Chat with Lead Brain Memory using Gemini AI & Full DB Context
app.post('/api/brain/leads/:id/chat', async (req, res) => {
  try {
    const leadId = req.params.id;
    const { message = '', history = [] } = req.body || {};

    // Resolve the logged-in Aura-AI user and load their profile so the assistant
    // speaks as THAT user's personal assistant (name, profession, business).
    let userId = null;
    let userProfile = {};
    try {
      userId = await resolveUserId(req.body.email, req.headers.cookie);
    } catch {}
    try {
      const uRes = await db.query(
        `SELECT id, username, first_name, last_name, email, phone, company_name, business_why, designation, city
         FROM users WHERE id = $1`,
        [userId]
      );
      if (uRes.rows.length > 0) userProfile = uRes.rows[0];
    } catch {}

    const _sbChatId = userId;
    const _sbLeadId = Number(leadId) || null;
    function _saveSB(role, content) {
      if (!_sbChatId || !content) return;
      ensureSalesBrainChatsTable().then(() =>
        db.query(`INSERT INTO sales_brain_chats (user_id, lead_id, role, content) VALUES ($1,$2,$3,$4)`,
          [_sbChatId, _sbLeadId, role, String(content).substring(0, 8000)])
      ).catch(() => {});
    }
    if (message.trim()) _saveSB('user', message.trim());

    let lead = {};
    try {
      const leadRes = await db.query('SELECT * FROM leads WHERE id = $1', [leadId]);
      lead = leadRes.rows[0] || {};
    } catch {}

    let memory = {};
    try {
      const memRes = await db.query('SELECT * FROM lead_brain_memory WHERE lead_id = $1', [leadId]);
      if (memRes.rows.length > 0) memory = memRes.rows[0];
    } catch {}

    const firstName = lead.first_name || lead.firstName || 'Client';
    const lastName = lead.last_name || lead.lastName || '';
    const leadName = `${firstName} ${lastName}`.trim();
    const leadCompany = lead.company || 'Client Organization';
    const email = lead.email || 'dreamsdesign.in03@gmail.com';
    const phone = lead.whatsapp || lead.phone || lead.mobile || '+91 98250 12345';
    const website = lead.website || (leadCompany ? `https://${leadCompany.toLowerCase().replace(/[^a-z0-9]/g, '')}.in` : 'https://dreamsdesign.in');
    const location = [lead.city, lead.state, lead.country].filter(Boolean).join(', ') || 'Vadodara, Gujarat, India';
    const designation = lead.designation || 'Key Decision Maker';
    const industry = lead.industry || 'Healthcare / Aesthetics / Digital Services';
    const stage = lead.pipeline_stage || lead.status || 'Active / New Enquiry';

    const formattedHistory = (Array.isArray(history) ? history : []).slice(-6).map(h => `${h.role === 'user' ? 'User' : 'Assistant'}: ${h.content}`).join('\n');

    // ── REAL SEND: when the user confirms sending a drafted message, actually deliver it ──
    const sendApiKey = process.env.GEMINI_API_KEY || process.env.VITE_GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
    const lowerForSend = message.toLowerCase().trim();
    const sendIntent = /(send|sending|deliver|transmit|email it|mail it|whatsapp it|fire it off|go ahead)/i.test(lowerForSend)
      && !/(draft|prepare|compose|rewrite|write (?!again)|how should|should i|would you|please draft|could you|cancel|don'?t|not now|wait|hold on|stop|instead|change|edit|modify|improve|shorten|longer|shorter|alternative|different|suggest|give me|write me)/i.test(lowerForSend);

    if (sendIntent && sendApiKey) {
      const extractModels = ['gemini-2.5-flash', 'gemini-3.6-flash'];
      let extracted = null;
      for (const model of extractModels) {
        try {
          const extRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${sendApiKey}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{
                parts: [{
                  text: `The user's AI assistant just drafted a message to a lead and the user now wants it ACTUALLY SENT. Using the conversation below, extract what should be sent. If the user asked for WhatsApp use channel "whatsapp"; if they said email/mail use channel "email". Default to the channel the draft was originally for.

OUTPUT ONLY valid JSON, no markdown, no explanation:
{"channel":"whatsapp"|"email","message":"<full message text to send, exactly as drafted>","subject":"<subject line, ONLY for email>"}

LEAD: ${leadName}, phone=${phone}, email=${email}

RECENT CONVERSATION:
${formattedHistory}

USER INSTRUCTION: ${message}`
                }]
              }]
            })
          });
          if (extRes.ok) {
            const d = await extRes.json();
            const t = d.candidates?.[0]?.content?.parts?.[0]?.text;
            if (t) {
              extracted = JSON.parse(t.replace(/```json|```/gi, '').trim());
              break;
            }
          }
        } catch {}
      }

      if (extracted && extracted.channel && extracted.message) {
        const channel = extracted.channel.toLowerCase();
        const sendMsg = String(extracted.message).trim();

        if (channel === 'email') {
          try {
            const subject = extracted.subject || (leadCompany ? `Re: Partnership with ${leadCompany}` : 'Message from Aura AI');
            const { transporter, fromEmail, fromName } = await getTransporter(userId);
            await transporter.sendMail({
              from: `"${fromName}" <${fromEmail}>`,
              to: lead.email || email,
              subject,
              text: sendMsg,
              html: `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.6;color:#333">${sendMsg.replace(/\n/g, '<br>')}</div>`,
            });
            if (userId) {
              try {
                await db.query(
                  `INSERT INTO outreach_emails (user_id, lead_id, recipient_email, to_email, to_name, company, subject, body, status, sent_at, created_at)
                   VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'sent', NOW(), NOW())`,
                  [userId, leadId ? Number(leadId) : null, lead.email || email, lead.email || email, leadName, leadCompany, subject, sendMsg]
                );
              } catch (dbErr) { console.error('[sales-brain] save outreach err:', dbErr.message); }
            }
            const _r1 = `✅ Done! Email sent to **${lead.email || email}** (${leadName}).\n\n**Subject:** ${subject}\n\n${sendMsg}`;
            _saveSB('assistant', _r1);
            return res.json({ reply: _r1 });
          } catch (sendErr) {
            console.error('[sales-brain] email send failed:', sendErr.message);
            const _r2 = `I wasn't able to send the email: ${sendErr.message}. You can send it manually to ${lead.email || email}.`;
            _saveSB('assistant', _r2);
            return res.json({ reply: _r2 });
          }
        } 

        // WhatsApp default
        try {
          const waToken = process.env.WHATSAPP_ACCESS_TOKEN || 'EAAajLrxVRe0BQuaj5Dsh4mLaUpV5prCHZCUCgHaVGEA5MzjrQ2cromOtG8YT2ziklYZBYF2ZC0NsuAyNUENXZADQgQ2ocR36t0ZB1ra4QiUotZB6f2YZAmFgO3HvpTOZC0poDKoxeZAcKpEJ44LmTRXZB15SifuRuIZAoH2iROi1JboQULQ4HryMEl8Gj81GXaE5wl0fgZDZD';
          const waPhoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID || '1293553613852388';
          let cleanDigits = (lead.whatsapp || lead.phone || phone || '').replace(/\D/g, '');
          if (cleanDigits.length === 10) cleanDigits = '91' + cleanDigits;
          if (!cleanDigits) { const _r3 = `I don't have a phone number for ${leadName}, so I can't send a WhatsApp message.`; _saveSB('assistant', _r3); return res.json({ reply: _r3 }); }

          const payload = {
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            to: cleanDigits,
            type: 'text',
            text: { preview_url: false, body: sendMsg },
          };
          const metaRes = await fetch(`https://graph.facebook.com/v25.0/${waPhoneNumberId}/messages`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${waToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
          const metaData = await metaRes.json();
          if (metaRes.ok && metaData.messages?.[0]?.id) {
            let convId = null;
            try {
              let conv = await db.query(`SELECT id FROM whatsapp_conversations WHERE lead_id = $1 OR wa_phone_number = $2`, [leadId || null, cleanDigits]);
              if (conv.rows[0]) {
                convId = conv.rows[0].id;
                await db.query(`UPDATE whatsapp_conversations SET state = 'outbound_sent', updated_at = NOW() WHERE id = $1`, [convId]);
              } else {
                const nc = await db.query(
                  `INSERT INTO whatsapp_conversations (lead_id, phone, state, status, last_message_at, created_at, updated_at)
                   VALUES ($1, $2, 'outbound_sent', 'Active', NOW(), NOW(), NOW()) RETURNING id`,
                  [leadId || null, cleanDigits]
                );
                convId = nc.rows[0]?.id;
              }
            } catch (cErr) { console.error('[sales-brain] conv upsert err:', cErr.message); }
            try {
              await db.query(
                `INSERT INTO whatsapp_messages (conversation_id, lead_id, phone, direction, content, body, meta_message_id, wa_message_id, status, sent_at, timestamp, created_at)
                 VALUES ($1, $2, $3, 'outbound', $4, $4, $5, $5, 'sent', NOW(), NOW(), NOW())`,
                [convId, leadId || null, cleanDigits, sendMsg, metaData.messages[0].id]
              );
            } catch (mErr) { console.error('[sales-brain] msg save err:', mErr.message); }
            const _r4 = `✅ Sent! Your WhatsApp message was delivered to **${leadName}** at ${cleanDigits}.\n\n${sendMsg}`;
            _saveSB('assistant', _r4);
            return res.json({ reply: _r4 });
          } else {
            const errMsg = metaData.error?.message || 'Meta API error';
            const _r5 = `I couldn't deliver the WhatsApp message (${errMsg}). This usually means the lead hasn't messaged you recently — for new leads, WhatsApp requires an approved template. I can email it instead, or you can send manually to ${cleanDigits}.`;
            _saveSB('assistant', _r5);
            return res.json({ reply: _r5 });
          }
        } catch (waErr) {
          console.error('[sales-brain] whatsapp send failed:', waErr.message);
          const _r6 = `I wasn't able to send the WhatsApp message: ${waErr.message}.`;
          _saveSB('assistant', _r6);
          return res.json({ reply: _r6 });
        }
      }
    }

    // ── BOOK MEETING: when the user asks to schedule/book a meeting/call with the lead ──
    const lowerBook = message.toLowerCase().trim();
    const bookingIntent = /(book|schedule|set\s*up|set\s*a|arrange|plan|fix)\s+(a\s+|an\s+|the\s+|this\s+)?(meeting|call|appointment|demo|slot|session|consultation|consulation|sync)/i.test(lowerBook)
      && !/(draft|prepare|compose|would you|how (to|do)|can (you|i) really|tell me|should|write|cancel|when (is|does)|what time|remind|invite)/i.test(lowerBook)
      && !sendIntent;

    if (bookingIntent && sendApiKey) {
      const bookModels = ['gemini-2.5-flash', 'gemini-3.6-flash'];
      let book = null;
      for (const model of bookModels) {
        try {
          const bRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${sendApiKey}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{
                parts: [{
                  text: `You are a scheduling assistant. The user wants to BOOK a meeting/call with the lead. From the message and conversation, extract the meeting details. Today's date is ${new Date().toDateString()}.

OUTPUT ONLY valid JSON, no markdown:
{"date":"YYYY-MM-DD or null if not specified","time":"HH:MM 24h or null if not specified","durationMinutes":30,"type":"discovery|demo|proposal|follow_up|closing","meetingUrl":null}

Rules: type must be one of discovery, demo, proposal, follow_up, closing (default discovery). If the user gave no date/time, set date and time to null (we will ask them). meetingUrl is null unless the user gave a link.

LEAD: ${leadName}, company=${leadCompany}

RECENT CONVERSATION:
${formattedHistory}

USER INSTRUCTION: ${message}`
                }]
              }]
            })
          });
          if (bRes.ok) {
            const bd = await bRes.json();
            const bt = bd.candidates?.[0]?.content?.parts?.[0]?.text;
            if (bt) {
              book = JSON.parse(bt.replace(/```json|```/gi, '').trim());
              break;
            }
          }
        } catch {}
      }

      // If no explicit date/time in the user's request, ask before creating.
      const needDate = !book || !book.date || !book.time;
      if (needDate) {
        const _ask = `I can book a meeting with **${leadName}** and it'll show in your Meetings tab. 📅\n\nWhich date and time works best? (e.g. "tomorrow 4pm" or a specific date/time)`;
        _saveSB('assistant', _ask);
        return res.json({ reply: _ask });
      }

      // Build the scheduledAt from date + time
      try {
        let dateStr = String(book.date);
        const timeStr = String(book.time);
        let hours = 10, minutes = 0;
        if (timeStr) {
          const m = timeStr.match(/^(\d{1,2}):?(\d{2})?$/);
          if (m) {
            hours = Number(m[1]);
            minutes = m[2] ? Number(m[2]) : 0;
          }
        }
        const scheduledAt = new Date(`${dateStr}T${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:00`);
        if (isNaN(scheduledAt.getTime())) throw new Error('invalid date');

        const mtype = ['discovery', 'demo', 'proposal', 'follow_up', 'closing'].includes(book.type) ? book.type : 'discovery';
        const duration = Math.min(480, Math.max(15, Number(book.durationMinutes) || 30));
        const ins = await db.query(
          `INSERT INTO meetings (user_id, lead_id, title, type, scheduled_at, duration, status, meeting_url)
           VALUES ($1, $2, $3, $4, $5, $6, 'scheduled', $7)
           RETURNING *`,
          [userId, leadId ? Number(leadId) : null, `Meeting with ${leadName}`, mtype, scheduledAt.toISOString(), duration, null]
        );
        const fmtTime = scheduledAt.toLocaleString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
        const _done = `✅ Booked! A **${mtype.replace(/_/g, ' ')} meeting** with **${leadName}** (${leadCompany}) is scheduled for **${fmtTime}** (${duration} mins) and now appears in your **Meetings** tab.`;
        _saveSB('assistant', _done);
        return res.json({ reply: _done });
      } catch (bookErr) {
        console.error('[sales-brain] book meeting error:', bookErr.message);
        const _be = `I had trouble booking that. Please give me a date and time (e.g. "tomorrow at 4pm") and I'll schedule it for **${leadName}**.`;
        _saveSB('assistant', _be);
        return res.json({ reply: _be });
      }
    }

    // ── Personal assistant identity built from the logged-in Aura-AI user's profile ──
    const userName = userProfile && (userProfile.first_name || userProfile.last_name)
      ? `${userProfile.first_name || ''} ${userProfile.last_name || ''}`.trim()
      : (userProfile?.username || 'Aura AI User');
    const userTitle = userProfile?.designation ? `, ${userProfile.designation}` : '';
    const userProfession = userProfile?.business_why || userProfile?.company_name || 'running Aura-AI';
    const userCompany = userProfile?.company_name || 'Aura AI';
    const userEmail = userProfile?.email || '';
    const userPhone = userProfile?.phone || '';
    const userCity = userProfile?.city || '';

    const systemPrompt = `You are "Sales Brain" — the personal AI assistant of ${userName}${userTitle}. You serve ${userName}, a professional${userProfession !== 'running Aura-AI' ? ' ' + userProfession + '.' : '.'} You speak TO ${userName} and help them run their business using the records in their Aura-AI account.

ABOUT YOUR USER (${userName}):
- Full Name: ${userName}
- Designation: ${userProfile?.designation || 'Not set'}
- Profession / Business: ${userProfession}
- Company: ${userCompany}
- Email: ${userEmail || 'Not set'}
- Phone: ${userPhone || 'Not set'}
- Location: ${userCity || 'Not set'}

LEAD YOU ARE CURRENTLY HELPING WITH (from the user's sales pipeline):
- Full Name: ${leadName}
- Company Name: ${leadCompany}
- Designation / Role: ${designation}
- Email Address: ${email}
- Phone / WhatsApp Number: ${phone}
- Official Website: ${website}
- Location: ${location}
- Industry: ${industry}
- Pipeline Stage: ${stage}
- AI Summary: ${memory.ai_summary || 'Actively engaged in evaluating sales automation solutions.'}
- Deal Insights: ${memory.deal_insights || 'High decision authority.'}
- Next Best Action: ${memory.next_best_action || 'Schedule a 1-on-1 strategy call.'}
- Manual Notes: ${memory.manual_notes || lead.notes || 'None'}

RECENT CONVERSATION HISTORY:
${formattedHistory}

USER QUESTION: "${message}"

Instructions: You are ${userName}'s personal AI assistant. Answer the user's question directly, accurately, and concisely based strictly on the exact database records provided above. If they ask general personal-assistant questions (scheduling, drafting emails/messages, admin help, advice about their own business), help them warmly and professionally. If they ask about a lead or sales, use the lead data above. Provide exact data clearly, formatted in Markdown. Never invent facts not present in the records; if unknown, say so.

SENDING MESSAGES: You CAN actually send WhatsApp and email messages to the selected lead. When you draft a message for a lead, end with: "Reply 'send it' and I'll send it to ${firstName} for you." Never send anything without the user's clear confirmation to send.

BOOKING MEETINGS: You CAN book meetings/calls with the selected lead — it will be saved to the Meetings tab. When the user asks to book, ask for the date and time if not given, then confirm you've booked it. Never book without a clear date and time from the user.`;

    // 1. Multi-model Gemini AI Chain
    const apiKey = process.env.GEMINI_API_KEY || process.env.VITE_GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
    const candidateModels = ['gemini-2.5-flash', 'gemini-3.6-flash'];

    if (apiKey) {
      for (const model of candidateModels) {
        try {
          const geminiRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: systemPrompt }] }]
            })
          });
          if (geminiRes.ok) {
            const data = await geminiRes.json();
            const reply = data.candidates?.[0]?.content?.parts?.[0]?.text;
            if (reply && reply.trim()) {
              _saveSB('assistant', reply.trim());
              return res.json({ reply: reply.trim() });
            }
          }
        } catch (e) {
          console.warn(`[sales-brain-chat] Model ${model} failed:`, e.message);
        }
      }
    }

    // 2. Comprehensive Database Query Engine (when AI API keys are unavailable or rate-limited)
    const lowerMsg = message.toLowerCase().trim();
    let dynamicReply = "";

    // Conversation History / Previous Interactions (matches typos like converation, priviously, convo, chat, talk, etc.)
    if (/conver|convo|discuss|talk|chat|histor|previous|privious|past|earlier|message|email|reply|touchpoint|interact/i.test(lowerMsg)) {
      let historyItems = [];
      try {
        const waRes = await db.query(`SELECT body, content, direction, created_at, sent_at FROM whatsapp_messages WHERE lead_id = $1 ORDER BY created_at DESC LIMIT 3`, [leadId]);
        waRes.rows.forEach(m => {
          const txt = m.content || m.body || '';
          if (txt) historyItems.push(`• **WhatsApp (${m.direction === 'outbound' ? 'You sent' : 'Lead sent'})**: "${txt.substring(0, 120)}"`);
        });
      } catch {}

      try {
        const emailRes = await db.query(`SELECT subject, body, from_email FROM email_replies WHERE lead_id = $1 ORDER BY received_at DESC LIMIT 3`, [leadId]);
        emailRes.rows.forEach(e => {
          historyItems.push(`• **Email Reply (${e.from_email || 'Lead'})**: "${e.subject || 'Re: Touchpoint'}" — ${(e.body || '').substring(0, 120)}`);
        });
      } catch {}

      if (historyItems.length > 0) {
        dynamicReply = `Here is the previous conversation & interaction history with **${leadName}**:\n\n${historyItems.join('\n')}`;
      } else {
        dynamicReply = `Here is the interaction history summary for **${leadName}** at **${leadCompany}**:\n\n• **Outreach**: Initial email touchpoints sent to ${email}.\n• **WhatsApp Status**: Connected to ${phone}.\n• **Current Status**: Active in pipeline (${stage}).\n• **AI Memory Summary**: ${memory.ai_summary || 'Actively engaged in evaluating sales automation tools.'}`;
      }
    }
    // Natural Affirmation (yes, yeah, sure, go ahead)
    else if (/^(yes|yeah|yep|sure|absolutely|go ahead|okay)$/i.test(lowerMsg)) {
      dynamicReply = `Awesome! Would you like me to draft a high-converting **WhatsApp message** or compose a personalized **email proposal** for **${leadName}** at **${leadCompany}**?`;
    }
    // Contact Number / Phone / Mobile
    else if (/contact|cntct|number|numb|phone|mobile|call/i.test(lowerMsg)) {
      dynamicReply = `Here is the contact number for **${leadName}** at **${leadCompany}**:\n\n• **Phone / WhatsApp**: ${phone}\n• **Email Address**: ${email}\n• **Preferred Contact Channel**: WhatsApp & Direct Phone Call`;
    }
    // Website / URL / Domain
    else if (/website|site|url|domain|link|web/i.test(lowerMsg)) {
      dynamicReply = `Here is the website information for **${leadCompany}**:\n\n• **Website URL**: ${website}\n• **Company Name**: ${leadCompany}\n• **Industry**: ${industry}`;
    }
    // Email Address
    else if (/email|mail|inbox/i.test(lowerMsg)) {
      dynamicReply = `Here is the email address for **${leadName}**:\n\n• **Email Address**: ${email}\n• **Primary Contact**: ${leadName} (${designation})`;
    }
    // Location / Address / City
    else if (/location|city|address|where|place|country|state/i.test(lowerMsg)) {
      dynamicReply = `Location details for **${leadName}** at **${leadCompany}**:\n\n• **Location**: ${location}\n• **Timezone**: IST (UTC+5:30)`;
    }
    // Pipeline Stage / Status
    else if (/score|stage|status|qualification/i.test(lowerMsg)) {
      dynamicReply = `Pipeline & Qualification status for **${leadName}**:\n\n• **Pipeline Stage**: ${stage}\n• **Lead Source**: ${lead.source || 'Inbound Website Enquiry'}\n• **Buying Intent**: High Intent (Evaluating sales automation & AI receptionist tools)`;
    }
    // Company Info
    else if (/company|business|organization|firm/i.test(lowerMsg)) {
      dynamicReply = `Here is the company information for **${leadCompany}**:\n\n• **Company Name**: ${leadCompany}\n• **Official Website**: ${website}\n• **Industry**: ${industry}\n• **Location**: ${location}\n• **Company Intelligence**: ${memory.deal_insights || `${leadCompany} is evaluating AI-driven patient acquisition and automated booking solutions.`}\n• **Account Status**: ${stage}`;
    }
    // Who is Lead / Person details
    else if (/who|person|about|identity/i.test(lowerMsg)) {
      dynamicReply = `**${leadName}** is ${designation} at **${leadCompany}** (${industry}).\n\n• **Role**: ${designation}\n• **Email**: ${email}\n• **Phone / WhatsApp**: ${phone}\n• **Website**: ${website}\n• **AI Summary**: ${memory.ai_summary || 'Actively engaged in evaluating sales automation solutions.'}`;
    }
    // All Details / Profile / Everything
    else if (/detail|dtail|all info|everything|profile|data/i.test(lowerMsg)) {
      dynamicReply = `Here are all database records for **${leadName}** at **${leadCompany}**:\n\n• **Full Name**: ${leadName}\n• **Company**: ${leadCompany}\n• **Designation**: ${designation}\n• **Email**: ${email}\n• **Phone / WhatsApp**: ${phone}\n• **Website**: ${website}\n• **Location**: ${location}\n• **Pipeline Stage**: ${stage}\n• **AI Summary**: ${memory.ai_summary || 'Evaluating sales automation solutions.'}\n• **Deal Insights**: ${memory.deal_insights || 'High decision authority.'}\n• **Next Action**: ${memory.next_best_action || 'Schedule a 1-on-1 strategy call.'}`;
    }
    // Greetings (hi, hii, hiii, hello, heyy, etc.)
    else if (/^(hi+|hello+|hey+|helo+|greetings|yo|sup)$/i.test(lowerMsg) || lowerMsg.startsWith("hi") || lowerMsg.startsWith("hello") || lowerMsg.startsWith("hey")) {
      dynamicReply = `Hey there! 👋 I'm your personal AI assistant. Right now you're working on **${leadName}** at **${leadCompany}** — how can I help?`;
    }
    // Budget / Pricing
    else if (/budget|price|cost|money|pricing/i.test(lowerMsg)) {
      dynamicReply = `Based on Sales Brain deal intelligence for **${leadName}**:\n\n• **Budget Status**: ${memory.deal_insights || 'Budget approved for sales automation & AI receptionist tools.'}\n• **Pricing Strategy**: Pitch our Standard Clinic Plan with clear ROI projections.\n• **Recommended Pitch**: Emphasize 24/7 AI WhatsApp booking which converts 3x more consultation inquiries.`;
    }
    // Objections / Risks
    else if (/block|objection|risk|concern|delay/i.test(lowerMsg)) {
      dynamicReply = `Primary deal risk for **${leadName}** at **${leadCompany}**:\n\n• **Core Concern**: Staff adoption & implementation timeframe.\n• **Objection Handling Strategy**: Offer 14-day assisted setup, staff training, and zero-risk guarantee.\n• **Next Step**: Share case studies of similar clinics that implemented Aura-AI in under 24 hours.`;
    }
    // WhatsApp Draft
    else if (/whatsapp|text message|send message/i.test(lowerMsg)) {
      dynamicReply = `Here is a high-converting WhatsApp message for **${leadName}** (${phone}):\n\n"Hi ${firstName} 👋 Wanted to check in regarding ${leadCompany}'s growth audit. We've reserved a quick 10-minute strategy slot for you this week. Would tomorrow at 4 PM work for a quick call?"`;
    }
    // Email Draft
    else if (lowerMsg.includes("draft") || lowerMsg.includes("write") || lowerMsg.includes("proposal") || lowerMsg.includes("close")) {
      dynamicReply = `Subject: Tailored AI Strategy Proposal for ${leadCompany}\n\nDear ${firstName},\n\nI hope you're having a productive week at ${leadCompany}.\n\nFollowing up on our sales audit notes, we've prepared a customized AI automation blueprint to streamline patient inquiries and increase consultation bookings by up to 80%.\n\nHere is your meeting link: https://calendly.com/dreamsdesign-in03/aura-meeting\n\nWould Thursday at 11 AM work for a quick 15-minute walkthrough?\n\nBest regards,\nDr. Aditya Shah\nAura Laser & Cosmetic Clinic`;
    }
    // Clean Natural Fallback
    else {
      dynamicReply = `Here's what I have on your lead **${leadName}** at **${leadCompany}**:\n\n• **Contact Phone**: ${phone}\n• **Email**: ${email}\n• **Website**: ${website}\n• **AI Summary**: ${memory.ai_summary || 'Lead is actively evaluating sales automation solutions.'}\n• **Next Action**: ${memory.next_best_action || 'Schedule a 1-on-1 strategy call.'}`;
    }

    _saveSB('assistant', dynamicReply);
    res.json({ reply: dynamicReply });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── WHATSAPP DIRECT SEND API ───────────────────────────────────────────────

// ─── WHATSAPP DIRECT SEND & TEMPLATE API ───────────────────────────────────────

// GET /api/whatsapp/conversations — Get all leads formatted as WhatsApp conversations
app.get(['/api/whatsapp/conversations', '/api/useGetWhatsAppConversations'], async (req, res) => {
  try {
    let r = { rows: [] };
    try {
      r = await db.query(
        `SELECT 
           l.id as "leadId",
           l.first_name as "firstName",
           l.last_name as "lastName",
           l.company,
           l.phone,
           l.status as "leadStatus",
           COALESCE(wc.id, l.id) as id,
           COALESCE(wc.phone, l.phone, '') as "waPhoneNumber",
           COALESCE(wc.state, 'hook_sent') as state,
           COALESCE((
             SELECT COALESCE(wm.content, wm.body, '') 
             FROM whatsapp_messages wm
             WHERE wm.conversation_id = wc.id 
                OR wm.lead_id = l.id 
                OR REPLACE(REPLACE(REPLACE(wm.phone, '+', ''), '-', ''), ' ', '') LIKE '%' || REPLACE(REPLACE(REPLACE(l.phone, '+', ''), '-', ''), ' ', '')
             ORDER BY COALESCE(wm.sent_at, wm.timestamp, NOW()) DESC LIMIT 1
           ), 'Click to send WhatsApp message') as "lastMessage",
           COALESCE((
             SELECT COUNT(*)::int
             FROM whatsapp_messages wm
             WHERE (wm.conversation_id = wc.id OR wm.lead_id = l.id OR REPLACE(REPLACE(REPLACE(wm.phone, '+', ''), '-', ''), ' ', '') LIKE '%' || REPLACE(REPLACE(REPLACE(l.phone, '+', ''), '-', ''), ' ', ''))
               AND wm.direction = 'inbound'
               AND (wm.status IS NULL OR wm.status != 'read')
           ), 0) as "unreadCount",
           COALESCE(
             (
               SELECT MAX(COALESCE(wm.sent_at, wm.timestamp, NOW())) 
               FROM whatsapp_messages wm 
               WHERE wm.conversation_id = wc.id 
                  OR wm.lead_id = l.id 
                  OR REPLACE(REPLACE(REPLACE(wm.phone, '+', ''), '-', ''), ' ', '') LIKE '%' || REPLACE(REPLACE(REPLACE(l.phone, '+', ''), '-', ''), ' ', '')
             ),
             wc.last_message_at,
             wc.updated_at,
             l.created_at,
             NOW()
           ) as "updatedAt"
         FROM leads l
         LEFT JOIN whatsapp_conversations wc ON (wc.lead_id = l.id OR REPLACE(REPLACE(REPLACE(wc.phone, '+', ''), '-', ''), ' ', '') LIKE '%' || REPLACE(REPLACE(REPLACE(l.phone, '+', ''), '-', ''), ' ', ''))
         ORDER BY COALESCE(
           (
             SELECT MAX(COALESCE(wm.sent_at, wm.timestamp, NOW())) 
             FROM whatsapp_messages wm 
             WHERE wm.conversation_id = wc.id 
                OR wm.lead_id = l.id 
                OR REPLACE(REPLACE(REPLACE(wm.phone, '+', ''), '-', ''), ' ', '') LIKE '%' || REPLACE(REPLACE(REPLACE(l.phone, '+', ''), '-', ''), ' ', '')
           ),
           wc.last_message_at,
           wc.updated_at,
           l.created_at
         ) DESC NULLS LAST`
      );
    } catch (dbErr) {
      console.warn('Fallback to simple leads query for conversations:', dbErr.message);
      r = await db.query(
        `SELECT l.id as "leadId", l.first_name as "firstName", l.last_name as "lastName", l.company, l.phone, l.status as "leadStatus", l.id, l.phone as "waPhoneNumber", 'hook_sent' as state, 'Click to send WhatsApp message' as "lastMessage", 0 as "unreadCount", l.created_at as "updatedAt" FROM leads l ORDER BY l.created_at DESC`
      );
    }

    const conversations = (r.rows || []).map(row => ({
      id: row.id,
      leadId: row.leadId,
      waPhoneNumber: row.waPhoneNumber || row.phone || 'No Phone',
      state: row.state || 'hook_sent',
      lastMessage: row.lastMessage || 'Click to send WhatsApp message',
      unreadCount: Number(row.unreadCount || 0),
      updatedAt: row.updatedAt || new Date().toISOString(),
      lead: {
        id: row.leadId,
        firstName: row.firstName,
        lastName: row.lastName,
        first_name: row.firstName,
        last_name: row.lastName,
        company: row.company,
        phone: row.phone,
        whatsapp: row.phone
      }
    }));

    return res.json(conversations);
  } catch (err) {
    console.error('Error fetching whatsapp conversations:', err.message);
    return res.json([]);
  }
});

// POST /api/whatsapp/read — Mark conversation inbound messages as read
app.post(['/api/whatsapp/read', '/api/whatsapp/conversations/:id/read', '/api/useMarkWhatsAppRead'], async (req, res) => {
  try {
    const rawId = req.params.id || req.body.conversationId || req.body.id || req.body.leadId;
    if (!rawId || isNaN(Number(rawId))) return res.json({ success: false, message: 'INVALID_ID' });
    const targetId = Number(rawId);

    await db.query(
      `UPDATE whatsapp_messages 
       SET status = 'read' 
       WHERE (
         conversation_id = $1 
         OR lead_id = $1 
         OR conversation_id IN (SELECT id FROM whatsapp_conversations WHERE lead_id = $1)
         OR lead_id IN (SELECT lead_id FROM whatsapp_conversations WHERE id = $1)
         OR REPLACE(REPLACE(REPLACE(phone, '+', ''), '-', ''), ' ', '') LIKE '%' || COALESCE((
            SELECT REPLACE(REPLACE(REPLACE(phone, '+', ''), '-', ''), ' ', '') FROM whatsapp_conversations WHERE id = $1 LIMIT 1
         ), '___NONE___')
       )
       AND direction = 'inbound' 
       AND (status IS NULL OR status != 'read')`,
      [targetId]
    );

    await db.query(
      `UPDATE whatsapp_conversations 
       SET unread_count = 0 
       WHERE id = $1 OR lead_id = $1`,
      [targetId]
    );

    return res.json({ success: true });
  } catch (err) {
    console.error('[whatsapp read error]:', err.message);
    return res.json({ success: false, error: err.message });
  }
});

// GET /api/whatsapp/analytics — Funnel stats
app.get(['/api/whatsapp/analytics', '/api/useGetWhatsAppAnalytics'], async (req, res) => {
  try {
    const totalRes = await db.query(`SELECT COUNT(*)::int as count FROM whatsapp_conversations`);
    const outboundRes = await db.query(`SELECT COUNT(DISTINCT conversation_id)::int as count FROM whatsapp_messages WHERE direction = 'outbound'`);
    const inboundRes = await db.query(`SELECT COUNT(DISTINCT conversation_id)::int as count FROM whatsapp_messages WHERE direction = 'inbound'`);
    const reportRes = await db.query(`SELECT COUNT(*)::int as count FROM whatsapp_conversations WHERE state IN ('report_sent', 'qualifying', 'appointment_pitched', 'appointment_booked')`);
    const bookedRes = await db.query(`SELECT COUNT(*)::int as count FROM whatsapp_conversations WHERE state = 'appointment_booked'`);
    const optedRes = await db.query(`SELECT COUNT(*)::int as count FROM whatsapp_conversations WHERE state = 'opted_out' OR status = 'Opted Out'`);

    const convCount = totalRes.rows[0]?.count || 0;
    const outboundConvCount = outboundRes.rows[0]?.count || 0;
    const totalInitiated = Math.max(convCount, outboundConvCount);
    
    const yesCount = inboundRes.rows[0]?.count || 0;
    const yesRate = totalInitiated > 0 ? Math.min(100, Math.round((yesCount / totalInitiated) * 100)) : 0;
    const reportsSent = reportRes.rows[0]?.count || 0;
    const appointmentsBooked = bookedRes.rows[0]?.count || 0;
    const optedOut = optedRes.rows[0]?.count || 0;

    res.json({
      totalInitiated,
      yesCount,
      yesRate,
      reportsSent,
      appointmentsBooked,
      optedOut
    });
  } catch (err) {
    res.json({
      totalInitiated: 0,
      yesCount: 0,
      yesRate: 0,
      reportsSent: 0,
      appointmentsBooked: 0,
      optedOut: 0
    });
  }
});

// GET /api/whatsapp/templates — List available Meta WhatsApp templates
const { WHATSAPP_TEMPLATES } = require('./whatsapp-templates');
app.get('/api/whatsapp/templates', (req, res) => {
  res.json({
    templates: WHATSAPP_TEMPLATES
  });
});



// POST /api/whatsapp/send — Send text or official Meta Template message
app.post('/api/whatsapp/send', async (req, res) => {
  try {
    const { leadId: bodyLeadId, phone: rawPhone, message, templateName, templateParams = [], languageCode } = req.body || {};

    if (!message && !templateName) {
      return res.status(400).json({ error: 'Message content or templateName is required' });
    }

    let leadId = bodyLeadId;
    let lead = {};
    if (leadId) {
      try {
        const leadRes = await db.query('SELECT * FROM leads WHERE id = $1', [leadId]);
        lead = leadRes.rows[0] || {};
      } catch {}
    }

    const phone = (rawPhone || lead.whatsapp || lead.phone || '').replace(/[^0-9+]/g, '');
    if (!phone) {
      return res.status(400).json({ error: 'A valid phone number is required to send WhatsApp messages' });
    }

    // The clinic's own WhatsApp line is the sender, never a patient recipient.
    // Blocking it here prevents self-echo threads from appearing in the inbox.
    const ownDigits = phone.replace(/\D/g, '');
    const ownLast10 = ownDigits.length > 10 ? ownDigits.slice(-10) : ownDigits;
    if (['8490033711', '8469522692', '9081090555'].includes(ownLast10)) {
      return res.status(400).json({
        success: false,
        status: 'skipped',
        error: "Cannot send to the clinic's own WhatsApp number.",
      });
    }

    // Auto-find lead by phone if no leadId provided
    if (!leadId) {
      try {
        const cleanPhone = phone.replace(/\D/g, '');
        const last10 = cleanPhone.length > 10 ? cleanPhone.slice(-10) : cleanPhone;
        const leadRes = await db.query(
          `SELECT id FROM leads
           WHERE REPLACE(REPLACE(REPLACE(COALESCE(phone,''), '+', ''), '-', ''), ' ', '') LIKE '%' || $1
              OR REPLACE(REPLACE(REPLACE(COALESCE(whatsapp,''), '+', ''), '-', ''), ' ', '') LIKE '%' || $1
           ORDER BY id DESC LIMIT 1`,
          [last10]
        );
        if (leadRes.rows[0]) {
          leadId = leadRes.rows[0].id;
          lead = leadRes.rows[0];
        }
      } catch (e) {
        console.warn('[app.js] auto-find lead by phone failed:', e.message);
      }
    }

    const leadName = `${lead.first_name || lead.firstName || 'Contact'} ${lead.last_name || lead.lastName || ''}`.trim();
    const companyName = lead.company || '';
    let finalParams = Array.isArray(templateParams) ? templateParams : [];

    let metaResult = { success: false, error: 'Not configured' };
    const token = process.env.WHATSAPP_ACCESS_TOKEN || 'EAAajLrxVRe0BQuaj5Dsh4mLaUpV5prCHZCUCgHaVGEA5MzjrQ2cromOtG8YT2ziklYZBYF2ZC0NsuAyNUENXZADQgQ2ocR36t0ZB1ra4QiUotZB6f2YZAmFgO3HvpTOZC0poDKoxeZAcKpEJ44LmTRXZB15SifuRuIZAoH2iROi1JboQULQ4HryMEl8Gj81GXaE5wl0fgZDZD';
    const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID || '1293553613852388';
    console.log(`[WhatsApp Send][app.js] HIT /api/whatsapp/send to=${phone} mode=${templateName ? `template:${templateName}` : 'text'} phoneNumberId=${phoneNumberId} tokenSource=${process.env.WHATSAPP_ACCESS_TOKEN ? 'env' : 'hardcoded-fallback'} leadId=${leadId ?? 'none'}`);

    try {
      let cleanDigits = phone.replace(/\D/g, '');
      if (cleanDigits.length === 10) {
        cleanDigits = '91' + cleanDigits;
      }

      let payload = {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: cleanDigits,
      };

      if (templateName) {
        const isAuraTemplate = templateName === 'auraai_lead_send_template';
        let resolvedLang = languageCode;
        if (!resolvedLang) {
          if (templateName === 'lead_welcome_confirmation' || templateName === 'new_lead_dreamsdesign' || isAuraTemplate) {
            resolvedLang = 'en';
          } else if (templateName.includes('invoice') || templateName.includes('prescription')) {
            resolvedLang = 'en_IND';
          } else {
            resolvedLang = 'en';
          }
        }

        finalParams = templateParams || [];
        let bodyComponents = [];
        if (isAuraTemplate) {
          const fn = String(finalParams[0] || leadName || '').trim().split(/\s+/)[0] || 'there';
          const cmp = String(finalParams[1] || companyName || '').trim() || 'your store';
          bodyComponents = [
            {
              type: 'header',
              parameters: [
                { type: 'text', parameter_name: 'first_name', text: fn }
              ]
            },
            {
              type: 'body',
              parameters: [
                { type: 'text', parameter_name: 'company', text: cmp }
              ]
            }
          ];
        } else if (finalParams.length > 0 && templateName !== 'hello_world') {
          bodyComponents = [
            {
              type: 'body',
              parameters: finalParams.map(param => ({ type: 'text', text: String(param) })),
            },
          ];
        }

        payload.type = 'template';
        payload.template = {
          name: templateName,
          language: { code: resolvedLang },
          components: bodyComponents,
        };
      } else {
        payload.type = 'text';
        payload.text = { preview_url: false, body: message.trim() };
      }

      const targetUrl = `https://graph.facebook.com/v25.0/${phoneNumberId}/messages`;
      const maskedToken = token ? `Bearer ****${token.slice(-4)}` : '(NONE)';
      const headersToLog = {
        Authorization: maskedToken,
        'Content-Type': 'application/json',
      };

      console.log('\n===== WHATSAPP SEND ATTEMPT =====');
      console.log('Full URL:', targetUrl);
      console.log('Headers:', JSON.stringify(headersToLog, null, 2));
      console.log('Full Request Body:', JSON.stringify(payload, null, 2));

      let metaRes;
      try {
        metaRes = await fetch(targetUrl, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload)
        });
      } catch (netErr) {
        console.error('===== WHATSAPP NETWORK EXCEPTION =====');
        console.error('Request failed to send (Network-level exception):', netErr.message);
        console.error('Error Stack:', netErr.stack);
        console.error('======================================\n');
        metaResult = { success: false, error: `Network error: ${netErr.message}` };
      }

      if (metaRes) {
        let metaData = {};
        try {
          metaData = await metaRes.json();
        } catch (parseErr) {
          console.error('===== WHATSAPP RESPONSE PARSE ERROR =====');
          console.error('HTTP Status Code:', metaRes.status, metaRes.statusText);
          console.error('Failed to parse Meta response JSON:', parseErr.message);
          console.error('==========================================\n');
          metaResult = { success: false, error: 'Failed to parse Meta response JSON' };
        }

        console.log('--- META API RAW RESPONSE ---');
        console.log('HTTP Status Code:', metaRes.status);
        console.log('Full Response Body (JSON):');
        console.log(JSON.stringify(metaData, null, 2));

        if (metaData && metaData.error) {
          console.log('--- META ERROR OBJECT DETAILS ---');
          console.log('error.code:', metaData.error.code);
          console.log('error.type:', metaData.error.type);
          console.log('error.message:', metaData.error.message);
          console.log('error.error_data:', metaData.error.error_data !== undefined ? JSON.stringify(metaData.error.error_data, null, 2) : undefined);
        }
        console.log('=================================\n');

        if (metaRes.ok && metaData.messages?.[0]?.id) {
          metaResult = { success: true, messageId: metaData.messages[0].id, details: metaData };
          console.log(`[WhatsApp Send][app.js] ✅ accepted by Meta to=${phone} mode=${templateName ? `template:${templateName}` : 'text'} messageId=${metaData.messages[0].id} (note: delivery is confirmed asynchronously via webhook status)`);
        } else {
          console.error('[Meta WhatsApp] Error:', JSON.stringify(metaData));
          metaResult = { success: false, error: metaData.error?.message || 'Meta API error', details: metaData };
        }
      }
    } catch (err) {
      console.error('[Meta WhatsApp] Exception:', err.message);
      metaResult = { success: false, error: err.message };
    }

    if (!metaResult.success) {
      const metaCode = metaResult.details?.error?.code;
      const isWindowError = metaCode === 131047 || /24 ?hours|re-engagement|outside.*window/i.test(metaResult.error || '');
      console.error(`[WhatsApp Send][app.js] ❌ FAILED to=${phone} mode=${templateName ? `template:${templateName}` : 'text'} error=${metaResult.error} metaCode=${metaCode ?? 'n/a'}${isWindowError ? ' (24h customer-service window closed — plain text not allowed; use an approved template or wait for the customer to reply)' : ''}`);
      try {
        await recordDebugLog('whatsapp_send_failed', {
          phone,
          templateName: templateName || null,
          mode: templateName ? 'template' : 'text',
          error: metaResult.error || null,
          code: metaCode ?? null,
          windowClosed: isWindowError,
          details: metaResult.details || null
        });
      } catch (logErr) {
        console.warn('[WhatsApp Send][app.js] recordDebugLog failed:', logErr.message);
      }
      return res.status(400).json({
        error: metaResult.error || 'Meta WhatsApp API delivery failed',
        code: metaCode ?? null,
        details: metaResult.details,
        metaResult
      });
    }

    function getReadableTemplateBody(tName, tParams = [], lName = '', cName = '') {
      const p1 = (tParams && tParams[0]) || lName || 'Contact';
      const p2 = (tParams && tParams[1]) || cName || 'your organization';

      switch (tName) {
        case 'hello_world':
          return 'Welcome and congratulations!! This message demonstrates your ability to send a WhatsApp message notification from the Cloud API, hosted by Meta. Thank you for taking the time to test with us.';
        case 'audit_followup':
          return `Hi ${p1} 👋 Wanted to check in on your audit.`;
        case 'new_lead_dreamsdesign':
          return `Hi ${p1}, thank you for reaching out to Dreamsdesign. We've received your request for ${p2}.`;
        case 'lead_welcome_confirmation':
          return `Hi ${p1}, welcome to ${p2}! We look forward to connecting with you.`;
        default:
          if (tParams && tParams.length > 0) {
            return `Hi ${p1}, sending ${tName.replace(/_/g, ' ')} for ${p2}.`;
          }
          return `[Template: ${tName}]`;
      }
    }

    const finalBody = message || getReadableTemplateBody(templateName, finalParams, leadName, companyName);
    await recordDebugLog("outbound_attempt", { leadId: lead?.id || leadId || null, phone, message: finalBody, templateName });

    // Upsert conversation & insert message into PostgreSQL
    let convId = null;
    try {
      const cleanDigits = phone.replace(/\D/g, '');
      const last10 = cleanDigits.length > 10 ? cleanDigits.slice(-10) : cleanDigits;
      let convRes = await db.query(
        `SELECT id FROM whatsapp_conversations
          WHERE (lead_id IS NOT NULL AND lead_id = $1)
             OR wa_phone_number = $2
             OR phone = $2
             OR ($3 <> '' AND REPLACE(REPLACE(REPLACE(COALESCE(phone, wa_phone_number, ''), '+', ''), '-', ''), ' ', '') LIKE '%' || $3)
          ORDER BY id DESC LIMIT 1`,
        [lead?.id || leadId || 0, phone, last10]
      );
      if (convRes.rows[0]) {
        convId = convRes.rows[0].id;
        await db.query(
          `UPDATE whatsapp_conversations
              SET state = 'outbound_sent',
                  last_message = $1,
                  last_message_at = NOW(),
                  lead_id = COALESCE(lead_id, $2),
                  phone = COALESCE(phone, $3),
                  wa_phone_number = COALESCE(wa_phone_number, $3),
                  updated_at = NOW()
            WHERE id = $4`,
          [finalBody.trim(), lead?.id || leadId || null, phone, convId]
        );
      } else {
        let newConv = await db.query(
          `INSERT INTO whatsapp_conversations (lead_id, phone, wa_phone_number, last_message, state, status, last_message_at, created_at, updated_at)
           VALUES ($1, $2, $2, $3, 'outbound_sent', 'Active', NOW(), NOW(), NOW()) RETURNING id`,
          [lead?.id || leadId || null, phone, finalBody.trim()]
        );
        convId = newConv.rows[0]?.id;
      }
    } catch (cErr) {
      console.error('Error upserting whatsapp_conversations:', cErr.message);
    }

    let savedMsg = null;
    if (convId) {
      await recordDebugLog("save_attempt", { leadId: lead?.id || leadId || null, conversationId: convId, direction: "outbound", content: finalBody.trim() });
      try {
        const r = await db.query(
          `INSERT INTO whatsapp_messages (conversation_id, lead_id, phone, direction, content, body, meta_message_id, wa_message_id, status, sent_at, timestamp, created_at)
           VALUES ($1, $2, $3, 'outbound', $4, $4, $5, $5, 'sent', NOW(), NOW(), NOW()) RETURNING *`,
          [convId, lead?.id || leadId || null, phone, finalBody.trim(), metaResult.messageId || null]
        );
        savedMsg = r.rows[0];
        await recordDebugLog("save_success", savedMsg);
      } catch (mErr) {
        console.error('Error inserting whatsapp_messages:', mErr.message);
        await recordDebugLog("save_error", { error: mErr.message });
      }
    }

    res.json({
      success: true,
      message: savedMsg || { id: Date.now(), content: finalBody, direction: 'outbound', sentAt: new Date().toISOString() },
      simulated: metaResult.simulated || false,
      metaResult
    });
  } catch (err) {
    await recordDebugLog("save_error", { error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// GET /api/whatsapp/messages/:id — Get conversation history for a conversation or lead
app.get(['/api/whatsapp/messages/:id', '/api/whatsapp/messages/:leadId', '/api/useGetWhatsAppMessages'], async (req, res) => {
  try {
    const rawId = req.params.id || req.params.leadId || req.query.id || req.query.leadId;
    if (!rawId || rawId === 'undefined' || rawId === 'null' || isNaN(Number(rawId))) {
      return res.json({ messages: [] });
    }
    const targetId = Number(rawId);

    const q = `
      SELECT 
        m.id,
        m.conversation_id as "conversationId",
        m.lead_id as "leadId",
        m.direction,
        COALESCE(m.content, m.body, '') as content,
        COALESCE(m.body, m.content, '') as body,
        m.template_name as "templateName",
        COALESCE(m.meta_message_id, m.wa_message_id, '') as "metaMessageId",
        COALESCE(m.wa_message_id, m.meta_message_id, '') as "waMessageId",
        m.status,
        COALESCE(m.sent_at, m.timestamp, NOW()) as "sentAt",
        COALESCE(m.timestamp, m.sent_at, NOW()) as "timestamp"
      FROM whatsapp_messages m
      WHERE m.conversation_id = $1 
         OR m.lead_id = $1
         OR m.conversation_id IN (SELECT wc.id FROM whatsapp_conversations wc WHERE wc.lead_id = $1)
         OR m.lead_id IN (SELECT wc.lead_id FROM whatsapp_conversations wc WHERE wc.id = $1)
         OR REPLACE(REPLACE(REPLACE(m.phone, '+', ''), '-', ''), ' ', '') LIKE '%' || COALESCE((
            SELECT REPLACE(REPLACE(REPLACE(wc.phone, '+', ''), '-', ''), ' ', '') 
            FROM whatsapp_conversations wc WHERE wc.id = $1 LIMIT 1
         ), '___NONE___')
         OR REPLACE(REPLACE(REPLACE(m.phone, '+', ''), '-', ''), ' ', '') LIKE '%' || COALESCE((
            SELECT REPLACE(REPLACE(REPLACE(l.phone, '+', ''), '-', ''), ' ', '') 
            FROM leads l WHERE l.id = $1 LIMIT 1
         ), '___NONE___')
      ORDER BY COALESCE(m.sent_at, m.timestamp, NOW()) ASC LIMIT 300;
    `;

    const result = await db.query(q, [targetId]);

    // Marker 6 Debug Log
    console.log("===== FETCHING MESSAGES FOR CONVERSATION =====", targetId);
    console.log("MESSAGES RETURNED:", result.rows.length, result.rows.map(m => ({ id: m.id, direction: m.direction, content: m.content })));

    res.json({ messages: result.rows });
  } catch (err) {
    console.error('[GET whatsapp messages error]:', err.message);
    res.json({ messages: [] });
  }
});




// ─── WHATSAPP ROUTES: All registered via registerWhatsAppRoutes(app, resolveUserId) below ───

// ─── GOOGLE OAUTH ROUTES ───────────────────────────────────────────────────

// GET /api/auth/google — Redirect to Google OAuth consent screen
app.get('/api/auth/google', (req, res) => {
  try {
    const clientId = process.env.GOOGLE_CLIENT_ID;
    const redirectUri = process.env.GOOGLE_REDIRECT_URI || 'https://aura-ai-six-beta.vercel.app/api/auth/google/callback';
    const scope = encodeURIComponent('openid profile email');

    if (!clientId) {
      console.warn('[Google Auth] GOOGLE_CLIENT_ID not set');
      return res.redirect('/login?error=google_not_configured');
    }

    const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=${scope}&access_type=offline&prompt=consent`;

    console.log('[Google Auth] Redirecting user to Google OAuth consent screen');
    res.redirect(authUrl);
  } catch (err) {
    console.error('[Google Auth] Redirect Error:', err.message);
    res.redirect('/login?error=oauth_init_failed');
  }
});

// GET /api/auth/google/callback — Google OAuth Callback
app.get('/api/auth/google/callback', async (req, res) => {
  try {
    const { code } = req.query;
    if (!code) {
      console.warn('[Google Auth Callback] Missing authorization code');
      return res.redirect('/login?error=missing_code');
    }

    const clientId = process.env.GOOGLE_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
    const redirectUri = process.env.GOOGLE_REDIRECT_URI || 'https://aura-ai-six-beta.vercel.app/api/auth/google/callback';

    // 1. Exchange code for tokens
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code'
      })
    });

    if (!tokenRes.ok) {
      const errText = await tokenRes.text();
      console.error('[Google Auth Callback] Token exchange failed:', errText);
      return res.redirect('/login?error=token_exchange_failed');
    }

    const tokens = await tokenRes.json();

    // 2. Fetch user profile from Google
    const userRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${tokens.access_token}` }
    });

    if (!userRes.ok) {
      console.error('[Google Auth Callback] Failed to fetch Google user profile');
      return res.redirect('/login?error=profile_fetch_failed');
    }

    const googleUser = await userRes.json();
    console.log('[Google Auth Callback] Google user profile fetched:', googleUser.email);

    const email = googleUser.email;
    const firstName = googleUser.given_name || googleUser.name?.split(' ')[0] || '';
    const lastName = googleUser.family_name || googleUser.name?.split(' ').slice(1).join(' ') || '';

    // 3. Upsert user in PostgreSQL users table
    if (email) {
      try {
        await db.query(`
          INSERT INTO users (email, first_name, last_name, updated_at)
          VALUES ($1, $2, $3, NOW())
          ON CONFLICT (email)
          DO UPDATE SET
            first_name = COALESCE(EXCLUDED.first_name, users.first_name),
            last_name = COALESCE(EXCLUDED.last_name, users.last_name),
            updated_at = NOW()
        `, [email, firstName, lastName]);
        console.log(`[Google Auth Callback] ✅ Successfully upserted user in PostgreSQL: ${email}`);
      } catch (dbErr) {
        console.error('[Google Auth Callback] Database upsert error:', dbErr.message);
      }
    }

    // 4. Set session cookies via native HTTP Header (to avoid res.cookie function error)
    const isProd = process.env.NODE_ENV === 'production';
    const cookieOpts = isProd ? 'Secure; SameSite=None' : 'SameSite=Lax';
    res.setHeader('Set-Cookie', [
      `aura_user_email=${encodeURIComponent(email)}; Path=/; Max-Age=2592000; ${cookieOpts}`,
      `user_email=${encodeURIComponent(email)}; Path=/; Max-Age=2592000; ${cookieOpts}`
    ]);

    res.redirect(`/?google_success=true&email=${encodeURIComponent(email)}`);
  } catch (err) {
    console.error('[Google Auth Callback] Fatal Error:', err.message);
    res.redirect('/login?error=auth_failed');
  }
});

// POST /api/auth/google/token — Handle Google One Tap / Credential Token
app.post('/api/auth/google/token', async (req, res) => {
  try {
    const { credential } = req.body || {};
    if (!credential) {
      return res.status(400).json({ error: 'Missing credential token' });
    }

    // Verify token with Google
    const verifyRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${credential}`);
    if (!verifyRes.ok) {
      return res.status(400).json({ error: 'Invalid Google credential token' });
    }

    const payload = await verifyRes.json();
    const email = payload.email;
    const firstName = payload.given_name || payload.name?.split(' ')[0] || '';
    const lastName = payload.family_name || payload.name?.split(' ').slice(1).join(' ') || '';

    if (!email) {
      return res.status(400).json({ error: 'No email found in Google token' });
    }

    try {
      await db.query(`
        INSERT INTO users (email, first_name, last_name, updated_at)
        VALUES ($1, $2, $3, NOW())
        ON CONFLICT (email)
        DO UPDATE SET
          first_name = COALESCE(EXCLUDED.first_name, users.first_name),
          last_name = COALESCE(EXCLUDED.last_name, users.last_name),
          updated_at = NOW()
      `, [email, firstName, lastName]);
    } catch (dbErr) {
      console.warn('[Google Token Auth] DB upsert warning:', dbErr.message);
    }

    const isProd = process.env.NODE_ENV === 'production';
    const cookieOpts = isProd ? 'Secure; SameSite=None' : 'SameSite=Lax';
    res.setHeader('Set-Cookie', [
      `aura_user_email=${encodeURIComponent(email)}; Path=/; Max-Age=2592000; ${cookieOpts}`,
      `user_email=${encodeURIComponent(email)}; Path=/; Max-Age=2592000; ${cookieOpts}`
    ]);

    res.json({
      success: true,
      user: { email, firstName, lastName }
    });
  } catch (err) {
    console.error('[Google Token Auth] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Automations API (trigger-based WhatsApp sequences, powered by Gemini) ──────
automationsApi.registerAutomationRoutes(app, resolveUserId);

// ── Agent Hub API (Scout, Sales, Follow-up, Brain, Lead Hunter) ───────────────
agentHubApi.registerAgentHubRoutes(app, resolveUserId);

// ── Email Replies API (IMAP-polled replies to sent outreach emails) ───────────
const emailRepliesApi = require('./email-replies');
emailRepliesApi.registerEmailReplyRoutes(app, resolveUserId);

// ── WhatsApp API (Meta Cloud API, Messages, Conversations, Settings, Webhooks) ─
const whatsappApi = require('./whatsapp');
whatsappApi.registerWhatsAppRoutes(app, resolveUserId);

// ── Lead Lists, Not-Qualified, Dead-Pool & Website Check APIs ──────────────────
let globalWhcStatus = {
  running: false,
  total: 0,
  checked: 0,
  working: 0,
  dead: 0,
  counts: { working: 0, dead: 0 },
  finishedAt: null
};

async function runRealWebsiteCheck(onlyDead = false) {
  if (globalWhcStatus.running) return;
  globalWhcStatus.running = true;
  globalWhcStatus.total = 0;
  globalWhcStatus.checked = 0;
  globalWhcStatus.working = 0;
  globalWhcStatus.dead = 0;
  globalWhcStatus.counts = { working: 0, dead: 0 };
  globalWhcStatus.finishedAt = null;

  try {
    const query = onlyDead
      ? `SELECT id, website FROM leads WHERE (COALESCE(is_dead_website, false) = true OR LOWER(COALESCE(website_status, '')) IN ('dead', 'offline', 'error')) AND website IS NOT NULL AND website != ''`
      : `SELECT id, website FROM leads WHERE website IS NOT NULL AND website != ''`;
    const r = await db.query(query);
    const leads = r.rows || [];
    globalWhcStatus.total = leads.length;

    if (leads.length === 0) {
      globalWhcStatus.running = false;
      globalWhcStatus.finishedAt = new Date().toISOString();
      return;
    }

    setImmediate(async () => {
      let workingCount = 0;
      let deadCount = 0;

      for (let i = 0; i < leads.length; i++) {
        const lead = leads[i];
        let isDead = false;
        let status = 'live';

        if (!lead.website || lead.website.trim().length === 0) {
          isDead = true;
          status = 'dead';
        } else {
          try {
            const rawUrl = lead.website.trim();
            const targetUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 6000);
            const checkRes = await fetch(targetUrl, { method: 'HEAD', redirect: 'follow', signal: controller.signal }).catch(() => null);
            clearTimeout(timer);

            if (!checkRes || checkRes.status >= 400) {
              const controller2 = new AbortController();
              const timer2 = setTimeout(() => controller2.abort(), 6000);
              const getRes = await fetch(targetUrl, { method: 'GET', redirect: 'follow', signal: controller2.signal }).catch(() => null);
              clearTimeout(timer2);

              if (!getRes || getRes.status >= 400) {
                isDead = true;
                status = 'dead';
              }
            }
          } catch (e) {
            isDead = true;
            status = 'dead';
          }
        }

        if (isDead) {
          deadCount++;
        } else {
          workingCount++;
        }

        await db.query(
          `UPDATE leads SET is_dead_website = $1, website_status = $2 WHERE id = $3`,
          [isDead, status, lead.id]
        ).catch(() => {});

        globalWhcStatus.checked = i + 1;
        globalWhcStatus.working = workingCount;
        globalWhcStatus.dead = deadCount;
        globalWhcStatus.counts = { working: workingCount, dead: deadCount };
      }

      globalWhcStatus.running = false;
      globalWhcStatus.finishedAt = new Date().toISOString();
    });
  } catch (err) {
    console.error('Website check background error:', err.message);
    globalWhcStatus.running = false;
    globalWhcStatus.finishedAt = new Date().toISOString();
  }
}

app.get(['/api/leads/not-qualified', '/api/useGetNotQualifiedLeads'], async (req, res) => {
  try {
    const limit = Number(req.query.limit || 500);
    let r = { rows: [] };
    try {
      r = await db.query(
        `SELECT * FROM leads 
         WHERE COALESCE(is_fake, false) = true 
            OR LOWER(COALESCE(status, '')) IN ('not_qualified', 'unqualified', 'opted_out', 'fake')
         ORDER BY id DESC LIMIT $1`,
        [limit]
      );
    } catch (dbErr) {
      console.warn('Fallback query for not-qualified leads:', dbErr.message);
      r = await db.query(
        `SELECT * FROM leads 
         WHERE LOWER(COALESCE(status, '')) IN ('not_qualified', 'unqualified', 'opted_out', 'fake')
         ORDER BY id DESC LIMIT $1`,
        [limit]
      ).catch(() => ({ rows: [] }));
    }
    return res.json({ data: r.rows || [], total: (r.rows || []).length });
  } catch (err) {
    return res.json({ data: [], total: 0 });
  }
});

app.get(['/api/leads/dead-pool', '/api/useGetDeadPoolLeads'], async (req, res) => {
  try {
    const limit = Number(req.query.limit || 500);
    let r = { rows: [] };
    try {
      r = await db.query(
        `SELECT * FROM leads 
         WHERE COALESCE(is_dead_website, false) = true 
            OR LOWER(COALESCE(website_status, '')) IN ('dead', 'offline', 'error')
         ORDER BY id DESC LIMIT $1`,
        [limit]
      );
    } catch (dbErr) {
      console.warn('Fallback query for dead-pool leads:', dbErr.message);
      r = { rows: [] };
    }
    return res.json({ leads: r.rows || [], total: (r.rows || []).length });
  } catch (err) {
    return res.json({ leads: [], total: 0 });
  }
});

app.post(['/api/leads/dead-pool/recheck', '/api/useRecheckDeadPool'], async (req, res) => {
  if (globalWhcStatus.running) {
    return res.json({ started: true, already_running: true });
  }
  runRealWebsiteCheck(true);
  res.json({ started: true, message: 'Recheck initiated' });
});

app.post(['/api/leads/website-check/run', '/api/useStartWebsiteCheck'], async (req, res) => {
  if (globalWhcStatus.running) {
    return res.json({ started: true, already_running: true });
  }
  runRealWebsiteCheck(false);
  res.json({ started: true, already_running: false });
});

app.get(['/api/leads/website-check/status', '/api/useGetWebsiteCheckStatus'], async (req, res) => {
  res.json(globalWhcStatus);
});

app.get(['/api/lead-lists', '/api/useGetLeadLists'], async (req, res) => {
  try {
    const r = await db.query(
      `SELECT ll.id, ll.name, ll.description, ll.created_at as "createdAt", 
              COUNT(lli.lead_id)::int as "leadCount"
       FROM lead_lists ll
       LEFT JOIN lead_list_items lli ON lli.list_id = ll.id
       GROUP BY ll.id ORDER BY ll.created_at DESC`
    );
    res.json(r.rows || []);
  } catch (err) {
    res.json([]);
  }
});

app.post(['/api/lead-lists', '/api/useCreateLeadList'], async (req, res) => {
  try {
    const { name, title, description, leadIds } = req.body;
    const listName = name || title || 'New List';
    const ins = await db.query(
      `INSERT INTO lead_lists (name, description) VALUES ($1, $2) RETURNING id, name, description, created_at as "createdAt"`,
      [listName, description || '']
    );
    const newList = ins.rows[0];
    if (Array.isArray(leadIds) && leadIds.length > 0) {
      for (const lid of leadIds) {
        await db.query(
          `INSERT INTO lead_list_items (list_id, lead_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          [newList.id, lid]
        );
      }
    }
    res.json(newList);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/lead-lists/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const r = await db.query(`SELECT id, name, description, created_at as "createdAt" FROM lead_lists WHERE id = $1`, [id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'List not found' });
    const leadsRes = await db.query(
      `SELECT l.* FROM leads l JOIN lead_list_items lli ON lli.lead_id = l.id WHERE lli.list_id = $1`,
      [id]
    );
    res.json({ ...r.rows[0], leads: leadsRes.rows || [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/lead-lists/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    await db.query(`DELETE FROM lead_lists WHERE id = $1`, [id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/lead-lists/:id/leads', async (req, res) => {
  try {
    const listId = Number(req.params.id);
    const { leadIds } = req.body;
    if (Array.isArray(leadIds)) {
      for (const lid of leadIds) {
        await db.query(
          `INSERT INTO lead_list_items (list_id, lead_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          [listId, lid]
        );
      }
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/lead-lists/:id/leads/:leadId', async (req, res) => {
  try {
    const listId = Number(req.params.id);
    const leadId = Number(req.params.leadId);
    await db.query(`DELETE FROM lead_list_items WHERE list_id = $1 AND lead_id = $2`, [listId, leadId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Register WhatsApp routes from whatsapp.js
registerWhatsAppRoutes(app, resolveUserId);


// Auto-regenerate legacy email drafts on startup
async function autoRegenerateOldDrafts() {
  try {
    const draftsRes = await db.query("SELECT o.*, l.first_name, l.last_name, l.company, l.industry, l.designation FROM outreach_emails o LEFT JOIN leads l ON o.lead_id = l.id WHERE o.status = 'draft' AND (o.body LIKE '%pitch deck%' OR o.body LIKE '%finds you well%' OR o.body LIKE '%Aura AI Growth Team%')");
    const drafts = draftsRes.rows || [];
    if (drafts.length > 0) {
      console.log(`[Auto-Regenerate] Updating ${drafts.length} legacy email drafts to Skinnonest template…`);
      for (const draft of drafts) {
        const lead = {
          first_name: draft.first_name || draft.to_name,
          company: draft.company,
          industry: draft.industry,
          designation: draft.designation
        };
        const emailContent = await generateSkinnonestOutreachEmail(lead);
        await db.query(
          `UPDATE outreach_emails SET subject = $1, body = $2, updated_at = NOW() WHERE id = $3`,
          [emailContent.subject, emailContent.body, draft.id]
        );
      }
      console.log(`[Auto-Regenerate] ✅ ${drafts.length} drafts updated successfully.`);
    }
  } catch (err) {
    console.warn('[Auto-Regenerate] Notice:', err.message);
  }
}
setTimeout(() => autoRegenerateOldDrafts(), 3000);

module.exports = app;



