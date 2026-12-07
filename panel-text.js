// Groq-powered panel sender + simulated OS (v1.4) with a separate POST-only keyboard,
// a persistent simulated filesystem, a file manager and a much bigger terminal.
//
// DISPLAY TRANSMITTER (the only transmitter that receives display output):
//   URL:    https://YOUR-TUNNEL-URL/out
//   Method: GET or POST
//   Header: {"pass":"YOUR_PANEL_PASSWORD"}
//   This transmitter alone receives {"value":"........"} display frames.
//
// FOUR AUXILIARY KEYBOARD TRANSMITTERS (POST only; no display output is returned):
//   /keys/1  pins 1-8 = A B C D E F G H
//   /keys/2  pins 1-8 = I J K L M N O P
//   /keys/3  pins 1-8 = Q R S T U V W X
//   /keys/4  pins 1-8 = Y Z ENTER SPACE BACKSPACE . - /      (NEW: SPACE, BACKSPACE, dot, dash, slash)
// Each key is an independent input pin. Send the current 8-pin state in a POST body,
// e.g. {"value":"10000000"}; arrays and bare bit strings are also accepted.
// The server reacts only to 0 -> 1 transitions, so POST all zeros when the keys are released.
// All keyboard transmitters use the SAME pass header as the display transmitter.
//
// Individual POST endpoints also exist: /key/a ... /key/z, /key/enter, /key/space,
// /key/backspace, /key/dot, /key/dash, /key/slash with {"pressed":true/false}.
//
// RECOMMENDED TOTAL: 1 display transmitter + 4 keyboard banks = 5 transmitters.
//
// FILESYSTEM: every password has its own small filesystem, saved as JSON on the computer
// that runs this script (default: panel-data.json next to the script; change it with
// PANEL_DATA=/some/path.json). Filesystem lookup uses a SHA-256 password hash. The raw
// panel pass is held in server memory while the server runs so Admin can list it.
//
// SHARED FILES (NEW, stored on supabase.com):
//   Every file uploaded to the shared store is visible to EVERYONE on this server. You can
//   upload from the web page (section 6) or the API at any time, whatever mode (AI or OS) the
//   panel is in and whatever is on screen. In OS mode, the "browser" app and the terminal
//   commands browse / publish / pull / unpublish let people search and read everything.
//   API (all need the pass header):  GET /api/shared?q=text   GET /api/shared/NAME
//                                    POST /api/shared {name,content,by}   DELETE /api/shared/NAME
//   Needs SUPABASE_URL and SUPABASE_KEY (service_role key) - see the SQL at the SHARED FILES section.
//
// Setup:
//   npm install express
//   node panel-text-keyboard.js                 (Node 18+ required; uses fetch)
//   or: GROQ_API_KEY=gsk_... node panel-text-keyboard.js
//   cloudflared tunnel --url http://localhost:3000   (or ngrok http 3000)
//
// Output format: X S C5 C4 C3 C2 C1 C0; clear='10000000', idle='00000000'.

const express = require('express');
const nodeFs = require('fs');
const nodePath = require('path');
const crypto = require('crypto');
const net = require('net');

const app = express();

// ======================= ACCESS CONTROL =======================

const PASS_HEADER = 'pass';
const MAX_PASSWORD_CHARS = 200;

// ---- Client IP detection -------------------------------------------------------------
// Bans are only as good as the IP we see, so this is deliberately strict:
//   * One spelling per address: "::ffff:1.2.3.4" == "1.2.3.4", IPv6 is lower-cased/compressed.
//   * X-Forwarded-For is only believed when the TCP connection comes from a trusted proxy
//     (the tunnel agent on this computer: cloudflared / ngrok connect from localhost).
//     Anyone connecting directly cannot fake their IP with a header.
//   * A client can put anything at the START of X-Forwarded-For (the old code trusted the
//     first entry, so a banned person could dodge a ban with a fake header). Your proxy adds
//     the real address at the END, so that is the entry used. Behind more than one proxy,
//     set PANEL_PROXY_HOPS=2 (etc). Extra trusted proxy addresses: PANEL_TRUSTED_PROXIES=ip,ip
function normalizeIp(raw) {
  let ip = String(raw === undefined || raw === null ? '' : raw).trim().toLowerCase();
  const mapped = ip.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped) ip = mapped[1];
  if (net.isIPv6(ip)) {
    try { ip = new URL('http://[' + ip + ']/').hostname.slice(1, -1); } catch (_) { /* keep as typed */ }
  }
  return ip;
}

const isLoopbackIp = (ip) => ip === '::1' || /^127\./.test(ip);
// Tunnels / Docker / WSL often reach this server from a private address instead of localhost,
// which made every visitor look like the same (your own) address. Treat those as proxies too.
const isPrivateIp = (ip) => /^(10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip) || /^(fc|fd|fe80)/.test(ip);
const PROXY_HOPS = Math.max(1, Number(process.env.PANEL_PROXY_HOPS) || 1);
const TRUSTED_PROXIES = new Set(String(process.env.PANEL_TRUSTED_PROXIES || '')
  .split(',').map(normalizeIp).filter((x) => net.isIP(x)));
// On Render every request arrives through Render's own proxy (Cloudflare + load balancer), so the
// forwarded headers are always trusted there (Render sets RENDER=true). Elsewhere you can force this
// with PANEL_TRUST_PROXY=1 or turn it off with PANEL_TRUST_PROXY=0.
const ON_RENDER = !!process.env.RENDER;
const TRUST_ALL_PROXIES = process.env.PANEL_TRUST_PROXY === '1' || (ON_RENDER && process.env.PANEL_TRUST_PROXY !== '0');
const isTrustedProxy = (ip) => TRUST_ALL_PROXIES || isLoopbackIp(ip) || isPrivateIp(ip) || TRUSTED_PROXIES.has(ip);

// Accept "1.2.3.4", "1.2.3.4:5678", "[::1]:80" and plain IPv6; return '' if it is not an IP.
function parseHeaderIp(raw) {
  let v = String(raw || '').trim().replace(/^for=/i, '').replace(/^"|"$/g, '');
  const br = v.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (br) v = br[1];
  else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(v)) v = v.replace(/:\d+$/, '');
  v = normalizeIp(v);
  return net.isIP(v) ? v : '';
}

function clientIp(req) {
  const socketIp = normalizeIp(req.socket && req.socket.remoteAddress);
  if (!socketIp) return '?';
  if (!isTrustedProxy(socketIp)) return socketIp;        // direct connection: ignore headers
  // Headers set by the tunnel itself (cannot be forged by a visitor through Cloudflare / ngrok).
  const single = parseHeaderIp(req.headers['cf-connecting-ip'])
    || parseHeaderIp(req.headers['true-client-ip'])
    || parseHeaderIp(req.headers['x-real-ip']);
  if (single) return single;
  const hops = String(req.headers['x-forwarded-for'] || '')
    .split(',').map(parseHeaderIp).filter(Boolean);
  if (!hops.length) return socketIp;
  return hops[Math.max(0, hops.length - PROXY_HOPS)];
}

// One-time diagnostic: shows what the server sees for the first requests so a wrong IP can be traced.
let ipDebugLeft = 6;
app.use((req, _res, next) => {
  if (ipDebugLeft > 0 && req.path !== '/healthz' && process.env.PANEL_IP_DEBUG !== '0') {
    ipDebugLeft--;
    const h = req.headers;
    console.log('[ip-debug] ' + req.method + ' ' + req.path + ' socket=' + (req.socket && req.socket.remoteAddress)
      + ' cf=' + (h['cf-connecting-ip'] || '-') + ' xff=' + (h['x-forwarded-for'] || '-')
      + ' real=' + (h['x-real-ip'] || '-') + ' -> using ' + clientIp(req));
  }
  next();
});

// IP of the request being handled right now. Set only while a handler runs synchronously
// (see withRequestIp) so activity records made deep inside the OS code (terminal command,
// AI chat message) are attributed to whoever pressed the key, not to whichever IP happened
// to touch the panel last (usually the browser page that polls /api/status).
let currentIp = '';
function withRequestIp(req, fn) {
  if (!req) return fn();
  const previous = currentIp;
  currentIp = clientIp(req);
  try { return fn(); } finally { currentIp = previous; }
}

// Console lines that can be triggered from outside (scanners, error loops) go through this:
// the first one prints, repeats within the window are only counted, and the count is shown
// on the next line that does print.
const logThrottle = new Map();
function throttledLog(level, key, message, everyMs = 60000) {
  const now = Date.now();
  let s = logThrottle.get(key);
  if (!s) {
    s = { last: 0, suppressed: 0 };
    logThrottle.set(key, s);
    if (logThrottle.size > 500) logThrottle.delete(logThrottle.keys().next().value);
  }
  if (now - s.last < everyMs) { s.suppressed++; return; }
  const extra = s.suppressed ? ' (+' + s.suppressed + ' similar suppressed)' : '';
  s.last = now;
  s.suppressed = 0;
  console[level](message + extra);
}

// Never let Express, a tunnel or the game cache /out.
app.disable('etag');

// Health check for UptimeRobot / Render. Placed before every other middleware on purpose:
// it creates no panel, writes no log line, is never IP-banned and costs almost nothing.
// UptimeRobot: monitor type HTTP(s), URL https://YOUR-APP.onrender.com/healthz
// Render: Settings -> Health Check Path -> /healthz
app.all('/healthz', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.status(200).type('text/plain').send('ok');
});
app.use((req, res, next) => {
  if (req.path === '/out') res.set('Cache-Control', 'no-store');
  next();
});

// ---- Ban enforcement ---------------------------------------------------------------------
// A banned visitor gets NOTHING from the website side of this server:
//   * Browsers (Accept: text/html, or the page paths) get a plain "Access blocked" page with no
//     scripts, no panel and no links. Everything else (/out, /keys, /api...) gets a small 403 JSON.
//   * Ban evasion is closed off three ways:
//       1. IPv6 bans cover the whole /64 (a home connection hands out billions of addresses in
//          its /64, so switching address inside it no longer helps).
//       2. The block page plants a signed cookie. If that same browser shows up from a NEW IP
//          while the ban is still active, the new IP is banned too (same expiry, linked to the
//          original so Unban removes both). Admins with a valid session are exempt.
//       3. Hammering a banned IP is pointless: after BAN_FLOOD_LIMIT blocked requests inside
//          BAN_FLOOD_WINDOW_MS every further request gets a tiny plain 403 (no page, no cookie).
//          It is always a real 403, never a dropped connection, so tunnels never show a 502.
//   * The ban check runs before body parsing and every website route. Transmitter endpoints
//     (/out, /keys, /key, /keyboard, /letter) are exempt, so bans never interfere with the game.
const BAN_COOKIE = 'panel_blocked';
const BAN_FLOOD_WINDOW_MS = 10 * 1000;
const BAN_FLOOD_LIMIT = 30;
let BAN_SECRET = process.env.PANEL_BAN_SECRET || crypto.randomBytes(32).toString('hex');   // saved in the data file
const banFlood = new Map();

function banFloodTripped(ip) {
  const now = Date.now();
  let f = banFlood.get(ip);
  if (!f || now - f.start > BAN_FLOOD_WINDOW_MS) {
    f = { start: now, count: 0 };
    banFlood.set(ip, f);
    if (banFlood.size > 2000) banFlood.delete(banFlood.keys().next().value);
  }
  f.count++;
  return f.count > BAN_FLOOD_LIMIT;
}

const banSig = (body) => crypto.createHmac('sha256', BAN_SECRET).update(body).digest('base64url');
function banToken(key) {
  const body = Buffer.from(JSON.stringify({ k: key })).toString('base64url');
  return body + '.' + banSig(body);
}
function readBanToken(req) {
  const m = String(req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + BAN_COOKIE + '=([^;]+)'));
  if (!m) return null;
  const parts = m[1].split('.');
  if (parts.length !== 2) return null;
  const a = Buffer.from(parts[1]), b = Buffer.from(banSig(parts[0]));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;   // forged or edited cookie
  try {
    const k = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')).k;
    return typeof k === 'string' ? k : null;
  } catch (_) { return null; }
}
function banCookie(req, value, maxAgeSec) {
  const https = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  return BAN_COOKIE + '=' + value + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + maxAgeSec + (https ? '; Secure' : '');
}
function hasAdminSession(req) {
  const t = String(req.headers['x-admin-token'] || '').trim();
  const s = t && adminTokens.get(t);
  return !!(s && s.expiresAt > Date.now());
}
const escHtml = (x) => String(x).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function blockedPage(ban) {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">'
    + '<title>Access blocked</title><style>'
    + 'html,body{height:100%;margin:0}body{display:flex;align-items:center;justify-content:center;background:#14161b;color:#e8e8ea;font-family:system-ui,Segoe UI,Arial,sans-serif;text-align:center}'
    + 'main{max-width:30rem;padding:2rem}h1{font-size:1.6rem;margin:0 0 .8rem;color:#ff6b6b}p{line-height:1.5;color:#b9bcc4;margin:.4rem 0}'
    + '</style></head><body><main><h1>Access blocked</h1>'
    + '<p>' + escHtml(banMessage(ban)) + '</p>'
    + '<p>This block applies to the whole site. Reloading, retrying or changing network will not lift it.</p>'
    + '</main></body></html>';
}

// Transmitter endpoints (display + keyboards) are never touched by bans: the game keeps working
// exactly as before. Bans only apply to the website side (page, /api, /admin, /live ...).
const TRANSMITTER_PATHS = ['/out', '/keys', '/key', '/keyboard', '/letter'];
const isTransmitterPath = (path) => TRANSMITTER_PATHS.some((t) => path === t || path.startsWith(t + '/'));

app.use((req, res, next) => {
  if (isTransmitterPath(req.path)) return next();
  const ip = clientIp(req);
  let ban = isBanned(ip);

  // Same browser, new IP, ban still running -> extend the ban to the new IP.
  const tokenKey = readBanToken(req);
  if (!ban && tokenKey && !isLoopbackIp(ip) && !hasAdminSession(req)) {
    const origKey = findBanKey(tokenKey);
    const orig = origKey && peekBan(origKey);
    if (orig) {
      ban = {
        reason: ('Ban evasion (same browser as ' + origKey + ')' + (orig.reason ? ': ' + orig.reason : '')).slice(0, 200),
        by: 'auto', bannedAt: Date.now(), expiresAt: orig.expiresAt, linkedTo: origKey,
        blocked: 0, lastBlockedAt: 0, lastReportAt: 0, pendingReport: 0,
      };
      ipBans.set(ip, ban);
      const detail = 'Ban evasion: ' + ip + ' used the same browser as banned ' + origKey + ' - banned too';
      console.log('Ban: ' + detail);
      recordActivity(null, 'ban-evasion', detail, null);
      scheduleSave();
    } else {
      res.append('Set-Cookie', banCookie(req, '', 0));   // that ban is over: drop the cookie
    }
  }
  if (!ban) return next();

  noteBlockedRequest(ip, ban, req);   // counted and summarised, never logged once per request
  if (banFloodTripped(ip)) {            // spamming: skip the page and cookie work, send the cheapest possible 403
    res.set('Cache-Control', 'no-store');
    return res.status(403).type('text/plain').send('Blocked');
  }

  const key = findBanKey(ip) || ip;
  const left = ban.expiresAt ? Math.max(60, Math.ceil((ban.expiresAt - Date.now()) / 1000)) : 365 * 24 * 3600;
  res.set('Cache-Control', 'no-store');
  res.append('Set-Cookie', banCookie(req, banToken(key), left));
  if (ban.expiresAt) res.set('Retry-After', String(left));
  const wantsPage = /text\/html/.test(String(req.headers.accept || '')) || ['/', '/live', '/admin'].includes(req.path);
  if (wantsPage) return res.status(403).type('html').send(blockedPage(ban));
  res.status(403).json({
    value: '00000000',                // keeps the game transmitter's response shape valid
    error: banMessage(ban),
    banned: true,
  });
});

// /out reads the body as raw text whatever the Content-Type is (see readInputBits).
app.use(['/out', '/keys', '/key', '/keyboard', '/letter'], express.text({ type: () => true }));
app.use(express.json());

function givenPassword(req) {
  const v = req.headers[PASS_HEADER];
  const raw = Array.isArray(v) ? String(v[0] || '') : (v === undefined || v === null ? '' : String(v));
  return raw.trim();
}

const PORT = Number(process.env.PORT) || 3000;

// Routine polling endpoints (/out and /api/status) deliberately do not write
// per-request console lines or activity-feed entries. Enable this only when
// diagnosing keyboard transmitter payloads: PANEL_DEBUG_KEYBOARD=1.
const DEBUG_KEYBOARD_REQUESTS = process.env.PANEL_DEBUG_KEYBOARD === '1';

// ======================= SETTINGS =======================

// Which clock circuit you have in the game (see the preset table below).
//   'pulse-fast' / 'pulse-safe' (simple circuit): code-0 gap needed between every pair
//           of characters. 'pulse-fast' = 2 polls per character, 'pulse-safe' = 4.
//   'loop'  (the original free-running clock). Frames are sent once.
//   'change' / 'change-safe': gap only needed between identical letters.
const CIRCUIT = 'pulse-fast';
const PRESETS = {
  'pulse-fast': { CHAR_FRAMES: 1, GAP: 'always', GAP_FRAMES: 1, CLEAR_WAIT: 1 },
  'pulse-safe': { CHAR_FRAMES: 3, GAP: 'always', GAP_FRAMES: 3, CLEAR_WAIT: 1 },
  change: { CHAR_FRAMES: 1, GAP: 'repeats', GAP_FRAMES: 1, CLEAR_WAIT: 1 },
  'change-safe': { CHAR_FRAMES: 2, GAP: 'repeats', GAP_FRAMES: 2, CLEAR_WAIT: 1 },
  loop: { CHAR_FRAMES: 1, GAP: 'repeats', GAP_FRAMES: 1, CLEAR_WAIT: 1 },
  turbo: { CHAR_FRAMES: 1, GAP: 'never', GAP_FRAMES: 0, CLEAR_WAIT: 0 },
};
const { CHAR_FRAMES, GAP, GAP_FRAMES } = PRESETS[CIRCUIT];

// Every text send starts with a clear frame (first bit = 1, code bits 0000000)
const CLEAR_BEFORE_TEXT = true;

// Clear frame is held this many polls, then this many code-0 polls are sent
// so the reset can finish before the first letter. Raise if you still get junk.
const CLEAR_HOLD = 1;
const CLEAR_SETTLE = 1;

// ---- Show the user's message on the panel before the reply (AI mode) ----
const SHOW_INPUT = true;

// How many characters fit on ONE row of your panel before it wraps. The OS also uses
// this as its screen width. If that is wrong: send "abcdefghijklmnop" from Manual tools,
// count the letters on the first row, and put that number here.
const CHARS_PER_ROW = 16;

// If your in-game panel has a code that moves the cursor to the next line,
// put it here (0-127) and padding is skipped. Leave null otherwise.
// A row that is exactly full is not followed by a new-line code (the panel wraps by itself).
const NEWLINE_CODE = null;

const ECHO_MAX_CHARS = 16;
const ECHO_PREFIX = '(▶';
const ECHO_SUFFIX = ')';
const ECHO_GAP = null;

function separatorCodes(usedChars) {
  if (ECHO_GAP !== null) return Array(ECHO_GAP).fill(SPACE_CODE);
  return lineBreakCodes(usedChars);
}

// Codes that move the cursor to the start of the next row
function lineBreakCodes(usedChars) {
  if (NEWLINE_CODE !== null) {
    return usedChars > 0 && CHARS_PER_ROW && usedChars % CHARS_PER_ROW === 0 ? [] : [NEWLINE_CODE & 127];
  }
  if (!CHARS_PER_ROW || usedChars === 0) return [];
  const pad = (CHARS_PER_ROW - (usedChars % CHARS_PER_ROW)) % CHARS_PER_ROW;
  return Array(pad).fill(SPACE_CODE);
}

// Code sent for a space: 63 = 0111111, which is blank in the character table
const SPACE_CODE = 63;

// Flip if the game reads the 8-bit string in the opposite direction
const REVERSE_BITS = false;

// Set true if a PRESSED button reads as 0 instead of 1 (active-low wiring).
const PINS_ACTIVE_LOW = false;

// ---- AI-mode control pins, read from the value the transmitter POSTs to /out ----
const PIN_INTERRUPT = 0;
const PIN_REDO = 1;

// true = an interrupt also clears the panel; false = the half-drawn text stays.
const INTERRUPT_CLEARS_SCREEN = false;

// Per-character overrides, as full 7-bit codes (0-127).
const CUSTOM = { 'Î': 113 };

// ======================= GROQ SETTINGS =======================

let groqKey = String(process.env.GROQ_API_KEY || '').trim();

const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODELS_URL = 'https://api.groq.com/openai/v1/models';

// Reasoning model: uses max_completion_tokens and reasoning_effort 'low'.
const GROQ_MODEL = 'openai/gpt-oss-20b';

const REPLY_SOFT_CHARS = 48;
const REPLY_HARD_CHARS = 120;
const COMPLETION_TOKENS = 2048;   // room for hidden reasoning + the visible reply
const MAX_INPUT_CHARS = 300;      // don't forward huge prompts

const MAX_HISTORY_TURNS = 10;

// ======================= PROMPT (CUSTOMIZABLE) =======================

const DEFAULT_PERSONA =
  'You write replies for a 16x16 LED matrix panel that can only show a single line. ' +
  'You are continuing a conversation, so use earlier turns when they help. ';

const PANEL_RULES =
  'Always finish your reply: write complete words and complete sentences, never stop mid-word or mid-sentence. ' +
  'Answer the latest user message in as few characters as possible: normally 1 to 5 words ' +
  '(under 25 characters). Only go a little longer (never more than 48 characters) when the ' +
  'answer truly cannot be shorter. If the answer would be too long, shorten the wording ' +
  'instead of cutting it off. ' +
  'Reply with plain text on one line: no emojis, no markdown, no quotes, no explanations. ' +
  'Use only letters, digits, spaces and the characters . , ! ? - = / : ; ( ) + _ \' and accented letters.';

const MAX_PROMPT_CHARS = 2000;

const INITIAL_PROMPT = String(process.env.PANEL_PROMPT || '').trim().slice(0, MAX_PROMPT_CHARS) || null;

const SHORTEN_PROMPT =
  'That answer was cut off or too long. Reply again with the complete answer in under 48 characters. ' +
  'Keep complete words and complete sentences; shorten the wording instead of cutting anything off.';

// The OS "ai chat" app has a bigger screen (several rows), so it may answer a bit longer.
const OS_PERSONA =
  'You write replies for a small text screen that is 16 characters wide and a few rows tall. ' +
  'You are continuing a conversation, so use earlier turns when they help. ';

const OS_RULES =
  'Always finish your reply: write complete words and complete sentences, never stop mid-word or mid-sentence. ' +
  'Answer the latest user message briefly: one or two short sentences, never more than 100 characters. ' +
  'Reply with plain text: no emojis, no markdown, no quotes, no lists, no explanations. ' +
  'Use only letters, digits, spaces and the characters . , ! ? - = / : ; ( ) + _ \' and accented letters.';

const OS_SHORTEN_PROMPT =
  'That answer was cut off or too long. Reply again with the complete answer in under 100 characters. ' +
  'Keep complete words and complete sentences; shorten the wording instead of cutting anything off.';

// ======================= TRANSMITTERS =======================
//
// One transmitter per distinct "pass" header value.

const transmitters = new Map(); // password -> live transmitter state
// Retain every distinct panel password seen during this server run so Admin can still
// see the full roster even after an idle transmitter's live state is pruned.
const knownPanels = new Map(); // password -> { firstSeenAt, lastUsedAt, lastIp, mode }
const TRANSMITTER_IDLE_MS = 12 * 60 * 60 * 1000; // live state is dropped after 12 h idle; roster remains
// (The saved filesystem is NOT dropped with the transmitter; it lives in the data file.)

function makeTransmitter(password) {
  return {
    password,
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
    lastPollAt: 0,

    // ---- output ----
    queue: [],
    last: { clear: 0, code: 0 },     // the last frame sent (shown on the page)
    held: null,                      // held 8-bit string for wiring tests
    sentLog: [],                     // characters put on the pins, newest last
    prevSent: { clear: 0, code: 0 },

    // ---- input (pins) ----
    prevIn: null,
    lastIn: null,
    keyBankPrev: new Map(),       // POST-only auxiliary keyboard banks
    directKeyPrev: new Map(),     // optional one-endpoint-per-key inputs
    keyBankLastFire: new Map(),   // repeat timing for keys in each keyboard bank
    keyBankLastPost: new Map(),   // when each keyboard bank last POSTed
    directKeyLastFire: new Map(), // repeat timing for individual-key endpoints
    lastKeyboardKey: '',
    lastKeyboardRequest: null,
    lastRaw: '',                     // what the game sent, for diagnostics
    lastAction: '',
    lastActionText: '',              // same text without the timestamp (used in the activity feed)
    keyActivity: null,               // the typing burst currently being merged into one activity line
    lastIp: '',                      // most recent IP seen for this panel (admin view)
    keyLog: [],                      // every keypress sent to this panel (admin view)

    // ---- mode: 'ai' (Groq text sender) or 'os' (simulated OS) ----
    mode: DEFAULT_MODE,
    os: makeOS(),
    fsKey: '',

    // ---- conversation ----
    history: [],                 // model-facing role/content records
    messageMeta: [],             // parallel metadata; keeps IPs out of Groq API payloads
    lastUserMessage: '',
    lastUserIp: '',

    // ---- AI ----
    chatBusy: false,
    chatGen: 0,
    customPrompt: INITIAL_PROMPT,
    appendRules: true,

    // ---- diagnostics ----
    pollLog: [],                     // timestamps of the last 10 s of /out requests
    pollClients: new Map(),          // ip / agent -> count
    pollTotal: 0,
    outRejected: 0,
    outLastOk: null,
  };
}

function getTransmitter(password) {
  const now = Date.now();
  let t = transmitters.get(password);
  if (!t) {
    t = makeTransmitter(password);
    transmitters.set(password, t);
  }
  t.lastUsedAt = now;
  let known = knownPanels.get(password);
  if (!known) {
    known = { firstSeenAt: now, lastUsedAt: now, lastIp: '', mode: t.mode };
    knownPanels.set(password, known);
  } else {
    known.lastUsedAt = now;
    known.mode = t.mode;
  }
  return t;
}

// A panel is normally touched from several IPs at once: the game (display + keyboards) and
// your browser (page polls /api/status twice a second). The old code logged "IP changed" every
// time the latest IP flipped, i.e. several times per second. Now every IP a panel has used is
// remembered (newest last, max MAX_PANEL_IPS) and only a NEW address is logged.
const MAX_PANEL_IPS = 10;
function rememberPanelRequest(t, req) {
  if (!t) return;
  const now = Date.now();
  let known = knownPanels.get(t.password);
  if (!known) {
    known = { firstSeenAt: t.createdAt || now, lastUsedAt: now, lastIp: '', mode: t.mode };
    knownPanels.set(t.password, known);
  }
  known.lastUsedAt = now;
  known.mode = t.mode;
  if (!req) return;
  const ip = clientIp(req);
  if (!ip || ip === '?') return;
  if (!(known.ips instanceof Map)) known.ips = new Map();   // ip -> last seen (ms)
  const isNew = !known.ips.has(ip);
  known.ips.delete(ip);
  known.ips.set(ip, now);
  while (known.ips.size > MAX_PANEL_IPS) known.ips.delete(known.ips.keys().next().value);
  known.lastIp = ip;
  t.lastIp = ip;
  if (isNew) {
    recordActivity(t, 'connection', known.ips.size > 1 ? 'Panel used from a new IP address' : 'Panel connected', req);
  }
}

function pruneTransmitters() {
  const now = Date.now();
  for (const [pass, t] of transmitters) {
    const last = Math.max(t.lastUsedAt || 0, t.lastPollAt || 0);
    if (now - last > TRANSMITTER_IDLE_MS) transmitters.delete(pass);
  }
}
const pruneTimer = setInterval(pruneTransmitters, 60 * 60 * 1000);
if (pruneTimer.unref) pruneTimer.unref();

// Every /api call must carry the pass header.
app.use('/api', (req, res, next) => {
  const password = givenPassword(req);
  if (!password) {
    return res.status(403).json({
      error: 'Send a "' + PASS_HEADER + ': your-password" header.',
      needPassword: true,
    });
  }
  if (password.length > MAX_PASSWORD_CHARS) {
    return res.status(400).json({ error: 'Password too long (max ' + MAX_PASSWORD_CHARS + ' characters).' });
  }
  req.transmitter = getTransmitter(password);
  rememberPanelRequest(req.transmitter, req);
  const isSharedInteraction = req.path === '/shared' || req.path.startsWith('/shared/');
  if (req.method !== 'GET' || isSharedInteraction) {
    // Keys typed on the web page are recorded (merged into one line per typing burst) by
    // logKey() when the key reaches the OS, so they are not also logged here one by one.
    const webTyping = req.path === '/os/key' && WEB_KEYBOARD_KEYS.has(normalizeKeyboardKey(req.body && req.body.key));
    const fullText = req.path === '/chat' ? 'Chat message: ' + String((req.body && req.body.message) || '') : undefined;
    if (!webTyping) recordActivity(req.transmitter, 'web-control', describeApiActivity(req), req, fullText);
  }
  next();
});

// ======================= CHARACTER TABLE =======================
// Index = the 7-bit code (shift is the top bit). '' = blank or unassigned.

const CHARS = [
  // 0-31
  '', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n', 'o',
  'p', 'q', 'r', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z', '1', '2', '3', '4', '5',
  // 32-63
  '6', '7', '8', '9', '0', '-', '=', '.', ',', ';', '/', 'à', 'â', 'ç', 'è', 'é',
  'ê', 'î', 'ï', 'û', '|', '', '', '"', '🟧', '🟨', '🟩', '🟦', '🟪', '⬜', '▶', '',
  // 64-95 (shift on)
  '', 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O',
  'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z', '!', '@', '#', '$', '%',
  // 96-127 (shift on)
  '?', '&', '*', '(', ')', '_', '+', '', "'", ':', '~', 'À', 'Â', 'Ç', 'È', 'É',
  'Ê', 'Ì', 'Ï', 'Û', '¦', '', '', '^', '', '', '█', '➡', '⬅', '⬆', '⬇', '',
];

const LOOKUP = new Map();
CHARS.forEach((ch, code) => {
  if (ch !== '' && !LOOKUP.has(ch)) LOOKUP.set(ch, code);
});

function encode(ch) {
  if (ch === ' ' || ch === '\t') return SPACE_CODE;
  if (CUSTOM[ch] !== undefined) return CUSTOM[ch] & 127;
  const code = LOOKUP.get(ch);
  return code !== undefined ? code : LOOKUP.get('?'); // unknown characters become '?'
}

function glyph(code) {
  if (code === 0) return '(nothing)';
  return CHARS[code] || '(blank)';
}

// ======================= OUTPUT HELPERS =======================

function bin8(n) {
  const s = (n & 255).toString(2).padStart(8, '0');
  return REVERSE_BITS ? s.split('').reverse().join('') : s;
}
const toValue = (f) => bin8((f.clear << 7) | (f.code & 127));

const blank = () => ({ clear: 0, code: 0 });
const times = (f, count) => Array.from({ length: count }, () => ({ ...f }));

function clearFrames() {
  return [...times({ clear: 1, code: 0 }, CLEAR_HOLD), ...times(blank(), CLEAR_SETTLE)];
}

// Each character is held for CHAR_FRAMES polls, with a code-0 gap where the preset asks
// for one. Reads t.queue / t.last so a gap is inserted correctly when frames are
// appended to an already non-empty queue.
function buildFrames(t, codes) {
  const out = [];
  let prev = t.queue.length ? t.queue[t.queue.length - 1].code : t.last.code;
  for (const code of codes) {
    const needGap = prev !== 0 && (GAP === 'always' || (GAP === 'repeats' && prev === code));
    if (needGap) out.push(...times(blank(), GAP_FRAMES));
    out.push(...times({ clear: 0, code }, CHAR_FRAMES));
    prev = code;
  }
  return out;
}

// ---- Poll diagnostics ----

function notePoll(t, req) {
  const now = Date.now();
  t.pollTotal++;
  t.pollLog.push(now);
  while (t.pollLog.length && now - t.pollLog[0] > 10000) t.pollLog.shift();
  const ip = clientIp(req);
  rememberPanelRequest(t, req);
  const who = ip + ' / ' + String(req.headers['user-agent'] || 'no-agent').slice(0, 40);
  t.pollClients.set(who, (t.pollClients.get(who) || 0) + 1);
  if (t.pollClients.size > 20) t.pollClients.delete(t.pollClients.keys().next().value);
}

function pollStats(t) {
  const now = Date.now();
  while (t.pollLog.length && now - t.pollLog[0] > 10000) t.pollLog.shift();
  let maxGap = 0;
  for (let i = 1; i < t.pollLog.length; i++) maxGap = Math.max(maxGap, t.pollLog[i] - t.pollLog[i - 1]);
  return {
    perSec: t.pollLog.filter((ts) => now - ts <= 1000).length,
    maxGapMs: maxGap,
    agoMs: t.pollLog.length ? now - t.pollLog[t.pollLog.length - 1] : null,
    total: t.pollTotal,
    clients: Array.from(t.pollClients.entries()).map(([k, v]) => v + 'x ' + k),
  };
}

// ---- Sent log: the characters the server actually put on the pins, newest last ----
function noteSent(t, frame) {
  if (frame.clear && !t.prevSent.clear) {
    t.sentLog.push('[CLR]');
  } else if (!frame.clear && frame.code !== 0 && frame.code !== t.prevSent.code) {
    t.sentLog.push(frame.code === SPACE_CODE ? '·' : (CHARS[frame.code] || '<' + frame.code + '>'));
  }
  while (t.sentLog.length > 80) t.sentLog.shift();
  t.prevSent = frame;
}

// ---- Input pins ----

// Read a keyboard pin snapshot from Build Logic's different possible POST formats.
// Accepted examples: {"value":"10000000"}, bare 10000000, value=10000000,
// [1,0,0,0,0,0,0,0], {"pin1":1,...}, and JSON numeric bitmasks 0..255.
function readInputBits(req) {
  let value;
  const raw = req.body;
  const pick = (obj) => {
    if (!obj || typeof obj !== 'object') return undefined;
    if (Array.isArray(obj)) return obj;
    const direct = obj.value ?? obj.bits ?? obj.input ?? obj.pins ?? obj.state ?? obj.outputs;
    if (direct !== undefined) return direct;
    const pinKeys = ['pin1','pin2','pin3','pin4','pin5','pin6','pin7','pin8'];
    if (pinKeys.some(k => obj[k] !== undefined)) return pinKeys.map(k => obj[k] ?? 0);
    const numericKeys = ['1','2','3','4','5','6','7','8'];
    if (numericKeys.some(k => obj[k] !== undefined)) return numericKeys.map(k => obj[k] ?? 0);
    return undefined;
  };

  if (raw && typeof raw === 'object') {
    value = pick(raw);
  } else if (typeof raw === 'string' && raw.trim()) {
    const body = raw.trim();
    try {
      const parsed = JSON.parse(body);
      value = (parsed && typeof parsed === 'object') ? pick(parsed) : parsed;
    } catch (_) {
      // Form body, comma/space-separated pins, or a literal bit string.
      try {
        const params = new URLSearchParams(body);
        value = params.get('value') ?? params.get('bits') ?? params.get('input') ?? params.get('pins') ?? params.get('state');
      } catch (_) {}
      if (value === undefined || value === null) {
        const named = body.match(/(?:value|bits|input|pins|state)\s*[:=]\s*[\"']?([01]{1,8})/i);
        if (named) value = named[1];
        else if (/^[01]{1,8}$/.test(body)) value = body;
        else if (/^[01](?:[\s,;]+[01]){1,7}$/.test(body)) value = body.split(/[\s,;]+/);
        else {
          const embedded = body.match(/(?:^|[^0-9])([01]{8})(?:$|[^0-9])/);
          if (embedded) value = embedded[1];
        }
      }
    }
  }

  if (value === undefined || value === null) {
    value = req.query.value ?? req.query.bits ?? req.query.input ?? req.query.pins ?? req.query.state;
  }
  if (value === undefined || value === null) return null;

  let bits;
  if (Array.isArray(value)) {
    if (value.length < 1 || value.length > 8) return null;
    const pinValues = value.map(v => {
      if (v === true || v === 1 || v === '1' || String(v).toLowerCase() === 'true' || String(v).toLowerCase() === 'on') return '1';
      if (v === false || v === 0 || v === '0' || v === null || v === undefined || String(v).toLowerCase() === 'false' || String(v).toLowerCase() === 'off') return '0';
      return '?';
    });
    if (pinValues.includes('?')) return null;
    bits = pinValues.join('').padEnd(8, '0');
  } else if (typeof value === 'object' && value !== null) {
    return null;
  } else if (typeof value === 'boolean') {
    bits = (value ? '1' : '0') + '0000000';
  } else if (typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 0 && value <= 255) {
    bits = value.toString(2).padStart(8, '0');
  } else {
    const str = String(value).trim();
    if (/^[01]{1,8}$/.test(str)) bits = str.padEnd(8, '0');
    else if (/^[01](?:[\s,;]+[01]){1,7}$/.test(str)) bits = str.split(/[\s,;]+/).join('').padEnd(8, '0');
    else if (/^(?:0|[1-9]\d{0,2})$/.test(str) && Number(str) <= 255) bits = Number(str).toString(2).padStart(8, '0');
    else return null;
  }

  if (PINS_ACTIVE_LOW) bits = bits.replace(/[01]/g, b => b === '0' ? '1' : '0');
  return REVERSE_BITS ? bits.split('').reverse().join('') : bits;
}

function noteAction(t, text) {
  const now = Date.now();
  t.lastActionText = text;
  t.lastAction = new Date(now).toLocaleTimeString() + '.' + String(now % 1000).padStart(3, '0') + ' ' + text;
}

// INTERRUPT: stop whatever is being drawn and forget any answer still being written.
function interruptResponse(t) {
  abandonChat(t);      // a Groq call still in flight is discarded when it returns
  t.queue = [];
  if (INTERRUPT_CLEARS_SCREEN) t.queue.push(...clearFrames());
  noteAction(t, 'INTERRUPT');
}

// REDO: ask the AI again about the last message and draw the new answer.
function redoResponse(t) {
  if (!groqKey) return noteAction(t, 'REDO ignored (no key)');
  if (!t.lastUserMessage) return noteAction(t, 'REDO ignored (nothing to redo)');
  if (t.chatBusy) return noteAction(t, 'REDO ignored (still working)');
  t.queue = []; // stop drawing the old answer right away
  noteAction(t, 'REDO');
  runChat(t, t.lastUserMessage, true, t.lastUserIp || currentIp).catch((e) => {
    noteAction(t, 'REDO failed: ' + e.message);
    console.error('Redo failed:', e.message);
  });
}

// AI and OS controls use rising edges. OS mode can optionally use the power pin's
// falling edge for a latching power switch; ordinary button releases are ignored.
function handleControlPins(t, bits) {
  t.lastIn = bits;
  let osActionHandled = false;
  if (t.mode === 'os') {
    osActionHandled = osPins(t, bits); // OS edge detection handles its own baseline
  } else if (t.prevIn !== null) {
    const rose = (i) => bits[i] === '1' && t.prevIn[i] === '0';
    if (rose(PIN_INTERRUPT)) interruptResponse(t);
    if (rose(PIN_REDO)) redoResponse(t);
  }
  // AI mode: the first POST only sets the baseline, so a pin that is already high at
  // start does nothing. (OS mode already handled the first POST inside osPins.)
  t.prevIn = bits;
  return osActionHandled;
}

// The game calls this. The pass header chooses the transmitter. Pins can come from a
// POST body or from ?value= on a GET; either way they are handled first.
function outHandler(req, res) {
  const password = givenPassword(req);
  if (!password) {
    return res.status(403).json({ error: 'Send a "' + PASS_HEADER + ': your-password" header.' });
  }
  if (password.length > MAX_PASSWORD_CHARS) {
    return res.status(400).json({ error: 'Password too long (max ' + MAX_PASSWORD_CHARS + ' characters).' });
  }
  const t = getTransmitter(password);
  t.outLastOk = Date.now();
  t.lastPollAt = Date.now();
  // Poll statistics are kept in memory for the status UI; do not console-log
  // every GET /out request (panels may poll several times per second).
  notePoll(t, req);

  // Remember what the game sent, for the diagnostics on the page.
  let rawSent = '';
  if (typeof req.body === 'string') rawSent = req.body;
  else if (req.body && typeof req.body === 'object') rawSent = JSON.stringify(req.body);
  if (!rawSent && req.query.value !== undefined) rawSent = '?value=' + String(req.query.value);
  t.lastRaw = rawSent;

  // Read the current transmitter input snapshot.
  const bits = readInputBits(req);
  let osButtonHandled = false;
  const previousAction = t.lastAction;

  if (bits !== null) {
    osButtonHandled = withRequestIp(req, () => handleControlPins(t, bits));
    if (t.lastAction && (t.lastAction !== previousAction || osButtonHandled)) {
      recordActivity(t, 'panel-control', t.lastActionText || t.lastAction, req);
    }
  } else {
    // A poll with no input payload is the transmitter's released/idle state.
    // Reset only the edge-detection baseline: do NOT call osKey and do NOT
    // interpret this as a falling-edge press.
    t.prevIn = '00000000';
    t.lastIn = '00000000';
  }

  if (t.held !== null) return res.json({ value: t.held });

  // A transmitter POST both delivers the button state and receives the next display
  // frame. Do not send the clear pulse in that same response: return one idle frame for
  // the input poll, leaving the clear + redraw sequence at the front of the queue for
  // the NEXT poll.
  if (osButtonHandled) {
    const frame = blank();
    t.last = frame;
    noteSent(t, frame);
    return res.json({ value: toValue(frame) });
  }

  const frame = t.queue.length ? t.queue.shift() : blank(); // empty: always 00000000
  t.last = frame;
  noteSent(t, frame);
  res.json({ value: toValue(frame) });
}

app.route('/out').get(outHandler).post(outHandler);

// ======================= GROQ HELPERS =======================

function requireKey(res) {
  if (groqKey) return true;
  res.status(409).json({ error: 'No Groq API key set yet. Paste your gsk_... key on the page first.' });
  return false;
}

// Only what the panel can safely draw (no # * | ~ ^ blocks or arrows)
const REPLY_ALLOWED = new Set(Array.from(
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 .,!?-=/:;()+_'\"àâçèéêîïûÀÂÇÈÉÊÌÎÏÛ"
));

const PUNCT_MAP = { '’': "'", '‘': "'", '“': '"', '”': '"', '–': '-', '—': '-', '…': '...' };

function normalizeText(text) {
  let out = '';
  for (const ch of String(text)) out += PUNCT_MAP[ch] !== undefined ? PUNCT_MAP[ch] : ch;
  return out.replace(/\uFE0F/g, '').replace(/\s/g, ' ');
}

function cleanReply(text) {
  const out = [];
  for (let ch of Array.from(normalizeText(text))) {
    if (!REPLY_ALLOWED.has(ch)) {
      ch = ch.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); // ö -> o
      if (ch.length !== 1 || !REPLY_ALLOWED.has(ch)) continue;
    }
    out.push(ch);
  }
  return out.join('').replace(/\s+/g, ' ').trim();
}

// Last-resort length cap. Cuts at a word boundary so a word is never split.
function finalizeReply(text, hard = REPLY_HARD_CHARS) {
  let t = cleanReply(text);
  if (t.length <= hard) return t;
  let cut = t.slice(0, hard);
  const space = cut.lastIndexOf(' ');
  if (space > 0) cut = cut.slice(0, space);
  return cut.trim();
}

// Two chat styles: the one-line AI mode, and the roomier OS "ai chat" app.
const PANEL_CHAT = { persona: DEFAULT_PERSONA, rules: PANEL_RULES, hardChars: REPLY_HARD_CHARS, shorten: SHORTEN_PROMPT };
const OS_CHAT = { persona: OS_PERSONA, rules: OS_RULES, hardChars: 110, shorten: OS_SHORTEN_PROMPT };

function currentSystemPrompt(t, style = PANEL_CHAT) {
  const persona = t.customPrompt !== null ? t.customPrompt : style.persona;
  if (t.customPrompt === null || t.appendRules) return persona.trim() + ' ' + style.rules;
  return persona.trim();
}

async function groqCall(messages, maxTokens = COMPLETION_TOKENS) {
  const r = await fetch(GROQ_CHAT_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + groqKey,
    },
    signal: AbortSignal.timeout(30000),
    body: JSON.stringify({
      model: GROQ_MODEL,
      temperature: 0.3,
      max_completion_tokens: maxTokens,
      reasoning_effort: 'low',
      stream: false,
      messages,
    }),
  });

  if (!r.ok) {
    const body = await r.text().catch(() => '');
    throw new Error('Groq ' + r.status + (r.status === 401 ? ' (key rejected)' : '') + ': ' + body.slice(0, 200));
  }

  const data = await r.json();
  const choice = (data.choices && data.choices[0]) || {};
  const msg = choice.message || {};
  return {
    content: String(msg.content || '').replace(/\uFE0F/g, '').replace(/\s+/g, ' ').trim(),
    finishReason: choice.finish_reason || 'stop',
  };
}

async function askGroq(t, message, hist = t.history, style = PANEL_CHAT) {
  const base = [
    { role: 'system', content: currentSystemPrompt(t, style) },
    ...hist,
    { role: 'user', content: message },
  ];

  const RETRY_LIMIT = 2;
  let messages = base;
  let lastContent = '';
  let attempts = 0;

  while (attempts <= RETRY_LIMIT) {
    const { content, finishReason } = await groqCall(messages);
    lastContent = content;
    const clean = finalizeReply(content, style.hardChars);

    const cutByTokens = finishReason === 'length';
    const tooLong = clean.length > style.hardChars || content.length > style.hardChars;

    if (!cutByTokens && !tooLong && clean) {
      return clean; // complete and within bounds
    }

    if (attempts === RETRY_LIMIT) break;
    attempts++;

    messages = [
      ...base,
      { role: 'assistant', content: content || '(no visible text)' },
      { role: 'user', content: style.shorten },
    ];

    if (cutByTokens) {
      messages.push({ role: 'user', content: 'Use very few words so the whole answer fits.' });
    }
  }

  const clean = finalizeReply(lastContent, style.hardChars);
  if (!clean) throw new Error('Model returned no usable text. Try again.');
  return clean;
}

// ======================= CONVERSATION HELPERS =======================

function pushHistory(t, role, content, ip = '') {
  if (role === 'user') {
    const known = knownPanels.get(t.password);
    if (known) known.messages = (known.messages || 0) + 1;
  }
  if (!Array.isArray(t.messageMeta)) t.messageMeta = [];
  // Keep metadata aligned with any history created before this feature was added.
  while (t.messageMeta.length < t.history.length) t.messageMeta.push({ ip: '', at: 0 });
  t.history.push({ role, content });
  t.messageMeta.push({ ip: role === 'user' ? String(ip || '') : '', at: Date.now() });
  const cap = MAX_HISTORY_TURNS * 2;
  if (t.history.length > cap) {
    const excess = t.history.length - cap;
    t.history = t.history.slice(excess);
    t.messageMeta = t.messageMeta.slice(excess);
  }
}

function abandonChat(t) {
  t.chatGen++;
  t.chatBusy = false;
}

function clearHistory(t) {
  t.history = [];
  t.messageMeta = [];
  t.lastUserMessage = ''; // nothing left to redo
  t.lastUserIp = '';
  abandonChat(t);         // an answer still being written must not bring it back
}

// Ask the AI and put the exchange on the panel. Used by the web page (/api/chat) and
// by the REDO pin. redo = true replaces the last exchange instead of adding a new one.
async function runChat(t, message, redo = false, messageIp = '') {
  const myGen = ++t.chatGen;
  t.chatBusy = true;
  const senderIp = String(messageIp || currentIp || '').trim();
  const base = redo ? t.history.slice(0, -2) : t.history; // redo: leave out the old answer
  const baseMeta = redo ? (t.messageMeta || []).slice(0, -2) : (t.messageMeta || []).slice();
  let reply;
  try {
    reply = await askGroq(t, message, base);
  } finally {
    if (myGen === t.chatGen) t.chatBusy = false;
  }
  if (myGen !== t.chatGen) return { interrupted: true };

  if (redo) {
    t.history = base.slice();
    t.messageMeta = baseMeta.slice();
  }
  pushHistory(t, 'user', message, senderIp);
  pushHistory(t, 'assistant', reply);
  t.lastUserMessage = message;
  t.lastUserIp = senderIp;

  t.queue = []; // the new message replaces whatever was still being drawn
  if (CLEAR_BEFORE_TEXT) t.queue.push(...clearFrames());

  if (SHOW_INPUT) {
    const body = Array.from(cleanReply(message)).slice(0, ECHO_MAX_CHARS);
    const echo = [...Array.from(ECHO_PREFIX), ...body, ...Array.from(ECHO_SUFFIX)];
    const codes = [
      ...echo.map(encode),
      ...separatorCodes(echo.length),
      ...Array.from(reply).slice(0, 200).map(encode),
    ];
    t.queue.push(...buildFrames(t, codes));
  } else {
    t.queue.push(...buildFrames(t, Array.from(reply).slice(0, 200).map(encode)));
  }
  return { reply };
}

// ======================= FILESYSTEM (saved on the PC running this script) =======================
//
// One small filesystem per password. Nodes:
//   dir : { type:'dir',  children:{ name: node }, mtime }
//   file: { type:'file', content:'text', mtime }
// Everything is kept in memory and written to DATA_FILE a moment after each change.

// On Render, a persistent disk mounted at /var/data keeps the files across deploys and restarts.
const RENDER_DISK_DIR = '/var/data';
const DATA_FILE = process.env.PANEL_DATA
  || (process.env.RENDER && nodeFs.existsSync(RENDER_DISK_DIR) ? nodePath.join(RENDER_DISK_DIR, 'panel-data.json') : nodePath.join(__dirname, 'panel-data.json'));
const FS_MAX_FILE_CHARS = 4000;     // per file
const FS_MAX_TOTAL_CHARS = 200000;  // per panel
const FS_MAX_NODES = 300;           // files + folders per panel
const FS_MAX_DEPTH = 8;

const filesystems = new Map();      // sha256(password) -> root dir node
let saveTimer = null;
let saveDue = 0;
let bansDirty = false;   // blocked-request counters changed since the last save

const isDirNode = (n) => !!n && n.type === 'dir' && !!n.children && typeof n.children === 'object';

function loadStore() {
  try {
    const data = JSON.parse(nodeFs.readFileSync(DATA_FILE, 'utf8'));
    const all = (data && data.filesystems) || {};
    for (const key of Object.keys(all)) if (isDirNode(all[key])) filesystems.set(key, all[key]);
    console.log('Filesystem: loaded ' + filesystems.size + ' saved panel(s) from ' + DATA_FILE);
    const profiles = (data && data.adminProfiles) || {};
    for (const key of Object.keys(profiles)) adminProfiles.set(key, profiles[key]);
    if (!process.env.PANEL_BAN_SECRET && data && typeof data.banSecret === 'string' && data.banSecret.length >= 32) BAN_SECRET = data.banSecret;
    const bans = (data && data.ipBans) || {};
    const nowMs = Date.now();
    for (const key of Object.keys(bans)) {
      const b = bans[key];
      const ip = normalizeIp(key);
      if (!b || typeof b !== 'object' || !net.isIP(ip)) continue;   // junk entry
      if (b.expiresAt && b.expiresAt <= nowMs) continue;            // already over
      ipBans.set(ip, b);
    }
    const savedActivity = Array.isArray(data && data.activityLog) ? data.activityLog : [];
    activityLog.push(...savedActivity.filter((x) => x && typeof x === 'object').slice(-MAX_ACTIVITY_LOG));
    if (adminProfiles.size || ipBans.size || activityLog.length) {
      console.log('Admin: loaded ' + adminProfiles.size + ' admin profile(s) and ' + ipBans.size + ' ban record(s).');
    }
  } catch (e) {
    if (e.code === 'ENOENT') {
      console.log('Filesystem: ' + DATA_FILE + ' will be created on the first change.');
    } else {
      console.error('Filesystem: could not read ' + DATA_FILE + ' (' + e.message + '). Keeping a copy as .bad');
      try { nodeFs.renameSync(DATA_FILE, DATA_FILE + '.bad'); } catch (_) {}
    }
  }
}

function saveNow() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  bansDirty = false;
  try {
    const tmp = DATA_FILE + '.tmp';
    nodeFs.writeFileSync(tmp, JSON.stringify({
      version: 1,
      filesystems: Object.fromEntries(filesystems),
      adminProfiles: Object.fromEntries(adminProfiles),
      ipBans: Object.fromEntries(ipBans),
      banSecret: BAN_SECRET,
      activityLog: activityLog.slice(-MAX_ACTIVITY_LOG),
    }));
    nodeFs.renameSync(tmp, DATA_FILE);
  } catch (e) {
    console.error('Filesystem: could not save ' + DATA_FILE + ': ' + e.message);
  }
}

// delay: 400 ms for real data (files, bans, profiles); activity-log entries pass a longer
// delay so a busy panel does not rewrite the whole data file several times a second.
// A shorter request always pulls an already waiting longer save forward.
function scheduleSave(delay = 400) {
  const due = Date.now() + delay;
  if (saveTimer && saveDue <= due) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveDue = due;
  saveTimer = setTimeout(saveNow, delay);
}

process.on('exit', () => { if (saveTimer || bansDirty) saveNow(); });
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));

function newFsRoot() {
  const now = Date.now();
  return {
    type: 'dir', mtime: now,
    children: { 'readme.txt': { type: 'file', mtime: now, content: 'welcome to bldos. open the terminal and type help.' } },
  };
}

function fsRoot(t) {
  if (!t.fsKey) t.fsKey = crypto.createHash('sha256').update('panel-fs:' + t.password).digest('hex').slice(0, 32);
  let root = filesystems.get(t.fsKey);
  if (!root) {
    root = newFsRoot();
    filesystems.set(t.fsKey, root);
    scheduleSave();
  }
  return root;
}

const validName = (n) => /^[a-z0-9_][a-z0-9._-]{0,23}$/.test(String(n));

function childOf(dir, name) {
  return Object.prototype.hasOwnProperty.call(dir.children, name) ? dir.children[name] : null;
}

// Turn a path (absolute or relative to cwd) into a list of names. '.' and '..' are resolved.
function splitPath(cwd, p) {
  p = String(p || '');
  const segs = p.startsWith('/') ? [] : String(cwd).split('/').filter(Boolean);
  for (const part of p.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') segs.pop();
    else segs.push(part);
  }
  return segs;
}
const pathStr = (segs) => '/' + segs.join('/');

function lookup(root, segs) {
  let n = root;
  for (const s of segs) {
    if (!n || n.type !== 'dir') return null;
    n = childOf(n, s);
  }
  return n || null;
}

function sortedNames(dir) {
  return Object.keys(dir.children).sort((a, b) =>
    ((dir.children[b].type === 'dir') - (dir.children[a].type === 'dir')) || a.localeCompare(b));
}

function fsStats(root) {
  let nodes = 0;
  let chars = 0;
  (function walk(dir) {
    for (const name of Object.keys(dir.children)) {
      const c = dir.children[name];
      nodes++;
      if (c.type === 'dir') walk(c); else chars += (c.content || '').length;
    }
  })(root);
  return { nodes, chars };
}

// Split an absolute path into parent dir + new/existing name. Returns { err } on failure.
function fsSplit(t, p) {
  const segs = splitPath('/', p);
  if (!segs.length) return { err: 'is root' };
  const name = segs[segs.length - 1];
  if (!validName(name)) return { err: 'bad name' };
  if (segs.length > FS_MAX_DEPTH) return { err: 'too deep' };
  const parent = lookup(fsRoot(t), segs.slice(0, -1));
  if (!parent) return { err: 'no such dir' };
  if (parent.type !== 'dir') return { err: 'not a dir' };
  return { segs, name, parent };
}

// All fs* functions return null on success or a short error string.
function fsWriteFile(t, p, content) {
  const s = fsSplit(t, p);
  if (s.err) return s.err;
  const ex = childOf(s.parent, s.name);
  if (ex && ex.type === 'dir') return 'is a dir';
  const text = String(content);
  if (text.length > FS_MAX_FILE_CHARS) return 'file too big';
  const st = fsStats(fsRoot(t));
  if (!ex && st.nodes >= FS_MAX_NODES) return 'fs full';
  if (st.chars - (ex ? ex.content.length : 0) + text.length > FS_MAX_TOTAL_CHARS) return 'fs full';
  if (ex) { ex.content = text; ex.mtime = Date.now(); }
  else s.parent.children[s.name] = { type: 'file', content: text, mtime: Date.now() };
  scheduleSave();
  return null;
}

function fsMkdir(t, p) {
  const s = fsSplit(t, p);
  if (s.err) return s.err;
  if (childOf(s.parent, s.name)) return 'exists';
  if (fsStats(fsRoot(t)).nodes >= FS_MAX_NODES) return 'fs full';
  s.parent.children[s.name] = { type: 'dir', children: {}, mtime: Date.now() };
  scheduleSave();
  return null;
}

function fsRemove(t, p, recursive) {
  const s = fsSplit(t, p);
  if (s.err) return s.err === 'bad name' ? 'no such file' : s.err;
  const ex = childOf(s.parent, s.name);
  if (!ex) return 'no such file';
  if (ex.type === 'dir' && !recursive && Object.keys(ex.children).length) return 'not empty (use -r)';
  delete s.parent.children[s.name];
  scheduleSave();
  return null;
}

function fsCopy(t, from, to) {
  const root = fsRoot(t);
  const fromSegs = splitPath('/', from);
  const src = lookup(root, fromSegs);
  if (!src) return 'no such file';
  if (src.type !== 'file') return 'is a dir';
  const toSegs = splitPath('/', to);
  const dest = lookup(root, toSegs);
  const target = dest && dest.type === 'dir' ? toSegs.concat(fromSegs.slice(-1)) : toSegs;
  return fsWriteFile(t, pathStr(target), src.content);
}

function fsMove(t, from, to) {
  const root = fsRoot(t);
  const fromSegs = splitPath('/', from);
  if (!fromSegs.length) return 'is root';
  const src = lookup(root, fromSegs);
  if (!src) return 'no such file';
  const toSegs0 = splitPath('/', to);
  const dest = lookup(root, toSegs0);
  const toSegs = dest && dest.type === 'dir' ? toSegs0.concat(fromSegs.slice(-1)) : toSegs0;
  if (toSegs.length >= fromSegs.length && fromSegs.every((s, i) => toSegs[i] === s)) return 'bad move';
  const a = fsSplit(t, pathStr(toSegs));
  if (a.err) return a.err;
  if (childOf(a.parent, a.name)) return 'exists';
  const b = fsSplit(t, pathStr(fromSegs));
  if (b.err) return b.err;
  a.parent.children[a.name] = src;
  delete b.parent.children[b.name];
  scheduleSave();
  return null;
}

// ======================= SHARED FILES (Supabase) =======================
//
// Everything in this table is public to every panel on this server: anyone can read it,
// the author (same password) can overwrite or delete their own files.
//
// 1) In Supabase: Project Settings -> API -> copy the "Project URL" and the "service_role" key.
//    (The service_role key is a SECRET. It only lives on this server, never in the web page.)
// 2) Supabase -> SQL Editor -> run this once:
//
//   create table if not exists public.shared_files (
//     id          bigint generated always as identity primary key,
//     name        text not null unique,
//     content     text not null default '',
//     size        integer not null default 0,
//     author_id   text not null,
//     author_name text not null default 'anon',
//     created_at  timestamptz not null default now(),
//     updated_at  timestamptz not null default now()
//   );
//   create index if not exists shared_files_updated_idx on public.shared_files (updated_at desc);
//   alter table public.shared_files enable row level security;   -- no policies: only this server can use it
//
// 3) Start the server with:
//      SUPABASE_URL=https://xxxx.supabase.co SUPABASE_KEY=eyJ... node panel-text.js
//    (SUPABASE_SERVICE_ROLE_KEY and SUPABASE_TABLE are also understood.)

const SUPABASE_URL = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SUPABASE_KEY = String(process.env.SUPABASE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
const SUPABASE_TABLE = String(process.env.SUPABASE_TABLE || 'shared_files').trim();
const SHARED_MAX_FILE_CHARS = 20000;   // per shared file
const SHARED_MAX_PER_AUTHOR = 50;      // files one password may keep online
const SHARED_LIST_LIMIT = 200;
const SHARED_TIMEOUT_MS = 10000;
const SHARED_COOLDOWN_MS = 1000;       // minimum time between two uploads from one password

const sharedConfigured = () => !!(SUPABASE_URL && SUPABASE_KEY);
const sharedLastWrite = new Map();     // author id -> time of last upload

class SharedError extends Error {
  constructor(message, status) { super(message); this.status = status || 500; }
}

// Shared names follow the same rule as local file names, so any shared file can be pulled
// into the OS filesystem. Spaces become '-'.
function sharedName(raw) {
  const n = String(raw === undefined || raw === null ? '' : raw).trim().toLowerCase().replace(/\s+/g, '-');
  return validName(n) ? n : '';
}

function sharedAuthorId(t) {
  return crypto.createHash('sha256').update('panel-author:' + t.password).digest('hex').slice(0, 32);
}

function sharedAuthorName(raw) {
  return String(raw === undefined || raw === null ? '' : raw).replace(/[^A-Za-z0-9._ -]/g, '').trim().slice(0, 24) || 'anon';
}

// One call to Supabase's REST API (PostgREST). Throws SharedError.
async function sbRequest(method, query, body, prefer) {
  if (!sharedConfigured()) {
    throw new SharedError('Shared files are off: the server needs SUPABASE_URL and SUPABASE_KEY.', 503);
  }
  const headers = { apikey: SUPABASE_KEY, Authorization: 'Bearer ' + SUPABASE_KEY };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (prefer) headers.Prefer = prefer;
  let r;
  try {
    r = await fetch(SUPABASE_URL + '/rest/v1/' + encodeURIComponent(SUPABASE_TABLE) + query, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(SHARED_TIMEOUT_MS),
    });
  } catch (e) {
    throw new SharedError('Could not reach Supabase: ' + (e.message || e), 502);
  }
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { /* not JSON */ }
  if (!r.ok) {
    const msg = (data && (data.message || data.error)) || ('Supabase said ' + r.status);
    throw new SharedError(String(msg).slice(0, 200), r.status === 409 ? 409 : 502);
  }
  return data;
}

const SHARED_LIST_COLS = 'id,name,author_name,author_id,size,created_at,updated_at';

// List (and optionally search) shared files. Content is never sent in a list.
async function sharedList(t, q) {
  const me = sharedAuthorId(t);
  let query = '?select=' + SHARED_LIST_COLS + '&order=updated_at.desc&limit=' + SHARED_LIST_LIMIT;
  const term = String(q === undefined || q === null ? '' : q).replace(/[^A-Za-z0-9._ -]/g, '').trim().slice(0, 40);
  if (term) {
    const pat = '*' + term.replace(/ +/g, '*') + '*';
    query += '&or=' + encodeURIComponent('(name.ilike.' + pat + ',content.ilike.' + pat + ')');
  }
  const rows = (await sbRequest('GET', query)) || [];
  return rows.map((r) => ({
    id: r.id, name: r.name, by: r.author_name, size: r.size,
    created_at: r.created_at, updated_at: r.updated_at, mine: r.author_id === me,
  }));
}

async function sharedGet(t, rawName) {
  const name = sharedName(rawName);
  if (!name) throw new SharedError('Bad file name.', 400);
  const rows = (await sbRequest('GET', '?name=eq.' + encodeURIComponent(name) + '&select=*&limit=1')) || [];
  if (!rows.length) throw new SharedError('No shared file called ' + name + '.', 404);
  const r = rows[0];
  return {
    id: r.id, name: r.name, by: r.author_name, size: r.size, content: r.content,
    created_at: r.created_at, updated_at: r.updated_at, mine: r.author_id === sharedAuthorId(t),
  };
}

// Upload a new file, or overwrite one of your own. Returns { name, size, updated }.
async function sharedPut(t, rawName, content, by) {
  const name = sharedName(rawName);
  if (!name) throw new SharedError('Bad file name (use a-z 0-9 . _ - ; max 24 characters).', 400);
  const text = String(content === undefined || content === null ? '' : content).replace(/\r\n?/g, '\n');
  if (text.length > SHARED_MAX_FILE_CHARS) {
    throw new SharedError('File too big (max ' + SHARED_MAX_FILE_CHARS + ' characters).', 413);
  }
  const me = sharedAuthorId(t);
  const now = Date.now();
  if (now - (sharedLastWrite.get(me) || 0) < SHARED_COOLDOWN_MS) {
    throw new SharedError('Slow down: one upload per second.', 429);
  }
  sharedLastWrite.set(me, now);

  const authorName = sharedAuthorName(by);
  const existing = (await sbRequest('GET', '?name=eq.' + encodeURIComponent(name) + '&select=id,author_id&limit=1')) || [];
  if (existing.length) {
    if (existing[0].author_id !== me) throw new SharedError('The name "' + name + '" is taken by someone else. Pick another name.', 409);
    const patch = { content: text, size: text.length, updated_at: new Date().toISOString() };
    if (String(by === undefined || by === null ? '' : by).trim()) patch.author_name = authorName;   // keep the old display name if none given
    await sbRequest('PATCH', '?id=eq.' + existing[0].id, patch, 'return=minimal');
    return { name, size: text.length, updated: true };
  }
  const mine = (await sbRequest('GET', '?author_id=eq.' + me + '&select=id&limit=' + (SHARED_MAX_PER_AUTHOR + 1))) || [];
  if (mine.length >= SHARED_MAX_PER_AUTHOR) {
    throw new SharedError('You already have ' + SHARED_MAX_PER_AUTHOR + ' shared files. Delete one first.', 403);
  }
  await sbRequest('POST', '', { name, content: text, size: text.length, author_id: me, author_name: authorName }, 'return=minimal');
  return { name, size: text.length, updated: false };
}

async function sharedDelete(t, rawName) {
  const name = sharedName(rawName);
  if (!name) throw new SharedError('Bad file name.', 400);
  const rows = (await sbRequest('GET', '?name=eq.' + encodeURIComponent(name) + '&select=id,author_id&limit=1')) || [];
  if (!rows.length) throw new SharedError('No shared file called ' + name + '.', 404);
  if (rows[0].author_id !== sharedAuthorId(t)) throw new SharedError('Only the person who uploaded "' + name + '" can delete it.', 403);
  await sbRequest('DELETE', '?id=eq.' + rows[0].id, undefined, 'return=minimal');
  return { name };
}

// ======================= ADMIN: IP BANS, PROFILES, LOGS =======================
//
// Admin is separate from the per-password "panel" system above: it is one shared
// control layer for the whole server.
//
//   1) Becoming an admin requires the ADMIN_CODE (set it with the ADMIN_CODE env var,
//      e.g. ADMIN_CODE=some-secret node panel-text.js; if you don't set one, a random
//      code is generated and printed once below - watch the console at startup).
//   2) The code only gates REGISTRATION. Once registered, a profile is permanent
//      (saved to DATA_FILE, hashed password, never the code again) and logs in with
//      just a username + password from then on.
//   3) Logged-in admins can read every panel's message log (AI chat history) and key
//      log (every keypress sent to any simulated OS), and can IP-ban or unban anyone,
//      with a ban length they choose (minutes), or leave it blank for a permanent ban.
//
// None of this uses the game's "pass" header system: admin API routes live under
// /admin/*, not /api/*, specifically so the IP-ban/profile/login routes never require
// a panel password.

let ADMIN_CODE = String(process.env.ADMIN_CODE || '').trim();
if (!ADMIN_CODE) {
  ADMIN_CODE = crypto.randomBytes(5).toString('hex');
  console.log('Admin: no ADMIN_CODE set, so a one-time code was generated: ' + ADMIN_CODE);
  console.log('Admin: give this code to whoever should be able to register the first admin profile. Set ADMIN_CODE yourself to pick yours instead.');
}

const adminProfiles = new Map();   // username (lowercase) -> { username, salt, hash, createdAt }
const ipBans = new Map();          // ip -> { reason, by, bannedAt, expiresAt (ms or null = forever) }
const adminTokens = new Map();     // token -> { username, expiresAt }
const verifyTokens = new Map();    // short-lived token proving the code was entered correctly
const activityLog = [];            // persisted global activity; stores panel IDs, not raw passwords
const MAX_ACTIVITY_LOG = 10000;

function panelIdForPassword(password) {
  return crypto.createHash('sha256').update('panel-activity:' + String(password || '')).digest('hex').slice(0, 16);
}

// ---- Live interaction journal ----
// The unabridged feed behind the /live page: EVERY interaction as its own row, in order, with
// the full text (nothing merged, nothing clipped to a summary). Memory only (newest
// MAX_JOURNAL kept, cleared on restart); the saved all-panel activity log is unchanged.
// Not recorded: routine display polling, and requests from banned IPs (those are counted).
const MAX_JOURNAL = 5000;
const interactionJournal = [];
let journalSeq = 0;
function journalKind(event, source) {
  if (event === 'chat-message' || event === 'terminal-command' || source === 'POST /chat') return 'message';
  if (event === 'key') return 'key';
  if (/^(admin-|ban-)/.test(event) || event === 'connection') return 'system';
  return 'control';
}
function journalAdd(t, event, detail, ip, source) {
  interactionJournal.push({
    seq: ++journalSeq,
    at: Date.now(),
    password: t && t.password ? t.password : '',
    ip: String(ip || '').slice(0, 80),
    event: String(event).slice(0, 48),
    kind: journalKind(event, source),
    detail: String(detail === undefined || detail === null ? '' : detail).replace(/[\r\n\t]+/g, ' ').slice(0, 4000),
    source: String(source || '').slice(0, 120),
  });
  if (interactionJournal.length > MAX_JOURNAL) interactionJournal.splice(0, interactionJournal.length - MAX_JOURNAL);
}

// fullText (optional): the complete text for the live journal when `detail` is a clipped summary.
function recordActivity(t, event, detail, req, fullText) {
  const password = t && t.password ? t.password : '';
  // Server events (bans, expiries) have no panel and no IP of their own: the target IP is in the text.
  const ip = req ? clientIp(req) : (currentIp || '');
  const panelId = password ? panelIdForPassword(password) : '';
  const item = {
    id: crypto.randomBytes(8).toString('hex'),
    at: Date.now(),
    panelId,
    ip: String(ip || '').slice(0, 80),
    event: String(event || 'interaction').slice(0, 48),
    detail: String(detail || '').replace(/[\r\n\t]+/g, ' ').slice(0, 240),
    source: req ? (String(req.method || '') + ' ' + String(req.path || '')).slice(0, 120) : 'panel-input',
  };
  if (item.event !== 'keyboard') journalAdd(t, item.event, fullText !== undefined ? fullText : detail, item.ip, item.source);  // typed keys are journalled one by one in logKey
  activityLog.push(item);
  if (activityLog.length > MAX_ACTIVITY_LOG) activityLog.splice(0, activityLog.length - MAX_ACTIVITY_LOG);
  scheduleSave(5000);
  return item;
}

// Typing is recorded as ONE line per burst ("Typed in terminal: ls -l ⏎") instead of one line per
// key. The burst closes on ENTER, when the app/IP changes, or after KEY_COALESCE_MS of silence.
// (Every single key is still in the per-panel key log: admin -> "View keys".)
const KEY_COALESCE_MS = 15000;
const KEY_SYMBOLS = { space: ' ', dot: '.', dash: '-', slash: '/', enter: '\u23CE' };
function recordKeystroke(t, key, req) {
  const app = t.mode === 'os' ? (t.os.power ? t.os.app : 'OS off') : 'AI mode';
  const ip = req ? clientIp(req) : '';
  const now = Date.now();
  const sym = Object.prototype.hasOwnProperty.call(KEY_SYMBOLS, key) ? KEY_SYMBOLS[key] : (key.length === 1 ? key : '[' + key + ']');
  const cur = t.keyActivity;
  const reusable = !!cur && !cur.closed && cur.app === app && cur.ip === ip && now - cur.lastAt < KEY_COALESCE_MS;
  if (key === 'backspace') {
    if (reusable && cur.text.length) {
      cur.text = cur.text.slice(0, -1);
      cur.lastAt = now;
      cur.item.detail = 'Typed in ' + app + ': ' + cur.text;
      scheduleSave(5000);
    }
    return;
  }
  if (reusable) {
    cur.text = (cur.text + sym).slice(-200);
    cur.lastAt = now;
    cur.item.detail = 'Typed in ' + app + ': ' + cur.text;
    if (key === 'enter') cur.closed = true;
    scheduleSave(5000);
    return;
  }
  const item = recordActivity(t, 'keyboard', 'Typed in ' + app + ': ' + sym, req);
  t.keyActivity = { item, app, ip, text: sym, lastAt: now, closed: key === 'enter' };
}

function describeApiActivity(req) {
  const path = String(req.path || '');
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  const clip = (v, max = 90) => String(v === undefined || v === null ? '' : v).replace(/[\r\n\t]+/g, ' ').trim().slice(0, max);
  if (path === '/chat') return 'Chat message: ' + (clip(b.message) || '(empty request)');
  if (path === '/os/key') return 'OS key: ' + clip(b.key, 24);
  if (path === '/os/mode') return 'Changed panel mode to ' + (b.mode === 'os' ? 'OS' : 'AI');
  if (path === '/prompt') return 'Changed AI prompt (' + clip(b.prompt, 2000).length + ' characters)';
  if (path === '/key') return clip(b.key) ? 'Set/checked Groq API key (secret not recorded)' : 'Forgot Groq API key';
  if (path === '/text') return 'Sent text to panel: ' + clip(b.text);
  if (path === '/code') return 'Sent display code ' + clip(b.code, 12);
  if (path === '/sweep') return 'Started display sweep ' + clip(b.from, 12) + ' to ' + clip(b.to, 12);
  if (path === '/hold') return 'Held display value ' + clip(b.value, 16);
  if (path === '/release') return 'Released held display value';
  if (path === '/clear') return 'Cleared display';
  if (path === '/interrupt') return 'Interrupted current response';
  if (path === '/redo') return 'Requested a new AI response';
  if (path === '/memory/clear') return 'Cleared conversation memory';
  if (path === '/cancel') return 'Cancelled queued output';
  if (path === '/shared' && req.method === 'GET') return 'Searched shared files: ' + clip(req.query && req.query.q, 60);
  if (path === '/shared') return 'Shared file upload: ' + clip(b.name, 40);
  if (path.startsWith('/shared/') && req.method === 'DELETE') return 'Unpublished shared file: ' + clip(path.slice('/shared/'.length), 40);
  if (path.startsWith('/shared/') && req.method === 'GET') return 'Opened shared file: ' + clip(path.slice('/shared/'.length), 40);
  return String(req.method || 'request') + ' ' + path;
}

const ADMIN_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;   // admin login session: 12 h
const VERIFY_TOKEN_TTL_MS = 10 * 60 * 1000;       // code -> registration window: 10 min
const MAX_KEY_LOG = 500;

function hashAdminPassword(password, salt) {
  return crypto.createHash('sha256').update(salt + ':' + password).digest('hex');
}

function newToken() {
  return crypto.randomBytes(24).toString('hex');
}

function pruneAdminTokens() {
  const now = Date.now();
  for (const [tok, v] of adminTokens) if (v.expiresAt <= now) adminTokens.delete(tok);
  for (const [tok, v] of verifyTokens) if (v.expiresAt <= now) verifyTokens.delete(tok);
}

// ---- Ban core ----
// How bans behave:
//   * A banned IP gets HTTP 403 on every route (page, /api, /out, keyboards, /admin).
//   * Blocked requests are COUNTED on the ban (see the admin ban list) and summarised in the
//     console + activity feed at most once per BAN_REPORT_MS per IP, never one line per request.
//   * Temporary bans lift themselves; the lift is logged once ("ban-expired").
//   * Ban, unban and expiry are all written to the activity feed, so history stays visible.
const BAN_REPORT_MS = 10 * 60 * 1000;

function fmtWhen(ms) {
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? d.toISOString() : 'unknown time';
}

function banMessage(ban) {
  return 'This IP address is banned' + (ban.expiresAt ? ' until ' + fmtWhen(ban.expiresAt) : ' (permanent)') + (ban.reason ? ': ' + ban.reason : '.');
}

// First 4 groups of an IPv6 address (its /64), or null for IPv4 / odd forms.
function v6Prefix64(ip) {
  if (!net.isIPv6(ip) || ip.indexOf('.') >= 0) return null;
  const halves = ip.split('::');
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length > 1 && halves[1] ? halves[1].split(':') : [];
  const groups = halves.length > 1 ? head.concat(Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), tail) : head;
  return groups.slice(0, 4).map((g) => g.padStart(4, '0')).join(':');
}

// Key of the ban that covers this IP: an exact match, or (IPv6) a ban on anything in its /64.
function findBanKey(ip) {
  if (ipBans.has(ip)) return ip;
  const p = v6Prefix64(ip);
  if (!p) return null;
  for (const k of ipBans.keys()) if (v6Prefix64(k) === p) return k;
  return null;
}

// Active ban for an IP, or null. Does not change anything (safe to call while listing).
function peekBan(ip) {
  const k = findBanKey(ip);
  const b = k && ipBans.get(k);
  return b && (!b.expiresAt || b.expiresAt > Date.now()) ? b : null;
}

function expireBan(ip, b) {
  ipBans.delete(ip);
  const detail = 'Ban on ' + ip + ' ended (it blocked ' + (b.blocked || 0) + ' request(s) while active)';
  console.log('Ban: ' + detail);
  recordActivity(null, 'ban-expired', detail, null);
  scheduleSave();
}

// Ban check used by the global middleware near the top of the file.
function isBanned(ip) {
  const k = findBanKey(ip);
  const b = k && ipBans.get(k);
  if (!b) return null;
  if (b.expiresAt && b.expiresAt <= Date.now()) {
    expireBan(k, b);
    return null;
  }
  return b;
}

// Called for every request a banned IP makes. Cheap: bump counters, and only now and then
// write one summary line. (No disk write per request either.)
function noteBlockedRequest(ip, ban, req) {
  const now = Date.now();
  ban.blocked = (ban.blocked || 0) + 1;
  ban.lastBlockedAt = now;
  bansDirty = true;                   // saved by the 30 s timer below / on exit, not per request
  ban.pendingReport = (ban.pendingReport || 0) + 1;
  if (ban.lastReportAt && now - ban.lastReportAt < BAN_REPORT_MS) return;
  const detail = 'Blocked ' + ban.pendingReport + ' request(s) from banned IP ' + ip
    + ' (latest: ' + String(req.method) + ' ' + String(req.path || '').slice(0, 60) + ')';
  ban.pendingReport = 0;
  ban.lastReportAt = now;
  console.log('Ban: ' + detail);
  recordActivity(null, 'ban-blocked', detail, null);
}

const banPruneTimer = setInterval(() => {
  const now = Date.now();
  for (const [ip, b] of Array.from(ipBans)) if (b.expiresAt && b.expiresAt <= now) expireBan(ip, b);
  if (bansDirty) scheduleSave(5000);
}, 30 * 1000);
if (banPruneTimer.unref) banPruneTimer.unref();

function requireAdmin(req, res) {
  pruneAdminTokens();
  const token = String(req.headers['x-admin-token'] || '').trim();
  const session = token && adminTokens.get(token);
  if (!session || session.expiresAt <= Date.now()) {
    res.status(401).json({ error: 'Not logged in as admin (or the session expired). Log in again.' });
    return null;
  }
  session.expiresAt = Date.now() + ADMIN_TOKEN_TTL_MS; // sliding expiry while active
  return session;
}

// ---- Step 1: prove you know the admin code (does not create or log in to anything) ----
app.post('/admin/verify', (req, res) => {
  const code = String((req.body && req.body.code) || '').trim();
  if (!code || code !== ADMIN_CODE) {
    return res.status(403).json({ error: 'Wrong admin code.' });
  }
  pruneAdminTokens();
  const verifyToken = newToken();
  verifyTokens.set(verifyToken, { expiresAt: Date.now() + VERIFY_TOKEN_TTL_MS });
  res.json({ ok: true, verifyToken, expiresInMs: VERIFY_TOKEN_TTL_MS });
});

// ---- Step 2: spend that one-time verification to create a PERMANENT admin profile ----
app.post('/admin/register', (req, res) => {
  const b = req.body || {};
  const verifyToken = String(b.verifyToken || '').trim();
  pruneAdminTokens();
  const v = verifyToken && verifyTokens.get(verifyToken);
  if (!v || v.expiresAt <= Date.now()) {
    return res.status(403).json({ error: 'Enter the admin code again (it was not verified, or that verification expired).' });
  }
  const username = String(b.username || '').trim().toLowerCase();
  const password = String(b.password || '');
  if (!/^[a-z0-9_-]{3,24}$/.test(username)) {
    return res.status(400).json({ error: 'Username must be 3-24 characters: a-z 0-9 _ -' });
  }
  if (password.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  }
  if (adminProfiles.has(username)) {
    return res.status(409).json({ error: 'That admin username already exists. Log in instead.' });
  }
  verifyTokens.delete(verifyToken); // one-time use
  const salt = crypto.randomBytes(16).toString('hex');
  adminProfiles.set(username, { username, salt, hash: hashAdminPassword(password, salt), createdAt: Date.now() });
  scheduleSave();
  const token = newToken();
  adminTokens.set(token, { username, expiresAt: Date.now() + ADMIN_TOKEN_TTL_MS });
  console.log('Admin: new permanent admin profile registered: ' + username);
  res.json({ ok: true, token, username, message: 'Admin profile created. Save your password - the code is not needed again.' });
});

// ---- Returning admins: username + password, no code needed ----
app.post('/admin/login', (req, res) => {
  const b = req.body || {};
  const username = String(b.username || '').trim().toLowerCase();
  const password = String(b.password || '');
  const profile = adminProfiles.get(username);
  if (!profile || hashAdminPassword(password, profile.salt) !== profile.hash) {
    return res.status(403).json({ error: 'Wrong username or password.' });
  }
  pruneAdminTokens();
  const token = newToken();
  adminTokens.set(token, { username, expiresAt: Date.now() + ADMIN_TOKEN_TTL_MS });
  res.json({ ok: true, token, username });
});

app.post('/admin/logout', (req, res) => {
  const token = String(req.headers['x-admin-token'] || '').trim();
  adminTokens.delete(token);
  res.json({ ok: true });
});

app.get('/admin/me', (req, res) => {
  const session = requireAdmin(req, res);
  if (!session) return;
  res.json({ ok: true, username: session.username });
});

// ---- Bans ----
const MAX_BAN_MINUTES = 60 * 24 * 365 * 5;   // longer than 5 years: leave the box blank (permanent)

app.get('/admin/bans', (req, res) => {
  if (!requireAdmin(req, res)) return;
  const now = Date.now();
  const list = [];
  for (const [ip, b] of Array.from(ipBans)) {
    if (b.expiresAt && b.expiresAt <= now) { expireBan(ip, b); continue; }
    list.push({
      ip, reason: b.reason, by: b.by, bannedAt: b.bannedAt, expiresAt: b.expiresAt,
      blocked: b.blocked || 0, lastBlockedAt: b.lastBlockedAt || null,
    });
  }
  res.json({ ok: true, now, bans: list.sort((a, c) => c.bannedAt - a.bannedAt) });
});

app.post('/admin/ban', (req, res) => {
  const session = requireAdmin(req, res);
  if (!session) return;
  const b = req.body || {};
  const ip = normalizeIp(b.ip);
  if (!ip) return res.status(400).json({ error: 'Give an ip.' });
  if (net.isIP(ip) === 0) return res.status(400).json({ error: 'That does not look like a valid IPv4 or IPv6 address.' });
  if (isLoopbackIp(ip)) {
    return res.status(400).json({ error: 'That is this computer (localhost). Banning it would lock out everyone using the page locally.' });
  }
  const mine = clientIp(req);
  if (ip === mine || (v6Prefix64(ip) && v6Prefix64(ip) === v6Prefix64(mine))) {
    return res.status(400).json({ error: 'That is your own current IP - refusing, so you cannot lock yourself out by mistake.' });
  }
  const minutes = b.minutes === undefined || b.minutes === null || b.minutes === '' ? null : Number(b.minutes);
  if (minutes !== null && (!Number.isFinite(minutes) || minutes <= 0)) {
    return res.status(400).json({ error: 'minutes must be a positive number, or left blank for a permanent ban.' });
  }
  if (minutes !== null && minutes > MAX_BAN_MINUTES) {
    return res.status(400).json({ error: 'That is longer than 5 years. Leave minutes blank for a permanent ban.' });
  }
  const now = Date.now();
  const expiresAt = minutes === null ? null : now + Math.round(minutes * 60000);
  const reason = String(b.reason || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 200);
  const previous = ipBans.get(ip);
  ipBans.set(ip, {
    reason, by: session.username, bannedAt: now, expiresAt,
    blocked: previous ? (previous.blocked || 0) : 0,          // keep the running total if re-banned
    lastBlockedAt: previous ? (previous.lastBlockedAt || 0) : 0,
    lastReportAt: 0, pendingReport: 0,
  });
  const length = expiresAt ? 'until ' + new Date(expiresAt).toLocaleString() : 'permanently';
  const detail = session.username + (previous ? ' changed the ban on ' : ' banned ') + ip + ' ' + length + (reason ? ' (reason: ' + reason + ')' : '');
  console.log('Ban: ' + detail);
  recordActivity(null, 'admin-ban', detail, null);
  scheduleSave();
  res.json({ ok: true, ip, expiresAt, message: (previous ? 'Updated ban on ' : 'Banned ') + ip + ' ' + length + '.' });
});

app.post('/admin/unban', (req, res) => {
  const session = requireAdmin(req, res);
  if (!session) return;
  const ip = normalizeIp(req.body && req.body.ip);
  const key = ip ? findBanKey(ip) : null;
  const existed = key ? ipBans.delete(key) : false;
  if (existed) {
    for (const [k, v] of Array.from(ipBans)) if (v && v.linkedTo === key) ipBans.delete(k);   // evasion bans made from this one
    const detail = session.username + ' unbanned ' + ip;
    console.log('Ban: ' + detail);
    recordActivity(null, 'admin-unban', detail, null);
    scheduleSave();
  }
  res.json({ ok: true, removed: existed });
});

// ---- Panels (one row per distinct password the server has seen this run) ----
app.get('/admin/transmitters', (req, res) => {
  if (!requireAdmin(req, res)) return;
  const list = [];
  for (const [password, known] of knownPanels) {
    const t = transmitters.get(password) || null;
    list.push({
      password,
      panelId: panelIdForPassword(password),
      active: !!t,
      mode: t ? t.mode : (known.mode || 'unknown'),
      createdAt: t ? t.createdAt : known.firstSeenAt,
      lastUsedAt: t ? t.lastUsedAt : known.lastUsedAt,
      messages: Math.max(known.messages || 0, t ? t.history.filter((message) => message.role === 'user').length : 0),
      keyPresses: Math.max(known.keyPresses || 0, t ? (t.keyLog || []).length : 0),
      lastIp: (t && t.lastIp) || known.lastIp || null,
      // every IP this panel was used from (newest first), each flagged if currently banned
      ips: known.ips instanceof Map
        ? Array.from(known.ips.entries()).reverse().map(([ip, at]) => ({ ip, lastAt: at, banned: !!peekBan(ip) }))
        : [],
    });
  }
  res.json({ ok: true, transmitters: list.sort((a, c) => c.lastUsedAt - a.lastUsedAt) });
});

// ---- Global activity feed across every panel password ----
// Activity rows contain a one-way panel ID. Active/recent panel passwords are joined
// from the in-memory roster only when an authenticated admin requests this endpoint.
app.get('/admin/activity', (req, res) => {
  if (!requireAdmin(req, res)) return;
  const rawLimit = Number(req.query.limit || 400);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(1500, Math.floor(rawLimit))) : 400;
  const passwordsById = new Map();
  for (const password of knownPanels.keys()) passwordsById.set(panelIdForPassword(password), password);
  const events = activityLog.slice(-limit).reverse().map((item) => ({
    ...item,
    banned: !!(item.ip && peekBan(item.ip)),
    password: item.panelId ? (passwordsById.get(item.panelId) || '') : '',
    panelLabel: item.panelId ? ('Panel ' + item.panelId.slice(0, 8)) : 'Server/admin',
  }));
  res.json({ ok: true, total: activityLog.length, events });
});

// ---- Live journal feed (used by the /live page). since=<seq> returns only newer rows. ----
app.get('/admin/live', (req, res) => {
  if (!requireAdmin(req, res)) return;
  const since = Number(req.query.since) || 0;
  const rawLimit = Number(req.query.limit || 500);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(MAX_JOURNAL, Math.floor(rawLimit))) : 500;
  let events = since ? interactionJournal.filter((e) => e.seq > since) : interactionJournal.slice(-limit);
  if (events.length > limit) events = events.slice(-limit);
  res.json({
    ok: true,
    latest: journalSeq,
    kept: interactionJournal.length,
    events,
    bannedIps: Array.from(ipBans.keys()).filter((ip) => peekBan(ip)),
  });
});

// ---- Message logs (AI-mode chat history) for one panel/password ----
app.get('/admin/logs/:password', (req, res) => {
  if (!requireAdmin(req, res)) return;
  const t = transmitters.get(req.params.password);
  if (!t) return res.status(404).json({ error: 'No panel is using that password right now.' });
  const meta = Array.isArray(t.messageMeta) ? t.messageMeta : [];
  const history = t.history.map((message, index) => {
    const m = Object.assign({}, message, meta[index] || { ip: '', at: 0 });
    m.banned = !!(m.ip && peekBan(m.ip));
    return m;
  });
  res.json({ ok: true, password: req.params.password, history });
});

// ---- Key logs (every keypress sent to a panel's simulated OS) for one panel/password ----
app.get('/admin/keylogs/:password', (req, res) => {
  if (!requireAdmin(req, res)) return;
  const t = transmitters.get(req.params.password);
  if (!t) return res.status(404).json({ error: 'No panel is using that password right now.' });
  res.json({ ok: true, password: req.params.password, keyLog: t.keyLog || [] });
});

// Record one keypress for the admin key log. Called from the keyboard endpoints below.
function logKey(t, key, req) {
  if (!Array.isArray(t.keyLog)) t.keyLog = [];
  const ip = clientIp(req);
  t.lastIp = ip;
  rememberPanelRequest(t, req);
  t.keyLog.push({ at: Date.now(), key, ip });
  if (t.keyLog.length > MAX_KEY_LOG) t.keyLog.splice(0, t.keyLog.length - MAX_KEY_LOG);
  const known = knownPanels.get(t.password);
  if (known) known.keyPresses = (known.keyPresses || 0) + 1;
  recordKeystroke(t, String(key), req);
  journalAdd(t, 'key', String(key) + '  (' + (t.mode === 'os' ? (t.os.power ? t.os.app : 'OS off') : 'AI mode') + ')', ip, req.method + ' ' + req.path);
}

// ======================= AI CHAT (OS app) =======================

// Ask the AI for the OS "ai chat" app. Draws "thinking...", then the reply (or an error
// message), and never throws. The typed draft is kept until an answer arrives.
async function runOsChat(t, message, messageIp = '') {
  const senderIp = String(messageIp || currentIp || '').trim();
  recordActivity(t, 'chat-message', 'OS AI chat message: ' + String(message || '').slice(0, 150), null, 'OS AI chat message: ' + String(message || ''));
  const myGen = ++t.chatGen;
  t.chatBusy = true;
  t.os.ai.shown = false;
  t.os.ai.text = '';
  t.os.ai.notice = 'thinking...';
  redrawOS(t);

  let reply = '';
  let error = '';
  try {
    reply = await askGroq(t, message, t.history, OS_CHAT);
  } catch (e) {
    error = e.message || 'unknown error';
  } finally {
    if (myGen === t.chatGen) t.chatBusy = false;
  }
  if (myGen !== t.chatGen) return { interrupted: true };
  const os = t.os;
  if (t.mode !== 'os' || !os.power || os.app !== 'ai') return { interrupted: true };

  if (error) {
    os.ai.notice = 'error: ' + cleanReply(error).slice(0, 70);
    redrawOS(t);
    noteAction(t, 'AI chat failed: ' + error);
    console.error('AI chat failed:', error);
    return { error };
  }
  pushHistory(t, 'user', message, senderIp);
  pushHistory(t, 'assistant', reply);
  t.lastUserMessage = message;
  t.lastUserIp = senderIp;
  os.ai.notice = '';
  os.ai.draft = '';
  os.ai.text = reply;
  os.ai.shown = true;
  redrawOS(t);
  return { reply };
}

// ======================= SIMULATED OS =======================
//
// The /out transmitter handles the OS controls:
//   pin 1 POWER, pin 2 DOWN, pin 3 UP, pin 4 SELECT, pin 5 FN1, pin 6 FN2, optional pin 7 ENTER.
// The four /keys/N POST transmitters handle typing (letters, ENTER, SPACE, BACKSPACE, . - /).
// A keyboard bank reacts only to rising edges, so POST an all-zero state on release.
//
// Apps (menu: UP/FN1 previous, DOWN/FN2 next, SELECT opens):
//   ai chat   letters/SPACE type, ENTER sends, FN1 clears, FN2 = backspace, SELECT exits
//   terminal  letters/SPACE type, ENTER runs, UP/DOWN = history (or output pages),
//             FN1 clears the line, FN2 = backspace, SELECT exits
//   text edit letters/SPACE type, ENTER = new line, FN1 saves, FN2 = backspace,
//             UP/DOWN read the file page by page, SELECT saves and exits
//   files     UP/DOWN move, SELECT/ENTER opens, FN1 = back (or exit), FN2 = new file,
//             letters jump to the next name starting with that letter
//   clock     FN1 time/date, FN2 12/24-hour
//   dice      FN1 rolls, FN2 (or UP/DOWN) changes the die

// New transmitters start in this mode ('os' or 'ai'). Use PANEL_MODE=ai to start in AI mode.
const DEFAULT_MODE = String(process.env.PANEL_MODE || '').toLowerCase() === 'ai' ? 'ai' : 'os';

const OS_VERSION = '1.5';
const OS_PINS = ['power', 'down', 'up', 'select', 'fn1', 'fn2', 'enter']; // main transmitter pins 1-6; optional pin 7 = ENTER
const OS_DEBOUNCE_MS = 40;
const POWER_ON_FALLING_EDGE = false;

const APPS = [
  { id: 'ai', name: 'ai chat' },
  { id: 'term', name: 'terminal' },
  { id: 'edit', name: 'text edit' },
  { id: 'files', name: 'files' },
  { id: 'web', name: 'browser' },
  { id: 'clok', name: 'clock' },
  { id: 'dice', name: 'dice' },
  { id: 'games', name: 'games' },
];

// The four 8-pin POST keyboard banks. Array position 0 is physical pin 1.
const KEY_BANKS = [
  { id: '1', keys: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] },
  { id: '2', keys: ['i', 'j', 'k', 'l', 'm', 'n', 'o', 'p'] },
  { id: '3', keys: ['q', 'r', 's', 't', 'u', 'v', 'w', 'x'] },
  { id: '4', keys: ['y', 'z', 'enter', 'space', 'backspace', 'dot', 'dash', 'slash'] },
];
const KEY_CHARS = { space: ' ', dot: '.', dash: '-', slash: '/' };
const WEB_KEYBOARD_KEYS = new Set([
  'enter', 'space', 'backspace', 'dot', 'dash', 'slash',
  ...'abcdefghijklmnopqrstuvwxyz'.split(''),
]);
// Some transmitter setups keep POSTing the pressed state and do not send a zero on release.
// Enter gets a slow repeat fallback so it can be pressed again after opening an app.
const ENTER_REPEAT_MS = 700;

// Stuck-key protection (applies to EVERY key, not just Enter).
// A key only types on a 0 -> 1 change. If a "released" POST is lost, arrives out of order, or
// the transmitter never sends zeros, that key would look held forever and never type again.
//   KEY_STALE_MS  : if a bank has been silent this long, forget its remembered state, so the
//                   next press is always seen as a fresh press.
//   KEY_REPEAT_MS : a key that stays at 1 this long is typed again (like keyboard auto-repeat).
//                   Set to 0 to turn repeat off.
const KEY_STALE_MS = 600;
const KEY_REPEAT_MS = 900;

// How many rows are redrawn while typing (small = fast) and for outputs/pages/replies.
// The panel draws one character per poll, so keep INPUT_ROWS small.
const INPUT_ROWS = 2;
const OUTPUT_ROWS = 8;

const EDITOR_MAX = FS_MAX_FILE_CHARS;
const TERM_MAX = 120;
const AI_DRAFT_MAX = 300;
const HIST_MAX = 20;
const DICE_SIDES = [4, 6, 8, 10, 12, 20, 100];

const newTerm = () => ({ buf: '', out: null, page: 0, cwd: '/', hist: [], histIdx: -1, busy: false, asyncGen: 0 });
const newEditor = () => ({ path: null, text: '', dirty: false, saveAs: null, scroll: null, returnTo: 'menu', notice: '' });
const newFiles = () => ({ cwd: '/', cursor: 0, newName: null, notice: '' });
const newGames = () => ({ screen: 'menu', cursor: 0, g: null });
const newAi = () => ({ shown: false, text: '', draft: '', notice: '' });
const newWeb = () => ({
  view: 'list', items: [], cursor: 0, query: '', typing: null, loading: false, notice: '',
  gen: 0, name: '', by: '', text: '', page: 0, exitArm: 0,
});

function makeOS() {
  return {
    power: false,
    app: 'menu',
    cursor: 0,
    bootedAt: 0,
    screen: '',
    lastKey: '',
    debounce: {},
    term: newTerm(),
    editor: newEditor(),
    files: newFiles(),
    clock: { showDate: false, use24h: true },
    dice: { side: 1, result: null },
    ai: newAi(),
    web: newWeb(),
    games: newGames(),
  };
}

const pad2 = (v) => String(v).padStart(2, '0');
const rollDie = (os) => 1 + Math.floor(Math.random() * DICE_SIDES[os.dice.side]);

// ---- screen layout: text -> rows of at most CHARS_PER_ROW characters ----

// Word wrap (used for AI replies and short notices).
function wrapWords(text) {
  const rows = [];
  let cur = '';
  for (let word of String(text).split(' ')) {
    while (word.length > CHARS_PER_ROW) {
      if (cur) { rows.push(cur); cur = ''; }
      rows.push(word.slice(0, CHARS_PER_ROW));
      word = word.slice(CHARS_PER_ROW);
    }
    if (!word) continue;
    if (!cur) cur = word;
    else if ((cur + ' ' + word).length <= CHARS_PER_ROW) cur += ' ' + word;
    else { rows.push(cur); cur = word; }
  }
  if (cur) rows.push(cur);
  return rows.length ? rows : [''];
}

// Hard wrap, keeps spaces and respects '\n' (used for typing and terminal output).
function layoutRows(text) {
  const rows = [];
  for (const line of String(text).split('\n')) {
    const chars = Array.from(line);
    if (!chars.length) rows.push('');
    for (let i = 0; i < chars.length; i += CHARS_PER_ROW) rows.push(chars.slice(i, i + CHARS_PER_ROW).join(''));
  }
  return rows;
}

const tailRows = (text, limit) => layoutRows(text).slice(-limit);
const fit = (text) => String(text).slice(0, CHARS_PER_ROW);

// Split text into pages of OUTPUT_ROWS rows. headerFn(page, pages) adds a header row;
// without one, a "1/3 up/down" footer row is added when there is more than one page.
function pagedRows(text, page, headerFn) {
  const all = layoutRows(text);
  let per = OUTPUT_ROWS - (headerFn ? 1 : 0);
  let pages = Math.max(1, Math.ceil(all.length / per));
  const footer = !headerFn && pages > 1;
  if (footer) {
    per = OUTPUT_ROWS - 1;
    pages = Math.max(1, Math.ceil(all.length / per));
  }
  const p = Math.min(Math.max(page | 0, 0), pages - 1);
  const rows = all.slice(p * per, (p + 1) * per);
  if (headerFn) rows.unshift(headerFn(p + 1, pages));
  if (footer) rows.push((p + 1) + '/' + pages + ' up/down');
  return { rows, page: p, pages };
}

// Codes that move the cursor from the end of a row (len characters used) to the next row.
function rowBreak(len) {
  if (NEWLINE_CODE !== null) return len === CHARS_PER_ROW ? [] : [NEWLINE_CODE & 127];
  return Array(Math.max(0, CHARS_PER_ROW - len)).fill(SPACE_CODE);
}

function codesForRows(rows) {
  const codes = [];
  rows.forEach((row, i) => {
    const chars = Array.from(row);
    codes.push(...chars.map(encode));
    if (i < rows.length - 1) codes.push(...rowBreak(chars.length));
  });
  return codes;
}

// Clear the panel, then draw the rows. Replaces whatever was still being drawn.
function osShow(t, rows) {
  const shown = rows.slice(0, 16);
  t.os.screen = shown.join('\n');
  t.queue = [];
  t.queue.push(...clearFrames());
  t.queue.push(...buildFrames(t, codesForRows(shown)));
}

// ---- what each app shows ----

function fmEntries(t) {
  const fm = t.os.files;
  let dir = lookup(fsRoot(t), splitPath('/', fm.cwd));
  if (!dir || dir.type !== 'dir') { fm.cwd = '/'; dir = fsRoot(t); }
  const list = [];
  if (fm.cwd !== '/') list.push({ name: '..', type: 'dir', up: true });
  for (const name of sortedNames(dir)) list.push({ name, type: dir.children[name].type });
  return list;
}

function osRows(t) {
  const os = t.os;
  switch (os.app) {
    case 'menu':
      return layoutRows('▶ ' + APPS[os.cursor].name + ' ' + (os.cursor + 1) + '/' + APPS.length);

    case 'term': {
      const tm = os.term;
      if (tm.out !== null) {
        const v = pagedRows(tm.out, tm.page);
        tm.page = v.page;
        return v.rows;
      }
      const shortCwd = tm.cwd.length > 8 ? '..' + tm.cwd.slice(-6) : tm.cwd;
      return tailRows(shortCwd + '# ' + tm.buf + '_', INPUT_ROWS);
    }

    case 'edit': {
      const ed = os.editor;
      if (ed.saveAs !== null) return tailRows('save as: ' + ed.saveAs + '_', INPUT_ROWS);
      if (ed.notice) return wrapWords(ed.notice);
      const label = ed.path ? (ed.path.length > 8 ? '..' + ed.path.slice(-6) : ed.path) : '(new)';
      if (ed.scroll !== null) {
        const v = pagedRows(ed.text || '(empty)', ed.scroll, (p, n) => fit('rd ' + label + ' ' + p + '/' + n));
        ed.scroll = v.page;
        return v.rows;
      }
      return [fit('edit ' + label + (ed.dirty ? '*' : ''))].concat(tailRows(ed.text + '_', INPUT_ROWS));
    }

    case 'files': {
      const fm = os.files;
      if (fm.newName !== null) return tailRows('new file: ' + fm.newName + '_', INPUT_ROWS);
      if (fm.notice) return wrapWords(fm.notice);
      const list = fmEntries(t);
      if (!list.length) return ['(no files)'];
      fm.cursor = Math.min(Math.max(fm.cursor, 0), list.length - 1);
      const e = list[fm.cursor];
      return layoutRows('▶ ' + e.name + (e.type === 'dir' ? '/' : '') + ' ' + (fm.cursor + 1) + '/' + list.length);
    }

    case 'clok': {
      const d = new Date();
      if (os.clock.showDate) {
        return [d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())];
      }
      let hours = d.getHours();
      if (!os.clock.use24h) hours = (hours % 12) || 12;
      return [pad2(hours) + ':' + pad2(d.getMinutes()) + (os.clock.use24h ? '' : (d.getHours() >= 12 ? ' PM' : ' AM'))];
    }

    case 'dice':
      return ['d' + DICE_SIDES[os.dice.side] + (os.dice.result === null ? '' : ': ' + os.dice.result)];

    case 'games':
      return gamesRows(t);

    case 'web': {
      const w = os.web;
      if (w.typing !== null) return tailRows('search: ' + w.typing + '_', INPUT_ROWS);
      if (w.notice) return wrapWords(w.notice);
      if (w.view === 'read') {
        const v = pagedRows(w.text || '(empty)', w.page, (p, n) => fit(w.name + ' ' + p + '/' + n));
        w.page = v.page;
        return v.rows;
      }
      if (!w.items.length) return ['(nothing)'];
      w.cursor = Math.min(Math.max(w.cursor, 0), w.items.length - 1);
      const e = w.items[w.cursor];
      return layoutRows('▶ ' + e.name + '\nby ' + e.by + ' ' + (w.cursor + 1) + '/' + w.items.length);
    }

    case 'ai': {
      const ai = os.ai;
      if (ai.notice) return wrapWords(ai.notice);
      if (ai.shown) return wrapWords(ai.text).slice(0, 16);
      return tailRows('AI:' + ai.draft + '_', INPUT_ROWS);
    }

    default:
      return ['err'];
  }
}

function redrawOS(t) {
  osShow(t, osRows(t));
}

// I/O key: on = menu, off = blank screen (typed text is forgotten, saved files are not).
// Mutates t.os instead of replacing it, so the debounce map survives toggles.
function osPower(t, on) {
  const os = t.os;
  if (!!os.power === !!on) return;   // already in that state
  abandonChat(t);
  os.power = !!on;
  os.app = 'menu';
  os.cursor = 0;
  os.screen = '';
  os.lastKey = '';
  os.term = newTerm();
  os.editor = newEditor();
  os.files = newFiles();
  os.clock = { showDate: false, use24h: true };
  os.dice = { side: 1, result: null };
  os.ai = newAi();
  os.web = newWeb();
  if (on) {
    os.bootedAt = Date.now();
    redrawOS(t);
    noteAction(t, 'OS on');
  } else {
    t.queue = [];
    t.queue.push(...clearFrames());
    noteAction(t, 'OS off');
  }
}

// ---- terminal ----

// The keyboard has no digit keys, so numbers are typed as words.
const NUMBER_WORDS = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5,
  six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
  sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
  thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
  hundred: 100, thousand: 1000,
};

function parseTerminalNumber(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) return Number(raw);
  return Object.prototype.hasOwnProperty.call(NUMBER_WORDS, raw) ? NUMBER_WORDS[raw] : NaN;
}

const USAGE = {
  ls: 'ls [-l] [path]', cd: 'cd [path]', pwd: 'pwd', cat: 'cat file',
  mkdir: 'mkdir dir', touch: 'touch file', rm: 'rm [-r] path',
  cp: 'cp from to', mv: 'mv from to or rename',
  write: 'write file text', append: 'append file text (new line)',
  edit: 'edit [file]', wc: 'wc file', head: 'head file [n]', tail: 'tail file [n]',
  find: 'find text', grep: 'grep text file', tree: 'tree [path]', df: 'df (space used)',
  run: 'run file (one command per line)', history: 'history',
  echo: 'echo text', time: 'time', date: 'date', ver: 'ver', about: 'about', sys: 'sys',
  uptime: 'uptime', whoami: 'whoami', rand: 'rand [max]', roll: 'roll [sides]', flip: 'flip',
  add: 'add a b', sub: 'sub a b', mul: 'mul a b', div: 'div a b', mod: 'mod a b', pow: 'pow a b',
  upper: 'upper text', reverse: 'reverse text', len: 'len text',
  clear: 'clear', exit: 'exit to menu', off: 'power off',
  browse: 'browse [text] (open shared files, search)', shared: 'same as browse',
  publish: 'publish file [name] (share with everyone)', pull: 'pull name [file] (copy shared file to you)',
  unpublish: 'unpublish name (remove your shared file)',
};

// One row each (16 columns). "help cmd" shows the usage of one command.
const HELP_TEXT = [
  'ls cd pwd cat', 'mkdir touch rm', 'cp mv write', 'append edit wc',
  'head tail find', 'grep tree df', 'run history', 'echo time date',
  'ver about sys', 'uptime whoami', 'rand roll flip', 'add sub mul div',
  'mod pow upper', 'reverse len', 'clear exit off', 'browse publish', 'pull unpublish', 'help cmd = usage',
].join('\n');

const NO_SCRIPT = new Set(['run', 'edit', 'open', 'nano', 'exit', 'off', 'clear', 'cls',
  'browse', 'shared', 'publish', 'pull', 'unpublish']);

// Run a shared-files job (it talks to Supabase, so it takes a moment). The terminal shows
// 'working...' and ignores keys until the answer arrives, then shows it.
const WORKING = 'working...';
function termAsync(t, work) {
  const tm = t.os.term;
  const my = ++tm.asyncGen;
  tm.busy = true;
  Promise.resolve(work).then((r) => r, (e) => 'err: ' + shortErr(e)).then((out) => {
    if (tm.asyncGen !== my) return;
    tm.busy = false;
    if (t.mode !== 'os' || !t.os.power || t.os.app !== 'term' || t.os.term !== tm || tm.out !== WORKING) return;
    tm.out = String(out);
    tm.page = 0;
    redrawOS(t);
  });
  return WORKING;
}

// Run every non-empty line of a script file. Returns the combined output.
function runScript(t, text) {
  const outs = [];
  for (const raw of String(text).split('\n').slice(0, 20)) {
    const line = raw.trim().toLowerCase();
    if (!line) continue;
    const c = line.split(/\s+/)[0];
    if (NO_SCRIPT.has(c)) { outs.push(c + ': not in script'); continue; }
    const o = execLine(t, line);
    if (o) outs.push(String(o));
  }
  return outs.join('\n') || 'ok';
}

// Execute one command line. Returns the output text, or null for "nothing to show".
function execLine(t, line) {
  const os = t.os;
  const tm = os.term;
  const root = fsRoot(t);
  const [cmd, ...args] = line.split(/\s+/);
  const d = new Date();
  const abs = (p) => pathStr(splitPath(tm.cwd, p));
  const usage = (name) => 'use: ' + USAGE[name];
  const done = (err) => (err ? cmd + ': ' + err : 'ok');
  const fileArg = (name) => {
    if (!name) return { err: usage(cmd) };
    const node = lookup(root, splitPath(tm.cwd, name));
    if (!node) return { err: cmd + ': no such file' };
    if (node.type !== 'file') return { err: cmd + ': is a dir' };
    return { node };
  };
  const countArg = (v) => {
    const n = v === undefined ? 4 : parseTerminalNumber(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 4;
  };

  switch (cmd) {
    // ---- help & info ----
    case 'help': case 'commands': case '?':
      if (args[0]) return USAGE[args[0]] ? args[0] + ': ' + USAGE[args[0]] : 'no help for ' + args[0];
      return HELP_TEXT;
    case 'echo':
      return args.join(' ');
    case 'time':
      return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
    case 'date':
      return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
    case 'ver': case 'version':
      return 'bldos v' + OS_VERSION;
    case 'about':
      return 'panel os';
    case 'hello':
      return 'hello!';
    case 'whoami':
      return 'user';
    case 'uptime':
      return Math.max(0, Math.floor((Date.now() - os.bootedAt) / 1000)) + ' sec';
    case 'sys': case 'neofetch': {
      const st = fsStats(root);
      const up = Math.max(0, Math.floor((Date.now() - os.bootedAt) / 1000));
      return 'bldos v' + OS_VERSION + '\nup ' + up + ' sec\nfiles ' + st.nodes + '/' + FS_MAX_NODES + '\nchars ' + st.chars;
    }
    case 'history':
      return tm.hist.slice(-8).join('\n') || '(none)';
    case 'clear': case 'cls':
      return '';
    case 'exit':
      os.app = 'menu';
      return null;
    case 'off':
      osPower(t, false);
      return null;

    // ---- small utilities ----
    case 'rand': {
      const maxArg = args.length ? parseTerminalNumber(args[0]) : 100;
      const max = Number.isFinite(maxArg) && maxArg > 0 ? Math.floor(maxArg) : 100;
      return String(Math.floor(Math.random() * max));
    }
    case 'roll': {
      const n = args.length ? parseTerminalNumber(args[0]) : 6;
      const sides = Number.isFinite(n) && n >= 2 ? Math.floor(n) : 6;
      return String(1 + Math.floor(Math.random() * sides));
    }
    case 'flip':
      return Math.random() < 0.5 ? 'heads' : 'tails';
    case 'add': case 'sub': case 'mul': case 'div': case 'mod': case 'pow': {
      const a = parseTerminalNumber(args[0]);
      const b = parseTerminalNumber(args[1]);
      if (args.length < 2 || !Number.isFinite(a) || !Number.isFinite(b)) return 'use number words';
      if ((cmd === 'div' || cmd === 'mod') && b === 0) return 'err: div by 0';
      const r = cmd === 'add' ? a + b : cmd === 'sub' ? a - b : cmd === 'mul' ? a * b
        : cmd === 'div' ? a / b : cmd === 'mod' ? a % b : Math.pow(a, b);
      return Number.isFinite(r) ? String(Math.round(r * 1000) / 1000) : 'err: overflow';
    }
    case 'upper':
      return args.join(' ').toUpperCase();
    case 'reverse':
      return Array.from(args.join(' ')).reverse().join('');
    case 'len':
      return String(args.join(' ').length);

    // ---- filesystem ----
    case 'pwd':
      return tm.cwd;
    case 'cd': {
      const segs = splitPath(tm.cwd, args[0] || '/');
      const n = lookup(root, segs);
      if (!n) return 'cd: no such dir';
      if (n.type !== 'dir') return 'cd: not a dir';
      tm.cwd = pathStr(segs);
      return null;
    }
    case 'ls': case 'dir': {
      const long = args.includes('-l');
      const segs = splitPath(tm.cwd, args.find((a) => !a.startsWith('-')) || '.');
      const node = lookup(root, segs);
      if (!node) return 'ls: no such path';
      if (node.type === 'file') return segs[segs.length - 1] + (long ? ' ' + node.content.length : '');
      const names = sortedNames(node);
      if (!names.length) return '(empty)';
      return names.map((n) => {
        const c = node.children[n];
        return n + (c.type === 'dir' ? '/' : (long ? ' ' + c.content.length : ''));
      }).join('\n');
    }
    case 'tree': {
      const segs = splitPath(tm.cwd, args[0] || '.');
      const node = lookup(root, segs);
      if (!node) return 'tree: no such path';
      if (node.type === 'file') return segs[segs.length - 1];
      const lines = [];
      const walk = (dir, depth) => {
        for (const name of sortedNames(dir)) {
          if (lines.length >= 60) return;
          const c = dir.children[name];
          lines.push('  '.repeat(depth) + name + (c.type === 'dir' ? '/' : ''));
          if (c.type === 'dir') walk(c, depth + 1);
        }
      };
      walk(node, 0);
      return lines.length ? lines.join('\n') : '(empty)';
    }
    case 'cat': {
      const f = fileArg(args[0]);
      return f.err || f.node.content || '(empty)';
    }
    case 'head': case 'tail': {
      const f = fileArg(args[0]);
      if (f.err) return f.err;
      const n = countArg(args[1]);
      const lines = f.node.content.split('\n');
      return (cmd === 'head' ? lines.slice(0, n) : lines.slice(-n)).join('\n') || '(empty)';
    }
    case 'wc': {
      const f = fileArg(args[0]);
      if (f.err) return f.err;
      const c = f.node.content;
      return (c ? c.split('\n').length : 0) + ' lines\n' + c.split(/\s+/).filter(Boolean).length + ' words\n' + c.length + ' chars';
    }
    case 'grep': {
      if (args.length < 2) return usage('grep');
      const f = fileArg(args[1]);
      if (f.err) return f.err;
      const hits = f.node.content.split('\n').filter((l) => l.includes(args[0]));
      return hits.length ? hits.join('\n') : '(none)';
    }
    case 'find': {
      if (!args[0]) return usage('find');
      const startSegs = splitPath(tm.cwd, '.');
      const start = lookup(root, startSegs);
      const hits = [];
      const walk = (dir, segs) => {
        for (const name of sortedNames(dir)) {
          if (hits.length >= 40) return;
          const p = segs.concat(name);
          if (name.includes(args[0])) hits.push(pathStr(p));
          if (dir.children[name].type === 'dir') walk(dir.children[name], p);
        }
      };
      if (start && start.type === 'dir') walk(start, startSegs);
      return hits.length ? hits.join('\n') : '(none)';
    }
    case 'df': {
      const st = fsStats(root);
      return 'files ' + st.nodes + '/' + FS_MAX_NODES + '\nchars ' + st.chars + '/' + FS_MAX_TOTAL_CHARS;
    }
    case 'mkdir': case 'touch': {
      if (!args.length) return usage(cmd);
      for (const a of args) {
        let err;
        if (cmd === 'mkdir') {
          err = fsMkdir(t, abs(a));
        } else {
          const ex = lookup(root, splitPath(tm.cwd, a));
          if (ex) { ex.mtime = Date.now(); scheduleSave(); err = null; }
          else err = fsWriteFile(t, abs(a), '');
        }
        if (err) return cmd + ': ' + err;
      }
      return 'ok';
    }
    case 'rm': {
      const recursive = args.includes('-r') || args.includes('-rf');
      const targets = args.filter((a) => !a.startsWith('-'));
      if (!targets.length) return usage('rm');
      for (const a of targets) {
        const err = fsRemove(t, abs(a), recursive);
        if (err) return 'rm: ' + err;
      }
      return 'ok';
    }
    case 'cp': case 'mv':
      if (args.length < 2) return usage(cmd);
      return done(cmd === 'cp' ? fsCopy(t, abs(args[0]), abs(args[1])) : fsMove(t, abs(args[0]), abs(args[1])));
    case 'write': case 'append': {
      if (args.length < (cmd === 'append' ? 2 : 1)) return usage(cmd);
      const text = args.slice(1).join(' ');
      const p = abs(args[0]);
      let content = text;
      if (cmd === 'append') {
        const ex = lookup(root, splitPath('/', p));
        if (ex && ex.type === 'file' && ex.content) content = ex.content + '\n' + text;
      }
      return done(fsWriteFile(t, p, content));
    }
    case 'edit': case 'open': case 'nano': {
      if (!args[0]) {
        os.editor = newEditor();
        os.editor.returnTo = 'term';
        os.app = 'edit';
        return null;
      }
      const err = openEditor(t, abs(args[0]), 'term');
      return err ? 'edit: ' + err : null;
    }
    case 'run': {
      const f = fileArg(args[0]);
      return f.err || runScript(t, f.node.content);
    }

    // ---- shared files (Supabase) ----
    case 'browse': case 'shared':
      os.app = 'web';
      os.web = newWeb();
      webLoad(t, args.join(' '));
      return null;
    case 'publish': {
      if (!args[0]) return usage('publish');
      const f = fileArg(args[0]);
      if (f.err) return f.err;
      const name = sharedName(args[1] || args[0].split('/').pop());
      if (!name) return 'publish: bad name';
      return termAsync(t, sharedPut(t, name, f.node.content, 'os')
        .then((r) => (r.updated ? 'updated ' : 'shared ') + r.name));
    }
    case 'pull': {
      const name = sharedName(args[0]);
      if (!name) return usage('pull');
      const dest = abs(args[1] || name);
      if (lookup(root, splitPath('/', dest))) return 'pull: exists';
      return termAsync(t, sharedGet(t, name).then((f) => {
        const err = fsWriteFile(t, dest, f.content);
        return err ? 'pull: ' + err : 'saved ' + dest;
      }));
    }
    case 'unpublish': {
      const name = sharedName(args[0]);
      if (!name) return usage('unpublish');
      return termAsync(t, sharedDelete(t, name).then((r) => 'removed ' + r.name));
    }

    default:
      return 'err: ' + cmd;
  }
}

// ENTER in the terminal.
function runCommand(t) {
  const tm = t.os.term;
  if (tm.busy) return;
  const line = tm.buf.trim().toLowerCase();
  tm.buf = '';
  tm.out = null;
  tm.page = 0;
  tm.histIdx = -1;
  if (!line) return;
  tm.hist.push(line);
  if (tm.hist.length > HIST_MAX) tm.hist.shift();
  if (!lookup(fsRoot(t), splitPath('/', tm.cwd))) tm.cwd = '/';   // the folder was removed
  const out = execLine(t, line);
  tm.out = out === undefined || out === null ? null : String(out);
}

function termHistory(tm, key) {
  if (!tm.hist.length) return;
  if (key === 'up') {
    tm.histIdx = tm.histIdx < 0 ? tm.hist.length - 1 : Math.max(0, tm.histIdx - 1);
  } else {
    if (tm.histIdx < 0) return;
    tm.histIdx++;
    if (tm.histIdx >= tm.hist.length) { tm.histIdx = -1; tm.buf = ''; return; }
  }
  tm.buf = tm.hist[tm.histIdx];
}

function termKey(t, key) {
  const os = t.os;
  const tm = os.term;
  if (key === 'select') { os.app = 'menu'; return; }
  if (tm.busy) return;                                       // wait for the shared-files answer
  if (tm.out !== null) {
    if (key === 'up' || key === 'down') {                    // page through long output
      const pages = pagedRows(tm.out, 0).pages;
      tm.page = Math.min(Math.max(tm.page + (key === 'down' ? 1 : -1), 0), pages - 1);
      return;
    }
    tm.out = null;                                           // any other key leaves the output
    tm.buf = '';
    tm.page = 0;
  }
  // FN1 does nothing while typing (it used to clear the line), so a stray press loses nothing.
  if (key === 'fn2') tm.buf = tm.buf.slice(0, -1);
  else if (key === 'up' || key === 'down') termHistory(tm, key);
}

// ---- text editor ----

// Open a file (or a new file name) in the editor. Returns an error string or null.
function openEditor(t, p, returnTo) {
  const os = t.os;
  const segs = splitPath('/', p);
  const node = lookup(fsRoot(t), segs);
  if (node && node.type === 'dir') return 'is a dir';
  if (!node) {
    const s = fsSplit(t, pathStr(segs));
    if (s.err) return s.err;
  }
  os.editor = Object.assign(newEditor(), { path: pathStr(segs), text: node ? node.content : '', returnTo });
  os.app = 'edit';
  return null;
}

function leaveEditor(t) {
  const to = t.os.editor.returnTo;
  t.os.app = to === 'term' || to === 'files' ? to : 'menu';
}

function editorSave(t) {
  const ed = t.os.editor;
  if (!ed.path) { ed.saveAs = ''; return; }          // unnamed document: ask for a name
  const err = fsWriteFile(t, ed.path, ed.text);
  if (err) ed.notice = 'save failed: ' + err;
  else { ed.dirty = false; ed.notice = 'saved'; }
}

// ENTER while the "save as" name is being typed.
function editorConfirmName(t) {
  const ed = t.os.editor;
  const segs = splitPath('/', String(ed.saveAs).trim());
  const target = pathStr(segs);
  ed.saveAs = null;
  const err = fsWriteFile(t, target, ed.text);
  if (err) { ed.notice = 'save failed: ' + err; return; }
  ed.path = target;
  ed.dirty = false;
  ed.notice = 'saved ' + target;
}

function editorKey(t, key) {
  const ed = t.os.editor;
  if (ed.saveAs !== null) {                           // typing a file name
    if (key === 'select') ed.saveAs = null;
    else if (key === 'fn2') ed.saveAs = ed.saveAs.slice(0, -1);
    return;
  }
  ed.notice = '';
  if (key === 'fn1') {
    if (ed.path) editorSave(t);                      // unnamed: FN1 never opens the name prompt
    else ed.notice = 'unsaved: select=save';
  } else if (key === 'fn2') {
    ed.scroll = null;
    if (ed.text.length) { ed.text = ed.text.slice(0, -1); ed.dirty = true; }
  } else if (key === 'up') {
    ed.scroll = ed.scroll === null ? 0 : ed.scroll - 1;
  } else if (key === 'down') {
    ed.scroll = ed.scroll === null ? 0 : ed.scroll + 1;
  } else if (key === 'select') {
    if (ed.dirty && !(ed.path === null && !ed.text)) {
      if (!ed.path) { ed.saveAs = ''; return; }       // unnamed: ask for a name first
      const err = fsWriteFile(t, ed.path, ed.text);
      if (err) { ed.notice = 'save failed: ' + err; return; }
      ed.dirty = false;
    }
    leaveEditor(t);
  }
}

// ---- file manager ----

function fmGoUp(fm) {
  const segs = splitPath('/', fm.cwd);
  segs.pop();
  fm.cwd = pathStr(segs);
  fm.cursor = 0;
}

function fmOpen(t) {
  const fm = t.os.files;
  const list = fmEntries(t);
  const e = list[Math.min(fm.cursor, list.length - 1)];
  if (!e) return;
  if (e.up) return fmGoUp(fm);
  const target = pathStr(splitPath(fm.cwd, e.name));
  if (e.type === 'dir') { fm.cwd = target; fm.cursor = 0; return; }
  const err = openEditor(t, target, 'files');
  if (err) fm.notice = 'open failed: ' + err;
}

// ENTER while the new file name is being typed.
function fmCreate(t) {
  const fm = t.os.files;
  const name = fm.newName.trim().toLowerCase();
  fm.newName = null;
  const parts = name.split('/').filter(Boolean);
  if (!parts.length || !parts.every(validName)) { fm.notice = 'bad name'; return; }
  const err = openEditor(t, pathStr(splitPath(fm.cwd, name)), 'files');   // saved on first save
  if (err) fm.notice = 'open failed: ' + err;
}

function filesKey(t, key) {
  const os = t.os;
  const fm = os.files;
  if (fm.newName !== null) {                          // typing a new file name
    if (key === 'select') fm.newName = null;
    else if (key === 'fn2') fm.newName = fm.newName.slice(0, -1);
    return;
  }
  fm.notice = '';
  const list = fmEntries(t);
  if (key === 'down') fm.cursor = list.length ? (fm.cursor + 1) % list.length : 0;
  else if (key === 'up') fm.cursor = list.length ? (fm.cursor - 1 + list.length) % list.length : 0;
  else if (key === 'select') fmOpen(t);
  else if (key === 'fn1') {
    if (fm.cwd !== '/') fmGoUp(fm);
    else if (fm.exitArm && Date.now() - fm.exitArm < 2000) { fm.exitArm = 0; os.app = 'menu'; }
    else { fm.exitArm = Date.now(); fm.notice = 'fn1 again=exit'; }   // needs two presses to leave
  }
  else if (key === 'fn2') fm.newName = '';
}

// ---- browser (shared files from Supabase) ----

const shortErr = (e) => cleanReply(String((e && e.message) || e || 'unknown error')).slice(0, 60);

// Is this browser screen still the one a background request was started for?
function webAlive(t, w, my) {
  return t.mode === 'os' && t.os.power && t.os.app === 'web' && t.os.web === w && w.gen === my;
}

// Load the list of shared files (optionally searched) in the background.
function webLoad(t, query) {
  const w = t.os.web;
  const my = ++w.gen;
  w.view = 'list';
  w.query = query || '';
  w.items = [];
  w.cursor = 0;
  w.loading = true;
  w.notice = 'loading...';
  sharedList(t, w.query).then((items) => ({ items }), (e) => ({ error: shortErr(e) })).then((r) => {
    if (!webAlive(t, w, my)) return;
    w.loading = false;
    if (r.error) w.notice = 'error: ' + r.error;
    else {
      w.items = r.items;
      w.notice = r.items.length ? '' : (w.query ? 'no results' : 'nothing shared yet');
    }
    redrawOS(t);
  });
}

// Open the highlighted shared file for reading.
function webOpenItem(t) {
  const w = t.os.web;
  const e = w.items[Math.min(w.cursor, w.items.length - 1)];
  if (!e) return;
  const my = ++w.gen;
  w.view = 'read';
  w.name = e.name;
  w.by = e.by;
  w.text = '';
  w.page = 0;
  w.loading = true;
  w.notice = 'loading...';
  sharedGet(t, e.name).then((f) => ({ f }), (er) => ({ error: shortErr(er) })).then((r) => {
    if (!webAlive(t, w, my)) return;
    w.loading = false;
    if (r.error) { w.notice = 'error: ' + r.error; w.view = 'list'; }
    else { w.notice = ''; w.text = r.f.content; }
    redrawOS(t);
  });
}

// FN2 while reading: keep a copy in your own files.
function webSaveCopy(t) {
  const w = t.os.web;
  if (lookup(fsRoot(t), [w.name])) { w.notice = 'you already have ' + w.name; return; }
  const err = fsWriteFile(t, '/' + w.name, w.text);
  w.notice = err ? 'save failed: ' + err : 'saved to /' + w.name;
}

function webKey(t, key) {
  const os = t.os;
  const w = os.web;
  if (w.typing !== null) {                            // typing a search
    if (key === 'select') w.typing = null;
    else if (key === 'fn2') w.typing = w.typing.slice(0, -1);
    return;
  }
  if (w.loading) {                                    // only leaving works while loading
    if (key === 'select' || key === 'fn1') {
      w.gen++;
      w.loading = false;
      w.notice = '';
      if (w.view === 'read') w.view = 'list'; else os.app = 'menu';
    }
    return;
  }
  w.notice = '';
  if (w.view === 'read') {
    if (key === 'down') w.page++;
    else if (key === 'up') w.page = Math.max(0, w.page - 1);
    else if (key === 'fn1' || key === 'select') { w.view = 'list'; w.text = ''; }
    else if (key === 'fn2') webSaveCopy(t);
    return;
  }
  const n = w.items.length;
  if (key === 'down') w.cursor = n ? (w.cursor + 1) % n : 0;
  else if (key === 'up') w.cursor = n ? (w.cursor - 1 + n) % n : 0;
  else if (key === 'select') webOpenItem(t);
  else if (key === 'fn2') w.typing = '';
  else if (key === 'fn1') {
    if (w.query) webLoad(t, '');                      // leave the search first
    else if (w.exitArm && Date.now() - w.exitArm < 2000) { w.exitArm = 0; os.app = 'menu'; }
    else { w.exitArm = Date.now(); w.notice = 'fn1 again=exit'; }
  }
}

// ENTER in the browser.
function webEnter(t) {
  const w = t.os.web;
  if (w.typing !== null) { const q = w.typing.trim(); w.typing = null; webLoad(t, q); return; }
  if (w.loading) return;
  w.notice = '';
  if (w.view === 'list') webOpenItem(t); else w.page++;
}

// ---- ai chat ----

function aiKey(t, key) {
  const ai = t.os.ai;
  if (key === 'select') { abandonChat(t); ai.notice = ''; t.os.app = 'menu'; return; }
  if (t.chatBusy) return;
  if (ai.shown) { ai.shown = false; ai.text = ''; ai.draft = ''; }
  ai.notice = '';
  if (key === 'fn2') ai.draft = ai.draft.slice(0, -1);
}

// ---- games (all played with the keyboard letters) ----

const HANG_WORDS = ['panel', 'signal', 'switch', 'button', 'screen', 'letter', 'cursor', 'wiring',
  'circuit', 'battery', 'tunnel', 'server', 'pixel', 'binary', 'planet', 'rocket', 'castle',
  'dragon', 'forest', 'garden', 'island', 'jungle', 'magnet', 'marble', 'puzzle', 'shadow',
  'spider', 'thunder', 'turtle', 'window', 'yellow', 'zipper', 'anchor', 'bridge', 'candle'];
const pick = (list) => list[Math.floor(Math.random() * list.length)];
const CARD_NAMES = ['', 'ace', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'jack', 'queen', 'king'];
const TTT_KEYS = 'qweasdzxc';
const TTT_LINES = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
const tttWinner = (b) => {
  for (const [a, c, d] of TTT_LINES) if (b[a] !== '.' && b[a] === b[c] && b[a] === b[d]) return b[a];
  return b.includes('.') ? null : 'draw';
};
function tttCpu(b) {
  const free = [];
  b.forEach((v, i) => { if (v === '.') free.push(i); });
  for (const who of ['O', 'X']) {                       // win first, then block
    for (const i of free) {
      const c = b.slice(); c[i] = who;
      if (tttWinner(c) === who) return i;
    }
  }
  if (free.includes(4)) return 4;
  return pick(free);
}

const GAME_LIST = [
  { id: 'hang', name: 'hangman',
    init: () => ({ word: pick(HANG_WORDS), guessed: '', lives: 6, over: false }),
    key(g, ch) {
      if (g.over) return Object.assign(g, this.init());
      if (!/^[a-z]$/.test(ch) || g.guessed.includes(ch)) return;
      g.guessed += ch;
      if (!g.word.includes(ch)) g.lives--;
      if (g.lives <= 0 || [...g.word].every((c) => g.guessed.includes(c))) g.over = true;
    },
    rows(g) {
      const won = [...g.word].every((c) => g.guessed.includes(c));
      if (g.over) return won ? [g.word, 'you win! any key'] : ['it was ' + g.word, 'you lose any key'];
      const mask = [...g.word].map((c) => (g.guessed.includes(c) ? c : '_')).join(' ');
      const wrong = [...g.guessed].filter((c) => !g.word.includes(c)).join('');
      return [fit(mask), fit('lives ' + g.lives + ' ' + wrong)];
    } },
  { id: 'rps', name: 'rock paper',
    init: () => ({ w: 0, l: 0, d: 0, last: '' }),
    key(g, ch) {
      const names = { r: 'rok', p: 'pap', s: 'sci' };
      if (!names[ch]) return;
      const cpu = pick(['r', 'p', 's']);
      const beats = { r: 's', p: 'r', s: 'p' };
      let res = 'tie';
      if (ch !== cpu) res = beats[ch] === cpu ? 'win' : 'lose';
      if (res === 'win') g.w++; else if (res === 'lose') g.l++; else g.d++;
      g.last = names[ch] + ' v ' + names[cpu] + ' ' + res;
    },
    rows(g) { return ['r p or s?', fit(g.last), fit('w' + g.w + ' l' + g.l + ' d' + g.d)]; } },
  { id: 'cards', name: 'high low',
    init: () => ({ cur: 1 + Math.floor(Math.random() * 13), streak: 0, best: 0, msg: '' }),
    key(g, ch) {
      if (ch !== 'h' && ch !== 'l') return;
      const next = 1 + Math.floor(Math.random() * 13);
      if (next === g.cur) g.msg = 'same card, push';
      else if ((ch === 'h') === (next > g.cur)) { g.streak++; g.best = Math.max(g.best, g.streak); g.msg = 'right!'; }
      else { g.streak = 0; g.msg = 'wrong!'; }
      g.cur = next;
    },
    rows(g) {
      const r = ['card: ' + CARD_NAMES[g.cur], 'h higher l lower', fit('run ' + g.streak + ' best ' + g.best)];
      if (g.msg) r.push(fit(g.msg));
      return r;
    } },
  { id: 'ttt', name: 'tic tac toe',
    init: () => ({ b: Array(9).fill('.'), msg: '', over: false }),
    key(g, ch) {
      if (g.over) return Object.assign(g, this.init());
      const i = TTT_KEYS.indexOf(ch);
      if (i < 0 || g.b[i] !== '.') return;
      g.b[i] = 'X';
      let w = tttWinner(g.b);
      if (!w) { g.b[tttCpu(g.b)] = 'O'; w = tttWinner(g.b); }
      if (w) { g.over = true; g.msg = w === 'X' ? 'you win! any key' : w === 'O' ? 'cpu wins any key' : 'draw! any key'; }
    },
    rows(g) {
      const b = g.b;
      return [b.slice(0, 3).join('|'), b.slice(3, 6).join('|'), b.slice(6).join('|'), g.msg || 'keys qwe/asd/zxc'];
    } },
];

function gamesRows(t) {
  const gm = t.os.games || (t.os.games = newGames());
  if (gm.screen === 'menu') {
    gm.cursor = Math.min(Math.max(gm.cursor, 0), GAME_LIST.length - 1);
    return layoutRows('▶ ' + GAME_LIST[gm.cursor].name + ' ' + (gm.cursor + 1) + '/' + GAME_LIST.length);
  }
  const def = GAME_LIST.find((x) => x.id === gm.screen);
  return def.rows(gm.g);
}

function gamesStart(gm, def) { gm.screen = def.id; gm.g = def.init(); }

// Game controls. Inside a game UP/DOWN/FN1/FN2 do nothing, so a stray press can never
// wreck a game; SELECT goes back.
function gamesKey(t, key) {
  const os = t.os;
  const gm = os.games || (os.games = newGames());
  if (key === 'select') {
    if (gm.screen === 'menu') os.app = 'menu';
    else { gm.screen = 'menu'; gm.g = null; }
    return;
  }
  if (gm.screen !== 'menu') return;
  if (key === 'down' || key === 'fn2') gm.cursor = (gm.cursor + 1) % GAME_LIST.length;
  else if (key === 'up' || key === 'fn1') gm.cursor = (gm.cursor - 1 + GAME_LIST.length) % GAME_LIST.length;
}

function gamesEnter(t) {
  const gm = t.os.games || (t.os.games = newGames());
  if (gm.screen === 'menu') gamesStart(gm, GAME_LIST[gm.cursor]);
  else gm.g = GAME_LIST.find((x) => x.id === gm.screen).init();   // ENTER restarts
}

function gameChar(t, ch) {
  const gm = t.os.games || (t.os.games = newGames());
  if (gm.screen === 'menu') {                         // a letter jumps to a game: h r c t
    for (let i = 1; i <= GAME_LIST.length; i++) {
      const idx = (gm.cursor + i) % GAME_LIST.length;
      if (GAME_LIST[idx].name.startsWith(ch)) { gm.cursor = idx; break; }
    }
    return;
  }
  GAME_LIST.find((x) => x.id === gm.screen).key(gm.g, ch);
}

// ---- menu and other apps ----

function menuKey(t, key) {
  const os = t.os;
  if (key === 'down' || key === 'fn2') os.cursor = (os.cursor + 1) % APPS.length;
  else if (key === 'up' || key === 'fn1') os.cursor = (os.cursor - 1 + APPS.length) % APPS.length;
  else if (key === 'select') {
    os.app = APPS[os.cursor].id;
    if (os.app === 'term') { os.term.buf = ''; os.term.out = null; os.term.page = 0; os.term.histIdx = -1; os.term.busy = false; }
    if (os.app === 'edit') os.editor = newEditor();
    if (os.app === 'files') { os.files.newName = null; os.files.notice = ''; }
    if (os.app === 'web') { os.web = newWeb(); webLoad(t, ''); }
    if (os.app === 'dice') os.dice.result = rollDie(os);
    if (os.app === 'games') os.games = newGames();
    if (os.app === 'ai') {
      os.ai = newAi();
      clearHistory(t);
    }
  }
}

function appKey(t, key) {
  const os = t.os;
  switch (os.app) {
    case 'ai': aiKey(t, key); break;
    case 'term': termKey(t, key); break;
    case 'edit': editorKey(t, key); break;
    case 'files': filesKey(t, key); break;
    case 'web': webKey(t, key); break;
    case 'games': gamesKey(t, key); break;
    case 'clok':
      if (key === 'select') os.app = 'menu';
      else if (key === 'fn1') os.clock.showDate = !os.clock.showDate;
      else if (key === 'fn2') os.clock.use24h = !os.clock.use24h;
      break;
    case 'dice':
      if (key === 'select') os.app = 'menu';
      else if (key === 'fn1') os.dice.result = rollDie(os);
      else if (key === 'fn2' || key === 'down') {
        os.dice.side = (os.dice.side + 1) % DICE_SIDES.length;
        os.dice.result = null;
      } else if (key === 'up') {
        os.dice.side = (os.dice.side - 1 + DICE_SIDES.length) % DICE_SIDES.length;
        os.dice.result = null;
      }
      break;
    default:
      os.app = 'menu';
  }
}

// One control press from the main transmitter or the web page.
function osKey(t, key) {
  const now = Date.now();
  const last = (t.os.debounce && t.os.debounce[key]) || 0;
  if (OS_DEBOUNCE_MS > 0 && last && now - last < OS_DEBOUNCE_MS) return false;
  if (!t.os.debounce) t.os.debounce = {};
  t.os.debounce[key] = now;

  if (key === 'power') {
    osPower(t, !t.os.power);
    noteAction(t, 'OS power ' + (t.os.power ? 'on' : 'off'));
    return true;
  }
  if (!t.os.power) { noteAction(t, 'OS ' + key + ' ignored (off)'); return false; }

  // Support ENTER on the main transmitter's optional pin 7 as well as /keys/4 pin 3.
  // Both inputs use the same app-aware handler so Enter behaves identically everywhere.
  if (key === 'enter') return keyboardEnter(t);

  t.os.lastKey = key;
  if (t.os.app === 'menu') menuKey(t, key);
  else appKey(t, key);

  if (!t.os.power) { noteAction(t, 'OS off (terminal)'); return true; }
  redrawOS(t);
  noteAction(t, 'OS ' + key + ' (' + t.os.app + ')');
  return true;
}

// Main transmitter pin input remains available for power/navigation/FN controls.
function osPins(t, bits) {
  const prev = t.prevIn || '00000000';
  const pressed = [];
  for (let i = 0; i < OS_PINS.length; i++) {
    const name = OS_PINS[i];
    const rose = bits[i] === '1' && prev[i] === '0';
    const powerFell = name === 'power' && POWER_ON_FALLING_EDGE && bits[i] === '0' && prev[i] === '1';
    if (rose || powerFell) pressed.push(name);
  }
  if (pressed.length > 1) {
    noteAction(t, 'OS ignored simultaneous buttons: ' + pressed.join(' + '));
    return false;
  }
  if (pressed.length === 1) return osKey(t, pressed[0]);
  return false;
}

// ---- keyboard (letters, space, . - /, backspace, enter) ----

// Put one character into whichever app is open. Returns false if the app takes no text.
function textInput(t, ch) {
  const os = t.os;
  if (os.app === 'web') {
    const w = os.web;
    if (w.typing !== null) {
      if (/^[a-z0-9._ -]$/.test(ch) && w.typing.length < 30) w.typing += ch;
      return true;
    }
    if (w.view === 'list' && !w.loading) {            // jump to the next name starting with ch
      w.notice = '';
      for (let i = 1; i <= w.items.length; i++) {
        const idx = (w.cursor + i) % w.items.length;
        if (w.items[idx].name.startsWith(ch)) { w.cursor = idx; break; }
      }
    }
    return true;
  }
  if (os.app === 'term') {
    const tm = os.term;
    if (tm.busy) return true;                         // a shared-files command is still working
    if (tm.out !== null) { tm.out = null; tm.buf = ''; tm.page = 0; }
    tm.histIdx = -1;
    if (tm.buf.length < TERM_MAX) tm.buf += ch;
    return true;
  }
  if (os.app === 'edit') {
    const ed = os.editor;
    if (ed.saveAs !== null) {
      if (/^[a-z0-9._\/ -]$/.test(ch) && ed.saveAs.length < 40) ed.saveAs += (ch === ' ' ? '-' : ch);
      return true;
    }
    ed.notice = '';
    ed.scroll = null;
    if (ed.text.length < EDITOR_MAX) { ed.text += ch; ed.dirty = true; }
    return true;
  }
  if (os.app === 'ai') {
    const ai = os.ai;
    if (t.chatBusy) return false;                     // wait for the answer
    if (ai.shown) { ai.shown = false; ai.text = ''; ai.draft = ''; }
    ai.notice = '';
    if (ai.draft.length < AI_DRAFT_MAX) ai.draft += ch;
    return true;
  }
  if (os.app === 'games') { gameChar(t, ch); return true; }
  if (os.app === 'menu') {                            // a letter jumps to the next app starting with it
    for (let i = 1; i <= APPS.length; i++) {
      const idx = (os.cursor + i) % APPS.length;
      if (APPS[idx].name.startsWith(ch)) { os.cursor = idx; break; }
    }
    return true;
  }
  if (os.app === 'clok' || os.app === 'dice') return true;   // letters are accepted, they just do nothing
  if (os.app === 'files') {
    const fm = os.files;
    if (fm.newName !== null) {
      if (/^[a-z0-9._\/ -]$/.test(ch) && fm.newName.length < 40) fm.newName += (ch === ' ' ? '-' : ch);
      return true;
    }
    fm.notice = '';
    const list = fmEntries(t);                        // jump to the next name starting with ch
    for (let i = 1; i <= list.length; i++) {
      const idx = (fm.cursor + i) % list.length;
      if (list[idx].name.startsWith(ch)) { fm.cursor = idx; break; }
    }
    return true;
  }
  return false;
}

function keyboardChar(t, ch) {
  const label = ch === ' ' ? 'space' : ch;
  if (!t.os.power || t.mode !== 'os') {
    noteAction(t, 'keyboard ' + label + ' ignored (OS off or not in OS mode)');
    return false;
  }
  if (!textInput(t, ch)) {
    noteAction(t, 'keyboard ' + label + ' ignored (' + (t.chatBusy ? 'ai is thinking' : 'open terminal, text edit, files, browser or ai chat') + ')');
    return false;
  }
  t.os.lastKey = label;
  t.lastKeyboardKey = label;
  redrawOS(t);
  noteAction(t, 'keyboard key ' + label + ' (' + t.os.app + ')');
  return true;
}

function keyboardBackspace(t) {
  if (!t.os.power || t.mode !== 'os') {
    noteAction(t, 'keyboard BACKSPACE ignored (OS off or not in OS mode)');
    return false;
  }
  const os = t.os;
  const ok = ['term', 'edit', 'ai', 'files', 'web'].includes(os.app)
    && !(os.app === 'ai' && t.chatBusy)
    && !(os.app === 'files' && os.files.newName === null)
    && !(os.app === 'web' && os.web.typing === null);
  if (!ok) { noteAction(t, 'keyboard BACKSPACE ignored (' + os.app + ')'); return false; }
  appKey(t, 'fn2');                                   // FN2 is backspace in every text app
  os.lastKey = 'backspace';
  t.lastKeyboardKey = 'BACKSPACE';
  redrawOS(t);
  noteAction(t, 'keyboard BACKSPACE (' + os.app + ')');
  return true;
}

// The dedicated Enter key has app-specific behavior.
function keyboardEnter(t) {
  if (!t.os.power || t.mode !== 'os') {
    noteAction(t, 'keyboard ENTER ignored (OS off or not in OS mode)');
    return false;
  }
  const os = t.os;
  os.lastKey = 'enter';
  t.lastKeyboardKey = 'ENTER';

  // ENTER is also the confirm key on the app menu. It was previously ignored there.
  if (os.app === 'menu') {
    menuKey(t, 'select');
    redrawOS(t);
    noteAction(t, 'keyboard ENTER opened ' + os.app);
    return true;
  }
  if (os.app === 'games') {
    gamesEnter(t);
    redrawOS(t);
    noteAction(t, 'keyboard ENTER (games)');
    return true;
  }
  if (os.app === 'clok' || os.app === 'dice') {
    appKey(t, 'select');
    redrawOS(t);
    noteAction(t, 'keyboard ENTER (' + os.app + ')');
    return true;
  }

  if (os.app === 'term') {
    recordActivity(t, 'terminal-command', 'Ran terminal command: ' + String(os.term.buf || '').slice(0, 150), null, 'Ran terminal command: ' + String(os.term.buf || ''));
    runCommand(t);
    if (t.os.power) redrawOS(t); // 'off' must leave the clear frame intact
    noteAction(t, 'keyboard ENTER ran terminal command');
    return true;
  }

  if (os.app === 'edit') {
    const ed = os.editor;
    if (ed.saveAs !== null) {
      editorConfirmName(t);
    } else {
      ed.notice = '';
      ed.scroll = null;
      if (ed.text.length < EDITOR_MAX) { ed.text += '\n'; ed.dirty = true; }
    }
    redrawOS(t);
    noteAction(t, 'keyboard ENTER (text edit)');
    return true;
  }

  if (os.app === 'files') {
    if (os.files.newName !== null) fmCreate(t);
    else { os.files.notice = ''; fmOpen(t); }
    redrawOS(t);
    noteAction(t, 'keyboard ENTER (files)');
    return true;
  }

  if (os.app === 'web') {
    webEnter(t);
    redrawOS(t);
    noteAction(t, 'keyboard ENTER (browser)');
    return true;
  }

  if (os.app === 'ai') {
    const ai = os.ai;
    if (t.chatBusy) { noteAction(t, 'AI ENTER ignored (still working)'); return false; }
    const message = normalizeText(ai.draft).trim().slice(0, MAX_INPUT_CHARS);
    if (!message) { noteAction(t, 'AI ENTER ignored (empty message)'); return false; }
    if (!groqKey) {
      ai.notice = 'no groq key: save one on the web page';
      redrawOS(t);
      noteAction(t, 'AI ENTER ignored (no Groq key)');
      return false;
    }
    runOsChat(t, message).catch((e) => noteAction(t, 'AI chat crashed: ' + e.message));
    noteAction(t, 'keyboard ENTER sent AI message');
    return true;
  }

  noteAction(t, 'keyboard ENTER ignored (no text input in ' + os.app + ')');
  return false;
}

function normalizeKeyboardKey(key) {
  const value = String(key ?? '').trim().toLowerCase();
  if (value === 'return' || value === 'confirm' || value === 'submit') return 'enter';
  return value;
}

function dispatchKeyboardKey(t, key, req) {
  key = normalizeKeyboardKey(key);
  if (req) logKey(t, key, req);
  return withRequestIp(req, () => {
    if (key === 'enter') return keyboardEnter(t);
    if (key === 'backspace') return keyboardBackspace(t);
    return keyboardChar(t, Object.prototype.hasOwnProperty.call(KEY_CHARS, key) ? KEY_CHARS[key] : key);
  });
}

loadStore();

// Optional individual endpoints accept JSON booleans, 1/0, or true/false text.
function toPressedBoolean(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number' && (value === 0 || value === 1)) return value === 1;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (/^[01]{1,8}$/.test(v)) return v.includes('1');
    if (['1', 'true', 'pressed', 'on'].includes(v)) return true;
    if (['0', 'false', 'released', 'off'].includes(v)) return false;
  }
  return null;
}

function readPressed(req) {
  let raw = req.body;
  if (typeof raw === 'string') {
    const body = raw.trim();
    try { raw = JSON.parse(body); } catch (_) {
      const form = new URLSearchParams(body);
      raw = form.has('pressed') ? form.get('pressed') : body;
    }
  }
  if (raw && typeof raw === 'object') {
    if (raw.pressed !== undefined) return toPressedBoolean(raw.pressed);
    if (raw.value !== undefined) return toPressedBoolean(raw.value);
  }
  if (req.query.pressed !== undefined) return toPressedBoolean(req.query.pressed);
  if (req.query.value !== undefined) return toPressedBoolean(req.query.value);
  return toPressedBoolean(raw);
}

function inputPanel(req, res) {
  const password = givenPassword(req);
  if (!password) {
    // Keep the HTTP Transmitter response contract valid even on an auth error.
    res.status(403).json({ value: '00000000', error: 'Send the same pass header as the display transmitter.' });
    return null;
  }
  if (password.length > MAX_PASSWORD_CHARS) {
    res.status(400).json({ value: '00000000', error: 'Password too long (max ' + MAX_PASSWORD_CHARS + ' characters).' });
    return null;
  }
  const t = getTransmitter(password);
  rememberPanelRequest(t, req);
  return t;
}

// KEYBOARD INPUT ROUTES
// Accept POST (recommended) and GET (compatibility). They return the idle placeholder
// value=00000000; only /out supplies real display frames.
function handleKeyboardEndpoint(req, res, routeName) {
  const t = inputPanel(req, res);
  if (!t) return;

  const name = normalizeKeyboardKey(routeName);
  // Keep endpoint handling safe even if a transmitter object was created by older code.
  if (!(t.keyBankLastFire instanceof Map)) t.keyBankLastFire = new Map();
  if (!(t.directKeyLastFire instanceof Map)) t.directKeyLastFire = new Map();
  const bank = KEY_BANKS.find((item) => item.id === name);

  if (bank) {
    const bits = readInputBits(req);
    const rawBody = typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? null);
    t.lastKeyboardRequest = {
      endpoint: '/keys/' + bank.id,
      method: req.method,
      contentType: req.headers['content-type'] || '(none)',
      rawBody: String(rawBody || '').slice(0, 300),
      query: req.originalUrl.includes('?') ? req.originalUrl.split('?').slice(1).join('?') : '',
      parsedBits: bits,
      receivedAt: new Date().toISOString(),
    };
    if (DEBUG_KEYBOARD_REQUESTS) {
      console.log('[keyboard ' + bank.id + '] ' + JSON.stringify(t.lastKeyboardRequest));
    }

    if (bits === null) {
      noteAction(t, 'keyboard bank ' + bank.id + ' received unrecognized input format');
      return res.status(200).json({ value: '00000000' });
    }

    const now = Date.now();
    let prev = t.keyBankPrev.get(bank.id) || '00000000';
    const lastPost = t.keyBankLastPost.get(bank.id) || 0;
    if (lastPost && now - lastPost > KEY_STALE_MS) prev = '00000000';   // stale state: forget it
    t.keyBankLastPost.set(bank.id, now);

    const fire = [];
    for (let i = 0; i < 8; i++) {
      const k = bank.keys[i];
      if (!k || bits[i] !== '1') continue;
      const fireKey = bank.id + ':' + k;
      if (prev[i] === '0') {
        fire.push(k);                                  // normal press (0 -> 1)
      } else if (KEY_REPEAT_MS > 0 || k === 'enter') {
        const gap = k === 'enter' && !(KEY_REPEAT_MS > 0) ? ENTER_REPEAT_MS : KEY_REPEAT_MS;
        if (now - (t.keyBankLastFire.get(fireKey) || 0) >= gap) fire.push(k);   // held / missed release
      }
    }
    t.keyBankPrev.set(bank.id, bits);

    for (const k of fire) {                            // every key is typed, in pin order
      dispatchKeyboardKey(t, k, req);
      t.keyBankLastFire.set(bank.id + ':' + k, now);
    }
    return res.status(200).json({ value: '00000000' });
  }

  // Also support /keys/a ... /keys/z, /keys/enter, /keys/space, /keys/backspace, /keys/dot ...
  if (/^(?:[a-z]|enter|space|backspace|dot|dash|slash)$/.test(name)) {
    const pressed = readPressed(req);
    if (pressed === null) {
      return res.status(400).json({
        value: '00000000',
        error: 'For a single-key endpoint send {"pressed":true} on press and {"pressed":false} on release.'
      });
    }
    const prev = t.directKeyPrev.get(name) || false;
    t.directKeyPrev.set(name, pressed);
    if (pressed && !prev) {
      dispatchKeyboardKey(t, name, req);
      t.directKeyLastFire.set(name, Date.now());
    } else if (pressed && prev && (name === 'enter' || KEY_REPEAT_MS > 0)) {
      const lastFire = t.directKeyLastFire.get(name) || 0;
      const gap = KEY_REPEAT_MS > 0 ? KEY_REPEAT_MS : ENTER_REPEAT_MS;
      if (Date.now() - lastFire >= gap) {
        dispatchKeyboardKey(t, name, req);
        t.directKeyLastFire.set(name, Date.now());
      }
    }
    return res.status(200).json({ value: '00000000' });
  }

  return res.status(404).json({
    value: '00000000',
    error: 'Unknown keyboard endpoint. Use /keys/1 through /keys/4, or /key/a through /key/z, /key/enter, /key/space, /key/backspace.'
  });
}

// Four 8-pin banks: /keys/1 ... /keys/4 (POST preferred; GET also accepted).
app.all(['/keys/:name', '/keyboard/:name'], (req, res) => {
  handleKeyboardEndpoint(req, res, req.params.name);
});

// Individual input endpoints: /key/a ... /key/z, /key/enter and /letter/a ... /letter/enter.
app.all(['/key/:key', '/letter/:key'], (req, res) => {
  handleKeyboardEndpoint(req, res, req.params.key);
});

// ======================= API FOR THE WEB PAGE =======================

const n = (v, max) => Math.max(0, Math.min(max, Number(v) | 0));

app.post('/api/key', async (req, res) => {
  const key = String(req.body.key || '').trim();

  if (!key) {
    groqKey = '';
    for (const t of transmitters.values()) clearHistory(t); // forgetting the key forgets every conversation
    return res.json({ ok: true, key: false, message: 'Key forgotten. Every AI panel is locked.' });
  }
  if (key.length < 20) {
    return res.status(400).json({ error: 'That does not look like a Groq key (too short).' });
  }

  try {
    const r = await fetch(GROQ_MODELS_URL, {
      headers: { Authorization: 'Bearer ' + key },
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) throw new Error('Groq said ' + r.status);
  } catch (e) {
    return res.status(400).json({ error: 'Key check failed: ' + e.message });
  }

  groqKey = key;
  res.json({ ok: true, key: true, message: 'Key set — every panel on this server is unlocked.' });
});

app.get('/api/prompt', (req, res) => {
  const t = req.transmitter;
  res.json({
    custom: t.customPrompt !== null,
    prompt: t.customPrompt !== null ? t.customPrompt : DEFAULT_PERSONA.trim(),
    defaultPrompt: DEFAULT_PERSONA.trim(),
    appendRules: t.appendRules,
    rules: PANEL_RULES,
    maxChars: MAX_PROMPT_CHARS,
  });
});

app.post('/api/prompt', (req, res) => {
  const t = req.transmitter;
  const prompt = String(req.body.prompt || '').trim();
  if (prompt.length > MAX_PROMPT_CHARS) {
    return res.status(400).json({ error: 'Prompt too long (max ' + MAX_PROMPT_CHARS + ' characters).' });
  }
  if (req.body.appendRules !== undefined) t.appendRules = !!req.body.appendRules;

  t.customPrompt = prompt ? prompt : null;
  if (t.customPrompt === null) t.appendRules = true;
  clearHistory(t);

  res.json({
    ok: true,
    custom: t.customPrompt !== null,
    appendRules: t.appendRules,
    message: t.customPrompt !== null
      ? 'Prompt saved for this transmitter. New conversation started.'
      : 'Back to the default prompt. New conversation started.',
  });
});

app.post('/api/chat', async (req, res) => {
  const t = req.transmitter;
  if (!requireKey(res)) return;

  if (t.mode === 'os') {
    // OS mode: only works while the "ai chat" app is open on the panel.
    if (!t.os.power) {
      return res.status(409).json({ error: 'The OS is off. Turn it on first (pin 1 / the On/off button).' });
    }
    if (t.os.app !== 'ai') {
      return res.status(409).json({ error: 'Open the "ai chat" app first: menu → ai chat → select.' });
    }
    if (t.chatBusy) return res.status(429).json({ error: 'Still working on the previous message.' });

    const message = normalizeText(req.body.message || '').trim().slice(0, MAX_INPUT_CHARS);
    if (!message) return res.status(400).json({ error: 'Type a message first.' });

    const result = await runOsChat(t, message, clientIp(req));
    if (result.error) return res.status(502).json({ error: result.error });
    if (result.interrupted) {
      return res.json({ reply: '(interrupted)', interrupted: true, queued: t.queue.length, memory: t.history.length / 2 });
    }
    return res.json({ reply: result.reply, queued: t.queue.length, memory: t.history.length / 2 });
  }

  // AI mode.
  if (t.chatBusy) return res.status(429).json({ error: 'Still working on the previous message.' });

  const message = normalizeText(req.body.message || '').trim().slice(0, MAX_INPUT_CHARS);
  if (!message) return res.status(400).json({ error: 'Type a message first.' });

  let result;
  try {
    result = await runChat(t, message, false, clientIp(req));
  } catch (e) {
    return res.status(502).json({ error: e.message });
  }
  if (result.interrupted) {
    return res.json({
      reply: '(interrupted)',
      interrupted: true,
      queued: t.queue.length,
      memory: t.history.length / 2,
    });
  }

  res.json({ reply: result.reply, queued: t.queue.length, memory: t.history.length / 2 });
});

app.post('/api/interrupt', (req, res) => {
  interruptResponse(req.transmitter);
  res.json({ ok: true, queued: req.transmitter.queue.length });
});

app.post('/api/redo', (req, res) => {
  if (!requireKey(res)) return;
  redoResponse(req.transmitter);
  res.json({ ok: true, action: req.transmitter.lastAction });
});

app.post('/api/memory/clear', (req, res) => {
  clearHistory(req.transmitter);
  res.json({ ok: true, memory: 0 });
});

// ---- Simulated OS ----

// Switch this transmitter between the AI text sender and the simulated OS.
app.post('/api/os/mode', (req, res) => {
  const t = req.transmitter;
  const mode = req.body.mode === 'os' ? 'os' : 'ai';
  abandonChat(t);
  t.mode = mode;
  t.prevIn = null;   // fresh edge detection for the new mode
  t.queue = [];
  if (mode === 'os' && t.os.power) redrawOS(t);
  else t.queue.push(...clearFrames());
  noteAction(t, 'mode: ' + mode);
  res.json({ ok: true, mode });
});

// Press an OS key from the page (same as the matching pin from the game).
app.post('/api/os/key', (req, res) => {
  const t = req.transmitter;
  const key = normalizeKeyboardKey(req.body.key || '');
  if (!OS_PINS.includes(key) && !WEB_KEYBOARD_KEYS.has(key)) return res.status(400).json({ error: 'Unknown key.' });
  if (t.mode !== 'os') return res.status(409).json({ error: 'Switch this transmitter to OS mode first.' });
  if (WEB_KEYBOARD_KEYS.has(key)) dispatchKeyboardKey(t, key, req);
  else withRequestIp(req, () => osKey(t, key));
  res.json({ ok: true, power: t.os.power, screen: t.os.screen });
});

app.post('/api/text', (req, res) => {
  const t = req.transmitter;
  if (!requireKey(res)) return;
  const text = String(req.body.text || '').replace(/\uFE0F/g, '').replace(/[\r\n]/g, ' ');
  if (CLEAR_BEFORE_TEXT) t.queue.push(...clearFrames());
  t.queue.push(...buildFrames(t, Array.from(text).slice(0, 200).map(encode)));
  res.json({ queued: t.queue.length });
});

app.post('/api/clear', (req, res) => {
  const t = req.transmitter;
  if (!requireKey(res)) return;
  t.lastUserMessage = ''; // REDO does nothing until a new message is sent
  abandonChat(t);
  // A clear command must replace pending output, not wait behind it.
  t.queue = clearFrames();
  t.held = null;
  res.json({ queued: t.queue.length });
});

app.post('/api/code', (req, res) => {
  const t = req.transmitter;
  if (!requireKey(res)) return;
  t.queue.push(...buildFrames(t, [n(req.body.code, 127)]));
  res.json({ queued: t.queue.length });
});

app.post('/api/sweep', (req, res) => {
  const t = req.transmitter;
  if (!requireKey(res)) return;
  const from = n(req.body.from, 127);
  const to = Math.max(from, n(req.body.to, 127));
  const codes = [];
  for (let c = from; c <= to; c++) codes.push(c);
  t.queue.push(...buildFrames(t, codes));
  res.json({ queued: t.queue.length });
});

app.post('/api/hold', (req, res) => {
  const t = req.transmitter;
  if (!requireKey(res)) return;
  const v = String(req.body.value || '');
  if (!/^[01]{8}$/.test(v)) return res.status(400).json({ error: 'need exactly 8 bits' });
  t.held = v;
  res.json({ held: t.held });
});

app.post('/api/release', (req, res) => {
  req.transmitter.held = null;
  res.json({ held: null });
});

app.post('/api/cancel', (req, res) => {
  const t = req.transmitter;
  abandonChat(t); // also drops an answer that is still being written
  t.queue = [];
  t.held = null;
  res.json({ queued: 0 });
});

app.get('/api/status', (req, res) => {
  // This is a read-only status snapshot. It is intentionally not written to
  // console output or the persistent activity feed.
  const t = req.transmitter;
  const fsInfo = fsStats(fsRoot(t));
  res.json({
    key: !!groqKey,
    mode: t.mode,
    os: { power: t.os.power, app: t.os.app, screen: t.os.screen, lastKey: t.os.lastKey, aiShown: t.os.ai.shown },
    fs: { nodes: fsInfo.nodes, chars: fsInfo.chars, file: DATA_FILE },
    shared: { configured: sharedConfigured(), maxChars: SHARED_MAX_FILE_CHARS, maxFiles: SHARED_MAX_PER_AUTHOR },
    model: GROQ_MODEL,
    prompt: t.customPrompt !== null ? 'custom' : 'default',
    memory: t.history.length / 2,
    memoryMax: MAX_HISTORY_TURNS,
    polls: pollStats(t),
    sent: t.sentLog.join(''),
    queued: t.queue.length,
    code: t.last.code,
    clear: t.last.clear,
    value: t.held !== null ? t.held : toValue(t.last),
    input: t.lastIn,
    keyboard: t.lastKeyboardRequest,
    lastKeyboardKey: t.lastKeyboardKey,
    raw: t.lastRaw || '',
    action: t.lastAction,
    glyph: t.held !== null ? 'HELD (test)' : t.last.clear ? 'CLEAR SCREEN' : glyph(t.last.code),
    transmitter: {
      count: transmitters.size,
      lastPollAt: t.lastPollAt || null,
      lastPollAgoMs: t.lastPollAt ? Date.now() - t.lastPollAt : null,
      createdAt: t.createdAt,
      outRejected: t.outRejected,
      outLastOk: t.outLastOk,
    },
  });
});

// ======================= SHARED FILES API =======================
// Works in any mode (AI or OS), whether the OS is on or off, whatever is on the screen:
// these routes never touch the panel's queue or the OS state.

function sharedFail(res, e) {
  const status = e instanceof SharedError ? e.status : 500;
  if (!(e instanceof SharedError)) throttledLog('error', 'shared-error', 'Shared files: ' + ((e && e.stack) || e));
  res.status(status).json({ error: e.message || 'unknown error' });
}

app.get('/api/shared', async (req, res) => {
  try {
    res.json({ ok: true, files: await sharedList(req.transmitter, req.query.q) });
  } catch (e) { sharedFail(res, e); }
});

app.get('/api/shared/:name', async (req, res) => {
  try {
    res.json({ ok: true, file: await sharedGet(req.transmitter, req.params.name) });
  } catch (e) { sharedFail(res, e); }
});

app.post('/api/shared', async (req, res) => {
  try {
    const b = req.body || {};
    const r = await sharedPut(req.transmitter, b.name, b.content, b.by);
    res.json({ ok: true, ...r, message: (r.updated ? 'Updated ' : 'Shared ') + r.name + ' - everyone can see it now.' });
  } catch (e) { sharedFail(res, e); }
});

app.delete('/api/shared/:name', async (req, res) => {
  try {
    const r = await sharedDelete(req.transmitter, req.params.name);
    res.json({ ok: true, name: r.name, message: 'Removed ' + r.name + '.' });
  } catch (e) { sharedFail(res, e); }
});

// ======================= THE CONTROL PAGE =======================

const PAGE = `<!doctype html>
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Panel Text</title>
<style>
  body { font-family: system-ui, sans-serif; background:#111; color:#eee; max-width:520px; margin:0 auto; padding:1.5rem; }
  section { background:#1c1c1c; border-radius:12px; padding:1rem; margin-bottom:1rem; }
  h1 { font-size:1.4rem; }
  h2 { margin:0 0 .75rem; font-size:1.05rem; }
  input, button, textarea { font-size:1rem; padding:.5rem .7rem; border-radius:8px; border:0; margin:.2rem; }
  input[type=text], input[type=password] { width:65%; }
  input[type=number] { width:4.5rem; }
  input[type=checkbox] { width:auto; margin:.2rem .4rem .2rem 0; vertical-align:middle; }
  textarea { width:calc(100% - .4rem); box-sizing:border-box; min-height:7rem; resize:vertical; font-family:inherit; background:#fff; color:#111; }
  textarea.dict { min-height:3.2rem; font-family:monospace; font-size:.95rem; }
  button { background:#2d6cdf; color:#fff; cursor:pointer; }
  button.gray { background:#444; }
  button:disabled { background:#2a2a2a; color:#666; cursor:not-allowed; }
  label { margin-right:.6rem; white-space:nowrap; }
  label.wrap { white-space:normal; display:block; margin:.3rem 0; }
  small { color:#999; display:inline-block; margin-top:.35rem; }
  .st { font-family:monospace; font-size:.9rem; color:#9aa; line-height:1.5; }
  .locked { border:1px solid #a33; }
  .ok { color:#6c6; }
  .bad { color:#e77; }
  code { background:#333; padding:0 .25rem; border-radius:4px; }
  details { background:#1c1c1c; border-radius:12px; padding:1rem; }
  summary { cursor:pointer; font-weight:600; }
  pre.screen { background:#000; color:#7f7; font-family:monospace; font-size:1.2rem; line-height:1.3; letter-spacing:.15em; white-space:pre; padding:.6rem .8rem; border-radius:8px; margin:.4rem .2rem; min-height:3.6rem; overflow-x:auto; }
  .keys button { min-width:5.2rem; }
  .typebox { margin:.6rem 0; }
  .dm-overlay { position:fixed; inset:0; z-index:10000; background:rgba(0,0,0,.78); display:none; align-items:center; justify-content:center; padding:1rem; box-sizing:border-box; }
  .dm-window { width:min(720px, 100%); max-height:88vh; background:#17191e; border:1px solid #454a55; border-radius:14px; box-shadow:0 18px 60px rgba(0,0,0,.6); display:flex; flex-direction:column; overflow:hidden; }
  .dm-head { display:flex; justify-content:space-between; align-items:center; gap:.7rem; padding:.75rem 1rem; background:#222630; border-bottom:1px solid #414652; }
  .dm-head strong { display:block; overflow-wrap:anywhere; }
  .dm-sub { color:#aab1bf; font-size:.78rem; margin-top:.15rem; }
  .dm-messages { overflow-y:auto; padding:1rem; display:flex; flex-direction:column; gap:.7rem; min-height:180px; }
  .dm-message { max-width:88%; border-radius:12px; padding:.65rem .8rem; overflow-wrap:anywhere; white-space:pre-wrap; }
  .dm-message.user { align-self:flex-start; background:#29384b; border:1px solid #405874; }
  .dm-message.assistant { align-self:flex-end; background:#303238; border:1px solid #4a4d55; }
  .dm-message .dm-role { font-size:.75rem; color:#c2cada; font-weight:700; margin-bottom:.3rem; }
  .dm-message .dm-content { line-height:1.4; }
  .dm-meta { display:flex; align-items:center; gap:.45rem; flex-wrap:wrap; margin-top:.5rem; color:#bec6d3; font-size:.75rem; }
  .dm-ban { background:#a53535; padding:.25rem .55rem; font-size:.78rem; margin:0; }
  .dm-foot { display:flex; justify-content:space-between; align-items:center; gap:.5rem; padding:.6rem 1rem; border-top:1px solid #414652; }
  .dm-empty { color:#aab1bf; text-align:center; padding:2rem .5rem; }
  .activity-row { border:1px solid #383d47; border-radius:8px; padding:.55rem; margin:.45rem 0; overflow-wrap:anywhere; }
  .activity-meta { color:#9fa8b7; font-size:.78rem; margin-top:.2rem; }
  .activity-row button { margin-top:.35rem; }
  .typebox input { width:100%; box-sizing:border-box; }
  .adm-toast { position:fixed; top:1rem; right:1rem; z-index:20000; max-width:min(420px, calc(100% - 2rem)); padding:.7rem 1rem; border-radius:10px; font-size:.9rem; box-shadow:0 8px 30px rgba(0,0,0,.5); overflow-wrap:anywhere; }
  .adm-toast.ok { background:#1f4d2b; border:1px solid #3c8f55; color:#dff7e5; }
  .adm-toast.bad { background:#5a1f1f; border:1px solid #a53535; color:#ffe3e3; }
  .tag { display:inline-block; font-size:.7rem; font-weight:700; padding:.05rem .45rem; border-radius:6px; margin-left:.4rem; vertical-align:middle; }
  .tag.banned { background:#a53535; color:#fff; }
  .tag.perm { background:#7a2323; color:#ffd0d0; }
  .tag.temp { background:#6b5a1f; color:#ffe9b0; }
  .activity-row.ev-ban { border-color:#a53535; background:#2a1717; }
  .ban-row { border:1px solid #383d47; border-radius:8px; padding:.55rem; margin:.45rem 0; overflow-wrap:anywhere; }
  .ban-row .ban-ip { font-weight:700; font-size:1.05rem; }
  .ipline { margin:.25rem 0; }
  #osletters button { min-width:2.1rem; padding:.35rem .4rem; }
</style>
<h1>Panel Text</h1>

<section id="passsec" class="locked">
  <h2>1. Connect to a transmitter</h2>
  <label class="wrap">Your password — the value of the <code>${PASS_HEADER}</code> header in the game
    <input id="pass" type="password" placeholder="your password" autocomplete="off">
  </label>
  <button id="connectbtn" onclick="connect()">Connect</button>
  <button class="gray" onclick="genPass()">Generate</button>
  <button class="gray" onclick="disconnect()">Disconnect</button>
  <small>Type the same password you put in your in-game HTTP Transmitter. A new password creates a new transmitter (a separate panel) with its own saved files; typing an existing one goes back to it. Each password has its own queue, conversation, prompt, OS and filesystem. Each browser tab remembers its own password, so open a second tab for a second panel.</small>
  <div class="st">Headers dictionary for the game's HTTP Transmitter:</div>
  <textarea id="dict" class="dict" readonly spellcheck="false" placeholder='{"pass":"your-password"}'></textarea>
  <button class="gray" onclick="copyDict()">Copy dictionary</button>
  <div class="st" id="passst">not connected</div>
</section>

<section id="keysec" class="locked">
  <h2>2. Groq API key (AI mode + ai chat)</h2>
  <input id="key" type="password" placeholder="gsk_..." autocomplete="off">
  <button onclick="saveKey()">Save key</button>
  <button class="gray" onclick="forgetKey()">Forget key</button>
  <small>Get one at console.groq.com/keys. It is kept in the server's memory only (lost on restart), and is shared by every transmitter on this server. Needed by AI mode and by the OS "ai chat" app. The rest of the simulated OS does not need it. You can also start the server with GROQ_API_KEY=gsk_... so the key is loaded automatically.</small>
  <div class="st" id="keyst">not connected</div>
</section>

<section id="chatsec" class="locked">
  <h2>3. Message</h2>
  <input id="msg" type="text" placeholder="Say something..." autocomplete="off">
  <button id="sendbtn" class="needs-key" onclick="sendMsg()">Send</button>
  <button class="gray" onclick="clearMemory()">New conversation</button>
  <small><b>AI mode:</b> the panel shows your message first, then the reply.<br>
  <b>OS mode:</b> open the <b>ai chat</b> app on the panel first (menu → ai chat → select), then send from here, or just type on the keyboard and press ENTER.</small>
  <div class="st" id="reply"></div>
</section>

<section id="promptsec" class="locked">
  <h2>4. AI prompt (for this transmitter)</h2>
  <textarea id="prompt" placeholder="Describe how the AI should behave..."></textarea>
  <label class="wrap"><input id="rules" type="checkbox" checked>Add the panel rules (short answers, only characters the panel can draw)</label>
  <button onclick="savePrompt()">Save prompt</button>
  <button class="gray" onclick="resetPrompt()">Reset to default</button>
  <small>Example: You are a grumpy pirate. Answer in pirate slang. Saving starts a new conversation on this transmitter. Leave the box empty and save to go back to the default. Kept in memory only.</small>
  <div class="st" id="promptst"></div>
</section>

<section id="ossec" class="locked">
  <h2>5. Simulated OS (same password)</h2>
  <div class="st" id="osmode">mode: AI text sender</div>
  <button id="osmodebtn" onclick="toggleOsMode()">Switch to OS mode</button>
  <small>Default display transmitter: /out. Its pins are 1 on/off, 2 down, 3 up, 4 select, 5 FN1, 6 FN2, and optional pin 7 ENTER. The four extra keyboard transmitters POST to /keys/1 through /keys/4 and never receive display output. All five use the same pass header.</small>
  <pre class="screen" id="osscreen">(AI mode)</pre>
  <div class="keys">
    <button onclick="osKey('power')">On/off (1)</button>
    <button onclick="osKey('down')">Down (2)</button>
    <button onclick="osKey('up')">Up (3)</button><br>
    <button onclick="osKey('select')">Select (4)</button>
    <button onclick="osKey('fn1')">FN1 (5)</button>
    <button onclick="osKey('fn2')">FN2 (6)</button><br>
    <button onclick="osKey('enter')">Keyboard Enter</button>
    <button onclick="osKey('space')">Keyboard Space</button>
    <button onclick="osKey('backspace')">Backspace</button>
  </div>
  <div class="typebox">
    <b>Type into the OS from your keyboard</b><br>
    <input id="webtype" type="text" autocomplete="off" autocapitalize="off" spellcheck="false"
           placeholder="Click here, then type (letters, space, . - /, Enter, Backspace)">
    <small>Whatever you press here goes to the OS exactly like the keyboard pins do. Pasting text types it in too. Works in the terminal, text editor, file names and AI chat.</small>
    <div class="keys" id="osletters"></div>
  </div>
  <div class="st" id="osst"></div>
  <div class="st" id="ospins"></div>
  <div class="st" id="osfs"></div>
  <small>Keyboard pins (leftmost bit = pin 1): /keys/1 = A-H, /keys/2 = I-P, /keys/3 = Q-X, /keys/4 = Y, Z, ENTER, SPACE, BACKSPACE, dot, dash, slash on pins 1-8. Example POST body: {&quot;value&quot;:&quot;10000000&quot;}; POST all-zero bits on release. Use the same pass header as the default transmitter. Optional individual POST paths: /key/a ... /key/z, /key/enter (also /key/return), /key/space, /key/backspace, /key/dot, /key/dash, /key/slash with {&quot;pressed&quot;:true/false}. Only /out returns panel frames.<br><br>
  <b>Menu:</b> UP/FN1 previous app, DOWN/FN2 next app, SELECT or ENTER opens. ENTER works from /keys/4 pin 3 or optional main-transmitter pin 7.<br>
  <b>AI chat:</b> type with the keyboard (SPACE for spaces), ENTER sends to Groq, FN1 clears, FN2/BACKSPACE deletes, SELECT exits. Any key after an answer starts a new message; the conversation is remembered until you leave the app.<br>
  <b>Terminal:</b> type, ENTER runs. UP/DOWN browse command history, or flip pages when an answer is longer than the screen. FN1 clears the line, FN2/BACKSPACE deletes, SELECT exits. Type <code>help</code> for the list and <code>help ls</code> for a command's usage. Files: ls cd pwd cat mkdir touch rm cp mv write append edit wc head tail find grep tree df run. Others: echo time date ver about sys uptime whoami history rand roll flip add sub mul div mod pow upper reverse len clear exit off. Numbers are spelled as words (example: add five three).<br>
  <b>Text edit:</b> type, ENTER = new line, FN1 saves, FN2/BACKSPACE deletes, UP/DOWN read the file page by page, SELECT saves and exits. A new document asks for a file name when you save (use / for folders).<br>
  <b>Files:</b> UP/DOWN choose, SELECT or ENTER opens a folder or a file in the editor, <code>..</code> goes up, FN1 goes back (and exits at the top), FN2 makes a new file (type the name, ENTER). Pressing a letter jumps to the next name starting with it.<br>
  <b>Browser:</b> shows everything people shared. UP/DOWN choose, SELECT or ENTER opens, FN2 searches (type, ENTER; FN1 clears the search), letters jump to a name. While reading: UP/DOWN page, FN2 saves a copy in your files, FN1 goes back. FN1 twice at the top exits.<br>
  <b>Games:</b> hangman (type letters), rock paper (r/p/s), high low (h/l), tic tac toe (keys q w e / a s d / z x c). Letters jump to a game, ENTER starts or restarts, SELECT goes back. FN1/FN2 never disturb a running game.<br>
  <b>Typing safety:</b> FN1 no longer clears or exits while you type. Names accept every letter, space becomes -, and / makes folders. In Files, FN1 needs two presses at the top level to exit.<br>
  <b>Clock:</b> FN1 toggles time/date, FN2 toggles 12/24-hour format. <b>Dice:</b> FN1 rolls, FN2 cycles dice type; UP/DOWN also change dice type.<br>
  <b>Saved files:</b> stored on the computer running this script (see the path below), one filesystem per password.</small>
</section>

<section id="sharedsec" class="locked">
  <h2>6. Shared files (Supabase) - everyone sees these</h2>
  <div class="st" id="sharedst">not connected</div>
  <input id="shname" type="text" placeholder="file name (a-z 0-9 . _ - , max 24)" autocomplete="off" autocapitalize="off" spellcheck="false">
  <input id="shby" type="text" placeholder="your name (optional)" autocomplete="off">
  <textarea id="shtext" placeholder="File contents..." spellcheck="false"></textarea>
  <input id="shfile" type="file" accept="text/*,.txt,.md,.json,.csv,.js,.log" onchange="shareFromFile(this)">
  <button onclick="shareUpload()">Upload for everyone</button>
  <small>Works in AI mode and OS mode, whatever the panel is showing. Uploading a name you already own replaces it; names owned by someone else are refused. Max 20000 characters per file, 50 files per password. On the panel: OS browser app, or terminal commands <code>browse</code>, <code>publish</code>, <code>pull</code>, <code>unpublish</code>.</small>
  <div>
    <input id="shq" type="text" placeholder="search shared files" autocomplete="off">
    <button onclick="shareLoad()">Search</button>
  </div>
  <div id="shlist"></div>
</section>

<section id="adminsec">
  <h2>7. Admin</h2>
  <div id="adminLoggedOut">
    <p><small>First time on this server: enter the admin code (printed in the server console, or set via <code>ADMIN_CODE</code>) to create your permanent admin profile. Already have one? Just log in below - no code needed.</small></p>
    <div>
      <input id="admCode" type="text" placeholder="admin code (first time only)" autocomplete="off">
      <button onclick="adminVerify()">Verify code</button>
    </div>
    <div id="admRegisterBox" style="display:none">
      <input id="admNewUser" type="text" placeholder="choose a username" autocomplete="off">
      <input id="admNewPass" type="password" placeholder="choose a password (8+ chars)" autocomplete="off">
      <button onclick="adminRegister()">Create admin profile</button>
    </div>
    <div>
      <input id="admUser" type="text" placeholder="username" autocomplete="off">
      <input id="admPass" type="password" placeholder="password" autocomplete="off">
      <button onclick="adminLogin()">Log in</button>
    </div>
    <div class="st" id="admAuthSt"></div>
  </div>

  <div id="adminLoggedIn" style="display:none">
    <div class="st" id="admWho"></div>
    <button class="gray" onclick="adminLogout()">Log out of admin</button>

    <h2 style="margin-top:1rem">Panels and passwords</h2>
    <small>Every distinct panel password seen since this server started is listed below, including panels whose live state has gone idle. Passwords are held in server memory for this roster; they are not written into the activity log or saved to disk.</small>
    <button class="gray" onclick="adminLoadTransmitters()">Refresh panel list</button>
    <div id="admTransmitters" class="st"></div>

    <h2 style="margin-top:1rem">Live interaction panel</h2>
    <small>Opens a separate full-screen page that lists every single message, command, key press and control action as its own row, live, with filters, search, export and Ban buttons.</small>
    <button onclick="window.open('/live', '_blank')">Open live interaction panel</button>

    <h2 style="margin-top:1rem">All-panel activity</h2>
    <small>Live feed of actual panel actions, typed keys, messages, and web/API controls (up to the newest 10,000 events). Routine display polling is excluded. Keys typed in one burst are merged into one line, and requests from banned IPs are summarised (counted), not listed one by one. Red rows are ban events. Activity history and IP addresses are saved in the local panel-data file.</small>
    <button class="gray" onclick="adminLoadActivity()">Refresh all-panel activity</button>
    <div id="admActivity" class="st"><div>(activity will appear here)</div></div>

    <h2 style="margin-top:1rem">Direct messages</h2>
    <small>Choose a panel above and open its message thread. Each user message shows the IP address recorded when it was sent, with a Ban IP button beside it.</small>

    <h2 style="margin-top:1rem">Key log</h2>
    <div id="admKeyLogs" class="st"></div>

    <h2 style="margin-top:1rem">IP bans</h2>
    <small>A banned IP gets a 403 on every route (page, API, display, keyboards). Temporary bans lift themselves. You can also ban from the panel list, the activity feed or a message: set the minutes / reason boxes first, then click Ban IP. Each ban below shows how many requests it has blocked.</small>
    <div>
      <input id="banIp" type="text" placeholder="IP address" autocomplete="off">
      <input id="banMinutes" type="number" min="1" placeholder="minutes (blank = forever)">
      <input id="banReason" type="text" placeholder="reason (optional)" autocomplete="off">
      <button onclick="adminBan()">Ban</button>
    </div>
    <button class="gray" onclick="adminLoadBans()">Refresh ban list</button>
    <div id="admBans" class="st"></div>
  </div>
</section>

<div id="admToast" class="adm-toast" style="display:none" role="status"></div>

<div id="dmModal" class="dm-overlay" style="display:none" role="dialog" aria-modal="true" aria-labelledby="dmTitle">
  <div class="dm-window">
    <div class="dm-head">
      <div>
        <strong id="dmTitle">Direct messages</strong>
        <div id="dmSubtitle" class="dm-sub"></div>
      </div>
      <button class="gray" onclick="adminCloseDM()">Close</button>
    </div>
    <div id="dmMessages" class="dm-messages"><div class="dm-empty">Select a panel to open its messages.</div></div>
    <div class="dm-foot">
      <small id="dmStatus">Admin-only message history</small>
      <button class="gray" id="dmRefresh" onclick="adminLoadLogs(admSelectedPassword)">Refresh messages</button>
    </div>
  </div>
</div>

<details>
  <summary>Manual tools</summary>
  <section>
    <h2>Text</h2>
    <input id="text" type="text" value="Hello World">
    <button class="needs-key" onclick="sendText()">Send</button><br>
    <small>The screen is cleared once, at the start of each send.</small>
  </section>

  <section>
    <h2>Single code (0-127)</h2>
    <input id="code" type="number" min="0" max="127" value="65">
    <button class="needs-key" onclick="sendCode()">Send code</button>
    <button class="gray needs-key" onclick="post('/api/clear')">Clear screen</button>
  </section>

  <section>
    <h2>Sweep</h2>
    <label>from <input id="from" type="number" min="0" max="127" value="0"></label>
    <label>to <input id="to" type="number" min="0" max="127" value="127"></label>
    <button class="needs-key" onclick="sweep()">Start sweep</button><br>
    <small>Sends every code in order. Watch the status below to see which code is on the pins.</small>
  </section>

  <section>
    <h2>Hold exact value (wiring test)</h2>
    <input id="hold" type="text" value="10000000" maxlength="8">
    <button class="needs-key" onclick="hold()">Hold</button>
    <button class="gray" onclick="post('/api/release')">Release</button><br>
    <small>Sends exactly these 8 bits, left to right, until released. The first bit should be your clear pin.</small>
  </section>

  <section>
    <h2>Control pins (test, AI mode)</h2>
    <button class="gray" onclick="post('/api/interrupt')">Interrupt</button>
    <button class="gray needs-key" onclick="post('/api/redo')">Redo</button><br>
    <small>Same as pin 1 and pin 2 of the value the game POSTs to /out.</small>
  </section>

  <button class="gray" onclick="post('/api/cancel')">Cancel queue</button>
</details>

<div class="st" id="st1"></div>
<div class="st" id="st2"></div>
<div class="st" id="st3"></div>
<div class="st" id="st4"></div>
<div class="st" id="st5"></div>
<div class="st" id="st6"></div>
<div class="st" id="st7"></div>
<div class="st" id="st8"></div>
<div class="st" id="st9"></div>

<script>
  var H = { 'Content-Type': 'application/json', 'ngrok-skip-browser-warning': 'true' };
  var PASS_HEADER = '${PASS_HEADER}';
  var pass = '';
  var passSet = false;
  var keySet = false;
  var sending = false;
  var osMode = 'ai';

  function num(id) { return parseInt(document.getElementById(id).value, 10) || 0; }

  function storedPass() { try { return sessionStorage.getItem('panelPass') || ''; } catch (e) { return ''; } }
  function setStoredPass(p) {
    try { if (p) sessionStorage.setItem('panelPass', p); else sessionStorage.removeItem('panelPass'); } catch (e) {}
  }

  function passHeaders() {
    var h = {};
    for (var k in H) h[k] = H[k];
    if (pass) h[PASS_HEADER] = pass;
    return h;
  }

  // ---- Admin ----
  var adminToken = '';
  var adminUsername = '';
  var admSelectedPassword = '';

  function storedAdminToken() { try { return sessionStorage.getItem('adminToken') || ''; } catch (e) { return ''; } }
  function setStoredAdminToken(tok) {
    try { if (tok) sessionStorage.setItem('adminToken', tok); else sessionStorage.removeItem('adminToken'); } catch (e) {}
  }

  function adminHeaders() {
    var h = { 'Content-Type': 'application/json' };
    if (adminToken) h['x-admin-token'] = adminToken;
    return h;
  }

  function admSetSt(msg, bad) {
    var el = document.getElementById('admAuthSt');
    el.textContent = msg;
    el.className = 'st ' + (bad ? 'bad' : 'ok');
  }

  function adminShowLoggedIn(username) {
    adminUsername = username;
    document.getElementById('adminLoggedOut').style.display = 'none';
    document.getElementById('adminLoggedIn').style.display = '';
    document.getElementById('admWho').textContent = 'logged in as ' + username;
    adminLoadTransmitters();
    adminLoadActivity();
    adminLoadBans();
  }

  function adminShowLoggedOut() {
    adminUsername = '';
    adminToken = '';
    setStoredAdminToken('');
    document.getElementById('adminLoggedOut').style.display = '';
    document.getElementById('adminLoggedIn').style.display = 'none';
    document.getElementById('admRegisterBox').style.display = 'none';
  }

  async function adminMe() {
    if (!adminToken) return;
    try {
      var r = await fetch('/admin/me', { headers: adminHeaders() });
      var j = await r.json();
      if (r.ok && j.ok) adminShowLoggedIn(j.username);
      else adminShowLoggedOut();
    } catch (e) { adminShowLoggedOut(); }
  }

  async function adminVerify() {
    var code = document.getElementById('admCode').value.trim();
    if (!code) return;
    try {
      var r = await fetch('/admin/verify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: code }) });
      var j = await r.json();
      if (!r.ok) { admSetSt(j.error || 'wrong code', true); return; }
      window._admVerifyToken = j.verifyToken;
      document.getElementById('admRegisterBox').style.display = '';
      admSetSt('Code verified - choose a username and password to finish creating your permanent admin profile.', false);
    } catch (e) { admSetSt('verify failed: ' + e.message, true); }
  }

  async function adminRegister() {
    var username = document.getElementById('admNewUser').value.trim();
    var password = document.getElementById('admNewPass').value;
    try {
      var r = await fetch('/admin/register', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ verifyToken: window._admVerifyToken, username: username, password: password })
      });
      var j = await r.json();
      if (!r.ok) { admSetSt(j.error || 'could not register', true); return; }
      adminToken = j.token;
      setStoredAdminToken(j.token);
      adminShowLoggedIn(j.username);
    } catch (e) { admSetSt('register failed: ' + e.message, true); }
  }

  async function adminLogin() {
    var username = document.getElementById('admUser').value.trim();
    var password = document.getElementById('admPass').value;
    try {
      var r = await fetch('/admin/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: username, password: password })
      });
      var j = await r.json();
      if (!r.ok) { admSetSt(j.error || 'login failed', true); return; }
      adminToken = j.token;
      setStoredAdminToken(j.token);
      adminShowLoggedIn(j.username);
    } catch (e) { admSetSt('login failed: ' + e.message, true); }
  }

  async function adminLogout() {
    try { await fetch('/admin/logout', { method: 'POST', headers: adminHeaders() }); } catch (e) {}
    adminShowLoggedOut();
  }

  var toastTimer = null;
  function adminToast(msg, bad) {
    var el = document.getElementById('admToast');
    el.textContent = msg;
    el.className = 'adm-toast ' + (bad ? 'bad' : 'ok');
    el.style.display = '';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.style.display = 'none'; }, 5000);
  }

  function fmtRemaining(ms) {
    var s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return s + ' s';
    var m = Math.round(s / 60);
    if (m < 120) return m + ' min';
    var h = Math.round(m / 60);
    if (h < 48) return h + ' h';
    return Math.round(h / 24) + ' days';
  }

  function isIpText(ip) {
    ip = String(ip || '');
    return ip !== '?' && (ip.indexOf('.') >= 0 || ip.indexOf(':') >= 0);
  }

  function bannedTag() {
    var tag = document.createElement('span');
    tag.className = 'tag banned';
    tag.textContent = 'BANNED';
    return tag;
  }

  // One button per IP: Unban if it is banned right now, otherwise Ban IP.
  function ipActionButton(ip, banned, ctx) {
    var b = document.createElement('button');
    b.type = 'button';
    if (banned) {
      b.className = 'gray';
      b.textContent = 'Unban';
      b.onclick = function () { adminUnban(ip); };
    } else {
      b.className = 'dm-ban';
      b.textContent = 'Ban IP';
      b.onclick = function () { adminBanWithConfirm(ip, ctx); };
    }
    return b;
  }

  async function adminBanWithConfirm(ip, ctx) {
    ip = String(ip || '').trim();
    if (!ip) return;
    var minutesRaw = document.getElementById('banMinutes').value.trim();
    var reason = document.getElementById('banReason').value.trim() || ('Banned from ' + (ctx || 'the admin page'));
    var duration = minutesRaw ? ('for ' + minutesRaw + ' minute(s)') : 'permanently';
    if (!window.confirm('Ban IP ' + ip + ' ' + duration + '? (Use the minutes box in the IP bans section for a temporary ban.)')) return;
    await adminSubmitBan(ip, minutesRaw, reason);
  }

  async function adminLoadTransmitters() {
    try {
      var r = await fetch('/admin/transmitters', { headers: adminHeaders() });
      var j = await r.json();
      if (!r.ok) { if (r.status === 401) adminShowLoggedOut(); return; }
      var box = document.getElementById('admTransmitters');
      var frag = document.createDocumentFragment();
      j.transmitters.forEach(function (t) {
        var row = document.createElement('div');
        row.className = 'activity-row';
        var label = document.createElement('div');
        label.textContent = 'PASSWORD: ' + t.password + '  |  ' + (t.active ? 'active' : 'idle/pruned') + '  |  mode=' + t.mode + '  |  msgs=' + t.messages + '  |  keys=' + t.keyPresses + '  |  last used ' + new Date(t.lastUsedAt).toLocaleString();
        row.appendChild(label);
        var head = document.createElement('div');
        head.className = 'activity-meta';
        head.textContent = (t.ips && t.ips.length) ? 'IP addresses this panel was used from (newest first):' : 'No IP address recorded yet.';
        row.appendChild(head);
        (t.ips || []).forEach(function (x) {
          var line = document.createElement('div');
          line.className = 'ipline';
          line.appendChild(document.createTextNode(x.ip + '  (last seen ' + new Date(x.lastAt).toLocaleTimeString() + ')'));
          if (x.banned) line.appendChild(bannedTag());
          line.appendChild(document.createTextNode(' '));
          if (isIpText(x.ip)) line.appendChild(ipActionButton(x.ip, x.banned, 'the panel list'));
          row.appendChild(line);
        });
        var copyPass = document.createElement('button'); copyPass.className = 'gray'; copyPass.textContent = 'Copy password';
        copyPass.onclick = function () {
          if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(t.password).catch(function () {});
          else { var temp = document.createElement('textarea'); temp.value = t.password; document.body.appendChild(temp); temp.select(); try { document.execCommand('copy'); } catch (e) {} temp.remove(); }
        };
        var b1 = document.createElement('button'); b1.className = 'gray'; b1.textContent = 'Open DMs';
        b1.onclick = function () { adminLoadLogs(t.password); };
        var b2 = document.createElement('button'); b2.className = 'gray'; b2.textContent = 'View keys';
        b2.onclick = function () { adminLoadKeyLogs(t.password); };
        row.appendChild(copyPass); row.appendChild(b1); row.appendChild(b2);
        frag.appendChild(row);
      });
      if (!j.transmitters.length) {
        var none = document.createElement('div');
        none.textContent = '(no panels have connected yet this run)';
        frag.appendChild(none);
      }
      box.replaceChildren(frag);
    } catch (e) {}
  }

  async function adminLoadActivity() {
    var box = document.getElementById('admActivity');
    if (!box || !adminToken) return;
    try {
      var r = await fetch('/admin/activity?limit=500', { headers: adminHeaders() });
      var j = await r.json();
      if (!r.ok) { if (r.status === 401) adminShowLoggedOut(); return; }
      var frag = document.createDocumentFragment();
      (j.events || []).forEach(function (ev) {
        var row = document.createElement('div');
        row.className = 'activity-row' + (/^(admin-ban|admin-unban|ban-)/.test(ev.event) ? ' ev-ban' : '');
        var main = document.createElement('div');
        main.textContent = '[' + new Date(ev.at).toLocaleString() + '] ' + ev.event + ': ' + ev.detail;
        row.appendChild(main);
        var meta = document.createElement('div');
        meta.className = 'activity-meta';
        meta.textContent = (ev.password ? 'PASSWORD: ' + ev.password : ev.panelLabel) + ' | IP: ' + (ev.ip || 'not recorded') + ' | ' + (ev.source || 'panel-input');
        if (ev.banned) meta.appendChild(bannedTag());
        row.appendChild(meta);
        if (isIpText(ev.ip)) row.appendChild(ipActionButton(ev.ip, ev.banned, 'the activity feed (' + ev.event + ')'));
        frag.appendChild(row);
      });
      if (!j.events || !j.events.length) {
        var none = document.createElement('div');
        none.textContent = '(no activity recorded yet)';
        frag.appendChild(none);
      }
      var count = document.createElement('div');
      count.className = 'activity-meta';
      count.textContent = 'Showing ' + ((j.events || []).length) + ' newest event(s); retained total: ' + (j.total || 0);
      frag.appendChild(count);
      box.replaceChildren(frag);
    } catch (e) {
      box.textContent = 'Could not load activity: ' + e.message;
    }
  }

  function adminCloseDM() {
    document.getElementById('dmModal').style.display = 'none';
  }

  async function adminLoadLogs(password) {
    if (!password) return;
    admSelectedPassword = password;
    var modal = document.getElementById('dmModal');
    var box = document.getElementById('dmMessages');
    document.getElementById('dmTitle').textContent = 'Direct messages';
    document.getElementById('dmSubtitle').textContent = 'Panel password: ' + password;
    document.getElementById('dmStatus').textContent = 'Loading message history...';
    box.textContent = '';
    var loading = document.createElement('div');
    loading.className = 'dm-empty';
    loading.textContent = 'Loading messages...';
    box.appendChild(loading);
    modal.style.display = 'flex';

    try {
      var r = await fetch('/admin/logs/' + encodeURIComponent(password), { headers: adminHeaders() });
      var j = await r.json();
      box.textContent = '';
      if (!r.ok) {
        var errorLine = document.createElement('div');
        errorLine.className = 'dm-empty';
        errorLine.textContent = j.error || 'Could not load messages.';
        box.appendChild(errorLine);
        document.getElementById('dmStatus').textContent = 'Unable to load';
        if (r.status === 401) adminShowLoggedOut();
        return;
      }

      var messages = Array.isArray(j.history) ? j.history : [];
      messages.forEach(function (m) {
        var isUser = m.role === 'user';
        var bubble = document.createElement('div');
        bubble.className = 'dm-message ' + (isUser ? 'user' : 'assistant');

        var role = document.createElement('div');
        role.className = 'dm-role';
        role.textContent = isUser ? 'Message from panel user' : 'Assistant reply';
        bubble.appendChild(role);

        var content = document.createElement('div');
        content.className = 'dm-content';
        content.textContent = String(m.content || '');
        bubble.appendChild(content);

        var meta = document.createElement('div');
        meta.className = 'dm-meta';
        if (m.at) {
          var time = document.createElement('span');
          time.textContent = new Date(m.at).toLocaleString();
          meta.appendChild(time);
        }
        if (isUser) {
          var ipLabel = document.createElement('span');
          var ip = String(m.ip || '').trim();
          ipLabel.textContent = ip ? 'IP: ' + ip : 'IP: not recorded for this older message';
          meta.appendChild(ipLabel);
          if (m.banned) meta.appendChild(bannedTag());
          if (isIpText(ip)) meta.appendChild(ipActionButton(ip, m.banned, 'the direct-message log'));
        }
        if (meta.childNodes.length) bubble.appendChild(meta);
        box.appendChild(bubble);
      });
      if (!messages.length) {
        var empty = document.createElement('div');
        empty.className = 'dm-empty';
        empty.textContent = 'No messages have been sent from this panel yet.';
        box.appendChild(empty);
      }
      document.getElementById('dmStatus').textContent = messages.length + ' message(s)';
      box.scrollTop = box.scrollHeight;
    } catch (e) {
      box.textContent = '';
      var failed = document.createElement('div');
      failed.className = 'dm-empty';
      failed.textContent = 'Could not load messages: ' + e.message;
      box.appendChild(failed);
      document.getElementById('dmStatus').textContent = 'Connection error';
    }
  }

  async function adminLoadKeyLogs(password) {
    admSelectedPassword = password;
    try {
      var r = await fetch('/admin/keylogs/' + encodeURIComponent(password), { headers: adminHeaders() });
      var j = await r.json();
      var box = document.getElementById('admKeyLogs');
      if (!r.ok) { box.textContent = j.error || 'could not load'; return; }
      box.textContent = password + ':';
      j.keyLog.forEach(function (k) {
        var line = document.createElement('div');
        line.textContent = new Date(k.at).toLocaleTimeString() + '  ' + k.key + '  (' + k.ip + ')';
        box.appendChild(line);
      });
      if (!j.keyLog.length) box.appendChild(document.createTextNode(' (no keys logged yet)'));
    } catch (e) {}
  }

  async function adminLoadBans() {
    try {
      var r = await fetch('/admin/bans', { headers: adminHeaders() });
      var j = await r.json();
      if (!r.ok) { if (r.status === 401) adminShowLoggedOut(); return; }
      var box = document.getElementById('admBans');
      var frag = document.createDocumentFragment();
      var now = j.now || Date.now();
      j.bans.forEach(function (b) {
        var row = document.createElement('div');
        row.className = 'ban-row';
        var head = document.createElement('div');
        var ipEl = document.createElement('span');
        ipEl.className = 'ban-ip';
        ipEl.textContent = b.ip;
        head.appendChild(ipEl);
        var tag = document.createElement('span');
        tag.className = 'tag ' + (b.expiresAt ? 'temp' : 'perm');
        tag.textContent = b.expiresAt ? 'TEMPORARY - ' + fmtRemaining(b.expiresAt - now) + ' left' : 'PERMANENT';
        head.appendChild(tag);
        row.appendChild(head);

        var info = document.createElement('div');
        info.className = 'activity-meta';
        info.textContent = 'banned ' + new Date(b.bannedAt).toLocaleString() + ' by ' + b.by
          + (b.expiresAt ? ' | ends ' + new Date(b.expiresAt).toLocaleString() : '')
          + ' | reason: ' + (b.reason || '(none given)');
        row.appendChild(info);

        var blocked = document.createElement('div');
        blocked.className = 'activity-meta';
        blocked.textContent = b.blocked
          ? 'blocked ' + b.blocked + ' request(s), most recent ' + new Date(b.lastBlockedAt).toLocaleString()
          : 'has not tried to connect since the ban';
        row.appendChild(blocked);

        row.appendChild(ipActionButton(b.ip, true));
        frag.appendChild(row);
      });
      if (!j.bans.length) {
        var none = document.createElement('div');
        none.textContent = '(no active bans)';
        frag.appendChild(none);
      }
      box.replaceChildren(frag);
    } catch (e) {}
  }

  async function adminSubmitBan(ip, minutesRaw, reason) {
    try {
      var r = await fetch('/admin/ban', {
        method: 'POST', headers: adminHeaders(),
        body: JSON.stringify({ ip: ip, minutes: minutesRaw ? Number(minutesRaw) : null, reason: reason })
      });
      var j = await r.json();
      if (!r.ok) { adminToast(j.error || 'Ban failed.', true); return false; }
      adminToast(j.message || ('Banned ' + ip + '.'), false);
      adminLoadBans();
      adminLoadActivity();
      adminLoadTransmitters();
      return true;
    } catch (e) {
      adminToast('Ban request failed: ' + e.message, true);
      return false;
    }
  }

  async function adminBan() {
    var ip = document.getElementById('banIp').value.trim();
    var minutesRaw = document.getElementById('banMinutes').value.trim();
    var reason = document.getElementById('banReason').value.trim();
    if (!ip) { adminToast('Type an IP address to ban first.', true); return; }
    var ok = await adminSubmitBan(ip, minutesRaw, reason);
    if (ok) {
      document.getElementById('banIp').value = '';
      document.getElementById('banMinutes').value = '';
      document.getElementById('banReason').value = '';
    }
  }

  async function adminUnban(ip) {
    try {
      var r = await fetch('/admin/unban', { method: 'POST', headers: adminHeaders(), body: JSON.stringify({ ip: ip }) });
      var j = await r.json();
      if (!r.ok) { adminToast(j.error || 'Unban failed.', true); return; }
      adminToast(j.removed ? 'Unbanned ' + ip + '.' : ip + ' was not banned any more (already expired?).', !j.removed);
      adminLoadBans();
      adminLoadActivity();
      adminLoadTransmitters();
    } catch (e) {
      adminToast('Unban request failed: ' + e.message, true);
    }
  }

  function renderDict() {
    var el = document.getElementById('dict');
    if (!pass) { el.value = ''; return; }
    var d = {};
    d[PASS_HEADER] = pass;
    el.value = JSON.stringify(d);
  }

  function applyGates() {
    var btns = document.querySelectorAll('button');
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i];
      if (b.closest('#passsec') || b.closest('#adminsec')) continue; // always usable: no panel password needed
      var needKey = b.classList.contains('needs-key');
      b.disabled = !passSet || (needKey && !keySet);
    }
    document.getElementById('keysec').className = (passSet && keySet) ? '' : 'locked';
    document.getElementById('chatsec').className = passSet ? '' : 'locked';
    document.getElementById('promptsec').className = passSet ? '' : 'locked';
    document.getElementById('ossec').className = passSet ? '' : 'locked';
    document.getElementById('sharedsec').className = passSet ? '' : 'locked';
    document.getElementById('passsec').className = passSet ? '' : 'locked';
  }

  function applyKey(on) {
    keySet = !!on;
    var box = document.getElementById('keyst');
    box.textContent = !passSet ? 'not connected (enter a password first)'
      : (keySet ? 'Key set - the AI is unlocked.' : 'No key set - AI mode and ai chat are locked (the rest of the OS still works).');
    box.className = 'st ' + (keySet && passSet ? 'ok' : 'bad');
    applyGates();
  }

  function clearStatusLines() {
    for (var i = 1; i <= 9; i++) {
      var el = document.getElementById('st' + i);
      if (el) el.textContent = '';
    }
  }

  function connect() {
    var el = document.getElementById('pass');
    var box = document.getElementById('passst');
    var p = el.value.trim();
    if (!p) { box.textContent = 'type a password'; box.className = 'st bad'; return; }
    if (p.length > 200) { box.textContent = 'password too long (max 200)'; box.className = 'st bad'; return; }
    pass = p;
    passSet = true;
    setStoredPass(p);
    el.value = '';
    renderDict();
    box.textContent = 'connected - waiting for the game to poll with this password...';
    box.className = 'st';
    applyGates();
    refresh();
    loadPrompt();
    shareLoad();
  }

  function disconnect() {
    pass = '';
    passSet = false;
    keySet = false;
    setStoredPass('');
    document.getElementById('dict').value = '';
    document.getElementById('pass').value = '';
    document.getElementById('reply').textContent = '';
    document.getElementById('prompt').value = '';
    document.getElementById('promptst').textContent = '';
    document.getElementById('osscreen').textContent = '(AI mode)';
    document.getElementById('osst').textContent = '';
    document.getElementById('osfs').textContent = '';
    document.getElementById('shlist').textContent = '';
    document.getElementById('sharedst').textContent = 'not connected';
    clearStatusLines();
    var box = document.getElementById('passst');
    box.textContent = 'not connected';
    box.className = 'st';
    document.getElementById('keyst').textContent = 'not connected (enter a password first)';
    document.getElementById('keyst').className = 'st bad';
    applyGates();
  }

  function genPass() {
    var chars = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    var s = '';
    for (var i = 0; i < 20; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
    document.getElementById('pass').value = s;
    var box = document.getElementById('passst');
    box.textContent = 'generated - click Connect, then paste the dictionary into the game';
    box.className = 'st';
  }

  function copyDict() {
    var el = document.getElementById('dict');
    if (!el.value) return;
    el.select();
    el.setSelectionRange(0, el.value.length);
    try { navigator.clipboard.writeText(el.value); } catch (e) {}
    try { document.execCommand('copy'); } catch (e) {}
    var box = document.getElementById('passst');
    box.textContent = 'dictionary copied';
    box.className = 'st ok';
  }

  async function post(path, body) {
    var r = await fetch(path, { method: 'POST', headers: passHeaders(), body: JSON.stringify(body || {}) });
    var j = {};
    try { j = await r.json(); } catch (e) {}
    refresh();
    return j;
  }

  async function saveKey() {
    var el = document.getElementById('key');
    var k = el.value.trim();
    var box = document.getElementById('keyst');
    box.textContent = 'checking with Groq...';
    box.className = 'st';
    try {
      var r = await fetch('/api/key', { method: 'POST', headers: passHeaders(), body: JSON.stringify({ key: k }) });
      var j = await r.json();
      if (!r.ok) { box.textContent = j.error || 'key rejected'; box.className = 'st bad'; return; }
      el.value = '';
      box.textContent = j.message || 'key saved';
      box.className = 'st ok';
      refresh();
    } catch (e) {
      box.textContent = 'error: ' + e.message;
      box.className = 'st bad';
    }
  }

  async function forgetKey() {
    await post('/api/key', { key: '' });
    document.getElementById('reply').textContent = '';
  }

  async function clearMemory() {
    await post('/api/memory/clear');
    document.getElementById('reply').textContent = 'new conversation';
  }

  // ---- Simulated OS ----
  async function toggleOsMode() {
    await post('/api/os/mode', { mode: osMode === 'os' ? 'ai' : 'os' });
  }

  async function osKey(k) {
    var box = document.getElementById('osst');
    try {
      var r = await fetch('/api/os/key', { method: 'POST', headers: passHeaders(), body: JSON.stringify({ key: k }) });
      var j = {};
      try { j = await r.json(); } catch (e) {}
      box.textContent = r.ok ? 'pressed ' + k : (j.error || 'error ' + r.status);
      box.className = 'st ' + (r.ok ? 'ok' : 'bad');
    } catch (e) {
      box.textContent = 'error: ' + e.message;
      box.className = 'st bad';
    }
    refresh();
  }

  // ---- Typing into the OS from the web page ----
  // Keys are sent one at a time, in order, so fast typing or pasting never gets shuffled.
  var typeQueue = [];
  var typeBusy = false;

  function webKeyName(ch) {
    if (ch === ' ') return 'space';
    if (ch === '.') return 'dot';
    if (ch === '-') return 'dash';
    if (ch === '/') return 'slash';
    ch = ch.toLowerCase();
    if (ch.length === 1 && ch >= 'a' && ch <= 'z') return ch;
    return null;
  }

  function queueKey(name) {
    if (!name) return;
    typeQueue.push(name);
    if (!typeBusy) drainKeys();
  }

  async function drainKeys() {
    typeBusy = true;
    var box = document.getElementById('osst');
    while (typeQueue.length) {
      var k = typeQueue.shift();
      try {
        var r = await fetch('/api/os/key', { method: 'POST', headers: passHeaders(), body: JSON.stringify({ key: k }) });
        if (!r.ok) {
          var j = {};
          try { j = await r.json(); } catch (e) {}
          box.textContent = j.error || 'error ' + r.status;
          box.className = 'st bad';
          typeQueue = [];
          break;
        }
        box.textContent = 'typed ' + k;
        box.className = 'st ok';
      } catch (e) {
        box.textContent = 'error: ' + e.message;
        box.className = 'st bad';
        typeQueue = [];
        break;
      }
    }
    typeBusy = false;
    refresh();
  }

  (function setupWebTyping() {
    var inp = document.getElementById('webtype');
    inp.addEventListener('keydown', function (e) {
      if (e.ctrlKey || e.metaKey || e.altKey) return;      // leave paste/copy shortcuts alone
      var name = null;
      if (e.key === 'Enter') name = 'enter';
      else if (e.key === 'Backspace') name = 'backspace';
      else if (e.key.length === 1) name = webKeyName(e.key);
      else return;                                          // Tab, arrows etc. behave normally
      e.preventDefault();
      if (e.repeat && name === 'enter') return;
      queueKey(name);
    });
    inp.addEventListener('paste', function (e) {
      e.preventDefault();
      var text = (e.clipboardData || window.clipboardData).getData('text') || '';
      for (var i = 0; i < text.length; i++) {
        var c = text.charAt(i);
        if (c === String.fromCharCode(10) || c === String.fromCharCode(13)) { continue; }
        queueKey(webKeyName(c));
      }
    });
    // Phones: soft keyboards often send input events without useful keydown data.
    inp.addEventListener('input', function () {
      var v = inp.value;
      inp.value = '';
      for (var i = 0; i < v.length; i++) queueKey(webKeyName(v.charAt(i)));
    });

    var holder = document.getElementById('osletters');
    var labels = 'abcdefghijklmnopqrstuvwxyz./-'.split('');
    labels.forEach(function (ch) {
      var b = document.createElement('button');
      b.textContent = ch;
      b.onclick = function () { queueKey(webKeyName(ch)); };
      holder.appendChild(b);
    });
  })();

  // ---- AI prompt ----
  async function loadPrompt() {
    if (!passSet) return;
    try {
      var r = await fetch('/api/prompt', { headers: passHeaders() });
      if (!r.ok) return;
      var p = await r.json();
      document.getElementById('prompt').value = p.prompt;
      document.getElementById('rules').checked = p.appendRules;
      var box = document.getElementById('promptst');
      box.textContent = p.custom ? 'Using the custom prompt for this transmitter.' : 'Using the default prompt.';
      box.className = 'st';
    } catch (e) {}
  }

  async function savePrompt() {
    var box = document.getElementById('promptst');
    box.textContent = 'saving...';
    box.className = 'st';
    try {
      var r = await fetch('/api/prompt', {
        method: 'POST',
        headers: passHeaders(),
        body: JSON.stringify({
          prompt: document.getElementById('prompt').value,
          appendRules: document.getElementById('rules').checked
        })
      });
      var j = await r.json();
      if (!r.ok) { box.textContent = j.error || 'could not save'; box.className = 'st bad'; return; }
      box.textContent = j.message;
      box.className = 'st ok';
      document.getElementById('reply').textContent = 'new conversation';
      refresh();
    } catch (e) {
      box.textContent = 'error: ' + e.message;
      box.className = 'st bad';
    }
  }

  async function resetPrompt() {
    document.getElementById('prompt').value = '';
    await savePrompt();
    loadPrompt();
  }

  async function sendMsg() {
    var box = document.getElementById('msg');
    var out = document.getElementById('reply');
    var msg = box.value.trim();
    if (!msg || !keySet || !passSet || sending) return;
    sending = true;
    var btn = document.getElementById('sendbtn');
    btn.disabled = true;
    out.textContent = 'thinking...';
    try {
      var r = await fetch('/api/chat', { method: 'POST', headers: passHeaders(), body: JSON.stringify({ message: msg }) });
      var j = await r.json();
      if (!r.ok) out.textContent = 'error: ' + (j.error || r.status);
      else { out.textContent = 'reply: ' + j.reply; box.value = ''; }
    } catch (e) {
      out.textContent = 'error: ' + e.message;
    }
    sending = false;
    applyGates();
    refresh();
  }

  // ---- shared files (all text is placed with textContent, never innerHTML) ----
  function shMsg(text, bad) {
    var el = document.getElementById('sharedst');
    el.textContent = text;
    el.className = 'st ' + (bad ? 'bad' : 'ok');
  }

  async function shareLoad() {
    if (!passSet) return;
    var q = document.getElementById('shq').value.trim();
    try {
      var r = await fetch('/api/shared?q=' + encodeURIComponent(q), { headers: passHeaders() });
      var j = await r.json();
      if (!r.ok) { shMsg(j.error || 'could not load shared files', true); renderShared([]); return; }
      renderShared(j.files);
      shMsg(j.files.length + ' shared file(s)' + (q ? ' matching "' + q + '"' : ''), false);
    } catch (e) { shMsg('could not load: ' + e.message, true); }
  }

  function renderShared(files) {
    var box = document.getElementById('shlist');
    box.textContent = '';
    files.forEach(function (f) {
      var row = document.createElement('div');
      row.className = 'st';
      var label = document.createElement('b');
      label.textContent = f.name;
      row.appendChild(label);
      row.appendChild(document.createTextNode(' by ' + f.by + ' | ' + f.size + ' chars | ' + new Date(f.updated_at).toLocaleString() + ' '));
      var view = document.createElement('button');
      view.className = 'gray';
      view.textContent = 'Open';
      view.onclick = function () { shareOpen(f.name); };
      row.appendChild(view);
      if (f.mine) {
        var del = document.createElement('button');
        del.className = 'gray';
        del.textContent = 'Delete';
        del.onclick = function () { shareDelete(f.name); };
        row.appendChild(del);
      }
      box.appendChild(row);
    });
  }

  async function shareOpen(name) {
    try {
      var r = await fetch('/api/shared/' + encodeURIComponent(name), { headers: passHeaders() });
      var j = await r.json();
      if (!r.ok) { shMsg(j.error || 'could not open', true); return; }
      document.getElementById('shname').value = j.file.name;
      document.getElementById('shtext').value = j.file.content;
      shMsg('opened ' + j.file.name + (j.file.mine ? ' (yours: edit it and upload to replace it)' : ' (read only: someone else owns it)'), false);
    } catch (e) { shMsg('could not open: ' + e.message, true); }
  }

  async function shareDelete(name) {
    if (!confirm('Remove ' + name + ' for everyone?')) return;
    try {
      var r = await fetch('/api/shared/' + encodeURIComponent(name), { method: 'DELETE', headers: passHeaders() });
      var j = await r.json();
      shMsg(j.message || j.error || 'done', !r.ok);
      shareLoad();
    } catch (e) { shMsg('could not delete: ' + e.message, true); }
  }

  async function shareUpload() {
    var body = {
      name: document.getElementById('shname').value,
      content: document.getElementById('shtext').value,
      by: document.getElementById('shby').value
    };
    try {
      var r = await fetch('/api/shared', { method: 'POST', headers: passHeaders(), body: JSON.stringify(body) });
      var j = await r.json();
      shMsg(j.message || j.error || 'done', !r.ok);
      if (r.ok) shareLoad();
    } catch (e) { shMsg('upload failed: ' + e.message, true); }
  }

  function shareFromFile(input) {
    var f = input.files && input.files[0];
    if (!f) return;
    if (f.size > 100000) { shMsg('that file is too big (max 20000 characters)', true); input.value = ''; return; }
    var reader = new FileReader();
    reader.onload = function () {
      document.getElementById('shtext').value = String(reader.result);
      var nm = document.getElementById('shname');
      if (!nm.value) nm.value = f.name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9_]+/, '').slice(0, 24);
      input.value = '';
    };
    reader.readAsText(f);
  }

  function sendText() { post('/api/text', { text: document.getElementById('text').value }); }
  function sendCode() { post('/api/code', { code: num('code') }); }
  function sweep() { post('/api/sweep', { from: num('from'), to: num('to') }); }
  function hold() { post('/api/hold', { value: document.getElementById('hold').value }); }

  async function refresh() {
    if (!passSet) return;
    try {
      var r = await fetch('/api/status', { headers: passHeaders() });
      if (!r.ok) return;
      var s = await r.json();
      applyKey(s.key);

      osMode = s.mode;
      document.getElementById('osmode').textContent = s.mode === 'os'
        ? 'mode: simulated OS (pins 1-6 are keys) | I/O: ' + (s.os.power ? 'on, app: ' + s.os.app : 'off')
        : 'mode: AI text sender (pins 1-2 are interrupt / redo)';
      document.getElementById('osmodebtn').textContent = s.mode === 'os' ? 'Switch back to AI mode' : 'Switch to OS mode';
      var names = ['I/O', 'down', 'up', 'select', 'fn1', 'fn2'];
      var pinTxt = [];
      for (var q = 0; q < names.length; q++) pinTxt.push(names[q] + '=' + (s.input ? s.input.charAt(q) : '?'));
      document.getElementById('ospins').textContent = 'pins from game: ' + pinTxt.join(' ') + ' (a key only fires when its pin goes 0 to 1)';
      document.getElementById('osfs').textContent = 'saved files: ' + s.fs.nodes + ' item(s), ' + s.fs.chars + ' characters in ' + s.fs.file;
      var scr = document.getElementById('osscreen');
      if (s.mode !== 'os') scr.textContent = '(AI mode)';
      else if (!s.os.power) scr.textContent = '(power off)';
      else scr.textContent = s.os.screen || ' ';

      var box = document.getElementById('passst');
      var tr = s.transmitter;
      if (tr.lastPollAgoMs === null) {
        box.textContent = 'connected - the game has not polled with this password yet';
        box.className = 'st bad';
      } else {
        var sec = Math.round(tr.lastPollAgoMs / 1000);
        box.textContent = 'connected - game last polled ' + (sec < 1 ? 'just now' : sec + ' s ago');
        box.className = 'st ok';
      }
      document.getElementById('st1').textContent = 'model: ' + s.model + ' | prompt: ' + s.prompt + ' | queued frames: ' + s.queued;
      document.getElementById('st2').textContent = 'memory: ' + s.memory + ' / ' + s.memoryMax + ' turns (this transmitter)';
      document.getElementById('st3').textContent = 'on the pins: code ' + s.code + ' = ' + s.glyph + ' (clear bit ' + s.clear + ')';
      document.getElementById('st4').textContent = 'value: ' + s.value;
      var p = s.polls;
      document.getElementById('st5').textContent = 'polls/sec: ' + p.perSec + ' | longest gap (10 s): ' + p.maxGapMs + ' ms | last poll: ' + (p.agoMs === null ? 'none yet' : p.agoMs + ' ms ago') + ' | total: ' + p.total;
      document.getElementById('st6').textContent = 'display pollers of /out for this password: ' + (p.clients.length ? p.clients.join('  ||  ') : 'none');
      document.getElementById('st7').textContent = 'sent to panel (newest last): ' + (s.sent || '(nothing yet)');
      document.getElementById('st8').textContent = 'display input: ' + (s.input || '(nothing yet)')
        + ' | raw: ' + (s.raw ? JSON.stringify(s.raw) : '(no body)')
        + ' | keyboard: ' + (s.keyboard ? s.keyboard.endpoint + ' ' + s.keyboard.method + ' body=' + s.keyboard.rawBody + ' parsed=' + s.keyboard.parsedBits : '(no keyboard request yet)')
        + ' | last action: ' + (s.action || 'none');
      document.getElementById('st9').textContent = 'transmitters on this server: ' + tr.count + ' | this one created ' + new Date(tr.createdAt).toLocaleString();
    } catch (e) {}
  }

  document.getElementById('msg').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') sendMsg();
  });
  document.getElementById('pass').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') connect();
  });

  pass = storedPass();
  passSet = !!pass;
  applyGates();
  if (passSet) {
    renderDict();
    loadPrompt();
    refresh();
    shareLoad();
  }
  adminToken = storedAdminToken();
  if (adminToken) adminMe();
  setInterval(function () {
    var area = document.getElementById('adminLoggedIn');
    if (adminToken && area && area.style.display !== 'none') {
      adminLoadActivity();
      adminLoadTransmitters();
      adminLoadBans();
    }
  }, 5000);
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') adminCloseDM();
  });
  setInterval(refresh, 500);
</script>`;

app.get('/', (_req, res) => res.send(PAGE));

// Live interaction panel: no data in this HTML itself, everything comes from /admin/live
// after an admin login (it reuses the admin session of the main page when opened from it).
const LIVE_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Live interactions</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  html, body { height:100%; margin:0; }
  body { background:#14161a; color:#e6e6e6; font:14px system-ui, sans-serif; display:flex; flex-direction:column; }
  button, input, select { font:inherit; background:#232730; color:#e6e6e6; border:1px solid #3a404c; border-radius:6px; padding:.3rem .6rem; }
  button { cursor:pointer; } button:hover { background:#2d3340; }
  button.danger { background:#6a2323; border-color:#a53535; }
  .bar { padding:.6rem .8rem; background:#1b1e24; border-bottom:1px solid #2c313b; display:flex; flex-wrap:wrap; gap:.5rem .8rem; align-items:center; }
  .bar label { display:inline-flex; gap:.25rem; align-items:center; white-space:nowrap; }
  #status { margin-left:auto; font-weight:700; }
  #status.live { color:#5ad17f; } #status.paused { color:#f0b34a; }
  #log { flex:1; overflow:auto; font:13px ui-monospace, Menlo, Consolas, monospace; padding:.3rem 0; }
  .row { display:flex; gap:.7rem; align-items:flex-start; padding:.22rem .8rem; border-bottom:1px solid #20242b; }
  .row:hover { background:#1c2027; }
  .row .t { color:#8b93a1; flex:0 0 7.5em; }
  .row .pw { color:#7fb2ff; flex:0 0 9em; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .row .ip { color:#b3b9c4; flex:0 0 11em; overflow-wrap:anywhere; }
  .row .ev { flex:0 0 8.5em; font-weight:700; }
  .row .dt { flex:1; white-space:pre-wrap; overflow-wrap:anywhere; }
  .row .act { flex:0 0 auto; }
  .row .act button { padding:.05rem .4rem; font-size:.75rem; }
  .row.k-message { background:#17261d; } .row.k-message .ev { color:#5ad17f; } .row.k-message .dt { color:#eafff0; font-weight:600; }
  .row.k-key .ev { color:#9aa3b2; } .row.k-key .dt { color:#cfd5df; }
  .row.k-control .ev { color:#f0b34a; }
  .row.k-system .ev { color:#7fb2ff; }
  .row.ev-ban { background:#2a1717; } .row.ev-ban .ev { color:#ff7b7b; }
  .tag { background:#a53535; color:#fff; font-size:.65rem; font-weight:700; padding:.05rem .35rem; border-radius:5px; margin-left:.3rem; }
  #login { margin:3rem auto; max-width:340px; display:flex; flex-direction:column; gap:.6rem; }
  #toast { position:fixed; top:.8rem; right:.8rem; padding:.6rem .9rem; border-radius:8px; display:none; z-index:10; max-width:380px; }
  #toast.ok { background:#1f4d2b; border:1px solid #3c8f55; } #toast.bad { background:#5a1f1f; border:1px solid #a53535; }
</style></head><body>
<div id="login" style="display:none">
  <h2>Live interactions - admin login</h2>
  <input id="u" placeholder="Admin username" autocomplete="username">
  <input id="p" type="password" placeholder="Password" autocomplete="current-password">
  <button onclick="doLogin()">Log in</button>
  <div id="loginMsg"></div>
</div>
<div id="app" style="display:none; flex:1; flex-direction:column; min-height:0">
  <div class="bar">
    <strong>Live interactions</strong>
    <input id="q" placeholder="Search text / IP / panel..." size="24" oninput="render()">
    <select id="panel" onchange="render()"><option value="">All panels</option></select>
    <label><input type="checkbox" id="kMessage" checked onchange="render()"> Messages</label>
    <label><input type="checkbox" id="kKey" checked onchange="render()"> Keys</label>
    <label><input type="checkbox" id="kControl" checked onchange="render()"> Controls</label>
    <label><input type="checkbox" id="kSystem" checked onchange="render()"> Connections/bans</label>
    <label><input type="checkbox" id="auto" checked> Auto-scroll</label>
    <button id="pauseBtn" onclick="togglePause()">Pause</button>
    <button onclick="clearView()">Clear view</button>
    <button onclick="exportTxt()">Export .txt</button>
    <label>Ban minutes <input id="banMin" size="4" placeholder="blank = forever"></label>
    <label>Reason <input id="banWhy" size="14"></label>
    <span id="status" class="live">LIVE</span>
  </div>
  <div id="log"></div>
</div>
<div id="toast"></div>
<script>
  var token = '';
  try { token = sessionStorage.getItem('adminToken') || ''; } catch (e) {}
  var all = [], lastSeq = 0, paused = false, banned = {}, MAXROWS = 5000, panels = {}, timer = null;
  function el(id) { return document.getElementById(id); }
  function hdr() { return { 'Content-Type': 'application/json', 'x-admin-token': token }; }
  function toast(msg, bad) {
    var t = el('toast'); t.textContent = msg; t.className = bad ? 'bad' : 'ok'; t.style.display = 'block';
    clearTimeout(toast.h); toast.h = setTimeout(function () { t.style.display = 'none'; }, 5000);
  }
  function showLogin(msg) {
    clearInterval(timer); timer = null;
    el('app').style.display = 'none'; el('login').style.display = 'flex'; el('loginMsg').textContent = msg || '';
  }
  async function doLogin() {
    try {
      var r = await fetch('/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: el('u').value.trim(), password: el('p').value }) });
      var j = await r.json();
      if (!r.ok) { el('loginMsg').textContent = j.error || 'Login failed.'; return; }
      token = j.token;
      try { sessionStorage.setItem('adminToken', token); } catch (e) {}
      start();
    } catch (e) { el('loginMsg').textContent = 'Could not reach the server: ' + e.message; }
  }
  function start() {
    el('login').style.display = 'none'; el('app').style.display = 'flex';
    all = []; lastSeq = 0; panels = {}; el('log').textContent = '';
    poll(); clearInterval(timer); timer = setInterval(poll, 1000);
  }
  function ts(at) {
    var d = new Date(at);
    return d.toLocaleTimeString() + '.' + String(d.getMilliseconds()).padStart(3, '0');
  }
  function kindOn(k) {
    return el(k === 'message' ? 'kMessage' : k === 'key' ? 'kKey' : k === 'system' ? 'kSystem' : 'kControl').checked;
  }
  function matches(ev) {
    if (!kindOn(ev.kind)) return false;
    var pn = el('panel').value;
    if (pn && ev.password !== pn) return false;
    var q = el('q').value.trim().toLowerCase();
    if (!q) return true;
    return (ev.detail + ' ' + ev.ip + ' ' + ev.password + ' ' + ev.event).toLowerCase().indexOf(q) >= 0;
  }
  function tagBanned() { var s = document.createElement('span'); s.className = 'tag'; s.textContent = 'BANNED'; return s; }
  function rowFor(ev) {
    var row = document.createElement('div');
    row.className = 'row k-' + ev.kind + (/^(admin-ban|admin-unban|ban-)/.test(ev.event) ? ' ev-ban' : '');
    function cell(cls, text, title) { var c = document.createElement('span'); c.className = cls; c.textContent = text; if (title) c.title = title; row.appendChild(c); return c; }
    cell('t', ts(ev.at), new Date(ev.at).toISOString());
    cell('pw', ev.password || 'server', ev.password || 'server / admin event');
    var ipc = cell('ip', ev.ip || '-');
    if (ev.ip && banned[ev.ip]) ipc.appendChild(tagBanned());
    cell('ev', ev.event);
    cell('dt', ev.detail);
    var act = document.createElement('span'); act.className = 'act';
    if (ev.ip && ev.ip !== '?' && (ev.ip.indexOf('.') >= 0 || ev.ip.indexOf(':') >= 0)) {
      var b = document.createElement('button');
      if (banned[ev.ip]) { b.textContent = 'Unban'; b.onclick = function () { unban(ev.ip); }; }
      else { b.className = 'danger'; b.textContent = 'Ban IP'; b.onclick = function () { ban(ev.ip); }; }
      act.appendChild(b);
    }
    row.appendChild(act);
    return row;
  }
  function stuck() { var l = el('log'); return l.scrollHeight - l.scrollTop - l.clientHeight < 60; }
  function scrollEnd() { if (el('auto').checked) { var l = el('log'); l.scrollTop = l.scrollHeight; } }
  function updatePanels(ev) {
    if (!ev.password || panels[ev.password]) return;
    panels[ev.password] = true;
    var o = document.createElement('option'); o.value = ev.password; o.textContent = ev.password;
    el('panel').appendChild(o);
  }
  function setStatus(shown) {
    var s = el('status');
    s.className = paused ? 'paused' : 'live';
    s.textContent = (paused ? 'PAUSED' : 'LIVE') + '  |  showing ' + shown + ' of ' + all.length;
  }
  function render() {
    var frag = document.createDocumentFragment(), n = 0;
    for (var i = 0; i < all.length; i++) if (matches(all[i])) { frag.appendChild(rowFor(all[i])); n++; }
    el('log').replaceChildren(frag);
    setStatus(n); scrollEnd();
  }
  async function poll() {
    if (!token) return;
    try {
      var r = await fetch('/admin/live?limit=2000' + (lastSeq ? '&since=' + lastSeq : ''), { headers: hdr() });
      if (r.status === 401) { token = ''; showLogin('Session expired - log in again.'); return; }
      var j = await r.json();
      if (j.latest < lastSeq) { all = []; lastSeq = 0; render(); return; }   // server restarted
      var nb = {}; (j.bannedIps || []).forEach(function (ip) { nb[ip] = true; });
      var changed = Object.keys(nb).sort().join() !== Object.keys(banned).sort().join();
      banned = nb;
      var fresh = j.events || [];
      fresh.forEach(function (ev) { all.push(ev); updatePanels(ev); lastSeq = Math.max(lastSeq, ev.seq); });
      if (all.length > MAXROWS) all.splice(0, all.length - MAXROWS);
      if (paused) { setStatus(el('log').childNodes.length); return; }
      if (changed || all.length === fresh.length && !el('log').childNodes.length || fresh.length > 400) { render(); return; }
      var log = el('log'), keep = stuck() || el('auto').checked, shown = 0;
      fresh.forEach(function (ev) { if (matches(ev)) { log.appendChild(rowFor(ev)); } });
      while (log.childNodes.length > MAXROWS) log.removeChild(log.firstChild);
      setStatus(log.childNodes.length);
      if (keep) scrollEnd();
    } catch (e) { el('status').className = 'paused'; el('status').textContent = 'CONNECTION PROBLEM - retrying'; }
  }
  function togglePause() {
    paused = !paused; el('pauseBtn').textContent = paused ? 'Resume' : 'Pause';
    if (!paused) render(); else setStatus(el('log').childNodes.length);
  }
  function clearView() { all = []; el('log').textContent = ''; setStatus(0); }
  function exportTxt() {
    var tab = String.fromCharCode(9), nl = String.fromCharCode(10), lines = [];
    all.forEach(function (ev) { if (matches(ev)) lines.push([new Date(ev.at).toISOString(), ev.password || 'server', ev.ip || '-', ev.event, ev.detail].join(tab)); });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([lines.join(nl) + nl], { type: 'text/plain' }));
    a.download = 'interactions-' + Date.now() + '.txt';
    document.body.appendChild(a); a.click(); a.remove();
  }
  async function ban(ip) {
    var m = el('banMin').value.trim(), why = el('banWhy').value.trim() || 'Banned from live panel';
    if (!window.confirm('Ban ' + ip + (m ? ' for ' + m + ' minute(s)' : ' permanently') + '?')) return;
    try {
      var r = await fetch('/admin/ban', { method: 'POST', headers: hdr(), body: JSON.stringify({ ip: ip, minutes: m ? Number(m) : null, reason: why }) });
      var j = await r.json();
      toast(r.ok ? (j.message || 'Banned.') : (j.error || 'Ban failed.'), !r.ok);
      poll();
    } catch (e) { toast('Ban request failed: ' + e.message, true); }
  }
  async function unban(ip) {
    try {
      var r = await fetch('/admin/unban', { method: 'POST', headers: hdr(), body: JSON.stringify({ ip: ip }) });
      var j = await r.json();
      toast(r.ok ? (j.removed ? 'Unbanned ' + ip + '.' : ip + ' was not banned.') : (j.error || 'Unban failed.'), !r.ok);
      poll();
    } catch (e) { toast('Unban request failed: ' + e.message, true); }
  }
  if (token) start(); else showLogin('');
</script></body></html>`;

app.get('/live', (_req, res) => res.send(LIVE_PAGE));

// Explain unknown paths instead of Express's generic HTML "Cannot POST" page.
app.use((req, res) => {
  const who = clientIp(req);   // scanners hit hundreds of paths: one line per IP per minute
  throttledLog('warn', '404:' + who, '[404] ' + req.method + ' ' + String(req.originalUrl).slice(0, 120) + ' from ' + who);
  res.status(404).json({
    error: 'Endpoint not found: ' + req.method + ' ' + req.path,
    displayEndpoint: 'GET or POST /out',
    keyboardBanks: 'POST (or GET) /keys/1 through /keys/4',
    individualKeys: 'POST (or GET) /key/a through /key/z, /key/enter, /key/space, /key/backspace'
  });
});

app.listen(PORT, () => {
  const dictionary = JSON.stringify({ [PASS_HEADER]: '<your-password>' });
  console.log('Panel page: http://localhost:' + PORT + '/');
  if (ON_RENDER) {
    console.log('Running on Render: forwarded IP headers trusted, health check at /healthz (use it for UptimeRobot).');
    if (!process.env.PANEL_DATA && DATA_FILE.indexOf(RENDER_DISK_DIR) !== 0) console.log('  WARNING: no persistent disk at ' + RENDER_DISK_DIR + ' - saved files are lost on every deploy/restart.');
  }
  console.log('Default display transmitter: /out (GET or POST; the only endpoint that returns display frames).');
  console.log('Auxiliary keyboard transmitters: /keys/1 through /keys/4 (POST recommended; GET also accepted; no display output).');
  console.log('Individual-key aliases: /key/a ... /key/z, /key/enter, /key/space, /key/backspace, /key/dot, /key/dash, /key/slash.');
  console.log('Hardware count: 1 display + 4 keyboard = 5 total.');
  console.log('  Set this header on your HTTP Transmitter:  ' + PASS_HEADER + ': <your-password>');
  console.log('  Headers dictionary:  ' + dictionary);
  console.log('  Use the SAME pass value on the display transmitter and all four keyboard transmitters.');
  console.log('  Different pass values still create separate panels (each with its own saved files).');
  console.log('  IP bans: ' + ipBans.size + ' active. Banned IPs get 403 everywhere; blocked requests are counted, not logged one by one. Manage them in section 7 of the page.');
  console.log('  Client IP comes from the connection (and, only from localhost/trusted proxies, the LAST X-Forwarded-For entry). Behind 2 proxies set PANEL_PROXY_HOPS=2.');
  console.log('  Admin activity feed records panel actions, key presses and API controls across all panel passwords.');
  console.log('  Admin panel-password roster is kept in memory for this server run; activity records store only a one-way panel ID.');
  console.log('  The page itself is open. Type the same password into it to control that panel.');
  console.log('  Simulated OS: switch a panel to OS mode in section 5 of the page.');
  console.log('  Saved files live in: ' + DATA_FILE);
  console.log(sharedConfigured() ? 'Shared files: Supabase connected (' + SUPABASE_URL + ', table ' + SUPABASE_TABLE + ').' : 'Shared files: OFF - set SUPABASE_URL and SUPABASE_KEY to turn on the shared store (see the SHARED FILES section).');
  console.log(groqKey ? 'Groq key loaded from GROQ_API_KEY (shared by all transmitters).' : 'No Groq key yet - set one on the page (AI mode + ai chat only; the rest of the OS does not need it).');
  console.log(INITIAL_PROMPT !== null ? 'New transmitters start with the PANEL_PROMPT prompt.' : 'New transmitters start with the default prompt (change it per panel on the page).');
});
