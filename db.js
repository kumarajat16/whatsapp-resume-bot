const { Pool } = require('pg');

if (!process.env.DATABASE_URL) {
  console.error('WARNING: DATABASE_URL environment variable is not set. Database operations will fail.');
}

const isLocalDb = /@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL || '') || process.env.PGSSLMODE === 'disable';
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: isLocalDb ? false : { rejectUnauthorized: false },
});

async function initDb() {
  // Check if old schema exists (section-based resume_data) and migrate
  const oldSchema = await pool.query(`
    SELECT column_name FROM information_schema.columns
    WHERE table_name = 'resume_data' AND column_name = 'section_name'
  `);
  if (oldSchema.rows.length > 0) {
    console.log('Migrating from old schema...');
    await pool.query('DROP TABLE IF EXISTS payments CASCADE');
    await pool.query('DROP TABLE IF EXISTS conversation_messages CASCADE');
    await pool.query('DROP TABLE IF EXISTS resume_data CASCADE');
    await pool.query('DROP TABLE IF EXISTS resume_requests CASCADE');
    await pool.query('DROP TABLE IF EXISTS users CASCADE');
    console.log('Old tables dropped.');
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      phone_number TEXT UNIQUE NOT NULL,
      daily_messages INT DEFAULT 0,
      daily_resumes INT DEFAULT 0,
      last_active_date DATE DEFAULT CURRENT_DATE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS resume_requests (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID REFERENCES users(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'awaiting_input',
      flow TEXT DEFAULT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS resume_data (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      resume_request_id UUID UNIQUE REFERENCES resume_requests(id) ON DELETE CASCADE,
      name TEXT,
      headline TEXT,
      email TEXT,
      phone TEXT,
      location TEXT,
      summary TEXT,
      target_role TEXT,
      experience JSONB DEFAULT '[]',
      education JSONB DEFAULT '[]',
      skills JSONB DEFAULT '[]',
      projects JSONB DEFAULT '[]',
      leadership JSONB DEFAULT '[]',
      certifications JSONB DEFAULT '[]',
      achievements JSONB DEFAULT '[]',
      tools JSONB DEFAULT '[]',
      hobbies JSONB DEFAULT '[]',
      languages JSONB DEFAULT '[]',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS messages (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      resume_request_id UUID REFERENCES resume_requests(id) ON DELETE CASCADE,
      direction TEXT NOT NULL,
      message_type TEXT DEFAULT 'conversation',
      message_text TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS payments (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      resume_request_id UUID REFERENCES resume_requests(id) ON DELETE CASCADE,
      razorpay_link_id TEXT,
      razorpay_payment_id TEXT,
      amount INT NOT NULL,
      status TEXT NOT NULL DEFAULT 'created',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  // Add new columns if they don't exist (for existing deployments)
  const addCol = async (col, type) => {
    try {
      await pool.query(`ALTER TABLE resume_data ADD COLUMN IF NOT EXISTS ${col} ${type}`);
    } catch (_) { /* column already exists */ }
  };
  await addCol('headline', 'TEXT');
  await addCol('target_role', 'TEXT');
  await addCol('leadership', "JSONB DEFAULT '[]'");
  await addCol('languages', "JSONB DEFAULT '[]'");

  // Create payments table for existing deployments
  await pool.query(`
    CREATE TABLE IF NOT EXISTS payments (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      resume_request_id UUID REFERENCES resume_requests(id) ON DELETE CASCADE,
      razorpay_link_id TEXT,
      razorpay_payment_id TEXT,
      amount INT NOT NULL,
      status TEXT NOT NULL DEFAULT 'created',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  // Ad tracking table: maps short IDs to fbclid values
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ad_tracking (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      short_id TEXT UNIQUE NOT NULL,
      fbclid TEXT,
      phone_number TEXT,
      source TEXT DEFAULT 'meta_ads',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  // Add ad tracking columns to users table
  const addUserCol = async (col, type) => {
    try {
      await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ${col} ${type}`);
    } catch (_) { /* column already exists */ }
  };
  await addUserCol('ad_short_id', 'TEXT');
  await addUserCol('fbclid', 'TEXT');
  await addUserCol('ad_source', 'TEXT');
  await addUserCol('last_followup_sent_at', 'TIMESTAMPTZ');

  // Add resume URL columns to resume_requests
  const addReqCol = async (col, type) => {
    try {
      await pool.query(`ALTER TABLE resume_requests ADD COLUMN IF NOT EXISTS ${col} ${type}`);
    } catch (_) { /* column already exists */ }
  };
  await addReqCol('pdf_url', 'TEXT');
  await addReqCol('docx_url', 'TEXT');
  await addReqCol('resume_file_summary', 'TEXT');
  await addReqCol('resume_file_full_text', 'TEXT');

  // Generated resumes history (admin recovery + user-flow logging)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS generated_resumes (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      conversation_id UUID NOT NULL,
      phone_number TEXT NOT NULL,
      resume_content JSONB,
      pdf_url TEXT,
      docx_url TEXT,
      trigger_source TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      expires_at TIMESTAMPTZ DEFAULT (NOW() + INTERVAL '24 hours')
    );
    CREATE INDEX IF NOT EXISTS idx_generated_resumes_conversation ON generated_resumes(conversation_id);
    CREATE INDEX IF NOT EXISTS idx_generated_resumes_phone ON generated_resumes(phone_number);
  `);

  // WhatsApp template configuration (editable from admin UI)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS whatsapp_templates (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      template_key TEXT UNIQUE NOT NULL,
      template_name TEXT NOT NULL,
      language_code TEXT NOT NULL DEFAULT 'en',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  await pool.query(
    `INSERT INTO whatsapp_templates (template_key, template_name, language_code)
     VALUES ('resume_delivery', 'final_resume_links_post_payment', 'en')
     ON CONFLICT (template_key) DO NOTHING`
  );

  // ─── Web app (replaces the WhatsApp channel) ───────────────────────────
  // users.phone_number stays the internal user key that every table joins on.
  // Web visitors get a key like "web_1a2b3c..." and a browser cookie token.
  await addUserCol('channel', "TEXT DEFAULT 'whatsapp'");
  await addUserCol('web_token', 'TEXT');
  await addUserCol('contact_phone', 'TEXT');
  await addUserCol('email', 'TEXT');
  await addUserCol('contact_name', 'TEXT');
  await addUserCol('signup_ip', 'TEXT');
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_users_web_token ON users(web_token) WHERE web_token IS NOT NULL');

  // Payments made through Razorpay Checkout use orders, not payment links
  await pool.query('ALTER TABLE payments ADD COLUMN IF NOT EXISTS razorpay_order_id TEXT');
  // Browser details captured when the order is made, for the Meta Purchase event
  await pool.query('ALTER TABLE payments ADD COLUMN IF NOT EXISTS meta JSONB');
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_order ON payments(razorpay_order_id) WHERE razorpay_order_id IS NOT NULL');

  // What the user sees in the web chat (bot messages, cards, their own messages)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS web_messages (
      id BIGSERIAL PRIMARY KEY,
      user_key TEXT NOT NULL,
      sender TEXT NOT NULL,              -- 'bot' | 'user'
      kind TEXT NOT NULL DEFAULT 'text', -- text | filler | voice | file | payment | resume | notice
      body TEXT,
      data JSONB,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_web_messages_user ON web_messages(user_key, id);
  `);

  // Generated resume files, kept in Postgres so links survive restarts
  await pool.query(`
    CREATE TABLE IF NOT EXISTS resume_files (
      token TEXT PRIMARY KEY,
      filename TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      content BYTEA NOT NULL,
      user_key TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_resume_files_expires ON resume_files(expires_at);
  `);

  // Admin logins, kept in Postgres so they survive restarts
  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_sessions (
      token TEXT PRIMARY KEY,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL
    );
  `);
}

// ─── Web user helpers ──────────────────────────────────────────────────────

async function createWebUser(userKey, webToken, ip) {
  const result = await pool.query(
    `INSERT INTO users (phone_number, channel, web_token, signup_ip)
     VALUES ($1, 'web', $2, $3) RETURNING *`,
    [userKey, webToken, ip || null]
  );
  return result.rows[0];
}

async function getUserByWebToken(webToken) {
  if (!webToken) return null;
  const result = await pool.query('SELECT * FROM users WHERE web_token = $1', [webToken]);
  return result.rows[0] || null;
}

async function getUserByKey(userKey) {
  const result = await pool.query('SELECT * FROM users WHERE phone_number = $1', [userKey]);
  return result.rows[0] || null;
}

async function countWebSignupsFromIp(ip) {
  const result = await pool.query(
    `SELECT COUNT(*)::int AS n FROM users
     WHERE signup_ip = $1 AND created_at >= NOW() - INTERVAL '24 hours'`,
    [ip]
  );
  return result.rows[0].n;
}

async function updateUserContact(userKey, { contactPhone, email, name }) {
  await pool.query(
    `UPDATE users SET
       contact_phone = COALESCE(NULLIF($2, ''), contact_phone),
       email = COALESCE(NULLIF($3, ''), email),
       contact_name = COALESCE(NULLIF($4, ''), contact_name),
       updated_at = NOW()
     WHERE phone_number = $1`,
    [userKey, contactPhone || '', email || '', name || '']
  );
}

// Delete everything we hold for one user (privacy page promise)
async function deleteUserData(userKey) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM web_messages WHERE user_key = $1', [userKey]);
    await client.query('DELETE FROM resume_files WHERE user_key = $1', [userKey]);
    await client.query('DELETE FROM generated_resumes WHERE phone_number = $1', [userKey]);
    await client.query('DELETE FROM referral_attributions WHERE phone_number = $1', [userKey]).catch(() => {});
    // resume_requests, resume_data, messages and payments cascade from users
    await client.query('DELETE FROM users WHERE phone_number = $1', [userKey]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ─── Web chat feed helpers ─────────────────────────────────────────────────

async function addWebMessage(userKey, sender, kind, body, data) {
  const result = await pool.query(
    `INSERT INTO web_messages (user_key, sender, kind, body, data)
     VALUES ($1, $2, $3, $4, $5::jsonb) RETURNING id::int AS id, sender, kind, body, data, created_at`,
    [userKey, sender, kind || 'text', body || null, data ? JSON.stringify(data) : null]
  );
  return result.rows[0];
}

async function getWebMessages(userKey, afterId, limit) {
  // First load: the newest messages. Polling: everything after the last seen id.
  const sql = afterId > 0
    ? `SELECT id::int AS id, sender, kind, body, data, created_at FROM web_messages
       WHERE user_key = $1 AND id > $2 ORDER BY id ASC LIMIT $3`
    : `SELECT id::int AS id, sender, kind, body, data, created_at FROM (
         SELECT * FROM web_messages WHERE user_key = $1 AND id > $2
         ORDER BY id DESC LIMIT $3
       ) t ORDER BY id ASC`;
  const result = await pool.query(sql, [userKey, afterId || 0, limit || 200]);
  return result.rows;
}

// ─── Resume file storage ───────────────────────────────────────────────────

async function saveResumeFile(token, filename, mimeType, content, userKey, expiresAt) {
  await pool.query(
    `INSERT INTO resume_files (token, filename, mime_type, content, user_key, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [token, filename, mimeType, content, userKey || null, expiresAt]
  );
}

async function getResumeFile(token) {
  const result = await pool.query(
    'SELECT filename, mime_type, content FROM resume_files WHERE token = $1 AND expires_at > NOW()',
    [token]
  );
  return result.rows[0] || null;
}

// ─── Admin session storage ─────────────────────────────────────────────────

async function createAdminSession(token, ttlMs) {
  await pool.query(
    'INSERT INTO admin_sessions (token, expires_at) VALUES ($1, NOW() + ($2 || \' milliseconds\')::interval)',
    [token, String(ttlMs)]
  );
}

async function isAdminSessionValid(token) {
  if (!token) return false;
  const result = await pool.query('SELECT 1 FROM admin_sessions WHERE token = $1 AND expires_at > NOW()', [token]);
  return result.rows.length > 0;
}

async function deleteAdminSession(token) {
  await pool.query('DELETE FROM admin_sessions WHERE token = $1', [token]);
}

async function cleanupExpired() {
  const files = await pool.query('DELETE FROM resume_files WHERE expires_at <= NOW()');
  const sessions = await pool.query('DELETE FROM admin_sessions WHERE expires_at <= NOW()');
  return { files: files.rowCount, sessions: sessions.rowCount };
}

// ─── Payment (Razorpay Checkout orders) ────────────────────────────────────

async function createOrderPayment(resumeRequestId, orderId, amount, meta) {
  const result = await pool.query(
    'INSERT INTO payments (resume_request_id, razorpay_order_id, amount, meta) VALUES ($1, $2, $3, $4) RETURNING *',
    [resumeRequestId, orderId, amount, meta ? JSON.stringify(meta) : null]
  );
  return result.rows[0];
}

async function getPaymentByOrderId(orderId) {
  const result = await pool.query('SELECT * FROM payments WHERE razorpay_order_id = $1', [orderId]);
  return result.rows[0] || null;
}

async function getPaidPaymentByPaymentId(paymentId) {
  const result = await pool.query(
    "SELECT * FROM payments WHERE razorpay_payment_id = $1 AND status = 'paid'",
    [paymentId]
  );
  return result.rows[0] || null;
}

// Atomic: only the first caller flips a payment to paid (webhook and browser
// verification can arrive together). Returns the row if this call flipped it.
async function markOrderPaid(orderId, paymentId) {
  const result = await pool.query(
    `UPDATE payments SET status = 'paid', razorpay_payment_id = $2, updated_at = NOW()
     WHERE razorpay_order_id = $1 AND status <> 'paid'
     RETURNING *`,
    [orderId, paymentId]
  );
  return result.rows[0] || null;
}

// Paid users who gave an email and dropped off after paying (email follow-up)
async function getEmailFollowupCandidates(limit) {
  const result = await pool.query(
    `WITH latest_request AS (
       SELECT DISTINCT ON (user_id) user_id, id AS request_id, status
       FROM resume_requests
       ORDER BY user_id, created_at DESC
     ),
     last_user_msg AS (
       SELECT rr.user_id, MAX(m.created_at) AS last_at
       FROM messages m
       JOIN resume_requests rr ON m.resume_request_id = rr.id
       WHERE m.direction = 'incoming'
       GROUP BY rr.user_id
     )
     SELECT u.id AS user_id, u.phone_number, u.email, u.web_token, lr.request_id, lr.status,
       CASE
         WHEN lr.status IN ('awaiting_input', 'collecting_data') THEN 1
         WHEN lr.status = 'payment_pending' THEN 2
         WHEN lr.status IN ('payment_completed', 'generating') THEN 3
       END AS dropoff_stage
     FROM users u
     JOIN latest_request lr ON lr.user_id = u.id
     JOIN last_user_msg lum ON lum.user_id = u.id
     WHERE u.channel = 'web'
       AND u.email IS NOT NULL AND u.email <> ''
       AND lum.last_at >= NOW() - INTERVAL '72 hours'
       AND lum.last_at <= NOW() - INTERVAL '1 hour'
       AND lr.status IN ('awaiting_input', 'collecting_data', 'payment_pending', 'payment_completed', 'generating')
       AND (u.last_followup_sent_at IS NULL OR u.last_followup_sent_at <= NOW() - INTERVAL '24 hours')
     ORDER BY lum.last_at DESC
     LIMIT $1`,
    [limit]
  );
  return result.rows;
}

// Stage for the in-chat "welcome back" nudge (null when none applies)
async function getReturnNudgeStage(userId) {
  const result = await pool.query(
    `SELECT rr.id AS request_id, rr.status,
       (SELECT MAX(m.created_at) FROM messages m
        JOIN resume_requests r2 ON m.resume_request_id = r2.id
        WHERE r2.user_id = $1 AND m.direction = 'incoming') AS last_at,
       u.last_followup_sent_at
     FROM resume_requests rr JOIN users u ON u.id = rr.user_id
     WHERE rr.user_id = $1
     ORDER BY rr.created_at DESC LIMIT 1`,
    [userId]
  );
  const r = result.rows[0];
  if (!r || !r.last_at) return null;
  const idleMs = Date.now() - new Date(r.last_at).getTime();
  if (idleMs < 60 * 60 * 1000) return null;
  if (r.last_followup_sent_at && Date.now() - new Date(r.last_followup_sent_at).getTime() < 24 * 60 * 60 * 1000) return null;
  let stage = null;
  if (['awaiting_input', 'collecting_data'].includes(r.status)) stage = 1;
  else if (r.status === 'payment_pending') stage = 2;
  else if (['payment_completed', 'generating'].includes(r.status)) stage = 3;
  return stage ? { stage, request_id: r.request_id } : null;
}

// ─── User helpers ──────────────────────────────────────────────────────────

async function findOrCreateUser(phoneNumber) {
  const result = await pool.query(
    `INSERT INTO users (phone_number) VALUES ($1)
     ON CONFLICT (phone_number) DO UPDATE SET updated_at = NOW()
     RETURNING *`,
    [phoneNumber]
  );
  return result.rows[0];
}

async function resetDailyLimitsIfNeeded(userId) {
  await pool.query(
    `UPDATE users SET daily_messages = 0, daily_resumes = 0, last_active_date = CURRENT_DATE, updated_at = NOW()
     WHERE id = $1 AND last_active_date < CURRENT_DATE`,
    [userId]
  );
}

async function incrementMessageCount(userId) {
  await pool.query(
    'UPDATE users SET daily_messages = daily_messages + 1, updated_at = NOW() WHERE id = $1',
    [userId]
  );
}

async function incrementResumeCount(userId) {
  await pool.query(
    'UPDATE users SET daily_resumes = daily_resumes + 1, updated_at = NOW() WHERE id = $1',
    [userId]
  );
}

async function getUserLimits(userId) {
  const result = await pool.query(
    'SELECT daily_messages, daily_resumes FROM users WHERE id = $1',
    [userId]
  );
  return result.rows[0] || { daily_messages: 0, daily_resumes: 0 };
}

// ─── Resume request helpers ────────────────────────────────────────────────

async function getActiveResumeRequest(userId) {
  const result = await pool.query(
    `SELECT * FROM resume_requests
     WHERE user_id = $1 AND status NOT IN ('completed', 'resume_generated', 'abandoned', 'terminated')
     ORDER BY created_at DESC LIMIT 1`,
    [userId]
  );
  return result.rows[0] || null;
}

async function createResumeRequest(userId, flow) {
  await pool.query(
    `UPDATE resume_requests SET status = 'abandoned', updated_at = NOW()
     WHERE user_id = $1 AND status NOT IN ('completed', 'resume_generated', 'abandoned', 'terminated')`,
    [userId]
  );
  const result = await pool.query(
    'INSERT INTO resume_requests (user_id, flow) VALUES ($1, $2) RETURNING *',
    [userId, flow || null]
  );
  return result.rows[0];
}

async function updateResumeRequestStatus(requestId, status) {
  await pool.query(
    'UPDATE resume_requests SET status = $1, updated_at = NOW() WHERE id = $2',
    [status, requestId]
  );
}

async function updateResumeRequestFlow(requestId, flow) {
  await pool.query(
    'UPDATE resume_requests SET flow = $1, updated_at = NOW() WHERE id = $2',
    [flow, requestId]
  );
}

// ─── Resume data helpers ───────────────────────────────────────────────────

async function getResumeData(resumeRequestId) {
  const result = await pool.query(
    'SELECT * FROM resume_data WHERE resume_request_id = $1',
    [resumeRequestId]
  );
  return result.rows[0] || null;
}

async function saveResumeData(resumeRequestId, data) {
  await pool.query(
    `INSERT INTO resume_data (resume_request_id, name, headline, email, phone, location, summary, target_role, experience, education, skills, projects, leadership, certifications, achievements, tools, hobbies, languages)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
     ON CONFLICT (resume_request_id)
     DO UPDATE SET
       name = COALESCE(NULLIF($2, ''), resume_data.name),
       headline = COALESCE(NULLIF($3, ''), resume_data.headline),
       email = COALESCE(NULLIF($4, ''), resume_data.email),
       phone = COALESCE(NULLIF($5, ''), resume_data.phone),
       location = COALESCE(NULLIF($6, ''), resume_data.location),
       summary = COALESCE(NULLIF($7, ''), resume_data.summary),
       target_role = COALESCE(NULLIF($8, ''), resume_data.target_role),
       experience = CASE WHEN $9::jsonb = '[]'::jsonb THEN resume_data.experience ELSE $9::jsonb END,
       education = CASE WHEN $10::jsonb = '[]'::jsonb THEN resume_data.education ELSE $10::jsonb END,
       skills = CASE WHEN $11::jsonb = '[]'::jsonb THEN resume_data.skills ELSE $11::jsonb END,
       projects = CASE WHEN $12::jsonb = '[]'::jsonb THEN resume_data.projects ELSE $12::jsonb END,
       leadership = CASE WHEN $13::jsonb = '[]'::jsonb THEN resume_data.leadership ELSE $13::jsonb END,
       certifications = CASE WHEN $14::jsonb = '[]'::jsonb THEN resume_data.certifications ELSE $14::jsonb END,
       achievements = CASE WHEN $15::jsonb = '[]'::jsonb THEN resume_data.achievements ELSE $15::jsonb END,
       tools = CASE WHEN $16::jsonb = '[]'::jsonb THEN resume_data.tools ELSE $16::jsonb END,
       hobbies = CASE WHEN $17::jsonb = '[]'::jsonb THEN resume_data.hobbies ELSE $17::jsonb END,
       languages = CASE WHEN $18::jsonb = '[]'::jsonb THEN resume_data.languages ELSE $18::jsonb END,
       updated_at = NOW()`,
    [
      resumeRequestId,
      data.name || '',
      data.headline || '',
      data.email || '',
      data.phone || '',
      data.location || '',
      data.summary || '',
      data.target_role || '',
      JSON.stringify(data.experience || []),
      JSON.stringify(data.education || []),
      JSON.stringify(data.skills || []),
      JSON.stringify(data.projects || []),
      JSON.stringify(data.leadership || []),
      JSON.stringify(data.certifications || []),
      JSON.stringify(data.achievements || []),
      JSON.stringify(data.tools || []),
      JSON.stringify(data.hobbies || []),
      JSON.stringify(data.languages || []),
    ]
  );
}

// ─── Message helpers ───────────────────────────────────────────────────────

async function addMessage(resumeRequestId, direction, text, messageType) {
  await pool.query(
    'INSERT INTO messages (resume_request_id, direction, message_type, message_text) VALUES ($1, $2, $3, $4)',
    [resumeRequestId, direction, messageType || 'conversation', text]
  );
}

async function tagLastIncomingMessage(phoneNumber, messageType) {
  await pool.query(
    `UPDATE messages SET message_type = $1
     WHERE id = (
       SELECT m.id FROM messages m
       JOIN resume_requests rr ON m.resume_request_id = rr.id
       JOIN users u ON rr.user_id = u.id
       WHERE u.phone_number = $2 AND m.direction = 'incoming'
       ORDER BY m.created_at DESC LIMIT 1
     )`,
    [messageType, phoneNumber]
  );
}

async function getConversationMessages(resumeRequestId) {
  const result = await pool.query(
    `SELECT direction, message_text FROM messages
     WHERE resume_request_id = $1 AND message_type = 'conversation'
     ORDER BY created_at ASC`,
    [resumeRequestId]
  );
  return result.rows.map(r => ({
    role: r.direction === 'incoming' ? 'user' : 'assistant',
    content: r.message_text,
  }));
}

// ─── Payment helpers ──────────────────────────────────────────────────────

async function createPayment(resumeRequestId, razorpayLinkId, amount) {
  const result = await pool.query(
    'INSERT INTO payments (resume_request_id, razorpay_link_id, amount) VALUES ($1, $2, $3) RETURNING *',
    [resumeRequestId, razorpayLinkId, amount]
  );
  return result.rows[0];
}

async function updatePaymentByLinkId(linkId, paymentId, status) {
  await pool.query(
    'UPDATE payments SET razorpay_payment_id = $1, status = $2, updated_at = NOW() WHERE razorpay_link_id = $3',
    [paymentId, status, linkId]
  );
}

async function getPaymentByResumeRequest(resumeRequestId) {
  const result = await pool.query(
    'SELECT * FROM payments WHERE resume_request_id = $1 ORDER BY created_at DESC LIMIT 1',
    [resumeRequestId]
  );
  return result.rows[0] || null;
}

// ─── Resume URL helpers ──────────────────────────────────────────────────

async function saveResumeUrls(resumeRequestId, pdfUrl, docxUrl) {
  await pool.query(
    'UPDATE resume_requests SET pdf_url = $1, docx_url = $2, updated_at = NOW() WHERE id = $3',
    [pdfUrl, docxUrl, resumeRequestId]
  );
}

// ─── Resume file summary helpers ─────────────────────────────────────────

async function saveResumeSummary(resumeRequestId, summary) {
  await pool.query(
    `UPDATE resume_requests
     SET resume_file_summary = CASE
       WHEN resume_file_summary IS NOT NULL AND resume_file_summary != ''
       THEN resume_file_summary || E'\n\n---\n\n' || $1
       ELSE $1
     END, updated_at = NOW()
     WHERE id = $2`,
    [summary, resumeRequestId]
  );
}

async function getResumeSummary(resumeRequestId) {
  const result = await pool.query(
    'SELECT resume_file_summary FROM resume_requests WHERE id = $1',
    [resumeRequestId]
  );
  return result.rows[0]?.resume_file_summary || '';
}

// ─── Resume file full text helpers ───────────────────────────────────────

async function saveResumeFullText(resumeRequestId, fullText) {
  await pool.query(
    `UPDATE resume_requests
     SET resume_file_full_text = CASE
       WHEN resume_file_full_text IS NOT NULL AND resume_file_full_text != ''
       THEN resume_file_full_text || E'\n\n---\n\n' || $1
       ELSE $1
     END, updated_at = NOW()
     WHERE id = $2`,
    [fullText, resumeRequestId]
  );
}

async function getResumeFullText(resumeRequestId) {
  const result = await pool.query(
    'SELECT resume_file_full_text FROM resume_requests WHERE id = $1',
    [resumeRequestId]
  );
  return result.rows[0]?.resume_file_full_text || '';
}

// ─── Generated resumes helpers ────────────────────────────────────────────

async function createGeneratedResume({ conversationId, phoneNumber, resumeContent, pdfUrl, docxUrl, triggerSource }) {
  const result = await pool.query(
    `INSERT INTO generated_resumes
       (conversation_id, phone_number, resume_content, pdf_url, docx_url, trigger_source)
     VALUES ($1, $2, $3::jsonb, $4, $5, $6)
     RETURNING *`,
    [
      conversationId,
      phoneNumber,
      resumeContent ? JSON.stringify(resumeContent) : null,
      pdfUrl || null,
      docxUrl || null,
      triggerSource,
    ]
  );
  return result.rows[0];
}

async function getGeneratedResumeById(id) {
  const result = await pool.query(
    'SELECT * FROM generated_resumes WHERE id = $1',
    [id]
  );
  return result.rows[0] || null;
}

async function getGeneratedResumesByPhone(phoneNumber) {
  const result = await pool.query(
    `SELECT id, conversation_id, phone_number, pdf_url, docx_url,
            trigger_source, created_at, expires_at,
            (expires_at <= NOW()) AS expired
     FROM generated_resumes
     WHERE phone_number = $1
     ORDER BY created_at DESC`,
    [phoneNumber]
  );
  return result.rows;
}

// ─── Drop-off follow-up helpers ───────────────────────────────────────────

// Atomic claim: only one process can mark a user as followed-up per 24h
async function markFollowupSent(userId) {
  const result = await pool.query(
    `UPDATE users
     SET last_followup_sent_at = NOW(), updated_at = NOW()
     WHERE id = $1
       AND (last_followup_sent_at IS NULL OR last_followup_sent_at <= NOW() - INTERVAL '24 hours')
     RETURNING id`,
    [userId]
  );
  return result.rowCount > 0;
}

module.exports = {
  pool,
  createWebUser,
  getUserByWebToken,
  getUserByKey,
  countWebSignupsFromIp,
  updateUserContact,
  deleteUserData,
  addWebMessage,
  getWebMessages,
  saveResumeFile,
  getResumeFile,
  createAdminSession,
  isAdminSessionValid,
  deleteAdminSession,
  cleanupExpired,
  createOrderPayment,
  getPaymentByOrderId,
  getPaidPaymentByPaymentId,
  markOrderPaid,
  getEmailFollowupCandidates,
  getReturnNudgeStage,
  initDb,
  findOrCreateUser,
  resetDailyLimitsIfNeeded,
  incrementMessageCount,
  incrementResumeCount,
  getUserLimits,
  getActiveResumeRequest,
  createResumeRequest,
  updateResumeRequestStatus,
  updateResumeRequestFlow,
  getResumeData,
  saveResumeData,
  addMessage,
  tagLastIncomingMessage,
  getConversationMessages,
  createPayment,
  updatePaymentByLinkId,
  getPaymentByResumeRequest,
  saveResumeUrls,
  saveResumeSummary,
  getResumeSummary,
  saveResumeFullText,
  getResumeFullText,
  createGeneratedResume,
  getGeneratedResumeById,
  getGeneratedResumesByPhone,
  markFollowupSent,
};
