/**
 * Cardinal Carpool - Google Apps Script backend.
 *
 * Storage: the "Rides" tab of the Google Sheet this script is bound to.
 *
 * Setup (see README.md):
 *   1. Project Settings > Script properties > add ADMIN_PASSWORD.
 *   2. Run setup() once from the editor (creates the sheet tab).
 *   3. Deploy > New deployment > Web app > Execute as: Me, Who has access: Anyone.
 *   4. Paste the /exec URL into js/config.js.
 */

const SHEET_NAME = 'Rides';
const HEADERS = [
  'id', 'createdAt', 'updatedAt', 'type', 'direction', 'date', 'time', 'airport', 'airline',
  'location', 'locationOther', 'firstName', 'email', 'phone', 'notes', 'orderUrl', 'editKey',
  'matchBefore', 'matchAfter', 'status', 'notify', 'source',
];
const UNSUB_SHEET = 'Unsubscribed'; // one email per row; skipped by match emails and admin exports
// Shuttle ticket status: '' (seats available), 'low' (few seats left), 'soldout'.
const SHUTTLE_STATUSES = ['', 'low', 'soldout'];
const AIRPORTS = ['SFO', 'SJC', 'OAK'];
const DIRECTIONS = ['to', 'from']; // to = leaving Stanford for the airport, from = returning to Stanford
const LOCATIONS = [
  'Branner', 'Casper', 'EV', 'FloMo', 'GovCo', 'Lagunita', 'Lower Row', 'Munger', 'Rains', 'Stern', 'Toyon', 'Upper Row', 'Wilbur', 'Other',
];
// Each rider's flexibility: how much earlier / later than their time they could leave.
// Two rides match when those ranges overlap. Defaults differ for departures and returns.
const MATCH_OFFSETS = [0, 15, 30, 45, 60, 90, 120, 150, 180, 210, 240, 270];
const DEFAULT_WINDOW = { to: { before: 60, after: 15 }, from: { before: 15, after: 60 } };
const TZ = 'America/Los_Angeles';

// ---------- HTTP entry points ----------

function doGet(e) {
  const p = (e && e.parameter) || {};
  if (p.action === 'unsubscribe') return unsubscribePage_(p.email, p.token);
  return handle_(p);
}

function doPost(e) {
  let body = {};
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return json_({ ok: false, error: 'Invalid request body.' });
  }
  return handle_(body);
}

function handle_(req) {
  try {
    if ((req.action === 'list' || req.action === 'contact') && authRequired_() && !sessionEmail_(req.session)) {
      // Seeing rides needs Stanford sign-in; posting your own doesn't.
      return json_({ ok: false, auth: true, clientId: clientId_(), error: 'Sign in with your Stanford account to see rides.' });
    }
    if (req.action === 'list') {
      // Pre-serialized (and usually cached) so big lists don't get parsed and re-stringified.
      return ContentService.createTextOutput('{"ok":true,"season":' + JSON.stringify(season_()) + ',"rides":' + listJson_() + '}')
        .setMimeType(ContentService.MimeType.JSON);
    }
    return json_(Object.assign({ ok: true }, route_(req)));
  } catch (err) {
    return json_({ ok: false, error: String((err && err.message) || err) });
  }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function route_(req) {
  switch (req.action) {
    case 'add': {
      const res = withLock_(() => addRide_(req.ride));
      notifyMatches_(res.ride); // after the write and outside the lock; never fails the post
      return res;
    }
    case 'update':
      return withLock_(() => updateRide_(req.id, req.editKey, req.ride));
    case 'remove':
      return withLock_(() => removeOwnRide_(req.id, req.editKey));
    case 'contact':
      return { contact: contactOf_(req.id) };
    case 'login':
      return login_(req.credential);
    case 'mine': {
      // A signed-in Stanford account owns every ride posted with that same email, on any device.
      const email = sessionEmail_(req.session);
      if (!email) throw new Error('Please sign in again.');
      return { rides: withLock_(() => ridesOwnedBy_(email)) };
    }
    case 'authConfig':
      return { auth: authRequired_(), clientId: clientId_() };

    case 'adminLogin':
      requireAdmin_(req.password);
      return {};
    case 'adminList':
      requireAdmin_(req.password);
      return { rides: readRides_().map(publicRide_), unsubscribed: unsubscribedList_(), season: season_(),
        auth: { on: authRequired_(), clientIdSet: !!clientId_() } };
    case 'adminSetAuth':
      requireAdmin_(req.password);
      return { auth: { on: setAuthRequired_(!!req.on), clientIdSet: !!clientId_() } };
    case 'adminSetSeason':
      requireAdmin_(req.password);
      return { season: setSeason_(req.season) };
    case 'adminAddShuttle': {
      requireAdmin_(req.password);
      const res = withLock_(() => addShuttle_(req.shuttle));
      scheduleShuttleAnnouncement_(); // emails matching riders a few minutes later (batches several adds)
      return res;
    }
    case 'adminDelete':
      requireAdmin_(req.password);
      return withLock_(() => ({ removed: deleteById_(req.id) }));
    case 'adminSetStatus':
      requireAdmin_(req.password);
      return withLock_(() => setShuttleStatus_(req.id, req.status));
    case 'adminImportRides': {
      requireAdmin_(req.password);
      const res = withLock_(() => importRides_(req.rides));
      res.added.forEach(notifyMatches_); // emails riders who already posted a matching trip
      return res;
    }
    case 'adminUpdateShuttle':
      requireAdmin_(req.password);
      return withLock_(() => updateShuttle_(req.id, req.shuttle));
    default:
      throw new Error('Unknown action.');
  }
}

// ---------- Stanford sign-in ----------
// When the script property AUTH_REQUIRED is "on" (admin switch), seeing the ride list and contact details
// needs a Stanford Google sign-in. Anyone can still post, edit and remove their own ride, and match emails
// go out as usual. Set the script property GOOGLE_CLIENT_ID to the OAuth web client ID first.
// Signing in trades Google's ID token for our own signed session (SESSION_DAYS long), kept in the browser.
const SESSION_DAYS = 30;
const AUTH_DOMAIN = 'stanford.edu';

function clientId_() {
  return String(PropertiesService.getScriptProperties().getProperty('GOOGLE_CLIENT_ID') || '').trim();
}

function authRequired_() {
  return String(PropertiesService.getScriptProperties().getProperty('AUTH_REQUIRED') || '').toLowerCase() === 'on' && !!clientId_();
}

function setAuthRequired_(on) {
  if (on && !clientId_()) throw new Error('Add the GOOGLE_CLIENT_ID script property first (see the setup steps).');
  PropertiesService.getScriptProperties().setProperty('AUTH_REQUIRED', on ? 'on' : 'off');
  return authRequired_();
}

function sessionSecret_() {
  const props = PropertiesService.getScriptProperties();
  let s = props.getProperty('SESSION_SECRET');
  if (!s) {
    s = Utilities.getUuid() + Utilities.getUuid();
    props.setProperty('SESSION_SECRET', s);
  }
  return s;
}

function sessionSig_(payload) {
  return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(payload, sessionSecret_())).replace(/=+$/, '');
}

/** The signed-in email for a session token, or '' if it's missing, forged or expired. */
function sessionEmail_(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 2) return '';
  let payload;
  try {
    payload = Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[0])).getDataAsString();
  } catch (err) {
    return '';
  }
  if (sessionSig_(payload) !== parts[1]) return '';
  const [email, exp] = payload.split('|');
  return Number(exp) > Date.now() / 1000 ? email : '';
}

/** Upcoming rides posted with `email`, with their edit keys (made now for imported rides that had none). */
function ridesOwnedBy_(email) {
  return readRides_()
    .filter((r) => r.type === 'rider' && isUpcoming_(r) && String(r.email || '').toLowerCase() === email)
    .map((r) => {
      if (!r.editKey) {
        r.editKey = Utilities.getUuid();
        writeRow_(r._row, r);
      }
      return { ride: publicRide_(r), editKey: r.editKey };
    });
}

/** Checks a Google ID token with Google, and returns our session if it's a verified Stanford account. */
function login_(credential) {
  const clientId = clientId_();
  if (!clientId) throw new Error('Sign-in isn\'t set up yet.');
  if (!credential || String(credential).length > 4096) throw new Error('Sign-in failed. Please try again.');
  const res = UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(credential),
    { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) throw new Error('Sign-in failed. Please try again.');
  const info = JSON.parse(res.getContentText());
  const email = String(info.email || '').toLowerCase();
  const verified = info.email_verified === true || info.email_verified === 'true';
  if (info.aud !== clientId || !verified || Number(info.exp) < Date.now() / 1000) throw new Error('Sign-in failed. Please try again.');
  if (!email.endsWith('@' + AUTH_DOMAIN)) {
    throw new Error('Please sign in with your @' + AUTH_DOMAIN + ' account. You can still post your own ride without signing in.');
  }
  const exp = Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400;
  const payload = email + '|' + exp;
  return {
    session: Utilities.base64EncodeWebSafe(payload).replace(/=+$/, '') + '.' + sessionSig_(payload),
    email, name: String(info.given_name || ''), expires: exp,
  };
}

// Every write goes through here, so this is also where the cached ride list is cleared.
function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    return fn();
  } finally {
    invalidateListCache_();
    lock.releaseLock();
  }
}

// ---------- Cached public ride list ----------
// CacheService values max out at 100 KB, so the JSON is split into chunks.
const LIST_CACHE_TTL = 300; // seconds; writes clear it immediately
const LIST_CHUNK = 40000; // characters per chunk (safe under 100 KB even for non-ASCII)

function listJson_() {
  const cache = CacheService.getScriptCache();
  const meta = cache.get('rides:meta');
  if (meta) {
    const { n, v } = JSON.parse(meta);
    const keys = Array.from({ length: n }, (_, i) => 'rides:' + v + ':' + i);
    const parts = cache.getAll(keys);
    if (keys.every((k) => parts[k] != null)) return keys.map((k) => parts[k]).join('');
  }
  const json = JSON.stringify(readRides_().filter(isUpcoming_).map(compactRide_));
  const v = Utilities.getUuid().slice(0, 8);
  const chunks = {};
  for (let i = 0; i * LIST_CHUNK < json.length; i++) chunks['rides:' + v + ':' + i] = json.slice(i * LIST_CHUNK, (i + 1) * LIST_CHUNK);
  try {
    cache.putAll(chunks, LIST_CACHE_TTL);
    cache.put('rides:meta', JSON.stringify({ n: Object.keys(chunks).length, v }), LIST_CACHE_TTL);
  } catch (err) {
    // Too big to cache (or cache unavailable): still answer, just uncached.
  }
  return json;
}

function invalidateListCache_() {
  CacheService.getScriptCache().remove('rides:meta');
}

/**
 * Public ride without empty fields, to keep the list download small. Email and phone are left out
 * (only hasEmail / hasPhone say they exist) so nobody can copy every contact from one download;
 * the "Show contact" button fetches one rider's details with the 'contact' action.
 */
function compactRide_(r) {
  const out = publicRide_(r);
  if (out.email) out.hasEmail = true;
  if (out.phone) out.hasPhone = true;
  delete out.email;
  delete out.phone;
  Object.keys(out).forEach((k) => {
    if (out[k] === '' || out[k] == null || k === 'createdAt') delete out[k];
  });
  return out;
}

// ---------- Site theme ----------
// "holiday" (string lights) or "default". Stored in Script Properties as SITE_SEASON and
// switched from the admin dashboard; every visitor gets it with the ride list.
const SEASONS = ['holiday', 'default'];

function season_() {
  const v = PropertiesService.getScriptProperties().getProperty('SITE_SEASON');
  return SEASONS.indexOf(v) >= 0 ? v : 'holiday';
}

function setSeason_(v) {
  const season = oneOf_(v, SEASONS, 'theme');
  PropertiesService.getScriptProperties().setProperty('SITE_SEASON', season);
  return season;
}

// ---------- Contact lookups ("Show contact" button) ----------
// One rider at a time, upcoming rides only. Apps Script can't see who is asking, so the brake is
// a site-wide cap per 10 minutes: far above normal use, but it slows anyone copying contacts in bulk.
const CONTACT_LIMIT = 150; // lookups per 10 minutes, for the whole site

function contactOf_(id) {
  const r = readRides_().find((x) => x.id === String(id || ''));
  if (!r || r.type !== 'rider' || !isUpcoming_(r)) throw new Error('That ride is no longer listed.');
  const cache = CacheService.getScriptCache();
  const key = 'contact:' + Math.floor(Date.now() / 600000);
  const used = Number(cache.get(key) || 0);
  if (used >= CONTACT_LIMIT) throw new Error('Lots of people are looking up contacts right now. Please try again in a few minutes.');
  cache.put(key, String(used + 1), 900);
  return { email: r.email || '', phone: r.phone || '' };
}

// ---------- Auth ----------

function requireAdmin_(password) {
  const expected = PropertiesService.getScriptProperties().getProperty('ADMIN_PASSWORD');
  if (!expected) throw new Error('ADMIN_PASSWORD is not set in Script properties.');
  if (typeof password !== 'string' || password !== expected) {
    Utilities.sleep(800); // slow down guessing
    throw new Error('Incorrect password.');
  }
}

// ---------- Sheet access ----------

function sheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) {
    sh = ss.insertSheet(SHEET_NAME);
    sh.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold');
    sh.setFrozenRows(1);
  } else if (sh.getRange(1, 1, 1, HEADERS.length).getDisplayValues()[0].join() !== HEADERS.join()) {
    sh.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold'); // added columns
  }
  return sh;
}

function readRides_() {
  const sh = sheet_();
  const last = sh.getLastRow();
  if (last < 2) return [];
  const values = sh.getRange(2, 1, last - 1, HEADERS.length).getDisplayValues();
  return values
    .filter((row) => row[0])
    .map((row, i) => {
      const r = { _row: i + 2 };
      HEADERS.forEach((h, j) => (r[h] = row[j]));
      return r;
    });
}

function writeRow_(rowNumber, ride) {
  const range = sheet_().getRange(rowNumber, 1, 1, HEADERS.length);
  range.setNumberFormat('@'); // plain text: keeps "+1 650..." and dates from being reinterpreted
  range.setValues([HEADERS.map((h) => (ride[h] == null ? '' : String(ride[h])))]);
}

function appendRide_(ride) {
  writeRow_(sheet_().getLastRow() + 1, ride);
}

function deleteById_(id) {
  const ride = readRides_().find((r) => r.id === id);
  if (!ride) return false;
  sheet_().deleteRow(ride._row);
  return true;
}

// ---------- Ride operations ----------

function addRide_(input) {
  const ride = validateRide_(input);
  ride.id = Utilities.getUuid();
  ride.createdAt = new Date().toISOString();
  ride.updatedAt = ride.createdAt;
  ride.type = 'rider';
  ride.editKey = Utilities.getUuid();
  appendRide_(ride);
  return { ride: publicRide_(ride), editKey: ride.editKey };
}

function updateRide_(id, editKey, input) {
  const existing = readRides_().find((r) => r.id === id);
  if (!existing || existing.type !== 'rider' || !editKey || existing.editKey !== editKey) {
    throw new Error('Ride not found or you do not have permission to edit it.');
  }
  Object.assign(existing, validateRide_(input), { updatedAt: new Date().toISOString() });
  writeRow_(existing._row, existing);
  return { ride: publicRide_(existing) };
}

function removeOwnRide_(id, editKey) {
  const ride = readRides_().find((r) => r.id === id);
  if (!ride || !editKey || ride.editKey !== editKey) throw new Error('Ride not found.');
  sheet_().deleteRow(ride._row);
  return { removed: true };
}

/** The editable fields of a shuttle, validated (shared by add and edit). */
function shuttleFields_(input) {
  const s = input || {};
  return {
    direction: oneOf_(s.direction, DIRECTIONS, 'direction'),
    date: validDate_(s.date),
    time: validTime_(s.time),
    airport: oneOf_(s.airport, AIRPORTS, 'airport'),
    airline: '',
    location: oneOf_(s.location, LOCATIONS, 'location'),
    locationOther: s.location === 'Other' ? text_(s.locationOther, 80, true, 'location') : '',
    firstName: '$5 Shuttle',
    email: '',
    phone: '',
    notes: text_(s.notes, 300, false),
    orderUrl: validUrl_(s.orderUrl),
  };
}

function addShuttle_(input) {
  const shuttle = shuttleFields_(input);
  shuttle.id = Utilities.getUuid();
  shuttle.createdAt = new Date().toISOString();
  shuttle.updatedAt = shuttle.createdAt;
  shuttle.type = 'shuttle';
  shuttle.editKey = '';
  shuttle.notify = 'pending'; // not yet announced to matching riders (older shuttles stay blank)
  appendRide_(shuttle);
  return { ride: publicRide_(shuttle) };
}

/** Admin edit: replaces a shuttle's details; keeps its id, ticket status and announcement state. */
function updateShuttle_(id, input) {
  const shuttle = readRides_().find((r) => r.id === id);
  if (!shuttle || shuttle.type !== 'shuttle') throw new Error('Shuttle not found.');
  Object.assign(shuttle, shuttleFields_(input), { updatedAt: new Date().toISOString() });
  if (input && input.status != null) shuttle.status = oneOf_(input.status, SHUTTLE_STATUSES, 'status');
  writeRow_(shuttle._row, shuttle);
  return { ride: publicRide_(shuttle) };
}

function setShuttleStatus_(id, status) {
  const shuttle = readRides_().find((r) => r.id === id);
  if (!shuttle || shuttle.type !== 'shuttle') throw new Error('Shuttle not found.');
  shuttle.status = oneOf_(status == null ? '' : status, SHUTTLE_STATUSES, 'status');
  shuttle.updatedAt = new Date().toISOString();
  writeRow_(shuttle._row, shuttle);
  return { ride: publicRide_(shuttle) };
}

// ---------- WhatsApp import (admin) ----------
// Rides the admin copied out of a WhatsApp group chat. They have no edit key (only the admin can
// delete them), never get match emails themselves (no email), and are marked source = 'whatsapp'.
const MAX_IMPORT = 60;

function importRides_(list) {
  if (!Array.isArray(list) || !list.length) throw new Error('No rides to import.');
  if (list.length > MAX_IMPORT) throw new Error('Import at most ' + MAX_IMPORT + ' rides at a time.');
  const existing = readRides_().filter((r) => r.type === 'rider');
  const key = (r) => [r.direction, r.date, r.time, r.airport, phoneKey_(r.phone) || String(r.firstName).toLowerCase()].join('|');
  const seen = new Set(existing.map(key));
  const added = [];
  const skipped = [];
  list.forEach((input, i) => {
    try {
      const ride = validateRide_(Object.assign({}, input, { email: '', notify: false }), { airlineOptional: true });
      if (seen.has(key(ride))) { skipped.push({ i, reason: 'Already listed' }); return; }
      seen.add(key(ride));
      ride.id = Utilities.getUuid();
      ride.createdAt = new Date().toISOString();
      ride.updatedAt = ride.createdAt;
      ride.type = 'rider';
      ride.editKey = '';
      ride.source = 'whatsapp';
      appendRide_(ride);
      added.push(publicRide_(ride));
    } catch (err) {
      skipped.push({ i, reason: String((err && err.message) || err) });
    }
  });
  return { added, skipped };
}

/** Last 10 digits of a phone number, for spotting the same person twice. */
function phoneKey_(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  return d.length >= 7 ? d.slice(-10) : '';
}

/** True for US/Canada numbers (+1, or 10 digits with no country code). Others get WhatsApp links. */
function isUsPhone_(phone) {
  const p = String(phone || '').trim();
  const d = p.replace(/\D/g, '');
  if (p.charAt(0) === '+') return d.charAt(0) === '1';
  return d.length === 10 || (d.length === 11 && d.charAt(0) === '1');
}

function validateRide_(input, opts) {
  const r = input || {};
  const email = text_(r.email, 120, false).toLowerCase();
  const phone = text_(r.phone, 30, false);
  if (!email && !phone) throw new Error('Please add an email or phone number.');
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Email looks invalid.');
  if (phone && !/^[0-9+().\-\s]{7,30}$/.test(phone)) throw new Error('Phone number looks invalid.');
  const location = oneOf_(r.location, LOCATIONS, 'location');
  const direction = oneOf_(r.direction, DIRECTIONS, 'direction');
  return {
    direction,
    date: validDate_(r.date),
    time: validTime_(r.time),
    airport: oneOf_(r.airport, AIRPORTS, 'airport'),
    airline: text_(r.airline, 60, !(opts && opts.airlineOptional), 'airline'),
    location,
    locationOther: location === 'Other' ? text_(r.locationOther, 80, true, 'location') : '',
    firstName: text_(r.firstName, 40, true, 'first name'),
    email,
    phone,
    notes: '',
    orderUrl: '',
    matchBefore: offset_(r.matchBefore, DEFAULT_WINDOW[direction].before),
    matchAfter: offset_(r.matchAfter, DEFAULT_WINDOW[direction].after),
    notify: email && r.notify !== false && r.notify !== '0' ? '1' : '0',
  };
}

function defaultWindow_(r) {
  return DEFAULT_WINDOW[r.direction] || DEFAULT_WINDOW.to;
}

function offset_(v, fallback) {
  // Blank (rides posted before windows existed) or invalid -> the default.
  if (v === '' || v == null || MATCH_OFFSETS.indexOf(Number(v)) === -1) return String(fallback);
  return String(Number(v));
}

function oneOf_(v, list, label) {
  if (list.indexOf(v) === -1) throw new Error('Please choose a valid ' + label + '.');
  return v;
}

function validUrl_(v) {
  const s = String(v == null ? '' : v).trim();
  if (!/^https:\/\/[^\s"<>]{3,500}$/.test(s)) throw new Error('Please enter the order form link (https://...).');
  return s;
}

function validDate_(v) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v || '')) throw new Error('Please enter a valid date.');
  const [y, m, d] = v.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) throw new Error('Please enter a valid date.');
  return v;
}

function validTime_(v) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(v || '')) throw new Error('Please enter a valid time.');
  return v;
}

function text_(v, max, required, label) {
  const s = String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
  if (required && !s) throw new Error('Please enter your ' + label + '.');
  return s;
}

function publicRide_(r) {
  return {
    id: r.id, type: r.type, direction: r.direction, date: r.date, time: r.time, airport: r.airport,
    airline: r.airline, location: r.location, locationOther: r.locationOther, firstName: r.firstName,
    email: r.email, phone: r.phone, notes: r.notes, orderUrl: r.orderUrl, createdAt: r.createdAt,
    // Public so each browser can check that two riders' flexible times overlap. Shuttles have none.
    matchBefore: r.type === 'rider' ? Number(offset_(r.matchBefore, defaultWindow_(r).before)) : null,
    matchAfter: r.type === 'rider' ? Number(offset_(r.matchAfter, defaultWindow_(r).after)) : null,
    status: r.type === 'shuttle' && SHUTTLE_STATUSES.indexOf(r.status) > 0 ? r.status : '',
    notify: r.type === 'rider' ? r.notify !== '0' : null, // rides posted before the checkbox existed: yes
    source: r.source || '', // 'whatsapp' for rides the admin imported from the group chat
  };
}

// ---------- Match emails (sent through Gmail) ----------
// Sent with MailApp from the Google account that deployed this script (so Google authenticates them),
// named SENDER_NAME, with replies going to SENDER_EMAIL. Set the script property MATCH_EMAILS to "off" to pause.
const SITE_URL = 'https://cardinalcarpool.github.io/';
const HEADER_IMG = SITE_URL + 'img/email-header.png'; // drawn art for the email header, hosted with the site
const TEXT_PAGE_VERSION = '3'; // text.html version in email Text links (forces phones past old cached copies)
const SENDER_NAME = 'Cardinal Carpool';
const SENDER_EMAIL = 'sdesai05@stanford.edu'; // reply-to address, and where test emails go
const QUOTA_RESERVE = 3; // keep a few of the account's daily emails (~100 personal / 1,500 Workspace) in reserve
const MAX_EMAILS_PER_POST = 12; // the new rider plus at most 11 people they matched

function windowOf_(r) {
  if (r.type === 'shuttle') return { before: 0, after: 0 };
  const d = defaultWindow_(r);
  return { before: Number(offset_(r.matchBefore, d.before)), after: Number(offset_(r.matchAfter, d.after)) };
}

/** Times (minutes) both rides could leave, or null. Mirrors overlapOf in js/api.js. */
function overlap_(a, b) {
  if (a.id === b.id || a.direction !== b.direction || a.airport !== b.airport) return null;
  if (a.status === 'soldout' || b.status === 'soldout') return null;
  const wa = windowOf_(a);
  const wb = windowOf_(b);
  const start = Math.max(minutes_(a) - wa.before, minutes_(b) - wb.before);
  const end = Math.min(minutes_(a) + wa.after, minutes_(b) + wb.after);
  return start <= end ? { start, end } : null;
}

function wantsEmail_(r, unsub) {
  // Blank = posted before the checkbox existed; those riders count as opted in.
  return r.type === 'rider' && r.notify !== '0' && !!r.email && !unsub[r.email.toLowerCase()];
}

/** Upcoming rides (other people, or shuttles) whose times overlap `me`, closest first. */
function matchesOf_(me, all) {
  const myEmail = (me.email || '').toLowerCase();
  return all
    .filter((o) => isUpcoming_(o) && (o.type === 'shuttle' || (o.email || '').toLowerCase() !== myEmail))
    .map((o) => ({ ride: o, overlap: overlap_(me, o) }))
    .filter((m) => m.overlap)
    .sort((a, b) => Math.abs(minutes_(a.ride) - minutes_(me)) - Math.abs(minutes_(b.ride) - minutes_(me)));
}

/**
 * One-time catch-up: every upcoming rider who wants emails and already has a match gets one email
 * listing their matches. Run previewCatchUpEmails() first to see the count, then sendCatchUpEmails().
 * Safe to re-run after hitting the daily cap: riders already emailed are skipped.
 */
function previewCatchUpEmails() {
  const plan = catchUpPlan_();
  Logger.log(plan.length + ' riders would get a catch-up email (Gmail emails left today: ' +
    MailApp.getRemainingDailyQuota() + '). Nothing was sent.');
  plan.slice(0, 20).forEach((p) => Logger.log('  ' + p.me.firstName + ' | ' + p.me.date + ' ' + p.me.time + ' ' +
    p.me.airport + ' | ' + p.matches.length + ' match' + (p.matches.length === 1 ? '' : 'es')));
}

function sendCatchUpEmails() {
  const props = PropertiesService.getScriptProperties();
  const done = JSON.parse(props.getProperty('CATCHUP_DONE') || '{}');
  const plan = catchUpPlan_().filter((p) => !done[p.me.id]);
  let sent = 0;
  for (const p of plan) {
    if (!sendEmail_(matchEmailCatchUp_(p.me, p.matches))) break; // daily quota or a send error: stop, re-run later
    done[p.me.id] = 1;
    sent++;
  }
  props.setProperty('CATCHUP_DONE', JSON.stringify(done));
  Logger.log('Sent ' + sent + ' catch-up emails. ' + (plan.length - sent) + ' left' +
    (plan.length - sent ? ' (daily cap or an error; run again tomorrow to finish).' : '.'));
}

/**
 * Sends you (SENDER_EMAIL) the catch-up email exactly as the first real rider would get it, with a
 * [TEST] subject. Nobody else is emailed and nobody is marked as done.
 */
function sendTestCatchUpEmail() {
  const plan = catchUpPlan_();
  if (!plan.length) return Logger.log('No riders currently have a match, so there is no catch-up email to preview.');
  const p = plan.find((x) => x.matches.some((m) => m.ride.type === 'shuttle') && x.matches.some((m) => m.ride.type === 'rider')) || plan[0];
  const msg = matchEmailCatchUp_(p.me, p.matches);
  msg.subject = '[TEST] ' + msg.subject;
  msg.to = { email: SENDER_EMAIL, firstName: p.me.firstName };
  Logger.log(sendEmail_(msg)
    ? 'Sent a test catch-up email to ' + SENDER_EMAIL + ' (written as if to ' + p.me.firstName + '). ' + plan.length + ' riders would get one.'
    : 'Test email was not sent; see the error above.');
}

/**
 * Sends you (SENDER_EMAIL) the everyday match emails, built from a real current match, with [TEST] subjects:
 *   1. what someone gets right after posting a ride that has matches,
 *   2. what an earlier rider gets when that new ride matches theirs,
 *   3. what a rider gets when a new SSS shuttle fits their trip (if any shuttle fits someone).
 * Nobody else is emailed.
 */
function sendTestMatchEmail() {
  const all = readRides_();
  const riders = all.filter((r) => r.type === 'rider' && isUpcoming_(r));
  const sendTest = (msg, firstName) => {
    msg.subject = '[TEST] ' + msg.subject;
    msg.to = { email: SENDER_EMAIL, firstName };
    return sendEmail_(msg);
  };
  let pair = null;
  for (const me of riders) {
    const m = matchesOf_(me, all).find((x) => x.ride.type === 'rider');
    if (m) { pair = { me, matches: matchesOf_(me, all), other: m }; break; }
  }
  if (!pair) return Logger.log('No two upcoming riders currently match, so there is no match email to preview.');
  const sent = [];
  if (sendTest(matchEmailForPoster_(pair.me, pair.matches), pair.me.firstName)) sent.push('"just posted" email');
  if (sendTest(matchEmailForExisting_(pair.other.ride, pair.me, pair.other.overlap), pair.other.ride.firstName)) {
    sent.push('"someone new matches you" email');
  }
  const shuttles = all.filter((r) => r.type === 'shuttle' && isUpcoming_(r));
  for (const me of riders) {
    const fits = shuttles.filter((s) => overlap_(me, s));
    if (fits.length) {
      if (sendTest(matchEmailShuttle_(me, fits), me.firstName)) sent.push('"new shuttle" email');
      break;
    }
  }
  Logger.log('Sent ' + sent.length + ' test email(s) to ' + SENDER_EMAIL + ': ' + sent.join(', ') + '.');
}

function catchUpPlan_() {
  const all = readRides_();
  const unsub = unsubscribedSet_();
  return all
    .filter((r) => isUpcoming_(r) && wantsEmail_(r, unsub))
    .map((me) => ({ me, matches: matchesOf_(me, all) }))
    .filter((p) => p.matches.length)
    .sort((a, b) => minutes_(a.me) - minutes_(b.me)); // soonest trips first
}

/** Called right after a ride is posted: emails the poster about their matches and each match about the poster. */
function notifyMatches_(ride) {
  try {
    const props = PropertiesService.getScriptProperties();
    if (String(props.getProperty('MATCH_EMAILS') || '').toLowerCase() === 'off') return;
    const all = readRides_();
    const me = all.find((r) => r.id === ride.id);
    if (!me) return;
    const unsub = unsubscribedSet_();
    const matches = matchesOf_(me, all);
    if (!matches.length) return;

    // Riders who already got a match with another rider are on the daily digest: queue, don't email now.
    const matched = matchedSet_();
    // ...unless the next digest wouldn't reach them at least DIGEST_LEAD_MINUTES before their trip.
    const onDigest = (r) => !!matched[r.email.toLowerCase()] && !tooLateForDigest_(r);
    const outbox = []; // [message, email to mark as matched or '']
    const queue = [];
    // A shuttle alone doesn't trigger an email at posting (new shuttles are announced separately, right away);
    // it's included in the rider's first carpool-match email instead.
    if (wantsEmail_(me, unsub)) {
      if (onDigest(me)) matches.forEach((m) => queue.push([me.email, me.id, m.ride.id]));
      else if (matches.some((m) => m.ride.type === 'rider')) outbox.push([matchEmailForPoster_(me, matches), me.email]);
    }
    const shuttlesFor = (r) => matchesOf_(r, all).filter((m) => m.ride.type === 'shuttle').map((m) => m.ride);
    matches
      .filter((m) => m.ride.type === 'rider' && wantsEmail_(m.ride, unsub))
      .forEach((m) => {
        if (onDigest(m.ride)) queue.push([m.ride.email, m.ride.id, me.id]);
        else {
          // First carpool match: also list shuttles that fit. A last-minute match for someone on the digest: just the match.
          const first = !matched[m.ride.email.toLowerCase()];
          outbox.push([matchEmailForExisting_(m.ride, me, m.overlap, first ? shuttlesFor(m.ride) : []), m.ride.email]);
        }
      });
    const nowMatched = [];
    outbox.slice(0, MAX_EMAILS_PER_POST).forEach(([msg, mark]) => {
      if (sendEmail_(msg) && mark) nowMatched.push(mark);
    });
    markMatched_(nowMatched);
    queueDigest_(queue);
  } catch (err) {
    console.error('notifyMatches_ failed: ' + err); // never block posting a ride
  }
}

// ---------- Daily digest ----------
// Posting a ride that only lines up with a shuttle sends nothing. A rider's first email comes with their
// first match with another rider (and lists any shuttles that fit too). After that, new matches for that
// email address are queued and sent together once a day by sendDailyDigest() (a daily trigger it sets up
// on first use), except matches for trips the next digest wouldn't reach at least 6 hours ahead of,
// which are emailed right away. New-shuttle announcements (announceNewShuttles) still go out right away to everyone.
const MATCHED_SHEET = 'Matched'; // emails that have had their first rider match (and so get the digest)
const DIGEST_SHEET = 'Digest queue'; // email | their ride id | matching ride id | queued at
const DIGEST_HOUR = 9; // Pacific time
const MAX_DIGEST_LINES = 15;
const DIGEST_LEAD_MINUTES = 6 * 60; // a match is emailed right away if the next digest is later than 6 hours before the trip

/** Pacific wall-clock minutes of the next digest run (today at DIGEST_HOUR, or tomorrow if that's passed). */
function nextDigestMinutes_() {
  const now = nowMinutes_(); // wall-clock minutes, so whole days are multiples of 1440
  const at = now - (now % 1440) + DIGEST_HOUR * 60;
  return at > now ? at : at + 1440;
}

function tooLateForDigest_(ride) {
  return nextDigestMinutes_() > minutes_(ride) - DIGEST_LEAD_MINUTES;
}

function tab_(name, headers) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

function matchedSet_() {
  const sh = tab_(MATCHED_SHEET, ['email', 'firstMatchAt']);
  const set = {};
  if (sh.getLastRow() > 1) {
    sh.getRange(2, 1, sh.getLastRow() - 1, 1).getDisplayValues()
      .forEach((row) => { const e = String(row[0]).trim().toLowerCase(); if (e) set[e] = true; });
  }
  return set;
}

function markMatched_(emails) {
  if (!emails.length) return;
  const have = matchedSet_();
  const at = new Date().toISOString();
  const rows = [];
  emails.map((e) => String(e).trim().toLowerCase()).forEach((e) => {
    if (e && !have[e]) { have[e] = true; rows.push([e, at]); }
  });
  if (rows.length) {
    const sh = tab_(MATCHED_SHEET, ['email', 'firstMatchAt']);
    sh.getRange(sh.getLastRow() + 1, 1, rows.length, 2).setValues(rows);
  }
}

/** items: [email, myRideId, otherRideId] */
function queueDigest_(items) {
  if (!items.length) return;
  const at = new Date().toISOString();
  const sh = tab_(DIGEST_SHEET, ['email', 'rideId', 'matchId', 'queuedAt']);
  sh.getRange(sh.getLastRow() + 1, 1, items.length, 4)
    .setValues(items.map((i) => [String(i[0]).trim().toLowerCase(), i[1], i[2], at]));
  ensureDigestTrigger_();
}

function ensureDigestTrigger_() {
  try {
    if (ScriptApp.getProjectTriggers().some((t) => t.getHandlerFunction() === 'sendDailyDigest')) return;
    ScriptApp.newTrigger('sendDailyDigest').timeBased().everyDays(1).atHour(DIGEST_HOUR).inTimezone(TZ).create();
  } catch (err) {
    console.error('Could not schedule the daily digest: ' + err + ' (run sendDailyDigest() by hand)');
  }
}

/** Queued matches still worth sending, grouped by email: { email: [{ me, match: {ride, overlap} }] }. */
function digestPlan_(rows) {
  const all = readRides_();
  const byId = {};
  all.forEach((r) => (byId[r.id] = r));
  const unsub = unsubscribedSet_();
  const plan = {};
  const seen = {};
  rows.forEach(([email, rideId, matchId]) => {
    const key = email + '|' + rideId + '|' + matchId;
    if (seen[key]) return;
    seen[key] = true;
    const me = byId[rideId];
    const other = byId[matchId];
    // Skip anything removed, past, no longer overlapping, sold out, or no longer wanting email.
    if (!me || !other || !isUpcoming_(me) || !isUpcoming_(other) || !wantsEmail_(me, unsub)) return;
    if (me.email.toLowerCase() !== email) return;
    const overlap = overlap_(me, other);
    if (!overlap) return;
    (plan[email] = plan[email] || []).push({ me, match: { ride: other, overlap } });
  });
  return plan;
}

function matchEmailDigest_(items) {
  // Group by the reader's trip, soonest trip first, closest match first.
  const trips = {};
  items.forEach((it) => (trips[it.me.id] = trips[it.me.id] || { me: it.me, matches: [] }).matches.push(it.match));
  const list = Object.keys(trips).map((k) => trips[k]).sort((a, b) => minutes_(a.me) - minutes_(b.me));
  const lines = [];
  list.forEach((t) => {
    t.matches.sort((a, b) => Math.abs(minutes_(a.ride) - minutes_(t.me)) - Math.abs(minutes_(b.ride) - minutes_(t.me)));
    lines.push({ text: 'Your trip ' + tripPhrase_(t.me) + ' at ' + rideTime_(t.me) + ' on ' + niceDate_(t.me) + ':', contacts: [] });
    t.matches.forEach((m) => lines.push(m.ride.type === 'shuttle' ? shuttleLine_(m.ride) : {
      text: m.ride.firstName + ' at ' + rideTime_(m.ride) + ' (works for both: ' + rangeText_(m.overlap) + ')',
      contacts: contactsOf_(m.ride, t.me, m.overlap),
    }));
  });
  const n = items.length;
  const me = list[0].me;
  const shown = lines.slice(0, MAX_DIGEST_LINES);
  if (lines.length > shown.length) shown.push({ text: 'More matches are on ' + SITE_URL, contacts: [] });
  return {
    to: me,
    subject: n + ' new carpool match' + (n === 1 ? '' : 'es') + ' for your trip' + (list.length === 1 ? '' : 's'),
    intro: 'Hi ' + me.firstName + '! Here\'s your daily roundup: ' + (n === 1 ? 'a new ride lines up' : n + ' new rides line up') +
      ' with your times since yesterday.',
    lines: shown,
  };
}

/** Runs daily (trigger): one email per rider listing the matches queued since the last digest. */
function sendDailyDigest() {
  const props = PropertiesService.getScriptProperties();
  const sh = tab_(DIGEST_SHEET, ['email', 'rideId', 'matchId', 'queuedAt']);
  // Take the queue under the lock so posts happening right now aren't lost.
  const rows = withLock_(() => {
    const n = sh.getLastRow() - 1;
    if (n < 1) return [];
    const vals = sh.getRange(2, 1, n, 4).getDisplayValues();
    sh.deleteRows(2, n);
    return vals;
  });
  if (!rows.length) return;
  if (String(props.getProperty('MATCH_EMAILS') || '').toLowerCase() === 'off') return; // paused: drop, don't send late
  const plan = digestPlan_(rows.map((r) => [String(r[0]).trim().toLowerCase(), r[1], r[2]]));
  const leftover = [];
  let sent = 0;
  Object.keys(plan).forEach((email) => {
    if (sendEmail_(matchEmailDigest_(plan[email]))) sent++;
    else plan[email].forEach((it) => leftover.push([email, it.me.id, it.match.ride.id])); // quota: try tomorrow
  });
  if (leftover.length) queueDigest_(leftover);
  Logger.log('Sent ' + sent + ' digest email(s).' + (leftover.length ? ' ' + leftover.length + ' match(es) kept for tomorrow.' : ''));
}

/** Sends you (SENDER_EMAIL) the next digest as the first queued rider would get it, with a [TEST] subject. Queue untouched. */
function sendTestDigestEmail() {
  const sh = tab_(DIGEST_SHEET, ['email', 'rideId', 'matchId', 'queuedAt']);
  const n = sh.getLastRow() - 1;
  const plan = n > 0 ? digestPlan_(sh.getRange(2, 1, n, 3).getDisplayValues().map((r) => [String(r[0]).trim().toLowerCase(), r[1], r[2]])) : {};
  const emails = Object.keys(plan);
  if (!emails.length) return Logger.log('Nothing is queued for the digest right now.');
  const msg = matchEmailDigest_(plan[emails[0]]);
  msg.subject = '[TEST] ' + msg.subject;
  msg.to = { email: SENDER_EMAIL, firstName: msg.to.firstName };
  Logger.log(sendEmail_(msg) ? 'Sent a test digest to ' + SENDER_EMAIL + '. ' + emails.length + ' rider(s) have a digest queued.'
    : 'Test digest was not sent; see the error above.');
}

// ---------- Return-ride reminder (run by hand from the editor) ----------
// Emails everyone who posted a departure in the past month (or whose departure was in the past month)
// but hasn't posted a return trip, thanking them and asking them to post their return.
//   1. previewReturnReminders()   - logs who would get it; sends nothing
//   2. sendTestReturnReminder()   - sends you (SENDER_EMAIL) the email with a [TEST] subject
//   3. sendReturnReminders()      - sends it. Safe to re-run (e.g. after the daily cap): nobody gets it twice.
const REMINDER_SHEET = 'Return reminders'; // email | sentAt
const REMINDER_DAYS = 30;

function returnReminderPlan_() {
  const all = readRides_().filter((r) => r.type === 'rider' && r.email);
  const unsub = unsubscribedSet_();
  const hasReturn = {};
  all.filter((r) => r.direction === 'from').forEach((r) => (hasReturn[r.email.toLowerCase()] = true));
  const since = nowMinutes_() - REMINDER_DAYS * 1440;
  const sinceIso = new Date(Date.now() - REMINDER_DAYS * 86400000).toISOString();
  const byEmail = {};
  all.filter((r) => r.direction === 'to' && (String(r.createdAt) >= sinceIso || minutes_(r) >= since))
    .forEach((r) => {
      const e = r.email.toLowerCase();
      if (hasReturn[e] || unsub[e]) return;
      if (!byEmail[e] || minutes_(r) > minutes_(byEmail[e])) byEmail[e] = r; // their latest departure
    });
  return Object.keys(byEmail).map((e) => byEmail[e]).sort((a, b) => minutes_(a) - minutes_(b));
}

function remindedSet_() {
  const sh = tab_(REMINDER_SHEET, ['email', 'sentAt']);
  const set = {};
  if (sh.getLastRow() > 1) {
    sh.getRange(2, 1, sh.getLastRow() - 1, 1).getDisplayValues()
      .forEach((row) => { const e = String(row[0]).trim().toLowerCase(); if (e) set[e] = true; });
  }
  return set;
}

/** Site link that opens the form filled in for their return: same name, contact, airport and dorm. */
function returnLink_(r) {
  const enc = encodeURIComponent;
  // After "#" so the details never reach a server; the site clears them from the address bar.
  return SITE_URL + '#return&name=' + enc(r.firstName || '') + '&email=' + enc(r.email || '') + '&phone=' + enc(r.phone || '') +
    '&airport=' + enc(r.airport || '') + '&loc=' + enc(r.location || '') + (r.locationOther ? '&locOther=' + enc(r.locationOther) : '');
}

function returnReminderEmail_(r) {
  const link = returnLink_(r);
  return {
    to: r,
    subject: 'Thanks for using Cardinal Carpool! Post your return ride',
    intro: 'Hi ' + r.firstName + '! Thanks for using Cardinal Carpool for your trip ' + tripPhrase_(r) + ' on ' + niceDate_(r) +
      (minutes_(r) < nowMinutes_() ? '. We hope it made getting to the airport easier.' : '. We hope it makes getting to the airport easier.'),
    lines: [
      { text: 'Heading back to Stanford after break? Post your return trip and we\'ll email you when someone ' +
          'landing around the same time can split a ride back to campus. It takes a minute:',
        contacts: [{ label: 'Post your return ride', text: link, href: link, button: 'Post my return ride' }] },
    ],
    outro: 'Thanks again, and safe travels!',
    footer: 'You got this because you posted a ride on Cardinal Carpool.',
  };
}

function previewReturnReminders() {
  const done = remindedSet_();
  const plan = returnReminderPlan_();
  const todo = plan.filter((r) => !done[r.email.toLowerCase()]);
  Logger.log(todo.length + ' riders would get the return reminder (' + (plan.length - todo.length) + ' already sent; Gmail emails left today: ' +
    MailApp.getRemainingDailyQuota() + '). Nothing was sent.');
  todo.slice(0, 30).forEach((r) => Logger.log('  ' + r.firstName + ' | departs ' + r.date + ' ' + r.time + ' ' + r.airport));
}

function sendTestReturnReminder() {
  const plan = returnReminderPlan_();
  // Nobody qualifies yet? Send a sample written to a made-up rider so you can still see it.
  const day = Utilities.formatDate(new Date(Date.now() + 7 * 86400000), TZ, 'yyyy-MM-dd');
  const r = plan[0] || { firstName: 'Sample', email: SENDER_EMAIL, direction: 'to', airport: 'SFO', date: day, time: '10:00' };
  const msg = returnReminderEmail_(r);
  msg.subject = '[TEST] ' + msg.subject;
  msg.to = { email: SENDER_EMAIL, firstName: r.firstName };
  Logger.log(sendEmail_(msg) ? 'Sent a test return reminder to ' + SENDER_EMAIL + ' (written as if to ' + r.firstName + '). ' +
    plan.length + ' riders would get one.' : 'Test email was not sent; see the error above.');
}

function sendReturnReminders() {
  const done = remindedSet_();
  const todo = returnReminderPlan_().filter((r) => !done[r.email.toLowerCase()]);
  const sh = tab_(REMINDER_SHEET, ['email', 'sentAt']);
  let sent = 0;
  for (const r of todo) {
    if (!sendEmail_(returnReminderEmail_(r))) break; // daily cap or an error: stop, re-run later
    sh.appendRow([r.email.toLowerCase(), new Date().toISOString()]);
    sent++;
  }
  Logger.log('Sent ' + sent + ' return reminders. ' + (todo.length - sent) + ' left' +
    (todo.length - sent ? ' (daily cap or an error; run again tomorrow to finish).' : '.'));
}

function tripPhrase_(r) {
  return r.direction === 'to' ? 'leaving Stanford for ' + r.airport : 'returning from ' + r.airport + ' to Stanford';
}

function niceDate_(r) {
  const [y, m, d] = r.date.split('-').map(Number);
  return Utilities.formatDate(new Date(Date.UTC(y, m - 1, d, 12)), 'UTC', 'EEE M/d');
}

function niceTime_(mins) {
  const t = ((mins % 1440) + 1440) % 1440;
  const h = Math.floor(t / 60);
  const m = t % 60;
  return ((h + 11) % 12 + 1) + ':' + String(m).padStart(2, '0') + (h < 12 ? ' AM' : ' PM');
}

function rangeText_(o) {
  return o.start === o.end ? niceTime_(o.start) : niceTime_(o.start) + '\u2013' + niceTime_(o.end);
}

function rideTime_(r) {
  return niceTime_(minutes_(r));
}

/** How to reach a matched ride: email / phone for riders, the order form for shuttles. */
/**
 * The prewritten hello, same as the website's Email/Text buttons: `from` (the email's reader) writing to `to`.
 * Proposes the midpoint of the two times, rounded to 5 minutes and kept inside the time that works for both.
 */
function contactMessage_(from, to, overlap) {
  const leaving = to.direction === 'to' ? 'leaving Stanford' : 'leaving ' + to.airport;
  const mid = Math.round((minutes_(from) + minutes_(to)) / 2 / 5) * 5;
  const meet = Math.min(overlap.end, Math.max(overlap.start, mid));
  return 'Hi ' + to.firstName + '! Saw you\'re ' + leaving + ' at ' + rideTime_(to) + ' on ' + niceDate_(to) + '. ' +
    'I\'m leaving at ' + rideTime_(from) + (from.date === to.date ? '' : ' on ' + niceDate_(from)) + '. ' +
    'Are you interested in carpooling at ' + niceTime_(meet) + '? - ' + from.firstName + ' (via Cardinal Carpool)';
}

/**
 * Buttons for reaching ride `r`. With `from` + `overlap` (the email's reader and the time that works for both),
 * the email and text open with the prewritten hello.
 */
function contactsOf_(r, from, overlap) {
  // label/text: plain-text email part; button: what the HTML button says.
  if (r.type === 'shuttle') {
    return r.orderUrl ? [{ label: 'Buy a ticket', text: r.orderUrl, href: r.orderUrl, button: 'Buy a ticket' }] : [];
  }
  const msg = from && overlap ? contactMessage_(from, r, overlap) : '';
  const where = r.direction === 'to' ? r.airport : 'Stanford';
  const out = [];
  if (r.email) {
    out.push({ label: 'Email', text: r.email, button: 'Email ' + r.firstName,
      href: 'mailto:' + r.email + (msg ? '?subject=' + encodeURIComponent('Carpool to ' + where + '?') +
        '&body=' + encodeURIComponent(msg) : '') });
  }
  if (r.phone && !isUsPhone_(r.phone)) {
    // International numbers: WhatsApp instead of a text message.
    const wa = String(r.phone).replace(/\D/g, '');
    out.push({ label: 'WhatsApp', text: r.phone, button: 'WhatsApp ' + r.firstName,
      href: 'https://wa.me/' + wa + (msg ? '?text=' + encodeURIComponent(msg) : '') });
  } else if (r.phone) {
    // Mail apps block sms: links, so the button opens a small page on the site that opens Messages.
    // The number and message sit after "#" so they never reach a server.
    const digits = String(r.phone).replace(/[^0-9+]/g, '');
    out.push({ label: 'Text', text: r.phone, button: 'Text ' + r.firstName,
      // ?v= makes phones load the current page instead of an older cached copy; bump it when text.html changes.
      href: SITE_URL + 'text.html?v=' + TEXT_PAGE_VERSION + '#n=' + encodeURIComponent(digits) + '&name=' + encodeURIComponent(r.firstName) +
        '&trip=' + encodeURIComponent(tripPhrase_(r) + ' at ' + rideTime_(r) + ' on ' + niceDate_(r)) +
        (msg ? '&msg=' + encodeURIComponent(msg) : '') });
  }
  return out;
}

function matchEmailForPoster_(me, matches) {
  const lines = matches.slice(0, 10).map((m) => (m.ride.type === 'shuttle' ? shuttleLine_(m.ride) : {
    text: m.ride.firstName + ' at ' + rideTime_(m.ride) + ' (works for both: ' + rangeText_(m.overlap) + ')',
    contacts: contactsOf_(m.ride, me, m.overlap),
  }));
  const n = matches.length;
  return {
    to: me,
    subject: n + ' carpool match' + (n === 1 ? '' : 'es') + ' for your ' + me.airport + ' trip on ' + niceDate_(me),
    intro: 'Good news, ' + me.firstName + '! You just posted that you\'re ' + tripPhrase_(me) + ' at ' + rideTime_(me) +
      ' on ' + niceDate_(me) + '. ' + (n === 1 ? 'This ride lines up' : 'These rides line up') + ' with your times:',
    lines,
  };
}

function shuttleLine_(s) {
  return {
    text: 'SSS $5 airport shuttle at ' + rideTime_(s) + (s.status === 'low' ? ' (few seats left!)' : ''),
    contacts: contactsOf_(s),
  };
}

function matchEmailShuttle_(me, shuttles) {
  const n = shuttles.length;
  return {
    to: me,
    subject: (n === 1 ? 'A $5 SSS shuttle matches' : n + ' $5 SSS shuttles match') + ' your ' + me.airport + ' trip on ' + niceDate_(me),
    intro: 'Hi ' + me.firstName + '! SSS just added ' + (n === 1 ? 'a $5 airport shuttle that fits' : n + ' $5 airport shuttles that fit') +
      ' your trip (' + tripPhrase_(me) + ' at ' + rideTime_(me) + ' on ' + niceDate_(me) + '). Seats are limited, so grab a ticket:',
    lines: shuttles.map(shuttleLine_),
  };
}

// ---------- New-shuttle announcements ----------
// Adding a shuttle schedules announceNewShuttles() ~3 minutes out, so adding several in a row sends each
// rider one email listing all the new shuttles that fit their trip.
const ANNOUNCE_DELAY_MS = 3 * 60 * 1000;

function scheduleShuttleAnnouncement_() {
  try {
    ScriptApp.getProjectTriggers()
      .filter((t) => t.getHandlerFunction() === 'announceNewShuttles')
      .forEach((t) => ScriptApp.deleteTrigger(t));
    ScriptApp.newTrigger('announceNewShuttles').timeBased().after(ANNOUNCE_DELAY_MS).create();
  } catch (err) {
    console.error('Could not schedule shuttle announcement: ' + err + ' (run announceNewShuttles() by hand)');
  }
}

/** Emails each opted-in upcoming rider about new (not yet announced) shuttles that fit their trip. */
function announceNewShuttles() {
  ScriptApp.getProjectTriggers()
    .filter((t) => t.getHandlerFunction() === 'announceNewShuttles')
    .forEach((t) => ScriptApp.deleteTrigger(t));
  const props = PropertiesService.getScriptProperties();
  const all = readRides_();
  const fresh = all.filter((r) => r.type === 'shuttle' && r.notify === 'pending');
  if (!fresh.length) return;
  const markDone = () => withLock_(() => {
    readRides_().filter((r) => r.type === 'shuttle' && r.notify === 'pending' && fresh.some((f) => f.id === r.id))
      .forEach((r) => { r.notify = 'sent'; writeRow_(r._row, r); });
  });
  if (String(props.getProperty('MATCH_EMAILS') || '').toLowerCase() === 'off') {
    return markDone(); // nothing to send with; don't announce these later by surprise
  }
  const unsub = unsubscribedSet_();
  let sent = 0;
  all.filter((r) => isUpcoming_(r) && wantsEmail_(r, unsub)).forEach((me) => {
    const fits = fresh.filter((s) => isUpcoming_(s) && overlap_(me, s))
      .sort((a, b) => Math.abs(minutes_(a) - minutes_(me)) - Math.abs(minutes_(b) - minutes_(me)));
    if (fits.length && sendEmail_(matchEmailShuttle_(me, fits))) sent++;
  });
  markDone();
  Logger.log('Announced ' + fresh.length + ' new shuttle(s) to ' + sent + ' rider(s).');
}

function matchEmailCatchUp_(me, matches) {
  const email = matchEmailForPoster_(me, matches);
  const n = matches.length;
  email.intro = 'Hi ' + me.firstName + '! Cardinal Carpool now emails you when someone matches your trip. You\'re ' +
    tripPhrase_(me) + ' at ' + rideTime_(me) + ' on ' + niceDate_(me) + ', and ' +
    (n === 1 ? 'this ride already lines up' : 'these rides already line up') + ' with your times:';
  return email;
}

/** `shuttles` (optional): SSS shuttles that also fit their trip, listed after the new match. */
function matchEmailForExisting_(them, me, overlap, shuttles) {
  const extra = (shuttles || []).length
    ? [{ text: (shuttles.length === 1 ? 'A $5 SSS shuttle also fits' : 'These $5 SSS shuttles also fit') + ' your trip:', contacts: [] }]
      .concat(shuttles.map(shuttleLine_))
    : [];
  return {
    to: them,
    subject: 'New carpool match for your ' + them.airport + ' trip on ' + niceDate_(them),
    intro: 'Hi ' + them.firstName + '! ' + me.firstName + ' just posted that they\'re ' + tripPhrase_(me) + ' at ' +
      rideTime_(me) + ' on ' + niceDate_(me) + ', close to your ' + rideTime_(them) + ' trip.',
    lines: [
      { text: 'A time that works for both of you: ' + rangeText_(overlap), contacts: [] },
      { text: 'Reach ' + me.firstName + ':', contacts: contactsOf_(me, them, overlap) },
    ].concat(extra),
  };
}

/** Plain-ASCII copy for the text part of an email: dashes/dots spelled plainly, accents dropped. */
function ascii_(s) {
  return String(s).replace(/[\u2013\u2014]/g, '-').replace(/\u00b7/g, '|').replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x00-\x7f]/g, '');
}

function sendEmail_(msg) {
  if (MailApp.getRemainingDailyQuota() <= QUOTA_RESERVE) {
    console.warn('Daily Gmail quota reached; skipped ' + msg.to.email);
    return false;
  }

  const unsubUrl = unsubscribeUrl_(msg.to.email);
  // Plain HTML that inherits the reader's normal email font and colors (works in light and dark mode).
  // Non-ASCII characters (dashes, dots, accents) become numeric entities so no mail client can garble them.
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    .replace(/[^\x00-\x7f]/gu, (c) => '&#' + c.codePointAt(0) + ';');
  const p = (inner) => '<p style="margin:0 0 22px;font-size:25pt;line-height:1.4">' + inner + '</p>';
  const boldTimes = (h) => h.replace(/\b\d{1,2}:\d{2} (?:AM|PM)\b/g, '<b>$&</b>');
  // Cardinal pill buttons (a padded link: works in Gmail, Apple Mail and new Outlook; classic Outlook shows a link).
  const button = (c) => '<a href="' + esc(c.href) + '" style="display:inline-block;background:#8c1515;color:#ffffff;' +
    'font-size:20pt;font-weight:bold;line-height:1.2;text-decoration:none;padding:12px 24px;border-radius:999px;' +
    'margin:12px 12px 0 0;mso-padding-alt:0">' + esc(c.button || c.label) + '</a>';
  // Layout: one centered column (a table, so it holds up in Gmail, Outlook and Apple Mail) with the winter art,
  // the name in Stanford cardinal, then the message in the reader's normal email font and colors.
  const html =
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>' +
    '<td align="center" style="padding:24px 12px">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:760px">' +
    '<tr><td align="left" style="text-align:left">' +
    '<img src="' + HEADER_IMG + '" width="760" alt="Cardinal Carpool" ' +
    'style="display:block;width:100%;height:auto;border:0;border-radius:12px">' +
    '<div style="font-family:Georgia,\'Times New Roman\',serif;font-size:34pt;font-weight:bold;color:#8c1515;' +
    'line-height:1.1;padding:22px 0 26px;text-align:center">Cardinal Carpool</div>' +
    p(boldTimes(esc(msg.intro))) +
    msg.lines.map((l) => p(boldTimes(esc(l.text)) +
      (l.contacts.length ? '<br>' + l.contacts.map(button).join('') : ''))).join('') +
    p(esc(msg.outro || 'Reach out to split the cost. Safe travels!')) +
    p('Warmly,<br>SSS') +
    '<p style="margin:0;font-size:16pt;line-height:1.5;opacity:0.75">' + (msg.footer ? esc(msg.footer) + ' ' :
      'You got this because you posted a ride on <a href="' + SITE_URL + '">Cardinal Carpool</a> and asked to hear about matches. ') +
    '<a href="' + esc(unsubUrl) + '">Unsubscribe</a></p>' +
    '</td></tr></table></td></tr></table>';
  const text = ascii_(msg.intro + '\n\n' +
    msg.lines.map((l) => l.text + l.contacts.map((c) => '\n' + c.label + ': ' + c.text).join('')).join('\n\n') +
    '\n\n' + (msg.outro || 'Reach out to split the cost. Safe travels!') + '\n\nWarmly,\nSSS\n\n' +
    (msg.footer || 'You got this because you posted a ride on Cardinal Carpool (' + SITE_URL + ') and asked to hear about matches.') + '\n' +
    'Unsubscribe: ' + unsubUrl);

  try {
    MailApp.sendEmail({
      to: msg.to.email, subject: msg.subject, htmlBody: html, body: text, name: SENDER_NAME, replyTo: SENDER_EMAIL,
    });
    return true;
  } catch (err) {
    console.error('Email to ' + msg.to.email + ' failed: ' + err);
    return false;
  }
}

/** Run from the editor to check sending: emails a test to SENDER_EMAIL and logs the daily quota. */
function sendTestEmail() {
  const ok = sendEmail_({ to: { email: SENDER_EMAIL, firstName: 'Test' }, subject: 'Cardinal Carpool test email',
    intro: 'If you can read this, match emails are set up.', lines: [{ text: 'Sent through Gmail from Apps Script.', contacts: [] }] });
  Logger.log((ok ? 'Sent a test email to ' + SENDER_EMAIL : 'Test email failed; see the error above') +
    '. Emails left today: ' + MailApp.getRemainingDailyQuota());
}

// ---------- Unsubscribe ----------

function unsubSecret_() {
  const props = PropertiesService.getScriptProperties();
  let s = props.getProperty('UNSUB_SECRET');
  if (!s) {
    s = Utilities.getUuid() + Utilities.getUuid();
    props.setProperty('UNSUB_SECRET', s);
  }
  return s;
}

function unsubToken_(email) {
  const sig = Utilities.computeHmacSha256Signature(String(email).toLowerCase(), unsubSecret_());
  return Utilities.base64EncodeWebSafe(sig).replace(/=+$/, '').slice(0, 32);
}

function unsubscribeUrl_(email) {
  return ScriptApp.getService().getUrl() + '?action=unsubscribe&email=' + encodeURIComponent(email) +
    '&token=' + unsubToken_(email);
}

function unsubSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(UNSUB_SHEET);
  if (!sh) {
    sh = ss.insertSheet(UNSUB_SHEET);
    sh.getRange(1, 1, 1, 2).setValues([['email', 'unsubscribedAt']]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

function unsubscribedList_() {
  const sh = unsubSheet_();
  if (sh.getLastRow() < 2) return [];
  return sh.getRange(2, 1, sh.getLastRow() - 1, 1).getDisplayValues()
    .map((row) => String(row[0]).trim().toLowerCase()).filter(Boolean);
}

function unsubscribedSet_() {
  const set = {};
  unsubscribedList_().forEach((e) => (set[e] = true));
  return set;
}

function unsubscribePage_(email, token) {
  const e = String(email || '').trim().toLowerCase();
  let msg;
  if (!e || token !== unsubToken_(e)) {
    msg = 'This unsubscribe link is invalid or incomplete. Reply to any Cardinal Carpool email and we\'ll remove you.';
  } else {
    withLock_(() => {
      if (!unsubscribedSet_()[e]) unsubSheet_().appendRow([e, new Date().toISOString()]);
    });
    msg = 'You\'re unsubscribed. ' + e + ' won\'t get Cardinal Carpool emails anymore. Your posted rides stay on the site.';
  }
  return HtmlService.createHtmlOutput(
    '<div style="font-family:Arial,sans-serif;max-width:480px;margin:60px auto;padding:0 16px;color:#2e2d29">' +
    '<h2 style="color:#8c1515">Cardinal Carpool</h2><p>' + msg.replace(/</g, '&lt;') + '</p>' +
    '<p><a href="' + SITE_URL + '" style="color:#8c1515">Back to Cardinal Carpool</a></p></div>'
  ).setTitle('Cardinal Carpool');
}

// ---------- Time helpers (all times are Pacific wall-clock) ----------

function minutes_(r) {
  const [y, m, d] = r.date.split('-').map(Number);
  const [h, mi] = r.time.split(':').map(Number);
  return Date.UTC(y, m - 1, d, h, mi) / 60000;
}

function nowMinutes_() {
  const s = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm').split(' ');
  return minutes_({ date: s[0], time: s[1] });
}

function isUpcoming_(r) {
  return minutes_(r) >= nowMinutes_() - 60; // keep rides visible until an hour after their time
}

/** Run once from the editor: creates the sheet tab and authorizes the script. */
function setup() {
  sheet_();
  Logger.log('Ready.');
}
