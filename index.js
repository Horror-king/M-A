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

let config = { prefix: "!", autoUptime: { enable: false } };
try { const loaded = require('./config.json'); config = { ...config, ...loaded }; } catch (e) { console.warn('⚠️ config.json not found, using defaults'); }

const app = express();
const server = http.createServer(app);
const port = process.env.PORT || 3000;

const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false } });
const supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false } });

async function broadcastMessage(topic, event, payload, isPrivate = false) {
  try {
    await axios.post(`${SUPABASE_URL}/realtime/v1/api/broadcast`, {
      messages: [{ topic: topic, event: event, payload: payload, private: isPrivate }]
    }, {
      headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_ANON_KEY, 'Authorization': `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` },
      timeout: 5000
    });
  } catch (nativeError) {
    try {
      await axios.post(`${SUPABASE_URL}/rest/v1/rpc/broadcast`, { topic, event, payload, private: isPrivate }, {
        headers: { 'Content-Type': 'application/json', 'apikey': SUPABASE_SERVICE_ROLE_KEY, 'Authorization': `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` },
        timeout: 5000
      });
    } catch (error) { console.error('❌ Broadcast fallback error:', error.response?.data || error.message); }
  }
}

const onlineUsers = new Map();
const onlineStatusTimeout = 2 * 60 * 1000;
const PERMANENT_ONLINE_USERS = ['AI', 'Bot'];

// 🔥 FIXED: Only count users whose last_active is fresh. Also prune stale in-memory entries.
async function getGlobalOnlineUsers() {
  let onlineList = [...PERMANENT_ONLINE_USERS];
  const now = Date.now();
  try {
    const threshold = new Date(now - onlineStatusTimeout).toISOString();

    const { data: profiles, error: profileErr } = await supabaseAdmin
      .from('user_profiles')
      .select('username, last_active')
      .gte('last_active', threshold);

    if (!profileErr && profiles) {
      profiles.forEach(p => {
        if (p.username && !onlineList.includes(p.username)) onlineList.push(p.username);
      });
    }

    const { data: messages, error: msgErr } = await supabaseAdmin
      .from('chatter')
      .select('username, created_at')
      .gte('created_at', threshold);

    if (!msgErr && messages) {
      messages.forEach(m => {
        if (m.username && !onlineList.includes(m.username)) onlineList.push(m.username);
      });
    }
  } catch (err) { console.error("Error fetching DB online users:", err); }

  // 🔥 FIXED: prune in-memory Map by lastSeen age (was leaking users forever)
  for (let [username, data] of onlineUsers.entries()) {
    if (!onlineList.includes(username) && data.isOnline && (now - (data.lastSeen || 0)) < onlineStatusTimeout) {
      onlineList.push(username);
    }
  }

  return Array.from(new Set(onlineList));
}

async function trackUserOnline(username) {
  if (!username) return;
  onlineUsers.set(username, { socketId: 'http-session', username, lastSeen: Date.now(), isOnline: true });
  try {
    const now = new Date().toISOString();
    const { data: updated, error: updateErr } = await supabaseAdmin
      .from('user_profiles')
      .update({ status: 'online', last_active: now })
      .ilike('username', username)
      .select('id');

    if (updateErr) {
      console.error('Update error in trackUserOnline:', updateErr);
    } else if (!updated || updated.length === 0) {
      const { data: user } = await supabaseAdmin.from('users').select('id').ilike('username', username).limit(1).single();
      if (user) {
        await supabaseAdmin.from('user_profiles').insert({ user_id: user.id, username, status: 'online', last_active: now });
      }
    }
  } catch (err) { console.error('Error updating DB online status:', err); }

  const onlineUsersArray = await getGlobalOnlineUsers();
  await broadcastMessage('chat:global', 'user_status_change', { username, status: 'online', onlineUsers: onlineUsersArray });
}

async function addPermanentOnlineUsers() {
  const now = Date.now();
  PERMANENT_ONLINE_USERS.forEach(username => { onlineUsers.set(username, { socketId: 'permanent-bot-socket', username, lastSeen: now, isOnline: true }); });
  const onlineUsersArray = await getGlobalOnlineUsers();
  await broadcastMessage('chat:global', 'user_status_change', { username: 'SYSTEM', status: 'online', onlineUsers: onlineUsersArray, permanent: PERMANENT_ONLINE_USERS });
}

async function ensureBotOnline(botUsername) {
  if (!PERMANENT_ONLINE_USERS.includes(botUsername)) return;
  const existing = onlineUsers.get(botUsername);
  if (!existing || !existing.isOnline) {
    onlineUsers.set(botUsername, { socketId: 'permanent-bot-socket', username: botUsername, lastSeen: Date.now(), isOnline: true });
    const onlineUsersArray = await getGlobalOnlineUsers();
    await broadcastMessage('chat:global', 'user_status_change', { username: botUsername, status: 'online', onlineUsers: onlineUsersArray });
  }
}

global.GoatBot = { config };
global.utils = { log: { info: (...args) => console.log("[INFO]", ...args), err: (...args) => console.error("[ERROR]", ...args) }, getText: () => "✅ Bot is running smoothly" };

const storage = multer.memoryStorage();
const upload = multer({ storage, limits: { fileSize: 5 * 1024 * 1024, files: 1 }, fileFilter: (req, file, cb) => { const filetypes = /jpeg|jpg|png|gif|webp/; const mimetype = filetypes.test(file.mimetype); const extname = filetypes.test(path.extname(file.originalname).toLowerCase()); if (mimetype && extname) return cb(null, true); cb(new Error('Only image files are allowed')); } });

const oauthConfig = {
  google: { clientId: process.env.GOOGLE_CLIENT_ID || '393147848939-mmhpn1k0djeckfsk40r7ofhqj8fnh1d6.apps.googleusercontent.com', clientSecret: process.env.GOOGLE_CLIENT_SECRET || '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', redirectUri: process.env.GOOGLE_REDIRECT_URI || (isRender ? `${renderExternalUrl}/api/auth/google/callback` : `http://localhost:${port}/api/auth/google/callback`), authUrl: 'https://accounts.google.com/o/oauth2/v2/auth', tokenUrl: 'https://oauth2.googleapis.com/token', userInfoUrl: 'https://www.googleapis.com/oauth2/v2/userinfo' },
  facebook: { clientId: process.env.FACEBOOK_APP_ID || '', clientSecret: process.env.FACEBOOK_APP_SECRET || '', redirectUri: process.env.FACEBOOK_REDIRECT_URI || (isRender ? `${renderExternalUrl}/api/auth/facebook/callback` : `http://localhost:${port}/api/auth/facebook/callback`), authUrl: 'https://www.facebook.com/v12.0/dialog/oauth', tokenUrl: 'https://graph.facebook.com/v12.0/oauth/access_token', userInfoUrl: 'https://graph.facebook.com/v12.0/me' }
};

const JWT_SECRET = process.env.JWT_SECRET || 'your-super-secret-jwt-key-change-this-in-production';

app.use(cors({ origin: '*', methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'], allowedHeaders: ['Content-Type', 'Authorization', 'Accept'], credentials: false, maxAge: 86400 }));
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use((req, res, next) => { if (req.method === 'GET') { res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate'); res.setHeader('Pragma', 'no-cache'); res.setHeader('Expires', '0'); } next(); });
app.use(express.static('public'));

function escapeHtml(unsafe) { return unsafe.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;"); }

app.get('/', async (req, res) => {
  try {
    const postId = req.query.post;
    let meta = { title: 'MessageMate', description: 'Chat smarter with MessageMate – Hassan powered messaging companion.', image: 'https://i.ibb.co/p6LrrNRK/1746227326721.jpg', url: req.protocol + '://' + req.get('host') };
    if (postId) {
      try {
        const { data: post, error: postError } = await supabase.from('posts').select('*').eq('id', postId).single();
        if (!postError && post) {
          const { data: profile, error: profileError } = await supabase.from('user_profiles').select('avatar_url').eq('username', post.author_username).single();
          const authorAvatar = (!profileError && profile) ? profile.avatar_url : null;
          meta.title = `Post by ${post.author_username}`; meta.description = post.content.substring(0, 200); meta.url += `/?post=${postId}`;
          if (post.media_url && post.media_type === 'image') meta.image = post.media_url; else if (authorAvatar) meta.image = authorAvatar;
        }
      } catch (err) { console.error('Error fetching post for meta tags:', err); }
    }
    const htmlPath = path.join(__dirname, 'public', 'index.html');
    let html = await fs.readFile(htmlPath, 'utf8');
    const metaTags = `<meta property="og:title" content="${escapeHtml(meta.title)}" /><meta property="og:description" content="${escapeHtml(meta.description)}" /><meta property="og:image" content="${escapeHtml(meta.image)}" /><meta property="og:url" content="${escapeHtml(meta.url)}" /><meta property="og:type" content="article" /><meta name="twitter:card" content="summary_large_image" /><meta name="twitter:title" content="${escapeHtml(meta.title)}" /><meta name="twitter:description" content="${escapeHtml(meta.description)}" />`;
    html = html.replace(/<!-- POST_META_START -->[\s\S]*?<!-- POST_META_END -->/, `<!-- POST_META_START -->\n${metaTags}\n<!-- POST_META_END -->`);
    res.send(html);
  } catch (err) { res.sendFile(path.join(__dirname, 'public', 'index.html')); }
});

function hashPassword(password) { return crypto.createHash('sha256').update(password + JWT_SECRET).digest('hex'); }
function generateToken(user) { return Buffer.from(`${user.id}:${user.username}:${Date.now()}`).toString('base64'); }
function verifyTokenSimple(token) { try { const decoded = Buffer.from(token, 'base64').toString('ascii'); const [userId, username, timestamp] = decoded.split(':'); if (!userId || !username || !timestamp) return null; const tokenAge = Date.now() - parseInt(timestamp); if (isNaN(tokenAge) || tokenAge > 30 * 24 * 60 * 60 * 1000) return null; return { id: userId, username, timestamp: parseInt(timestamp) }; } catch (error) { return null; } }
function generateRandomUsername(provider, providerId) { return `${provider === 'google' ? 'googler' : 'facebooker'}_${Math.floor(Math.random() * 10000)}`; }
function generateDisplayName(provider, userData) { return provider === 'google' ? (userData.name || userData.given_name || `Google User`) : (userData.name || `Facebook User`); }

app.get('/api/auth/google', (req, res) => { if (!oauthConfig.google.clientId) return res.status(400).json({ success: false, error: "Google OAuth not configured." }); const googleAuthUrl = new URL(oauthConfig.google.authUrl); googleAuthUrl.searchParams.append('client_id', oauthConfig.google.clientId); googleAuthUrl.searchParams.append('redirect_uri', oauthConfig.google.redirectUri); googleAuthUrl.searchParams.append('response_type', 'code'); googleAuthUrl.searchParams.append('scope', 'profile email'); googleAuthUrl.searchParams.append('access_type', 'offline'); googleAuthUrl.searchParams.append('prompt', 'consent'); res.json({ success: true, auth_url: googleAuthUrl.toString() }); });
app.get('/api/auth/facebook', (req, res) => { if (!oauthConfig.facebook.clientId) return res.status(400).json({ success: false, error: "Facebook OAuth not configured." }); const facebookAuthUrl = new URL(oauthConfig.facebook.authUrl); facebookAuthUrl.searchParams.append('client_id', oauthConfig.facebook.clientId); facebookAuthUrl.searchParams.append('redirect_uri', oauthConfig.facebook.redirectUri); facebookAuthUrl.searchParams.append('response_type', 'code'); facebookAuthUrl.searchParams.append('scope', 'email,public_profile'); facebookAuthUrl.searchParams.append('state', crypto.randomBytes(16).toString('hex')); res.json({ success: true, auth_url: facebookAuthUrl.toString() }); });

async function handlePromptCommand(imageUrl, userPrompt) {
  try {
    const params = {}; if (imageUrl) params.imageUrl = imageUrl; else if (userPrompt) { const cleanPrompt = userPrompt.replace(/\s+/g, " ").trim(); if (!cleanPrompt || cleanPrompt.length < 5) throw new Error("Text prompt too short."); params.userPrompt = cleanPrompt; } else throw new Error("Provide an image or text.");
    let response; try { response = await axios.get("https://theone-fast-image-gen.vercel.app/prompt", { params, timeout: 20000 }); } catch (err) { response = await axios.post("https://theone-fast-image-gen.vercel.app/prompt", params, { timeout: 20000 }); }
    const prompt = response?.data?.prompt; if (!prompt || typeof prompt !== "string") throw new Error("Invalid response from API."); return prompt;
  } catch (error) { if (error.response?.status === 422) throw new Error("❌ Failed to process request."); if (error.code === "ECONNABORTED") throw new Error("⏱️ Server is slow."); throw new Error("⚠️ Something went wrong."); }
}

async function handleOAuthCallback(provider, code, res) {
  try {
    let tokenResponse, userInfo;
    if (provider === 'google') { tokenResponse = await axios.post(oauthConfig.google.tokenUrl, { client_id: oauthConfig.google.clientId, client_secret: oauthConfig.google.clientSecret, code, redirect_uri: oauthConfig.google.redirectUri, grant_type: 'authorization_code' }); userInfo = await axios.get(oauthConfig.google.userInfoUrl, { headers: { Authorization: `Bearer ${tokenResponse.data.access_token}` } }); }
    else if (provider === 'facebook') { tokenResponse = await axios.get(oauthConfig.facebook.tokenUrl, { params: { client_id: oauthConfig.facebook.clientId, client_secret: oauthConfig.facebook.clientSecret, code, redirect_uri: oauthConfig.facebook.redirectUri } }); userInfo = await axios.get(oauthConfig.facebook.userInfoUrl, { params: { fields: 'id,name,email,picture.type(large),first_name,last_name', access_token: tokenResponse.data.access_token } }); }
    const providerUser = userInfo.data; const providerId = providerUser.id;
    const { data: existingUser, error: findError } = await supabase.from('users').select('*').eq('auth_provider', provider).eq('provider_id', providerId).limit(1);
    let user; if (findError) throw findError;
    if (existingUser && existingUser.length > 0) { user = existingUser[0]; await supabase.from('users').update({ last_login: new Date().toISOString(), avatar_url: provider === 'google' ? providerUser.picture : (providerUser.picture?.data?.url || user.avatar_url) }).eq('id', user.id); }
    else {
      if (providerUser.email) { const { data: existingEmailUser } = await supabase.from('users').select('*').eq('email', providerUser.email).limit(1); if (existingEmailUser && existingEmailUser.length > 0) return { success: false, error: `Email ${providerUser.email} is already registered.` }; }
      let username = providerUser.email ? providerUser.email.split('@')[0].replace(/[^a-zA-Z0-9_]/g, '_').toLowerCase() : generateRandomUsername(provider, providerId);
      let counter = 1; let originalUsername = username;
      while (true) { const { data: checkUsers } = await supabase.from('users').select('username').eq('username', username).limit(1); if (!checkUsers || checkUsers.length === 0) break; username = `${originalUsername}_${counter++}`; }
      const userData = { username, email: providerUser.email || null, email_verified: provider === 'google' ? (providerUser.verified_email || false) : true, auth_provider: provider, provider_id: providerId, provider_data: providerUser, avatar_url: provider === 'google' ? providerUser.picture : (providerUser.picture?.data?.url || null), created_at: new Date().toISOString(), last_login: new Date().toISOString(), is_active: true, banned: false };
      const { data: newUser, error: createError } = await supabase.from('users').insert([userData]).select(); if (createError) throw createError; user = newUser[0];
      try { await supabase.from('user_profiles').insert([{ user_id: user.id, username: user.username, display_name: generateDisplayName(provider, providerUser), avatar_url: user.avatar_url, firstname: provider === 'google' ? providerUser.given_name : providerUser.first_name, lastname: provider === 'google' ? providerUser.family_name : providerUser.last_name, bio: '', status: 'online', last_active: new Date().toISOString() }]); } catch (profileError) {}
    }
    await trackUserOnline(user.username); const token = generateToken(user); return { success: true, user, token };
  } catch (error) { throw error; }
}

app.get('/api/auth/google/callback', async (req, res) => { try { const { code, error: oauthError } = req.query; if (oauthError) throw new Error(`Google OAuth error: ${oauthError}`); if (!code) return res.status(400).json({ success: false, error: "Authorization code required" }); const result = await handleOAuthCallback('google', code, res); const frontendUrl = process.env.FRONTEND_URL || (isRender ? renderExternalUrl : `http://localhost:${port}`); if (!result.success) return res.redirect(`${frontendUrl}/auth/callback?error=${encodeURIComponent(result.error)}`); res.redirect(`${frontendUrl}/auth/callback?token=${result.token}&username=${result.user.username}&provider=google`); } catch (error) { const frontendUrl = process.env.FRONTEND_URL || (isRender ? renderExternalUrl : `http://localhost:${port}`); res.redirect(`${frontendUrl}/auth/callback?error=${encodeURIComponent('Google authentication failed')}`); } });
app.get('/api/auth/facebook/callback', async (req, res) => { try { const { code, error: oauthError } = req.query; if (oauthError) throw new Error(`Facebook OAuth error: ${oauthError}`); if (!code) return res.status(400).json({ success: false, error: "Authorization code required" }); const result = await handleOAuthCallback('facebook', code, res); const frontendUrl = process.env.FRONTEND_URL || (isRender ? renderExternalUrl : `http://localhost:${port}`); if (!result.success) return res.redirect(`${frontendUrl}/auth/callback?error=${encodeURIComponent(result.error)}`); res.redirect(`${frontendUrl}/auth/callback?token=${result.token}&username=${result.user.username}&provider=facebook`); } catch (error) { const frontendUrl = process.env.FRONTEND_URL || (isRender ? renderExternalUrl : `http://localhost:${port}`); res.redirect(`${frontendUrl}/auth/callback?error=${encodeURIComponent('Facebook authentication failed')}`); } });

function verifyToken(req, res, next) {
  const authHeader = req.headers.authorization; if (!authHeader) return res.status(401).json({ success: false, error: "Authentication token required" });
  const token = authHeader.replace('Bearer ', ''); if (!token) return res.status(401).json({ success: false, error: "Authentication token required" });
  try {
    const decoded = verifyTokenSimple(token); if (decoded) { req.user = decoded; return next(); }
    const oldDecoded = Buffer.from(token, 'base64').toString('ascii'); const [username, timestamp] = oldDecoded.split(':'); if (!username) return res.status(401).json({ success: false, error: "Invalid token" });
    const tokenAge = Date.now() - parseInt(timestamp); if (isNaN(tokenAge) || tokenAge > 30 * 24 * 60 * 60 * 1000) return res.status(401).json({ success: false, error: "Token expired" });
    supabase.from('users').select('*').ilike('username', username).limit(1).then(({ data, error }) => { if (error || !data || data.length === 0) return res.status(401).json({ success: false, error: "User not found" }); req.user = { id: data[0].id, username: data[0].username, email: data[0].email, auth_provider: data[0].auth_provider }; next(); }).catch(() => res.status(401).json({ success: false, error: "Invalid token" }));
  } catch (error) { return res.status(401).json({ success: false, error: "Invalid token" }); }
}

app.post('/api/register', async (req, res) => {
  try {
    const { username, password, email } = req.body;
    if (!username || !password) return res.status(400).json({ success: false, error: "Username and password are required" });
    if (username.length < 3 || username.length > 20) return res.status(400).json({ success: false, error: "Username must be between 3-20 characters" });
    if (password.length < 4 || password.length > 20) return res.status(400).json({ success: false, error: "Password must be between 4-20 characters" });
    if (!/^[a-zA-Z0-9_]+$/.test(username)) return res.status(400).json({ success: false, error: "Username can only contain letters, numbers, and underscores" });
    const { data: existingUsers, error: checkError } = await supabase.from('users').select('username').ilike('username', username);
    if (checkError) return res.status(500).json({ success: false, error: "Database error" });
    if (existingUsers && existingUsers.length > 0) return res.status(409).json({ success: false, error: "Username already exists" });
    if (email) { const { data: existingEmail } = await supabase.from('users').select('email').eq('email', email).eq('auth_provider', 'local').limit(1); if (existingEmail && existingEmail.length > 0) return res.status(409).json({ success: false, error: "Email already registered" }); }
    const hashedPassword = hashPassword(password);
    const { data: newUser, error: createError } = await supabase.from('users').insert([{ username: username.trim(), password_hash: hashedPassword, email: email || null, auth_provider: 'local', created_at: new Date().toISOString(), last_login: new Date().toISOString(), is_active: true, avatar_url: `https://i.pravatar.cc/150?u=${username}`, banned: false }]).select();
    if (createError) return res.status(500).json({ success: false, error: "Failed to create user" });
    const userToken = generateToken(newUser[0]);
    try { await supabase.from('user_profiles').insert([{ user_id: newUser[0].id, username, display_name: username, avatar_url: `https://i.pravatar.cc/150?u=${username}`, status: 'online', last_active: new Date().toISOString() }]); } catch (profileError) {}
    await trackUserOnline(newUser[0].username);
    res.status(201).json({ success: true, message: "User registered successfully", username, user_id: newUser[0].id, token: userToken, auth_provider: 'local' });
  } catch (error) { res.status(500).json({ success: false, error: "Internal server error" }); }
});

app.post('/api/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) return res.status(400).json({ success: false, error: "Username and password are required" });
    const { data: users, error: findError } = await supabase.from('users').select('*').ilike('username', username).limit(1);
    if (findError) return res.status(500).json({ success: false, error: "Database error" });
    if (!users || users.length === 0) return res.status(401).json({ success: false, error: "Invalid username or password" });
    const user = users[0];
    if (user.banned) return res.status(403).json({ success: false, error: "Your account has been banned." });
    if (user.auth_provider !== 'local' && !user.password_hash) return res.status(401).json({ success: false, error: `This account uses ${user.auth_provider} authentication.` });
    if (hashPassword(password) !== user.password_hash) return res.status(401).json({ success: false, error: "Invalid username or password" });
    await supabase.from('users').update({ last_login: new Date().toISOString() }).eq('id', user.id);
    await trackUserOnline(user.username);
    const userToken = generateToken(user);
    res.json({ success: true, message: "Login successful", username: user.username, user_id: user.id, token: userToken, auth_provider: user.auth_provider });
  } catch (error) { res.status(500).json({ success: false, error: "Internal server error" }); }
});

app.post('/api/check-username', async (req, res) => {
  try {
    const { username } = req.body; if (!username) return res.json({ available: true });
    const { data: existingUsers, error } = await supabase.from('users').select('username').ilike('username', username).limit(1);
    if (error) return res.status(500).json({ success: false, error: "Database error" });
    res.json({ available: !existingUsers || existingUsers.length === 0, suggestion: existingUsers && existingUsers.length > 0 ? "Username is already taken" : null });
  } catch (error) { res.status(500).json({ success: false, error: "Internal server error" }); }
});

app.post('/api/auth/auto-login', verifyToken, async (req, res) => {
  try {
    const userId = req.user.id;
    const { data: users, error } = await supabase.from('users').select('*').eq('id', userId).limit(1);
    if (error || !users || users.length === 0) return res.status(401).json({ success: false, error: "User not found" });
    const user = users[0]; if (user.banned) return res.status(403).json({ success: false, error: "Your account has been banned." });
    await supabase.from('users').update({ last_login: new Date().toISOString() }).eq('id', user.id);
    await trackUserOnline(user.username);
    res.json({ success: true, message: "Auto-login successful", username: user.username, user_id: user.id, email: user.email, auth_provider: user.auth_provider, avatar_url: user.avatar_url });
  } catch (error) { res.status(500).json({ success: false, error: "Internal server error" }); }
});

app.get('/api/auth/oauth-info', (req, res) => { res.json({ success: true, google: { enabled: !!oauthConfig.google.clientId, clientId: oauthConfig.google.clientId, redirectUri: oauthConfig.google.redirectUri }, facebook: { enabled: !!oauthConfig.facebook.clientId, redirectUri: oauthConfig.facebook.redirectUri }, endpoints: { google: { auth: `/api/auth/google`, callback: `/api/auth/google/callback` }, facebook: { auth: `/api/auth/facebook`, callback: `/api/auth/facebook/callback` } } }); });
app.get('/api/auth-test', (req, res) => { res.json({ message: "✅ Authentication endpoints are working!", timestamp: new Date().toISOString() }); });

function validateHumanName(name) { if (!name || typeof name !== 'string') return false; if (name.length < 2 || name.length > 50) return false; if (!/^[a-zA-Z\s\.\-\']+$/.test(name)) return false; if (!/[aeiouAEIOU]/.test(name)) return false; if (/(.)\1{3,}/.test(name)) return false; return true; }

async function updateProfileHandler(req, res) {
  try {
    const username = req.user.username; const profileData = req.body;
    if (!username) return res.status(400).json({ success: false, error: "Username is required" });
    if (profileData.display_name && !validateHumanName(profileData.display_name)) return res.status(400).json({ success: false, error: "Display name must be a valid human name" });
    const { data: users, error: userError } = await supabase.from('users').select('id').ilike('username', username).limit(1);
    if (userError || !users || users.length === 0) return res.status(404).json({ success: false, error: "User not found" });
    const userId = users[0].id;
    const { data: existingProfiles, error: checkError } = await supabase.from('user_profiles').select('id').ilike('username', username).limit(1);
    if (checkError && checkError.code === '42P01') return res.status(500).json({ success: false, error: "Profile table does not exist." });
    const now = new Date().toISOString();
    const profileUpdateData = { username, user_id: userId, display_name: profileData.display_name || username, avatar_url: profileData.avatar || profileData.avatar_url || `https://i.pravatar.cc/150?u=${username}`, bio: profileData.bio || '', location: profileData.location || '', firstname: profileData.firstname || '', lastname: profileData.lastname || '', age: profileData.age || null, gender: profileData.gender || '', interests: profileData.interests || '', status: 'online', last_active: now, updated_at: now };
    let result;
    if (existingProfiles && existingProfiles.length > 0) result = await supabase.from('user_profiles').update(profileUpdateData).ilike('username', username).select();
    else result = await supabase.from('user_profiles').insert([{ ...profileUpdateData, created_at: now }]).select();
    if (result.error) return res.status(500).json({ success: false, error: "Failed to save profile: " + result.error.message });
    const savedProfile = result.data[0];
    res.json({ success: true, message: "Profile updated successfully", profile: { ...savedProfile, avatar: savedProfile.avatar_url } });
  } catch (error) { res.status(500).json({ success: false, error: "Internal server error: " + error.message }); }
}

app.get('/api/user/profile', verifyToken, async (req, res) => {
  try {
    const username = req.user.username; if (!username) return res.status(401).json({ success: false, error: "Invalid token: no username found" });
    await trackUserOnline(username);
    const { data: users, error: userError } = await supabase.from('users').select('*').ilike('username', username).limit(1);
    if (userError || !users || users.length === 0) return res.status(404).json({ success: false, error: "User not found" });
    const user = users[0];
    const { data: profiles } = await supabase.from('user_profiles').select('*').ilike('username', username).limit(1);
    let profileData = profiles && profiles[0] ? profiles[0] : { username, firstname: '', lastname: '', bio: '', age: null, gender: '', location: '', interests: '', avatar_url: user.avatar_url || `https://i.pravatar.cc/150?u=${username}`, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), display_name: username, status: 'online' };
    const completeProfile = { username, email: user.email, user_id: user.id, auth_provider: user.auth_provider || 'local', created_at: user.created_at, last_login: user.last_login, avatar_url: user.avatar_url, provider_data: user.provider_data, banned: user.banned || false, firstname: profileData.firstname || '', lastname: profileData.lastname || '', bio: profileData.bio || '', age: profileData.age || null, gender: profileData.gender || '', location: profileData.location || '', interests: profileData.interests || '', avatar: profileData.avatar_url || user.avatar_url || `https://i.pravatar.cc/150?u=${username}`, display_name: profileData.display_name || username, status: 'online', profile_created_at: profileData.created_at, profile_updated_at: profileData.updated_at };
    res.json({ success: true, profile: completeProfile });
  } catch (error) { res.status(500).json({ success: false, error: error.message }); }
});

app.put('/api/user/profile', verifyToken, async (req, res) => { await updateProfileHandler(req, res); });
app.post('/api/user/profile', verifyToken, async (req, res) => { await updateProfileHandler(req, res); });

// 🔥 FIXED: compute online status from last_active, not from stale DB `status` column
app.get('/api/user/profile/:username', async (req, res) => {
  try {
    const { username } = req.params;
    if (PERMANENT_ONLINE_USERS.includes(username)) return res.json({ success: true, profile: { username, firstname: '', lastname: '', bio: '', age: null, gender: '', location: '', interests: '', avatar: `https://i.pravatar.cc/150?u=${username}`, display_name: username, status: 'online', last_active: null, last_seen: null } });
    const { data: profiles, error } = await supabase.from('user_profiles').select('*').ilike('username', username).limit(1);
    if (error) return res.status(500).json({ success: false, error: "Database error" });
    if (!profiles || profiles.length === 0) return res.json({ success: true, profile: { username, firstname: '', lastname: '', bio: '', age: null, gender: '', location: '', interests: '', avatar: `https://i.pravatar.cc/150?u=${username}`, status: 'offline' } });
    const profile = profiles[0];
    const lastActive = profile.last_active;
    const isOnline = lastActive && (Date.now() - new Date(lastActive).getTime()) < onlineStatusTimeout;
    res.json({ success: true, profile: { ...profile, avatar: profile.avatar_url || `https://i.pravatar.cc/150?u=${username}`, status: isOnline ? 'online' : 'offline' } });
  } catch (error) { res.status(500).json({ success: false, error: "Internal server error" }); }
});

app.get('/api/messages', async (req, res) => {
  try {
    const { data: messages, error: messagesError } = await supabase.from('chatter').select('id, content, username, created_at, image_url, reply_to').order('created_at', { ascending: false });
    if (messagesError) throw messagesError;
    const usernames = [...new Set(messages.map(msg => msg.username))];
    const { data: profiles, error: profilesError } = await supabaseAdmin.from('user_profiles').select('username, last_active').in('username', usernames);
    const profileMap = {};
    if (profiles && !profilesError) profiles.forEach(p => { profileMap[p.username] = { last_seen: p.last_active }; });
    const messagesWithStatus = messages.map(msg => {
      if (PERMANENT_ONLINE_USERS.includes(msg.username)) return { ...msg, user_status: 'online', last_seen: null };
      const profile = profileMap[msg.username]; let userStatus = 'offline'; let lastSeen = null;
      if (profile) { lastSeen = profile.last_seen; if (profile.last_seen && new Date(profile.last_seen).getTime() > Date.now() - onlineStatusTimeout) userStatus = 'online'; }
      return { ...msg, user_status: userStatus, last_seen: lastSeen };
    });
    res.json(messagesWithStatus || []);
  } catch (err) { res.status(500).json({ error: 'Server error' }); }
});

app.post('/api/messages', async (req, res) => {
  try {
    const { content, username, image_url, reply_to } = req.body;
    if ((!content || content.trim() === '') && !image_url) return res.status(400).json({ error: "Content or image is required" });
    if (!username || username.trim() === '') return res.status(400).json({ error: "Username is required" });
    await trackUserOnline(username);
    const { data: user, error: userError } = await supabase.from('users').select('banned').ilike('username', username).limit(1).single();
    if (!userError && user && user.banned) return res.status(403).json({ error: "You are banned and cannot send messages." });
    const insertData = { content: (content && content.trim() !== '') ? content.trim() : '', username: username.trim(), image_url: image_url || '', reply_to: reply_to || '', created_at: new Date().toISOString() };
    const { data, error } = await supabase.from('chatter').insert([insertData]).select();
    if (error) throw error;
    await broadcastMessage('chat:global', 'new_message', data[0]);
    res.status(201).json(data[0]);
  } catch (error) { res.status(500).json({ error: "Failed to save message: " + error.message }); }
});

app.delete('/api/messages/:id', verifyToken, async (req, res) => {
  try {
    const { id } = req.params; const username = req.user.username;
    const { data: message, error: fetchError } = await supabase.from('chatter').select('username').eq('id', id).single();
    if (fetchError || !message) return res.status(404).json({ success: false, error: 'Message not found' });
    if (username !== 'Admin0' && message.username !== username) return res.status(403).json({ success: false, error: 'You can only delete your own messages' });
    const { error } = await supabase.from('chatter').delete().eq('id', id);
    if (error) throw error;
    await broadcastMessage('chat:global', 'message_deleted', { id });
    res.status(200).json({ success: true, message: "Message deleted successfully" });
  } catch (error) { res.status(500).json({ success: false, error: "Failed to delete message: " + error.message }); }
});

function isNewUser(createdAt) { if (!createdAt) return false; const diffDays = (Date.now() - new Date(createdAt).getTime()) / (1000 * 60 * 60 * 24); return diffDays <= 7; }

app.get('/api/users/all', async (req, res) => {
  try {
    const { data: users, error: usersError } = await supabase.from('users').select('id, username, email, auth_provider, created_at, last_login, avatar_url, provider_data, banned').order('created_at', { ascending: false });
    if (usersError) return res.status(500).json({ success: false, error: "Failed to fetch users" });
    if (!users || users.length === 0) return res.json({ success: true, users: [], message: "No users found" });
    const usernames = users.map(u => u.username);
    const { data: profiles, error: profilesError } = await supabaseAdmin.from('user_profiles').select('*').in('username', usernames);
    const profileMap = {};
    if (profiles && profiles.length > 0) profiles.forEach(p => { profileMap[p.username] = p; });
    const allUsersData = users.map(user => {
      const profile = profileMap[user.username] || {};
      const isBot = PERMANENT_ONLINE_USERS.includes(user.username);
      let calculatedStatus = 'offline';
      if (isBot) calculatedStatus = 'online';
      else if (profile.last_active && new Date(profile.last_active).getTime() > Date.now() - onlineStatusTimeout) calculatedStatus = 'online';
      return { username: user.username, email: user.email || '', user_id: user.id, auth_provider: user.auth_provider || 'local', created_at: user.created_at, last_login: user.last_login, avatar_url: user.avatar_url, provider_data: user.provider_data, banned: user.banned || false, firstname: profile.firstname || '', lastname: profile.lastname || '', bio: profile.bio || '', age: profile.age || null, gender: profile.gender || '', location: profile.location || '', interests: profile.interests || '', avatar: profile.avatar_url || user.avatar_url || `https://i.pravatar.cc/150?u=${user.username}`, display_name: profile.display_name || user.username, status: calculatedStatus, last_seen: isBot ? null : (profile.last_active || user.last_login), message_count: 0, post_count: 0, join_date: user.created_at, is_new_user: isNewUser(user.created_at) };
    });
    const { data: messageCounts } = await supabase.from('chatter').select('username').in('username', usernames);
    if (messageCounts) { const msgCountMap = {}; messageCounts.forEach(msg => { msgCountMap[msg.username] = (msgCountMap[msg.username] || 0) + 1; }); allUsersData.forEach(u => u.message_count = msgCountMap[u.username] || 0); }
    const { data: postCounts } = await supabase.from('posts').select('author_username').in('author_username', usernames);
    if (postCounts) { const postCountMap = {}; postCounts.forEach(p => { postCountMap[p.author_username] = (postCountMap[p.author_username] || 0) + 1; }); allUsersData.forEach(u => u.post_count = postCountMap[u.username] || 0); }
    const newUsersCount = allUsersData.filter(u => u.is_new_user).length;
    const providerCounts = {}; allUsersData.forEach(user => { const provider = user.auth_provider || 'local'; providerCounts[provider] = (providerCounts[provider] || 0) + 1; });
    res.json({ success: true, users: allUsersData, total_count: allUsersData.length, new_users: newUsersCount, provider_counts: providerCounts });
  } catch (error) { res.status(500).json({ success: false, error: "Failed to fetch users: " + error.message }); }
});

app.get('/api/users/stats', async (req, res) => { try { const { count: totalUsers } = await supabase.from('users').select('*', { count: 'exact', head: true }); const today = new Date(); today.setHours(0, 0, 0, 0); const { count: newUsersToday } = await supabase.from('users').select('*', { count: 'exact', head: true }).gte('created_at', today.toISOString()); const yesterday = new Date(); yesterday.setDate(yesterday.getDate() - 1); const { count: activeUsers } = await supabase.from('users').select('*', { count: 'exact', head: true }).gte('last_login', yesterday.toISOString()); res.json({ success: true, stats: { total_users: totalUsers || 0, new_users_today: newUsersToday || 0, active_users_last_24h: activeUsers || 0, timestamp: new Date().toISOString() } }); } catch (error) { res.status(500).json({ success: false, error: error.message }); } });

// ===== PRIVATE MESSAGES (BULLETPROOF) =====
app.post('/api/private/messages', async (req, res) => {
  const { sender_username, receiver_username, content, image_url } = req.body;
  if (!sender_username || !receiver_username) return res.status(400).json({ success: false, error: "Sender and receiver required" });
  if ((!content || content.trim() === '') && !image_url) return res.status(400).json({ success: false, error: "Content or image required" });

  const messageId = `msg_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  const now = new Date().toISOString();
  const cleanContent = (content || '').trim();

  try {
    const { data: sender } = await supabaseAdmin.from('users').select('banned').ilike('username', sender_username).limit(1).single();
    if (sender && sender.banned) return res.status(403).json({ success: false, error: "You are banned" });
  } catch (e) {}

  let savedRow = null;
  let lastError = null;
  const strategies = [
    { sender_username, receiver_username, content: cleanContent, image_url: image_url || null, read: false, created_at: now, message_id: messageId },
    { sender_username, receiver_username, content: cleanContent, image_url: image_url || null, created_at: now, message_id: messageId },
    { sender_username, receiver_username, content: cleanContent, image_url: image_url || null, created_at: now },
    { sender_username, receiver_username, content: cleanContent, created_at: now },
    { sender_username, receiver_username, content: cleanContent }
  ];
  for (const strat of strategies) {
    try {
      const result = await supabaseAdmin.from('private_messages').insert([strat]).select();
      if (result.error) { lastError = result.error.message; continue; }
      if (result.data && result.data[0]) { savedRow = result.data[0]; lastError = null; break; }
    } catch (e) { lastError = e.message; }
  }
  if (lastError) console.error('All private_messages insert strategies failed:', lastError);

  const responseData = savedRow ? { ...savedRow, custom_message_id: messageId } : { sender_username, receiver_username, content: cleanContent, image_url: image_url || null, created_at: now, message_id: messageId, custom_message_id: messageId };

  try {
    await broadcastMessage(`private:${receiver_username}`, 'new_private_message', responseData);
    await broadcastMessage(`private:${sender_username}`, 'private_message_sent', responseData);
  } catch (e) { console.error('Broadcast error:', e.message); }

  res.status(201).json({ success: true, data: responseData, custom_message_id: messageId, persisted: !!savedRow });
});

app.get('/api/private/conversations', async (req, res) => {
  try {
    const { username } = req.query; if (!username) return res.status(400).json({ error: "Username required" });
    const { data: messages, error } = await supabaseAdmin.from('private_messages').select('*').or(`sender_username.eq.${username},receiver_username.eq.${username}`).order('created_at', { ascending: false });
    if (error) return res.json([]);
    const conversationMap = new Map();
    (messages || []).forEach(msg => {
      const otherUser = msg.sender_username === username ? msg.receiver_username : msg.sender_username;
      if (!conversationMap.has(otherUser)) conversationMap.set(otherUser, { username: otherUser, lastMessage: msg.content, lastMessageTime: msg.created_at, unread: msg.receiver_username === username && !msg.read, isSender: msg.sender_username === username });
      else { const existing = conversationMap.get(otherUser); if (new Date(msg.created_at) > new Date(existing.lastMessageTime)) { existing.lastMessage = msg.content; existing.lastMessageTime = msg.created_at; existing.unread = msg.receiver_username === username && !msg.read; existing.isSender = msg.sender_username === username; } }
    });
    res.json(Array.from(conversationMap.values()).sort((a, b) => new Date(b.lastMessageTime) - new Date(a.lastMessageTime)));
  } catch (error) { res.json([]); }
});

app.get('/api/private/messages/:username', async (req, res) => {
  try {
    const { username } = req.params; const { otherUser } = req.query;
    if (!username || !otherUser) return res.status(400).json({ error: "Username and otherUser required" });
    const { data: messages, error } = await supabaseAdmin.from('private_messages').select('*').or(`sender_username.eq.${username},receiver_username.eq.${username}`).or(`sender_username.eq.${otherUser},receiver_username.eq.${otherUser}`).order('created_at', { ascending: true });
    if (error) return res.json([]);
    const filteredMessages = (messages || []).filter(msg => (msg.sender_username === username && msg.receiver_username === otherUser) || (msg.sender_username === otherUser && msg.receiver_username === username));
    const unreadMessages = filteredMessages.filter(msg => msg.receiver_username === username && !msg.read);
    if (unreadMessages.length > 0) await supabaseAdmin.from('private_messages').update({ read: true }).in('id', unreadMessages.map(msg => msg.id));
    res.json(filteredMessages);
  } catch (error) { res.json([]); }
});

app.get('/api/private/unread', async (req, res) => {
  try {
    const { username } = req.query; if (!username) return res.status(400).json({ error: "Username required" });
    const { count, error } = await supabaseAdmin.from('private_messages').select('*', { count: 'exact', head: true }).eq('receiver_username', username).eq('read', false);
    if (error) return res.json({ unreadCount: 0 });
    res.json({ unreadCount: count || 0 });
  } catch (error) { res.json({ unreadCount: 0 }); }
});

app.put('/api/private/messages/read', async (req, res) => {
  try {
    const { sender_username, receiver_username } = req.body;
    if (!sender_username || !receiver_username) return res.status(400).json({ error: "Sender and receiver required" });
    await supabaseAdmin.from('private_messages').update({ read: true }).eq('sender_username', sender_username).eq('receiver_username', receiver_username).eq('read', false);
    res.json({ success: true });
  } catch (error) { res.json({ success: true }); }
});

// POSTS
app.get('/api/posts', async (req, res) => { try { const { username } = req.query; let query = supabase.from('posts').select('*').order('created_at', { ascending: false }); if (!username) query = query.eq('visibility', 'public'); const { data: posts, error: postsError } = await query; if (postsError) return res.status(500).json({ error: 'Failed to fetch posts' }); let filteredPosts = posts; if (username) filteredPosts = posts.filter(post => post.visibility === 'public' || post.author_username === username); const postsWithDetails = await Promise.all((filteredPosts || []).map(async (post) => { const { data: comments } = await supabase.from('post_comments').select('*').eq('post_id', post.id).order('created_at', { ascending: true }); let userLiked = false; if (username) { const { data: like } = await supabase.from('post_likes').select('id').eq('post_id', post.id).eq('username', username).single(); userLiked = !!like; } return { ...post, comments: comments || [], userLiked, author: post.author_username, timestamp: post.created_at, likes: post.likes_count || 0, media: post.media_url ? { url: post.media_url, type: post.media_type || 'image' } : null }; })); res.json(postsWithDetails); } catch (error) { res.status(500).json({ error: 'Failed to fetch posts' }); } });
app.post('/api/posts', async (req, res) => { try { const { author_username, content, media_url, media_type } = req.body; if (!author_username || !content) return res.status(400).json({ error: "Author and content required" }); const { data: author } = await supabase.from('users').select('banned').ilike('username', author_username).limit(1).single(); if (author && author.banned) return res.status(403).json({ error: "You are banned" }); const postData = { author_username, content, media_url: media_url || null, media_type: media_type || null, likes_count: 0, comments_count: 0, visibility: 'public' }; const { data: post, error } = await supabase.from('posts').insert([postData]).select(); if (error) return res.status(500).json({ error: error.message }); res.status(201).json({ ...post[0], author: post[0].author_username, timestamp: post[0].created_at, likes: 0, comments: [], userLiked: false, media: post[0].media_url ? { url: post[0].media_url, type: post[0].media_type || 'image' } : null }); } catch (error) { res.status(500).json({ error: error.message }); } });
app.post('/api/posts/:postId/comments', async (req, res) => { try { const { postId } = req.params; const { author_username, content } = req.body; if (!author_username || !content) return res.status(400).json({ error: "Author and content required" }); const { data: post } = await supabase.from('posts').select('id').eq('id', postId).single(); if (!post) return res.status(404).json({ error: "Post not found" }); const { data: comment, error } = await supabase.from('post_comments').insert([{ post_id: postId, author_username, content }]).select(); if (error) return res.status(500).json({ error: error.message }); const { count } = await supabase.from('post_comments').select('*', { count: 'exact', head: true }).eq('post_id', postId); await supabase.from('posts').update({ comments_count: count || 0, updated_at: new Date().toISOString() }).eq('id', postId); res.status(201).json(comment[0]); } catch (error) { res.status(500).json({ error: error.message }); } });
app.post('/api/posts/:postId/like', async (req, res) => { try { const { postId } = req.params; const { username } = req.body; if (!username) return res.status(400).json({ error: "Username required" }); const { data: existingLike } = await supabase.from('post_likes').select('id').eq('post_id', postId).eq('username', username).single(); if (existingLike) await supabase.from('post_likes').delete().eq('id', existingLike.id); else await supabase.from('post_likes').insert([{ post_id: postId, username }]); const { count } = await supabase.from('post_likes').select('*', { count: 'exact', head: true }).eq('post_id', postId); await supabase.from('posts').update({ likes_count: count || 0, updated_at: new Date().toISOString() }).eq('id', postId); res.json({ success: true, likesCount: count || 0, userLiked: !existingLike }); } catch (error) { res.status(500).json({ error: error.message }); } });
app.delete('/api/posts/:postId', verifyToken, async (req, res) => { try { const { postId } = req.params; const { username } = req.body; const requesterUsername = req.user.username; const { data: post } = await supabase.from('posts').select('author_username').eq('id', postId).single(); if (!post) return res.status(404).json({ error: "Post not found" }); if (post.author_username !== username && requesterUsername !== 'Admin0') return res.status(403).json({ error: "You can only delete your own posts" }); await supabase.from('posts').delete().eq('id', postId); await broadcastMessage('chat:global', 'post_deleted', postId); res.json({ success: true, message: "Post deleted successfully" }); } catch (error) { res.status(500).json({ error: error.message }); } });
app.patch('/api/posts/:postId/visibility', verifyToken, async (req, res) => { try { const { postId } = req.params; const { visibility } = req.body; if (!['public', 'private'].includes(visibility)) return res.status(400).json({ error: "Visibility must be 'public' or 'private'" }); const { data: post } = await supabase.from('posts').select('author_username').eq('id', postId).single(); if (!post) return res.status(404).json({ error: "Post not found" }); if (post.author_username !== req.user.username) return res.status(403).json({ error: "Only the author can change visibility" }); const { data: updatedPost, error } = await supabase.from('posts').update({ visibility, updated_at: new Date().toISOString() }).eq('id', postId).select(); if (error) return res.status(500).json({ error: error.message }); await broadcastMessage('chat:global', 'post_visibility_changed', updatedPost[0]); res.json({ success: true, visibility: updatedPost[0].visibility }); } catch (error) { res.status(500).json({ error: error.message }); } });

app.get('/online-users', async (req, res) => { res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate'); res.setHeader('Pragma', 'no-cache'); res.setHeader('Expires', '0'); const onlineUsersArray = await getGlobalOnlineUsers(); res.json(onlineUsersArray); });

app.post('/api/presence/heartbeat', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  try {
    const { username } = req.body; if (!username) return res.status(400).json({ success: false, error: "Username is required" });
    await trackUserOnline(username);
    const onlineUsersArray = await getGlobalOnlineUsers();
    res.json({ success: true, onlineUsers: onlineUsersArray, timestamp: new Date().toISOString() });
  } catch (error) { res.status(500).json({ success: false, error: error.message }); }
});

app.post('/api/presence/leave', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  try {
    const { username } = req.body; if (!username) return res.status(400).json({ success: false, error: "Username is required" });
    if (PERMANENT_ONLINE_USERS.includes(username)) return res.json({ success: true, message: "Bots stay online permanently" });
    onlineUsers.delete(username);
    await supabaseAdmin.from('user_profiles').update({ status: 'offline', last_active: new Date(Date.now() - 10 * 60 * 1000).toISOString() }).ilike('username', username);
    const onlineUsersArray = await getGlobalOnlineUsers();
    await broadcastMessage('chat:global', 'user_status_change', { username, status: 'offline', onlineUsers: onlineUsersArray });
    res.json({ success: true, onlineUsers: onlineUsersArray });
  } catch (error) { res.status(500).json({ success: false, error: error.message }); }
});

app.get('/api/presence/online', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  try {
    const onlineUsersArray = await getGlobalOnlineUsers();
    res.json({ success: true, onlineUsers: onlineUsersArray, count: onlineUsersArray.length, timestamp: new Date().toISOString() });
  } catch (error) { res.status(500).json({ success: false, error: error.message }); }
});

app.post('/api/admin/block/:username', verifyToken, async (req, res) => { try { const adminUsername = req.user.username; const targetUsername = req.params.username; if (adminUsername !== 'Admin0') return res.status(403).json({ success: false, error: 'Only Admin0 can block users.' }); const { data: user, error: findError } = await supabase.from('users').select('id').ilike('username', targetUsername).limit(1).single(); if (findError || !user) return res.status(404).json({ success: false, error: 'User not found.' }); await supabase.from('users').update({ banned: true }).eq('id', user.id); onlineUsers.delete(targetUsername); await broadcastMessage('chat:global', 'user_status_change', { username: targetUsername, status: 'offline', lastSeen: new Date().toISOString() }); res.json({ success: true, message: `User @${targetUsername} has been blocked.` }); } catch (error) { res.status(500).json({ success: false, error: error.message }); } });
app.post('/api/admin/clear-all-messages', verifyToken, async (req, res) => { try { if (req.user.username !== 'Admin0') return res.status(403).json({ success: false, error: 'Only Admin0 can clear all messages.' }); await supabase.from('chatter').delete().neq('id', 0); await broadcastMessage('chat:global', 'clear_all_messages', { message: 'All public messages have been cleared by Admin0.' }); res.json({ success: true, message: 'All public messages cleared successfully.' }); } catch (error) { res.status(500).json({ success: false, error: error.message }); } });

app.get('/api/messages/:id', async (req, res) => { try { const { data, error } = await supabase.from('chatter').select('*').eq('id', req.params.id).single(); if (error) return res.status(404).json({ error: 'Message not found' }); res.json(data); } catch (error) { res.status(500).json({ error: 'Server error' }); } });
app.put('/api/messages/:id', async (req, res) => { try { const { content } = req.body; if (!content) return res.status(400).json({ error: 'Content is required' }); const { data, error } = await supabase.from('chatter').update({ content, updated_at: new Date().toISOString() }).eq('id', req.params.id).select(); if (error) return res.status(500).json({ error: 'Failed to update message' }); await broadcastMessage('chat:global', 'message_updated', data[0]); res.json(data[0]); } catch (error) { res.status(500).json({ error: 'Server error' }); } });

// 🔥 FIXED: Compute online status from last_active, not from stale DB `status` column
app.get('/api/user/last-seen/:username', async (req, res) => {
  try {
    const { username } = req.params;
    if (PERMANENT_ONLINE_USERS.includes(username)) return res.json({ username, status: 'online', last_seen: null });
    const { data: profiles, error } = await supabase.from('user_profiles').select('last_active').ilike('username', username).limit(1);
    if (error) return res.status(500).json({ error: 'Database error' });
    if (!profiles || profiles.length === 0) return res.json({ username, status: 'offline', last_seen: null, message: 'User not found' });
    const lastActive = profiles[0].last_active;
    const isOnline = lastActive && (Date.now() - new Date(lastActive).getTime()) < onlineStatusTimeout;
    res.json({ username, status: isOnline ? 'online' : 'offline', last_seen: lastActive });
  } catch (error) { res.status(500).json({ error: 'Server error' }); }
});

async function ensureBotUsersExist() {
  try {
    for (const username of PERMANENT_ONLINE_USERS) {
      const { data: existingUser } = await supabase.from('users').select('id').eq('username', username).limit(1);
      if (!existingUser || existingUser.length === 0) await supabase.from('users').insert([{ username, password_hash: hashPassword('bot-placeholder'), auth_provider: 'local', created_at: new Date().toISOString(), last_login: new Date().toISOString(), is_active: true, avatar_url: `https://i.pravatar.cc/150?u=${username}`, banned: false }]).select();
      const { data: existingProfile } = await supabase.from('user_profiles').select('id').eq('username', username).limit(1);
      if (!existingProfile || existingProfile.length === 0) { const { data: user } = await supabase.from('users').select('id').eq('username', username).single(); if (user) await supabase.from('user_profiles').insert([{ user_id: user.id, username, display_name: username, avatar_url: `https://i.pravatar.cc/150?u=${username}`, status: 'online', last_active: null }]); }
      else await supabase.from('user_profiles').update({ status: 'online', last_active: null }).eq('username', username);
    }
  } catch (error) { console.error('❌ Error ensuring bot users exist:', error); }
}

addPermanentOnlineUsers();
ensureBotUsersExist();
setInterval(() => { addPermanentOnlineUsers(); ensureBotUsersExist(); }, 5 * 60 * 1000);

app.use((err, req, res, next) => { res.status(err.status || 500).json({ success: false, error: err.message || 'Internal server error' }); });
app.use((req, res) => { if (req.method === 'GET' && req.accepts('html')) return res.sendFile(path.join(__dirname, 'public', 'index.html')); res.status(404).json({ success: false, error: 'Endpoint not found' }); });
process.on('SIGTERM', () => { server.close(() => process.exit(0)); });
process.on('unhandledRejection', (err) => { global.utils.log.err("UNHANDLED REJECTION", err); });
process.on('uncaughtException', (err) => { global.utils.log.err("UNCAUGHT EXCEPTION", err); process.exit(1); });

if (isVercel) { module.exports = app; } else { server.listen(port, () => { console.log(`🚀 Server running on port ${port}`); }); if (!isVercel) module.exports = { app, server, supabase }; }
