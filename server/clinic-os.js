/**
 * Clinic OS — additive module.
 *
 * This is the ORBIT prototype's clinic workflow, implemented against the Aura AI
 * database. Nothing here reads or writes an existing table destructively: the
 * module owns the `clinic_*` tables and optionally references `leads` as the
 * patient directory.
 */
const express = require('express');
const nodemailer = require('nodemailer');
const db = require('./db');
const { cleanEnglishName, cleanEnglishTreatment, transliterateIndic } = require('./call-utils');
const {
  sendWhatsAppMessage,
  ensureWhatsAppSchema,
  findOrCreateWhatsAppConversation,
  persistWhatsAppMessage,
  findLeadIdByPhone,
  extractWhatsAppMessageText,
  phoneLast10,
} = require('./whatsapp');
const { updateContactName } = require('./contact-name');
const {
  resolveCalBookingUid,
  createCalBooking,
  rescheduleCalBooking,
  cancelCalBooking,
} = require('./cal-service');
const {
  normalizeBranch,
  isValidBranch,
  parseBranchFromNotes,
  parseProviderFromNotes,
  parseServiceFromNotes,
  resolveBranch,
  resolveProvider,
  resolveConcern,
  resolveSource,
  resolveBookingFields,
  bookingMetadata,
  isSkinnonestBooking,
} = require('./booking-metadata');
const {
  phoneLast10: callPhoneLast10,
  pickCallForAppointment,
} = require('./appointment-call-match');
const { normalizeRole, isAdminRole, canAccessClinicApi } = require('./permissions');
const { sendMetaMessage, replyToMetaComment, syncInstagramComments, syncFacebookComments, syncMetaOmnichannel } = require('./meta');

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

function normalizePatientName(raw) {
  if (!raw) return 'Unnamed patient';
  let str = String(raw).trim();
  if (!str) return 'Unnamed patient';
  // Remove common prefixes
  str = str.replace(/^(my name is|mera naam|mera nam|name is|this is|i am|main)\s+/i, '');
  str = str.replace(/^(mr\.?|mrs\.?|ms\.?|dr\.?|prof\.?)\s+/i, '');
  // Remove " Patient" suffix (case insensitive)
  str = str.replace(/\s+patient$/i, '');
  // Clean up
  str = cleanEnglishName(str);
  return str || 'Unnamed patient';
}

const router = express.Router();

// ---------------------------------------------------------------------------
// Auth: same cookie the rest of the app uses, with the same ?email= fallback
// the leads API accepts so the module also works in preview deployments.
// ---------------------------------------------------------------------------
async function requireUser(req, res, next) {
  try {
    const match = /(?:^|;\s*)aura_user_email=([^;]+)/.exec(req.headers.cookie || '');
    let email = match ? decodeURIComponent(match[1]) : null;
    if (!email && req.query.email) email = String(req.query.email);
    if (!email && req.body && req.body.email) email = String(req.body.email);

    if (email) {
      const u = await db.query('SELECT id, first_name, last_name, email, username, role FROM users WHERE LOWER(email) = LOWER($1)', [email.trim()]);
      if (u.rows.length > 0) {
        req.user = u.rows[0];
        req.user.accessRole = normalizeRole(req.user.role, req.user);
        // Leaders / Executives may only use the clinic modules on the allowlist.
        if (!isAdminRole(req.user.accessRole) && !canAccessClinicApi(req.method, req.originalUrl)) {
          return res.status(403).json({
            error: 'You do not have access to this feature',
            code: 'ROLE_FORBIDDEN',
          });
        }
        return next();
      }
    }

    // Fallback to first user in system so clinic OS works seamlessly in preview/dev
    const firstUser = await db.query('SELECT id, first_name, last_name, email, username, role FROM users ORDER BY id ASC LIMIT 1');
    if (firstUser.rows.length > 0) {
      req.user = firstUser.rows[0];
      req.user.accessRole = normalizeRole(req.user.role, req.user);
      if (!isAdminRole(req.user.accessRole) && !canAccessClinicApi(req.method, req.originalUrl)) {
        return res.status(403).json({
          error: 'You do not have access to this feature',
          code: 'ROLE_FORBIDDEN',
        });
      }
      return next();
    }

    res.status(401).json({ error: 'Unauthenticated' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

// ---------------------------------------------------------------------------
// Schema. Production-safe: CREATE IF NOT EXISTS + ADD COLUMN IF NOT EXISTS.
// ---------------------------------------------------------------------------
let schemaReady = null;
function ensureSchema() {
  if (schemaReady) return schemaReady;
  schemaReady = db.query(`
    CREATE TABLE IF NOT EXISTS clinic_appointments (
      id SERIAL PRIMARY KEY,
      user_id INT REFERENCES users(id) ON DELETE CASCADE,
      lead_id INT,
      patient_name TEXT NOT NULL,
      patient_name_original TEXT,
      patient_name_english TEXT,
      patient_name_source TEXT DEFAULT 'import',
      phone TEXT,
      treatment TEXT,
      branch TEXT,
      provider TEXT,
      concern TEXT,
      source TEXT,
      call_id INT,
      booking_metadata JSONB,
      external_uri TEXT,
      booking_created_at TIMESTAMPTZ,
      starts_at TIMESTAMPTZ NOT NULL,
      duration_min INT DEFAULT 45,
      status TEXT DEFAULT 'booked',
      notes TEXT,
      amount NUMERIC DEFAULT 0,
      reminder_sent_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS clinic_appointments_user_start_idx
      ON clinic_appointments (user_id, starts_at);

    CREATE TABLE IF NOT EXISTS clinic_tasks (
      id SERIAL PRIMARY KEY,
      user_id INT REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      detail TEXT,
      priority TEXT DEFAULT 'normal',
      status TEXT DEFAULT 'open',
      due_at TIMESTAMPTZ,
      href TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS clinic_tasks_user_status_idx ON clinic_tasks (user_id, status);

    CREATE TABLE IF NOT EXISTS clinic_notes (
      id SERIAL PRIMARY KEY,
      user_id INT REFERENCES users(id) ON DELETE CASCADE,
      lead_id INT,
      kind TEXT DEFAULT 'note',
      title TEXT,
      body TEXT,
      meta JSONB DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS clinic_notes_user_lead_idx ON clinic_notes (user_id, lead_id);

    CREATE TABLE IF NOT EXISTS clinic_packages (
      id SERIAL PRIMARY KEY,
      user_id INT REFERENCES users(id) ON DELETE CASCADE,
      lead_id INT,
      name TEXT NOT NULL,
      total_sessions INT DEFAULT 1,
      used_sessions INT DEFAULT 0,
      amount NUMERIC DEFAULT 0,
      paid_amount NUMERIC DEFAULT 0,
      status TEXT DEFAULT 'active',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS clinic_packages_user_lead_idx ON clinic_packages (user_id, lead_id);

    CREATE TABLE IF NOT EXISTS clinic_reviews (
      id SERIAL PRIMARY KEY,
      user_id INT REFERENCES users(id) ON DELETE CASCADE,
      lead_id INT,
      author TEXT,
      rating INT DEFAULT 5,
      channel TEXT DEFAULT 'Google',
      body TEXT,
      status TEXT DEFAULT 'new',
      reply TEXT,
      branch TEXT,
      source_url TEXT,
      external_id TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS clinic_seed_state (
      id SERIAL PRIMARY KEY,
      user_id INT UNIQUE REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS clinic_settings (
      id SERIAL PRIMARY KEY,
      user_id INT UNIQUE REFERENCES users(id) ON DELETE CASCADE,
      clinic_name TEXT,
      branches JSONB DEFAULT '[]'::jsonb,
      treatments JSONB DEFAULT '[]'::jsonb,
      hours JSONB DEFAULT '{}'::jsonb,
      ai_notes TEXT,
      consent JSONB DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS clinic_playbooks (
      id SERIAL PRIMARY KEY,
      user_id INT REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      channel TEXT DEFAULT 'call',
      stage TEXT,
      body TEXT,
      active BOOLEAN DEFAULT TRUE,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS clinic_playbooks_user_idx ON clinic_playbooks (user_id, active);

    CREATE TABLE IF NOT EXISTS clinic_audit (
      id SERIAL PRIMARY KEY,
      user_id INT REFERENCES users(id) ON DELETE CASCADE,
      action TEXT,
      entity TEXT,
      entity_id TEXT,
      detail TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS clinic_audit_user_idx ON clinic_audit (user_id, created_at DESC);

    ALTER TABLE clinic_appointments ADD COLUMN IF NOT EXISTS amount NUMERIC DEFAULT 0;
    ALTER TABLE clinic_appointments ADD COLUMN IF NOT EXISTS reminder_sent_at TIMESTAMPTZ;
    ALTER TABLE clinic_appointments ADD COLUMN IF NOT EXISTS provider TEXT;
    ALTER TABLE clinic_appointments ADD COLUMN IF NOT EXISTS concern TEXT;
    ALTER TABLE clinic_appointments ADD COLUMN IF NOT EXISTS source TEXT;
    ALTER TABLE clinic_appointments ADD COLUMN IF NOT EXISTS call_id INT;
    ALTER TABLE clinic_appointments ADD COLUMN IF NOT EXISTS booking_metadata JSONB;
    ALTER TABLE clinic_appointments ADD COLUMN IF NOT EXISTS external_uri TEXT;
    ALTER TABLE clinic_appointments ADD COLUMN IF NOT EXISTS booking_created_at TIMESTAMPTZ;
    CREATE INDEX IF NOT EXISTS clinic_appointments_external_uri_idx ON clinic_appointments (external_uri);
    ALTER TABLE clinic_notes ADD COLUMN IF NOT EXISTS meta JSONB DEFAULT '{}'::jsonb;

    -- Resolved booking fields are stored on the synced booking row so branch /
    -- provider / source do not have to be re-derived (or guessed) on read.
    ALTER TABLE calendly_events ADD COLUMN IF NOT EXISTS metadata JSONB;
    ALTER TABLE calendly_events ADD COLUMN IF NOT EXISTS resolved_branch TEXT;
    ALTER TABLE calendly_events ADD COLUMN IF NOT EXISTS resolved_provider TEXT;
    ALTER TABLE calendly_events ADD COLUMN IF NOT EXISTS resolved_concern TEXT;
    ALTER TABLE calendly_events ADD COLUMN IF NOT EXISTS resolved_source TEXT;
    ALTER TABLE calendly_events ADD COLUMN IF NOT EXISTS interaction_id TEXT;
    ALTER TABLE calendly_events ADD COLUMN IF NOT EXISTS call_id INT;
    ALTER TABLE calendly_events ADD COLUMN IF NOT EXISTS booking_created_at TIMESTAMPTZ;

    -- Visits table (actual completed visits, distinct from appointments/bookings)
    CREATE TABLE IF NOT EXISTS clinic_visits (
      id SERIAL PRIMARY KEY,
      user_id INT REFERENCES users(id) ON DELETE CASCADE,
      lead_id INT,
      patient_name TEXT,
      phone TEXT,
      branch TEXT,
      provider TEXT,
      visit_type TEXT, -- 'consultation' | 'treatment' | 'follow_up'
      visit_date TIMESTAMPTZ NOT NULL,
      notes TEXT,
      outcome TEXT,
      next_steps TEXT,
      appointment_id INT, -- link to originating appointment if any
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS clinic_visits_user_date_idx ON clinic_visits (user_id, visit_date);
    CREATE INDEX IF NOT EXISTS clinic_visits_lead_idx ON clinic_visits (lead_id);
    ALTER TABLE clinic_packages ADD COLUMN IF NOT EXISTS paid_amount NUMERIC DEFAULT 0;
    ALTER TABLE clinic_reviews ADD COLUMN IF NOT EXISTS reply TEXT;
    ALTER TABLE clinic_reviews ADD COLUMN IF NOT EXISTS branch TEXT;
    ALTER TABLE clinic_reviews ADD COLUMN IF NOT EXISTS source_url TEXT;
    ALTER TABLE clinic_reviews ADD COLUMN IF NOT EXISTS external_id TEXT;
    CREATE UNIQUE INDEX IF NOT EXISTS clinic_reviews_external_id_idx ON clinic_reviews (user_id, external_id) WHERE external_id IS NOT NULL;

    -- Durable per-user/per-branch cursor so Google review backfills can resume
    -- across short Vercel serverless requests without losing pagination progress.
    CREATE TABLE IF NOT EXISTS clinic_review_sync_state (
      id SERIAL PRIMARY KEY,
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      branch TEXT NOT NULL,
      place_id TEXT NOT NULL,
      data_id TEXT,
      next_page_token TEXT,
      completed BOOLEAN DEFAULT FALSE,
      pages_fetched INT DEFAULT 0,
      reviews_fetched INT DEFAULT 0,
      total_reviews INT,
      rating NUMERIC,
      last_error TEXT,
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE (user_id, branch)
    );

    ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS provider TEXT DEFAULT 'plivo';
    ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS direction TEXT DEFAULT 'outbound';
    ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS from_phone TEXT;
    ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS recording_url TEXT;
    ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS sentiment TEXT;
    ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS outcome TEXT;
    ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS call_rate NUMERIC;
    ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS call_cost NUMERIC;
    ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS transcription_status TEXT DEFAULT 'pending';
    ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS transcription_error TEXT;
    ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS agent_name TEXT;
    ALTER TABLE ai_calls ADD COLUMN IF NOT EXISTS agent_user_id INT;

    -- WhatsApp inbox safety: inbound webhooks arrive from numbers that are not
    -- in leads, so these constraints must be relaxed or messages are dropped.
    ALTER TABLE whatsapp_conversations ADD COLUMN IF NOT EXISTS wa_phone_number TEXT;
    ALTER TABLE whatsapp_conversations ADD COLUMN IF NOT EXISTS phone TEXT;
    ALTER TABLE whatsapp_conversations ADD COLUMN IF NOT EXISTS last_message TEXT;
    ALTER TABLE whatsapp_conversations ADD COLUMN IF NOT EXISTS last_message_at TIMESTAMPTZ DEFAULT NOW();
    ALTER TABLE whatsapp_conversations ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();
    ALTER TABLE whatsapp_conversations ADD COLUMN IF NOT EXISTS unread_count INT DEFAULT 0;
    ALTER TABLE whatsapp_conversations ALTER COLUMN lead_id DROP NOT NULL;
    ALTER TABLE whatsapp_conversations ALTER COLUMN wa_phone_number DROP NOT NULL;
    ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS wa_message_id TEXT;
    ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS meta_message_id TEXT;
    ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS timestamp TIMESTAMPTZ;
    ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS sent_at TIMESTAMPTZ DEFAULT NOW();
    ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS body TEXT;
    ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'sent';
    CREATE INDEX IF NOT EXISTS whatsapp_messages_wa_id_idx ON whatsapp_messages (wa_message_id);
    CREATE INDEX IF NOT EXISTS whatsapp_messages_conversation_idx ON whatsapp_messages (conversation_id, sent_at);
  `);

  // Also run the shared WhatsApp guard (credentials table shape, indexes, etc.)
  ensureWhatsAppSchema().catch(() => {});

  // Auto-sync Cal.com consultation attendees into dedicated clinic patients
  syncCalPatients().catch(() => {});
  syncBulkCallsToAiCalls().catch(() => {});

  return schemaReady;
}

async function syncBulkCallsToAiCalls() {
  try {
    const attempts = await db.query(`
      SELECT ba.*, bc.name as contact_name, bc.company as contact_company, bc.phone_e164, bc.lead_id as bc_lead_id
        FROM bulk_attempts ba
        LEFT JOIN bulk_contacts bc ON bc.id = ba.contact_id
    `);

    for (const a of attempts.rows) {
      const raw = a.raw_json || {};
      const toPhone = a.phone_e164 || raw.user_contact || '';
      const fromPhone = raw.bot_contact_identifier || '+917965852999';
      const direction = raw.channel_direction || 'outbound';
      const interactionId = a.interaction_id || raw.interaction_id || a.request_id;

      const existing = await db.query(
        'SELECT id FROM ai_calls WHERE conversation_id = $1 OR call_sid = $2',
        [interactionId, a.request_id]
      );

      if (existing.rows.length === 0) {
        await db.query(`
          INSERT INTO ai_calls (
            lead_id, conversation_id, call_sid, to_phone, from_phone,
            lead_name, company_name, status, booking_type, duration_secs,
            transcript_summary, recording_url, sentiment, outcome, provider,
            direction, transcript, started_at, created_at, updated_at
          ) VALUES (
            $1, $2, $3, $4, $5,
            $6, $7, $8, 'bulk_campaign', $9,
            $10, $11, $12, $13, 'sarvam',
            $14, $15, COALESCE($16, NOW()), NOW(), NOW()
          )
        `, [
          a.bc_lead_id || null,
          interactionId,
          a.request_id,
          toPhone,
          fromPhone,
          a.contact_name || 'Patient',
          a.contact_company || 'Aura Clinic',
          a.call_status || 'completed',
          a.duration_sec || 0,
          a.summary,
          a.recording_url,
          a.sentiment || 'Neutral',
          a.outcome || 'booked',
          direction,
          a.transcript ? (typeof a.transcript === 'string' ? a.transcript : JSON.stringify(a.transcript)) : null,
          a.started_at
        ]);
      } else if (!existing.rows[0].transcript && a.transcript) {
        await db.query('UPDATE ai_calls SET transcript = $1 WHERE id = $2', [
          typeof a.transcript === 'string' ? a.transcript : JSON.stringify(a.transcript),
          existing.rows[0].id
        ]);
      }
    }
  } catch (err) {
    console.warn('[SyncBulkCalls warning]:', err.message);
  }
}

async function syncCalPatients() {
  try {
    const calInvitees = await db.query(`
      SELECT DISTINCT invitee_name, invitee_email, user_id, questions
        FROM calendly_events
       WHERE COALESCE(is_deleted, false) = false
         AND invitee_name IS NOT NULL
         AND TRIM(invitee_name) <> ''
    `);
    for (const inv of calInvitees.rows) {
      const rawName = (inv.invitee_name || 'Patient').trim();
      const parts = rawName.split(/\s+/);
      const first = parts[0] || 'Patient';
      const last = parts.slice(1).join(' ') || 'Patient';
      const patientEmail = cleanEmail(inv.invitee_email);
      const q = inv.questions && typeof inv.questions === 'object' ? inv.questions : {};
      let phone = q['Phone / WhatsApp'] || q['phone'] || null;
      if (!phone && inv.invitee_email && inv.invitee_email.includes('noemail+')) {
        const m = inv.invitee_email.match(/noemail\+(\d+)/);
        if (m) phone = `+91${m[1]}`;
      }

      let existing = null;
      if (patientEmail) {
        const ex = await db.query('SELECT id, pipeline_stage, phone FROM leads WHERE LOWER(email) = $1 LIMIT 1', [patientEmail.toLowerCase()]);
        if (ex.rows.length > 0) existing = ex.rows[0];
      }
      if (!existing && phone) {
        const last10 = String(phone).replace(/\D/g, '').slice(-10);
        if (last10.length === 10) {
          const ex = await db.query("SELECT id, pipeline_stage, phone FROM leads WHERE RIGHT(REGEXP_REPLACE(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = $1 LIMIT 1", [last10]);
          if (ex.rows.length > 0) existing = ex.rows[0];
        }
      }
      if (!existing) {
        const ex = await db.query('SELECT id, pipeline_stage, phone FROM leads WHERE LOWER(first_name) = LOWER($1) AND LOWER(last_name) = LOWER($2) LIMIT 1', [first, last]);
        if (ex.rows.length > 0) existing = ex.rows[0];
      }

      if (existing) {
        if (['Lead In', 'new'].includes(existing.pipeline_stage)) {
          await db.query("UPDATE leads SET pipeline_stage = 'Active Patient' WHERE id = $1", [existing.id]);
        }
        if (!existing.phone && phone) {
          await db.query("UPDATE leads SET phone = $1 WHERE id = $2", [phone, existing.id]);
        }
      } else {
        await db.query(`
          INSERT INTO leads (
            user_id, first_name, last_name, email, phone, company, country, designation, industry,
            pipeline_stage, status, source, created_at, updated_at
          ) VALUES (
            $1, $2, $3, $4, $5, 'Aura Laser & Cosmetic Clinic', 'India', 'Patient', 'Healthcare / Clinic',
            'Active Patient', 'Active', 'Cal.com Booking', NOW(), NOW()
          ) ON CONFLICT DO NOTHING
        `, [inv.user_id, first, last, patientEmail, phone]);
      }
    }
  } catch {
    // Non-fatal background sync
  }
}

router.use(async (_req, res, next) => {
  try { await ensureSchema(); next(); }
  catch (err) { console.error('[clinic-os] schema error:', err.message); res.status(500).json({ error: 'Clinic database not ready' }); }
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const CLINIC_STAGES = ['New Patient', 'Consultation', 'Treatment Plan', 'In Treatment', 'Active Care', 'Completed'];

function dayBounds(dateStr) {
  const d = dateStr ? new Date(dateStr) : new Date();
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return { start, end };
}

function safeDate(value) {
  const d = new Date(value);
  return isNaN(d.getTime()) ? null : d;
}

function mapCalRowToClinic(row) {
  const q = row.questions || {};
  let phone = q['Phone / WhatsApp'] || q['phone'] || '';
  if (!phone && row.invitee_email && row.invitee_email.includes('@sms.cal.com')) {
    const match = row.invitee_email.match(/^(\d+)/);
    if (match) phone = match[1];
  }
  const rawNotes = q['notes'] || q['Please provide a brief summary of your business & what it is that you do?'] || '';
  const bookingLike = {
    metadata: row.metadata || q.metadata || {},
    bookingFieldsResponses: q,
    description: rawNotes,
    event_name: row.event_name,
    source: 'cal.com',
  };

  // Stored resolved values win; otherwise derive from metadata/notes only.
  const isSkinnonest = /skinnonest/i.test(`${row.event_name || ''} ${row.resolved_concern || ''} ${row.resolved_provider || ''} ${JSON.stringify(row.metadata || {})}`);
  const branch = normalizeBranch(row.resolved_branch) || resolveBranch(bookingLike);
  let provider = row.resolved_provider || resolveProvider(bookingLike);
  let concern = row.resolved_concern || resolveConcern(bookingLike);
  const source = row.resolved_source || resolveSource(bookingLike);

  if (isSkinnonest) {
    if (!concern) concern = 'Skinnonest Makeup Artist Partnership';
    if (!provider) provider = 'Vishw';
  }

  let treatment = concern || cleanEnglishTreatment(row.event_name || 'Clinic Consultation');
  if (isSkinnonest && (!treatment || treatment === 'Clinic Consultation' || treatment.toLowerCase() === 'skinnonest')) {
    treatment = 'Skinnonest Makeup Artist Partnership';
  }

  const start = new Date(row.start_time);
  const end = row.end_time ? new Date(row.end_time) : new Date(start.getTime() + 30 * 60000);
  const durationMin = Math.max(15, Math.round((end.getTime() - start.getTime()) / 60000)) || 30;

  // Handle placeholder email
  const email = isPlaceholderEmail(row.invitee_email) ? '' : (row.invitee_email || '');

  return {
    id: row.id,
    user_id: row.user_id,
    lead_id: null,
    patient_name: cleanEnglishName(row.resolved_patient_name || row.invitee_name, 'Consultation Patient'),
    phone: phone,
    email: email,
    treatment: treatment,
    branch: branch || null,
    provider: provider || null,
    concern: concern || null,
    source: source,
    starts_at: row.start_time,
    ends_at: row.end_time,
    duration_min: durationMin,
    status: row.status || 'confirmed',
    amount: 0,
    notes: rawNotes,
    meeting_link: row.meeting_link || '',
    location: row.location || 'inperson',
    calendly_uri: row.calendly_uri,
    call_id: row.call_id || null,
    booking_metadata: row.metadata || q.metadata || null,
    interaction_id: row.interaction_id || resolveBookingFields(bookingLike).interactionId,
    _table: 'calendly_events',
    _row_id: row.id,
    booking_created_at: row.booking_created_at || null,
    created_at: row.booking_created_at || row.created_at,
    updated_at: row.created_at,
  };
}

async function loadCallIndex() {
  const callsRes = await db.query(
    `SELECT id, conversation_id, to_phone, lead_name, status, outcome, duration_secs,
            recording_url, transcript, transcript_summary, provider, started_at
       FROM ai_calls
      ORDER BY started_at DESC NULLS LAST, id DESC`
  );
  const byId = new Map();
  const byPhone = new Map();
  for (const c of callsRes.rows) {
    byId.set(Number(c.id), c);
    const last10 = callPhoneLast10(c.to_phone);
    if (!last10) continue;
    if (!byPhone.has(last10)) byPhone.set(last10, []);
    byPhone.get(last10).push(c);
  }
  return { byId, byPhone };
}

function callsForAppointment(appointment, callIndex) {
  const last10 = callPhoneLast10(appointment.phone);
  return callIndex.byPhone.get(last10) || [];
}

/**
 * Persist the call that actually booked each appointment. Only fills rows with
 * no call_id, so a manually linked call is never overwritten.
 */
async function linkBookingCalls(userId) {
  const [callIndex, calRes, clinicRes] = await Promise.all([
    loadCallIndex(),
    db.query(
      `SELECT * FROM calendly_events
        WHERE (user_id = $1 OR user_id IS NULL) AND COALESCE(is_deleted, false) = false AND call_id IS NULL`,
      [userId]
    ),
    db.query(
      `SELECT * FROM clinic_appointments
        WHERE (user_id = $1 OR user_id IS NULL) AND call_id IS NULL`,
      [userId]
    )
  ]);

  const updates = [];
  for (const row of calRes.rows) {
    const appt = mapCalRowToClinic(row);
    const call = pickCallForAppointment(appt, callsForAppointment(appt, callIndex));
    if (call) {
      updates.push(db.query('UPDATE calendly_events SET call_id = $1 WHERE id = $2 AND call_id IS NULL', [call.id, row.id]).catch(() => {}));
    }
  }
  for (const row of clinicRes.rows) {
    const appt = { ...row, _table: 'clinic_appointments' };
    const call = pickCallForAppointment(appt, callsForAppointment(appt, callIndex));
    if (call) {
      updates.push(db.query('UPDATE clinic_appointments SET call_id = $1 WHERE id = $2 AND call_id IS NULL', [call.id, row.id]).catch(() => {}));
    }
  }
  await Promise.all(updates);
  return updates.length;
}

async function tryQuery(sql, params) {
  try { return await db.query(sql, params); }
  catch (err) { console.warn('[clinic-os] optional query skipped:', err.message); return { rows: [] }; }
}

async function audit(userId, action, entity, entityId, detail) {
  try {
    await db.query(
      `INSERT INTO clinic_audit (user_id, action, entity, entity_id, detail)
       VALUES ($1,$2,$3,$4,$5)`,
      [userId, action, entity, entityId == null ? null : String(entityId), detail || null]
    );
  } catch (err) { console.warn('[clinic-os] audit skipped:', err.message); }
}

// ---------------------------------------------------------------------------
// GET /api/clinic/overview
// ---------------------------------------------------------------------------
router.get('/overview', requireUser, async (req, res) => {
  try {
    const userId = req.user.id;
    const { start, end } = dayBounds(req.query.date);
    const horizon = new Date(end); horizon.setDate(horizon.getDate() + 7);

    const [leads, pipeline, today, upcoming, tasks, packages, notes, apptToday, calls] = await Promise.all([
      db.query(
        `SELECT COUNT(*)::int AS n FROM leads l
          WHERE (l.user_id = $1 OR l.user_id IS NULL)
            AND (
              l.pipeline_stage IN ('New Patient', 'Patient', 'Active Patient', 'Consultation', 'Follow-up')
            OR l.pipeline_stage ILIKE 'Stage%'
            OR l.designation ILIKE '%patient%'
            OR l.source IN ('Clinic OS', 'Cal.com Booking')
              OR EXISTS (SELECT 1 FROM clinic_appointments a WHERE a.lead_id = l.id)
              OR EXISTS (SELECT 1 FROM clinic_notes n WHERE n.lead_id = l.id)
              OR EXISTS (SELECT 1 FROM clinic_packages p WHERE p.lead_id = l.id)
              OR EXISTS (SELECT 1 FROM calendly_events ce WHERE LOWER(ce.invitee_email) = LOWER(l.email) AND ce.invitee_email IS NOT NULL AND ce.invitee_email <> '')
            )`,
        [userId]
      ),
      db.query(
        `SELECT COALESCE(pipeline_stage, 'New Patient') AS stage, COUNT(*)::int AS n
           FROM leads l
          WHERE (l.user_id = $1 OR l.user_id IS NULL)
            AND (
              l.pipeline_stage IN ('New Patient', 'Patient', 'Active Patient', 'Consultation', 'Follow-up')
            OR l.pipeline_stage ILIKE 'Stage%'
            OR l.designation ILIKE '%patient%'
            OR l.source IN ('Clinic OS', 'Cal.com Booking')
              OR EXISTS (SELECT 1 FROM clinic_appointments a WHERE a.lead_id = l.id)
              OR EXISTS (SELECT 1 FROM clinic_notes n WHERE n.lead_id = l.id)
              OR EXISTS (SELECT 1 FROM clinic_packages p WHERE p.lead_id = l.id)
              OR EXISTS (SELECT 1 FROM calendly_events ce WHERE LOWER(ce.invitee_email) = LOWER(l.email) AND ce.invitee_email IS NOT NULL AND ce.invitee_email <> '')
            )
          GROUP BY 1`,
        [userId]
      ),
      (async () => {
        const [mAppts, cAppts] = await Promise.all([
          db.query(
            `SELECT * FROM clinic_appointments
              WHERE (user_id = $1 OR user_id IS NULL) AND starts_at >= $2 AND starts_at < $3
              ORDER BY starts_at ASC`,
            [userId, start, end]
          ),
          db.query(
            `SELECT * FROM calendly_events
              WHERE (user_id = $1 OR user_id IS NULL) AND COALESCE(is_deleted, false) = false
                AND start_time >= $2 AND start_time < $3
              ORDER BY start_time ASC`,
            [userId, start, end]
          )
        ]);
        const mappedCal = cAppts.rows.map(mapCalRowToClinic);
        return { rows: [...mAppts.rows, ...mappedCal].sort((a, b) => new Date(a.starts_at) - new Date(b.starts_at)) };
      })(),
      (async () => {
        const [mAppts, cAppts] = await Promise.all([
          db.query(
            `SELECT * FROM clinic_appointments
              WHERE (user_id = $1 OR user_id IS NULL) AND starts_at >= NOW()
                AND status IN ('booked','confirmed','accepted','scheduled','rescheduled','pending')
              ORDER BY starts_at ASC LIMIT 20`,
            [userId]
          ),
          db.query(
            `SELECT * FROM calendly_events
              WHERE (user_id = $1 OR user_id IS NULL) AND COALESCE(is_deleted, false) = false
                AND start_time >= NOW()
                AND status IN ('confirmed','accepted','booked','scheduled','rescheduled','pending')
              ORDER BY start_time ASC LIMIT 20`,
            [userId]
          )
        ]);
        const mappedCal = cAppts.rows.map(mapCalRowToClinic);
        return { rows: [...mAppts.rows, ...mappedCal].sort((a, b) => new Date(a.starts_at) - new Date(b.starts_at)).slice(0, 20) };
      })(),
      db.query(
        `SELECT * FROM clinic_tasks WHERE user_id = $1 AND status = 'open'
          ORDER BY (priority = 'high') DESC, due_at NULLS LAST, created_at DESC LIMIT 20`,
        [userId]
      ),
      db.query(
        `SELECT COALESCE(SUM(amount),0)::numeric AS value,
                COALESCE(SUM(paid_amount),0)::numeric AS paid,
                COUNT(*)::int AS n
           FROM clinic_packages WHERE user_id = $1 AND status <> 'cancelled'`,
        [userId]
      ),
      db.query(
        `SELECT * FROM clinic_notes WHERE user_id = $1 ORDER BY created_at DESC LIMIT 12`,
        [userId]
      ),
      db.query(
        `SELECT status, COUNT(*)::int AS n FROM clinic_appointments
          WHERE user_id = $1 AND starts_at >= $2 AND starts_at < $3 GROUP BY 1`,
        [userId, start, end]
      ),
      tryQuery(
        `SELECT COUNT(*)::int AS n FROM bulk_attempts a
           JOIN bulk_campaigns c ON c.id = a.campaign_id
          WHERE c.created_by = $1 AND a.started_at >= $2 AND a.started_at < $3`,
        [userId, start, end]
      ),
    ]);

    const byStage = Object.fromEntries(pipeline.rows.map(r => [r.stage, r.n]));
    const funnel = CLINIC_STAGES.map(stage => ({ stage, count: byStage[stage] || 0 }));

    const appointmentsToday = today.rows;
    const revenue = {
      sold: Number(packages.rows[0]?.value || 0),
      collected: Number(packages.rows[0]?.paid || 0),
      packages: packages.rows[0]?.n || 0,
    };

    const attention = [];
    for (const t of tasks.rows) {
      if (t.priority === 'high') attention.push({ kind: 'task', id: t.id, title: t.title, detail: t.detail, href: t.href });
    }
    for (const a of appointmentsToday) {
      if (a.status === 'no_show') attention.push({ kind: 'appointment', id: a.id, title: `${a.patient_name} marked no-show`, detail: a.treatment, href: '/clinic/appointments' });
      if (a.status === 'booked' && new Date(a.starts_at) < new Date() && a.status !== 'completed') {
        attention.push({ kind: 'appointment', id: a.id, title: `${a.patient_name} is past appointment time`, detail: a.treatment, href: '/clinic/appointments' });
      }
    }

    const [mSummary, cSummary] = await Promise.all([
      db.query(
        `SELECT
           COUNT(*) FILTER (WHERE status IN ('completed', 'visited', 'arrived'))::int AS visited,
           COUNT(*) FILTER (WHERE status IN ('no_show', 'noshow'))::int AS no_show,
           COUNT(*) FILTER (WHERE starts_at >= NOW() AND status IN ('booked','confirmed','accepted','scheduled','rescheduled','pending'))::int AS next_booked
         FROM clinic_appointments
         WHERE (user_id = $1 OR user_id IS NULL)`,
        [userId]
      ),
      db.query(
        `SELECT
           COUNT(*) FILTER (WHERE status IN ('completed', 'visited', 'arrived'))::int AS visited,
           COUNT(*) FILTER (WHERE status IN ('no_show', 'noshow'))::int AS no_show,
           COUNT(*) FILTER (WHERE start_time >= NOW() AND status IN ('confirmed','accepted','booked','scheduled','rescheduled','pending'))::int AS next_booked
         FROM calendly_events
         WHERE (user_id = $1 OR user_id IS NULL) AND COALESCE(is_deleted, false) = false`,
        [userId]
      ),
    ]);

    const appointmentSummary = {
      visited: (mSummary.rows[0]?.visited || 0) + (cSummary.rows[0]?.visited || 0),
      noShow: (mSummary.rows[0]?.no_show || 0) + (cSummary.rows[0]?.no_show || 0),
      nextBooked: (mSummary.rows[0]?.next_booked || 0) + (cSummary.rows[0]?.next_booked || 0),
    };

    res.json({
      user: req.user,
      date: start.toISOString(),
      kpis: {
        patients: leads.rows[0]?.n || 0,
        appointmentsToday: appointmentsToday.length,
        callsToday: calls.rows[0]?.n || 0,
        openTasks: tasks.rows.length,
        revenueSold: revenue.sold,
        revenueCollected: revenue.collected,
        packages: revenue.packages,
      },
      appointmentSummary,
      funnel,
      today: appointmentsToday,
      upcoming: upcoming.rows,
      statusBreakdown: apptToday.rows,
      tasks: tasks.rows,
      attention: attention.slice(0, 8),
      activity: notes.rows,
    });
  } catch (err) {
    console.error('[clinic-os] overview:', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Appointments & Meetings (Cal.com Live Integration + Clinic Slots)
// ---------------------------------------------------------------------------
router.get('/appointments', requireUser, async (req, res) => {
  try {
    const userId = req.user.id;
    const accessRole = normalizeRole(req.user.role, req.user);
    // Admin & Leader see all appointments (team view); Executive sees only own + unassigned
    const isTeamView = accessRole === 'admin' || accessRole === 'leader';
    
    const isAll = req.query.all === 'true' || req.query.view === 'list';
    const from = safeDate(req.query.from) || (() => { const d = new Date(); d.setDate(d.getDate() - 30); return d; })();
    const to = safeDate(req.query.to) || (() => { const d = new Date(); d.setDate(d.getDate() + 60); return d; })();
    const branchFilter = normalizeBranch(req.query.branch);

    const calWhere = isTeamView ? 'WHERE' : 'WHERE (ce.user_id = $1 OR ce.user_id IS NULL) AND';
    const clinicWhere = isTeamView ? '' : 'WHERE (a.user_id = $1 OR a.user_id IS NULL)';
    const calParams = isTeamView ? [] : [userId];
    const clinicParams = isTeamView ? [] : [userId];

    const [calRes, clinicRes] = await Promise.all([
      db.query(
        `SELECT ce.*,
                COALESCE(
                  (SELECT NULLIF(NULLIF(NULLIF(bc.name_english, '.'), '-'), '')
                     FROM bulk_contacts bc
                    WHERE bc.phone10 = RIGHT(REGEXP_REPLACE(COALESCE(ce.questions->>'Phone / WhatsApp', ce.questions->>'phone', ''), '\\D', '', 'g'), 10)
                    LIMIT 1),
                  (SELECT NULLIF(NULLIF(NULLIF(l.name_english, '.'), '-'), '')
                     FROM leads l
                    WHERE (l.phone LIKE '%' || RIGHT(REGEXP_REPLACE(COALESCE(ce.questions->>'Phone / WhatsApp', ce.questions->>'phone', ''), '\\D', '', 'g'), 10)
                           OR l.whatsapp LIKE '%' || RIGHT(REGEXP_REPLACE(COALESCE(ce.questions->>'Phone / WhatsApp', ce.questions->>'phone', ''), '\\D', '', 'g'), 10))
                    LIMIT 1),
                  (SELECT NULLIF(TRIM(CONCAT_WS(' ', NULLIF(l.first_name, '.'), NULLIF(l.last_name, '.'))), '')
                     FROM leads l
                    WHERE (l.phone LIKE '%' || RIGHT(REGEXP_REPLACE(COALESCE(ce.questions->>'Phone / WhatsApp', ce.questions->>'phone', ''), '\\D', '', 'g'), 10)
                           OR l.whatsapp LIKE '%' || RIGHT(REGEXP_REPLACE(COALESCE(ce.questions->>'Phone / WhatsApp', ce.questions->>'phone', ''), '\\D', '', 'g'), 10))
                    LIMIT 1),
                  ce.invitee_name
                ) AS resolved_patient_name
           FROM calendly_events ce
          ${calWhere} COALESCE(ce.is_deleted, false) = false
          ORDER BY ce.start_time DESC`,
        calParams
      ),
      db.query(
        `SELECT a.*, l.first_name, l.last_name, l.email AS lead_email
           FROM clinic_appointments a
           LEFT JOIN leads l ON l.id = a.lead_id
           ${clinicWhere}
           ORDER BY a.starts_at DESC`,
        clinicParams
      )
    ]);

    const mappedCal = calRes.rows.map(mapCalRowToClinic);
    const mappedClinic = clinicRes.rows.map(r => ({
      ...r,
      patient_name: cleanEnglishName(r.patient_name),
      source: r.source || 'Manual',
      _table: 'clinic_appointments',
      _row_id: r.id,
    }));
    let all = [...mappedCal, ...mappedClinic].sort((a, b) => new Date(b.starts_at) - new Date(a.starts_at));
    if (branchFilter) {
      all = all.filter(a => {
        const b = normalizeBranch(a.branch);
        // Appointments without a physical branch (e.g. online consultations, Skinnonest Misha partnerships)
        // are clinic-wide / virtual and remain visible under any branch.
        if (!b) return true;
        return b === branchFilter;
      });
    }

    // Attach only the call that actually booked this appointment. The old
    // behaviour (latest call for the phone number) attached unrelated calls.
    try {
      const [callsRes, leadsRes] = await Promise.all([
        db.query(
          `SELECT id, conversation_id, to_phone, lead_name, status, outcome, duration_secs,
                  recording_url, transcript, transcript_summary, provider, started_at
             FROM ai_calls
            ORDER BY started_at DESC NULLS LAST, id DESC`
        ),
        db.query(
          `SELECT id, first_name, last_name, phone, whatsapp FROM leads WHERE phone IS NOT NULL OR whatsapp IS NOT NULL`
        )
      ]);

      const callsById = new Map();
      const callsByPhone = new Map();
      for (const c of callsRes.rows) {
        callsById.set(Number(c.id), c);
        const last10 = callPhoneLast10(c.to_phone);
        if (!last10) continue;
        if (!callsByPhone.has(last10)) callsByPhone.set(last10, []);
        callsByPhone.get(last10).push(c);
      }

      const phoneToLeadName = new Map();
      for (const l of (leadsRes?.rows || [])) {
        const lName = [l.first_name, l.last_name].filter(Boolean).join(' ').trim();
        if (!lName) continue;
        const last10 = callPhoneLast10(l.phone || l.whatsapp);
        if (last10 && !phoneToLeadName.has(last10)) {
          phoneToLeadName.set(last10, lName);
        }
      }

      const isAdmin = isAdminRole(req.user?.accessRole, req.user);
      const persist = [];
      for (const a of all) {
        const last10 = callPhoneLast10(a.phone);
        let linked = a.call_id ? callsById.get(Number(a.call_id)) || null : null;
        if (!linked) {
          linked = pickCallForAppointment(a, callsByPhone.get(last10) || []);
        }

        if (linked) {
          a.call_id = linked.id;
          a.call_review_id = linked.id;
          a.recording_url = isAdmin ? (linked.recording_url || null) : null;
          a.transcript = isAdmin ? (linked.transcript || null) : null;
          a.transcript_summary = isAdmin ? (linked.transcript_summary || null) : null;
          a.call_status = linked.status || null;
          a.call_duration = linked.duration_secs || 0;
          a.call_outcome = linked.outcome || null;
          if (linked.lead_name && (!a.patient_name || a.patient_name === 'Consultation Patient' || a.patient_name === 'Patient')) {
            a.patient_name = cleanEnglishName(linked.lead_name);
          }
          if (a._table && a._row_id && !a.__stored_call) {
            persist.push(
              db.query(`UPDATE ${a._table} SET call_id = $1 WHERE id = $2 AND (call_id IS NULL OR call_id <> $1)`, [linked.id, a._row_id])
                .catch(() => {})
            );
          }
        } else {
          // Never show a wrong call. The UI offers an explicit "Link call" action.
          a.call_id = null;
          a.call_review_id = null;
          a.recording_url = null;
          a.transcript = null;
          a.transcript_summary = null;
          a.call_status = null;
          a.call_duration = 0;
          a.call_outcome = null;
        }

        if (last10 && phoneToLeadName.has(last10) && (!a.patient_name || a.patient_name === 'Consultation Patient' || a.patient_name === 'Patient')) {
          a.patient_name = cleanEnglishName(phoneToLeadName.get(last10));
        }
        // Ensure clean treatment & strictly English title-case patient name
        a.treatment = cleanEnglishTreatment(a.treatment);
        a.patient_name = cleanEnglishName(a.patient_name, 'Consultation Patient');
        delete a._table;
        delete a._row_id;
      }
      await Promise.all(persist);
    } catch (joinErr) {
      console.warn('[clinic-os] appointments call join warning:', joinErr.message);
    }

    if (isAll) {
      return res.json({ appointments: all, total: all.length, calCount: mappedCal.length });
    }

    // Filter by requested range (e.g. week grid)
    const inRange = all.filter(a => {
      const t = new Date(a.starts_at).getTime();
      return t >= from.getTime() && t < to.getTime();
    });

    res.json({
      appointments: inRange,
      all_appointments: all,
      total: all.length,
      calCount: mappedCal.length
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/appointments/sync', requireUser, async (req, res) => {
  try {
    const userId = req.user.id;
    const apiKey = process.env.CAL_API_KEY || process.env.CALCOM_API_KEY || 'cal_live_92ae6d6107040c70be9b0930559ffa17';
    const calHeaders = {
      'Authorization': `Bearer ${apiKey}`,
      'cal-api-version': '2024-08-13'
    };

    const [upcomingRes, recentRes] = await Promise.all([
      fetch('https://api.cal.com/v2/bookings?status=upcoming&take=100', { headers: calHeaders }),
      fetch('https://api.cal.com/v2/bookings?take=100&sortStart=desc', { headers: calHeaders })
    ]);

    if (!upcomingRes.ok && !recentRes.ok) {
      const txt = await (upcomingRes.ok ? recentRes : upcomingRes).text();
      return res.status(500).json({ error: `Cal.com sync failed (${upcomingRes.status}): ${txt.slice(0, 100)}` });
    }

    const upcomingBody = upcomingRes.ok ? await upcomingRes.json() : { data: [] };
    const recentBody = recentRes.ok ? await recentRes.json() : { data: [] };

    const bookingMap = new Map();
    for (const b of [...(upcomingBody.data || []), ...(recentBody.data || [])]) {
      const key = String(b.id || b.uid || '');
      if (key && !bookingMap.has(key)) bookingMap.set(key, b);
    }
    const bookings = Array.from(bookingMap.values());
    let added = 0, updated = 0;

    // Only mark upcoming future bookings as deleted if they are no longer in Cal.com's upcoming list
    const upcomingUris = (upcomingBody.data || []).map(b => `cal_${b.id || b.uid}`);
    if (upcomingRes.ok && upcomingUris.length > 0) {
      await db.query(
        `UPDATE calendly_events
            SET is_deleted = TRUE
          WHERE source = 'cal.com'
            AND start_time >= NOW()
            AND calendly_uri != ALL($1::text[])`,
        [upcomingUris]
      );
    }

    for (const b of bookings) {
      const isSkinnonest = isSkinnonestBooking(b);
      const bookingUri = `cal_${b.id || b.uid}`;
      const attendee = (b.attendees && b.attendees[0]) || {};
      const bfr = b.bookingFieldsResponses || {};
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

      const inviteeName = attendee.name || bfr.name || b.title?.split(' and ').pop()?.trim() || 'Patient';
      const inviteeEmail = attendee.email || bfr.email || '';
      let phone = attendee.phoneNumber || bfr.attendeePhoneNumber || '';
      if (!phone && inviteeEmail.includes('@sms.cal.com')) {
        const match = inviteeEmail.match(/^(\d+)/);
        if (match) phone = match[1];
      }
      const notes = b.description || bfr.notes || '';
      const startIso = b.start ? new Date(b.start).toISOString() : null;
      const endIso = b.end ? new Date(b.end).toISOString() : null;
      const rawStatus = (b.status || '').toLowerCase();

      // Cancelled / rejected test bookings must be ignored, and must not be
      // resurrected by a later sync.
      if (/cancelled|canceled|rejected/.test(rawStatus)) {
        await db.query('UPDATE calendly_events SET status = $1, is_deleted = TRUE WHERE calendly_uri = $2', ['cancelled', bookingUri]);
        continue;
      }

      let status = 'confirmed';
      if (startIso && new Date(startIso).getTime() < Date.now()) status = 'completed';

      const meetingLink = b.meetingUrl || (typeof b.location === 'string' && b.location.startsWith('http') ? b.location : '');
      const eventTitle = isSkinnonest ? 'Skinnonest Makeup Appointment' : (b.title || 'Aura Consultation');
      const existing = await db.query('SELECT id, is_deleted FROM calendly_events WHERE calendly_uri = $1', [bookingUri]);
      if (existing.rows[0]?.is_deleted) continue;
      const questionsObj = {
        "Phone / WhatsApp": phone,
        "phone": phone,
        "notes": notes,
        "Please provide a brief summary of your business & what it is that you do?": notes
      };
      if (existing.rows.length > 0) {
        // Re-sync updates every derived field on existing rows, not just new ones.
        await db.query(
          `UPDATE calendly_events
              SET invitee_name = $1, invitee_email = $2, event_name = $3, start_time = $4, end_time = $5,
                  status = $6, questions = $7::jsonb, meeting_link = $8, is_deleted = $9,
                  metadata = $10::jsonb, resolved_branch = $11, resolved_provider = $12,
                  resolved_concern = $13, resolved_source = $14, interaction_id = $15,
                  booking_created_at = $16
            WHERE calendly_uri = $17`,
          [inviteeName, inviteeEmail, eventTitle, startIso, endIso, status, JSON.stringify(questionsObj), meetingLink, false,
            JSON.stringify(resolved.metadata || {}), resolved.branch || null, resolved.provider || null,
            resolved.concern || null, resolved.source || null, resolved.interactionId || null,
            resolved.bookingCreatedAt ? resolved.bookingCreatedAt.toISOString() : null, bookingUri]
        );
        updated++;
      } else {
        await db.query(
          `INSERT INTO calendly_events
             (user_id, calendly_uri, invitee_name, invitee_email, event_name, start_time, end_time, status, meeting_link, questions, source, is_deleted,
              metadata, resolved_branch, resolved_provider, resolved_concern, resolved_source, interaction_id, booking_created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, 'cal.com', $11,
                   $12::jsonb, $13, $14, $15, $16, $17, $18)`,
          [userId, bookingUri, inviteeName, inviteeEmail, eventTitle, startIso, endIso, status, meetingLink, JSON.stringify(questionsObj), false,
            JSON.stringify(resolved.metadata || {}), resolved.branch || null, resolved.provider || null,
            resolved.concern || null, resolved.source || null, resolved.interactionId || null,
            resolved.bookingCreatedAt ? resolved.bookingCreatedAt.toISOString() : null]
        );
        added++;
      }
    }
    await linkBookingCalls(userId).catch((err) => console.warn('[clinic-os] call link warning:', err.message));
    res.json({ success: true, added, updated, total: bookings.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Manual "Link call" fallback: list calls for the appointment phone so staff
// can attach the right one when automatic matching finds nothing.
router.get('/appointments/:id/calls', requireUser, async (req, res) => {
  try {
    const type = req.query.type === 'cal' ? 'calendly_events' : 'clinic_appointments';
    const row = type === 'calendly_events'
      ? await db.query('SELECT * FROM calendly_events WHERE id = $1 AND (user_id = $2 OR user_id IS NULL)', [req.params.id, req.user.id])
      : await db.query('SELECT * FROM clinic_appointments WHERE id = $1 AND (user_id = $2 OR user_id IS NULL)', [req.params.id, req.user.id]);
    if (row.rows.length === 0) return res.status(404).json({ error: 'Appointment not found' });

    const appt = type === 'calendly_events' ? mapCalRowToClinic(row.rows[0]) : { ...row.rows[0], _table: type };
    const phone = callPhoneLast10(req.query.phone || appt.phone);
    if (!phone) return res.json({ calls: [] });

    const callsRes = await db.query(
      `SELECT id, conversation_id, to_phone, lead_name, status, outcome, duration_secs,
              transcript_summary, started_at
         FROM ai_calls
        WHERE RIGHT(REGEXP_REPLACE(COALESCE(to_phone, ''), '\\D', '', 'g'), 10) = $1
        ORDER BY started_at DESC NULLS LAST, id DESC
        LIMIT 50`,
      [phone]
    );
    const suggested = pickCallForAppointment(appt, callsRes.rows);
    res.json({
      calls: callsRes.rows.map(c => ({
        ...c,
        suggested: suggested ? Number(suggested.id) === Number(c.id) : false,
      })),
      phone,
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/appointments/:id/link-call', requireUser, async (req, res) => {
  try {
    const type = req.body?.type === 'cal' ? 'calendly_events' : 'clinic_appointments';
    const table = type;
    const callId = req.body?.callId == null ? null : Number(req.body.callId);

    const row = await db.query(`SELECT id FROM ${table} WHERE id = $1 AND (user_id = $2 OR user_id IS NULL)`, [req.params.id, req.user.id]);
    if (row.rows.length === 0) return res.status(404).json({ error: 'Appointment not found' });

    if (callId != null) {
      const call = await db.query('SELECT id FROM ai_calls WHERE id = $1', [callId]);
      if (call.rows.length === 0) return res.status(404).json({ error: 'Call not found' });
    }

    await db.query(`UPDATE ${table} SET call_id = $1 WHERE id = $2`, [callId, req.params.id]);
    res.json({ success: true, callId });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/appointments', requireUser, async (req, res) => {
  try {
    const uid = req.user.id;
    const body = req.body || {};
    const leadId = body.leadId || body.lead_id || null;
    const patientName = (body.patientName || body.patient_name || '').trim();
    let phone = body.phone || null;
    let email = body.email || null;
    const treatment = body.treatment || null;
    const branch = body.branch || null;
    const startsAt = body.startsAt || body.starts_at;
    const durationMin = Number(body.durationMin || body.duration_min) || 30;
    const notes = body.notes || null;
    const amount = Number(body.amount) || 0;
    const sendConfirmation = Boolean(body.sendConfirmation);
    const category = body.category || null;

    const start = safeDate(startsAt);
    if (!patientName || !start) return res.status(400).json({ error: 'patientName and startsAt are required' });

    // Enrich missing email/phone from linked lead if available
    if (leadId && (!email || !phone)) {
      const leadRes = await db.query('SELECT email, phone FROM leads WHERE id = $1 LIMIT 1', [Number(leadId)]).catch(() => ({ rows: [] }));
      if (leadRes.rows.length > 0) {
        if (!email && leadRes.rows[0].email) email = leadRes.rows[0].email;
        if (!phone && leadRes.rows[0].phone) phone = leadRes.rows[0].phone;
      }
    }

    // 1. Create booking directly in Cal.com
    const calResult = await createCalBooking({
      category,
      patientName,
      email,
      phone,
      startsAt: start.toISOString(),
      treatment,
      branch,
      notes,
    });

    if (!calResult.ok || !calResult.data) {
      const statusCode = calResult.status && calResult.status >= 400 && calResult.status < 500 ? calResult.status : 400;
      return res.status(statusCode).json({ error: `Cal.com: ${calResult.error || 'Could not create booking'}` });
    }

    const d = calResult.data;
    const isSkinnonest = calResult.isSkinnonest;
    const bookingUri = `cal_${d.id || d.uid}`;
    const startIso = d.start ? new Date(d.start).toISOString() : start.toISOString();
    const endIso = d.end ? new Date(d.end).toISOString() : new Date(start.getTime() + durationMin * 60000).toISOString();
    const meetingLink = d.meetingUrl || d.location || '';
    const locationStr = isSkinnonest || (meetingLink && meetingLink.startsWith('http')) ? 'Google Meet' : (branch || 'Alkapuri Main Clinic');
    const resolvedProvider = isSkinnonest ? 'Vishw' : 'Dr. Aditya Shah';
    const resolvedConcern = treatment || (isSkinnonest ? 'Skinnonest Makeup Artist Partnership' : 'Clinical Consultation');
    const resolvedBranch = branch ? (normalizeBranch(branch) || branch) : (isSkinnonest ? 'Online (Google Meet)' : 'Alkapuri Main Clinic');
    const resolvedSource = 'Manual Booking';
    const eventTitle = isSkinnonest ? 'Skinnonest Makeup Appointment' : (d.title || 'Aura Consultation');

    const questionsObj = {
      'Phone / WhatsApp': calResult.phoneNumber || phone || '',
      Notes: notes || '',
    };
    const metadataObj = {
      ...(d.metadata || {}),
      cal_uid: d.uid,
      event_slug: isSkinnonest ? 'skinnonest' : '30min',
      provider: resolvedProvider,
      concern: resolvedConcern,
      branch: resolvedBranch,
      agent_type: isSkinnonest ? 'makeup_artist' : 'clinic_consultation',
      channel: 'manual_aura_dashboard',
    };

    // 2. Store in calendly_events so Aura displays it immediately and future Cal.com syncs never duplicate it
    const existing = await db.query('SELECT id FROM calendly_events WHERE calendly_uri = $1', [bookingUri]);
    let calRow;
    if (existing.rows.length > 0) {
      const up = await db.query(
        `UPDATE calendly_events
            SET invitee_name = $1, invitee_email = $2, event_name = $3, start_time = $4, end_time = $5,
                status = 'confirmed', location = $6, meeting_link = $7, questions = $8, is_deleted = FALSE,
                source = 'cal.com', metadata = $9, resolved_branch = $10, resolved_provider = $11,
                resolved_concern = $12, resolved_source = $13
          WHERE id = $14
          RETURNING *`,
        [
          patientName, calResult.attendeeEmail, eventTitle, startIso, endIso,
          locationStr, meetingLink, JSON.stringify(questionsObj), JSON.stringify(metadataObj),
          resolvedBranch, resolvedProvider, resolvedConcern, resolvedSource, existing.rows[0].id
        ]
      );
      calRow = up.rows[0];
    } else {
      const ins = await db.query(
        `INSERT INTO calendly_events
           (user_id, calendly_uri, invitee_uri, invitee_name, invitee_email, event_name, start_time, end_time,
            status, location, meeting_link, questions, created_at, is_deleted, source, metadata,
            resolved_branch, resolved_provider, resolved_concern, resolved_source, booking_created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'confirmed',$9,$10,$11,NOW(),FALSE,'cal.com',$12,$13,$14,$15,$16,NOW())
         RETURNING *`,
        [
          uid, bookingUri, bookingUri, patientName, calResult.attendeeEmail, eventTitle, startIso, endIso,
          locationStr, meetingLink, JSON.stringify(questionsObj), JSON.stringify(metadataObj),
          resolvedBranch, resolvedProvider, resolvedConcern, resolvedSource
        ]
      );
      calRow = ins.rows[0];
    }

    await db.query(
      `INSERT INTO clinic_notes (user_id, lead_id, kind, title, body, meta)
       VALUES ($1,$2,'appointment','Appointment booked',$3,$4::jsonb)`,
      [uid, leadId ? Number(leadId) : null, `${resolvedConcern} for ${patientName}`, JSON.stringify({ startsAt: startIso, branch: resolvedBranch, calUri: bookingUri })]
    );
    await audit(uid, 'created', 'cal_booking', calRow.id, `${patientName} · ${resolvedConcern}`);

    // Update contact name from appointment (patient provided name during booking)
    if (phone) {
      try {
        await updateContactName({
          phone: phone,
          rawName: patientName,
          nameSource: 'import'
        });
      } catch (nameErr) {
        console.warn('[clinic-os] updateContactName warning:', nameErr.message);
      }
    }

    // Send WhatsApp booking confirmation if phone provided and sendConfirmation is true
    if (phone && sendConfirmation) {
      try {
        const firstName = String(patientName || '').trim().split(/\s+/)[0] || 'there';
        const appointmentTime = new Date(startIso).toLocaleString('en-IN', {
          timeZone: 'Asia/Kolkata',
          weekday: 'short',
          day: 'numeric',
          month: 'short',
          hour: '2-digit',
          minute: '2-digit'
        });

        await sendWhatsAppMessage({
          userId: uid,
          leadId: leadId ? Number(leadId) : null,
          phone: phone,
          templateName: 'aura_lead_appointment_booking',
          templateParams: [firstName, appointmentTime, resolvedConcern, resolvedBranch],
          templateLang: 'en',
        });
      } catch (waErr) {
        console.warn('[clinic-os] WhatsApp confirmation send failed:', waErr.message);
      }
    }

    res.json({ ok: true, appointment: mapCalRowToClinic(calRow) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.patch('/appointments/:id', requireUser, async (req, res) => {
  try {
    const uid = req.user.id;
    const { status, startsAt } = req.body || {};
    
    // Check if it's in calendly_events (Cal.com booking)
    const calCheck = await db.query('SELECT * FROM calendly_events WHERE id = $1', [req.params.id]);
    if (calCheck.rows.length > 0) {
      const calRow = calCheck.rows[0];
      const calUid = await resolveCalBookingUid(calRow);

      let newStart = calRow.start_time;
      let newEnd = calRow.end_time;
      let newMeetingUrl = calRow.meeting_link;
      let newCalUid = calUid;
      let newUri = calRow.calendly_uri;

      // 1. Reschedule in Cal.com if new start time provided
      if (startsAt) {
        const targetIso = new Date(startsAt).toISOString();
        if (calUid) {
          const calResult = await rescheduleCalBooking(calUid, targetIso);
          if (calResult.ok && calResult.data) {
            newStart = calResult.data.start || targetIso;
            newEnd = calResult.data.end || new Date(new Date(newStart).getTime() + 30 * 60000).toISOString();
            if (calResult.data.meetingUrl || calResult.data.location) {
              newMeetingUrl = calResult.data.meetingUrl || calResult.data.location;
            }
            if (calResult.data.uid) newCalUid = calResult.data.uid;
            if (calResult.data.id || calResult.data.uid) newUri = `cal_${calResult.data.id || calResult.data.uid}`;
          } else {
            console.warn('[PATCH /appointments/:id] Cal.com reschedule warning:', calResult.error);
            newStart = targetIso;
            newEnd = new Date(new Date(targetIso).getTime() + 30 * 60000).toISOString();
          }
        } else {
          newStart = targetIso;
          newEnd = new Date(new Date(targetIso).getTime() + 30 * 60000).toISOString();
        }
      }

      // 2. Cancel in Cal.com if status changed to cancelled / canceled / rejected
      let newStatus = calRow.status || 'confirmed';
      if (status) {
        newStatus = status;
        if (/cancelled|canceled|rejected/.test(status) && calUid) {
          await cancelCalBooking(calUid, 'Cancelled from Aura Clinic dashboard').catch(err => {
            console.warn('[PATCH /appointments/:id] Cal.com cancel error:', err.message);
          });
        }
      }

      // 3. Update database row
      const updatedMeta = {
        ...(calRow.metadata || {}),
        cal_uid: newCalUid,
      };

      const updated = await db.query(`
        UPDATE calendly_events
        SET start_time = $1,
            end_time = $2,
            status = $3,
            meeting_link = $4,
            calendly_uri = $5,
            metadata = $6
        WHERE id = $7
        RETURNING *
      `, [newStart, newEnd, newStatus, newMeetingUrl, newUri, JSON.stringify(updatedMeta), req.params.id]);

      await audit(uid, 'updated', 'cal_booking', req.params.id, status || (startsAt ? `rescheduled to ${newStart}` : 'updated'));
      const mapped = mapCalRowToClinic(updated.rows[0]);
      return res.json({ ok: true, appointment: mapped });
    }

    // Otherwise update clinic_appointments
    const allowed = ['patient_name', 'phone', 'treatment', 'branch', 'starts_at', 'duration_min', 'status', 'notes', 'amount', 'lead_id'];
    const map = {
      patientName: 'patient_name', startsAt: 'starts_at', durationMin: 'duration_min', leadId: 'lead_id',
    };
    const sets = [];
    const vals = [];
    for (const [k, v] of Object.entries(req.body || {})) {
      const col = map[k] || k;
      if (!allowed.includes(col)) continue;
      vals.push(col === 'starts_at' ? new Date(v).toISOString() : v);
      sets.push(`${col} = $${vals.length}`);
    }
    if (sets.length === 0) return res.status(400).json({ error: 'Nothing to update' });
    vals.push(req.params.id);

    if (status && /cancelled|canceled|rejected/.test(status)) {
      const apptCheck = await db.query('SELECT * FROM clinic_appointments WHERE id = $1', [req.params.id]);
      if (apptCheck.rows.length > 0) {
        const apptRow = apptCheck.rows[0];
        const ext = apptRow.external_uri || apptRow.booking_metadata?.cal_uid;
        if (ext) {
          const calUid = ext.replace(/^cal_/, '');
          await cancelCalBooking(calUid, 'Cancelled from Aura Clinic dashboard').catch(() => {});
        }
      }
    }

    const r = await db.query(
      `UPDATE clinic_appointments SET ${sets.join(', ')}, updated_at = NOW()
        WHERE id = $${vals.length} RETURNING *`,
      vals
    );
    if (r.rows.length === 0) return res.status(404).json({ error: 'Appointment not found' });
    await audit(uid, 'updated', 'appointment', req.params.id, Object.keys(req.body || {}).join(', '));
    res.json({ appointment: r.rows[0] });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.delete('/appointments/:id', requireUser, async (req, res) => {
  try {
    const calCheck = await db.query('SELECT * FROM calendly_events WHERE id = $1', [req.params.id]);
    if (calCheck.rows.length > 0) {
      const calRow = calCheck.rows[0];
      const calUid = await resolveCalBookingUid(calRow);
      if (calUid) {
        await cancelCalBooking(calUid, 'Deleted from Aura Clinic dashboard').catch(err => {
          console.warn('[DELETE /appointments/:id] Cal.com cancel error:', err.message);
        });
      }
      await db.query('UPDATE calendly_events SET is_deleted = TRUE, status = $1 WHERE id = $2', ['cancelled', req.params.id]);
      await audit(req.user.id, 'deleted', 'cal_booking', req.params.id);
      return res.json({ ok: true });
    }

    const apptCheck = await db.query('SELECT * FROM clinic_appointments WHERE id = $1', [req.params.id]);
    if (apptCheck.rows.length > 0) {
      const apptRow = apptCheck.rows[0];
      const ext = apptRow.external_uri || apptRow.booking_metadata?.cal_uid;
      if (ext) {
        const calUid = ext.replace(/^cal_/, '');
        await cancelCalBooking(calUid, 'Deleted from Aura Clinic dashboard').catch(() => {});
      }
    }
    await db.query('DELETE FROM clinic_appointments WHERE id = $1', [req.params.id]);
    await audit(req.user.id, 'deleted', 'appointment', req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /appointments/reminders - Send WhatsApp reminders for upcoming appointments
// Called by cron (e.g., every 30 min) to send 1-hour and 1-day reminders
router.post('/appointments/reminders', async (req, res) => {
  try {
    const secret = req.query.secret || req.headers['authorization'];
    if (secret !== process.env.CRON_SECRET) return res.status(401).json({ error: 'Unauthorized' });

    const { windowMinutes = 90, reminderType = 'all' } = req.body || {};
    // Find appointments in the next windowMinutes that haven't had reminders sent
    const apptRes = await db.query(
      `SELECT a.*, l.phone, l.whatsapp, l.first_name, l.last_name
         FROM clinic_appointments a
         LEFT JOIN leads l ON l.id = a.lead_id
        WHERE a.status IN ('confirmed', 'arrived')
          AND a.starts_at BETWEEN NOW() AND NOW() + INTERVAL '${windowMinutes} minutes'
          AND a.reminder_sent_at IS NULL
        ORDER BY a.starts_at ASC`
    );

    let sent = 0;
    for (const appt of apptRes.rows) {
      const phone = appt.whatsapp || appt.phone;
      if (!phone) continue;

      const firstName = String(appt.first_name || appt.patient_name || '').trim().split(/\s+/)[0] || 'there';
      const appointmentTime = new Date(appt.starts_at).toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata',
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit'
      });

      try {
        await sendWhatsAppMessage({
          userId: appt.user_id,
          leadId: appt.lead_id,
          phone: phone,
          templateName: 'aura_lead_appointment_booking',
          templateParams: [firstName, appointmentTime, appt.treatment || 'Consultation', appt.branch || 'Clinic'],
          templateLang: 'en',
        });
        await db.query('UPDATE clinic_appointments SET reminder_sent_at = NOW() WHERE id = $1', [appt.id]);
        sent++;
      } catch (waErr) {
        console.warn('[clinic-os] Reminder send failed for appt', appt.id, waErr.message);
      }
    }

    res.json({ ok: true, sent, checked: apptRes.rows.length });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

  // ---------------------------------------------------------------------------
  // Visits (actual clinical visits, distinct from appointments/bookings)
  // ---------------------------------------------------------------------------
  router.get('/visits', requireUser, async (req, res) => {
    try {
      const uid = req.user.id;
      const leadId = req.query.leadId;
      const from = req.query.from ? new Date(req.query.from) : new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
      const to = req.query.to ? new Date(req.query.to) : new Date();

      const sql = leadId
        ? `SELECT * FROM clinic_visits WHERE (user_id = $1 OR user_id IS NULL) AND lead_id = $2 AND visit_date BETWEEN $3 AND $4 ORDER BY visit_date DESC`
        : `SELECT * FROM clinic_visits WHERE (user_id = $1 OR user_id IS NULL) AND visit_date BETWEEN $2 AND $3 ORDER BY visit_date DESC`;
      
      const params = leadId ? [req.user.id, leadId, from, to] : [req.user.id, from, to];
      const r = await db.query(sql, params);
      res.json({ visits: r.rows });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  router.post('/visits', requireUser, async (req, res) => {
    try {
      const uid = req.user.id;
      const { leadId, patientName, phone, branch, provider, visitType, visitDate, notes, outcome, nextSteps, appointmentId } = req.body || {};
      
      if (!leadId || !visitDate) {
        return res.status(400).json({ error: 'leadId and visitDate are required' });
      }

      const r = await db.query(
        `INSERT INTO clinic_visits
           (user_id, lead_id, patient_name, phone, branch, provider, visit_type, visit_date, notes, outcome, next_steps, appointment_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING *`,
        [uid, leadId, patientName, phone, branch, provider, visitType, visitDate, notes, outcome, nextSteps, appointmentId]
      );

      await audit(uid, 'created', 'visit', r.rows[0].id, `Visit recorded for ${patientName}`);
      res.json({ visit: r.rows[0] });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  router.patch('/visits/:id', requireUser, async (req, res) => {
    try {
      const uid = req.user.id;
      const colMap = {
        patientName: 'patient_name',
        patient_name: 'patient_name',
        phone: 'phone',
        branch: 'branch',
        provider: 'provider',
        visitType: 'visit_type',
        visit_type: 'visit_type',
        visitDate: 'visit_date',
        visit_date: 'visit_date',
        notes: 'notes',
        outcome: 'outcome',
        nextSteps: 'next_steps',
        next_steps: 'next_steps',
        appointmentId: 'appointment_id',
        appointment_id: 'appointment_id',
      };
      const sets = [];
      const vals = [req.params.id, uid];
      const seenCols = new Set();

      for (const [k, v] of Object.entries(req.body || {})) {
        const col = colMap[k];
        if (!col || seenCols.has(col) || v === undefined) continue;
        seenCols.add(col);
        vals.push(v);
        sets.push(`${col} = $${vals.length}`);
      }
      
      if (sets.length === 0) return res.status(400).json({ error: 'Nothing to update' });
      
      const r = await db.query(
        `UPDATE clinic_visits SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $1 AND (user_id = $2 OR user_id IS NULL) RETURNING *`,
        vals
      );
      
      if (r.rows.length === 0) return res.status(404).json({ error: 'Visit not found' });
      await audit(uid, 'updated', 'visit', req.params.id);
      res.json({ visit: r.rows[0] });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  router.delete('/visits/:id', requireUser, async (req, res) => {
    try {
      const r = await db.query('DELETE FROM clinic_visits WHERE id = $1 AND (user_id = $2 OR user_id IS NULL) RETURNING id', [req.params.id, req.user.id]);
      if (r.rowCount === 0) return res.status(404).json({ error: 'Visit not found' });
      await audit(req.user.id, 'deleted', 'visit', req.params.id);
      res.json({ ok: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  // Mark appointment as completed (creates a visit record)
  router.post('/appointments/:id/complete', requireUser, async (req, res) => {
    try {
      const uid = req.user.id;
      const appt = await db.query('SELECT * FROM clinic_appointments WHERE id = $1 AND (user_id = $1 OR user_id IS NULL)', [req.params.id, uid]);
      if (appt.rows.length === 0) return res.status(404).json({ error: 'Appointment not found' });
      
      const a = appt.rows[0];
      const { visitType = 'consultation', provider, notes, outcome, nextSteps } = req.body || {};
      
      // Create visit record
      const visit = await db.query(
        `INSERT INTO clinic_visits
           (user_id, lead_id, patient_name, phone, branch, provider, visit_type, visit_date, notes, outcome, next_steps, appointment_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING *`,
        [uid, a.lead_id, a.patient_name, a.phone, a.branch, provider, visitType, a.starts_at, notes, outcome, nextSteps, a.id]
      );

      // Mark appointment as completed
      await db.query('UPDATE clinic_appointments SET status = $1, updated_at = NOW() WHERE id = $2', ['completed', a.id]);
      
      await audit(uid, 'completed', 'appointment', a.id, `Appointment marked as completed, visit recorded`);
      res.json({ visit: visit.rows[0], appointment: { ...a, status: 'completed' } });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  // ---------------------------------------------------------------------------
  // Patients (dedicated clinic patient directory & records)
// ---------------------------------------------------------------------------
router.get('/journey-stats', requireUser, async (req, res) => {
  try {
    const uid = req.user.id;
    const branch = req.query.branch ? String(req.query.branch).trim() : null;

    // Helper to add branch filter to queries
    const branchFilter = branch && isValidBranch(branch)
      ? `AND (l.branch ILIKE $${branch ? 2 : 1} OR a.branch ILIKE $${branch ? 2 : 1} OR v.branch ILIKE $${branch ? 2 : 1})`
      : '';
    const branchParam = branch && isValidBranch(branch) ? normalizeBranch(branch) : null;

    // Build base WHERE clause matching patients list logic
    const patientWhere = `
      WHERE (l.user_id = $1 OR l.user_id IS NULL)
        AND (
          l.pipeline_stage IN ('New Patient', 'Patient', 'Active Patient', 'Consultation', 'Follow-up')
          OR l.pipeline_stage ILIKE 'Stage%'
          OR l.designation ILIKE '%patient%'
          OR l.source IN ('Clinic OS', 'Cal.com Booking')
          OR EXISTS (SELECT 1 FROM clinic_appointments a WHERE a.lead_id = l.id)
          OR EXISTS (SELECT 1 FROM clinic_notes n WHERE n.lead_id = l.id)
          OR EXISTS (SELECT 1 FROM clinic_packages p WHERE p.lead_id = l.id)
          OR EXISTS (SELECT 1 FROM calendly_events ce WHERE
            (ce.invitee_email IS NOT NULL AND ce.invitee_email <> '' AND LOWER(ce.invitee_email) = LOWER(l.email))
            OR (l.phone IS NOT NULL AND l.phone <> '' AND ce.questions->>'Phone / WhatsApp' LIKE '%' || RIGHT(REGEXP_REPLACE(l.phone, '[^0-9]', '', 'g'), 10))
            OR (ce.invitee_name IS NOT NULL AND ce.invitee_name <> '' AND (
                 LOWER(TRIM(ce.invitee_name)) = LOWER(TRIM(CONCAT(l.first_name, ' ', l.last_name)))
                 OR LOWER(TRIM(ce.invitee_name)) = LOWER(TRIM(l.first_name))
               ))
          )
        )
    `;

    const params = branchParam ? [uid, branchParam] : [uid];

    // Count patients per pipeline stage (source of truth = patients list)
    const stageCounts = await db.query(
      `SELECT
         l.pipeline_stage,
         COUNT(*)::int as c
       FROM leads l
       ${patientWhere}
       ${branchFilter}
       GROUP BY l.pipeline_stage`,
      params
    );

    // Map pipeline stages to journey stage keys
    const stageMap = {
      'New Patient': 'discover',
      'Enquiry': 'discover',
      'Enquiry Qualified': 'discover',
      'Enquiry Qualified': 'discover',
      'Engage': 'engage',
      'Engaged': 'engage',
      'Discovery Call': 'capture',
      'Capture and route': 'capture',
      'Captured': 'capture',
      'Qualify': 'qualify',
      'Qualified': 'qualify',
      'Quote / Estimation Sent': 'book',
      'Booked': 'book',
      'Follow Up / Negotiation': 'book',
      'Follow Up': 'book',
      'Negotiation': 'book',
      'Consultation': 'consult',
      'Consult and convert': 'consult',
      'Consulted': 'consult',
      'Quote Sent': 'book',
      'Active Patient': 'treat',
      'In Treatment': 'treat',
      'Treatment': 'treat',
      'Delight': 'review',
      'Retain': 'retain',
      'Retained': 'retain',
      'Refer': 'refer',
      'Advocate': 'refer',
    };

    const stageCountsMap = {};
    for (const row of stageCounts.rows) {
      const key = stageMap[row.pipeline_stage] || 'other';
      stageCountsMap[key] = (stageCountsMap[key] || 0) + parseInt(row.c);
    }

    // 1. Discover: Leads in early stages (Enquiry, New Patient)
    const discover = stageCountsMap.discover || 0;

    // 2. Engage: WhatsApp conversations + clinic notes for these patients
    const engageRes = await db.query(
      `SELECT COUNT(*)::int as c
       FROM whatsapp_conversations wc
       JOIN leads l ON l.id = wc.lead_id
       WHERE (l.user_id = $1 OR l.user_id IS NULL)
         AND wc.status = 'Active'`,
      [uid]
    );

    const engage = engageRes.rows[0]?.c || 0;

    // 3. Capture: Patients in Capture/Route stage
    const capture = stageCountsMap.capture || 0;

    // 4. Qualify: Completed AI calls (screened)
    const qualifyRes = await db.query(
      `SELECT COUNT(*)::int as c
       FROM ai_calls ac
       JOIN leads l ON l.id = ac.lead_id
       WHERE (l.user_id = $1 OR l.user_id IS NULL)
         AND ac.status = 'completed'`,
      [uid]
    );

    const qualify = qualifyRes.rows[0]?.c || 0;

    // 5. Book: Confirmed appointments (clinic + Cal.com) and booked patients
    const [bookClinicRes, bookCalRes, patientListCountRes] = await Promise.all([
      db.query(
        `SELECT COUNT(*)::int as c
         FROM clinic_appointments a
         JOIN leads l ON l.id = a.lead_id
         WHERE (l.user_id = $1 OR l.user_id IS NULL)
           AND a.status IN ('confirmed', 'arrived', 'in_consult', 'completed')
           ${branchFilter}`,
        [uid, branchParam].filter(Boolean)
      ),
      db.query(
        `SELECT COUNT(*)::int as c
         FROM calendly_events c
         WHERE c.is_deleted = FALSE
           AND c.status IN ('confirmed', 'arrived', 'in_consult', 'completed')
           ${branchFilter}`,
        [branchParam].filter(Boolean)
      ),
      db.query(
        `SELECT COUNT(DISTINCT l.id)::int as c
         FROM leads l
         ${patientWhere}
         ${branchFilter}`,
        params
      )
    ]);

    const totalConsultations = (bookClinicRes.rows[0]?.c || 0) + (bookCalRes.rows[0]?.c || 0);
    const bookedPatients = patientListCountRes.rows[0]?.c || 0;

    // 6. Consult: Completed visits only
    const consultRes = await db.query(
      `SELECT COUNT(*)::int as c
       FROM clinic_visits v
       JOIN leads l ON l.id = v.lead_id
       WHERE (v.user_id = $1 OR v.user_id IS NULL)
         AND v.outcome = 'completed'`,
      [uid]
    );

    const consult = consultRes.rows[0]?.c || 0;

    // 7. Treat: Active patients with packages/treatment
    const treatRes = await db.query(
      `SELECT COUNT(DISTINCT l.id)::int as c
       FROM leads l
       LEFT JOIN clinic_packages p ON p.lead_id = l.id
       LEFT JOIN clinic_visits v ON v.lead_id = l.id AND v.outcome = 'completed'
       WHERE (l.user_id = $1 OR l.user_id IS NULL)
         AND (p.id IS NOT NULL OR v.id IS NOT NULL)`,
      [uid]
    );

    const treat = treatRes.rows[0]?.c || 0;

    // 8. Reviews: Google reviews
    const reviewRes = await db.query(
      `SELECT COUNT(*)::int as c FROM clinic_reviews WHERE user_id = $1`,
      [uid]
    );

    const review = reviewRes.rows[0]?.c || 0;

    // 9. Retain: Patients with repeat visits
    const retainRes = await db.query(
      `SELECT COUNT(DISTINCT v.lead_id)::int as c
       FROM clinic_visits v
       WHERE (v.user_id = $1 OR v.user_id IS NULL)
         AND v.outcome = 'completed'
         AND v.lead_id IN (
           SELECT lead_id FROM clinic_visits
           WHERE (user_id = $1 OR user_id IS NULL) AND outcome = 'completed'
           GROUP BY lead_id HAVING COUNT(*) > 1
         )`,
      [uid]
    );

    const retain = retainRes.rows[0]?.c || 0;

    // 10. Referral: Placeholder (needs referral tracking system)
    const referCount = 0;

    const refer = referCount;

    res.json({
      stats: {
        discover: { value: `${discover}`, measure: 'Acquired Enquiries (Leads)', target: '100+', ok: discover >= 100, source: 'leads table (Enquiry/New Patient stages)' },
        engage: { value: `${engage}`, measure: 'Active Conversations (WhatsApp)', target: '5+', ok: engage >= 5, source: 'whatsapp_conversations (Active)' },
        capture: { value: `${capture}`, measure: 'Captured Contacts (Leads)', target: '100%', ok: true, source: 'leads table (Capture/Route stages)' },
        qualify: { value: `${qualify}`, measure: 'AI Screened Calls', target: '15+', ok: qualify >= 15, source: 'ai_calls (completed)' },
        book: {
          value: `${bookedPatients}`,
          consultations: `${totalConsultations}`,
          subValue: totalConsultations > bookedPatients ? `(${totalConsultations} bookings)` : undefined,
          measure: 'Booked Patients',
          target: '10+',
          ok: bookedPatients >= 10,
          source: `${bookedPatients} patients with ${totalConsultations} booked consultations in Cal.com/Clinic`
        },
        consult: { value: `${consult}`, measure: 'Completed Consultations', target: '5+', ok: consult >= 5, source: 'clinic_visits (completed)' },
        treat: { value: `${treat}`, measure: 'Active Care Patients', target: '10+', ok: treat >= 10, source: 'leads with packages/visits' },
        review: { value: `${review}`, measure: 'Google Reviews', target: '5+', ok: review >= 5, source: 'clinic_reviews' },
        retain: { value: `${retain}`, measure: 'Repeat Consultations', target: '2+', ok: retain >= 2, source: 'clinic_visits (lead_id with >1 completed)' },
        refer: { value: `${refer}`, measure: 'Referral Rewards', target: '2+', ok: false, source: 'Not implemented' },
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/patients', requireUser, async (req, res) => {
  try {
    const uid = req.user.id;
    const isSuper = isAdminRole(req.user?.accessRole, req.user) || req.user?.accessRole === 'leader';
    const search = req.query.search ? `%${req.query.search}%` : null;
    const rawBranch = req.query.branch && req.query.branch !== 'all'
      ? String(req.query.branch).replace(/\s*\(Default\)\s*/i, '').replace(/\s*\bbranch\b\s*/i, '').trim()
      : '';
    const branchPattern = rawBranch ? `%${rawBranch.toLowerCase()}%` : null;
    const params = isSuper ? [] : [uid];
    let searchClause = '';
    if (search) {
      params.push(search);
      searchClause = `AND (l.first_name ILIKE $${params.length} OR l.last_name ILIKE $${params.length} OR l.phone ILIKE $${params.length} OR l.email ILIKE $${params.length})`;
    }
    let branchClause = '';
    if (branchPattern) {
      params.push(branchPattern);
      const bi = params.length;
      branchClause = `AND (
        LOWER(COALESCE(l.company, '')) LIKE $${bi}
        OR COALESCE(l.company, '') = ''
        OR LOWER(COALESCE(l.company, '')) LIKE '%aura%'
        OR EXISTS (SELECT 1 FROM clinic_appointments a WHERE a.lead_id = l.id AND LOWER(COALESCE(a.branch, '')) LIKE $${bi})
        OR EXISTS (SELECT 1 FROM clinic_visits v WHERE v.lead_id = l.id AND LOWER(COALESCE(v.branch, '')) LIKE $${bi})
      )`;
    }

    const r = await db.query(
      `SELECT l.id, l.first_name, l.last_name, l.email,
              COALESCE(NULLIF(l.phone, ''), (
                SELECT COALESCE(ac.from_phone, ac.to_phone)
                  FROM ai_calls ac
                 WHERE ac.lead_id = l.id
                   AND COALESCE(ac.from_phone, ac.to_phone) IS NOT NULL
                 ORDER BY ac.started_at DESC NULLS LAST LIMIT 1
              ), NULLIF(regexp_replace(COALESCE(l.email, ''), '^noemail\\+([0-9]{10})@auralaser\\.co\\.in$', '\\1'), l.email)) AS phone,
              COALESCE(
                (SELECT NULLIF(TRIM(COALESCE(ac.lead_name_english, ac.lead_name)), '')
                   FROM ai_calls ac
                  WHERE ac.lead_id = l.id
                    AND NULLIF(TRIM(COALESCE(ac.lead_name_english, ac.lead_name)), '') IS NOT NULL
                    AND LOWER(TRIM(COALESCE(ac.lead_name_english, ac.lead_name))) NOT IN ('patient','unknown','unknown caller','unknown contact','busy for five')
                    AND LOWER(TRIM(COALESCE(ac.lead_name_english, ac.lead_name))) NOT LIKE 'patient %'
                    AND LOWER(TRIM(COALESCE(ac.lead_name_english, ac.lead_name))) NOT LIKE '% patient'
                    AND COALESCE(ac.lead_name_english, ac.lead_name, '') !~ '[ऀ-ॿ]'
                  ORDER BY ac.started_at DESC NULLS LAST LIMIT 1),
                NULLIF(TRIM(CONCAT_WS(' ', NULLIF(l.first_name, 'Patient'), NULLIF(l.last_name, 'Patient'))), '')
              ) AS display_name,
              l.company, l.status,
              l.pipeline_stage, l.deal_value, l.created_at,
              ((SELECT COUNT(*)::int FROM clinic_appointments a WHERE a.lead_id = l.id AND COALESCE(LOWER(a.status), '') NOT IN ('cancelled', 'canceled')) +
               (SELECT COUNT(*)::int FROM calendly_events ce WHERE COALESCE(ce.is_deleted, false) = false AND COALESCE(LOWER(ce.status), '') NOT IN ('cancelled', 'canceled', 'rejected') AND (
                 (ce.invitee_email IS NOT NULL AND ce.invitee_email <> '' AND LOWER(ce.invitee_email) = LOWER(l.email))
                 OR (LENGTH(REGEXP_REPLACE(COALESCE(l.phone, ''), '[^0-9]', '', 'g')) >= 10 AND ce.questions->>'Phone / WhatsApp' LIKE '%' || RIGHT(REGEXP_REPLACE(l.phone, '[^0-9]', '', 'g'), 10))
                 OR (ce.invitee_name IS NOT NULL AND ce.invitee_name <> '' AND TRIM(CONCAT_WS(' ', l.first_name, l.last_name)) <> '' AND LOWER(TRIM(ce.invitee_name)) = LOWER(TRIM(CONCAT_WS(' ', l.first_name, l.last_name))))
               ))) AS appointments,
              (SELECT COUNT(*)::int FROM clinic_visits v WHERE v.lead_id = l.id) AS visits,
              (SELECT MAX(v.visit_date) FROM clinic_visits v WHERE v.lead_id = l.id) AS last_visit,
              (SELECT COUNT(*)::int FROM clinic_packages p WHERE p.lead_id = l.id) AS packages,
              (SELECT COALESCE(SUM(p.amount),0)::numeric FROM clinic_packages p WHERE p.lead_id = l.id) AS package_value
         FROM leads l
        WHERE (${isSuper ? '1=1' : '(l.user_id = $1 OR l.user_id IS NULL)'})
          AND (
            l.pipeline_stage IN ('New Patient', 'Patient', 'Active Patient', 'Consultation', 'Follow-up')
            OR l.pipeline_stage ILIKE 'Stage%'
            OR l.designation ILIKE '%patient%'
            OR l.source IN ('Clinic OS', 'Cal.com Booking')
            OR EXISTS (SELECT 1 FROM clinic_appointments a WHERE a.lead_id = l.id)
            OR EXISTS (SELECT 1 FROM clinic_notes n WHERE n.lead_id = l.id)
            OR EXISTS (SELECT 1 FROM clinic_packages p WHERE p.lead_id = l.id)
            OR EXISTS (SELECT 1 FROM calendly_events ce WHERE 
              (ce.invitee_email IS NOT NULL AND ce.invitee_email <> '' AND LOWER(ce.invitee_email) = LOWER(l.email))
              OR (l.phone IS NOT NULL AND l.phone <> '' AND ce.questions->>'Phone / WhatsApp' LIKE '%' || RIGHT(REGEXP_REPLACE(l.phone, '[^0-9]', '', 'g'), 10))
              OR (ce.invitee_name IS NOT NULL AND ce.invitee_name <> '' AND (
                   LOWER(TRIM(ce.invitee_name)) = LOWER(TRIM(CONCAT(l.first_name, ' ', l.last_name))) 
                   OR LOWER(TRIM(ce.invitee_name)) = LOWER(TRIM(l.first_name))
                 ))
            )
          )
          ${searchClause}
          ${branchClause}
        ORDER BY COALESCE(l.updated_at, l.created_at) DESC
        LIMIT 250`,
      params
    );
    res.json({ patients: r.rows });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/patients', requireUser, async (req, res) => {
  try {
    const { firstName, lastName, name, phone, email, company, treatment, branch } = req.body || {};
    let first = firstName;
    let last = lastName;
    if (!first && name) {
      const parts = name.trim().split(/\s+/);
      first = parts[0] || 'Patient';
      last = parts.slice(1).join(' ') || 'Patient';
    }
    first = (first || 'Patient').trim();
    last = (last || 'Patient').trim();

    const patientEmail = cleanEmail(email);

    const ins = await db.query(
      `INSERT INTO leads (
        user_id, first_name, last_name, email, phone, company, country, designation, industry,
        pipeline_stage, status, source, created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, 'India', 'Patient', 'Healthcare / Clinic',
        'Active Patient', 'Active', 'Clinic OS', NOW(), NOW()
      )
      RETURNING *`,
      [req.user.id, first, last, patientEmail, phone ? phone.trim() : null, branch || company || 'Alkapuri branch']
    );

    const lead = ins.rows[0];

    // If initial treatment or note provided, create note
    if (treatment) {
      await db.query(
        `INSERT INTO clinic_notes (user_id, lead_id, kind, title, body, created_at)
         VALUES ($1, $2, 'consult', 'Patient Registration', $3, NOW())`,
        [req.user.id, lead.id, `Patient registered with interest in: ${treatment} at ${branch || 'Alkapuri Main Clinic'}`]
      );
    }

    await audit(req.user.id, 'created', 'patient', lead.id);
    res.json({ success: true, patient: lead });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// n8n Website Inquiry Webhook — adds/updates contact in leads + logs inquiry note
router.post('/n8n/inquiry', async (req, res) => {
  try {
    const apiKey = req.headers['x-api-key'];
    if (!process.env.N8N_LOG_KEY || !apiKey || apiKey !== process.env.N8N_LOG_KEY) {
      return res.status(401).json({ error: 'Unauthorized: invalid x-api-key' });
    }

    const {
      first_name,
      last_name,
      full_name,
      phone,
      email,
      preferred_branch,
      purpose_of_visit,
      time_slot,
      skin_goals,
      lead_source,
    } = req.body || {};

    const cleanVal = (v) => {
      const s = String(v ?? '').trim();
      return !s || s.toLowerCase() === 'none' ? '' : s;
    };

    const digits = String(phone || '').replace(/\D/g, '');
    const last10 = digits.slice(-10);
    if (!/^[6-9]\d{9}$/.test(last10)) {
      return res.status(400).json({ error: 'Valid 10-digit Indian phone number is required' });
    }
    const formattedPhone = '+91' + last10;

    let first = cleanVal(first_name);
    let last = cleanVal(last_name);
    const full = cleanVal(full_name);
    if (!first && full) {
      const parts = full.split(/\s+/);
      first = parts[0] || 'Patient';
      last = parts.slice(1).join(' ');
    }
    first = first || 'Patient';
    last = last || '';

    const branch = cleanVal(preferred_branch) || 'Alkapuri';
    const source = cleanVal(lead_source) || 'Inquiry Form';
    const rawEmail = cleanVal(email);
    const patientEmail = rawEmail ? cleanEmail(rawEmail) : null;

    // Resolve clinic owner user_id
    const ownerRes = await db.query(
      `SELECT id FROM users WHERE role = 'owner' ORDER BY id ASC LIMIT 1`
    );
    const ownerId = ownerRes.rows[0]?.id || 1;

    // Check for existing lead by last 10 digits of phone
    const existingRes = await db.query(
      `SELECT * FROM leads
        WHERE RIGHT(REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $1
        ORDER BY updated_at DESC NULLS LAST, id DESC
        LIMIT 1`,
      [last10]
    );

    let lead;
    let created = false;
    if (existingRes.rows.length > 0) {
      lead = existingRes.rows[0];
      const upd = await db.query(
        `UPDATE leads
            SET first_name = COALESCE(NULLIF(first_name, ''), $1),
                last_name = COALESCE(NULLIF(last_name, ''), $2),
                email = COALESCE(NULLIF(email, ''), $3),
                company = COALESCE(NULLIF(company, ''), $4),
                updated_at = NOW()
          WHERE id = $5
          RETURNING *`,
        [first, last, patientEmail, branch, lead.id]
      );
      lead = upd.rows[0];
    } else {
      const ins = await db.query(
        `INSERT INTO leads (
          user_id, first_name, last_name, email, phone, company, country, designation, industry,
          pipeline_stage, status, source, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, 'India', 'Patient', 'Healthcare / Clinic',
          'New Inquiry', 'Active', $7, NOW(), NOW()
        )
        RETURNING *`,
        [ownerId, first, last, patientEmail, formattedPhone, branch, source]
      );
      lead = ins.rows[0];
      created = true;
    }

    const noteParts = [];
    if (cleanVal(purpose_of_visit)) noteParts.push(`Purpose: ${cleanVal(purpose_of_visit)}`);
    if (cleanVal(preferred_branch)) noteParts.push(`Branch: ${cleanVal(preferred_branch)}`);
    if (cleanVal(time_slot)) noteParts.push(`Preferred Slot: ${cleanVal(time_slot)}`);
    if (cleanVal(skin_goals)) noteParts.push(`Goals / Message: ${cleanVal(skin_goals)}`);
    if (noteParts.length > 0) {
      await db.query(
        `INSERT INTO clinic_notes (user_id, lead_id, kind, title, body, created_at)
         VALUES ($1, $2, 'consult', 'Website Inquiry Form', $3, NOW())`,
        [ownerId, lead.id, noteParts.join('\n')]
      );
    }

    res.json({ success: true, created, lead });
  } catch (err) {
    console.error('[n8n/inquiry]', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get('/patients/:id', requireUser, async (req, res) => {
  try {
    const uid = req.user.id;
    const leadId = req.params.id;

    const lead = await db.query('SELECT * FROM leads WHERE id = $1 AND (user_id = $2 OR user_id IS NULL)', [leadId, uid]);
    if (lead.rows.length === 0) return res.status(404).json({ error: 'Patient not found' });
    const patientRow = lead.rows[0];

    const [notes, appointments, packages, calls, visits] = await Promise.all([
      db.query('SELECT * FROM clinic_notes WHERE (user_id = $1 OR user_id IS NULL) AND lead_id = $2 ORDER BY created_at DESC LIMIT 50', [uid, leadId]),
      (async () => {
        const phoneDigits = String(patientRow?.phone || '').replace(/\D/g, '');
        const last10 = phoneDigits.length >= 10 ? phoneDigits.slice(-10) : '';
        const realEmail = patientRow?.email && !/noemail\+|@patient\.auraclinic\.in/i.test(patientRow.email)
          ? String(patientRow.email).trim()
          : '';
        const [appts, cal] = await Promise.all([
          db.query(
            `SELECT * FROM clinic_appointments
              WHERE (user_id = $1 OR user_id IS NULL)
                AND COALESCE(LOWER(status), '') NOT IN ('cancelled', 'canceled')
                AND (
                  lead_id = $2
                  OR ($3 <> '' AND RIGHT(REGEXP_REPLACE(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = $3)
                )
              ORDER BY starts_at DESC LIMIT 30`,
            [uid, leadId, last10]
          ),
          (last10 || realEmail) ? db.query(
            `SELECT * FROM calendly_events
              WHERE (user_id = $1 OR user_id IS NULL)
                AND COALESCE(is_deleted, false) = false
                AND COALESCE(LOWER(status), '') NOT IN ('cancelled', 'canceled', 'rejected')
                AND (
                  ($2 <> '' AND LOWER(COALESCE(invitee_email, '')) = LOWER($2))
                  OR ($3 <> '' AND COALESCE(questions->>'Phone / WhatsApp', '') LIKE '%' || $3)
                )
              ORDER BY start_time DESC LIMIT 30`,
            [uid, realEmail, last10]
          ) : { rows: [] }
        ]);
        const mappedCal = cal.rows.map(mapCalRowToClinic);
        const seen = new Set();
        return [...appts.rows, ...mappedCal]
          .filter((a) => {
            const key = `${a.cal_uid || a.id || ''}_${new Date(a.starts_at).toISOString()}`;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          })
          .sort((a, b) => new Date(b.starts_at) - new Date(a.starts_at));
      })(),
      db.query('SELECT * FROM clinic_packages WHERE (user_id = $1 OR user_id IS NULL) AND lead_id = $2 ORDER BY created_at DESC', [uid, leadId]),
      tryQuery(
        `SELECT id, status, started_at, duration_secs, transcript_summary, transcript, call_sid, booking_type
           FROM clinic_calls WHERE lead_id = $1 OR phone = $2
           UNION ALL
           SELECT id, status, started_at, duration_secs, transcript_summary, transcript, call_sid, booking_type
           FROM ai_calls WHERE lead_id = $1 OR to_phone = $2 OR from_phone = $2
           ORDER BY started_at DESC LIMIT 20`,
        [leadId, patientRow.phone || '']
      ),
      db.query('SELECT * FROM clinic_visits WHERE (user_id = $1 OR user_id IS NULL) AND lead_id = $2 ORDER BY visit_date DESC LIMIT 20', [uid, leadId]),
    ]);

    const isAdmin = isAdminRole(req.user?.accessRole, req.user);
    const patientCalls = isAdmin
      ? calls.rows
      : calls.rows.map((c) => ({ ...c, transcript: null, transcript_summary: null }));

    res.json({
      patient: patientRow,
      notes: notes.rows,
      appointments: appointments,
      packages: packages.rows,
      calls: patientCalls,
      visits: visits.rows,
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.delete('/patients/:id', requireUser, async (req, res) => {
  try {
    const leadId = req.params.id;
    const uid = req.user?.id;

    const pRes = await db.query('SELECT * FROM leads WHERE id = $1 AND (user_id = $2 OR user_id IS NULL)', [leadId, uid]);
    if (pRes.rows.length === 0) {
      return res.status(404).json({ error: 'Patient not found' });
    }
    const p = pRes.rows[0];

    // Mark matching calendly events as deleted so background sync won't revive them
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

    // Delete related records from child tables to prevent foreign key errors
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

    // Delete from leads table
    await db.query('DELETE FROM leads WHERE id = $1', [leadId]);

    await audit(uid || p.user_id, 'deleted', 'patient', leadId);

    res.json({ success: true, message: 'Patient deleted successfully', id: leadId });
  } catch (err) {
    console.error('Error deleting patient:', err);
    res.status(500).json({ error: err.message });
  }
});

// Update patient details (name, phone, email, branch/company)
router.patch('/patients/:id', requireUser, async (req, res) => {
  try {
    const leadId = req.params.id;
    const { firstName, lastName, name, phone, email, company, branch } = req.body || {};

    let first = firstName;
    let last = lastName;
    if (first === undefined && last === undefined && name !== undefined) {
      const parts = String(name || '').trim().split(/\s+/);
      first = parts[0] || '';
      last = parts.slice(1).join(' ') || '';
    }

    const updates = [];
    const params = [leadId];

    if (first !== undefined) {
      params.push((first || '').trim());
      updates.push(`first_name = $${params.length}`);
    }
    if (last !== undefined) {
      params.push((last || '').trim());
      updates.push(`last_name = $${params.length}`);
    }
    const fullNameClean = [first, last].filter(Boolean).join(' ').trim();
    if (fullNameClean) {
      params.push(cleanEnglishName(fullNameClean));
      updates.push(`name_english = $${params.length}`);
    }
    if (phone !== undefined) {
      params.push(phone ? String(phone).trim() : null);
      updates.push(`phone = $${params.length}`);
    }
    if (email !== undefined) {
      params.push(cleanEmail(email));
      updates.push(`email = $${params.length}`);
    }
    if (company !== undefined || branch !== undefined) {
      params.push(company || branch || null);
      updates.push(`company = $${params.length}`);
    }

    if (updates.length === 0) {
      return res.status(400).json({ error: 'No fields provided to update' });
    }

    updates.push(`updated_at = NOW()`);

    const q = `UPDATE leads SET ${updates.join(', ')} WHERE id = $1 RETURNING *`;
    const r = await db.query(q, params);

    if (r.rows.length === 0) {
      return res.status(404).json({ error: 'Patient not found' });
    }

    const updated = r.rows[0];

    // Cascade patient name to calls & appointments
    if (fullNameClean) {
      const displayClean = cleanEnglishName(fullNameClean);
      await db.query(
        `UPDATE ai_calls SET lead_name = $1, lead_name_english = $1, updated_at = NOW() WHERE lead_id = $2 OR to_phone = $3`,
        [displayClean, leadId, updated.phone]
      ).catch(() => {});

      await db.query(
        `UPDATE clinic_appointments SET patient_name = $1, updated_at = NOW() WHERE (phone = $2 OR patient_name = $2) AND (patient_name IS NULL OR patient_name = '' OR patient_name = phone OR patient_name = $2)`,
        [displayClean, updated.phone]
      ).catch(() => {});
    }

    await audit(req.user.id, 'updated', 'patient', leadId);
    res.json({ success: true, patient: updated });
  } catch (err) {
    console.error('Error updating patient:', err);
    res.status(500).json({ error: err.message });
  }
});

// Update patient care stage
router.patch('/patients/:id/stage', requireUser, async (req, res) => {
  try {
    const leadId = req.params.id;
    const { stage } = req.body || {};
    if (!stage) return res.status(400).json({ error: 'Stage is required' });

    await db.query('UPDATE leads SET pipeline_stage = $1, updated_at = NOW() WHERE id = $2', [stage, leadId]);

    await db.query(`
      INSERT INTO clinic_notes (user_id, lead_id, kind, title, body, created_at)
      VALUES ($1, $2, 'consult', 'Care Stage Updated', $3, NOW())
    `, [req.user?.id, leadId, `Patient care stage moved to "${stage}".`]).catch(() => {});

    res.json({ success: true, stage });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Convert sales lead to patient
router.post('/patients/convert-lead/:id', requireUser, async (req, res) => {
  try {
    const leadId = req.params.id;
    const { stage = 'Stage 1: Discover' } = req.body || {};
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
      req.user?.id || lead.user_id,
      leadId,
      `Lead "${[lead.first_name, lead.last_name].filter(Boolean).join(' ')}" was converted to an active Clinic Patient (${stage}).`
    ]).catch(() => {});

    await audit(req.user?.id || lead.user_id, 'converted', 'patient', leadId);

    res.json({ success: true, message: 'Lead converted to patient successfully', id: leadId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/notes', requireUser, async (req, res) => {
  try {
    const uid = req.user.id;
    const { leadId, kind, title, body, meta } = req.body || {};
    if (!body && !title) return res.status(400).json({ error: 'title or body required' });
    const r = await db.query(
      `INSERT INTO clinic_notes (user_id, lead_id, kind, title, body, meta)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb) RETURNING *`,
      [uid, leadId || null, kind || 'note', title || null, body || null, JSON.stringify(meta || {})]
    );
    await audit(uid, 'created', 'note', r.rows[0].id, title || String(body || '').slice(0, 80));
    res.json({ note: r.rows[0] });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------
router.get('/tasks', requireUser, async (req, res) => {
  try {
    const r = await db.query(
      `SELECT * FROM clinic_tasks WHERE user_id = $1 ORDER BY
         CASE WHEN status = 'open' THEN 0 ELSE 1 END,
         (priority = 'high') DESC, due_at NULLS LAST, created_at DESC`,
      [req.user.id]
    );
    res.json({ tasks: r.rows });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/tasks', requireUser, async (req, res) => {
  try {
    const { title, detail, priority, dueAt, href } = req.body || {};
    if (!title) return res.status(400).json({ error: 'title required' });
    const r = await db.query(
      `INSERT INTO clinic_tasks (user_id, title, detail, priority, due_at, href)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [req.user.id, title, detail || null, priority === 'high' ? 'high' : 'normal', dueAt || null, href || null]
    );
    await audit(req.user.id, 'created', 'task', r.rows[0].id, title);
    res.json({ task: r.rows[0] });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.patch('/tasks/:id', requireUser, async (req, res) => {
  try {
    const { status } = req.body || {};
    const r = await db.query(
      `UPDATE clinic_tasks SET status = $1 WHERE id = $2 AND user_id = $3 RETURNING *`,
      [status === 'done' ? 'done' : 'open', req.params.id, req.user.id]
    );
    if (r.rows.length === 0) return res.status(404).json({ error: 'Task not found' });
    await audit(req.user.id, status === 'done' ? 'completed' : 'reopened', 'task', req.params.id);
    res.json({ task: r.rows[0] });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ---------------------------------------------------------------------------
// Packages
// ---------------------------------------------------------------------------
router.post('/packages', requireUser, async (req, res) => {
  try {
    const uid = req.user.id;
    const { leadId, name, totalSessions, amount, paidAmount } = req.body || {};
    if (!name) return res.status(400).json({ error: 'name required' });
    const r = await db.query(
      `INSERT INTO clinic_packages (user_id, lead_id, name, total_sessions, amount, paid_amount)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [uid, leadId || null, name, Number(totalSessions) || 1, Number(amount) || 0, Number(paidAmount) || 0]
    );
    await audit(uid, 'created', 'package', r.rows[0].id, name);
    res.json({ package: r.rows[0] });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/packages/:id/use', requireUser, async (req, res) => {
  try {
    const r = await db.query(
      `UPDATE clinic_packages
          SET used_sessions = LEAST(total_sessions, used_sessions + 1),
              status = CASE WHEN used_sessions + 1 >= total_sessions THEN 'completed' ELSE status END
        WHERE id = $1 AND user_id = $2 RETURNING *`,
      [req.params.id, req.user.id]
    );
    if (r.rows.length === 0) return res.status(404).json({ error: 'Package not found' });
    await audit(req.user.id, 'session-used', 'package', req.params.id, `${r.rows[0].used_sessions}/${r.rows[0].total_sessions}`);
    res.json({ package: r.rows[0] });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ---------------------------------------------------------------------------
// Optional demo seed — never touches leads or any existing table.
// ---------------------------------------------------------------------------
router.post('/seed-demo', requireUser, async (req, res) => {
  try {
    const uid = req.user.id;
    const already = await db.query('SELECT 1 FROM clinic_seed_state WHERE user_id = $1', [uid]);
    if (already.rows.length > 0) return res.json({ seeded: false, reason: 'already-seeded' });

    const today = new Date();
    const at = (dayOffset, hour, minute = 0) => {
      const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() + dayOffset, hour, minute);
      return d.toISOString();
    };

    const rows = [
      ['Kavya Patel', '+91 98250 11021', 'Laser hair reduction', 'Alkapuri', at(0, 10, 0), 'confirmed', 4500],
      ['Aarti Shah', '+91 98980 22032', 'Bridal consult', 'Alkapuri', at(0, 11, 30), 'booked', 1500],
      ['Ravi Thakkar', '+91 97250 33043', 'Acne scar consult', 'Manjalpur', at(0, 14, 0), 'arrived', 1200],
      ['Sneha Joshi', '+91 99090 44054', 'HydraFacial', 'Vasna Bhayli', at(0, 16, 30), 'booked', 3200],
      ['Priya Mehta', '+91 98790 55065', 'Botox review', 'Alkapuri', at(1, 9, 30), 'booked', 0],
      ['Nisha Desai', '+91 98240 66076', 'Laser hair reduction', 'Manjalpur', at(2, 12, 0), 'booked', 4500],
    ];

    for (const r of rows) {
      await db.query(
        `INSERT INTO clinic_appointments
           (user_id, patient_name, phone, treatment, branch, starts_at, status, amount)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [uid, r[0], r[1], r[2], r[3], r[4], r[5], r[6]]
      );
    }

    await db.query(
      `INSERT INTO clinic_tasks (user_id, title, detail, priority, due_at)
       VALUES
        ($1,'Call Aarti about bridal package','She asked for a Saturday consult and a 6-sitting quote.', 'high', NOW() + interval '2 hours'),
        ($1,'Send payment link to Ravi','Acne scar package, ₹18,000, 3 sittings.', 'normal', NOW() + interval '1 day'),
        ($1,'Reply to 3-star Google review','Review is assigned to Dr. Aditya.', 'high', NOW() + interval '4 hours')`,
      [uid]
    );

    await db.query(
      `INSERT INTO clinic_notes (user_id, kind, title, body)
       VALUES
        ($1,'system','Clinic OS enabled','Appointments, patient timeline and tasks are now live.'),
        ($1,'call','Call with Sneha Joshi','She wants a HydraFacial before her sister''s wedding. Happy with the ₹3,200 quote.')`,
      [uid]
    );

    await db.query('INSERT INTO clinic_seed_state (user_id) VALUES ($1)', [uid]);
    res.json({ seeded: true });
  } catch (err) {
    console.error('[clinic-os] seed:', err);
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
router.get('/settings', requireUser, async (req, res) => {
  try {
    let r = await db.query('SELECT * FROM clinic_settings WHERE user_id = $1', [req.user.id]);
    let row = r.rows[0];
    if (!row || !Array.isArray(row.branches) || row.branches.length === 0) {
      const shared = await db.query(
        `SELECT * FROM clinic_settings
          WHERE jsonb_typeof(branches) = 'array' AND jsonb_array_length(branches) > 0
          ORDER BY updated_at DESC NULLS LAST, user_id ASC
          LIMIT 1`
      );
      if (shared.rows[0]) {
        row = shared.rows[0];
      }
    }
    res.json({
      settings: row || {
        branches: [
          { name: 'Alkapuri branch', isDefault: true },
          { name: 'Manjalpur' },
          { name: 'Waghodia Road' },
          { name: 'Vasna Bhayli' },
        ],
        treatments: [],
        hours: {},
        ai_notes: '',
        consent: {},
      },
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.put('/settings', requireUser, async (req, res) => {
  try {
    const uid = req.user.id;
    const { clinicName, branches, treatments, hours, aiNotes, consent } = req.body || {};
    const r = await db.query(
      `INSERT INTO clinic_settings (user_id, clinic_name, branches, treatments, hours, ai_notes, consent)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (user_id) DO UPDATE SET
         clinic_name = EXCLUDED.clinic_name,
         branches = EXCLUDED.branches,
         treatments = EXCLUDED.treatments,
         hours = EXCLUDED.hours,
         ai_notes = EXCLUDED.ai_notes,
         consent = EXCLUDED.consent,
         updated_at = NOW()
       RETURNING *`,
      [uid, clinicName || null, JSON.stringify(branches || []), JSON.stringify(treatments || []), JSON.stringify(hours || {}), aiNotes || '', JSON.stringify(consent || {})]
    );
    await audit(uid, 'updated', 'settings', 'clinic');
    res.json({ settings: r.rows[0] });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ---------------------------------------------------------------------------
// Playbooks
// ---------------------------------------------------------------------------
// Treatment Playbooks
// ---------------------------------------------------------------------------
const DEFAULT_PLAYBOOKS = [
  {
    title: 'Bridal countdown',
    who: 'Brides, grooms and families, 2 to 6 months before the wedding',
    status: 'Live',
    enrolled_count: 146,
    conv_count: 61,
    guardrails: [
      'No diagnosis or medical advice from AI',
      'Clinical words reach a doctor within 15 minutes',
      'Opt out honoured on every message',
      'Plan prices only after the doctor’s consult'
    ],
    channels: ['AI voice', 'WhatsApp', 'SMS backup', 'Staff tasks'],
    steps: [
      { title: 'Lead mentions a wedding', when: 'Instant', detail: 'Tagged Bridal from any channel. Wedding date asked in the first reply.', channel: 'System' },
      { title: 'AI qualification call', when: 'Within 5 min', detail: 'Asks the date, concerns, who else in the family wants treatment, and the preferred branch.', channel: 'AI voice' },
      { title: 'Consult with a doctor', when: 'Within 7 days', detail: 'Doctor builds the plan. Aura books every sitting backwards from the wedding date.', channel: 'Doctor' },
      { title: 'Countdown sittings', when: '90 to 30 days before', detail: 'Peels, LHR and HydraFacial sittings with reminders 3 days and 1 day before each.', channel: 'WhatsApp' },
      { title: 'Final glow', when: '7 days and 1 day before', detail: 'Last session, aftercare and a good luck message.', channel: 'WhatsApp' },
      { title: 'After the wedding', when: '14 days after', detail: 'Review request and a couple or family maintenance package.', channel: 'AI voice' }
    ]
  },
  {
    title: 'Laser Hair Reduction',
    who: 'Women 18 to 40, and men for back, chest and beard shaping',
    status: 'Live',
    enrolled_count: 412,
    conv_count: 138,
    guardrails: [
      'No diagnosis or medical advice from AI',
      'Clinical words reach a doctor within 15 minutes',
      'Opt out honoured on every message',
      'Safety screen before the first session',
      'Package prices allowed on chat'
    ],
    channels: ['AI voice', 'WhatsApp', 'SMS backup', 'Staff tasks'],
    steps: [
      { title: 'New LHR enquiry', when: 'Instant', detail: 'Area of interest captured from the ad or message.', channel: 'System' },
      { title: 'AI call with safety screen', when: 'Within 5 min', detail: 'Area, pregnancy, isotretinoin, light sensitive medicines, recent tan. Any yes goes to the doctor.', channel: 'AI voice' },
      { title: 'Consult and patch test', when: 'Within 3 days', detail: 'Doctor confirms the plan and package.', channel: 'Doctor' },
      { title: 'Every sitting', when: 'Every 4 to 6 weeks', detail: 'Next sitting booked before the patient leaves. Reminders 3 days and 1 day before.', channel: 'WhatsApp' },
      { title: 'Missed sitting', when: '3 days late', detail: 'AI recovery call. A second miss creates a staff task.', channel: 'AI voice' },
      { title: 'After the last sitting', when: '6 months later', detail: 'Touch up reminder and a review request.', channel: 'WhatsApp' }
    ]
  },
  {
    title: 'Acne and scars',
    who: 'Teens to early 30s, high social media use',
    status: 'Live',
    enrolled_count: 238,
    conv_count: 74,
    guardrails: [
      'No diagnosis or medical advice from AI',
      'Clinical words reach a doctor within 15 minutes',
      'Opt out honoured on every message',
      'Prescriptions only from the doctor'
    ],
    channels: ['AI voice', 'WhatsApp', 'SMS backup', 'Staff tasks'],
    steps: [
      { title: 'Skin analysis or enquiry', when: 'Instant', detail: 'Acne score from skin AI attached to the lead.', channel: 'System' },
      { title: 'AI call', when: 'Within 5 min', detail: 'Concern, duration, past treatments, budget comfort.', channel: 'AI voice' },
      { title: 'Medical plan first', when: 'Week 1', detail: 'Doctor led plan, then peels, then CO2 for scars.', channel: 'Doctor' },
      { title: 'Progress check ins', when: 'Every 4 weeks', detail: 'Photo comparison with consent.', channel: 'WhatsApp' },
      { title: 'Scar phase offer', when: 'After acne is controlled', detail: 'CO2 fractional consult suggested by the doctor.', channel: 'Staff task' }
    ]
  },
  {
    title: 'Hair loss: PRP and GFC',
    who: 'Men 25 to 45, women with thinning',
    status: 'Live',
    enrolled_count: 183,
    conv_count: 52,
    guardrails: [
      'No diagnosis or medical advice from AI',
      'Clinical words reach a doctor within 15 minutes',
      'Opt out honoured on every message'
    ],
    channels: ['AI voice', 'WhatsApp', 'SMS backup', 'Staff tasks'],
    steps: [
      { title: 'Hair enquiry', when: 'Instant', detail: 'Tagged hair loss.', channel: 'System' },
      { title: 'AI call', when: 'Within 5 min', detail: 'Duration, family history, pattern, branch.', channel: 'AI voice' },
      { title: 'Density assessment', when: 'Within 7 days', detail: 'Doctor assessment and plan.', channel: 'Doctor' },
      { title: 'Monthly sittings', when: 'Every 4 weeks', detail: 'Reminders start 10 days early.', channel: 'WhatsApp' },
      { title: '3 and 6 month review', when: 'Month 3 and 6', detail: 'Photo comparison. Non responders offered a transplant consult.', channel: 'Doctor' }
    ]
  },
  {
    title: 'Hair and beard transplant',
    who: 'Men 25 to 50, high ticket, long decision cycle',
    status: 'Live',
    enrolled_count: 64,
    conv_count: 9,
    guardrails: [
      'No diagnosis or medical advice from AI',
      'Clinical words reach a doctor within 15 minutes',
      'Opt out honoured on every message',
      'Graft estimates only from the doctor'
    ],
    channels: ['Staff task', 'WhatsApp', 'Doctor'],
    steps: [
      { title: 'Transplant enquiry', when: 'Instant', detail: 'Flagged high value.', channel: 'System' },
      { title: 'Counsellor call', when: 'Same day', detail: 'A human counsellor calls, not AI.', channel: 'Staff task' },
      { title: 'Nurture', when: 'Days 1 to 30', detail: 'Results stories, doctor explainer videos and FAQs.', channel: 'WhatsApp' },
      { title: 'Consult and EMI', when: 'When ready', detail: 'Doctor consult, then quote and EMI link.', channel: 'Doctor' },
      { title: 'Post op care', when: '12 months', detail: 'Follow ups at day 1, 10, month 3, 6 and 12.', channel: 'WhatsApp' }
    ]
  },
  {
    title: 'Anti ageing',
    who: 'Women and men 30 to 55',
    status: 'Live',
    enrolled_count: 121,
    conv_count: 38,
    guardrails: [
      'No diagnosis or medical advice from AI',
      'Clinical words reach a doctor within 15 minutes',
      'Opt out honoured on every message',
      'Injectable prices only after consult'
    ],
    channels: ['AI voice', 'WhatsApp', 'Doctor'],
    steps: [
      { title: 'Enquiry', when: 'Instant', detail: 'Tagged anti ageing.', channel: 'System' },
      { title: 'AI call', when: 'Within 5 min', detail: 'Concern and preferred doctor.', channel: 'AI voice' },
      { title: 'Private consult', when: 'Within 7 days', detail: 'Doctor credentials shared before the visit.', channel: 'Doctor' },
      { title: '2 week review', when: 'Day 14', detail: 'Review visit booked at treatment time.', channel: 'WhatsApp' },
      { title: 'Repeat reminder', when: 'Month 4 to 6', detail: 'Maintenance reminder.', channel: 'WhatsApp' }
    ]
  },
  {
    title: 'IV glutathione and glow',
    who: 'Event and festive season buyers',
    status: 'Seasonal',
    enrolled_count: 88,
    conv_count: 31,
    guardrails: [
      'No diagnosis or medical advice from AI',
      'Clinical words reach a doctor within 15 minutes',
      'Opt out honoured on every message',
      'Medical screening before every IV session'
    ],
    channels: ['WhatsApp', 'AI voice', 'Doctor'],
    steps: [
      { title: 'Festive campaign', when: 'Navratri, Diwali, weddings', detail: 'Offer to opted in patients only.', channel: 'WhatsApp' },
      { title: 'AI call', when: 'Within 5 min', detail: 'Event date and medical screening questions.', channel: 'AI voice' },
      { title: 'Doctor screening', when: 'Before session 1', detail: 'Doctor approves Basic or Advanced protocol.', channel: 'Doctor' },
      { title: 'Session reminders', when: 'Weekly', detail: 'Reminders and aftercare.', channel: 'WhatsApp' }
    ]
  },
  {
    title: 'Vitiligo and routine skin',
    who: 'All ages, medical need',
    status: 'Live',
    enrolled_count: 97,
    conv_count: 44,
    guardrails: [
      'No diagnosis or medical advice from AI',
      'Clinical words reach a doctor within 15 minutes',
      'Opt out honoured on every message'
    ],
    channels: ['AI voice', 'WhatsApp', 'Doctor'],
    steps: [
      { title: 'Medical enquiry', when: 'Instant', detail: 'Tagged medical.', channel: 'System' },
      { title: 'Consult booking', when: 'Within 3 days', detail: 'Earliest doctor slot offered.', channel: 'AI voice' },
      { title: 'Adherence reminders', when: 'Daily or weekly', detail: 'Medicine and phototherapy reminders.', channel: 'WhatsApp' },
      { title: 'Monthly review', when: 'Every month', detail: 'Progress photos with consent.', channel: 'Doctor' }
    ]
  },
  {
    title: 'Intimate care, private',
    who: 'Women 30 plus, often after pregnancy',
    status: 'Private',
    enrolled_count: 23,
    conv_count: 11,
    guardrails: [
      'No diagnosis or medical advice from AI',
      'Clinical words reach a doctor within 15 minutes',
      'Opt out honoured on every message',
      'No promotional WhatsApp, ever',
      'Female counsellor only',
      'Restricted record access'
    ],
    channels: ['Staff task', 'Doctor', 'WhatsApp'],
    steps: [
      { title: 'Private enquiry', when: 'Instant', detail: 'Hidden from shared inboxes and reports by name.', channel: 'System' },
      { title: 'Female counsellor callback', when: 'Same day', detail: 'Discreet call at the patient’s chosen time.', channel: 'Staff task' },
      { title: 'Doctor consult', when: 'Within 7 days', detail: 'Neutral wording in all reminders.', channel: 'Doctor' },
      { title: 'Follow up', when: 'Per protocol', detail: 'Neutral reminders only, no offers.', channel: 'WhatsApp' }
    ]
  },
  {
    title: 'Online consultation',
    who: 'Patients outside Vadodara, Surat and Ranchi',
    status: 'Live',
    enrolled_count: 56,
    conv_count: 19,
    guardrails: [
      'No diagnosis or medical advice from AI',
      'Clinical words reach a doctor within 15 minutes',
      'Opt out honoured on every message'
    ],
    channels: ['WhatsApp', 'Doctor', 'AI voice'],
    steps: [
      { title: 'Out of city enquiry', when: 'Instant', detail: 'City detected from number or message.', channel: 'System' },
      { title: 'Paid slot booking', when: 'Within 1 day', detail: 'Video slot with Dr. Aditya Shah and a payment link.', channel: 'WhatsApp' },
      { title: 'Video consult', when: 'As booked', detail: 'Prescription shared after the call.', channel: 'Doctor' },
      { title: 'In clinic visit', when: 'If needed', detail: 'Nearest branch offered when a procedure is required.', channel: 'AI voice' }
    ]
  }
];

router.get('/playbooks', requireUser, async (req, res) => {
  try {
    let r = await db.query('SELECT * FROM clinic_playbooks WHERE user_id = $1 ORDER BY id ASC', [req.user.id]);
    if (r.rows.length === 0) {
      // Auto-seed default clinical playbooks for this user
      for (const p of DEFAULT_PLAYBOOKS) {
        await db.query(
          `INSERT INTO clinic_playbooks (user_id, title, who, status, enrolled_count, conv_count, guardrails, channels, steps, body, active)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, TRUE)`,
          [
            req.user.id,
            p.title,
            p.who,
            p.status,
            p.enrolled_count,
            p.conv_count,
            JSON.stringify(p.guardrails),
            JSON.stringify(p.channels),
            JSON.stringify(p.steps),
            p.who
          ]
        );
      }
      r = await db.query('SELECT * FROM clinic_playbooks WHERE user_id = $1 ORDER BY id ASC', [req.user.id]);
    }
    res.json({ playbooks: r.rows });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/playbooks', requireUser, async (req, res) => {
  try {
    const { title, who, status, enrolled_count, conv_count, guardrails, channels, steps, channel, stage, body } = req.body || {};
    if (!title) return res.status(400).json({ error: 'Title is required' });
    const r = await db.query(
      `INSERT INTO clinic_playbooks (user_id, title, who, status, enrolled_count, conv_count, guardrails, channels, steps, channel, stage, body, active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, TRUE) RETURNING *`,
      [
        req.user.id,
        title,
        who || '',
        status || 'Live',
        parseInt(enrolled_count, 10) || 0,
        parseInt(conv_count, 10) || 0,
        JSON.stringify(Array.isArray(guardrails) ? guardrails : ['No diagnosis or medical advice from AI', 'Clinical words reach a doctor within 15 minutes', 'Opt out honoured on every message']),
        JSON.stringify(Array.isArray(channels) ? channels : ['AI voice', 'WhatsApp', 'Doctor']),
        JSON.stringify(Array.isArray(steps) ? steps : []),
        channel || 'call',
        stage || null,
        body || who || ''
      ]
    );
    await audit(req.user.id, 'created', 'playbook', r.rows[0].id, title);
    res.json({ playbook: r.rows[0] });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.patch('/playbooks/:id', requireUser, async (req, res) => {
  try {
    const { active, title, who, status, enrolled_count, conv_count, guardrails, channels, steps, body } = req.body || {};
    const sets = []; const vals = [];
    if (typeof active === 'boolean') { vals.push(active); sets.push(`active = $${vals.length}`); }
    if (title !== undefined) { vals.push(title); sets.push(`title = $${vals.length}`); }
    if (who !== undefined) { vals.push(who); sets.push(`who = $${vals.length}`); }
    if (status !== undefined) { vals.push(status); sets.push(`status = $${vals.length}`); }
    if (enrolled_count !== undefined) { vals.push(parseInt(enrolled_count, 10) || 0); sets.push(`enrolled_count = $${vals.length}`); }
    if (conv_count !== undefined) { vals.push(parseInt(conv_count, 10) || 0); sets.push(`conv_count = $${vals.length}`); }
    if (guardrails !== undefined) { vals.push(JSON.stringify(guardrails)); sets.push(`guardrails = $${vals.length}`); }
    if (channels !== undefined) { vals.push(JSON.stringify(channels)); sets.push(`channels = $${vals.length}`); }
    if (steps !== undefined) { vals.push(JSON.stringify(steps)); sets.push(`steps = $${vals.length}`); }
    if (body !== undefined) { vals.push(body); sets.push(`body = $${vals.length}`); }

    if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
    vals.push(req.params.id, req.user.id);
    const r = await db.query(`UPDATE clinic_playbooks SET ${sets.join(', ')} WHERE id = $${vals.length - 1} AND user_id = $${vals.length} RETURNING *`, vals);
    if (r.rows.length === 0) return res.status(404).json({ error: 'Playbook not found' });
    await audit(req.user.id, 'updated', 'playbook', req.params.id);
    res.json({ playbook: r.rows[0] });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.delete('/playbooks/:id', requireUser, async (req, res) => {
  try {
    const r = await db.query('DELETE FROM clinic_playbooks WHERE id = $1 AND user_id = $2 RETURNING *', [req.params.id, req.user.id]);
    if (r.rows.length === 0) return res.status(404).json({ error: 'Playbook not found' });
    await audit(req.user.id, 'deleted', 'playbook', req.params.id);
    res.json({ success: true, deleted: r.rows[0] });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/playbooks/:id/test', requireUser, async (req, res) => {
  try {
    const { patient_name, phone, branch } = req.body || {};
    const r = await db.query('SELECT * FROM clinic_playbooks WHERE id = $1 AND user_id = $2', [req.params.id, req.user.id]);
    if (r.rows.length === 0) return res.status(404).json({ error: 'Playbook not found' });
    const playbook = r.rows[0];
    const steps = Array.isArray(playbook.steps) ? playbook.steps : [];

    const simulatedTimeline = steps.map((s, idx) => ({
      step_number: idx + 1,
      title: s.title,
      channel: s.channel,
      when: s.when,
      status: idx === 0 ? 'Executed successfully' : (idx === 1 ? 'Scheduled / Dispatched' : 'Queued per protocol'),
      simulated_at: new Date(Date.now() + idx * 60000).toISOString(),
      preview_action: `Triggered [${s.channel}] for ${patient_name || 'Sample Patient'} (${phone || 'Test Phone'}) - ${s.title}`
    }));

    await audit(req.user.id, 'tested', 'playbook', playbook.id, `Simulated for ${patient_name || phone || 'Sample Patient'}`);

    res.json({
      success: true,
      playbook_id: playbook.id,
      playbook_title: playbook.title,
      patient_name: patient_name || 'Mansi Patel',
      phone: phone || '+91 916352504304',
      branch: branch || 'Alkapuri',
      timeline: simulatedTimeline
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ---------------------------------------------------------------------------
// Reviews
// ---------------------------------------------------------------------------

const GOOGLE_REVIEW_BRANCHES = [
  { branch: 'Alkapuri, Vadodara', placeId: 'ChIJJ6F-I7vIXzkRN6vZteeU53o' },
  { branch: 'Manjalpur, Vadodara', placeId: 'ChIJ917igI7FXzkRdmda7ukJOkA' },
  { branch: 'Vasna-Bhayli, Vadodara', placeId: 'ChIJo3WzCevHXzkRNQM_a0j-BUc' },
  { branch: 'Waghodia Road, Vadodara', placeId: 'ChIJ34VyRrvFXzkR9uM-uaHgidA' },
  { branch: 'Majura Gate, Surat', placeId: 'ChIJK64GThdP4DsRQ1Hp2tUmikI' },
];

router.post('/reviews/sync-google', requireUser, async (req, res) => {
  const apiKey = process.env.SERPAPI_API_KEY;
  if (!apiKey) return res.status(503).json({ error: 'SERPAPI_API_KEY is not configured on the server.' });

  const uid = req.user.id;
  const restart = req.body?.restart === true;
  const PAGE_SIZE = 1; // One page per branch per request keeps Vercel execution bounded.
  try {
    if (restart) {
      await db.query('DELETE FROM clinic_review_sync_state WHERE user_id = $1', [uid]);
    }

    for (const location of GOOGLE_REVIEW_BRANCHES) {
      await db.query(
        `INSERT INTO clinic_review_sync_state (user_id, branch, place_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (user_id, branch) DO NOTHING`,
        [uid, location.branch, location.placeId]
      );
    }

    const results = [];
    let imported = 0;
    for (const location of GOOGLE_REVIEW_BRANCHES) {
      const stateResult = await db.query(
        'SELECT * FROM clinic_review_sync_state WHERE user_id = $1 AND branch = $2',
        [uid, location.branch]
      );
      const state = stateResult.rows[0];
      if (!state || state.completed) {
        results.push({
          branch: location.branch,
          pages: state?.pages_fetched || 0,
          fetchedAndSaved: 0,
          totalFetched: state?.reviews_fetched || 0,
          hasMore: false,
          completed: true,
          totalReviews: state?.total_reviews ?? null,
          rating: state?.rating ?? null,
        });
        continue;
      }

      try {
        const requestReviews = async (params) => {
          const response = await fetch(`https://serpapi.com/search.json?${new URLSearchParams(params).toString()}`);
          const payload = await response.json();
          if (!response.ok || payload.error || payload.search_metadata?.status === 'Error') {
            throw new Error(payload.error || `SerpApi returned HTTP ${response.status}`);
          }
          return payload;
        };

        let dataId = state.data_id || null;
        const params = {
          engine: 'google_maps_reviews',
          sort_by: 'newestFirst',
          hl: 'en',
          api_key: apiKey,
        };
        if (state.next_page_token) params.next_page_token = state.next_page_token;
        if (dataId) params.data_id = dataId;
        else params.place_id = location.placeId;

        let payload;
        try {
          payload = await requestReviews(params);
        } catch (firstError) {
          // Resolve place_id to data_id once if the review engine rejects the place id.
          if (state.next_page_token || dataId) throw firstError;
          const place = await requestReviews({
            engine: 'google_maps',
            type: 'place',
            place_id: location.placeId,
            hl: 'en',
            api_key: apiKey,
          });
          dataId = place.place_results?.data_id;
          if (!dataId) throw firstError;
          payload = await requestReviews({
            engine: 'google_maps_reviews',
            data_id: dataId,
            sort_by: 'newestFirst',
            hl: 'en',
            api_key: apiKey,
          });
        }

        let pageImported = 0;
        const rows = Array.isArray(payload.reviews) ? payload.reviews : [];
        for (const item of rows) {
          const author = item.user?.name || item.user?.username || item.author || 'Google reviewer';
          const body = item.snippet || item.translated_snippet || item.extracted_snippet?.original || item.extracted_snippet?.translated || item.text || '';
          if (!String(body).trim()) continue;

          const externalId = String(item.review_id || item.id || item.link || `${location.placeId}:${author}:${item.iso_date || item.date || ''}:${String(body).slice(0, 80)}`);
          // Prefer SerpApi's absolute ISO timestamp; fall back to its date field
          // when that field is an absolute date (relative labels like "2 days ago"
          // are intentionally not parsed as real timestamps).
          const reviewDateValue = item.iso_date || item.date || null;
          const parsedReviewDate = reviewDateValue ? new Date(reviewDateValue) : null;
          const isoDate = parsedReviewDate && !Number.isNaN(parsedReviewDate.getTime())
            ? parsedReviewDate.toISOString()
            : null;
          const rating = Math.max(1, Math.min(5, Number(item.rating) || 5));
          const sourceUrl = item.link || payload.place_info?.reviews_link || null;
          await db.query(
            `INSERT INTO clinic_reviews (user_id, author, rating, channel, body, status, branch, source_url, external_id, created_at)
             VALUES ($1,$2,$3,'Google',$4,'new',$5,$6,$7,COALESCE($8::timestamptz,NOW()))
             ON CONFLICT (user_id, external_id) WHERE external_id IS NOT NULL
             DO UPDATE SET author=EXCLUDED.author, rating=EXCLUDED.rating, body=EXCLUDED.body,
               branch=EXCLUDED.branch, source_url=EXCLUDED.source_url,
               created_at = CASE
                 WHEN $8::timestamptz IS NOT NULL THEN EXCLUDED.created_at
                 ELSE clinic_reviews.created_at
               END`,
            [uid, author, rating, String(body).trim(), location.branch, sourceUrl, externalId, isoDate]
          );
          pageImported++;
        }

        const nextToken = payload.serpapi_pagination?.next_page_token || null;
        const completed = !nextToken;
        const totalFetched = Number(state.reviews_fetched || 0) + pageImported;
        const pagesFetched = Number(state.pages_fetched || 0) + 1;
        const totalReviews = Number.isFinite(Number(payload.place_info?.reviews))
          ? Number(payload.place_info.reviews)
          : state.total_reviews;
        const placeRating = Number.isFinite(Number(payload.place_info?.rating))
          ? Number(payload.place_info.rating)
          : state.rating;

        await db.query(
          `UPDATE clinic_review_sync_state
              SET data_id = $1,
                  next_page_token = $2,
                  completed = $3,
                  pages_fetched = $4,
                  reviews_fetched = $5,
                  total_reviews = $6,
                  rating = $7,
                  last_error = NULL,
                  updated_at = NOW()
            WHERE user_id = $8 AND branch = $9`,
          [dataId, nextToken, completed, pagesFetched, totalFetched, totalReviews ?? null, placeRating ?? null, uid, location.branch]
        );

        imported += pageImported;
        results.push({
          branch: location.branch,
          pages: pagesFetched,
          fetchedAndSaved: pageImported,
          totalFetched,
          hasMore: !completed,
          completed,
          totalReviews: totalReviews ?? null,
          rating: placeRating ?? null,
        });
      } catch (error) {
        await db.query(
          'UPDATE clinic_review_sync_state SET last_error = $1, updated_at = NOW() WHERE user_id = $2 AND branch = $3',
          [String(error.message || error).slice(0, 500), uid, location.branch]
        );
        results.push({
          branch: location.branch,
          pages: state.pages_fetched || 0,
          fetchedAndSaved: 0,
          totalFetched: state.reviews_fetched || 0,
          hasMore: !state.completed,
          completed: Boolean(state.completed),
          error: error.message || 'Google review sync failed',
        });
      }
    }

    const progress = await db.query(
      `SELECT COUNT(*) FILTER (WHERE completed)::int AS completed_branches,
              COUNT(*)::int AS total_branches,
              COALESCE(SUM(reviews_fetched), 0)::int AS reviews_fetched,
              COALESCE(SUM(pages_fetched), 0)::int AS pages_fetched
         FROM clinic_review_sync_state WHERE user_id = $1`,
      [uid]
    );
    const summary = progress.rows[0] || {};
    const hasMore = Number(summary.completed_branches || 0) < GOOGLE_REVIEW_BRANCHES.length;
    res.json({
      imported,
      branches: results,
      progress: {
        completedBranches: Number(summary.completed_branches || 0),
        totalBranches: GOOGLE_REVIEW_BRANCHES.length,
        reviewsFetched: Number(summary.reviews_fetched || 0),
        pagesFetched: Number(summary.pages_fetched || 0),
        hasMore,
      },
      warning: results.some((item) => item.error) ? 'Some branches could not be synced. Retry to resume failed branches.' : null,
    });
  } catch (error) {
    console.error('[clinic-os] Google review sync error:', error);
    res.status(500).json({ error: error.message || 'Google review sync failed' });
  }
});

router.get('/reviews', requireUser, async (req, res) => {
  try {
    const r = await db.query('SELECT * FROM clinic_reviews WHERE user_id = $1 ORDER BY created_at DESC LIMIT 5000', [req.user.id]);
    res.json({ reviews: r.rows });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/reviews', requireUser, async (req, res) => {
  try {
    const { leadId, author, rating, channel, body, branch, sourceUrl } = req.body || {};
    if (!author || !body) return res.status(400).json({ error: 'author and body required' });
    const r = await db.query(
      `INSERT INTO clinic_reviews (user_id, lead_id, author, rating, channel, body, branch, source_url)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [req.user.id, leadId || null, author, Number(rating) || 5, channel || 'Website', body, branch || null, sourceUrl || null]
    );
    await audit(req.user.id, 'created', 'review', r.rows[0].id, `${author}: ${String(body).slice(0, 60)}`);
    res.json({ review: r.rows[0] });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.patch('/reviews/:id/reply', requireUser, async (req, res) => {
  try {
    const { reply } = req.body || {};
    if (!reply) return res.status(400).json({ error: 'reply required' });
    const r = await db.query('UPDATE clinic_reviews SET reply = $1, status = $2 WHERE id = $3 AND user_id = $4 RETURNING *', [reply, 'replied', req.params.id, req.user.id]);
    if (r.rows.length === 0) return res.status(404).json({ error: 'Review not found' });
    await audit(req.user.id, 'replied', 'review', req.params.id);
    res.json({ review: r.rows[0] });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ---------------------------------------------------------------------------
// Retention (patients who haven't visited in N days)
// ---------------------------------------------------------------------------
router.get('/retention', requireUser, async (req, res) => {
  try {
    const days = Number(req.query.days) || 90;
    const r = await db.query(
      `SELECT l.id, l.first_name, l.last_name, l.phone, l.email,
              MAX(a.starts_at) AS last_visit,
              (SELECT name FROM clinic_packages p WHERE p.lead_id = l.id AND p.user_id = $1 ORDER BY created_at DESC LIMIT 1) AS last_package
         FROM leads l
         LEFT JOIN clinic_appointments a ON a.lead_id = l.id AND a.user_id = $1
        WHERE l.user_id = $1
        GROUP BY l.id, l.first_name, l.last_name, l.phone, l.email
        HAVING MAX(a.starts_at) < NOW() - ($2 || ' days')::interval
           OR MAX(a.starts_at) IS NULL
        ORDER BY last_visit NULLS FIRST
        LIMIT 200`,
      [req.user.id, days]
    );
    res.json({ patients: r.rows, days });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ---------------------------------------------------------------------------
// Campaigns (re-use Aura campaigns table)
// ---------------------------------------------------------------------------
router.get('/campaigns', requireUser, async (req, res) => {
  try {
    const r = await db.query(
      `SELECT id, name, COALESCE(segment, 'all_leads') AS segment, COALESCE(status, 'draft') AS status, 
              COALESCE(template, 'WhatsApp Broadcast') AS template, scheduled_at, 
              COALESCE(sent, 0) AS sent, COALESCE(delivered, 0) AS delivered, 
              COALESCE(replied, 0) AS replied, COALESCE(booked, 0) AS booked, 
              COALESCE(total, 0) AS total, created_at, 'whatsapp' AS channel
         FROM campaigns WHERE org_id = (SELECT org_id FROM users WHERE id = $1 LIMIT 1)

       UNION ALL

       SELECT
         bc.id, bc.name, COALESCE(bc.branch, 'all_leads') AS segment,
         CASE 
           WHEN bc.status = 'running' OR bc.enabled = TRUE THEN 'sent'
           WHEN bc.status = 'completed' THEN 'sent'
           WHEN bc.status = 'stopped' OR bc.enabled = FALSE THEN 'paused'
           ELSE 'draft'
         END AS status,
         'AI Voice Calling' AS template,
         bc.started_at AS scheduled_at,
         (SELECT COUNT(*)::int FROM bulk_attempts ba WHERE ba.campaign_id = bc.id AND ba.call_status IS NOT NULL) AS sent,
         (SELECT COUNT(*)::int FROM bulk_attempts ba WHERE ba.campaign_id = bc.id AND ba.call_status = 'completed') AS delivered,
         (SELECT COUNT(*)::int FROM bulk_attempts ba WHERE ba.campaign_id = bc.id AND ba.call_status = 'completed') AS replied,
         (SELECT COUNT(*)::int FROM bulk_contacts bc2 WHERE bc2.campaign_id = bc.id AND bc2.status = 'booked') AS booked,
         COALESCE(bc.total, 0) AS total,
         bc.created_at,
         'calling' AS channel
       FROM bulk_campaigns bc

       ORDER BY created_at DESC LIMIT 50`,
      [req.user.id]
    );
    res.json({ campaigns: r.rows });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ---------------------------------------------------------------------------
// Reports (comprehensive live Aura AI analytics aggregate)
// ---------------------------------------------------------------------------
router.get('/reports', requireUser, async (req, res) => {
  try {
    const uid = req.user.id;
    const allTime = req.query.all === '1' || req.query.days === 'all';
    const from = allTime
      ? new Date('2020-01-01T00:00:00.000Z')
      : (req.query.from ? new Date(req.query.from) : (() => { const d = new Date(); d.setDate(d.getDate() - 30); return d; })());
    const to = req.query.to ? new Date(req.query.to) : new Date();

    const [
      clinicApptsRes,
      calEventsRes,
      pkgRes,
      revRes,
      aiCallsRes,
      bulkCallsRes,
      leadsSummaryRes,
      leadsByStageRes,
      leadsBySourceRes,
      icpCountRes,
      waRes,
      emailRes,
      reviewsRes,
      visSummaryRes,
      visKeywordsRes,
    ] = await Promise.all([
      tryQuery(
        `SELECT status, branch, treatment, COUNT(*)::int AS n
           FROM clinic_appointments
          WHERE starts_at BETWEEN $1 AND $2
          GROUP BY 1, 2, 3`,
        [from, to]
      ),
      tryQuery(
        `SELECT id, event_name, resolved_concern, resolved_provider, resolved_branch, status, metadata, start_time
           FROM calendly_events
          WHERE COALESCE(is_deleted, false) = false
            AND start_time BETWEEN $1 AND $2`,
        [from, to]
      ),
      tryQuery(
        `SELECT status, COUNT(*)::int AS n
           FROM clinic_packages
          WHERE user_id = $1 AND created_at BETWEEN $2 AND $3
          GROUP BY 1`,
        [uid, from, to]
      ),
      tryQuery(
        `SELECT COALESCE(SUM(amount),0)::numeric AS sold,
                COALESCE(SUM(paid_amount),0)::numeric AS collected
           FROM clinic_packages
          WHERE user_id = $1 AND created_at BETWEEN $2 AND $3`,
        [uid, from, to]
      ),
      tryQuery(
        `SELECT id, status, outcome, duration_secs, agent_name, agent_type, provider, direction, started_at
           FROM ai_calls
          WHERE COALESCE(started_at, created_at) BETWEEN $1 AND $2`,
        [from, to]
      ),
      tryQuery(
        `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE call_status = 'completed')::int AS completed,
                COUNT(*) FILTER (WHERE outcome = 'booked')::int AS booked,
                COUNT(*) FILTER (WHERE call_status IN ('busy', 'no_answer', 'no-answer', 'failed'))::int AS missed,
                COALESCE(SUM(duration_sec), 0)::int AS duration_secs
           FROM bulk_attempts
          WHERE COALESCE(started_at, created_at) BETWEEN $1 AND $2`,
        [from, to]
      ),
      tryQuery(
        `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE created_at BETWEEN $1 AND $2)::int AS added_in_range,
                COUNT(*) FILTER (WHERE LOWER(COALESCE(pipeline_stage, '')) LIKE '%patient%' OR LOWER(COALESCE(status, '')) = 'active')::int AS active_patients,
                COUNT(*) FILTER (WHERE icp_id IS NOT NULL OR LOWER(COALESCE(source, '')) LIKE '%icp%')::int AS from_icp
           FROM leads`,
        [from, to]
      ),
      tryQuery(
        `SELECT COALESCE(NULLIF(TRIM(status), ''), 'New') AS stage, COUNT(*)::int AS n
           FROM leads
          GROUP BY 1
          ORDER BY n DESC
          LIMIT 10`
      ),
      tryQuery(
        `SELECT COALESCE(NULLIF(TRIM(source), ''), 'Direct / Other') AS source, COUNT(*)::int AS n
           FROM leads
          GROUP BY 1
          ORDER BY n DESC
          LIMIT 10`
      ),
      tryQuery(`SELECT COUNT(*)::int AS total FROM icps`),
      tryQuery(
        `SELECT COUNT(*) FILTER (WHERE direction = 'outbound')::int AS outbound_total,
                COUNT(*) FILTER (WHERE direction = 'outbound' AND status IN ('sent', 'delivered', 'read'))::int AS outbound_delivered,
                COUNT(*) FILTER (WHERE direction = 'outbound' AND status = 'read')::int AS outbound_read,
                COUNT(*) FILTER (WHERE direction = 'outbound' AND status IN ('failed', 'not_whatsapp'))::int AS outbound_failed,
                COUNT(*) FILTER (WHERE direction = 'inbound')::int AS inbound_replies,
                COUNT(DISTINCT conversation_id)::int AS active_threads
           FROM whatsapp_messages
          WHERE COALESCE(sent_at, timestamp, created_at) BETWEEN $1 AND $2`,
        [from, to]
      ),
      tryQuery(
        `SELECT COUNT(*)::int AS sent
           FROM outreach_emails
          WHERE COALESCE(sent_at, created_at) BETWEEN $1 AND $2`,
        [from, to]
      ),
      tryQuery(
        `SELECT COUNT(*)::int AS total,
                COALESCE(ROUND(AVG(rating)::numeric, 2), 0)::float AS avg_rating
           FROM clinic_reviews`
      ),
      tryQuery(`SELECT * FROM visibility_audit_summary ORDER BY id DESC LIMIT 1`),
      tryQuery(
        `SELECT id, keyword, category, target_city, branch, current_rank, previous_rank, rank_change,
                maps_rank, organic_rank, ai_overview_mentioned, last_checked_at
           FROM visibility_audit_keywords
          ORDER BY COALESCE(current_rank, 999) ASC, id ASC
          LIMIT 50`
      ),
    ]);

    // Combine Appointments (clinic_appointments + calendly_events) & split Consultation vs Partnership
    const apptStatusMap = new Map();
    let consultationsCount = 0;
    let partnershipsCount = 0;
    const branchApptMap = new Map();

    for (const r of clinicApptsRes.rows || []) {
      const st = String(r.status || 'booked').toLowerCase();
      apptStatusMap.set(st, (apptStatusMap.get(st) || 0) + Number(r.n || 0));
      const isPartner = /skinnonest|makeup|vishw|partnership/i.test(String(r.treatment || ''));
      if (isPartner) partnershipsCount += Number(r.n || 0);
      else consultationsCount += Number(r.n || 0);
      const br = r.branch || 'Alkapuri Main Clinic';
      branchApptMap.set(br, (branchApptMap.get(br) || 0) + Number(r.n || 0));
    }

    for (const c of calEventsRes.rows || []) {
      const st = String(c.status || 'confirmed').toLowerCase();
      apptStatusMap.set(st, (apptStatusMap.get(st) || 0) + 1);
      const md = c.metadata && typeof c.metadata === 'object' ? c.metadata : {};
      const isPartner = /skinnonest|vishw|misha|makeup/i.test(
        `${c.event_name || ''} ${c.resolved_concern || ''} ${c.resolved_provider || ''} ${JSON.stringify(md)}`
      );
      if (isPartner) {
        partnershipsCount += 1;
        branchApptMap.set('Online (Google Meet)', (branchApptMap.get('Online (Google Meet)') || 0) + 1);
      } else {
        consultationsCount += 1;
        const br = c.resolved_branch || 'Alkapuri Main Clinic';
        branchApptMap.set(br, (branchApptMap.get(br) || 0) + 1);
      }
    }

    const appointments = Array.from(apptStatusMap.entries())
      .map(([status, n]) => ({ status, n }))
      .sort((a, b) => b.n - a.n);

    const appointmentsByBranch = Array.from(branchApptMap.entries())
      .map(([branch, n]) => ({ branch, n }))
      .sort((a, b) => b.n - a.n);

    // Combine Calls (ai_calls + bulk_attempts)
    const aiRows = aiCallsRes.rows || [];
    const bulkRow = bulkCallsRes.rows?.[0] || { total: 0, completed: 0, booked: 0, missed: 0, duration_secs: 0 };

    let aiTotal = 0;
    let aiCompleted = 0;
    let aiBusyOrMissed = 0;
    let aiBooked = 0;
    let aiDurationSecs = 0;
    let riaCalls = 0;
    let mishaCalls = 0;
    let plivoCalls = 0;
    let inboundCalls = 0;
    let outboundCalls = 0;

    for (const c of aiRows) {
      aiTotal += 1;
      const st = String(c.status || '').toLowerCase();
      const out = String(c.outcome || '').toLowerCase();
      if (st === 'completed') aiCompleted += 1;
      if (['busy', 'no_answer', 'no-answer', 'failed', 'not_connected'].includes(st) || out === 'busy') aiBusyOrMissed += 1;
      if (out === 'booked') aiBooked += 1;
      aiDurationSecs += Number(c.duration_secs || 0);

      if (String(c.direction || '').toLowerCase() === 'inbound') inboundCalls += 1;
      else outboundCalls += 1;

      const label = `${c.agent_name || ''} ${c.agent_type || ''} ${c.provider || ''}`.toLowerCase();
      if (label.includes('misha') || label.includes('skinnonest') || label.includes('makeup_artist')) mishaCalls += 1;
      else if (label.includes('plivo')) plivoCalls += 1;
      else riaCalls += 1;
    }

    const totalCalls = aiTotal + Number(bulkRow.total || 0);
    const completedCalls = aiCompleted + Number(bulkRow.completed || 0);
    const missedCalls = aiBusyOrMissed + Number(bulkRow.missed || 0);
    const bookedCalls = aiBooked + Number(bulkRow.booked || 0);
    const totalDurationSecs = aiDurationSecs + Number(bulkRow.duration_secs || 0);

    // Keyword ranking aggregation
    const visSummary = visSummaryRes.rows?.[0] || null;
    const kwRows = visKeywordsRes.rows || [];
    const top3Count = kwRows.filter((k) => Number(k.current_rank) >= 1 && Number(k.current_rank) <= 3).length;
    const top10Count = kwRows.filter((k) => Number(k.current_rank) >= 1 && Number(k.current_rank) <= 10).length;
    const aiMentionedKw = kwRows.filter((k) => k.ai_overview_mentioned).length;
    const avgKwRank = kwRows.length > 0
      ? Number((kwRows.reduce((s, k) => s + (Number(k.current_rank) || 0), 0) / kwRows.filter((k) => Number(k.current_rank) > 0).length || 0).toFixed(1))
      : (visSummary ? Number(visSummary.avg_rank || 0) : 0);

    res.json({
      range: { from: from.toISOString(), to: to.toISOString(), allTime },
      appointments,
      appointmentSplit: {
        total: consultationsCount + partnershipsCount,
        consultations: consultationsCount,
        partnerships: partnershipsCount,
        byBranch: appointmentsByBranch,
      },
      packages: pkgRes.rows || [],
      revenue: revRes.rows?.[0] || { sold: 0, collected: 0 },
      calls: {
        calls: totalCalls,
        completed: completedCalls,
        missed: missedCalls,
        booked: bookedCalls,
        durationSecs: totalDurationSecs,
        inbound: inboundCalls,
        outbound: outboundCalls + Number(bulkRow.total || 0),
        byAgent: {
          ria: riaCalls + Number(bulkRow.total || 0),
          misha: mishaCalls,
          plivo: plivoCalls,
        },
      },
      contacts: {
        ...(leadsSummaryRes.rows?.[0] || { total: 0, added_in_range: 0, active_patients: 0, from_icp: 0 }),
        icpProfiles: icpCountRes.rows?.[0]?.total || 0,
        byStage: leadsByStageRes.rows || [],
        bySource: leadsBySourceRes.rows || [],
      },
      outreach: {
        whatsapp: waRes.rows?.[0] || {
          outbound_total: 0,
          outbound_delivered: 0,
          outbound_read: 0,
          outbound_failed: 0,
          inbound_replies: 0,
          active_threads: 0,
        },
        emailsSent: emailRes.rows?.[0]?.sent || 0,
      },
      reviews: reviewsRes.rows?.[0] || { total: 0, avg_rating: 0 },
      visibility: {
        summary: visSummary ? {
          networkVisibilityScore: visSummary.network_visibility_score,
          gmbCompletePct: visSummary.gmb_complete_pct,
          avgRank: visSummary.avg_rank,
          aiMentions: visSummary.ai_mentions,
          lastAuditAt: visSummary.last_audit_at,
          branchScores: visSummary.branch_scores || [],
          aiVisibility: visSummary.ai_visibility || [],
        } : null,
        stats: {
          trackedKeywords: kwRows.length,
          top3: top3Count,
          top10: top10Count,
          aiOverviewMentioned: aiMentionedKw,
          avgRank: avgKwRank,
        },
        keywords: kwRows.slice(0, 20),
      },
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ---------------------------------------------------------------------------
// Audit log
// ---------------------------------------------------------------------------
router.get('/audit', requireUser, async (req, res) => {
  try {
    const r = await db.query('SELECT * FROM clinic_audit WHERE user_id = $1 ORDER BY created_at DESC LIMIT 200', [req.user.id]);
    res.json({ audit: r.rows });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ---------------------------------------------------------------------------
// Contact name backfill
// ---------------------------------------------------------------------------
router.post('/backfill-contact-names', requireUser, async (req, res) => {
  try {
    const { backfillContactNames } = require('./contact-name');
    const result = await backfillContactNames();
    res.json({ success: true, ...result });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ---------------------------------------------------------------------------
// WhatsApp inbox sync
//
// Meta delivers webhooks continuously, but historically inbound rows were
// dropped because `whatsapp_conversations.lead_id` was NOT NULL. The webhook
// logger still captured every payload in `debug_logs`, so this routine
// backfills missing messages (idempotent, deduped by Meta message id) and keeps
// delivery statuses current. It runs at most once every 8 seconds per process.
// ---------------------------------------------------------------------------
let inboxSyncPromise = null;
let lastInboxSyncAt = 0;

async function syncWhatsAppInbox({ force = false } = {}) {
  if (!force && Date.now() - lastInboxSyncAt < 8000) {
    return { skipped: true, inserted: 0, updatedStatuses: 0 };
  }
  if (inboxSyncPromise) return inboxSyncPromise;

  inboxSyncPromise = (async () => {
    let inserted = 0;
    let updatedStatuses = 0;
    let logsScanned = 0;

    try {
      await ensureWhatsAppSchema().catch(() => {});

      // 1) Apply the newest delivery / read / failure status reported by Meta.
      try {
        const statusRes = await db.query(`
          UPDATE whatsapp_messages m
             SET status = s.status
            FROM (
              SELECT DISTINCT ON (st->>'id')
                     st->>'id' AS message_id,
                     st->>'status' AS status
                FROM debug_logs dl
                CROSS JOIN LATERAL jsonb_array_elements(dl.data->'statuses') st
               WHERE dl.event_type = 'webhook_received'
                 AND jsonb_typeof(dl.data->'statuses') = 'array'
               ORDER BY st->>'id', dl.id DESC
            ) s
           WHERE s.message_id IS NOT NULL
             AND (m.meta_message_id = s.message_id OR m.wa_message_id = s.message_id)
             AND m.status IS DISTINCT FROM s.status
        `);
        updatedStatuses = statusRes.rowCount || 0;
      } catch (statusErr) {
        // debug_logs is optional in some deployments.
      }

      // 2) Recover inbound patient messages captured by the webhook logger.
      const logs = await db.query(`
        SELECT id, data, created_at
          FROM debug_logs
         WHERE event_type = 'webhook_received'
           AND jsonb_typeof(data->'messages') = 'array'
         ORDER BY id ASC
      `);
      logsScanned = logs.rows.length;

      for (const log of logs.rows) {
        const data = log.data || {};
        const messages = Array.isArray(data.messages) ? data.messages : [];
        const contactName = data.contacts?.[0]?.profile?.name || '';

        for (const msg of messages) {
          const waId = String(msg.id || msg.wamid || '').trim();
          if (!waId) continue;

          const existing = await db.query(
            'SELECT id FROM whatsapp_messages WHERE wa_message_id = $1 OR meta_message_id = $1 LIMIT 1',
            [waId]
          );
          if (existing.rows.length > 0) continue;

          const senderPhone = String(msg.from || '').trim();
          if (!senderPhone) continue;

          const content = extractWhatsAppMessageText(msg);
          if (!content) continue;

          let leadId = await findLeadIdByPhone(senderPhone);
          if (!leadId && contactName) {
            try {
              const nameMatch = await db.query(
                `SELECT id FROM leads
                  WHERE LOWER(TRIM(first_name || ' ' || COALESCE(last_name, ''))) LIKE '%' || LOWER($1) || '%'
                  ORDER BY id DESC LIMIT 1`,
                [contactName.trim()]
              );
              leadId = nameMatch.rows[0]?.id || null;
            } catch {}
          }

          const parsedTs = msg.timestamp ? new Date(Number(msg.timestamp) * 1000) : new Date(log.created_at);
          const sentAt = isNaN(parsedTs.getTime()) ? new Date(log.created_at || Date.now()) : parsedTs;
          const digits = phoneLast10(senderPhone);
          const isBusinessEcho = digits.endsWith('8490033711') || digits.endsWith('8469522692') || digits.endsWith('9081090555');
          // Messages sent from our own business number are template echoes,
          // not patient threads. Never surface them in the inbox list.
          if (isBusinessEcho) continue;
          const direction = 'inbound';

          let convId = null;
          try {
            convId = await findOrCreateWhatsAppConversation({
              leadId,
              phone: senderPhone,
              content,
              direction,
            });
          } catch (convErr) {
            console.warn('[clinic-os] inbox sync conversation warning:', convErr.message);
          }
          if (!convId) continue;

          try {
            await persistWhatsAppMessage({
              conversationId: convId,
              leadId,
              phone: senderPhone,
              direction,
              content,
              metaMessageId: waId,
              status: direction === 'outbound' ? 'sent' : 'delivered',
              sentAt,
            });
            inserted++;
          } catch (msgErr) {
            console.warn('[clinic-os] inbox sync message warning:', msgErr.message);
          }
        }
      }

      lastInboxSyncAt = Date.now();
    } catch (err) {
      console.warn('[clinic-os] whatsapp inbox sync warning:', err.message);
    } finally {
      inboxSyncPromise = null;
    }

    return {
      skipped: false,
      inserted,
      updatedStatuses,
      logsScanned,
      syncedAt: new Date().toISOString(),
    };
  })();

  return inboxSyncPromise;
}

// ---------------------------------------------------------------------------
// Transactional email delivery for the Inbox (drafts and replies).
// ---------------------------------------------------------------------------
let clinicTransporter = null;
let clinicTransportConfig = null;

function getClinicTransporter() {
  const user = process.env.SMTP_USER || 'Backoffice@auralaserclinic.com';
  const pass = process.env.SMTP_PASS;
  const host = process.env.SMTP_HOST
    || (user.includes('auralaserclinic') || user.includes('office365') ? 'smtp.office365.com' : 'smtp.gmail.com');
  const port = Number(process.env.SMTP_PORT) || 587;
  const fromEmail = process.env.SMTP_FROM || user;
  const fromName = process.env.SMTP_FROM_NAME || 'Aura Laser & Cosmetic Clinic';

  if (!pass) {
    throw new Error('Email is not configured (SMTP_PASS is missing).');
  }

  const cacheKey = `${host}:${port}:${user}`;
  if (clinicTransporter && clinicTransportConfig === cacheKey) {
    return { transporter: clinicTransporter, fromEmail, fromName };
  }

  clinicTransportConfig = cacheKey;
  clinicTransporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    requireTLS: port === 587 || host.includes('office365') || host.includes('outlook'),
    auth: { user, pass },
    tls: { rejectUnauthorized: false, minVersion: 'TLSv1.2' },
    connectionTimeout: 30000,
    greetingTimeout: 20000,
    socketTimeout: 30000,
  });

  return { transporter: clinicTransporter, fromEmail, fromName };
}

function htmlToText(html) {
  return String(html || '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function deliverClinicEmail({ to, subject, html, leadId = null }) {
  if (!to) throw new Error('Recipient email is required.');
  const { transporter, fromEmail, fromName } = getClinicTransporter();
  const body = html || subject || '';
  const info = await transporter.sendMail({
    from: `"${fromName}" <${fromEmail}>`,
    to,
    subject: subject || 'Aura Laser & Cosmetic Clinic',
    html: body,
    text: htmlToText(body),
  });

  // Keep the lead timeline warm.
  if (leadId) {
    try {
      await db.query(
        `INSERT INTO touchpoints (lead_id, channel, subject, body, status, sent_at)
         VALUES ($1, 'Email', $2, $3, 'Sent', NOW())`,
        [leadId, subject || 'Email', htmlToText(body)]
      );
      await db.query('UPDATE leads SET updated_at = NOW() WHERE id = $1', [leadId]);
    } catch {}
  }

  return info;
}

// ---------------------------------------------------------------------------
// Unified Omni-Channel Inbox (WhatsApp + Emails + AI Calls + Clinic Notes)
// ---------------------------------------------------------------------------
let lastCommentSyncTime = 0;

router.get('/inbox/sync', requireUser, async (req, res) => {
  try {
    const [waRes, metaRes] = await Promise.allSettled([
      syncWhatsAppInbox({ force: true }),
      syncMetaOmnichannel()
    ]);

    const wa = waRes.status === 'fulfilled' ? waRes.value : { error: waRes.reason?.message || String(waRes.reason) };
    const meta = metaRes.status === 'fulfilled' ? metaRes.value : {
      messenger: { syncedConversations: 0, syncedMessages: 0, error: metaRes.reason?.message || String(metaRes.reason) },
      instagramComments: { synced: 0, error: metaRes.reason?.message || String(metaRes.reason) },
      facebookComments: { synced: 0, error: metaRes.reason?.message || String(metaRes.reason) }
    };

    if (waRes.status === 'rejected') {
      const redacted = String(waRes.reason?.message || waRes.reason).replace(/EAA[a-zA-Z0-9_\-]+/g, 'EAA***');
      console.error('[Inbox Sync WA] Error:', redacted);
    }
    if (metaRes.status === 'rejected') {
      const redacted = String(metaRes.reason?.message || metaRes.reason).replace(/EAA[a-zA-Z0-9_\-]+/g, 'EAA***');
      console.error('[Inbox Sync Meta] Error:', redacted);
    }

    res.json({
      ok: true,
      whatsapp: wa,
      meta
    });
  } catch (err) {
    const redacted = (err?.message || String(err)).replace(/EAA[a-zA-Z0-9_\-]+/g, 'EAA***');
    console.error('[Inbox Sync] Error:', redacted);
    res.status(500).json({ error: redacted });
  }
});

router.post('/inbox/sync', requireUser, async (req, res) => {
  try {
    const [waRes, metaRes] = await Promise.allSettled([
      syncWhatsAppInbox({ force: true }),
      syncMetaOmnichannel()
    ]);

    const wa = waRes.status === 'fulfilled' ? waRes.value : { error: waRes.reason?.message || String(waRes.reason) };
    const meta = metaRes.status === 'fulfilled' ? metaRes.value : {
      messenger: { syncedConversations: 0, syncedMessages: 0, error: metaRes.reason?.message || String(metaRes.reason) },
      instagramComments: { synced: 0, error: metaRes.reason?.message || String(metaRes.reason) },
      facebookComments: { synced: 0, error: metaRes.reason?.message || String(metaRes.reason) }
    };

    if (waRes.status === 'rejected') {
      const redacted = String(waRes.reason?.message || waRes.reason).replace(/EAA[a-zA-Z0-9_\-]+/g, 'EAA***');
      console.error('[Inbox Sync WA] Error:', redacted);
    }
    if (metaRes.status === 'rejected') {
      const redacted = String(metaRes.reason?.message || metaRes.reason).replace(/EAA[a-zA-Z0-9_\-]+/g, 'EAA***');
      console.error('[Inbox Sync Meta] Error:', redacted);
    }

    res.json({
      ok: true,
      whatsapp: wa,
      meta
    });
  } catch (err) {
    const redacted = (err?.message || String(err)).replace(/EAA[a-zA-Z0-9_\-]+/g, 'EAA***');
    console.error('[Inbox Sync] Error:', redacted);
    res.status(500).json({ error: redacted });
  }
});

router.get('/inbox', requireUser, async (req, res) => {
  try {
    // Fire-and-forget recovery: pull anything dropped into the live inbox
    syncWhatsAppInbox().catch((err) => console.error('[WA Background Sync] Error:', err?.message || String(err)));
    const now = Date.now();
    if (now - lastCommentSyncTime > 40_000) {
      lastCommentSyncTime = now;
      syncMetaOmnichannel().catch((err) => console.error('[Meta Background Sync] Error:', (err?.message || String(err)).replace(/EAA[a-zA-Z0-9_\-]+/g, 'EAA***')));
    }
    const uid = req.user.id;
    const limit = Number(req.query.limit) || 100;
    const before = req.query.before ? new Date(req.query.before) : null;
    const beforeIso = before && !isNaN(before.getTime()) ? before.toISOString() : null;

    const [wa, emails, calls, notes, meta, comments] = await Promise.all([
      // 1. WhatsApp Conversations - deduplicate by wa_phone_number (prefer those with lead_id)
      db.query(
        `WITH ranked AS (
            SELECT wc.id, wc.lead_id, COALESCE(NULLIF(wc.phone, ''), NULLIF(wc.wa_phone_number, '')) AS phone,
                    wc.unread_count, wc.last_message_at,
                    l.first_name, l.last_name, l.email,
                    COALESCE(
                      (SELECT content FROM whatsapp_messages wm
                       WHERE wm.conversation_id = wc.id OR (wm.lead_id IS NOT NULL AND wm.lead_id = l.id)
                       ORDER BY COALESCE(wm.sent_at, wm.timestamp, wm.created_at, NOW()) DESC LIMIT 1),
                      wc.last_message,
                      'WhatsApp conversation'
                    ) AS preview,
                    ROW_NUMBER() OVER (
                      PARTITION BY COALESCE(wc.wa_phone_number, wc.phone, '')
                      ORDER BY 
                        CASE WHEN wc.lead_id IS NOT NULL THEN 0 ELSE 1 END,
                        wc.last_message_at DESC NULLS LAST
                    ) as rn
               FROM whatsapp_conversations wc
               LEFT JOIN leads l ON l.id = wc.lead_id
              WHERE (
                 (wc.org_id IS NULL AND (SELECT org_id FROM users WHERE id = $1) IS NULL)
                 OR wc.org_id = (SELECT org_id FROM users WHERE id = $1)
                 OR l.user_id = $1
                 OR wc.lead_id IS NOT NULL
                 OR wc.phone IS NOT NULL
                 OR wc.wa_phone_number IS NOT NULL
              )
                AND COALESCE(NULLIF(wc.phone,''), NULLIF(wc.wa_phone_number,''), '') NOT LIKE '%8490033711%'
                AND COALESCE(NULLIF(wc.phone,''), NULLIF(wc.wa_phone_number,''), '') NOT LIKE '%8469522692%'
                AND COALESCE(NULLIF(wc.phone,''), NULLIF(wc.wa_phone_number,''), '') NOT LIKE '%9081090555%'
        )
        SELECT id, lead_id, phone, unread_count, last_message_at, first_name, last_name, email, preview
          FROM ranked
         WHERE rn = 1
           AND ($3::timestamptz IS NULL OR last_message_at < $3::timestamptz)
         ORDER BY last_message_at DESC NULLS LAST LIMIT $2`,
        [uid, limit, beforeIso]
      ),
      // 2. Emails (Outreach and Inbound Replies)
      tryQuery(
        `SELECT oe.id, oe.lead_id, COALESCE(oe.to_email, oe.recipient_email) AS email,
                oe.subject, oe.status, oe.body, oe.created_at, oe.sent_at,
                l.first_name, l.last_name, l.phone,
                (SELECT er.body FROM email_replies er 
                  WHERE (er.lead_id IS NOT NULL AND er.lead_id = oe.lead_id) 
                     OR (er.outreach_email_id IS NOT NULL AND er.outreach_email_id = oe.id)
                     OR (LOWER(er.from_email) = LOWER(COALESCE(oe.to_email, oe.recipient_email)))
                  ORDER BY er.received_at DESC LIMIT 1) AS reply_body,
                (SELECT er.received_at FROM email_replies er 
                  WHERE (er.lead_id IS NOT NULL AND er.lead_id = oe.lead_id) 
                     OR (er.outreach_email_id IS NOT NULL AND er.outreach_email_id = oe.id)
                     OR (LOWER(er.from_email) = LOWER(COALESCE(oe.to_email, oe.recipient_email)))
                  ORDER BY er.received_at DESC LIMIT 1) AS reply_at
           FROM outreach_emails oe
           LEFT JOIN leads l ON l.id = oe.lead_id
          WHERE (oe.user_id = $1 OR oe.lead_id IS NOT NULL OR oe.recipient_email IS NOT NULL OR oe.to_email IS NOT NULL)
            AND COALESCE(oe.to_email, oe.recipient_email, '') NOT ILIKE 'noemail+%'
            AND ($3::timestamptz IS NULL OR COALESCE(oe.sent_at, oe.created_at) < $3::timestamptz)
          ORDER BY COALESCE(oe.sent_at, oe.created_at) DESC LIMIT $2`,
        [uid, limit, beforeIso]
      ),
      // 3. AI Telephony Calls
      tryQuery(
        `SELECT ac.id, ac.lead_id, ac.started_at, ac.status, ac.transcript_summary,
                ac.duration_secs, ac.to_phone, ac.lead_name, ac.company_name,
                l.first_name, l.last_name, l.email, COALESCE(ac.to_phone, l.phone) AS phone
           FROM ai_calls ac
           LEFT JOIN leads l ON l.id = ac.lead_id
          WHERE ($2::timestamptz IS NULL OR ac.started_at < $2::timestamptz)
          ORDER BY ac.started_at DESC LIMIT $1`,
        [limit, beforeIso]
      ),
      // 4. Clinical Notes & Consultations
      tryQuery(
        `SELECT cn.id, cn.lead_id, cn.kind, cn.title, cn.body, cn.created_at,
                l.first_name, l.last_name, l.phone, l.email
           FROM clinic_notes cn
           LEFT JOIN leads l ON l.id = cn.lead_id
          WHERE ($2::timestamptz IS NULL OR cn.created_at < $2::timestamptz)
          ORDER BY cn.created_at DESC LIMIT $1`,
        [limit, beforeIso]
      ),
      // 5. Meta Omnichannel (Facebook Messenger & Instagram Direct)
      tryQuery(
        `SELECT mc.id, mc.lead_id, mc.channel, mc.sender_id, mc.sender_name, mc.sender_username,
                COALESCE(mc.participant_avatar, mc.sender_avatar) AS sender_avatar,
                mc.unread_count, mc.last_message, mc.last_message_at, mc.window_expires_at,
                l.first_name, l.last_name, l.email, l.phone
           FROM meta_conversations mc
           LEFT JOIN leads l ON l.id = mc.lead_id
          WHERE ($2::timestamptz IS NULL OR mc.last_message_at < $2::timestamptz)
          ORDER BY mc.last_message_at DESC LIMIT $1`,
        [limit, beforeIso]
      ),
      // 6. Meta Comments (Instagram & Facebook Post/Reel Comments)
      tryQuery(
        `SELECT mc.id, mc.channel, mc.comment_id, mc.post_id, mc.post_url, mc.post_title, mc.media_type, mc.media_thumbnail, mc.like_count,
                mc.sender_name, mc.sender_username,
                COALESCE(mc.author_avatar, mc.sender_avatar) AS sender_avatar,
                mc.text, mc.reply_text, mc.replied_at, mc.status, mc.unread, mc.created_at, mc.parent_id
           FROM meta_comments mc
          WHERE ($2::timestamptz IS NULL OR mc.created_at < $2::timestamptz)
          ORDER BY mc.created_at DESC LIMIT $1`,
        [limit, beforeIso]
      ),
    ]);

    const threads = [];

    // WhatsApp Threads
    for (const row of wa.rows) {
      threads.push({
        type: 'whatsapp',
        id: row.id,
        leadId: row.lead_id,
        name: [row.first_name, row.last_name].filter(Boolean).join(' ') || row.phone || 'WhatsApp Patient',
        phone: row.phone,
        email: row.email,
        unread: row.unread_count || 0,
        status: 'active',
        lastAt: row.last_message_at,
        preview: row.preview || 'Click to open WhatsApp dialogue',
      });
    }

    // Email Threads
    for (const row of (emails?.rows || [])) {
      const cleanBody = (row.reply_body || row.body || '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const hasReply = !!row.reply_body;
      const status = String(row.status || '').toLowerCase();
      const isDraft = !hasReply && status === 'draft';
      threads.push({
        type: 'email',
        id: row.id,
        leadId: row.lead_id,
        name: [row.first_name, row.last_name].filter(Boolean).join(' ') || row.email || 'Email Patient',
        email: row.email,
        phone: row.phone,
        subject: row.subject || 'Consultation & Treatment',
        unread: hasReply ? 1 : 0,
        status: hasReply ? 'replied' : (row.status || 'sent'),
        isDraft,
        lastAt: row.reply_at || row.sent_at || row.created_at,
        preview: hasReply
          ? `Reply: ${cleanBody.slice(0, 110)}`
          : isDraft
          ? `Draft · ${row.subject ? `${row.subject} — ` : ''}${cleanBody.slice(0, 90)}`
          : (row.subject ? `${row.subject} — ${cleanBody.slice(0, 80)}` : cleanBody.slice(0, 100)),
      });
    }

    const canViewTranscript = isAdminRole(req.user?.accessRole, req.user);

    // AI Call Threads
    for (const row of (calls?.rows || [])) {
      threads.push({
        type: 'call',
        id: row.id,
        leadId: row.lead_id,
        name: [row.first_name, row.last_name].filter(Boolean).join(' ') || row.lead_name || 'Patient Consultation Call',
        phone: row.phone || row.to_phone,
        email: row.email,
        unread: 0,
        durationSecs: row.duration_secs || 0,
        status: row.status || 'completed',
        lastAt: row.started_at,
        preview: (canViewTranscript && row.transcript_summary) || `AI Call (${row.duration_secs || 0}s) — ${row.status || 'completed'}`,
      });
    }

    // Clinic Notes
    for (const row of notes.rows) {
      threads.push({
        type: 'note',
        id: row.id,
        leadId: row.lead_id,
        name: [row.first_name, row.last_name].filter(Boolean).join(' ') || 'Clinical Note',
        phone: row.phone,
        email: row.email,
        unread: 0,
        status: row.kind || 'note',
        lastAt: row.created_at,
        preview: `${row.title || row.kind}: ${(row.body || '').slice(0, 90)}`,
      });
    }

    // Meta Omnichannel Threads (Facebook Messenger & Instagram Direct)
    for (const row of (meta?.rows || [])) {
      const isIg = row.channel === 'instagram';
      threads.push({
        type: row.channel, // 'facebook' or 'instagram'
        id: row.id,
        leadId: row.lead_id,
        senderId: row.sender_id,
        senderUsername: row.sender_username,
        senderAvatar: row.sender_avatar,
        name: [row.first_name, row.last_name].filter(Boolean).join(' ') || row.sender_name || (isIg ? `@${row.sender_username || 'user'}` : null),
        phone: row.phone,
        email: row.email,
        unread: row.unread_count || 0,
        status: 'active',
        windowExpiresAt: row.window_expires_at,
        lastAt: row.last_message_at,
        preview: row.last_message || (isIg ? 'Instagram Direct Message' : 'Facebook Messenger message'),
      });
    }

    // Meta Comments (Instagram & Facebook Post/Reel Comments)
    for (const row of (comments?.rows || [])) {
      const isIg = row.channel === 'instagram';
      const mediaLabel = row.media_type || 'Post';
      const postTitle = row.post_title || '';
      threads.push({
        type: 'comment',
        channel: row.channel,
        id: row.id,
        commentId: row.comment_id,
        postId: row.post_id,
        postUrl: row.post_url,
        postTitle: row.post_title,
        mediaType: row.media_type || 'Post',
        mediaThumbnail: row.media_thumbnail,
        likeCount: row.like_count || 0,
        senderUsername: row.sender_username,
        name: row.sender_name || (isIg ? (row.sender_username ? `@${row.sender_username}` : null) : null),
        unread: row.unread ? 1 : 0,
        status: row.status || 'pending',
        replyText: row.reply_text,
        repliedAt: row.replied_at,
        lastAt: row.replied_at || row.created_at,
        preview: postTitle
          ? `On ${mediaLabel} "${postTitle.slice(0, 45)}...": "${(row.text || '').slice(0, 70)}"`
          : `Comment on ${isIg ? 'Instagram' : 'Facebook'}: "${(row.text || '').slice(0, 80)}"`,
      });
    }

    // Sort newest first
    threads.sort((a, b) => new Date(b.lastAt || 0) - new Date(a.lastAt || 0));
    res.json({ threads: threads.slice(0, limit) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Detailed conversation thread loader
router.get('/inbox/thread', requireUser, async (req, res) => {
  try {
    const { type, id, leadId, phone } = req.query;
    if (!type || !id) return res.status(400).json({ error: 'type and id are required' });

    if (type === 'whatsapp') {
      // Recover any messages that Meta delivered but the DB previously rejected.
      syncWhatsAppInbox().catch(() => {});

      const isNumericId = typeof id === 'number' || (typeof id === 'string' && /^\d+$/.test(id));
      let targetPhone = phone || (typeof id === 'string' && id.startsWith('new-') ? id.replace('new-', '') : '');
      let last10 = phoneLast10(targetPhone);

      let conv = null;
      if (isNumericId) {
        const convRes = await db.query('SELECT * FROM whatsapp_conversations WHERE id = $1', [parseInt(id)]);
        conv = convRes.rows[0] || null;
      }
      if (!conv && last10) {
        const convRes = await db.query(
          `SELECT * FROM whatsapp_conversations
            WHERE REPLACE(REPLACE(REPLACE(COALESCE(phone, wa_phone_number, ''), '+', ''), '-', ''), ' ', '') LIKE $1
            ORDER BY id DESC LIMIT 1`,
          [`%${last10}%`]
        );
        conv = convRes.rows[0] || null;
      }
      if (!targetPhone && conv) {
        targetPhone = conv.wa_phone_number || conv.phone || '';
      }
      if (!last10 && targetPhone) last10 = phoneLast10(targetPhone);

      let resolvedLeadId = leadId ? Number(leadId) : (conv?.lead_id || null);
      if (!resolvedLeadId && targetPhone) {
        resolvedLeadId = await findLeadIdByPhone(targetPhone);
      }

      // Mark conversation as read both on conversation and incoming messages
      try {
        if (conv?.id) {
          await db.query('UPDATE whatsapp_conversations SET unread_count = 0 WHERE id = $1', [conv.id]);
          await db.query(
            `UPDATE whatsapp_messages SET status = 'read' WHERE conversation_id = $1 AND direction = 'inbound' AND (status IS NULL OR status != 'read')`,
            [conv.id]
          );
        }
        if (last10) {
          await db.query(
            `UPDATE whatsapp_conversations SET unread_count = 0 WHERE REPLACE(REPLACE(REPLACE(COALESCE(phone, wa_phone_number, ''), '+', ''), '-', ''), ' ', '') LIKE $1`,
            [`%${last10}%`]
          );
          await db.query(
            `UPDATE whatsapp_messages SET status = 'read' WHERE REPLACE(REPLACE(REPLACE(COALESCE(phone, ''), '+', ''), '-', ''), ' ', '') LIKE $1 AND direction = 'inbound' AND (status IS NULL OR status != 'read')`,
            [`%${last10}%`]
          );
        }
      } catch (readErr) {
        console.warn('[clinic-os] error marking whatsapp read:', readErr.message);
      }

      // Fetch all messages (including AI messages, automated confirmations, and staff replies)
      let msgs = { rows: [] };
      const params = [];
      const conds = [];

      if (conv?.id) {
        params.push(conv.id);
        conds.push(`conversation_id = $${params.length}`);
      }
      if (resolvedLeadId) {
        params.push(resolvedLeadId);
        conds.push(`(lead_id IS NOT NULL AND lead_id = $${params.length})`);
      }
      if (last10) {
        params.push(`%${last10}%`);
        conds.push(`REPLACE(REPLACE(REPLACE(COALESCE(phone, ''), '+', ''), '-', ''), ' ', '') LIKE $${params.length}`);
      }

      if (conds.length > 0) {
        msgs = await db.query(
          `SELECT id, conversation_id, lead_id, direction, content, body, status, wa_message_id,
                  meta_message_id, template_name, error_message, sent_at, timestamp, created_at
             FROM whatsapp_messages
            WHERE ${conds.join(' OR ')}
            ORDER BY COALESCE(sent_at, timestamp, created_at) ASC`,
          params
        );
      }

      const messageList = msgs.rows.map(m => {
        const raw = m.content || m.body || '';
        const isAi = Boolean(
          m.template_name || 
          (m.direction === 'outbound' && (
            raw.includes('appointment is confirmed') ||
            raw.includes('Aura Consultation') ||
            raw.includes('Aura Clinic') ||
            raw.includes('Aura Laser') ||
            raw.includes('Skinnonest') ||
            raw.includes('Dr. Aditya Shah') ||
            raw.includes('Dr. Pruthvi Patel') ||
            raw.includes('[Template:')
          ))
        );
        return {
          id: m.id,
          direction: m.direction || 'outbound',
          content: raw,
          status: m.status || 'delivered',
          waMessageId: m.wa_message_id || m.meta_message_id || null,
          templateName: m.template_name || null,
          isAi: isAi,
          errorMessage: m.error_message || null,
          sentAt: m.sent_at || m.timestamp || m.created_at
        };
      });

      return res.json({
        type: 'whatsapp',
        conversation: conv,
        phone: targetPhone || conv?.phone || null,
        leadId: resolvedLeadId,
        clinic_whatsapp_number: '+91 84900 33711',
        messages: messageList
      });
    }

    if (type === 'email') {
      const emailRes = await db.query('SELECT * FROM outreach_emails WHERE id = $1', [id]);
      const email = emailRes.rows[0];
      if (!email) return res.status(404).json({ error: 'Email record not found' });

      const targetLeadId = email.lead_id || leadId;
      const targetEmail = email.to_email || email.recipient_email;

      const [outbound, inbound] = await Promise.all([
        db.query(
          `SELECT id, 'outbound' as direction, subject, body, status, sent_at, created_at
             FROM outreach_emails
            WHERE id = $1 OR (lead_id IS NOT NULL AND lead_id = $2) OR (to_email = $3 OR recipient_email = $3)
            ORDER BY COALESCE(sent_at, created_at) ASC`,
          [id, targetLeadId || 0, targetEmail || '']
        ),
        tryQuery(
          `SELECT id, 'inbound' as direction, subject, body, 'received' as status, received_at as sent_at, created_at
             FROM email_replies
            WHERE (lead_id IS NOT NULL AND lead_id = $1) OR (outreach_email_id IS NOT NULL AND outreach_email_id = $2) OR LOWER(from_email) = LOWER($3)
            ORDER BY COALESCE(received_at, created_at) ASC`,
          [targetLeadId || 0, id, targetEmail || '']
        )
      ]);

      const thread = [...outbound.rows, ...(inbound?.rows || [])].sort((a, b) => new Date(a.sent_at || a.created_at) - new Date(b.sent_at || b.created_at));

      return res.json({
        type: 'email',
        email,
        messages: thread.map(m => ({
          id: m.id,
          direction: m.direction,
          subject: m.subject,
          content: m.body,
          status: m.status,
          isDraft: String(m.status || '').toLowerCase() === 'draft',
          sentAt: m.sent_at || m.created_at
        }))
      });
    }

    if (type === 'call') {
      const callRes = await db.query('SELECT * FROM ai_calls WHERE id = $1', [id]);
      if (callRes.rows.length === 0) return res.status(404).json({ error: 'Call record not found' });
      const call = callRes.rows[0];
      const canViewTranscript = isAdminRole(req.user?.accessRole, req.user);
      if (!canViewTranscript) {
        call.transcript = null;
        call.transcript_summary = null;
        call.recording_url = null;
      }
      return res.json({
        type: 'call',
        call,
        transcript: canViewTranscript ? (call.transcript || call.transcript_summary || 'Dialogue completed.') : null,
        summary: canViewTranscript ? call.transcript_summary : null
      });
    }

    if (type === 'note') {
      const noteRes = await db.query('SELECT * FROM clinic_notes WHERE id = $1', [id]);
      if (noteRes.rows.length === 0) return res.status(404).json({ error: 'Note not found' });
      const note = noteRes.rows[0];
      const related = await db.query('SELECT * FROM clinic_notes WHERE lead_id = $1 ORDER BY created_at DESC LIMIT 10', [note.lead_id || 0]);
      return res.json({
        type: 'note',
        note,
        relatedNotes: related.rows
      });
    }

    if (type === 'facebook' || type === 'instagram') {
      const convId = parseInt(id);
      const convRes = await db.query(
        `SELECT mc.*, l.first_name, l.last_name, l.email, l.phone
           FROM meta_conversations mc
           LEFT JOIN leads l ON l.id = mc.lead_id
          WHERE mc.id = $1`,
        [convId]
      );
      if (convRes.rows.length === 0) return res.status(404).json({ error: 'Meta conversation not found' });
      const conv = convRes.rows[0];

      // Mark conversation as read
      await db.query('UPDATE meta_conversations SET unread_count = 0 WHERE id = $1', [conv.id]).catch(() => {});

      // B.2: Fetch all messages in this thread with attachments, shared_post, reactions
      const msgsRes = await db.query(
        `SELECT id, direction, channel, content, media_url, attachments, shared_post, reactions, status, reaction, reaction_emoji, error_message, sent_at, created_at
           FROM meta_messages
          WHERE conversation_id = $1
          ORDER BY COALESCE(sent_at, created_at) ASC, id ASC`,
        [conv.id]
      );

      return res.json({
        type,
        conversation: conv,
        window_expires_at: conv.window_expires_at,
        sender_username: conv.sender_username,
        lead: conv.lead_id ? { id: conv.lead_id, first_name: conv.first_name, last_name: conv.last_name, email: conv.email, phone: conv.phone } : null,
        messages: msgsRes.rows.map((m) => {
          // B.2: Map attachments: [{type, url, title}]
          const rawAtts = Array.isArray(m.attachments) ? m.attachments : [];
          const attachments = rawAtts.map((att) => ({
            type: att.type || 'attachment',
            url: att.payload?.url || att.url || att.image_data?.url || att.video_data?.url || att.audio_data?.url || att.file_url || null,
            title: att.title || att.name || att.payload?.title || null
          }));

          // B.2: Map sharedPost: {type, url, title, thumbnail}
          let sharedPost = null;
          if (m.shared_post && typeof m.shared_post === 'object') {
            const sp = m.shared_post;
            sharedPost = {
              type: sp.type || 'share',
              url: sp.url || sp.link || sp.payload?.url || null,
              title: sp.title || sp.caption || sp.name || null,
              thumbnail: sp.thumbnail || sp.thumbnail_url || sp.image_data?.url || null
            };
          }

          return {
            id: m.id,
            direction: m.direction,
            type: m.channel,
            content: m.content,
            mediaUrl: m.media_url,
            attachments,
            sharedPost,
            reactions: Array.isArray(m.reactions) ? m.reactions : (m.reaction ? [{ reaction: m.reaction, emoji: m.reaction_emoji }] : []),
            status: m.status,
            errorMessage: m.error_message,
            reaction: m.reaction,
            reactionEmoji: m.reaction_emoji,
            timestamp: m.sent_at || m.created_at
          };
        })
      });
    }

    if (type === 'comment') {
      const commRes = await db.query(
        'SELECT * FROM meta_comments WHERE id = $1 OR comment_id = $2 LIMIT 1',
        [parseInt(id) || -1, String(id || '')]
      );
      if (commRes.rows.length === 0) return res.status(404).json({ error: 'Comment not found' });
      const comment = commRes.rows[0];
      await db.query('UPDATE meta_comments SET unread = FALSE WHERE id = $1', [comment.id]).catch(() => {});
      return res.json({
        type: 'comment',
        comment,
        messages: [
          {
            id: comment.id,
            direction: 'inbound',
            type: comment.channel,
            content: comment.text,
            timestamp: comment.created_at
          },
          ...(comment.reply_text ? [{
            id: `${comment.id}-reply`,
            direction: 'outbound',
            type: comment.channel,
            content: comment.reply_text,
            timestamp: comment.replied_at
          }] : [])
        ]
      });
    }

    if (type === 'reaction') {
      const rxRes = await db.query('SELECT * FROM meta_reactions WHERE id = $1 LIMIT 1', [parseInt(id) || -1]);
      if (rxRes.rows.length === 0) return res.status(404).json({ error: 'Reaction not found' });
      const rx = rxRes.rows[0];
      return res.json({
        type: 'reaction',
        reaction: rx,
        messages: [
          {
            id: rx.id,
            direction: 'inbound',
            type: rx.channel,
            content: `${rx.reaction_emoji || '❤️'} ${rx.reaction || 'Like'} by ${rx.sender_name || (rx.sender_username ? `@${rx.sender_username}` : 'Follower')} on ${rx.target_type || 'post'}: "${rx.target_title || 'Post'}"`,
            timestamp: rx.created_at,
            reactionEmoji: rx.reaction_emoji || '❤️',
            reaction: rx.reaction || 'like'
          }
        ]
      });
    }

    res.status(400).json({ error: 'Unknown thread type' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Reply or send message from Inbox
router.post('/inbox/reply', requireUser, async (req, res) => {
  try {
    const { type, conversationId, leadId, phone, email, subject, body, emailId, templateName, templateParams, templateLang } = req.body || {};
    if (!body && !templateName) return res.status(400).json({ error: 'Message body or template is required' });

    if (type === 'whatsapp') {
      const targetPhone = phone || '';
      if (!targetPhone) return res.status(400).json({ error: 'WhatsApp number is required to send a message' });

      const sendResult = await sendWhatsAppMessage({
        userId: req.user.id,
        leadId: leadId ? Number(leadId) : null,
        phone: targetPhone,
        message: body ? body.trim() : '',
        templateName: templateName || null,
        templateParams: Array.isArray(templateParams) ? templateParams : null,
        templateLang: templateLang || 'en',
        autoFallback: true,
      });

      if (!sendResult.ok) {
        return res.status(sendResult.status || 400).json({ error: sendResult.error, details: sendResult.details });
      }

      return res.json({ success: true, message: 'WhatsApp message sent', metaMessageId: sendResult.metaMessageId, warning: sendResult.warning });
    }

    if (type === 'facebook' || type === 'instagram') {
      const convId = conversationId ? parseInt(conversationId) : null;
      let recipientId = req.body.recipientId || req.body.senderId;

      if (!recipientId && convId) {
        const c = await db.query('SELECT sender_id FROM meta_conversations WHERE id = $1', [convId]);
        recipientId = c.rows[0]?.sender_id;
      }

      if (!recipientId) {
        return res.status(400).json({ error: `Recipient ID is required to send ${type} message` });
      }

      const sendResult = await sendMetaMessage({
        channel: type,
        recipientId,
        text: (body || '').trim(),
        conversationId: convId
      });

      return res.json({
        success: true,
        message: `${type === 'instagram' ? 'Instagram DM' : 'Facebook Messenger message'} sent`,
        messageId: sendResult.messageId
      });
    }

    if (type === 'comment') {
      let commentId = req.body.commentId || req.body.id;
      let channel = req.body.channel || 'instagram';

      // If numeric ID or not found directly, lookup real comment_id
      const cRow = await db.query(
        'SELECT comment_id, channel FROM meta_comments WHERE comment_id = $1 OR id = $2 LIMIT 1',
        [String(commentId || ''), parseInt(commentId) || -1]
      );
      if (cRow.rows.length > 0) {
        commentId = cRow.rows[0].comment_id;
        channel = cRow.rows[0].channel || channel;
      }

      if (!commentId) return res.status(400).json({ error: 'Comment ID is required to reply' });

      await replyToMetaComment({
        channel,
        commentId,
        message: (body || '').trim()
      });

      return res.json({ success: true, message: 'Comment reply posted successfully' });
    }

    if (type === 'email') {
      const toEmail = email || '';
      if (!toEmail) return res.status(400).json({ error: 'Recipient email is required' });

      // If replying to an existing draft, send it via the canonical sender and
      // update the outreach_emails row so it leaves the "Drafts" queue.
      if (emailId) {
        let draft = null;
        try {
          const draftRes = await db.query(
            `SELECT oe.id, oe.lead_id, COALESCE(oe.to_email, oe.recipient_email) AS to_email,
                    oe.subject, oe.body, oe.status
               FROM outreach_emails oe
              WHERE oe.id = $1
                AND (oe.user_id = $2 OR oe.user_id IS NULL)
              LIMIT 1`,
            [emailId, req.user.id]
          );
          draft = draftRes.rows[0] || null;
        } catch (lookupErr) {
          console.warn('[clinic-os] draft lookup warning:', lookupErr.message);
        }

        if (draft) {
          const sendTo = toEmail || draft.to_email;
          if (!sendTo) return res.status(400).json({ error: 'This draft has no recipient email.' });

          try {
            await deliverClinicEmail({
              to: sendTo,
              subject: subject || draft.subject || 'Re: Patient Consultation',
              html: body.trim(),
              leadId: leadId || draft.lead_id || null,
            });
          } catch (deliverErr) {
            return res.status(400).json({ error: `Email delivery failed: ${deliverErr.message}` });
          }

          try {
            await db.query(
              `UPDATE outreach_emails
                  SET status = 'sent',
                      sent_at = COALESCE(sent_at, NOW()),
                      to_email = COALESCE($1, to_email),
                      recipient_email = COALESCE($1, recipient_email),
                      subject = COALESCE($2, subject),
                      body = $3
                WHERE id = $4`,
              [sendTo, subject || draft.subject || null, body.trim(), emailId]
            );
          } catch (updateErr) {
            console.warn('[clinic-os] draft status update warning:', updateErr.message);
          }

          return res.json({ success: true, message: 'Draft sent successfully', emailId });
        }
      }

      try {
        await deliverClinicEmail({
          to: toEmail,
          subject: subject || 'Re: Patient Consultation',
          html: body.trim(),
          leadId: leadId ? Number(leadId) : null,
        });
      } catch (deliverErr) {
        return res.status(400).json({ error: deliverErr.message });
      }

      const ins = await db.query(
        `INSERT INTO outreach_emails (user_id, lead_id, to_email, recipient_email, subject, body, status, sent_at, created_at)
         VALUES ($1, $2, $3, $3, $4, $5, 'sent', NOW(), NOW()) RETURNING *`,
        [req.user.id, leadId ? Number(leadId) : null, toEmail, subject || 'Re: Patient Consultation', body.trim()]
      );
      return res.json({ success: true, message: 'Email sent', email: ins.rows[0] });
    }

    if (type === 'note') {
      const ins = await db.query(
        `INSERT INTO clinic_notes (user_id, lead_id, kind, title, body, created_at)
         VALUES ($1, $2, 'note', $3, $4, NOW()) RETURNING *`,
        [req.user.id, leadId || null, subject || 'Follow-up Note', body.trim()]
      );
      return res.json({ success: true, message: 'Note added', note: ins.rows[0] });
    }

    res.status(400).json({ error: 'Invalid reply type' });
  } catch (err) {
    if (err.code === 'WINDOW_EXPIRED' || err.status === 409 || (err.message && err.message.includes('24h window expired'))) {
      return res.status(409).json({ error: '24h window expired', details: err.message });
    }
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Dialer: list leads with phone for outbound
// ---------------------------------------------------------------------------
router.get('/dialer/leads', requireUser, async (req, res) => {
  try {
    const { branch } = req.query;
    let queryText = `
      SELECT id, first_name, last_name, phone, company, pipeline_stage
         FROM leads WHERE (user_id = $1 OR user_id IS NULL) AND phone IS NOT NULL AND phone <> ''
    `;
    const params = [req.user.id];
    
    if (branch) {
      queryText += ` AND (pipeline_stage = $${params.length + 1} OR source = $${params.length + 1} OR company = $${params.length + 1})`;
      params.push(branch);
    }
    
    queryText += ` ORDER BY COALESCE(updated_at, created_at) DESC NULLS LAST LIMIT 250`;
    
    const r = await db.query(queryText, params);
    res.json({ leads: r.rows });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/dialer/call', requireUser, async (req, res) => {
  try {
    const {
      destination,
      conversationType = 'patient_consultation',
      doctor,
      branch,
      leadId,
      isMock = false,
      mockOutcome = 'connected',
      durationSecs = 0,
    } = req.body || {};

    if (!destination && !leadId) {
      return res.status(400).json({ error: 'Destination phone number or lead ID is required' });
    }

    let finalLeadId = leadId ? Number(leadId) : null;
    let contactName = 'Patient';
    let companyName = branch || 'Aura Laser & Cosmetic Clinic';

    if (finalLeadId) {
      const l = await db.query('SELECT first_name, last_name, phone, company FROM leads WHERE id = $1', [finalLeadId]);
      if (l.rows.length > 0) {
        contactName = [l.rows[0].first_name, l.rows[0].last_name].filter(Boolean).join(' ') || contactName;
        companyName = l.rows[0].company || companyName;
      }
    } else if (destination) {
      const cleaned = destination.replace(/[^\d+]/g, '');
      const l = await db.query(
        'SELECT id, first_name, last_name, company FROM leads WHERE (user_id = $1 OR user_id IS NULL) AND (phone = $2 OR phone LIKE $3) LIMIT 1',
        [req.user.id, cleaned, `%${cleaned.slice(-10)}%`]
      );
      if (l.rows.length > 0) {
        finalLeadId = l.rows[0].id;
        contactName = [l.rows[0].first_name, l.rows[0].last_name].filter(Boolean).join(' ') || l.rows[0].phone || destination;
        companyName = l.rows[0].company || companyName;
      } else {
        const cleanPhone = cleaned || destination.trim();
        const insLead = await db.query(
          `INSERT INTO leads (user_id, first_name, last_name, phone, whatsapp, company, source, pipeline_stage, status, created_at, updated_at)
           VALUES ($1, '', '', $2, $2, NULL, 'dialer', 'New Lead', 'Active', NOW(), NOW())
           RETURNING id`,
          [req.user.id, cleanPhone]
        );
        if (insLead.rows.length > 0) {
          finalLeadId = insLead.rows[0].id;
        }
        contactName = cleanPhone;
      }
    }

    const typeLabels = {
      sales: 'Sales',
      customer_care: 'Customer Care',
      patient_consultation: 'Patient Consultation',
      follow_up: 'Post-Treatment Follow-up',
      treatment_query: 'Treatment Inquiry',
      appointment_booking: 'Appointment Booking',
      payment_reminder: 'Package / Payment Reminder',
      general: 'General Front-Desk Inquiry',
    };
    const label = typeLabels[conversationType] || 'Clinical Consultation';

    const transcriptsByOutcome = {
      connected: [
        { speaker: 'AI', text: `Hello! Thank you for speaking with Dr. Aditya Shah's Aura Laser & Cosmetic Clinic. I am Ria, your AI clinical coordinator.` },
        { speaker: 'Patient', text: `Hello! Yes, I was inquiring regarding ${label.toLowerCase()}.` },
        { speaker: 'AI', text: `Certainly! Our team will ensure you receive personalized care. I have updated your consultation notes for ${doctor || 'the clinical team'} at ${branch || 'Alkapuri Main'}.` },
        { speaker: 'Patient', text: 'Thank you so much, that sounds wonderful.' },
        { speaker: 'AI', text: 'You are most welcome! Have a wonderful day ahead.' },
      ],
      busy: [
        { speaker: 'System', text: 'Subscriber line was reported busy. Call could not be connected.' },
      ],
      'no-answer': [
        { speaker: 'System', text: 'No answer from subscriber destination after 30 seconds of ringing.' },
      ],
      failed: [
        { speaker: 'System', text: 'Carrier returned network error or unreachable route.' },
      ],
    };

    if (isMock) {
      const convId = `mock_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const callSid = `MCK_${Date.now()}`;
      const status = mockOutcome === 'connected' ? 'in-progress' : mockOutcome;
      const actualDuration = mockOutcome === 'connected' ? (durationSecs || 0) : 0;
      const transcript = transcriptsByOutcome[mockOutcome] || transcriptsByOutcome.connected;
      const summary = mockOutcome === 'connected'
        ? `Call active: Patient discussing ${label.toLowerCase()} with coordinator. Assigned to ${doctor || 'Clinic Team'} (${branch || 'Alkapuri Main'}).`
        : `Call attempt ended with status: ${mockOutcome}.`;

      // Insert immediately into ai_calls table in PostgreSQL DB
      const inserted = await db.query(
        `INSERT INTO ai_calls (lead_id, conversation_id, call_sid, to_phone, lead_name, company_name, status, booking_type, duration_secs, transcript_summary, transcript, started_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
         RETURNING *`,
        [finalLeadId, convId, callSid, destination, contactName, companyName, status, conversationType, actualDuration, summary, JSON.stringify(transcript)]
      );

      // Record clinic note on patient timeline
      if (finalLeadId) {
        await db.query(
          `INSERT INTO clinic_notes (user_id, lead_id, kind, title, body, created_at)
           VALUES ($1, $2, 'call', $3, $4, NOW())`,
          [req.user.id, finalLeadId, `AI Call: ${label}`, summary]
        );
      }

      return res.json({ success: true, isMock: true, call: inserted.rows[0] });
    }

    // 1. Plivo Real Call (Default when live telephony engine is Plivo)
    const { engine = 'plivo', skipServerDial = false } = req.body || {};
    if (engine === 'plivo') {
      const plivo = require('./plivo');
      const creds = plivo.getPlivoCredentials();
      if (!creds.isConfigured) {
        return res.status(400).json({
          error: 'Plivo credentials are not configured yet. Please configure your Plivo Auth ID, Auth Token, and Plivo Number.',
          requiresPlivoConfig: true,
        });
      }

      if (skipServerDial) {
        const destE164 = plivo.normalizeE164(destination);
        const callerE164 = plivo.normalizeE164(creds.callerId);
        if (!destE164 || !/^\+[1-9]\d{7,14}$/.test(destE164)) {
          return res.status(400).json({ error: `Invalid destination phone number: ${destination}` });
        }
        const agentName = [req.user?.first_name, req.user?.last_name].filter(Boolean).join(' ').trim() || req.user?.username || req.user?.email || 'Aura User';
        const tempUuid = `webrtc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const inserted = await db.query(
          `INSERT INTO ai_calls (lead_id, conversation_id, call_sid, from_phone, to_phone, lead_name, company_name, status, booking_type, provider, direction, agent_name, agent_user_id, started_at)
           VALUES ($1, $2, $2, $3, $4, $5, $6, 'ringing', $7, 'plivo', 'outbound', $8, $9, NOW())
           RETURNING *`,
          [finalLeadId, tempUuid, callerE164, destE164, contactName, companyName, conversationType, agentName, req.user?.id || null]
        );
        if (finalLeadId) {
          await db.query(
            `INSERT INTO clinic_notes (user_id, lead_id, kind, title, body, created_at)
             VALUES ($1, $2, 'call', $3, $4, NOW())`,
            [req.user.id, finalLeadId, `Plivo Call: ${label}`, `Live browser voice call placed via Plivo to ${destE164}.`]
          );
        }
        return res.json({ success: true, isMock: false, engine: 'plivo', webrtc: true, destinationE164: destE164, callerId: callerE164, call: inserted.rows[0], callUuid: tempUuid });
      }

      const rawProto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
      const host = req.get('host') || 'aura-ai-six-beta.vercel.app';
      const hostUrl = host.includes('localhost') ? 'https://aura-ai-six-beta.vercel.app' : `${rawProto}://${host}`;
      const plivoResult = await plivo.dispatchPlivoCall({
        to: destination,
        from: creds.callerId,
        conversationType,
        doctor,
        branch,
        hostUrl,
      });

      const inserted = await db.query(
        `INSERT INTO ai_calls (lead_id, conversation_id, call_sid, from_phone, to_phone, lead_name, company_name, status, booking_type, provider, direction, started_at)
         VALUES ($1, $2, $2, $3, $4, $5, $6, 'ringing', $7, 'plivo', 'outbound', NOW())
         RETURNING *`,
        [finalLeadId, plivoResult.callUuid, plivoResult.from, plivoResult.to, contactName, companyName, conversationType]
      );

      if (finalLeadId) {
        await db.query(
          `INSERT INTO clinic_notes (user_id, lead_id, kind, title, body, created_at)
           VALUES ($1, $2, 'call', $3, $4, NOW())`,
          [req.user.id, finalLeadId, `Plivo Call: ${label}`, `Real outbound call placed via Plivo to ${plivoResult.to}. Call UUID: ${plivoResult.callUuid}`]
        );
      }

      return res.json({ success: true, isMock: false, engine: 'plivo', call: inserted.rows[0], callUuid: plivoResult.callUuid });
    }

    // 2. Live AI call: dispatch via Sarvam
    if (!process.env.SARVAM_API_KEY) {
      return res.status(400).json({
        error: 'SARVAM_API_KEY is not configured on this server. Switch to Mock Mode or Plivo.',
      });
    }

    const { dispatchSarvamCall, buildAgentVars } = require('./sarvam');
    const { canCall } = require('./call-utils');

    const leadResult = await db.query('SELECT * FROM leads WHERE id = $1', [finalLeadId]);
    const lead = leadResult.rows[0];
    const check = canCall(lead);
    if (!check.ok) return res.status(400).json({ error: check.reason });

    const sarvamRes = await dispatchSarvamCall({
      phoneE164: check.e164,
      vars: buildAgentVars({
        name: contactName,
        phone: lead.phone,
        email: lead.email,
      }),
      metadata: { kind: 'single', lead_id: String(lead.id), conversation_type: conversationType },
    });

    const requestId = sarvamRes.attempt_id;
    await db.query(`
      UPDATE leads
      SET last_ai_call_status = 'queued', last_ai_call_at = NOW(), last_ai_call_request_id = $1
      WHERE id = $2
    `, [requestId, lead.id]);

    const insCall = await db.query(
      `INSERT INTO ai_calls (lead_id, conversation_id, call_sid, from_phone, to_phone, lead_name, company_name, status, booking_type, provider, direction, started_at)
       VALUES ($1, $2, $2, '+917965852999', $3, $4, $5, 'queued', $6, 'sarvam', 'outbound', NOW())
       RETURNING *`,
      [lead.id, requestId, check.e164, contactName, companyName, conversationType]
    );

    if (lead.id) {
      await db.query(
        `INSERT INTO clinic_notes (user_id, lead_id, kind, title, body, created_at)
         VALUES ($1, $2, 'call', $3, $4, NOW())`,
        [req.user.id, lead.id, `Sarvam AI Call: ${label}`, `Outbound call dispatched via Sarvam AI to ${check.e164}. Request ID: ${requestId}`]
      );
    }

    return res.json({ success: true, isMock: false, requestId, call: insCall.rows[0] });
  } catch (err) {
    console.error('[Clinic Dialer Call Error]:', err);
    res.status(500).json({ error: err.message || 'Call dispatch failed' });
  }
});

// Update call record on hangup / completion with duration, transcript, summary
router.patch('/dialer/call/:id', requireUser, async (req, res) => {
  try {
    const { id } = req.params;
    const { status = 'completed', durationSecs = 0, transcript, summary } = req.body || {};

    const updated = await db.query(
      `UPDATE ai_calls
          SET status = $1,
              duration_secs = GREATEST(duration_secs, $2),
              transcript_summary = COALESCE($3, transcript_summary),
              transcript = COALESCE($4, transcript),
              updated_at = NOW()
        WHERE id = $5
        RETURNING *`,
      [status, Number(durationSecs) || 0, summary || null, transcript ? JSON.stringify(transcript) : null, id]
    );

    if (updated.rows.length === 0) {
      return res.status(404).json({ error: 'Call record not found' });
    }

    const call = updated.rows[0];
    if (call.lead_id) {
      await db.query(
        `UPDATE leads SET last_ai_call_status = $1, last_ai_call_at = NOW() WHERE id = $2`,
        [status, call.lead_id]
      );

      // Update or add final timeline note
      if (summary) {
        await db.query(
          `INSERT INTO clinic_notes (user_id, lead_id, kind, title, body, created_at)
           VALUES ($1, $2, 'call', $3, $4, NOW())`,
          [req.user.id, call.lead_id, `AI Call Completed (${formatDuration(call.duration_secs)})`, summary]
        );
      }
    }

    res.json({ success: true, call });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function formatDuration(sec) {
  if (!sec && sec !== 0) return '00:00';
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${s}s`;
}

router.post('/dialer/contact', requireUser, async (req, res) => {
  try {
    const { name, phone, email, company, callId } = req.body || {};
    if (!name || !phone) return res.status(400).json({ error: 'Name and phone are required' });
    const parts = name.trim().split(/\s+/);
    const firstName = parts[0] || 'Patient';
    const lastName = parts.slice(1).join(' ') || '';

    const ins = await db.query(
      `INSERT INTO leads (user_id, first_name, last_name, phone, email, company, pipeline_stage, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'New Lead', 'Active', NOW(), NOW())
       RETURNING *`,
      [req.user.id, firstName, lastName, phone.trim(), email || null, company || 'Aura Laser & Cosmetic Clinic']
    );
    const lead = ins.rows[0];

    if (callId) {
      await db.query(
        `UPDATE ai_calls SET lead_id = $1, lead_name = $2 WHERE id = $3`,
        [lead.id, name.trim(), callId]
      );
    }

    res.json({ success: true, lead });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Plivo Telephony Webhooks & Settings
// ---------------------------------------------------------------------------
router.get('/dialer/webrtc-token', requireUser, async (req, res) => {
  try {
    const plivo = require('./plivo');
    const rawProto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    const host = req.get('host') || 'aura-ai-six-beta.vercel.app';
    const hostUrl = host.includes('localhost') ? 'https://aura-ai-six-beta.vercel.app' : `${rawProto}://${host}`;
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const setup = await plivo.ensurePlivoWebrtcSetup(hostUrl, { forceRefresh });
    res.json({ enabled: true, username: setup.username, password: setup.password, callerId: setup.callerId });
  } catch (err) {
    res.status(500).json({ enabled: false, error: err.message });
  }
});

router.post('/dialer/plivo/webrtc-answer', async (req, res) => {
  const plivo = require('./plivo');
  const creds = plivo.getPlivoCredentials();
  const body = req.body || {};
  const { CallUUID, To } = body;
  const rawDest = body['X-PH-Destination'] || req.query.to || To || '';
  const callRecordId = body['X-PH-CallRecordId'] || req.query.callRecordId || '';
  const destinationE164 = plivo.normalizeE164(rawDest);
  const callerId = plivo.normalizeE164(creds.callerId) || '+918065587555';

  if (callRecordId && CallUUID) {
    await db.query(
      `UPDATE ai_calls SET call_sid = $1, conversation_id = $1 WHERE id = $2`,
      [CallUUID, Number(callRecordId)]
    ).catch(() => {});
  }

  const callbackProto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  const callbackHost = req.get('host') || 'aura-ai-six-beta.vercel.app';
  const recordingCallbackUrl = `${callbackProto}://${callbackHost}/api/clinic/dialer/plivo/recording?callUuid=${encodeURIComponent(CallUUID || '')}`;

  if (!destinationE164) {
    res.set('Content-Type', 'text/xml');
    return res.send('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup reason="rejected"/></Response>');
  }

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Record
    recordSession="true"
    fileFormat="mp3"
    maxLength="900"
    callbackUrl="${recordingCallbackUrl}"
    callbackMethod="POST"
  />
  <Dial callerId="${callerId}">
    <Number>${destinationE164}</Number>
  </Dial>
</Response>`;
  res.set('Content-Type', 'text/xml');
  res.send(xml);
});

router.post('/dialer/plivo/answer', async (req, res) => {
  const { type = 'patient_consultation', doctor = 'Dr. Aditya Shah', branch = 'Alkapuri Main Clinic' } = req.query;
  const { CallUUID, Direction, From, To } = req.body || {};

  // If inbound call from patient to clinic Plivo number
  const isIncoming = Direction === 'inbound' || req.query.direction === 'inbound';
  if (isIncoming && CallUUID) {
    try {
      const fromNumber = From || req.query.from || 'Unknown Patient';
      const toNumber = To || req.query.to || '+917965852999';
      const cleanPhone = fromNumber.replace(/\D/g, '').slice(-10);

      const leadMatch = await db.query(
        'SELECT id, first_name, last_name, company FROM leads WHERE phone LIKE $1 LIMIT 1',
        [`%${cleanPhone}%`]
      );
      const callerName = leadMatch.rows[0]
        ? [leadMatch.rows[0].first_name, leadMatch.rows[0].last_name].filter(Boolean).join(' ')
        : fromNumber;
      const callerLeadId = leadMatch.rows[0]?.id || null;

      await db.query(
        `INSERT INTO ai_calls (
          lead_id, conversation_id, call_sid, from_phone, to_phone,
          lead_name, company_name, status, booking_type, duration_secs,
          provider, direction, started_at
        ) VALUES (
          $1, $2, $2, $3, $4,
          $5, $6, 'in-progress', 'patient_inbound', 0,
          'plivo', 'inbound', NOW()
        ) ON CONFLICT DO NOTHING`,
        [callerLeadId, CallUUID, fromNumber, toNumber, callerName, leadMatch.rows[0]?.company || 'Inbound Patient']
      );
    } catch (inbErr) {
      console.warn('[Plivo Inbound Log Error]:', inbErr.message);
    }
  }

  const callbackProto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  const callbackHost = req.get('host') || 'aura-ai-six-beta.vercel.app';
  const recordingCallbackUrl = `${callbackProto}://${callbackHost}/api/clinic/dialer/plivo/recording?callUuid=${encodeURIComponent(CallUUID || '')}`;

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Record
    recordSession="true"
    fileFormat="mp3"
    maxLength="900"
    callbackUrl="${recordingCallbackUrl}"
    callbackMethod="POST"
  />
  <Wait length="900" />
</Response>`;
  res.set('Content-Type', 'text/xml');
  res.send(xml);
});

router.post('/dialer/plivo/inbound', async (req, res) => {
  const { CallUUID, From, To } = req.body || {};
  if (CallUUID) {
    try {
      const fromNumber = From || 'Inbound Caller';
      const toNumber = To || '+917965852999';
      const cleanPhone = fromNumber.replace(/\D/g, '').slice(-10);
      const leadMatch = await db.query(
        'SELECT id, first_name, last_name, company FROM leads WHERE phone LIKE $1 LIMIT 1',
        [`%${cleanPhone}%`]
      );
      const callerName = leadMatch.rows[0]
        ? [leadMatch.rows[0].first_name, leadMatch.rows[0].last_name].filter(Boolean).join(' ')
        : `Patient (${fromNumber.slice(-4)})`;

      await db.query(
        `INSERT INTO ai_calls (
          lead_id, conversation_id, call_sid, from_phone, to_phone,
          lead_name, company_name, status, booking_type, duration_secs,
          provider, direction, started_at
        ) VALUES (
          $1, $2, $2, $3, $4,
          $5, $6, 'in-progress', 'patient_inbound', 0,
          'plivo', 'inbound', NOW()
        ) ON CONFLICT DO NOTHING`,
        [leadMatch.rows[0]?.id || null, CallUUID, fromNumber, toNumber, callerName, leadMatch.rows[0]?.company || 'Inbound Consultation']
      );
    } catch (e) {
      console.warn('[Plivo Inbound Webhook Error]:', e.message);
    }
  }

  const callbackProto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  const callbackHost = req.get('host') || 'aura-ai-six-beta.vercel.app';
  const recordingCallbackUrl = `${callbackProto}://${callbackHost}/api/clinic/dialer/plivo/recording?callUuid=${encodeURIComponent(CallUUID || '')}`;
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Record
    recordSession="true"
    fileFormat="mp3"
    maxLength="900"
    callbackUrl="${recordingCallbackUrl}"
    callbackMethod="POST"
  />
  <Speak language="en-IN" voice="Polly.Aditi">Welcome to Dr. Aditya Shah's Aura Laser and Cosmetic Clinic. Please stay on the line while we connect you to our clinical coordinator.</Speak>
  <Wait length="300" />
</Response>`;
  res.set('Content-Type', 'text/xml');
  res.send(xml);
});

router.post('/dialer/plivo/hangup', async (req, res) => {
  try {
    const { CallUUID, Duration, CallStatus, RecordUrl, TotalCost, Rate } = req.body || {};
    if (CallUUID) {
      const upd = await db.query(
        `UPDATE ai_calls
            SET status = $1,
                duration_secs = GREATEST(duration_secs, $2),
                recording_url = COALESCE($3, recording_url),
                call_cost = COALESCE($4, call_cost),
                call_rate = COALESCE($5, call_rate),
                updated_at = NOW()
          WHERE call_sid = $6 OR conversation_id = $6
          RETURNING id, recording_url`,
        [
          CallStatus === 'completed' ? 'completed' : (CallStatus || 'completed'),
          Number(Duration) || 0,
          RecordUrl || null,
          TotalCost ? Number(TotalCost) : null,
          Rate ? Number(Rate) : null,
          CallUUID
        ]
      );
      if (upd.rows.length > 0 && upd.rows[0].recording_url) {
        transcribePlivoRecording(upd.rows[0].id, upd.rows[0].recording_url).catch(() => {});
      }
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Plivo asynchronous recording callback
router.post('/dialer/plivo/recording', async (req, res) => {
  try {
    const { CallUUID: bodyCallUUID, RecordUrl, record_url, recording_url, RecordingDuration, recording_duration } = req.body || {};
    const CallUUID = bodyCallUUID || req.body?.call_uuid || req.query.callUuid;
    const finalRecordUrl = RecordUrl || record_url || recording_url;
    const finalRecordingDuration = RecordingDuration || recording_duration;
    if (CallUUID && finalRecordUrl) {
      const upd = await db.query(
        `UPDATE ai_calls
            SET recording_url = $1,
                duration_secs = GREATEST(duration_secs, $2),
                transcription_status = CASE WHEN transcript IS NOT NULL AND jsonb_typeof(transcript) = 'array' AND jsonb_array_length(transcript) > 0 THEN 'completed' ELSE 'pending' END,
                transcription_error = NULL,
                updated_at = NOW()
          WHERE call_sid = $3 OR conversation_id = $3
          RETURNING id`,
        [finalRecordUrl, Math.round(Number(finalRecordingDuration) || 0), CallUUID]
      );
      if (upd.rows.length > 0) {
        transcribePlivoRecording(upd.rows[0].id, finalRecordUrl).catch((error) => console.error('[Plivo callback transcription]', error.message));
      }
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Stream Plivo recording securely with basic auth proxy + Range support
router.get('/dialer/plivo/recording-stream/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const callRes = await db.query(
      'SELECT id, recording_url, call_sid, conversation_id FROM ai_calls WHERE id::text = $1 OR call_sid = $1 OR conversation_id = $1 LIMIT 1',
      [String(id)]
    );
    if (callRes.rows.length === 0) return res.status(404).send('Call not found');

    const rawUrl = callRes.rows[0].recording_url;
    if (!rawUrl) return res.status(404).send('No recording available for this call');

    const plivo = require('./plivo');
    const creds = plivo.getPlivoCredentials();
    const authHeader = 'Basic ' + Buffer.from(`${creds.authId}:${creds.authToken}`).toString('base64');

    let audioRes = await fetch(rawUrl, {
      headers: rawUrl.includes('plivo.com') ? { Authorization: authHeader } : {},
      redirect: 'follow',
    });

    // Pre-signed S3 / CDN URLs reject extra Authorization headers
    if (!audioRes.ok && rawUrl.includes('plivo.com') && (audioRes.status === 400 || audioRes.status === 403)) {
      audioRes = await fetch(rawUrl, { redirect: 'follow' });
    }

    if (!audioRes.ok) {
      return res.status(audioRes.status).send('Could not fetch audio stream from Plivo');
    }

    const buf = Buffer.from(await audioRes.arrayBuffer());
    const fallbackType = rawUrl.toLowerCase().includes('.wav') ? 'audio/wav' : 'audio/mpeg';
    const upstreamType = audioRes.headers.get('content-type');
    const contentType = (upstreamType && upstreamType.startsWith('audio/')) ? upstreamType : fallbackType;

    res.set('Content-Type', contentType);
    res.set('Accept-Ranges', 'bytes');
    res.set('Cache-Control', 'private, max-age=3600');

    const range = req.headers.range;
    if (range && buf.length > 0) {
      const match = /bytes=(\d*)-(\d*)/.exec(range);
      if (match) {
        const start = match[1] ? parseInt(match[1], 10) : 0;
        const end = match[2] ? Math.min(parseInt(match[2], 10), buf.length - 1) : buf.length - 1;
        if (start >= 0 && start <= end && end < buf.length) {
          res.status(206);
          res.set('Content-Range', `bytes ${start}-${end}/${buf.length}`);
          res.set('Content-Length', String(end - start + 1));
          return res.send(buf.subarray(start, end + 1));
        }
      }
    }

    res.set('Content-Length', String(buf.length));
    res.send(buf);
  } catch (err) {
    console.error('[Plivo Recording Stream Error]:', err);
    res.status(500).send(err.message);
  }
});

// Helper: Fetch recording URL directly from Plivo Recording API by CallUUID, parent_call_uuid, or phone+time fallback
async function fetchPlivoRecordingUrl(callUuid, callMeta = null) {
  try {
    const plivo = require('./plivo');
    const creds = plivo.getPlivoCredentials();
    if (!creds.isConfigured) return null;
    const authHeader = 'Basic ' + Buffer.from(`${creds.authId}:${creds.authToken}`).toString('base64');
    const base = `https://api.plivo.com/v1/Account/${encodeURIComponent(creds.authId)}`;
    const headers = { Authorization: authHeader, Accept: 'application/json' };

    const lookupByUuid = async (uuid) => {
      if (!uuid || String(uuid).startsWith('webrtc_')) return null;
      const r = await fetch(`${base}/Recording/?call_uuid=${encodeURIComponent(uuid)}`, { headers });
      if (!r.ok) return null;
      const d = await r.json().catch(() => ({}));
      const rec = (d.objects || [])[0];
      return rec?.recording_url || rec?.url || null;
    };

    if (callUuid && !String(callUuid).startsWith('webrtc_')) {
      const direct = await lookupByUuid(callUuid);
      if (direct) return direct;

      // B-leg calls often store recordings on their parent A-leg CallUUID
      const cRes = await fetch(`${base}/Call/${encodeURIComponent(callUuid)}/`, { headers }).catch(() => null);
      if (cRes && cRes.ok) {
        const cData = await cRes.json().catch(() => ({}));
        if (cData.parent_call_uuid) {
          const parentRec = await lookupByUuid(cData.parent_call_uuid);
          if (parentRec) return parentRec;
        }
      }
    }

    // Fallback: match recent Plivo recordings by destination/caller phone + call timestamp
    const phoneDigits = String(callMeta?.to_phone || callMeta?.from_phone || '').replace(/\D/g, '').slice(-10);
    if (phoneDigits.length === 10) {
      const [callsRes, recsRes] = await Promise.all([
        fetch(`${base}/Call/?limit=20`, { headers }).catch(() => null),
        fetch(`${base}/Recording/?limit=20`, { headers }).catch(() => null),
      ]);
      if (callsRes?.ok && recsRes?.ok) {
        const callsData = await callsRes.json().catch(() => ({}));
        const recsData = await recsRes.json().catch(() => ({}));
        const recMap = new Map();
        for (const item of (recsData.objects || [])) {
          const u = item.call_uuid || item.call_uuid_id;
          const url = item.recording_url || item.url;
          if (u && url) recMap.set(u, url);
        }
        const targetTime = callMeta?.started_at ? new Date(callMeta.started_at).getTime() : 0;
        for (const c of (callsData.objects || [])) {
          const cTo = String(c.to_number || c.to || '').replace(/\D/g, '').slice(-10);
          const cFrom = String(c.from_number || c.from || '').replace(/\D/g, '').slice(-10);
          if (cTo !== phoneDigits && cFrom !== phoneDigits) continue;
          const cTime = new Date(c.initiation_time || c.answer_time || c.end_time || 0).getTime();
          if (targetTime && cTime && Math.abs(cTime - targetTime) > 10 * 60 * 1000) continue;
          const matchedUrl = recMap.get(c.call_uuid) || (c.parent_call_uuid ? recMap.get(c.parent_call_uuid) : null);
          if (matchedUrl) return matchedUrl;
        }
      }
    }

    return null;
  } catch {
    return null;
  }
}

function formatTranscriptTime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

async function analyzeDiarizedTranscript(rawTurns, fallbackText, auraSpeakerLabel) {
  const uniqueSpeakers = [...new Set(rawTurns.map((t) => t.speaker_id))];
  const dialogue = rawTurns.map((t) => `[${t.time}] ${t.speaker_id}: ${t.text}`).join('\n');
  const analysisPrompt = `Analyze this diarized phone call transcript for Dr. Aditya Shah's Aura Laser & Cosmetic Clinic.
Speakers in the transcript: ${uniqueSpeakers.join(', ')}.
The Aura Clinic user is "${auraSpeakerLabel}" (who represents the clinic, greets as Aura/clinic, or discusses treatments/appointments).
Return ONLY valid JSON:
{
  "agent_speaker_id": "${uniqueSpeakers[0] || 'speaker_0'}",
  "transcript_summary": "2-3 concise English sentences summarizing what was discussed and the call outcome.",
  "sentiment": "Positive" | "Neutral" | "Negative",
  "outcome": "booked" | "connected" | "inquiry" | "follow_up" | "rescheduled" | "not_interested"
}`;

  if (process.env.GROQ_API_KEY) {
    try {
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY.trim()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'openai/gpt-oss-120b',
          response_format: { type: 'json_object' },
          temperature: 0.1,
          messages: [
            { role: 'system', content: analysisPrompt },
            { role: 'user', content: dialogue },
          ],
        }),
      });
      if (res.ok) {
        const json = await res.json();
        return JSON.parse(json?.choices?.[0]?.message?.content || '{}');
      }
    } catch { /* fall through to Gemini */ }
  }

  if (process.env.GEMINI_API_KEY) {
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${process.env.GEMINI_API_KEY.trim()}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: `${analysisPrompt}\n\n${dialogue}` }] }],
            generationConfig: { responseMimeType: 'application/json', temperature: 0.1 },
          }),
        }
      );
      if (res.ok) {
        const json = await res.json();
        return JSON.parse(json?.candidates?.[0]?.content?.parts?.[0]?.text || '{}');
      }
    } catch { /* fall through to deterministic fallback */ }
  }

  return {
    agent_speaker_id: uniqueSpeakers[0] || 'speaker_0',
    transcript_summary: String(fallbackText || '').slice(0, 320),
    sentiment: 'Neutral',
    outcome: 'connected',
  };
}

async function transcribeWithElevenLabs(arrayBuf, callId, { auraSpeakerLabel, contactSpeakerLabel }) {
  const apiKey = (process.env.ELEVENLABS_API_KEY || '').trim();
  if (!apiKey) return { parsed: null, error: 'ELEVENLABS_API_KEY not configured' };

  let elData = null;
  let lastErr = '';
  for (const modelId of ['scribe_v2', 'scribe_v1']) {
    const form = new FormData();
    form.append('file', new Blob([arrayBuf], { type: 'audio/mpeg' }), `call-${callId}.mp3`);
    form.append('model_id', modelId);
    form.append('diarize', 'true');
    form.append('num_speakers', '2');
    form.append('timestamps_granularity', 'word');
    form.append('tag_audio_events', 'false');

    const res = await fetch('https://api.elevenlabs.io/v1/speech-to-text', {
      method: 'POST',
      headers: { 'xi-api-key': apiKey },
      body: form,
    });
    if (res.ok) {
      elData = await res.json();
      break;
    }
    const errText = await res.text();
    lastErr = `ElevenLabs STT (${modelId}): ${res.status} ${errText}`;
    if (res.status === 401 || res.status === 403) break;
  }

  if (!elData) return { parsed: null, error: lastErr || 'ElevenLabs STT failed' };

  const words = Array.isArray(elData.words) ? elData.words : [];
  const rawTurns = [];
  let current = null;
  for (const w of words) {
    if (w.type === 'audio_event') continue;
    const spk = w.speaker_id || 'speaker_0';
    const piece = String(w.text || '');
    if (!current || current.speaker_id !== spk) {
      if (current && current.text.trim()) {
        rawTurns.push({ speaker_id: current.speaker_id, time: current.time, text: current.text.trim() });
      }
      current = { speaker_id: spk, time: formatTranscriptTime(w.start), text: piece };
    } else {
      current.text += piece;
    }
  }
  if (current && current.text.trim()) {
    rawTurns.push({ speaker_id: current.speaker_id, time: current.time, text: current.text.trim() });
  }
  if (rawTurns.length === 0 && String(elData.text || '').trim()) {
    rawTurns.push({ speaker_id: 'speaker_0', time: '00:00', text: String(elData.text).trim() });
  }
  if (rawTurns.length === 0) {
    return { parsed: null, error: 'ElevenLabs STT returned no speech turns' };
  }

  const analysis = await analyzeDiarizedTranscript(rawTurns, elData.text, auraSpeakerLabel);
  const agentSpeakerId = analysis.agent_speaker_id || 'speaker_0';

  return {
    error: null,
    parsed: {
      transcript: rawTurns.map((t) => {
        const isAgent = t.speaker_id === agentSpeakerId;
        return {
          speaker: isAgent ? auraSpeakerLabel : contactSpeakerLabel,
          speaker_role: isAgent ? 'agent' : 'customer',
          text: t.text,
          time: t.time,
        };
      }),
      transcript_summary: analysis.transcript_summary || String(elData.text || '').slice(0, 320),
      sentiment: analysis.sentiment || 'Neutral',
      outcome: analysis.outcome || 'connected',
    },
  };
}

// Helper: Transcribe Plivo audio (ElevenLabs STT primary, Gemini / Groq fallback)
async function transcribePlivoRecording(callId, recordingUrl, { force = false } = {}) {
  if (!recordingUrl) return null;
  const claim = force
    ? await db.query(
        `UPDATE ai_calls SET transcription_status = 'processing', transcription_error = NULL, updated_at = NOW()
          WHERE id = $1
          RETURNING id`, [callId]
      )
    : await db.query(
        `UPDATE ai_calls SET transcription_status = 'processing', transcription_error = NULL, updated_at = NOW()
          WHERE id = $1
            AND (COALESCE(transcription_status, 'pending') = 'pending'
                 OR (transcription_status = 'processing' AND updated_at < NOW() - INTERVAL '3 minutes'))
            AND (transcript IS NULL OR jsonb_typeof(transcript) = 'null' OR transcript = '[]'::jsonb)
          RETURNING id`, [callId]
      );
  if (!claim.rows.length) return null;
  try {
    if (!process.env.ELEVENLABS_API_KEY && !process.env.GEMINI_API_KEY && !process.env.GROQ_API_KEY) {
      throw new Error('Neither ELEVENLABS_API_KEY, GEMINI_API_KEY, nor GROQ_API_KEY is configured on the server');
    }
    const callMetaRes = await db.query(
      `SELECT ac.agent_name, ac.lead_name, ac.to_phone, ac.from_phone, ac.direction,
              CONCAT_WS(' ', l.first_name, l.last_name) AS lead_full_name
         FROM ai_calls ac
         LEFT JOIN leads l ON l.id = ac.lead_id
        WHERE ac.id = $1 LIMIT 1`,
      [callId]
    );
    const meta = callMetaRes.rows[0] || {};
    const auraSpeakerLabel = (meta.agent_name || '').trim() || 'Aura User';
    const rawContactName = cleanEnglishName(meta.lead_name || meta.lead_full_name || '');
    const contactPhone = (meta.direction === 'inbound' ? meta.from_phone : meta.to_phone) || '';
    const contactSpeakerLabel = (rawContactName && !/^(patient|unknown|unknown caller|unnamed patient)$/i.test(rawContactName))
      ? rawContactName
      : (contactPhone || 'Patient');

    const plivo = require('./plivo');
    const creds = plivo.getPlivoCredentials();
    const authHeader = 'Basic ' + Buffer.from(`${creds.authId}:${creds.authToken}`).toString('base64');

    const audioRes = await fetch(recordingUrl, {
      headers: recordingUrl.includes('plivo.com') ? { Authorization: authHeader } : {}
    });
    if (!audioRes.ok) throw new Error(`Could not download Plivo recording: ${audioRes.status}`);

    const arrayBuf = await audioRes.arrayBuffer();
    const base64Audio = Buffer.from(arrayBuf).toString('base64');

    const prompt = `You are an expert clinical conversation transcriptionist and analyst for Dr. Aditya Shah's Aura Laser & Cosmetic Clinic.
Listen carefully to this phone call recording between the Aura Clinic user ("${auraSpeakerLabel}") and the external contact ("${contactSpeakerLabel}").
CRITICAL LANGUAGE & ACCURACY RULES:
- Transcribe EVERY turn VERBATIM in the EXACT language and script it was actually spoken:
  * If spoken in Gujarati -> write in Gujarati script (ગુજરાતી).
  * If spoken in Hindi -> write in Devanagari script (हिन्दी).
  * If spoken in English -> write in English.
  * If mixed (Gujlish/Hinglish) -> preserve the exact spoken words without translating.
- NEVER translate Gujarati or Hindi into English.
- ONLY transcribe what is actually audible in the audio. NEVER invent, guess, or fabricate dialogue.
Produce a valid JSON object with:
1. "transcript": Array of conversation turns. Each turn MUST be:
   {
     "speaker": "${auraSpeakerLabel}" | "${contactSpeakerLabel}",
     "speaker_role": "agent" | "customer",
     "text": "Exact verbatim words spoken in the original spoken language",
     "time": "MM:SS"
   }
   Use "${auraSpeakerLabel}" (with speaker_role "agent") for the Aura Clinic user speaking from the web dialer, and "${contactSpeakerLabel}" (with speaker_role "customer") for the external person on the phone.
2. "transcript_summary": 2-3 concise sentences summarizing what was discussed and the call outcome.
3. "sentiment": "Positive" | "Neutral" | "Negative"
4. "outcome": "booked" | "connected" | "inquiry" | "follow_up" | "rescheduled" | "not_interested"

Return ONLY valid JSON.`;

    let parsed = null;
    let lastErr = '';

    // 1. Primary: ElevenLabs Speech-to-Text (native diarization + Gujarati/Hindi/English verbatim)
    if (process.env.ELEVENLABS_API_KEY) {
      const elResult = await transcribeWithElevenLabs(arrayBuf, callId, { auraSpeakerLabel, contactSpeakerLabel });
      if (elResult.parsed) {
        parsed = elResult.parsed;
      } else if (elResult.error) {
        lastErr = elResult.error;
        console.warn(`[Plivo Transcribe] ElevenLabs fallback on call ${callId}:`, elResult.error);
      }
    }

    // 2. Fallback: Gemini multimodal audio
    const candidateModels = ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-3.8-flash'];
    let geminiData = null;
    if (!parsed && process.env.GEMINI_API_KEY) {
      for (const model of candidateModels) {
        const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${process.env.GEMINI_API_KEY}`;
        const geminiRes = await fetch(geminiUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{
              parts: [
                { text: prompt },
                { inlineData: { mimeType: 'audio/mp3', data: base64Audio } }
              ]
            }],
            generationConfig: { responseMimeType: 'application/json', temperature: 0.2 }
          })
        });
        if (geminiRes.ok) {
          geminiData = await geminiRes.json();
          break;
        }
        const errText = await geminiRes.text();
        lastErr = `Gemini API error (${model}): ${geminiRes.status} ${errText}`;
        if (geminiRes.status !== 429 && geminiRes.status !== 503 && geminiRes.status !== 404 && geminiRes.status !== 403) {
          break;
        }
      }
    }

    if (parsed) {
      // Already transcribed by ElevenLabs
    } else if (geminiData) {
      const rawText = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
      parsed = JSON.parse(rawText);
    } else if (process.env.GROQ_API_KEY) {
      // Fallback to Groq Whisper + Groq Chat when Gemini is unavailable/rate-limited
      const groqKey = process.env.GROQ_API_KEY.trim();
      let wRes = null;
      for (const wModel of ['whisper-large-v3', 'whisper-large-v3-turbo']) {
        const form = new FormData();
        form.append('file', new Blob([arrayBuf], { type: 'audio/mpeg' }), `call-${callId}.mp3`);
        form.append('model', wModel);
        form.append('response_format', 'verbose_json');
        form.append('temperature', '0');
        form.append('prompt', 'Verbatim phone call in Gujarati, Hindi, or English. Keep each sentence in its exact spoken language (ગુજરાતી, हिन्दी, or English).');
        const attempt = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
          method: 'POST',
          headers: { Authorization: `Bearer ${groqKey}` },
          body: form,
        });
        if (attempt.ok) {
          wRes = attempt;
          break;
        }
        wRes = attempt;
      }
      if (!wRes || !wRes.ok) {
        const wErr = wRes ? await wRes.text() : 'Unknown error';
        throw new Error(`${lastErr || 'Gemini unavailable'} | Groq Whisper error: ${wRes?.status} ${wErr}`);
      }
      const wData = await wRes.json();
      const segments = Array.isArray(wData.segments) && wData.segments.length > 0
        ? wData.segments
        : (wData.text ? [{ start: 0, text: wData.text }] : []);
      if (segments.length === 0) {
        throw new Error('The transcription service returned no conversation turns');
      }
      const fmtTime = (sec) => {
        const s = Math.max(0, Math.floor(Number(sec) || 0));
        return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
      };
      const segLines = segments.map((s) => `[${fmtTime(s.start)}] ${String(s.text || '').trim()}`).filter((l) => l.length > 8);
      try {
        const chatRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: { Authorization: `Bearer ${groqKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'openai/gpt-oss-120b',
            response_format: { type: 'json_object' },
            temperature: 0.2,
            messages: [
              {
                role: 'system',
                content: `Format this phone call transcript between Aura Clinic ("${auraSpeakerLabel}", speaker_role "agent") and external contact ("${contactSpeakerLabel}", speaker_role "customer"). CRITICAL: Keep EVERY sentence verbatim in its exact original spoken language and script (Gujarati, Hindi, or English). NEVER translate Gujarati or Hindi into English, and NEVER invent lines. Return valid JSON: {"transcript":[{"speaker":"...","speaker_role":"agent"|"customer","text":"...","time":"MM:SS"}],"transcript_summary":"2-3 sentences","sentiment":"Positive"|"Neutral"|"Negative","outcome":"booked"|"connected"|"inquiry"|"follow_up"|"rescheduled"|"not_interested"}.`,
              },
              { role: 'user', content: segLines.join('\n') },
            ],
          }),
        });
        if (chatRes.ok) {
          const chatJson = await chatRes.json();
          const content = chatJson?.choices?.[0]?.message?.content || '{}';
          parsed = JSON.parse(content);
        }
      } catch { /* fall through to direct segments */ }
      if (!parsed?.transcript?.length) {
        parsed = {
          transcript: segments.map((s, idx) => ({
            speaker: idx % 2 === 0 ? auraSpeakerLabel : contactSpeakerLabel,
            speaker_role: idx % 2 === 0 ? 'agent' : 'customer',
            text: String(s.text || '').trim(),
            time: fmtTime(s.start),
          })).filter((t) => t.text),
          transcript_summary: String(wData.text || '').slice(0, 320),
          sentiment: 'Neutral',
          outcome: 'connected',
        };
      }
    } else {
      throw new Error(lastErr || 'Gemini API error: all models unavailable');
    }

    if (parsed.transcript && parsed.transcript.length > 0) {
      await db.query(
        `UPDATE ai_calls
            SET transcript = $1,
                transcript_summary = COALESCE($2, transcript_summary),
                sentiment = COALESCE($3, sentiment),
                outcome = COALESCE($4, outcome),
                transcription_status = 'completed',
                transcription_error = NULL,
                updated_at = NOW()
          WHERE id = $5`,
        [
          JSON.stringify(parsed.transcript),
          parsed.transcript_summary || null,
          parsed.sentiment || 'Neutral',
          parsed.outcome || 'connected',
          callId
        ]
      );
      return parsed;
    }
    throw new Error('The transcription service returned no conversation turns');
  } catch (err) {
    console.error(`[Plivo Transcribe Error on call ${callId}]:`, err.message);
    await db.query(`UPDATE ai_calls SET transcription_status = 'failed', transcription_error = $1, updated_at = NOW() WHERE id = $2 AND transcription_status = 'processing'`, [String(err.message || 'Transcription failed').slice(0, 1000), callId]).catch(() => {});
  }
  return null;
}

router.get('/dialer/settings', requireUser, async (req, res) => {
  try {
    const plivo = require('./plivo');
    const creds = plivo.getPlivoCredentials();
    res.json({
      plivoConfigured: creds.isConfigured,
      plivoCallerId: creds.callerId || '',
      plivoAuthId: creds.authId ? `${creds.authId.slice(0, 6)}...` : '',
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/dialer/settings', requireUser, async (req, res) => {
  try {
    const { plivoAuthId, plivoAuthToken, plivoCallerId } = req.body || {};
    if (plivoAuthId) process.env.PLIVO_AUTH_ID = String(plivoAuthId).trim();
    if (plivoAuthToken) process.env.PLIVO_AUTH_TOKEN = String(plivoAuthToken).trim();
    if (plivoCallerId) process.env.PLIVO_CALLER_ID = String(plivoCallerId).trim();

    const plivo = require('./plivo');
    const creds = plivo.getPlivoCredentials();
    res.json({ success: true, plivoConfigured: creds.isConfigured });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/dialer/sync-plivo', requireUser, async (req, res) => {
  try {
    const plivo = require('./plivo');
    const creds = plivo.getPlivoCredentials();
    if (!creds.isConfigured) {
      return res.status(503).json({ error: 'Plivo credentials are not configured.' });
    }

    const auth = 'Basic ' + Buffer.from(`${creds.authId}:${creds.authToken}`).toString('base64');
    const base = `https://api.plivo.com/v1/Account/${encodeURIComponent(creds.authId)}`;
    const headers = { Authorization: auth, Accept: 'application/json' };

    // Fetch up to 60 recent calls from Plivo CDR
    const calls = [];
    for (let page = 0; page < 3; page++) {
      const url = new URL(`${base}/Call/`);
      url.searchParams.set('limit', '20');
      url.searchParams.set('offset', String(page * 20));
      const response = await fetch(url, { headers });
      if (!response.ok) break;
      const payload = await response.json();
      const rows = payload.objects || [];
      calls.push(...rows);
      if (!rows.length || rows.length < 20) break;
    }

    // Fetch recordings
    const recordings = new Map();
    for (let page = 0; page < 3; page++) {
      const url = new URL(`${base}/Recording/`);
      url.searchParams.set('limit', '20');
      url.searchParams.set('offset', String(page * 20));
      const response = await fetch(url, { headers });
      if (!response.ok) break;
      const payload = await response.json();
      const rows = payload.objects || [];
      for (const item of rows) {
        const uuid = item.call_uuid || item.call_uuid_id;
        const recordingUrl = item.recording_url || item.url;
        if (uuid && recordingUrl) recordings.set(uuid, recordingUrl);
      }
      if (!rows.length || rows.length < 20) break;
    }

    let imported = 0;
    let updated = 0;
    for (const call of calls) {
      const uuid = call.call_uuid;
      const from = call.from_number || call.from || '';
      const to = call.to_number || call.to || '';
      if (!uuid || (!from && !to)) continue;
      if (/^sip:/i.test(from) || /^sip:/i.test(to)) continue;

      const direction = String(call.call_direction || call.direction || 'outbound').toLowerCase();
      const phone = direction === 'inbound' ? from : to;
      const digits = String(phone).replace(/\D/g, '').slice(-10);

      const lead = digits ? await db.query(
        `SELECT id, first_name, last_name, company FROM leads
          WHERE RIGHT(REGEXP_REPLACE(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = $1
          ORDER BY updated_at DESC NULLS LAST LIMIT 1`, [digits]
      ) : { rows: [] };

      const contactName = lead.rows[0]
        ? [lead.rows[0].first_name, lead.rows[0].last_name].filter(Boolean).join(' ').trim()
        : phone;
      const company = lead.rows[0]?.company || 'Alkapuri branch';
      const recordUrl = recordings.get(uuid) || null;
      const duration = Number(call.call_duration || call.bill_duration || 0) || 0;
      const started = call.initiation_time || call.answer_time || call.end_time || new Date().toISOString();
      const status = call.hangup_cause_name
        ? (String(call.hangup_cause_name).toLowerCase().includes('normal') ? 'completed' : String(call.hangup_cause_name).toLowerCase())
        : 'completed';

      const exists = await db.query('SELECT id, recording_url, transcript FROM ai_calls WHERE call_sid = $1 OR conversation_id = $1 LIMIT 1', [uuid]);
      let callId;
      if (exists.rows.length) {
        callId = exists.rows[0].id;
        await db.query(
          `UPDATE ai_calls SET
             lead_id = COALESCE(lead_id, $1),
             from_phone = COALESCE(from_phone, $2),
             to_phone = COALESCE(to_phone, $3),
             lead_name = CASE WHEN lead_name IS NULL OR lead_name = '' OR LOWER(lead_name) IN ('patient','unknown caller') THEN $4 ELSE lead_name END,
             provider = 'plivo',
             direction = $5,
             duration_secs = GREATEST(COALESCE(duration_secs, 0), $6),
             recording_url = COALESCE($7, recording_url),
             status = CASE WHEN status IN ('ringing','in-progress') THEN $8 ELSE status END,
             updated_at = NOW()
           WHERE id = $9`,
          [lead.rows[0]?.id || null, from, to, contactName, direction, duration, recordUrl, status, callId]
        );
        updated++;
      } else {
        const inserted = await db.query(
          `INSERT INTO ai_calls
            (lead_id, conversation_id, call_sid, from_phone, to_phone, lead_name, company_name,
             status, booking_type, duration_secs, provider, direction, recording_url, started_at, created_at, updated_at)
           VALUES ($1,$2,$2,$3,$4,$5,$6,$7,'patient_consultation',$8,'plivo',$9,$10,$11,NOW(),NOW())
           RETURNING id`,
          [lead.rows[0]?.id || null, uuid, from, to, contactName, company, status, duration, direction, recordUrl, started]
        );
        callId = inserted.rows[0]?.id;
        imported++;
      }

      if (recordUrl && callId && (!exists.rows[0]?.transcript || exists.rows[0]?.transcript === '[]')) {
        transcribePlivoRecording(callId, recordUrl).catch(() => {});
      }
    }

    res.json({ success: true, checked: calls.length, imported, updated, recordingsFound: recordings.size });
  } catch (err) {
    console.error('[Dialer Plivo sync error]:', err);
    res.status(502).json({ error: err.message || 'Could not sync Plivo call history' });
  }
});

// ---------------------------------------------------------------------------
// Call Review: Plivo & Sarvam Transactions (Inbound + Outbound)
// ---------------------------------------------------------------------------
router.get('/call-review', requireUser, async (req, res) => {
  try {
    const { provider, direction, search, branch } = req.query;
    const isSuper = req.user.role === 'owner' || req.user.role === 'admin';

    let queryText = `
      SELECT ac.id, ac.lead_id, ac.conversation_id, ac.call_sid, ac.from_phone, ac.to_phone,
             ac.lead_name, ac.lead_name_english, ac.company_name, ac.status, ac.booking_type,
             ac.duration_secs, ac.transcript_summary, ac.recording_url, ac.sentiment, ac.outcome,
             ac.started_at, ac.created_at, ac.updated_at, ac.transcription_status,
             ac.transcription_error, ac.agent_name,
             COALESCE(
               NULLIF(NULLIF(NULLIF(ac.lead_name_english, '.'), '-'), ''),
               NULLIF(NULLIF(NULLIF(ac.lead_name, '.'), '-'), ''),
               NULLIF(NULLIF(NULLIF(l.name_english, '.'), '-'), ''),
               NULLIF(TRIM(CONCAT_WS(' ', NULLIF(l.first_name, '.'), NULLIF(l.last_name, '.'))), ''),
               'Patient'
             ) AS display_name,
             COALESCE(ac.to_phone, l.phone, '—') AS display_phone,
             COALESCE(ac.company_name, l.company, 'Aura Laser & Cosmetic Clinic') AS display_company,
             COALESCE(ac.provider, 'plivo') AS provider,
             COALESCE(ac.direction, 'outbound') AS direction,
             jsonb_array_length(CASE WHEN jsonb_typeof(ac.transcript) = 'array' THEN ac.transcript ELSE '[]'::jsonb END) AS turn_count
        FROM ai_calls ac
        LEFT JOIN LATERAL (
          SELECT id, user_id, first_name, last_name, name_english, phone, company, pipeline_stage, source
            FROM leads
           WHERE id = ac.lead_id OR phone = ac.to_phone OR whatsapp = ac.to_phone
           ORDER BY (id = ac.lead_id) DESC, updated_at DESC NULLS LAST
           LIMIT 1
        ) l ON true
       WHERE (${isSuper ? '1=1' : '(l.user_id = $1 OR ac.lead_id IS NULL OR l.user_id IS NULL)'})
    `;
    const params = isSuper ? [] : [req.user.id];

    if (provider && provider !== 'all') {
      params.push(provider.toLowerCase());
      queryText += ` AND LOWER(COALESCE(ac.provider, 'plivo')) = $${params.length}`;
    }

    if (direction && direction !== 'all') {
      params.push(direction.toLowerCase());
      queryText += ` AND LOWER(COALESCE(ac.direction, 'outbound')) = $${params.length}`;
    }

    if (branch && branch !== 'all') {
      const cleanBranch = branch.replace(/\s*\(Default\)\s*/i, '').trim();
      params.push(`%${cleanBranch.toLowerCase()}%`);
      queryText += ` AND (
        LOWER(COALESCE(l.company, '')) LIKE $${params.length} OR
        LOWER(COALESCE(ac.company_name, '')) LIKE $${params.length} OR
        LOWER(COALESCE(ac.booking_type, '')) LIKE $${params.length} OR
        COALESCE(ac.company_name, '') = '' OR
        LOWER(COALESCE(ac.company_name, '')) LIKE '%aura%'
      )`;
    }

    if (search && search.trim()) {
      params.push(`%${search.trim().toLowerCase()}%`);
      queryText += ` AND (
        LOWER(COALESCE(ac.lead_name, '')) LIKE $${params.length} OR
        LOWER(COALESCE(l.first_name, '')) LIKE $${params.length} OR
        LOWER(COALESCE(l.last_name, '')) LIKE $${params.length} OR
        LOWER(COALESCE(ac.to_phone, '')) LIKE $${params.length} OR
        LOWER(COALESCE(ac.from_phone, '')) LIKE $${params.length} OR
        LOWER(COALESCE(ac.call_sid, '')) LIKE $${params.length} OR
        LOWER(COALESCE(ac.conversation_id, '')) LIKE $${params.length} OR
        LOWER(COALESCE(ac.transcript_summary, '')) LIKE $${params.length}
      )`;
    }

    queryText += ` ORDER BY ac.started_at DESC NULLS LAST LIMIT 1000`;

    const r = await db.query(queryText, params);

    // Compute KPI stats across all calls
    let statsQuery = `
      SELECT 
        COUNT(*)::int AS total,
        COUNT(CASE WHEN LOWER(COALESCE(direction, 'outbound')) = 'inbound' THEN 1 END)::int AS inbound,
        COUNT(CASE WHEN LOWER(COALESCE(direction, 'outbound')) = 'outbound' THEN 1 END)::int AS outbound,
        COUNT(CASE WHEN LOWER(COALESCE(provider, 'plivo')) = 'plivo' THEN 1 END)::int AS plivo,
        COUNT(CASE WHEN LOWER(COALESCE(provider, 'plivo')) = 'sarvam' THEN 1 END)::int AS sarvam,
        COUNT(CASE WHEN recording_url IS NOT NULL AND TRIM(recording_url) != '' THEN 1 END)::int AS recordings,
        COUNT(CASE WHEN LOWER(COALESCE(outcome, '')) IN ('booked', 'appointment_booked', 'confirmed') OR LOWER(COALESCE(booking_type, '')) IN ('appointment', 'consultation', 'booked') THEN 1 END)::int AS booked,
        COALESCE(SUM(duration_secs), 0)::int AS total_duration
      FROM ai_calls
    `;
    const statsParams = [];
    
    if (branch && branch !== 'all') {
      const cleanBranch = branch.replace(/\s*\(Default\)\s*/i, '').trim();
      statsQuery += ` WHERE (LOWER(COALESCE(company_name, '')) LIKE $1 OR LOWER(COALESCE(company_name, '')) LIKE '%aura%' OR COALESCE(company_name, '') = '')`;
      statsParams.push(`%${cleanBranch.toLowerCase()}%`);
    }
    
    const statsRes = await db.query(statsQuery, statsParams);

    const host = req.get('host') || 'aura-ai-six-beta.vercel.app';
    const rawProto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    const baseUrl = `${rawProto}://${host}`;

    const canViewTranscript = isAdminRole(req.user?.accessRole, req.user);
    const formattedCalls = r.rows.map(c => {
      let rec = c.recording_url;
      if (rec && rec.includes('plivo.com')) {
        rec = `${baseUrl}/api/clinic/dialer/plivo/recording-stream/${c.id}`;
      }
      return {
        ...c,
        transcript: canViewTranscript ? c.transcript : null,
        transcript_summary: canViewTranscript ? c.transcript_summary : null,
        turn_count: canViewTranscript ? c.turn_count : 0,
        display_name: cleanEnglishName(c.display_name || c.lead_name || 'Patient'),
        recording_url: canViewTranscript ? rec : null
      };
    });

    res.json({ 
      calls: formattedCalls,
      stats: statsRes.rows[0] || { total: 0, inbound: 0, outbound: 0, plivo: 0, sarvam: 0, recordings: 0, booked: 0, total_duration: 0 }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/call-review/:id', requireUser, async (req, res) => {
  try {
    const isSuper = isAdminRole(req.user?.accessRole, req.user) || req.user?.accessRole === 'leader';
    const r = await db.query(
      `SELECT ac.*, 
              COALESCE(ac.lead_name, CONCAT_WS(' ', l.first_name, l.last_name), 'Patient') AS display_name,
              COALESCE(ac.to_phone, l.phone, '—') AS display_phone,
              COALESCE(ac.company_name, l.company, 'Aura Laser & Cosmetic Clinic') AS display_company,
              l.email,
              COALESCE(ac.provider, 'plivo') AS provider,
              COALESCE(ac.direction, 'outbound') AS direction
         FROM ai_calls ac
         LEFT JOIN leads l ON l.id = ac.lead_id
        WHERE (ac.id::text = $1 OR ac.call_sid = $1 OR ac.conversation_id = $1)
          AND (${isSuper ? '1=1' : '(l.user_id = $2 OR ac.lead_id IS NULL OR l.user_id IS NULL OR ac.agent_user_id = $2)'})`,
      isSuper ? [String(req.params.id)] : [String(req.params.id), req.user.id]
    );
    if (r.rows.length === 0) return res.status(404).json({ error: 'Call not found' });
    const call = r.rows[0];
    call.display_name = cleanEnglishName(call.display_name || call.lead_name || 'Patient');

    const host = req.get('host') || 'aura-ai-six-beta.vercel.app';
    const rawProto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    const baseUrl = `${rawProto}://${host}`;

    let rawRecordingUrl = call.recording_url;
    if (!rawRecordingUrl && call.provider === 'plivo') {
      const fetchedUrl = await fetchPlivoRecordingUrl(call.call_sid, call);
      if (fetchedUrl) {
        rawRecordingUrl = fetchedUrl;
        call.recording_url = fetchedUrl;
        await db.query('UPDATE ai_calls SET recording_url = $1, updated_at = NOW() WHERE id = $2', [fetchedUrl, call.id]).catch(() => {});
      }
    }
    if (!rawRecordingUrl && call.provider === 'sarvam' && call.conversation_id) {
      const { recordingProxyUrl } = require('./sarvam');
      const proxyUrl = recordingProxyUrl(call.conversation_id);
      if (proxyUrl) {
        rawRecordingUrl = proxyUrl;
        call.recording_url = proxyUrl;
      }
    }
    if (call.recording_url && call.recording_url.includes('plivo.com')) {
      call.recording_url = `${baseUrl}/api/clinic/dialer/plivo/recording-stream/${call.id}`;
    }

    const canViewTranscript = isAdminRole(req.user?.accessRole, req.user);

    // Auto-fetch and cache Sarvam transcript if not already cached
    if (canViewTranscript && call.provider === 'sarvam' && (!call.transcript || call.transcript.length === 0) && call.conversation_id) {
      try {
        const { fetchSarvamTranscript } = require('./sarvam');
        const msgs = await fetchSarvamTranscript(call.conversation_id);
        if (msgs && msgs.length > 0) {
          call.transcript = msgs;
          await db.query('UPDATE ai_calls SET transcript = $1 WHERE id = $2', [JSON.stringify(msgs), call.id]);
          await db.query('UPDATE bulk_attempts SET transcript = $1 WHERE interaction_id = $2', [JSON.stringify(msgs), call.conversation_id]).catch(() => {});
        }
      } catch (err) {
        console.warn('[Call Review] Could not fetch live Sarvam transcript:', err.message);
      }
    }

    // Auto-transcribe Plivo calls if recording exists but transcript is missing
    if (canViewTranscript && call.provider === 'plivo' && rawRecordingUrl && (!call.transcript || call.transcript.length === 0) && ((call.transcription_status || 'pending') === 'pending' || call.transcription_status === 'failed' || (call.transcription_status === 'processing' && call.updated_at && new Date(call.updated_at).getTime() < Date.now() - 180000))) {
      try {
        const trResult = await transcribePlivoRecording(call.id, rawRecordingUrl);
        if (trResult && trResult.transcript) {
          call.transcript = trResult.transcript;
          call.transcript_summary = trResult.transcript_summary || call.transcript_summary;
          call.sentiment = trResult.sentiment || call.sentiment;
          call.outcome = trResult.outcome || call.outcome;
        }
      } catch (err) {
        console.warn('[Call Review] Plivo auto-transcription warning:', err.message);
      }
    }

    // Fetch related/other calls for the same patient or phone number
    let relatedCalls = [];
    if (call.to_phone || call.lead_id) {
      const cleanPhone = (call.to_phone || '').replace(/[^\d]/g, '');
      const last10 = cleanPhone.length >= 10 ? cleanPhone.slice(-10) : cleanPhone;
      const relRes = await db.query(
        `SELECT ac.id, ac.provider, ac.direction, ac.duration_secs, ac.started_at, ac.status, 
                ac.booking_type, ac.recording_url, ac.transcript_summary,
                jsonb_array_length(CASE WHEN jsonb_typeof(ac.transcript) = 'array' THEN ac.transcript ELSE '[]'::jsonb END) AS turn_count
           FROM ai_calls ac
          WHERE ac.id != $1 
            AND (
              (ac.lead_id IS NOT NULL AND ac.lead_id = $2)
              OR (ac.to_phone IS NOT NULL AND (ac.to_phone = $3 OR ac.to_phone LIKE $4))
            )
          ORDER BY ac.started_at DESC LIMIT 6`,
        [call.id, call.lead_id || -1, call.to_phone || '', `%${last10}%`]
      );
      relatedCalls = relRes.rows;
    }

    if (!canViewTranscript) {
      call.transcript = null;
      call.transcript_summary = null;
      call.recording_url = null;
      relatedCalls = relatedCalls.map((rc) => ({
        ...rc,
        recording_url: null,
        transcript_summary: null,
        turn_count: 0,
      }));
    }

    res.json({ call, related_calls: relatedCalls });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Manual re-transcribe endpoint
router.post('/call-review/:id/transcribe', requireUser, async (req, res) => {
  try {
    if (!isAdminRole(req.user?.accessRole, req.user)) {
      return res.status(403).json({ error: 'Admin access required' });
    }
    const callRes = await db.query('SELECT * FROM ai_calls WHERE id = $1', [req.params.id]);
    if (callRes.rows.length === 0) return res.status(404).json({ error: 'Call not found' });
    const call = callRes.rows[0];
    let recUrl = call.recording_url;
    if (!recUrl && call.provider === 'plivo') {
      recUrl = await fetchPlivoRecordingUrl(call.call_sid, call);
      if (recUrl) {
        await db.query('UPDATE ai_calls SET recording_url = $1, updated_at = NOW() WHERE id = $2', [recUrl, call.id]).catch(() => {});
      }
    }
    if (!recUrl) return res.status(400).json({ error: 'No audio recording found for this call' });
    await db.query(`UPDATE ai_calls SET transcription_status = 'pending', transcription_error = NULL WHERE id = $1`, [call.id]);

    const result = await transcribePlivoRecording(call.id, recUrl, { force: true });
    if (!result) return res.status(500).json({ error: 'Failed to transcribe audio with AI' });

    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Agent hub (reuse Aura automations)
// ---------------------------------------------------------------------------
router.get('/agents', requireUser, async (req, res) => {
  try {
    const r = await db.query(
      `SELECT id, name, trigger, description, active, runs, conversions, steps, created_at
         FROM automations WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`,
      [req.user.id]
    );
    res.json({ agents: r.rows });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = { router, ensureSchema, transcribePlivoRecording };
