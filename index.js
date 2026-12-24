// ============================================================
// VERSION 2026-12-24-FIX-V6
// Verify deployment: GET /api/__version
// Changes in this version:
//   - Facebook-like offline grace period (5 min instead of 45 sec)
//   - Paystack M-Pesa STK Push endpoints (testable directly)
//   - Fixed missing addPermanentOnlineUsers() definition
// ============================================================

const express = require('express');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');
const multer = require('multer');
const path = require('path');
const axios = require('axios');
const fs = require('fs-extra');
const http = require('http');
const crypto = require('crypto');

const isVercel = !!process.env.VERCEL;
const isRender = process.env.RENDER === 'true';
const renderExternalUrl = process.env.RENDER_EXTERNAL_URL;

const SUPABASE_URL = 'https://rqissetffrnkfzfgsngm.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InJxaXNzZXRmZnJua2Z6ZmdzbmdtIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NTkxNzU2NzIsImV4cCI6MjA3NDc1MTY3Mn0.6tCuI4yhn3EXlua9na4kkgMqX6PL00GxjEuY0QG2bTg';
const SUPABASE_SERVICE_ROLE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InJxaXNzZXRmZnJua2Z6ZmdzbmdtIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImlhdCI6MTc1OTE3NTY3MiwiZXhwIjoyMDc0NzUxNjcyfQ.9ls5BhhbkXNsYUvQZUPb9cmPm5P85qczaxMkz0qX3E4';

// ===== PAYSTACK PAYMENTS (M-PESA) =====
const PAYSTACK_SECRET_KEY = 'sk_live_e830f89e156cbaca03a6219cf6485b261cc7c76b';
const PAYSTACK_PUBLIC_KEY = 'pk_live_86336f1fa39120d1edef1e3df0baca3224b14f3b';
const PAYSTACK_WEBHOOK_SECRET = 'whsec_6c0464f0364fa7edbbe02cd2e8a33decf3e90659b46ae81f72f0a42652d032ca';
const PAYSTACK_BASE_URL = 'https://api.paystack.co';
// Default M-Pesa phone — used when the caller doesn't provide their own number.
// Your number, raw format — auto-normalized to +254757464694.
const DEFAULT_MPESA_PHONE = '757464694';
const paystackTransactions = new Map();

// Normalizes a Kenyan phone into +254XXXXXXXXX (Paystack's required format).
// Accepts: 0757464694, 757464694, 254757464694, +254757464694
function formatKenyanPhone(phone) {
  if (!phone) return null;
  const digits = String(phone).replace(/\D/g, '');
  if (digits.startsWith('254') && digits.length === 12) return '+' + digits;
  if (digits.startsWith('0') && digits.length === 10) return '+254' + digits.substring(1);
  if (digits.length === 9) return '+254' + digits;
  return '+' + digits;
}

// KES -> Paystack's smallest unit (cents). KES 1 = 100 cents.
function kesToCents(amountKES) { return Math.round(Number(amountKES) * 100); }
// ===== END PAYSTACK CONFIG =====

let config = { prefix: "!", autoUptime: { enable: false } };
try { const loaded = require('./config.json'); config = { ...config, ...loaded }; } catch (e) {}

const app = express();
const server = http.createServer(app);
const port = process.env.PORT || 3000;

const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false } });
const supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false } });

async function broadcastMessage(topic, event, payload, isPrivate = false) {
  try {
    await axios.post(`${SUPABASE_URL}/realtime/v1/api/broadcast`, {
      messages: [{ topic, event, payload, private: isPrivate }]
    }, { headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_ANON_KEY, 'Authorization': `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` }, timeout: 5000 });
  } catch (nativeError) {
    try {
      await axios.post(`${SUPABASE_URL}/rest/v1/rpc/broadcast`, { topic, event, payload, private: isPrivate },
        { headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_ROLE_KEY, 'Authorization': `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` }, timeout: 5000 });
    } catch (error) { console.error('Broadcast fallback error:', error.message); }
  }
}

// 🔥 FACEBOOK-LIKE GRACE PERIOD
// A user stays "online" for 5 minutes after their last heartbeat.
// If they close the tab / lose connection without calling /presence/leave,
// other users still see them as online for up to 5 min, then the status
// flips to "Last seen X ago" (via the frontend's last-seen text).
// (Was 45 seconds — much too aggressive. Matches Facebook behavior.)
const onlineStatusTimeout = 5 * 60 * 1000;
const PERMANENT_ONLINE_USERS = ['AI', 'Bot'];

async function getGlobalOnlineUsers() {
  const onlineList = [...PERMANENT_ONLINE_USERS];
  try {
    const threshold = new Date(Date.now() - onlineStatusTimeout).toISOString();
    const { data, error } = await supabaseAdmin
      .from('user_profiles')
      .select('username')
      .gte('last_active', threshold);
    if (!error && data) {
      data.forEach(p => {
        if (p.username && !onlineList.includes(p.username)) onlineList.push(p.username);
      });
    }
  } catch (err) { console.error('[ONLINE] error:', err.message); }
  return Array.from(new Set(onlineList));
}

async function trackUserOnline(username) {
  if (!username) return;
  const requestName = String(username).trim();
  if (!requestName) return;

  try {
    const now = new Date().toISOString();
    const { data: user, error: userErr } = await supabaseAdmin
      .from('users').select('id, username').ilike('username', requestName).limit(1).single();

    if (!userErr && user) {
      const exactUsername = user.username;
      const { data: updated, error: updateErr } = await supabaseAdmin
        .from('user_profiles')
        .update({ status: 'online', last_active: now })
        .eq('username', exactUsername)
        .select('id');

      if (updateErr) {
        console.error('[HEARTBEAT] Update error:', updateErr.message);
      } else if (!updated || updated.length === 0) {
        await supabaseAdmin.from('user_profiles').insert({
          user_id: user.id, username: exactUsername, display_name: exactUsername,
          status: 'online', last_active: now
        }).catch(() => {});
      }
    }
  } catch (err) { console.error('[HEARTBEAT] Exception:', err.message); }

  const onlineUsersArray = await getGlobalOnlineUsers();
  await broadcastMessage('chat:global', 'user_status_change', { username: requestName, status: 'online', onlineUsers: onlineUsersArray });
}

// 🔥 FIX: This function was called at the bottom of the file but never defined
// in the previous version — causing a ReferenceError on startup. Added now.
// Ensures the AI + Bot user_profiles exist in the DB with a fresh last_active
// so they always appear online in the Online Users panel.
async function addPermanentOnlineUsers() {
  try {
    const now = new Date().toISOString();
    for (const botName of PERMANENT_ONLINE_USERS) {
      // Ensure the bot exists in `users` table
      const { data: existingUser } = await supabaseAdmin
        .from('users').select('id').eq('username', botName).limit(1);
      let userId;
      if (!existingUser || existingUser.length === 0) {
        const { data: newUser } = await supabaseAdmin
          .from('users').insert([{
            username: botName,
            password_hash: crypto.createHash('sha256').update(botName + JWT_SECRET).digest('hex'),
            auth_provider: 'local',
            created_at: now, last_login: now, is_active: true,
            avatar_url: `https://i.pravatar.cc/150?u=${botName}`,
            banned: false
          }]).select();
        userId = newUser && newUser[0] && newUser[0].id;
      } else {
        userId = existingUser[0].id;
      }
      if (!userId) continue;

      // Upsert the bot's user_profiles row with fresh last_active
      const { data: existingProfile } = await supabaseAdmin
        .from('user_profiles').select('id').eq('username', botName).limit(1);
      if (!existingProfile || existingProfile.length === 0) {
        await supabaseAdmin.from('user_profiles').insert([{
          user_id: userId,
          username: botName,
          display_name: botName,
          avatar_url: `https://i.pravatar.cc/150?u=${botName}`,
          status: 'online',
          last_active: now
        }]);
      } else {
        await supabaseAdmin.from('user_profiles')
          .update({ status: 'online', last_active: now })
          .eq('username', botName);
      }
    }
  } catch (err) {
    console.error('[BOTS] addPermanentOnlineUsers error:', err.message);
  }
}

global.GoatBot = { config };
global.utils = { log: { info: (...a) => console.log("[INFO]", ...a), err: (...a) => console.error("[ERROR]", ...a) }, getText: () => "OK" };

const storage = multer.memoryStorage();
const upload = multer({ storage, limits: { fileSize: 5 * 1024 * 1024, files: 1 }, fileFilter: (req, file, cb) => { const filetypes = /jpeg|jpg|png|gif|webp/; const mimetype = filetypes.test(file.mimetype); const extname = filetypes.test(path.extname(file.originalname).toLowerCase()); if (mimetype && extname) return cb(null, true); cb(new Error('Only image files are allowed')); } });

const oauthConfig = {
  google: { clientId: process.env.GOOGLE_CLIENT_ID || '393147848939-mmhpn1k0djeckfsk40r7ofhqj8fnh1d6.apps.googleusercontent.com', clientSecret: process.env.GOOGLE_CLIENT_SECRET || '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', redirectUri: process.env.GOOGLE_REDIRECT_URI || (isRender ? `${renderExternalUrl}/api/auth/google/callback` : `http://localhost:${port}/api/auth/google/callback`), authUrl: 'https://accounts.google.com/o/oauth2/v2/auth', tokenUrl: 'https://oauth2.googleapis.com/token', userInfoUrl: 'https://www.googleapis.com/oauth2/v2/userinfo' },
  facebook: { clientId: process.env.FACEBOOK_APP_ID || '', clientSecret: process.env.FACEBOOK_APP_SECRET || '', redirectUri: process.env.FACEBOOK_REDIRECT_URI || (isRender ? `${renderExternalUrl}/api/auth/facebook/callback` : `http://localhost:${port}/api/auth/facebook/callback`), authUrl: 'https://www.facebook.com/v12.0/dialog/oauth', tokenUrl: 'https://graph.facebook.com/v12.0/oauth/access_token', userInfoUrl: 'https://graph.facebook.com/v12.0/me' }
};

const JWT_SECRET = process.env.JWT_SECRET || 'your-super-secret-jwt-key-change-this-in-production';

// ===== MIDDLEWARE =====
app.use(cors({ origin: '*', methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'], allowedHeaders: ['Content-Type', 'Authorization', 'Accept'], credentials: false, maxAge: 86400 }));

// 🔥 Capture the raw request body so the Paystack webhook can verify the HMAC
// signature (Paystack signs the exact bytes sent, not the parsed JSON).
// This runs BEFORE express.json() parses the JSON, and stores the Buffer
// on `req.rawBody` for any route that needs it (currently only the webhook).
app.use(express.json({
  limit: '1mb',
  verify: (req, res, buf) => { req.rawBody = buf; }
}));

app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use((req, res, next) => { if (req.method === 'GET') { res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate'); res.setHeader('Pragma', 'no-cache'); res.setHeader('Expires', '0'); } next(); });
app.use(express.static('public'));

// ===== VERSION ENDPOINT (VERY EARLY — CANNOT BE SHADOWED) =====
app.get('/api/__version', (req, res) => {
  let routes = [];
  try {
    app._router.stack.forEach(layer => {
      if (layer.route) {
        const methods = Object.keys(layer.route.methods).join(',').toUpperCase();
        routes.push(`${methods} ${layer.route.path}`);
      }
    });
  } catch (e) {}
  res.json({
    __version: "2026-12-24-FIX-V6",
    deployed_at: new Date().toISOString(),
    total_routes: routes.length,
    has_debug_online: routes.some(r => r.includes('/api/debug/online')),
    has_presence_online: routes.some(r => r.includes('/api/presence/online')),
    has_last_seen: routes.some(r => r.includes('/api/user/last-seen')),
    has_heartbeat: routes.some(r => r.includes('/api/presence/heartbeat')),
    has_paystack_mpesa: routes.some(r => r.includes('/api/paystack/mpesa')),
    has_paystack_webhook: routes.some(r => r.includes('/api/paystack/webhook')),
    presence_timeout_ms: onlineStatusTimeout,
    presence_timeout_minutes: Math.round(onlineStatusTimeout / 60000),
    sample_routes: routes.slice(0, 40)
  });
});

app.get('/api/auth-test', (req, res) => res.json({ message: "OK", __version: "2026-12-24-FIX-V6", timestamp: new Date().toISOString() }));

// ===== DEBUG ONLINE ENDPOINT =====
app.get('/api/debug/online/:username', async (req, res) => {
  try {
    const { username } = req.params;
    const { data: profiles } = await supabaseAdmin.from('user_profiles').select('username, last_active, status').ilike('username', username).limit(1);
    const p = profiles && profiles[0];
    const now = Date.now();
    const lastActive = p?.last_active;
    const ageMs = lastActive ? (now - new Date(lastActive).getTime()) : null;
    res.json({
      username, found: !!p, db_username: p?.username, db_status_column: p?.status,
      last_active: lastActive, age_ms: ageMs, age_seconds: ageMs !== null ? Math.round(ageMs / 1000) : null,
      timeout_ms: onlineStatusTimeout,
      timeout_minutes: Math.round(onlineStatusTimeout / 60000),
      computed_status: (ageMs !== null && ageMs < onlineStatusTimeout) ? 'online' : 'offline',
      current_time: new Date(now).toISOString()
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ============================================================
// ===== PAYSTACK PAYMENTS — M-PESA STK PUSH =====
// ============================================================

/**
 * POST /api/paystack/mpesa    ← MAIN TESTABLE ENDPOINT
 *
 * Triggers an M-Pesa STK Push to the customer's phone.
 * The customer receives a PIN prompt — they enter their M-Pesa PIN to pay.
 *
 * Body (all fields optional — defaults kick in for easy testing):
 *   email  : defaults to "test_<timestamp>@example.com"
 *   amount : in KES (NOT cents). Defaults to 1. E.g. 500 = KES 500
 *   phone  : customer's Kenyan number. Defaults to +254757464694
 *   username: optional, attached to metadata
 *
 * ── TEST FROM CURL ──
 *   curl -X POST https://your-domain.com/api/paystack/mpesa \
 *     -H "Content-Type: application/json" \
 *     -d '{}'
 *
 *   → Sends KES 1 STK push to +254757464694. Check your phone!
 *
 * ── TEST WITH CUSTOM AMOUNT ──
 *   curl -X POST https://your-domain.com/api/paystack/mpesa \
 *     -H "Content-Type: application/json" \
 *     -d '{"amount": 50}'
 *
 * ── TEST FROM BROWSER (open this URL) ──
 *   https://your-domain.com/api/paystack/mpesa-test?amount=1
 *   (See the /api/paystack/mpesa-test GET endpoint below.)
 *
 * Response:
 *   { success, reference, status, display_text, phone, amountKES }
 *
 * The `reference` is what you poll via GET /api/paystack/transaction/:reference
 * or verify via GET /api/paystack/verify/:reference once the customer approves.
 */
app.post('/api/paystack/mpesa', async (req, res) => {
  try {
    const body = req.body || {};
    const email = body.email || `test_${Date.now()}@example.com`;
    const amountKES = Number(body.amount != null ? body.amount : 1);
    const rawPhone = body.phone || DEFAULT_MPESA_PHONE;
    const username = body.username || null;

    if (!Number.isFinite(amountKES) || amountKES < 1) {
      return res.status(400).json({ success: false, error: 'Amount must be a positive number in KES (minimum 1)' });
    }

    const formattedPhone = formatKenyanPhone(rawPhone);
    if (!formattedPhone || !/^\+254\d{9}$/.test(formattedPhone)) {
      return res.status(400).json({ success: false, error: 'Invalid Kenyan phone. Use 07XXXXXXXX, 01XXXXXXXX, 757464694, or +254XXXXXXXXX' });
    }

    const amountInCents = kesToCents(amountKES);
    const reference = `MPESA-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

    const payload = {
      email,
      amount: amountInCents,
      currency: 'KES',
      reference,
      mobile_money: {
        phone: formattedPhone,
        provider: 'mpesa'
      },
      metadata: {
        username,
        payment_method: 'mpesa',
        source: 'api/paystack/mpesa'
      }
    };

    console.log(`[M-PESA] Sending STK Push: phone=${formattedPhone} amount=KES ${amountKES} ref=${reference}`);

    const paystackRes = await axios.post(`${PAYSTACK_BASE_URL}/charge`, payload, {
      headers: {
        Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
        'Content-Type': 'application/json'
      },
      timeout: 15000
    });

    const data = paystackRes.data.data;

    paystackTransactions.set(data.reference || reference, {
      reference: data.reference || reference,
      email,
      amount: amountInCents,
      amountKES,
      currency: 'KES',
      phone: formattedPhone,
      username,
      channel: 'mobile_money',
      provider: 'mpesa',
      status: data.status || 'pending',
      display_text: data.display_text,
      createdAt: new Date().toISOString()
    });

    console.log(`[M-PESA] STK Push initiated: ref=${data.reference || reference} status=${data.status}`);

    res.json({
      success: true,
      reference: data.reference || reference,
      status: data.status,
      display_text: data.display_text || 'Check your phone and enter your M-Pesa PIN',
      message: 'STK Push sent. Enter your M-Pesa PIN on your phone to complete payment.',
      phone: formattedPhone,
      amountKES,
      amountCents: amountInCents,
      __hint: 'Poll GET /api/paystack/transaction/<reference> to check status, or wait for webhook to flip it to success'
    });
  } catch (error) {
    console.error('[M-PESA] STK Push error:', error.response?.data || error.message);
    const message = error.response?.data?.message || error.message || 'Failed to initiate M-Pesa payment';
    res.status(500).json({
      success: false,
      error: message,
      paystack_response: error.response?.data || null
    });
  }
});

/**
 * GET /api/paystack/mpesa-test?amount=1&phone=757464694&email=test@x.com
 *
 * Browser-friendly test endpoint. Triggers a real STK Push to your default
 * phone number (or `phone` query param). Same logic as the POST endpoint —
 * just accepts query params so you can test from a browser address bar.
 *
 * ⚠️ LIVE MODE: This triggers a REAL M-Pesa prompt to a REAL phone.
 *     If you're not ready to pay, use Paystack test keys instead.
 */
app.get('/api/paystack/mpesa-test', async (req, res) => {
  try {
    const email = req.query.email || `test_${Date.now()}@example.com`;
    const amountKES = Number(req.query.amount != null ? req.query.amount : 1);
    const rawPhone = req.query.phone || DEFAULT_MPESA_PHONE;

    if (!Number.isFinite(amountKES) || amountKES < 1) {
      return res.status(400).json({ success: false, error: 'amount query param must be a positive number (KES)' });
    }

    const formattedPhone = formatKenyanPhone(rawPhone);
    if (!formattedPhone || !/^\+254\d{9}$/.test(formattedPhone)) {
      return res.status(400).json({ success: false, error: 'Invalid phone number' });
    }

    const amountInCents = kesToCents(amountKES);
    const reference = `MPESA-TEST-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

    const payload = {
      email,
      amount: amountInCents,
      currency: 'KES',
      reference,
      mobile_money: { phone: formattedPhone, provider: 'mpesa' },
      metadata: { payment_method: 'mpesa', source: 'GET /api/paystack/mpesa-test' }
    };

    console.log(`[M-PESA-TEST] Triggering STK Push: phone=${formattedPhone} amount=KES ${amountKES}`);

    const paystackRes = await axios.post(`${PAYSTACK_BASE_URL}/charge`, payload, {
      headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`, 'Content-Type': 'application/json' },
      timeout: 15000
    });

    const data = paystackRes.data.data;

    paystackTransactions.set(data.reference || reference, {
      reference: data.reference || reference,
      email, amount: amountInCents, amountKES, currency: 'KES',
      phone: formattedPhone, channel: 'mobile_money', provider: 'mpesa',
      status: data.status || 'pending',
      createdAt: new Date().toISOString()
    });

    res.json({
      success: true,
      __message: 'STK Push sent. Check your phone and enter your M-Pesa PIN.',
      reference: data.reference || reference,
      status: data.status,
      display_text: data.display_text,
      phone: formattedPhone,
      amountKES,
      verify_url: `/api/paystack/transaction/${data.reference || reference}`,
      webhook_url: `/api/paystack/webhook`
    });
  } catch (error) {
    console.error('[M-PESA-TEST] error:', error.response?.data || error.message);
    res.status(500).json({
      success: false,
      error: error.response?.data?.message || error.message,
      paystack_response: error.response?.data || null
    });
  }
});

/**
 * POST /api/paystack/initialize
 * Hosted checkout — redirects the customer to Paystack's payment page
 * where they can pick card OR M-Pesa.
 *
 * Body: { email, amount (KES), username?, metadata?, channels? }
 */
app.post('/api/paystack/initialize', async (req, res) => {
  try {
    const { email, amount, username, metadata, currency, channels } = req.body || {};

    if (!email || !amount) {
      return res.status(400).json({ success: false, error: 'Email and amount (in KES) are required' });
    }

    const amountKES = Number(amount);
    if (!Number.isFinite(amountKES) || amountKES < 1) {
      return res.status(400).json({ success: false, error: 'Amount must be at least 1 KES' });
    }

    const amountInCents = kesToCents(amountKES);
    const reference = `MM-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

    const payload = {
      email,
      amount: amountInCents,
      currency: currency || 'KES',
      reference,
      callback_url: process.env.PAYSTACK_CALLBACK_URL || undefined,
      channels: Array.isArray(channels) && channels.length ? channels : ['card', 'mobile_money'],
      metadata: metadata || { username: username || null }
    };
    Object.keys(payload).forEach(k => payload[k] === undefined && delete payload[k]);

    const paystackResponse = await axios.post(`${PAYSTACK_BASE_URL}/transaction/initialize`, payload, {
      headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`, 'Content-Type': 'application/json' },
      timeout: 15000
    });

    const { authorization_url, access_code, reference: returnedRef } = paystackResponse.data.data;

    paystackTransactions.set(returnedRef, {
      reference: returnedRef, email,
      amount: amountInCents, amountKES,
      currency: currency || 'KES',
      username: username || null,
      channel: 'hosted_checkout',
      status: 'pending',
      createdAt: new Date().toISOString()
    });

    res.json({ success: true, authorization_url, access_code, reference: returnedRef, amountKES });
  } catch (error) {
    console.error('Paystack initialize error:', error.response?.data || error.message);
    res.status(500).json({ success: false, error: error.response?.data?.message || error.message || 'Failed to initialize payment' });
  }
});

/**
 * GET /api/paystack/verify/:reference
 * Verifies a transaction directly with Paystack (fallback for webhook).
 */
app.get('/api/paystack/verify/:reference', async (req, res) => {
  try {
    const { reference } = req.params;
    if (!reference) return res.status(400).json({ success: false, error: 'Reference is required' });

    const paystackResponse = await axios.get(`${PAYSTACK_BASE_URL}/transaction/verify/${encodeURIComponent(reference)}`, {
      headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}` },
      timeout: 15000
    });

    const data = paystackResponse.data.data;
    const isSuccess = data.status === 'success';

    const stored = paystackTransactions.get(reference);
    let amountMatches = true;
    if (stored && Number(stored.amount) !== Number(data.amount)) {
      amountMatches = false;
      console.warn(`⚠️ Amount mismatch for ${reference}`);
    }

    if (isSuccess && amountMatches && stored) {
      stored.status = 'success';
      stored.verifiedAt = new Date().toISOString();
    }

    res.json({
      success: true,
      status: data.status,
      reference: data.reference,
      amount: data.amount,
      amountKES: data.amount / 100,
      currency: data.currency,
      paid_at: data.paid_at,
      channel: data.channel,
      customer: data.customer,
      metadata: data.metadata,
      isSuccess,
      amountMatches
    });
  } catch (error) {
    console.error('Paystack verify error:', error.response?.data || error.message);
    res.status(500).json({ success: false, error: error.response?.data?.message || error.message || 'Verification failed' });
  }
});

/**
 * GET /api/paystack/transaction/:reference
 * Returns the locally-stored transaction record (updated by webhook).
 * Poll this after STK Push to check the outcome.
 */
app.get('/api/paystack/transaction/:reference', (req, res) => {
  const stored = paystackTransactions.get(req.params.reference);
  if (!stored) return res.status(404).json({ success: false, error: 'Transaction not found' });
  res.json({ success: true, transaction: stored });
});

/**
 * GET /api/paystack/transactions
 * Lists all in-memory transactions (debug helper — restart clears this).
 */
app.get('/api/paystack/transactions', (req, res) => {
  res.json({
    success: true,
    count: paystackTransactions.size,
    transactions: Array.from(paystackTransactions.values()).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 50)
  });
});

/**
 * POST /api/paystack/webhook
 * Paystack sends events here. Configure this URL in Paystack Dashboard:
 *   Settings → API Keys & Webhooks → Webhook URL → https://your-domain.com/api/paystack/webhook
 *
 * Signature verification: HMAC-SHA512 of the RAW body using your secret key,
 * compared in constant time against the `x-paystack-signature` header.
 */
app.post('/api/paystack/webhook', async (req, res) => {
  try {
    const signature = req.headers['x-paystack-signature'];
    if (!signature) {
      console.warn('⚠️ Paystack webhook received without signature header');
      return res.status(401).send('Missing signature');
    }

    const rawBody = req.rawBody || Buffer.from(JSON.stringify(req.body));
    const expected = crypto.createHmac('sha512', PAYSTACK_SECRET_KEY).update(rawBody).digest('hex');

    const sigBuf = Buffer.from(signature);
    const expBuf = Buffer.from(expected);
    let valid = false;
    if (sigBuf.length === expBuf.length) valid = crypto.timingSafeEqual(sigBuf, expBuf);

    if (!valid) {
      console.warn('❌ Paystack webhook signature mismatch');
      return res.status(401).send('Invalid signature');
    }

    const event = req.body;
    const eventType = event.event;
    const data = event.data || {};

    console.log(`✅ Paystack webhook: ${eventType} ref=${data.reference || 'n/a'} channel=${data.channel || 'n/a'}`);

    if (eventType === 'charge.success') {
      const reference = data.reference;
      const amount = data.amount;
      const email = data.customer?.email;
      const channel = data.channel || 'unknown';

      const stored = paystackTransactions.get(reference);
      if (stored) {
        stored.status = 'success';
        stored.verifiedAt = new Date().toISOString();
        stored.paystackData = {
          id: data.id, status: data.status, amount: data.amount,
          amountKES: data.amount / 100, currency: data.currency,
          channel: data.channel, paid_at: data.paid_at
        };
      }

      console.log(`💰 Payment confirmed via ${channel}: ${email} — KES ${data.amount / 100}`);
    } else if (eventType === 'charge.failed') {
      const reference = data.reference;
      const stored = paystackTransactions.get(reference);
      if (stored) {
        stored.status = 'failed';
        stored.failedAt = new Date().toISOString();
        stored.failure_reason = data.gateway_response || 'unknown';
      }
      console.warn(`❌ Payment failed for ${data.customer?.email} — ${data.gateway_response || 'unknown'}`);
    } else {
      console.log(`ℹ️ Unhandled Paystack event: ${eventType}`);
    }

    res.sendStatus(200);
  } catch (error) {
    console.error('Paystack webhook error:', error);
    res.sendStatus(200);
  }
});

// ===== END PAYSTACK PAYMENTS =====

// ===== PRESENCE / ONLINE =====
app.get('/api/presence/online', async (req, res) => {
  const arr = await getGlobalOnlineUsers();
  res.json({ success: true, onlineUsers: arr, count: arr.length, __version: "2026-12-24-FIX-V6", timeout_minutes: Math.round(onlineStatusTimeout / 60000) });
});

app.get('/online-users', async (req, res) => { const arr = await getGlobalOnlineUsers(); res.json(arr); });

app.post('/api/presence/heartbeat', async (req, res) => {
  try {
    const { username } = req.body;
    if (!username) return res.status(400).json({ success: false, error: "Username required" });
    await trackUserOnline(username);
    const arr = await getGlobalOnlineUsers();
    res.json({ success: true, onlineUsers: arr });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/presence/leave', async (req, res) => {
  try {
    const { username } = req.body;
    if (!username) return res.status(400).json({ success: false, error: "Username required" });
    if (PERMANENT_ONLINE_USERS.includes(username)) return res.json({ success: true });
    await supabaseAdmin.from('user_profiles').update({ status: 'offline', last_active: new Date(Date.now() - 10 * 60 * 1000).toISOString() }).ilike('username', username);
    const arr = await getGlobalOnlineUsers();
    await broadcastMessage('chat:global', 'user_status_change', { username, status: 'offline', onlineUsers: arr });
    res.json({ success: true, onlineUsers: arr });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get('/api/user/last-seen/:username', async (req, res) => {
  try {
    const { username } = req.params;
    if (PERMANENT_ONLINE_USERS.includes(username)) return res.json({ username, status: 'online', last_seen: null });
    const { data: profiles } = await supabaseAdmin.from('user_profiles').select('last_active').ilike('username', username).limit(1);
    if (!profiles || profiles.length === 0) return res.json({ username, status: 'offline', last_seen: null });
    const lastActive = profiles[0].last_active;
    const isOnline = lastActive && (Date.now() - new Date(lastActive).getTime()) < onlineStatusTimeout;
    res.json({ username, status: isOnline ? 'online' : 'offline', last_seen: lastActive });
  } catch (e) { res.status(500).json({ error: "Server error" }); }
});

// ===== AUTH =====
function hashPassword(p) { return crypto.createHash('sha256').update(p + JWT_SECRET).digest('hex'); }
function generateToken(u) { return Buffer.from(`${u.id}:${u.username}:${Date.now()}`).toString('base64'); }
function verifyTokenSimple(t) { try { const d = Buffer.from(t, 'base64').toString('ascii'); const [id, un, ts] = d.split(':'); if (!id || !un || !ts) return null; const age = Date.now() - parseInt(ts); if (isNaN(age) || age > 30 * 24 * 60 * 60 * 1000) return null; return { id, username: un, timestamp: parseInt(ts) }; } catch (e) { return null; } }

function verifyToken(req, res, next) {
  const ah = req.headers.authorization; if (!ah) return res.status(401).json({ success: false, error: "Token required" });
  const t = ah.replace('Bearer ', ''); if (!t) return res.status(401).json({ success: false, error: "Token required" });
  try {
    const d = verifyTokenSimple(t); if (d) { req.user = d; return next(); }
    const od = Buffer.from(t, 'base64').toString('ascii'); const [un] = od.split(':'); if (!un) return res.status(401).json({ success: false, error: "Invalid" });
    supabase.from('users').select('*').ilike('username', un).limit(1).then(({ data, error }) => { if (error || !data || data.length === 0) return res.status(401).json({ success: false, error: "User not found" }); req.user = { id: data[0].id, username: data[0].username, email: data[0].email, auth_provider: data[0].auth_provider }; next(); }).catch(() => res.status(401).json({ success: false, error: "Invalid" }));
  } catch (e) { return res.status(401).json({ success: false, error: "Invalid" }); }
}

app.post('/api/register', async (req, res) => {
  try {
    const { username, password, email } = req.body;
    if (!username || !password) return res.status(400).json({ success: false, error: "Required fields missing" });
    if (username.length < 3 || username.length > 20) return res.status(400).json({ success: false, error: "Username 3-20 chars" });
    if (password.length < 4 || password.length > 20) return res.status(400).json({ success: false, error: "Password 4-20 chars" });
    if (!/^[a-zA-Z0-9_]+$/.test(username)) return res.status(400).json({ success: false, error: "Invalid username" });
    const { data: ex } = await supabase.from('users').select('username').ilike('username', username);
    if (ex && ex.length > 0) return res.status(409).json({ success: false, error: "Username exists" });
    const hashed = hashPassword(password);
    const { data: nu, error: ce } = await supabase.from('users').insert([{ username: username.trim(), password_hash: hashed, email: email || null, auth_provider: 'local', created_at: new Date().toISOString(), last_login: new Date().toISOString(), is_active: true, avatar_url: `https://i.pravatar.cc/150?u=${username}`, banned: false }]).select();
    if (ce) return res.status(500).json({ success: false, error: "Failed to create user" });
    try { await supabase.from('user_profiles').insert([{ user_id: nu[0].id, username, display_name: username, avatar_url: `https://i.pravatar.cc/150?u=${username}`, status: 'online', last_active: new Date().toISOString() }]); } catch (e) {}
    await trackUserOnline(nu[0].username);
    res.status(201).json({ success: true, username, user_id: nu[0].id, token: generateToken(nu[0]), auth_provider: 'local' });
  } catch (e) { res.status(500).json({ success: false, error: "Server error" }); }
});

app.post('/api/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) return res.status(400).json({ success: false, error: "Required fields missing" });
    const { data: users } = await supabase.from('users').select('*').ilike('username', username).limit(1);
    if (!users || users.length === 0) return res.status(401).json({ success: false, error: "Invalid credentials" });
    const user = users[0];
    if (user.banned) return res.status(403).json({ success: false, error: "Banned" });
    if (user.auth_provider !== 'local' && !user.password_hash) return res.status(401).json({ success: false, error: `Use ${user.auth_provider} auth` });
    if (hashPassword(password) !== user.password_hash) return res.status(401).json({ success: false, error: "Invalid credentials" });
    await supabase.from('users').update({ last_login: new Date().toISOString() }).eq('id', user.id);
    await trackUserOnline(user.username);
    res.json({ success: true, username: user.username, user_id: user.id, token: generateToken(user), auth_provider: user.auth_provider });
  } catch (e) { res.status(500).json({ success: false, error: "Server error" }); }
});

app.post('/api/check-username', async (req, res) => {
  try {
    const { username } = req.body; if (!username) return res.json({ available: true });
    const { data: ex } = await supabase.from('users').select('username').ilike('username', username).limit(1);
    res.json({ available: !ex || ex.length === 0 });
  } catch (e) { res.status(500).json({ success: false, error: "Server error" }); }
});

app.post('/api/auth/register', async (req, res) => { try { const { username, password, email } = req.body; if (!username || !password) return res.status(400).json({ success: false, error: "Required" }); const { data: ex } = await supabase.from('users').select('username').ilike('username', username); if (ex && ex.length > 0) return res.status(409).json({ success: false, error: "Exists" }); const hashed = hashPassword(password); const { data: nu, error: ce } = await supabase.from('users').insert([{ username: username.trim(), password_hash: hashed, email: email || null, auth_provider: 'local', created_at: new Date().toISOString(), last_login: new Date().toISOString(), is_active: true, avatar_url: `https://i.pravatar.cc/150?u=${username}`, banned: false }]).select(); if (ce) return res.status(500).json({ success: false, error: "Failed" }); try { await supabase.from('user_profiles').insert([{ user_id: nu[0].id, username, display_name: username, avatar_url: `https://i.pravatar.cc/150?u=${username}`, status: 'online', last_active: new Date().toISOString() }]); } catch (e) {} await trackUserOnline(nu[0].username); res.status(201).json({ success: true, username, user_id: nu[0].id, token: generateToken(nu[0]), auth_provider: 'local' }); } catch (e) { res.status(500).json({ success: false, error: "Server error" }); } });
app.post('/api/auth/login', async (req, res) => { try { const { username, password } = req.body; if (!username || !password) return res.status(400).json({ success: false, error: "Required" }); const { data: users } = await supabase.from('users').select('*').ilike('username', username).limit(1); if (!users || users.length === 0) return res.status(401).json({ success: false, error: "Invalid" }); const user = users[0]; if (hashPassword(password) !== user.password_hash) return res.status(401).json({ success: false, error: "Invalid" }); await supabase.from('users').update({ last_login: new Date().toISOString() }).eq('id', user.id); await trackUserOnline(user.username); res.json({ success: true, username: user.username, user_id: user.id, token: generateToken(user), auth_provider: user.auth_provider }); } catch (e) { res.status(500).json({ success: false, error: "Server error" }); } });
app.post('/api/auth/check-username', async (req, res) => { try { const { username } = req.body; if (!username) return res.json({ available: true }); const { data: ex } = await supabase.from('users').select('username').ilike('username', username).limit(1); res.json({ available: !ex || ex.length === 0 }); } catch (e) { res.status(500).json({ success: false, error: "Server error" }); } });

app.post('/api/auth/auto-login', verifyToken, async (req, res) => {
  try {
    const { data: users } = await supabase.from('users').select('*').eq('id', req.user.id).limit(1);
    if (!users || users.length === 0) return res.status(401).json({ success: false, error: "User not found" });
    const user = users[0];
    if (user.banned) return res.status(403).json({ success: false, error: "Banned" });
    await supabase.from('users').update({ last_login: new Date().toISOString() }).eq('id', user.id);
    await trackUserOnline(user.username);
    res.json({ success: true, username: user.username, user_id: user.id, email: user.email, auth_provider: user.auth_provider, avatar_url: user.avatar_url });
  } catch (e) { res.status(500).json({ success: false, error: "Server error" }); }
});

app.get('/api/auth/oauth-info', (req, res) => { res.json({ success: true, google: { enabled: !!oauthConfig.google.clientId, clientId: oauthConfig.google.clientId, redirectUri: oauthConfig.google.redirectUri }, facebook: { enabled: !!oauthConfig.facebook.clientId, redirectUri: oauthConfig.facebook.redirectUri } }); });
app.get('/api/auth/google', (req, res) => { if (!oauthConfig.google.clientId) return res.status(400).json({ success: false, error: "Not configured" }); const u = new URL(oauthConfig.google.authUrl); u.searchParams.append('client_id', oauthConfig.google.clientId); u.searchParams.append('redirect_uri', oauthConfig.google.redirectUri); u.searchParams.append('response_type', 'code'); u.searchParams.append('scope', 'profile email'); u.searchParams.append('access_type', 'offline'); u.searchParams.append('prompt', 'consent'); res.json({ success: true, auth_url: u.toString() }); });
app.get('/api/auth/facebook', (req, res) => { if (!oauthConfig.facebook.clientId) return res.status(400).json({ success: false, error: "Not configured" }); const u = new URL(oauthConfig.facebook.authUrl); u.searchParams.append('client_id', oauthConfig.facebook.clientId); u.searchParams.append('redirect_uri', oauthConfig.facebook.redirectUri); u.searchParams.append('response_type', 'code'); u.searchParams.append('scope', 'email,public_profile'); u.searchParams.append('state', crypto.randomBytes(16).toString('hex')); res.json({ success: true, auth_url: u.toString() }); });

async function handleOAuthCallback(provider, code) {
  let tr, ui;
  if (provider === 'google') { tr = await axios.post(oauthConfig.google.tokenUrl, { client_id: oauthConfig.google.clientId, client_secret: oauthConfig.google.clientSecret, code, redirect_uri: oauthConfig.google.redirectUri, grant_type: 'authorization_code' }); ui = await axios.get(oauthConfig.google.userInfoUrl, { headers: { Authorization: `Bearer ${tr.data.access_token}` } }); }
  else { tr = await axios.get(oauthConfig.facebook.tokenUrl, { params: { client_id: oauthConfig.facebook.clientId, client_secret: oauthConfig.facebook.clientSecret, code, redirect_uri: oauthConfig.facebook.redirectUri } }); ui = await axios.get(oauthConfig.facebook.userInfoUrl, { params: { fields: 'id,name,email,picture.type(large)', access_token: tr.data.access_token } }); }
  const pu = ui.data, pid = pu.id;
  const { data: ex } = await supabase.from('users').select('*').eq('auth_provider', provider).eq('provider_id', pid).limit(1);
  let user;
  if (ex && ex.length > 0) { user = ex[0]; await supabase.from('users').update({ last_login: new Date().toISOString() }).eq('id', user.id); }
  else {
    let un = pu.email ? pu.email.split('@')[0].replace(/[^a-zA-Z0-9_]/g, '_').toLowerCase() : `${provider}_${Math.floor(Math.random() * 10000)}`;
    let c = 1, orig = un;
    while (true) { const { data: ch } = await supabase.from('users').select('username').eq('username', un).limit(1); if (!ch || ch.length === 0) break; un = `${orig}_${c++}`; }
    const ud = { username: un, email: pu.email || null, auth_provider: provider, provider_id: pid, provider_data: pu, avatar_url: provider === 'google' ? pu.picture : (pu.picture?.data?.url || null), created_at: new Date().toISOString(), last_login: new Date().toISOString(), is_active: true, banned: false };
    const { data: nu, error: ce } = await supabase.from('users').insert([ud]).select(); if (ce) throw ce; user = nu[0];
    try { await supabase.from('user_profiles').insert([{ user_id: user.id, username: user.username, display_name: pu.name || user.username, avatar_url: user.avatar_url, status: 'online', last_active: new Date().toISOString() }]); } catch (e) {}
  }
  await trackUserOnline(user.username);
  return { success: true, user, token: generateToken(user) };
}

app.get('/api/auth/google/callback', async (req, res) => { try { const { code, error: oe } = req.query; if (oe) throw new Error(oe); const r = await handleOAuthCallback('google', code); res.redirect(`/?token=${r.token}&username=${r.user.username}&provider=google`); } catch (e) { res.redirect(`/?error=Google+auth+failed`); } });
app.get('/api/auth/facebook/callback', async (req, res) => { try { const { code, error: oe } = req.query; if (oe) throw new Error(oe); const r = await handleOAuthCallback('facebook', code); res.redirect(`/?token=${r.token}&username=${r.user.username}&provider=facebook`); } catch (e) { res.redirect(`/?error=Facebook+auth+failed`); } });

// ===== USER PROFILE =====
app.get('/api/user/profile/:username', async (req, res) => {
  try {
    const { username } = req.params;
    if (PERMANENT_ONLINE_USERS.includes(username)) return res.json({ success: true, profile: { username, firstname: '', lastname: '', bio: '', avatar: `https://i.pravatar.cc/150?u=${username}`, display_name: username, status: 'online', last_active: null } });
    const { data: profiles } = await supabase.from('user_profiles').select('*').ilike('username', username).limit(1);
    if (!profiles || profiles.length === 0) return res.json({ success: true, profile: { username, avatar: `https://i.pravatar.cc/150?u=${username}`, status: 'offline' } });
    const profile = profiles[0];
    const isOnline = profile.last_active && (Date.now() - new Date(profile.last_active).getTime()) < onlineStatusTimeout;
    res.json({ success: true, profile: { ...profile, avatar: profile.avatar_url || `https://i.pravatar.cc/150?u=${username}`, status: isOnline ? 'online' : 'offline' } });
  } catch (e) { res.status(500).json({ success: false, error: "Server error" }); }
});

// ===== MESSAGES =====
app.post('/api/messages', async (req, res) => {
  try {
    const { content, username, image_url, reply_to } = req.body;
    if ((!content || content.trim() === '') && !image_url) return res.status(400).json({ error: "Content required" });
    if (!username) return res.status(400).json({ error: "Username required" });
    await trackUserOnline(username);
    const { data: user } = await supabase.from('users').select('banned').ilike('username', username).limit(1).single();
    if (user && user.banned) return res.status(403).json({ error: "Banned" });
    const insertData = { content: (content && content.trim()) ? content.trim() : '', username: username.trim(), image_url: image_url || '', reply_to: reply_to || '', created_at: new Date().toISOString() };
    const { data, error } = await supabase.from('chatter').insert([insertData]).select();
    if (error) throw error;
    await broadcastMessage('chat:global', 'new_message', data[0]);
    res.status(201).json(data[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/messages', async (req, res) => {
  try {
    const { data: messages } = await supabase.from('chatter').select('id, content, username, created_at, image_url, reply_to').order('created_at', { ascending: false });
    if (!messages) return res.json([]);
    const usernames = [...new Set(messages.map(m => m.username))];
    const { data: profiles } = await supabaseAdmin.from('user_profiles').select('username, last_active').in('username', usernames);
    const profileMap = {};
    if (profiles) profiles.forEach(p => { profileMap[p.username] = p.last_active; });
    const now = Date.now();
    const withStatus = messages.map(msg => {
      if (PERMANENT_ONLINE_USERS.includes(msg.username)) return { ...msg, user_status: 'online', last_seen: null };
      const lastActive = profileMap[msg.username];
      const isOnline = lastActive && (now - new Date(lastActive).getTime()) < onlineStatusTimeout;
      return { ...msg, user_status: isOnline ? 'online' : 'offline', last_seen: lastActive || null };
    });
    res.json(withStatus);
  } catch (e) { res.status(500).json({ error: "Server error" }); }
});

app.delete('/api/messages/:id', verifyToken, async (req, res) => {
  try {
    const { id } = req.params;
    const { data: message } = await supabase.from('chatter').select('username').eq('id', id).single();
    if (!message) return res.status(404).json({ success: false, error: 'Not found' });
    if (req.user.username !== 'Admin0' && message.username !== req.user.username) return res.status(403).json({ success: false, error: 'Not allowed' });
    await supabase.from('chatter').delete().eq('id', id);
    await broadcastMessage('chat:global', 'message_deleted', { id });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ===== PRIVATE MESSAGES =====
app.post('/api/private/messages', async (req, res) => {
  const { sender_username, receiver_username, content, image_url } = req.body;
  if (!sender_username || !receiver_username) return res.status(400).json({ success: false, error: "Required" });
  if ((!content || !content.trim()) && !image_url) return res.status(400).json({ success: false, error: "Content required" });
  const messageId = `msg_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  const now = new Date().toISOString();
  const cleanContent = (content || '').trim();
  let savedRow = null;
  const strategies = [
    { sender_username, receiver_username, content: cleanContent, image_url: image_url || null, read: false, created_at: now, message_id: messageId },
    { sender_username, receiver_username, content: cleanContent, image_url: image_url || null, created_at: now, message_id: messageId },
    { sender_username, receiver_username, content: cleanContent, image_url: image_url || null, created_at: now },
    { sender_username, receiver_username, content: cleanContent, created_at: now }
  ];
  for (const strat of strategies) {
    const r = await supabaseAdmin.from('private_messages').insert([strat]).select();
    if (r.data && r.data[0]) { savedRow = r.data[0]; break; }
  }
  const responseData = savedRow ? { ...savedRow, custom_message_id: messageId } : { sender_username, receiver_username, content: cleanContent, image_url: image_url || null, created_at: now, message_id: messageId, custom_message_id: messageId };
  try {
    await broadcastMessage(`private:${receiver_username}`, 'new_private_message', responseData);
    await broadcastMessage(`private:${sender_username}`, 'private_message_sent', responseData);
  } catch (e) {}
  res.status(201).json({ success: true, data: responseData, custom_message_id: messageId, persisted: !!savedRow });
});

app.get('/api/private/conversations', async (req, res) => {
  try {
    const { username } = req.query; if (!username) return res.json([]);
    const { data: messages } = await supabaseAdmin.from('private_messages').select('*').or(`sender_username.eq.${username},receiver_username.eq.${username}`).order('created_at', { ascending: false });
    const map = new Map();
    (messages || []).forEach(msg => {
      const other = msg.sender_username === username ? msg.receiver_username : msg.sender_username;
      if (!map.has(other)) map.set(other, { username: other, lastMessage: msg.content, lastMessageTime: msg.created_at, unread: msg.receiver_username === username && !msg.read, isSender: msg.sender_username === username });
      else { const e = map.get(other); if (new Date(msg.created_at) > new Date(e.lastMessageTime)) { e.lastMessage = msg.content; e.lastMessageTime = msg.created_at; e.unread = msg.receiver_username === username && !msg.read; e.isSender = msg.sender_username === username; } }
    });
    res.json(Array.from(map.values()).sort((a, b) => new Date(b.lastMessageTime) - new Date(a.lastMessageTime)));
  } catch (e) { res.json([]); }
});

app.get('/api/private/messages/:username', async (req, res) => {
  try {
    const { username } = req.params; const { otherUser } = req.query;
    if (!username || !otherUser) return res.json([]);
    const { data: messages } = await supabaseAdmin.from('private_messages').select('*').or(`sender_username.eq.${username},receiver_username.eq.${username}`).order('created_at', { ascending: true });
    const filtered = (messages || []).filter(m => (m.sender_username === username && m.receiver_username === otherUser) || (m.sender_username === otherUser && m.receiver_username === username));
    const unread = filtered.filter(m => m.receiver_username === username && !m.read);
    if (unread.length > 0) await supabaseAdmin.from('private_messages').update({ read: true }).in('id', unread.map(m => m.id));
    res.json(filtered);
  } catch (e) { res.json([]); }
});

app.get('/api/private/unread', async (req, res) => {
  try {
    const { username } = req.query; if (!username) return res.json({ unreadCount: 0 });
    const { count } = await supabaseAdmin.from('private_messages').select('*', { count: 'exact', head: true }).eq('receiver_username', username).eq('read', false);
    res.json({ unreadCount: count || 0 });
  } catch (e) { res.json({ unreadCount: 0 }); }
});

app.put('/api/private/messages/read', async (req, res) => {
  try {
    const { sender_username, receiver_username } = req.body;
    await supabaseAdmin.from('private_messages').update({ read: true }).eq('sender_username', sender_username).eq('receiver_username', receiver_username).eq('read', false);
    res.json({ success: true });
  } catch (e) { res.json({ success: true }); }
});

// ===== USERS =====
app.get('/api/users/all', async (req, res) => {
  try {
    const { data: users } = await supabase.from('users').select('id, username, email, auth_provider, created_at, last_login, avatar_url, banned').order('created_at', { ascending: false });
    if (!users) return res.json({ success: true, users: [] });
    const usernames = users.map(u => u.username);
    const { data: profiles } = await supabaseAdmin.from('user_profiles').select('*').in('username', usernames);
    const map = {};
    if (profiles) profiles.forEach(p => { map[p.username] = p; });
    const now = Date.now();
    const allUsers = users.map(u => {
      const p = map[u.username] || {};
      const isBot = PERMANENT_ONLINE_USERS.includes(u.username);
      const isOnline = isBot || (p.last_active && (now - new Date(p.last_active).getTime()) < onlineStatusTimeout);
      return { username: u.username, email: u.email || '', user_id: u.id, auth_provider: u.auth_provider || 'local', created_at: u.created_at, last_login: u.last_login, avatar_url: u.avatar_url, banned: u.banned || false, firstname: p.firstname || '', lastname: p.lastname || '', bio: p.bio || '', avatar: p.avatar_url || u.avatar_url || `https://i.pravatar.cc/150?u=${u.username}`, display_name: p.display_name || u.username, status: isOnline ? 'online' : 'offline', last_seen: p.last_active || u.last_login };
    });
    res.json({ success: true, users: allUsers, total_count: allUsers.length });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get('/api/users/stats', async (req, res) => { try { const { count: total } = await supabase.from('users').select('*', { count: 'exact', head: true }); res.json({ success: true, stats: { total_users: total || 0 } }); } catch (e) { res.status(500).json({ success: false, error: e.message }); } });

// ===== ADMIN =====
app.post('/api/admin/block/:username', verifyToken, async (req, res) => {
  try {
    if (req.user.username !== 'Admin0') return res.status(403).json({ success: false, error: 'Only Admin0' });
    const { data: user } = await supabase.from('users').select('id').ilike('username', req.params.username).limit(1).single();
    if (!user) return res.status(404).json({ success: false, error: 'Not found' });
    await supabase.from('users').update({ banned: true }).eq('id', user.id);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/admin/clear-all-messages', verifyToken, async (req, res) => {
  try {
    if (req.user.username !== 'Admin0') return res.status(403).json({ success: false, error: 'Only Admin0' });
    await supabase.from('chatter').delete().neq('id', 0);
    await broadcastMessage('chat:global', 'clear_all_messages', { message: 'Cleared by Admin0' });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ===== POSTS =====
app.get('/api/posts', async (req, res) => { try { const { data: posts } = await supabase.from('posts').select('*').order('created_at', { ascending: false }); res.json(posts || []); } catch (e) { res.status(500).json({ error: e.message }); } });
app.post('/api/posts', async (req, res) => { try { const { author_username, content, media_url, media_type } = req.body; if (!author_username || !content) return res.status(400).json({ error: "Required" }); const { data: post, error } = await supabase.from('posts').insert([{ author_username, content, media_url: media_url || null, media_type: media_type || null, likes_count: 0, comments_count: 0, visibility: 'public' }]).select(); if (error) return res.status(500).json({ error: error.message }); res.status(201).json(post[0]); } catch (e) { res.status(500).json({ error: e.message }); } });
app.post('/api/posts/:postId/comments', async (req, res) => { try { const { postId } = req.params; const { author_username, content } = req.body; if (!author_username || !content) return res.status(400).json({ error: "Required" }); const { data: comment, error } = await supabase.from('post_comments').insert([{ post_id: postId, author_username, content }]).select(); if (error) return res.status(500).json({ error: error.message }); res.status(201).json(comment[0]); } catch (e) { res.status(500).json({ error: e.message }); } });
app.post('/api/posts/:postId/like', async (req, res) => { try { const { postId } = req.params; const { username } = req.body; if (!username) return res.status(400).json({ error: "Required" }); const { data: existing } = await supabase.from('post_likes').select('id').eq('post_id', postId).eq('username', username).single(); if (existing) await supabase.from('post_likes').delete().eq('id', existing.id); else await supabase.from('post_likes').insert([{ post_id: postId, username }]); const { count } = await supabase.from('post_likes').select('*', { count: 'exact', head: true }).eq('post_id', postId); await supabase.from('posts').update({ likes_count: count || 0 }).eq('id', postId); res.json({ success: true, likesCount: count || 0, userLiked: !existing }); } catch (e) { res.status(500).json({ error: e.message }); } });

// ===== STATIC / FALLBACKS =====
app.get('/test-supabase', async (req, res) => { try { const { data } = await supabase.from('chatter').select('*').limit(5).order('created_at', { ascending: false }); res.json({ success: true, recentMessages: data }); } catch (e) { res.status(500).json({ error: e.message }); } });
app.get('/health', (req, res) => res.json({ status: 'ok', __version: "2026-12-24-FIX-V6" }));
app.get('/uptime', (req, res) => res.json({ uptime: process.uptime(), __version: "2026-12-24-FIX-V6" }));

app.get('/', async (req, res) => {
  try {
    const htmlPath = path.join(__dirname, '..', 'public', 'index.html');
    res.sendFile(htmlPath);
  } catch (err) { res.status(500).send('Error loading page'); }
});

// ===== ERROR HANDLER =====
app.use((err, req, res, next) => { res.status(err.status || 500).json({ success: false, error: err.message || 'Internal error' }); });

// ===== 404 HANDLER — MUST BE LAST =====
app.use((req, res) => {
  if (req.method === 'GET' && req.accepts('html')) {
    try { return res.sendFile(path.join(__dirname, '..', 'public', 'index.html')); } catch (e) {}
  }
  res.status(404).json({ success: false, error: 'Endpoint not found', path: req.path });
});

// Boot the bot presence (now with the missing function defined above)
addPermanentOnlineUsers().catch(() => {});
setInterval(() => { addPermanentOnlineUsers().catch(() => {}); }, 5 * 60 * 1000);

process.on('SIGTERM', () => { server.close(() => process.exit(0)); });
process.on('unhandledRejection', (err) => { console.error("UNHANDLED:", err); });
process.on('uncaughtException', (err) => { console.error("UNCAUGHT:", err); });

if (isVercel) { module.exports = app; } else { server.listen(port, () => console.log(`🚀 Port ${port}`)); module.exports = { app, server, supabase }; }
