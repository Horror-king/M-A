// ============================================================
// VERSION 2026-12-26-FIX-V10
// Fixes:
//   - Private posts filtered from public feed + polling endpoint
//   - /api/posts/updates now uses same serializer as /api/posts
//     (no raw media_url/content leak, preserves hasAccess + userLiked)
//   - Locked/premium media served through /api/posts/:postId/media
//     (purchase-checked proxy; direct media URLs are not returned)
//   - Media URL embedded in premium post content is extracted & hidden
//   - movie_title support (public title, locked media)
//   - Resilient post insert (auto-drops unknown columns)
//   - Purchase success broadcast also sent to private:<buyer>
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

const PAYSTACK_SECRET_KEY = 'sk_live_e830f89e156cbaca03a6219cf6485b261cc7c76b';
const PAYSTACK_PUBLIC_KEY = 'pk_live_86336f1fa39120d1edef1e3df0baca3224b14f3b';
const PAYSTACK_WEBHOOK_SECRET = 'whsec_6c0464f0364fa7edbbe02cd2e8a33decf3e90659b46ae81f72f0a42652d032ca';
const PAYSTACK_BASE_URL = 'https://api.paystack.co';

function formatKenyanPhone(phone) {
  if (!phone) return null;
  const digits = String(phone).replace(/\D/g, '');
  if (digits.startsWith('254') && digits.length === 12) return '+' + digits;
  if (digits.startsWith('0') && digits.length === 10) return '+254' + digits.substring(1);
  if (digits.length === 9) return '+254' + digits;
  return '+' + digits;
}
function kesToCents(amountKES) { return Math.round(Number(amountKES) * 100); }

const paystackTransactions = new Map();
const purchases = new Map();

let config = { prefix: "!", autoUptime: { enable: false } };
try { const loaded = require('./config.json'); config = { ...config, ...loaded }; } catch (e) {}

const app = express();
const server = http.createServer(app);
const port = process.env.PORT || 3000;

const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false } });
const supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false } });

async function broadcastMessage(topic, event, payload, isPrivate = false) {
  try {
    await axios.post(`${SUPABASE_URL}/realtime/v1/api/broadcast`, { messages: [{ topic, event, payload, private: isPrivate }] }, { headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_ANON_KEY, 'Authorization': `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` }, timeout: 5000 });
  } catch (nativeError) {
    try {
      await axios.post(`${SUPABASE_URL}/rest/v1/rpc/broadcast`, { topic, event, payload, private: isPrivate }, { headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_ROLE_KEY, 'Authorization': `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` }, timeout: 5000 });
    } catch (error) { console.error('Broadcast fallback error:', error.message); }
  }
}

const onlineStatusTimeout = 5 * 60 * 1000;
const PERMANENT_ONLINE_USERS = ['AI', 'Bot'];

async function getGlobalOnlineUsers() {
  const onlineList = [...PERMANENT_ONLINE_USERS];
  try {
    const threshold = new Date(Date.now() - onlineStatusTimeout).toISOString();
    const { data, error } = await supabaseAdmin.from('user_profiles').select('username').gte('last_active', threshold);
    if (!error && data) data.forEach(p => { if (p.username && !onlineList.includes(p.username)) onlineList.push(p.username); });
  } catch (err) { console.error('[ONLINE] error:', err.message); }
  return Array.from(new Set(onlineList));
}

async function trackUserOnline(username) {
  if (!username) return;
  const requestName = String(username).trim(); if (!requestName) return;
  try {
    const now = new Date().toISOString();
    const { data: user, error: userErr } = await supabaseAdmin.from('users').select('id, username').ilike('username', requestName).limit(1).single();
    if (!userErr && user) {
      const exactUsername = user.username;
      const { data: updated, error: updateErr } = await supabaseAdmin.from('user_profiles').update({ status: 'online', last_active: now }).eq('username', exactUsername).select('id');
      if (updateErr) console.error('[HEARTBEAT] Update error:', updateErr.message);
      else if (!updated || updated.length === 0) await supabaseAdmin.from('user_profiles').insert({ user_id: user.id, username: exactUsername, display_name: exactUsername, status: 'online', last_active: now }).catch(() => {});
    }
  } catch (err) { console.error('[HEARTBEAT] Exception:', err.message); }
  const onlineUsersArray = await getGlobalOnlineUsers();
  await broadcastMessage('chat:global', 'user_status_change', { username: requestName, status: 'online', onlineUsers: onlineUsersArray });
}

async function addPermanentOnlineUsers() {
  try {
    const now = new Date().toISOString();
    for (const botName of PERMANENT_ONLINE_USERS) {
      const { data: existingUser } = await supabaseAdmin.from('users').select('id').eq('username', botName).limit(1);
      let userId;
      if (!existingUser || existingUser.length === 0) {
        const { data: newUser } = await supabaseAdmin.from('users').insert([{ username: botName, password_hash: crypto.createHash('sha256').update(botName + JWT_SECRET).digest('hex'), auth_provider: 'local', created_at: now, last_login: now, is_active: true, avatar_url: `https://i.pravatar.cc/150?u=${botName}`, banned: false }]).select();
        userId = newUser && newUser[0] && newUser[0].id;
      } else userId = existingUser[0].id;
      if (!userId) continue;
      const { data: existingProfile } = await supabaseAdmin.from('user_profiles').select('id').eq('username', botName).limit(1);
      if (!existingProfile || existingProfile.length === 0) await supabaseAdmin.from('user_profiles').insert([{ user_id: userId, username: botName, display_name: botName, avatar_url: `https://i.pravatar.cc/150?u=${botName}`, status: 'online', last_active: now }]);
      else await supabaseAdmin.from('user_profiles').update({ status: 'online', last_active: now }).eq('username', botName);
    }
  } catch (err) { console.error('[BOTS] addPermanentOnlineUsers error:', err.message); }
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

app.use(cors({ origin: '*', methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'], allowedHeaders: ['Content-Type', 'Authorization', 'Accept'], credentials: false, maxAge: 86400 }));
app.use(express.json({ limit: '1mb', verify: (req, res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use((req, res, next) => { if (req.method === 'GET') { res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate'); res.setHeader('Pragma', 'no-cache'); res.setHeader('Expires', '0'); } next(); });
app.use(express.static('public'));

app.get('/api/__version', (req, res) => {
  let routes = [];
  try { app._router.stack.forEach(layer => { if (layer.route) { const methods = Object.keys(layer.route.methods).join(',').toUpperCase(); routes.push(`${methods} ${layer.route.path}`); } }); } catch (e) {}
  res.json({
    __version: "2026-12-26-FIX-V10",
    deployed_at: new Date().toISOString(),
    total_routes: routes.length,
    has_media_proxy: routes.some(r => r.includes('/api/posts/:postId/media')),
    has_updates_secured: true,
    has_movie_title: true,
    sample_routes: routes.slice(0, 60)
  });
});

app.get('/api/auth-test', (req, res) => res.json({ message: "OK", __version: "2026-12-26-FIX-V10", timestamp: new Date().toISOString() }));

app.get('/api/debug/online/:username', async (req, res) => {
  try {
    const { username } = req.params;
    const { data: profiles } = await supabaseAdmin.from('user_profiles').select('username, last_active, status').ilike('username', username).limit(1);
    const p = profiles && profiles[0];
    const now = Date.now(), lastActive = p?.last_active;
    const ageMs = lastActive ? (now - new Date(lastActive).getTime()) : null;
    res.json({ username, found: !!p, last_active: lastActive, age_seconds: ageMs !== null ? Math.round(ageMs / 1000) : null, timeout_minutes: Math.round(onlineStatusTimeout / 60000), computed_status: (ageMs !== null && ageMs < onlineStatusTimeout) ? 'online' : 'offline' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ===== PURCHASE HELPERS =====
async function hasPurchaseAccess(username, itemId) {
  if (!username || !itemId) return false;
  for (const p of purchases.values()) if (p.buyer_username === username && p.item_id === itemId && p.status === 'success') return true;
  try { const { data } = await supabaseAdmin.from('purchases').select('reference').eq('buyer_username', username).eq('item_id', itemId).eq('status', 'success').limit(1); if (data && data.length > 0) return true; } catch (e) {}
  return false;
}
async function getUserPurchaseItemIds(username) {
  const itemIds = new Set();
  for (const p of purchases.values()) if (p.buyer_username === username && p.status === 'success') itemIds.add(p.item_id);
  try { const { data } = await supabaseAdmin.from('purchases').select('item_id').eq('buyer_username', username).eq('status', 'success'); if (data) data.forEach(d => itemIds.add(d.item_id)); } catch (e) {}
  return itemIds;
}
async function findPurchase(reference) {
  let p = purchases.get(reference); if (p) return p;
  try { const { data } = await supabaseAdmin.from('purchases').select('*').eq('reference', reference).limit(1); if (data && data[0]) { const row = data[0]; if (!row.amountKES && row.amount) row.amountKES = row.amount; purchases.set(reference, row); return row; } } catch (e) {}
  return null;
}
function getVerifiedUsernameFromHeader(req) {
  try {
    const authHeader = req.headers.authorization; if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
    const token = authHeader.replace('Bearer ', '').trim(); if (!token) return null;
    const decoded = verifyTokenSimple(token); if (decoded && decoded.username) return decoded.username;
    try { const od = Buffer.from(token, 'base64').toString('ascii'); const [un] = od.split(':'); if (un) return un; } catch (e) {}
    return null;
  } catch (e) { return null; }
}

// ===== POST MEDIA / SERIALIZATION HELPERS =====
const MEDIA_IMAGE_RE = /https?:\/\/[^\s"'<>]+\.(?:png|jpe?g|gif|webp|bmp|svg)(?:\?[^\s"'<>]*)?/i;
const MEDIA_VIDEO_RE = /https?:\/\/[^\s"'<>]+\.(?:mp4|webm|mov|m4v|ogg)(?:\?[^\s"'<>]*)?/i;
const ANY_URL_RE = /https?:\/\/[^\s"'<>]+/gi;

function extractMediaFromPost(post) {
  if (!post) return { url: null, type: null };
  if (post.media_url) {
    const url = String(post.media_url);
    const type = post.media_type || (MEDIA_VIDEO_RE.test(url) ? 'video' : 'image');
    return { url, type };
  }
  const content = String(post.content || '');
  const vm = content.match(MEDIA_VIDEO_RE);
  if (vm) return { url: vm[0], type: 'video' };
  const im = content.match(MEDIA_IMAGE_RE);
  if (im) return { url: im[0], type: 'image' };
  return { url: null, type: null };
}

function getRequesterFromReq(req) {
  const fromHeader = getVerifiedUsernameFromHeader(req);
  if (fromHeader) return fromHeader;
  if (req.query && req.query.token) {
    const decoded = verifyTokenSimple(String(req.query.token));
    if (decoded && decoded.username) return decoded.username;
  }
  return null;
}

async function serializePostsForRequester(posts, requester) {
  if (!Array.isArray(posts)) return [];
  const isAdmin = requester === 'Admin0';
  const purchasedIds = requester ? await getUserPurchaseItemIds(requester) : new Set();

  let likedIds = new Set();
  if (requester && posts.length > 0) {
    try {
      const postIds = posts.map(p => p.id);
      const { data: likes } = await supabase.from('post_likes').select('post_id').eq('username', requester).in('post_id', postIds);
      if (likes) likedIds = new Set(likes.map(l => l.post_id));
    } catch (e) {}
  }

  return posts
    .filter(post => {
      const vis = post.visibility || 'public';
      if (vis !== 'private') return true;
      if (!requester) return false;
      return isAdmin || post.author_username === requester;
    })
    .map(post => {
      const price = Number(post.price || 0);
      const locked = !!post.locked;
      const isAuthor = !!requester && post.author_username === requester;
      const hasAccess = !locked || price <= 0 || isAuthor || isAdmin || purchasedIds.has(post.id);
      const mediaInfo = extractMediaFromPost(post);
      const hasMedia = !!(mediaInfo.url || post.media_url);

      const base = {
        ...post,
        price,
        locked,
        visibility: post.visibility || 'public',
        likes_count: Number(post.likes_count || 0),
        comments_count: Number(post.comments_count || 0),
        userLiked: likedIds.has(post.id),
        movie_title: post.movie_title || '',
        has_media: hasMedia,
        hasAccess
      };

      if (!hasAccess) {
        let preview = post.content ? String(post.content) : '';
        preview = preview.replace(ANY_URL_RE, '[🔒 link hidden]').trim();
        if (preview.length > 120) preview = preview.substring(0, 120) + '…';
        return {
          ...base,
          content: preview,
          media_url: null,
          media_type: mediaInfo.type || post.media_type || null,
          media: null,
          media_proxy_url: hasMedia ? `/api/posts/${post.id}/media` : null,
          is_preview: true,
          _preview_hint: `Purchase for ${price} KES to unlock full content`
        };
      }

      const isPremium = locked && price > 0;
      if (isPremium) {
        let content = post.content ? String(post.content) : '';
        content = content.replace(ANY_URL_RE, '').replace(/\s{2,}/g, ' ').trim();
        return {
          ...base,
          content,
          media_url: null,
          media_type: mediaInfo.type || post.media_type || null,
          media: null,
          media_proxy_url: hasMedia ? `/api/posts/${post.id}/media` : null,
          is_preview: false
        };
      }

      const mediaUrl = post.media_url || null;
      return {
        ...base,
        content: post.content,
        media_url: mediaUrl,
        media_type: post.media_type || null,
        media: mediaUrl ? { url: mediaUrl, type: post.media_type || mediaInfo.type || 'image' } : null,
        media_proxy_url: null,
        is_preview: false
      };
    });
}

async function insertPostResilient(postData) {
  let data = { ...postData };
  for (let i = 0; i < 6; i++) {
    const { data: inserted, error } = await supabase.from('posts').insert([data]).select();
    if (!error) return { post: inserted && inserted[0], error: null };
    const msg = error.message || '';
    const match = msg.match(/Could not find the '([^']+)' column/i) || msg.match(/column\s+["']?([a-zA-Z0-9_]+)["']?\s+.*does not exist/i);
    if (match && Object.prototype.hasOwnProperty.call(data, match[1])) {
      console.warn(`[POSTS] Dropping unknown column "${match[1]}" and retrying insert`);
      delete data[match[1]];
      continue;
    }
    return { post: null, error };
  }
  return { post: null, error: new Error('Failed to insert post after fallbacks') };
}

// ===== PURCHASE ROUTES =====
app.post('/api/purchase/initiate', async (req, res) => {
  try {
    const { item_id, buyer_username, buyer_email, buyer_phone } = req.body || {};
    if (!item_id) return res.status(400).json({ success: false, error: 'item_id is required' });
    if (!buyer_username) return res.status(400).json({ success: false, error: 'buyer_username is required' });
    if (!buyer_email) return res.status(400).json({ success: false, error: 'buyer_email is required' });
    if (!buyer_phone) return res.status(400).json({ success: false, error: 'buyer_phone is required (e.g. 0757464694)' });
    const formattedPhone = formatKenyanPhone(buyer_phone);
    if (!formattedPhone || !/^\+254\d{9}$/.test(formattedPhone)) return res.status(400).json({ success: false, error: 'Invalid Kenyan phone' });
    const { data: post, error: postErr } = await supabase.from('posts').select('*').eq('id', item_id).limit(1);
    if (postErr || !post || post.length === 0) return res.status(404).json({ success: false, error: 'Item not found' });
    const item = post[0], price = Number(item.price || 0), locked = !!item.locked;
    if (price <= 0) return res.status(400).json({ success: false, error: 'Item is free — no purchase required' });
    if (!locked) return res.status(400).json({ success: false, error: 'Item is not locked — no purchase required' });
    if (item.author_username === buyer_username) return res.status(400).json({ success: false, error: 'You cannot purchase your own item' });
    if (await hasPurchaseAccess(buyer_username, item_id)) return res.status(409).json({ success: false, error: 'You already own this item', already_owned: true });
    const amountInCents = kesToCents(price);
    const reference = `PURCHASE-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const itemTitle = item.movie_title || (item.content ? item.content.substring(0, 100) : '');
    const payload = { email: buyer_email, amount: amountInCents, currency: 'KES', reference, mobile_money: { phone: formattedPhone, provider: 'mpesa' }, metadata: { purchase: true, item_id, item_type: 'post', item_title: itemTitle, buyer_username, author_username: item.author_username } };
    console.log(`[PURCHASE] Initiate: ${buyer_username} buying ${item_id} (KES ${price}) for ${formattedPhone}`);
    const paystackRes = await axios.post(`${PAYSTACK_BASE_URL}/charge`, payload, { headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`, 'Content-Type': 'application/json' }, timeout: 15000 });
    const data = paystackRes.data.data, finalRef = data.reference || reference;
    const purchaseRecord = { reference: finalRef, buyer_username, buyer_email, buyer_phone: formattedPhone, item_id, item_type: 'post', item_title: itemTitle, author_username: item.author_username, amount: amountInCents, amountKES: price, currency: 'KES', status: data.status || 'pending', display_text: data.display_text, created_at: new Date().toISOString(), paystack_data: { id: data.id, status: data.status, reference: data.reference, amount: data.amount } };
    purchases.set(finalRef, purchaseRecord);
    try { await supabaseAdmin.from('purchases').insert([{ reference: finalRef, buyer_username, buyer_email, buyer_phone: formattedPhone, item_id, item_type: 'post', item_title: itemTitle, author_username: item.author_username, amount: price, amount_cents: amountInCents, status: purchaseRecord.status }]); } catch (dbErr) {}
    res.json({ success: true, reference: finalRef, status: purchaseRecord.status, display_text: purchaseRecord.display_text || 'Check your phone and enter your M-Pesa PIN', message: 'STK Push sent.', phone: formattedPhone, amountKES: price, item_id, item_title: itemTitle, poll_url: `/api/purchase/status/${finalRef}` });
  } catch (error) { console.error('[PURCHASE] Initiate error:', error.response?.data || error.message); res.status(500).json({ success: false, error: error.response?.data?.message || error.message || 'Failed', paystack_response: error.response?.data || null }); }
});

app.get('/api/purchase/status/:reference', async (req, res) => {
  try {
    const { reference } = req.params;
    let purchase = await findPurchase(reference);
    if (!purchase) return res.status(404).json({ success: false, error: 'Purchase not found' });
    if (purchase.status !== 'success' && purchase.status !== 'failed') {
      try {
        const verify = await axios.get(`${PAYSTACK_BASE_URL}/transaction/verify/${encodeURIComponent(reference)}`, { headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}` }, timeout: 15000 });
        const v = verify.data.data;
        if (v.status === 'success') {
          purchase.status = 'success'; purchase.paid_at = v.paid_at || new Date().toISOString(); purchase.paystack_data = v; purchases.set(reference, purchase);
          try { await supabaseAdmin.from('purchases').update({ status: 'success', paid_at: purchase.paid_at, paystack_data: v }).eq('reference', reference); } catch (e) {}
          const payload = { reference: purchase.reference, item_id: purchase.item_id, item_title: purchase.item_title, amountKES: purchase.amountKES, paid_at: purchase.paid_at };
          try { await broadcastMessage(`purchases:${purchase.buyer_username}`, 'purchase_success', payload); } catch (e) {}
          try { await broadcastMessage(`private:${purchase.buyer_username}`, 'purchase_success', payload); } catch (e) {}
        } else if (v.status === 'failed') {
          purchase.status = 'failed'; purchase.failed_at = new Date().toISOString(); purchase.failure_reason = v.gateway_response || 'unknown'; purchases.set(reference, purchase);
          try { await supabaseAdmin.from('purchases').update({ status: 'failed', failed_at: purchase.failed_at, failure_reason: purchase.failure_reason }).eq('reference', reference); } catch (e) {}
        }
      } catch (verifyErr) {}
    }
    res.json({ success: true, purchase });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get('/api/purchase/check/:username/:itemId', async (req, res) => {
  try { const { username, itemId } = req.params; const hasAccess = await hasPurchaseAccess(username, itemId); res.json({ success: true, username, item_id: itemId, hasAccess }); }
  catch (e) { res.status(500).json({ success: false, error: e.message, hasAccess: false }); }
});

app.get('/api/purchase/user/:username', async (req, res) => {
  try {
    const { username } = req.params, list = [];
    for (const p of purchases.values()) if (p.buyer_username === username) list.push(p);
    try { const { data } = await supabaseAdmin.from('purchases').select('*').eq('buyer_username', username).order('created_at', { ascending: false }); if (data) { const seen = new Set(list.map(p => p.reference)); data.forEach(d => { if (!seen.has(d.reference)) list.push(d); }); } } catch (e) {}
    list.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
    res.json({ success: true, username, count: list.length, purchases: list });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get('/api/purchase/item/:itemId', async (req, res) => {
  try {
    const { itemId } = req.params, list = [];
    for (const p of purchases.values()) if (p.item_id === itemId) list.push(p);
    try { const { data } = await supabaseAdmin.from('purchases').select('*').eq('item_id', itemId).order('created_at', { ascending: false }); if (data) { const seen = new Set(list.map(p => p.reference)); data.forEach(d => { if (!seen.has(d.reference)) list.push(d); }); } } catch (e) {}
    const paid = list.filter(p => p.status === 'success');
    const revenue = paid.reduce((sum, p) => sum + Number(p.amountKES || p.amount || 0), 0);
    res.json({ success: true, item_id: itemId, total_purchases: list.length, successful: paid.length, revenue_KES: revenue, purchases: list });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get('/api/purchase/items', async (req, res) => {
  try { let items = []; try { const { data } = await supabase.from('posts').select('*').gt('price', 0).order('created_at', { ascending: false }); if (data) items = data.filter(p => p.locked === true); } catch (e) {} res.json({ success: true, count: items.length, items }); }
  catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ===== PAYSTACK RAW =====
app.post('/api/paystack/mpesa', async (req, res) => {
  try {
    const { email, amount, phone, username, metadata } = req.body || {};
    if (!email) return res.status(400).json({ success: false, error: 'email is required' });
    if (!amount) return res.status(400).json({ success: false, error: 'amount is required (in KES)' });
    if (!phone) return res.status(400).json({ success: false, error: 'phone is required' });
    const amountKES = Number(amount); if (!Number.isFinite(amountKES) || amountKES < 1) return res.status(400).json({ success: false, error: 'Amount must be a positive number in KES' });
    const formattedPhone = formatKenyanPhone(phone); if (!formattedPhone || !/^\+254\d{9}$/.test(formattedPhone)) return res.status(400).json({ success: false, error: 'Invalid Kenyan phone' });
    const amountInCents = kesToCents(amountKES), reference = `MPESA-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const payload = { email, amount: amountInCents, currency: 'KES', reference, mobile_money: { phone: formattedPhone, provider: 'mpesa' }, metadata: { username: username || null, payment_method: 'mpesa', ...(metadata || {}) } };
    const paystackRes = await axios.post(`${PAYSTACK_BASE_URL}/charge`, payload, { headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`, 'Content-Type': 'application/json' }, timeout: 15000 });
    const data = paystackRes.data.data;
    paystackTransactions.set(data.reference || reference, { reference: data.reference || reference, email, amount: amountInCents, amountKES, currency: 'KES', phone: formattedPhone, username: username || null, channel: 'mobile_money', provider: 'mpesa', status: data.status || 'pending', createdAt: new Date().toISOString() });
    res.json({ success: true, reference: data.reference || reference, status: data.status, display_text: data.display_text, phone: formattedPhone, amountKES });
  } catch (error) { console.error('[M-PESA] error:', error.response?.data || error.message); res.status(500).json({ success: false, error: error.response?.data?.message || error.message || 'Failed', paystack_response: error.response?.data || null }); }
});

app.post('/api/paystack/initialize', async (req, res) => {
  try {
    const { email, amount, username, metadata, currency, channels } = req.body || {};
    if (!email || !amount) return res.status(400).json({ success: false, error: 'Email and amount required' });
    const amountKES = Number(amount); if (!Number.isFinite(amountKES) || amountKES < 1) return res.status(400).json({ success: false, error: 'Amount must be at least 1 KES' });
    const amountInCents = kesToCents(amountKES), reference = `MM-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const payload = { email, amount: amountInCents, currency: currency || 'KES', reference, callback_url: process.env.PAYSTACK_CALLBACK_URL || undefined, channels: Array.isArray(channels) && channels.length ? channels : ['card', 'mobile_money'], metadata: metadata || { username: username || null } };
    Object.keys(payload).forEach(k => payload[k] === undefined && delete payload[k]);
    const paystackResponse = await axios.post(`${PAYSTACK_BASE_URL}/transaction/initialize`, payload, { headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`, 'Content-Type': 'application/json' }, timeout: 15000 });
    const { authorization_url, access_code, reference: returnedRef } = paystackResponse.data.data;
    paystackTransactions.set(returnedRef, { reference: returnedRef, email, amount: amountInCents, amountKES, currency: currency || 'KES', username: username || null, channel: 'hosted_checkout', status: 'pending', createdAt: new Date().toISOString() });
    res.json({ success: true, authorization_url, access_code, reference: returnedRef, amountKES });
  } catch (error) { res.status(500).json({ success: false, error: error.response?.data?.message || error.message || 'Failed' }); }
});

app.get('/api/paystack/verify/:reference', async (req, res) => {
  try {
    const { reference } = req.params; if (!reference) return res.status(400).json({ success: false, error: 'Reference required' });
    const paystackResponse = await axios.get(`${PAYSTACK_BASE_URL}/transaction/verify/${encodeURIComponent(reference)}`, { headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}` }, timeout: 15000 });
    const data = paystackResponse.data.data, isSuccess = data.status === 'success';
    const stored = paystackTransactions.get(reference); let amountMatches = true;
    if (stored && Number(stored.amount) !== Number(data.amount)) amountMatches = false;
    if (isSuccess && amountMatches && stored) { stored.status = 'success'; stored.verifiedAt = new Date().toISOString(); }
    res.json({ success: true, status: data.status, reference: data.reference, amount: data.amount, amountKES: data.amount / 100, currency: data.currency, paid_at: data.paid_at, channel: data.channel, customer: data.customer, metadata: data.metadata, isSuccess, amountMatches });
  } catch (error) { res.status(500).json({ success: false, error: error.response?.data?.message || error.message || 'Verification failed' }); }
});

app.get('/api/paystack/transaction/:reference', (req, res) => { const stored = paystackTransactions.get(req.params.reference); if (!stored) return res.status(404).json({ success: false, error: 'Not found' }); res.json({ success: true, transaction: stored }); });
app.get('/api/paystack/transactions', (req, res) => { res.json({ success: true, count: paystackTransactions.size, transactions: Array.from(paystackTransactions.values()).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 50) }); });

app.post('/api/paystack/webhook', async (req, res) => {
  try {
    const signature = req.headers['x-paystack-signature'];
    if (!signature) { console.warn('⚠️ Webhook without signature'); return res.status(401).send('Missing signature'); }
    const rawBody = req.rawBody || Buffer.from(JSON.stringify(req.body));
    const expected = crypto.createHmac('sha512', PAYSTACK_SECRET_KEY).update(rawBody).digest('hex');
    const sigBuf = Buffer.from(signature), expBuf = Buffer.from(expected);
    let valid = false;
    if (sigBuf.length === expBuf.length) valid = crypto.timingSafeEqual(sigBuf, expBuf);
    if (!valid) { console.warn('❌ Signature mismatch'); return res.status(401).send('Invalid signature'); }
    const event = req.body, eventType = event.event, data = event.data || {};
    console.log(`✅ Paystack webhook: ${eventType} ref=${data.reference || 'n/a'}`);
    if (eventType === 'charge.success') {
      const reference = data.reference, email = data.customer?.email, channel = data.channel || 'unknown';
      const stored = paystackTransactions.get(reference);
      if (stored) { stored.status = 'success'; stored.verifiedAt = new Date().toISOString(); stored.paystackData = { id: data.id, status: data.status, amount: data.amount, amountKES: data.amount / 100, currency: data.currency, channel: data.channel, paid_at: data.paid_at }; }
      const storedPurchase = purchases.get(reference);
      if (storedPurchase) {
        storedPurchase.status = 'success'; storedPurchase.paid_at = data.paid_at || new Date().toISOString(); storedPurchase.paystack_data = data;
        console.log(`[PURCHASE] ✅ Paid: ${reference} — buyer=${storedPurchase.buyer_username} item=${storedPurchase.item_id} KES ${storedPurchase.amountKES}`);
        const payload = { reference: storedPurchase.reference, item_id: storedPurchase.item_id, item_title: storedPurchase.item_title, amountKES: storedPurchase.amountKES, paid_at: storedPurchase.paid_at };
        try { await broadcastMessage(`purchases:${storedPurchase.buyer_username}`, 'purchase_success', payload); } catch (e) {}
        try { await broadcastMessage(`private:${storedPurchase.buyer_username}`, 'purchase_success', payload); } catch (e) {}
      }
      try { await supabaseAdmin.from('purchases').update({ status: 'success', paid_at: data.paid_at || new Date().toISOString(), paystack_data: data }).eq('reference', reference); } catch (e) {}
      console.log(`💰 Payment confirmed via ${channel}: ${email} — KES ${data.amount / 100}`);
    } else if (eventType === 'charge.failed') {
      const reference = data.reference;
      const stored = paystackTransactions.get(reference); if (stored) { stored.status = 'failed'; stored.failedAt = new Date().toISOString(); }
      const storedPurchase = purchases.get(reference); if (storedPurchase) { storedPurchase.status = 'failed'; storedPurchase.failed_at = new Date().toISOString(); storedPurchase.failure_reason = data.gateway_response || 'unknown'; }
      try { await supabaseAdmin.from('purchases').update({ status: 'failed', failed_at: new Date().toISOString(), failure_reason: data.gateway_response || 'unknown' }).eq('reference', reference); } catch (e) {}
    }
    res.sendStatus(200);
  } catch (error) { console.error('Paystack webhook error:', error); res.sendStatus(200); }
});

// ===== PRESENCE =====
app.get('/api/presence/online', async (req, res) => { const arr = await getGlobalOnlineUsers(); res.json({ success: true, onlineUsers: arr, count: arr.length, timeout_minutes: Math.round(onlineStatusTimeout / 60000) }); });
app.get('/online-users', async (req, res) => { const arr = await getGlobalOnlineUsers(); res.json(arr); });
app.post('/api/presence/heartbeat', async (req, res) => { try { const { username } = req.body; if (!username) return res.status(400).json({ success: false, error: "Required" }); await trackUserOnline(username); const arr = await getGlobalOnlineUsers(); res.json({ success: true, onlineUsers: arr }); } catch (e) { res.status(500).json({ success: false, error: e.message }); } });
app.post('/api/presence/leave', async (req, res) => { try { const { username } = req.body; if (!username) return res.status(400).json({ success: false, error: "Required" }); if (PERMANENT_ONLINE_USERS.includes(username)) return res.json({ success: true }); await supabaseAdmin.from('user_profiles').update({ status: 'offline', last_active: new Date(Date.now() - 10 * 60 * 1000).toISOString() }).ilike('username', username); const arr = await getGlobalOnlineUsers(); await broadcastMessage('chat:global', 'user_status_change', { username, status: 'offline', onlineUsers: arr }); res.json({ success: true, onlineUsers: arr }); } catch (e) { res.status(500).json({ success: false, error: e.message }); } });
app.get('/api/user/last-seen/:username', async (req, res) => { try { const { username } = req.params; if (PERMANENT_ONLINE_USERS.includes(username)) return res.json({ username, status: 'online', last_seen: null }); const { data: profiles } = await supabaseAdmin.from('user_profiles').select('last_active').ilike('username', username).limit(1); if (!profiles || profiles.length === 0) return res.json({ username, status: 'offline', last_seen: null }); const lastActive = profiles[0].last_active; const isOnline = lastActive && (Date.now() - new Date(lastActive).getTime()) < onlineStatusTimeout; res.json({ username, status: isOnline ? 'online' : 'offline', last_seen: lastActive }); } catch (e) { res.status(500).json({ error: "Server error" }); } });

// ===== AUTH HELPERS =====
function hashPassword(p) { return crypto.createHash('sha256').update(p + JWT_SECRET).digest('hex'); }
function generateToken(u) { return Buffer.from(`${u.id}:${u.username}:${Date.now()}`).toString('base64'); }
function verifyTokenSimple(t) { try { const d = Buffer.from(t, 'base64').toString('ascii'); const [id, un, ts] = d.split(':'); if (!id || !un || !ts) return null; const age = Date.now() - parseInt(ts); if (isNaN(age) || age > 30 * 24 * 60 * 60 * 1000) return null; return { id, username: un, timestamp: parseInt(ts) }; } catch (e) { return null; } }
function validateHumanName(name) { if (!name || typeof name !== 'string') return false; if (name.length < 2 || name.length > 50) return false; if (!/^[a-zA-Z\s\.\-\']+$/.test(name)) return false; if (!/[aeiouAEIOU]/.test(name)) return false; if (/(.)\1{3,}/.test(name)) return false; return true; }

function verifyToken(req, res, next) {
  const ah = req.headers.authorization; if (!ah) return res.status(401).json({ success: false, error: "Token required" });
  const t = ah.replace('Bearer ', ''); if (!t) return res.status(401).json({ success: false, error: "Token required" });
  try {
    const d = verifyTokenSimple(t); if (d) { req.user = d; return next(); }
    const od = Buffer.from(t, 'base64').toString('ascii'); const [un] = od.split(':'); if (!un) return res.status(401).json({ success: false, error: "Invalid" });
    supabase.from('users').select('*').ilike('username', un).limit(1).then(({ data, error }) => { if (error || !data || data.length === 0) return res.status(401).json({ success: false, error: "User not found" }); req.user = { id: data[0].id, username: data[0].username, email: data[0].email, auth_provider: data[0].auth_provider }; next(); }).catch(() => res.status(401).json({ success: false, error: "Invalid" }));
  } catch (e) { return res.status(401).json({ success: false, error: "Invalid" }); }
}

// ===== AUTH ROUTES =====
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
    res.status(201).json({ success: true, username, user_id: nu[0].id, token: generateToken(nu[0]), auth_provider: 'local', is_admin: username === 'Admin0' });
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
    res.json({ success: true, username: user.username, user_id: user.id, token: generateToken(user), auth_provider: user.auth_provider, is_admin: user.username === 'Admin0' });
  } catch (e) { res.status(500).json({ success: false, error: "Server error" }); }
});

app.post('/api/check-username', async (req, res) => { try { const { username } = req.body; if (!username) return res.json({ available: true }); const { data: ex } = await supabase.from('users').select('username').ilike('username', username).limit(1); res.json({ available: !ex || ex.length === 0 }); } catch (e) { res.status(500).json({ success: false, error: "Server error" }); } });

app.post('/api/auth/register', async (req, res) => { try { const { username, password, email } = req.body; if (!username || !password) return res.status(400).json({ success: false, error: "Required" }); const { data: ex } = await supabase.from('users').select('username').ilike('username', username); if (ex && ex.length > 0) return res.status(409).json({ success: false, error: "Exists" }); const hashed = hashPassword(password); const { data: nu, error: ce } = await supabase.from('users').insert([{ username: username.trim(), password_hash: hashed, email: email || null, auth_provider: 'local', created_at: new Date().toISOString(), last_login: new Date().toISOString(), is_active: true, avatar_url: `https://i.pravatar.cc/150?u=${username}`, banned: false }]).select(); if (ce) return res.status(500).json({ success: false, error: "Failed" }); try { await supabase.from('user_profiles').insert([{ user_id: nu[0].id, username, display_name: username, avatar_url: `https://i.pravatar.cc/150?u=${username}`, status: 'online', last_active: new Date().toISOString() }]); } catch (e) {} await trackUserOnline(nu[0].username); res.status(201).json({ success: true, username, user_id: nu[0].id, token: generateToken(nu[0]), auth_provider: 'local', is_admin: username === 'Admin0' }); } catch (e) { res.status(500).json({ success: false, error: "Server error" }); } });

app.post('/api/auth/login', async (req, res) => { try { const { username, password } = req.body; if (!username || !password) return res.status(400).json({ success: false, error: "Required" }); const { data: users } = await supabase.from('users').select('*').ilike('username', username).limit(1); if (!users || users.length === 0) return res.status(401).json({ success: false, error: "Invalid" }); const user = users[0]; if (hashPassword(password) !== user.password_hash) return res.status(401).json({ success: false, error: "Invalid" }); await supabase.from('users').update({ last_login: new Date().toISOString() }).eq('id', user.id); await trackUserOnline(user.username); res.json({ success: true, username: user.username, user_id: user.id, token: generateToken(user), auth_provider: user.auth_provider, is_admin: user.username === 'Admin0' }); } catch (e) { res.status(500).json({ success: false, error: "Server error" }); } });

app.post('/api/auth/check-username', async (req, res) => { try { const { username } = req.body; if (!username) return res.json({ available: true }); const { data: ex } = await supabase.from('users').select('username').ilike('username', username).limit(1); res.json({ available: !ex || ex.length === 0 }); } catch (e) { res.status(500).json({ success: false, error: "Server error" }); } });

app.post('/api/auth/auto-login', verifyToken, async (req, res) => {
  try {
    const { data: users } = await supabase.from('users').select('*').eq('id', req.user.id).limit(1);
    if (!users || users.length === 0) return res.status(401).json({ success: false, error: "User not found" });
    const user = users[0];
    if (user.banned) return res.status(403).json({ success: false, error: "Banned" });
    await supabase.from('users').update({ last_login: new Date().toISOString() }).eq('id', user.id);
    await trackUserOnline(user.username);
    res.json({ success: true, username: user.username, user_id: user.id, email: user.email, auth_provider: user.auth_provider, avatar_url: user.avatar_url, is_admin: user.username === 'Admin0' });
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
app.get('/api/user/profile', verifyToken, async (req, res) => {
  try {
    const username = req.user.username;
    if (!username) return res.status(401).json({ success: false, error: "Invalid token" });
    await trackUserOnline(username);
    const { data: users, error: userError } = await supabase.from('users').select('*').ilike('username', username).limit(1);
    if (userError || !users || users.length === 0) return res.status(404).json({ success: false, error: "User not found" });
    const user = users[0];
    const { data: profiles } = await supabase.from('user_profiles').select('*').ilike('username', username).limit(1);
    let profileData = profiles && profiles[0] ? profiles[0] : { username, firstname: '', lastname: '', bio: '', age: null, gender: '', location: '', interests: '', avatar_url: user.avatar_url || `https://i.pravatar.cc/150?u=${username}`, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), display_name: username, status: 'online' };
    const completeProfile = {
      username, email: user.email, user_id: user.id,
      auth_provider: user.auth_provider || 'local',
      created_at: user.created_at, last_login: user.last_login,
      avatar_url: user.avatar_url, provider_data: user.provider_data,
      banned: user.banned || false,
      firstname: profileData.firstname || '', lastname: profileData.lastname || '',
      bio: profileData.bio || '', age: profileData.age || null,
      gender: profileData.gender || '', location: profileData.location || '',
      interests: profileData.interests || '',
      avatar: profileData.avatar_url || user.avatar_url || `https://i.pravatar.cc/150?u=${username}`,
      display_name: profileData.display_name || username,
      status: 'online',
      profile_created_at: profileData.created_at,
      profile_updated_at: profileData.updated_at
    };
    res.json({ success: true, profile: completeProfile });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

async function updateProfileHandler(req, res) {
  try {
    const username = req.user.username;
    const profileData = req.body;
    if (!username) return res.status(400).json({ success: false, error: "Username required" });
    if (profileData.display_name && !validateHumanName(profileData.display_name)) return res.status(400).json({ success: false, error: "Display name must be a valid human name" });
    const { data: users, error: userError } = await supabase.from('users').select('id').ilike('username', username).limit(1);
    if (userError || !users || users.length === 0) return res.status(404).json({ success: false, error: "User not found" });
    const userId = users[0].id;
    const { data: existingProfiles, error: checkError } = await supabase.from('user_profiles').select('id').ilike('username', username).limit(1);
    if (checkError && checkError.code === '42P01') return res.status(500).json({ success: false, error: "Profile table does not exist." });
    const now = new Date().toISOString();
    const profileUpdateData = {
      username, user_id: userId,
      display_name: profileData.display_name || username,
      avatar_url: profileData.avatar || profileData.avatar_url || `https://i.pravatar.cc/150?u=${username}`,
      bio: profileData.bio || '', location: profileData.location || '',
      firstname: profileData.firstname || '', lastname: profileData.lastname || '',
      age: profileData.age || null, gender: profileData.gender || '',
      interests: profileData.interests || '',
      status: 'online', last_active: now, updated_at: now
    };
    let result;
    if (existingProfiles && existingProfiles.length > 0) result = await supabase.from('user_profiles').update(profileUpdateData).ilike('username', username).select();
    else result = await supabase.from('user_profiles').insert([{ ...profileUpdateData, created_at: now }]).select();
    if (result.error) return res.status(500).json({ success: false, error: "Failed to save profile: " + result.error.message });
    const savedProfile = result.data[0];
    res.json({ success: true, message: "Profile updated successfully", profile: { ...savedProfile, avatar: savedProfile.avatar_url } });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
}

app.post('/api/user/profile', verifyToken, async (req, res) => { await updateProfileHandler(req, res); });
app.put('/api/user/profile', verifyToken, async (req, res) => { await updateProfileHandler(req, res); });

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
app.post('/api/messages', async (req, res) => { try { const { content, username, image_url, reply_to } = req.body; if ((!content || content.trim() === '') && !image_url) return res.status(400).json({ error: "Content required" }); if (!username) return res.status(400).json({ error: "Username required" }); await trackUserOnline(username); const { data: user } = await supabase.from('users').select('banned').ilike('username', username).limit(1).single(); if (user && user.banned) return res.status(403).json({ error: "Banned" }); const insertData = { content: (content && content.trim()) ? content.trim() : '', username: username.trim(), image_url: image_url || '', reply_to: reply_to || '', created_at: new Date().toISOString() }; const { data, error } = await supabase.from('chatter').insert([insertData]).select(); if (error) throw error; await broadcastMessage('chat:global', 'new_message', data[0]); res.status(201).json(data[0]); } catch (e) { res.status(500).json({ error: e.message }); } });

app.get('/api/messages', async (req, res) => { try { const { data: messages } = await supabase.from('chatter').select('id, content, username, created_at, image_url, reply_to').order('created_at', { ascending: false }); if (!messages) return res.json([]); const usernames = [...new Set(messages.map(m => m.username))]; const { data: profiles } = await supabaseAdmin.from('user_profiles').select('username, last_active').in('username', usernames); const profileMap = {}; if (profiles) profiles.forEach(p => { profileMap[p.username] = p.last_active; }); const now = Date.now(); const withStatus = messages.map(msg => { if (PERMANENT_ONLINE_USERS.includes(msg.username)) return { ...msg, user_status: 'online', last_seen: null }; const lastActive = profileMap[msg.username]; const isOnline = lastActive && (now - new Date(lastActive).getTime()) < onlineStatusTimeout; return { ...msg, user_status: isOnline ? 'online' : 'offline', last_seen: lastActive || null }; }); res.json(withStatus); } catch (e) { res.status(500).json({ error: "Server error" }); } });

app.delete('/api/messages/:id', verifyToken, async (req, res) => { try { const { id } = req.params; const { data: message } = await supabase.from('chatter').select('username').eq('id', id).single(); if (!message) return res.status(404).json({ success: false, error: 'Not found' }); if (req.user.username !== 'Admin0' && message.username !== req.user.username) return res.status(403).json({ success: false, error: 'Not allowed' }); await supabase.from('chatter').delete().eq('id', id); await broadcastMessage('chat:global', 'message_deleted', { id }); res.json({ success: true }); } catch (e) { res.status(500).json({ success: false, error: e.message }); } });

// ===== PRIVATE MESSAGES =====
app.post('/api/private/messages', async (req, res) => {
  const { sender_username, receiver_username, content, image_url } = req.body;
  if (!sender_username || !receiver_username) return res.status(400).json({ success: false, error: "Required" });
  if ((!content || !content.trim()) && !image_url) return res.status(400).json({ success: false, error: "Content required" });
  const messageId = `msg_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  const now = new Date().toISOString(), cleanContent = (content || '').trim();
  let savedRow = null;
  const strategies = [
    { sender_username, receiver_username, content: cleanContent, image_url: image_url || null, read: false, created_at: now, message_id: messageId },
    { sender_username, receiver_username, content: cleanContent, image_url: image_url || null, created_at: now, message_id: messageId },
    { sender_username, receiver_username, content: cleanContent, image_url: image_url || null, created_at: now },
    { sender_username, receiver_username, content: cleanContent, created_at: now }
  ];
  for (const strat of strategies) { const r = await supabaseAdmin.from('private_messages').insert([strat]).select(); if (r.data && r.data[0]) { savedRow = r.data[0]; break; } }
  const responseData = savedRow ? { ...savedRow, custom_message_id: messageId } : { sender_username, receiver_username, content: cleanContent, image_url: image_url || null, created_at: now, message_id: messageId, custom_message_id: messageId };
  try { await broadcastMessage(`private:${receiver_username}`, 'new_private_message', responseData); await broadcastMessage(`private:${sender_username}`, 'private_message_sent', responseData); } catch (e) {}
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

app.get('/api/private/unread', async (req, res) => { try { const { username } = req.query; if (!username) return res.json({ unreadCount: 0 }); const { count } = await supabaseAdmin.from('private_messages').select('*', { count: 'exact', head: true }).eq('receiver_username', username).eq('read', false); res.json({ unreadCount: count || 0 }); } catch (e) { res.json({ unreadCount: 0 }); } });

app.put('/api/private/messages/read', async (req, res) => { try { const { sender_username, receiver_username } = req.body; await supabaseAdmin.from('private_messages').update({ read: true }).eq('sender_username', sender_username).eq('receiver_username', receiver_username).eq('read', false); res.json({ success: true }); } catch (e) { res.json({ success: true }); } });

// ===== USERS =====
app.get('/api/users/all', async (req, res) => {
  try {
    const { data: users } = await supabase.from('users').select('id, username, email, auth_provider, created_at, last_login, avatar_url, banned').order('created_at', { ascending: false });
    if (!users) return res.json({ success: true, users: [] });
    const usernames = users.map(u => u.username);
    const { data: profiles } = await supabaseAdmin.from('user_profiles').select('*').in('username', usernames);
    const map = {}; if (profiles) profiles.forEach(p => { map[p.username] = p; });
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
app.post('/api/admin/block/:username', verifyToken, async (req, res) => { try { if (req.user.username !== 'Admin0') return res.status(403).json({ success: false, error: 'Only Admin0' }); const { data: user } = await supabase.from('users').select('id').ilike('username', req.params.username).limit(1).single(); if (!user) return res.status(404).json({ success: false, error: 'Not found' }); await supabase.from('users').update({ banned: true }).eq('id', user.id); res.json({ success: true }); } catch (e) { res.status(500).json({ success: false, error: e.message }); } });

app.post('/api/admin/clear-all-messages', verifyToken, async (req, res) => { try { if (req.user.username !== 'Admin0') return res.status(403).json({ success: false, error: 'Only Admin0' }); await supabase.from('chatter').delete().neq('id', 0); await broadcastMessage('chat:global', 'clear_all_messages', { message: 'Cleared by Admin0' }); res.json({ success: true }); } catch (e) { res.status(500).json({ success: false, error: e.message }); } });

// ===== POSTS (secured) =====

app.get('/api/posts', async (req, res) => {
  try {
    const requester = getRequesterFromReq(req);
    const { data: posts, error } = await supabase.from('posts').select('*').order('created_at', { ascending: false });
    if (error) return res.status(500).json({ error: error.message });
    const result = await serializePostsForRequester(posts || [], requester);
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Secure polling endpoint: same visibility + paywall rules as /api/posts
app.get('/api/posts/updates', async (req, res) => {
  try {
    const requester = getRequesterFromReq(req);
    const lastUpdate = req.query.lastUpdate;
    let query = supabase.from('posts').select('*').order('updated_at', { ascending: false });
    if (lastUpdate) query = query.gte('updated_at', lastUpdate);
    const { data: posts, error } = await query;
    if (error) return res.json({ success: true, posts: [], timestamp: new Date().toISOString() });
    const serialized = await serializePostsForRequester(posts || [], requester);
    res.json({ success: true, posts: serialized, timestamp: new Date().toISOString() });
  } catch (e) { res.json({ success: true, posts: [], timestamp: new Date().toISOString() }); }
});

app.get('/api/posts/:postId/comments', async (req, res) => {
  try {
    const { postId } = req.params;
    const { data: comments, error } = await supabase.from('post_comments').select('*').eq('post_id', postId).order('created_at', { ascending: true });
    if (error) return res.status(500).json({ error: error.message });
    res.json(comments || []);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Protected premium media proxy
app.get('/api/posts/:postId/media', async (req, res) => {
  try {
    const { postId } = req.params;
    const requester = getRequesterFromReq(req);
    const { data: posts, error } = await supabase.from('posts').select('*').eq('id', postId).limit(1);
    if (error || !posts || posts.length === 0) return res.status(404).json({ success: false, error: 'Post not found' });
    const post = posts[0];
    const price = Number(post.price || 0);
    const locked = !!post.locked;
    const isPremium = locked && price > 0;

    let allowed = !isPremium || (requester && (requester === post.author_username || requester === 'Admin0'));
    if (!allowed && requester) allowed = await hasPurchaseAccess(requester, postId);
    if (!allowed) return res.status(403).json({ success: false, error: 'Purchase required to view this media' });

    const media = extractMediaFromPost(post);
    if (!media.url) return res.status(404).json({ success: false, error: 'No media found' });

    const headers = {};
    if (req.headers.range) headers.Range = req.headers.range;

    const upstream = await axios.get(media.url, { responseType: 'stream', timeout: 20000, headers, validateStatus: () => true, maxRedirects: 5 });
    if (upstream.status >= 400) {
      try { upstream.data.resume(); } catch (e) {}
      return res.status(upstream.status).json({ success: false, error: 'Media upstream error' });
    }

    res.status(upstream.status || 200);
    ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified'].forEach(h => {
      if (upstream.headers && upstream.headers[h]) res.setHeader(h, upstream.headers[h]);
    });
    if (!upstream.headers['content-type']) res.setHeader('Content-Type', media.type === 'video' ? 'video/mp4' : 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=60');
    upstream.data.pipe(res);
  } catch (e) {
    res.status(502).json({ success: false, error: 'Failed to load media' });
  }
});

app.post('/api/posts', async (req, res) => {
  try {
    const { author_username, content, media_url, media_type, price, locked, movie_title } = req.body;
    if (!author_username || !content) return res.status(400).json({ error: "Required: author_username and content" });
    const verifiedUsername = getVerifiedUsernameFromHeader(req);
    if (verifiedUsername && verifiedUsername.toLowerCase() !== String(author_username).toLowerCase()) return res.status(403).json({ success: false, error: "Authorization mismatch" });
    const effectiveUsername = verifiedUsername || author_username;
    const isVerifiedAdmin = verifiedUsername === 'Admin0';
    const requestedPrice = Number(price) || 0, requestedLocked = !!locked;

    if ((requestedPrice > 0 || requestedLocked) && !isVerifiedAdmin) {
      console.warn(`[POSTS] Rejected paid-post attempt from non-admin "${effectiveUsername}"`);
      return res.status(403).json({ success: false, error: "Only Admin0 can create paid or locked posts. Free posts are allowed for all users.", is_admin: false });
    }

    const postData = { author_username: effectiveUsername, content, media_url: media_url || null, media_type: media_type || null, likes_count: 0, comments_count: 0, visibility: 'public' };

    if (isVerifiedAdmin) {
      if (price !== undefined && price !== null) postData.price = Math.max(0, requestedPrice);
      if (locked !== undefined) postData.locked = requestedLocked;
      if (postData.price > 0 && postData.locked === undefined) postData.locked = true;
      if (movie_title !== undefined && movie_title !== null) {
        const mt = String(movie_title).trim();
        if (mt) postData.movie_title = mt.substring(0, 150);
      }
      // Extract media URL embedded in content for premium posts
      if (postData.locked && postData.price > 0 && !postData.media_url) {
        const extracted = extractMediaFromPost({ content });
        if (extracted.url) { postData.media_url = extracted.url; postData.media_type = extracted.type; }
      }
    } else {
      postData.price = 0;
      postData.locked = false;
    }

    console.log(`[POSTS] Creating post by "${effectiveUsername}"${isVerifiedAdmin ? ' (Admin0)' : ''} — price=${postData.price} locked=${postData.locked} movie_title=${postData.movie_title || ''}`);
    const { post: createdPost, error } = await insertPostResilient(postData);
    if (error || !createdPost) return res.status(500).json({ error: error ? error.message : 'Failed to create post' });

    const serialized = await serializePostsForRequester([createdPost], effectiveUsername);
    res.status(201).json(serialized[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/posts/:postId', verifyToken, async (req, res) => {
  try {
    const { postId } = req.params;
    const requester = req.user.username;
    console.log(`[POSTS] DELETE request: postId=${postId} by=${requester}`);
    const { data: post, error: fetchErr } = await supabase.from('posts').select('author_username').eq('id', postId).single();
    if (fetchErr || !post) return res.status(404).json({ success: false, error: 'Post not found' });
    if (post.author_username !== requester && requester !== 'Admin0') {
      console.log(`[POSTS] DELETE denied: author=${post.author_username} requester=${requester}`);
      return res.status(403).json({ success: false, error: 'You can only delete your own posts' });
    }
    const { error: delErr } = await supabase.from('posts').delete().eq('id', postId);
    if (delErr) return res.status(500).json({ success: false, error: delErr.message });
    await broadcastMessage('chat:global', 'post_deleted', { id: postId });
    res.json({ success: true, message: 'Post deleted successfully' });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.patch('/api/posts/:postId/visibility', verifyToken, async (req, res) => {
  try {
    const { postId } = req.params;
    const { visibility } = req.body;
    if (!['public', 'private'].includes(visibility)) return res.status(400).json({ success: false, error: "Visibility must be 'public' or 'private'" });
    const { data: post } = await supabase.from('posts').select('author_username').eq('id', postId).single();
    if (!post) return res.status(404).json({ success: false, error: 'Post not found' });
    if (post.author_username !== req.user.username && req.user.username !== 'Admin0') return res.status(403).json({ success: false, error: 'Only the author can change visibility' });
    const { data: updated, error } = await supabase.from('posts').update({ visibility, updated_at: new Date().toISOString() }).eq('id', postId).select();
    if (error) return res.status(500).json({ success: false, error: error.message });
    await broadcastMessage('chat:global', 'post_visibility_changed', updated[0]);
    res.json({ success: true, visibility: updated[0].visibility });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/posts/:postId/comments', async (req, res) => {
  try {
    const { postId } = req.params;
    const { author_username, content } = req.body;
    if (!author_username || !content) return res.status(400).json({ error: "Required" });
    const { data: comment, error } = await supabase.from('post_comments').insert([{ post_id: postId, author_username, content }]).select();
    if (error) return res.status(500).json({ error: error.message });
    const { count } = await supabase.from('post_comments').select('*', { count: 'exact', head: true }).eq('post_id', postId);
    await supabase.from('posts').update({ comments_count: count || 0 }).eq('id', postId);
    res.status(201).json(comment[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/posts/:postId/like', async (req, res) => {
  try {
    const { postId } = req.params;
    const { username } = req.body;
    if (!username) return res.status(400).json({ error: "Required" });
    const { data: existing } = await supabase.from('post_likes').select('id').eq('post_id', postId).eq('username', username).single();
    if (existing) await supabase.from('post_likes').delete().eq('id', existing.id);
    else await supabase.from('post_likes').insert([{ post_id: postId, username }]);
    const { count } = await supabase.from('post_likes').select('*', { count: 'exact', head: true }).eq('post_id', postId);
    await supabase.from('posts').update({ likes_count: count || 0 }).eq('id', postId);
    res.json({ success: true, likesCount: count || 0, userLiked: !existing });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ===== STATIC / HEALTH =====
app.get('/test-supabase', async (req, res) => { try { const { data } = await supabase.from('chatter').select('*').limit(5).order('created_at', { ascending: false }); res.json({ success: true, recentMessages: data }); } catch (e) { res.status(500).json({ error: e.message }); } });
app.get('/health', (req, res) => res.json({ status: 'ok', __version: "2026-12-26-FIX-V10" }));
app.get('/uptime', (req, res) => res.json({ uptime: process.uptime(), __version: "2026-12-26-FIX-V10" }));

app.get('/', async (req, res) => { try { res.sendFile(path.join(__dirname, '..', 'public', 'index.html')); } catch (err) { res.status(500).send('Error loading page'); } });

app.use((err, req, res, next) => { res.status(err.status || 500).json({ success: false, error: err.message || 'Internal error' }); });

app.use((req, res) => {
  if (req.method === 'GET' && req.accepts('html')) { try { return res.sendFile(path.join(__dirname, '..', 'public', 'index.html')); } catch (e) {} }
  res.status(404).json({ success: false, error: 'Endpoint not found', path: req.path });
});

addPermanentOnlineUsers().catch(() => {});
setInterval(() => { addPermanentOnlineUsers().catch(() => {}); }, 5 * 60 * 1000);

process.on('SIGTERM', () => { server.close(() => process.exit(0)); });
process.on('unhandledRejection', (err) => { console.error("UNHANDLED:", err); });
process.on('uncaughtException', (err) => { console.error("UNCAUGHT:", err); });

if (isVercel) { module.exports = app; } else { server.listen(port, () => console.log(`🚀 Port ${port}`)); module.exports = { app, server, supabase }; }
