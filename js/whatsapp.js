// Turns WhatsApp messages (an exported chat, or messages copied out of the group) into ride drafts
// for the admin "Import from WhatsApp" preview. Nothing here talks to the server.
//
// Understands message headers like:
//   [12/8/26, 3:15:42 PM] Sam Desai: Campus to SFO at 3pm      (iPhone export / copy)
//   12/8/26, 3:15 PM - Sam Desai: Campus to SFO at 3pm         (Android export)
//   [3:15 PM, 12/8/2026] Sam Desai: Campus to SFO at 3pm       (Android copy)
// Lines without a header are treated as separate messages sent today.
(function (root) {
  const AIRPORT_WORDS = [
    [/\bsfo\b|san francisco (?:international|airport|intl)/i, 'SFO'],
    [/\bsjc\b|san jose (?:international|airport|intl)|mineta/i, 'SJC'],
    [/\boak\b|oakland/i, 'OAK'],
  ];
  const LOCATION_WORDS = [
    [/\bbranner\b/i, 'Branner'], [/\bcasper\b/i, 'Casper'], [/\b(?:ev|evgr|escondido)\b/i, 'EV'],
    [/\bflo ?mo\b/i, 'FloMo'], [/\bgov ?co\b/i, 'GovCo'], [/\blagunita\b/i, 'Lagunita'],
    [/\blower row\b/i, 'Lower Row'], [/\bmunger\b/i, 'Munger'], [/\brains\b/i, 'Rains'],
    [/\bstern\b/i, 'Stern'], [/\btoyon\b/i, 'Toyon'], [/\bupper row\b/i, 'Upper Row'], [/\bwilbur\b/i, 'Wilbur'],
  ];
  const AIRLINE_WORDS = [
    [/\balaska\b/i, 'Alaska'], [/\bamerican\b/i, 'American'], [/\bdelta\b/i, 'Delta'], [/\bfrontier\b/i, 'Frontier'],
    [/\bhawaiian\b/i, 'Hawaiian'], [/\bjet ?blue\b/i, 'JetBlue'], [/\bsouthwest\b/i, 'Southwest'], [/\bunited\b/i, 'United'],
    [/\bair canada\b/i, 'Air Canada'], [/\bair france\b/i, 'Air France'], [/\bbritish airways\b|\bba\d/i, 'British Airways'],
    [/\bemirates\b/i, 'Emirates'], [/\bjapan airlines\b|\bjal\b/i, 'Japan Airlines'], [/\bkorean air\b/i, 'Korean Air'],
    [/\bqantas\b/i, 'Qantas'],
  ];
  const CAMPUS = /\b(?:campus|stanford|palo alto|dorms?|home|school)\b/i;
  const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

  const TIME = String.raw`\d{1,2}:\d{2}(?::\d{2})?(?:\s*[ap]\.?\s?m\.?)?`;
  const DATE = String.raw`\d{1,2}\/\d{1,2}\/\d{2,4}`;
  const HEADER = new RegExp(
    String.raw`^\[?\s*(?:(${DATE}),?\s+(${TIME})|(${TIME}),?\s+(${DATE}))\s*\]?\s*(?:-\s*)?([^:]{1,60}?):\s?(.*)$`, 'i');

  const pad = (n) => String(n).padStart(2, '0');
  const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const clean = (s) => s.replace(/[‎‏‪-‮⁦-⁩]/g, '').replace(/[  ]/g, ' ');

  function parseHeaderDate(text) {
    const [m, d, y] = text.split('/').map(Number);
    return new Date(y < 100 ? 2000 + y : y, m - 1, d);
  }

  /** Splits pasted text into { sender, sent (Date), text } messages. */
  function messages(text, now) {
    const out = [];
    clean(String(text || '')).split(/\r?\n/).forEach((line) => {
      const m = line.match(HEADER);
      const last = out[out.length - 1];
      if (m) {
        out.push({ sender: m[5].trim(), sent: parseHeaderDate(m[1] || m[4]), text: m[6], header: true });
      } else if (!line.trim()) {
        // blank line: skip
      } else if (last && last.header) {
        last.text += '\n' + line; // a multi-line message from an export
      } else {
        out.push({ sender: '', sent: new Date(now), text: line, header: false }); // plain pasted lines
      }
    });
    return out;
  }

  const phoneLike = (s) => /^[+\d][\d\s().-]{6,}\d$/.test(s.trim());

  function findTime(t, warn) {
    let m = t.match(/\b(\d{1,2})(?::(\d{2}))?\s*(?:-|–|to)\s*\d{1,2}(?::\d{2})?\s*([ap])\.?\s?m?\.?\b/i) // 3-4pm
      || t.match(/\b(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s?m?\.?(?=\W|$)/i); // 3pm, 3:30 p.m., 9a
    if (m) {
      let h = Number(m[1]) % 12;
      if (/p/i.test(m[3])) h += 12;
      const min = Number(m[2] || 0);
      return h < 24 && min < 60 ? `${pad(h)}:${pad(min)}` : '';
    }
    if (/\bnoon\b/i.test(t)) return '12:00';
    if (/\bmidnight\b/i.test(t)) return '00:00';
    m = t.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/) || t.match(/\b(?:at|@|around|~)\s*(\d{1,2})\b(?!\s*\/)/i);
    if (m) {
      let h = Number(m[1]);
      const min = Number(m[2] || 0);
      if (h > 23) return '';
      if (h >= 1 && h <= 12) {
        // No AM/PM: guess from the words around it, and ask the admin to check.
        const pm = /\b(?:afternoon|evening|tonight|night|pm)\b/i.test(t) || (h <= 6 && !/\bmorning\b/i.test(t));
        if (pm && h < 12) h += 12;
        warn.push('Check AM/PM');
      }
      return `${pad(h)}:${pad(min)}`;
    }
    return '';
  }

  function findDate(t, sent, warn) {
    const base = new Date(sent.getFullYear(), sent.getMonth(), sent.getDate());
    const near = (month, day) => { // the year that puts month/day closest after the message
      let d = new Date(base.getFullYear(), month, day);
      if (d < base - 60 * 86400000) d = new Date(base.getFullYear() + 1, month, day);
      return d;
    };
    let m = t.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/);
    if (m) {
      const y = m[3] ? (Number(m[3]) < 100 ? 2000 + Number(m[3]) : Number(m[3])) : null;
      return y ? new Date(y, m[1] - 1, m[2]) : near(m[1] - 1, Number(m[2]));
    }
    m = t.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/i);
    if (m) return near(MONTHS.indexOf(m[1].toLowerCase().slice(0, 3)), Number(m[2]));
    if (/\b(?:tomorrow|tmrw|tmr|tmw|tom)\b/i.test(t)) return new Date(base.getTime() + 86400000);
    if (/\b(?:today|tonight|this (?:morning|afternoon|evening))\b/i.test(t)) return base;
    m = t.match(/\b(sun|mon|tue|wed|thu|fri|sat)(?:day|s|sday|nesday|rsday|urday|r|rs)?\b/i);
    if (m) {
      const want = DAYS.indexOf(m[1].toLowerCase());
      const d = new Date(base);
      while (d.getDay() !== want) d.setDate(d.getDate() + 1);
      return d;
    }
    warn.push('No date in message: used the day it was sent');
    return base;
  }

  function findDirection(t, airportMatch) {
    const a = airportMatch.index;
    const before = t.slice(0, a).toLowerCase();
    const after = t.slice(a + airportMatch[0].length).toLowerCase();
    if (/\b(?:from|landing|land|landed|arriving|arrive|arrival|flying in|flight in|coming back|pick ?up)\b[^.!?]{0,25}$/.test(before)) return 'from';
    if (/^\s*(?:to|->|→|➡️?|-)\s*(?:campus|stanford|palo alto|the dorms?|dorm)/.test(after)) return 'from';
    if (/(?:\bto|->|→|➡️?|\bfor|\bheading|\bgoing|\bleaving)\s*(?:the\s+)?$/.test(before)) return 'to';
    const c = t.search(CAMPUS);
    if (c >= 0 && c > a) return /\b(?:to|->|→)\b/.test(t.slice(a, c)) ? 'from' : 'to';
    return 'to';
  }

  /** Ride drafts found in the text, newest last. Each has `warnings` and the original `message`. */
  function parse(text, now = Date.now()) {
    const today = new Date(now);
    today.setHours(0, 0, 0, 0);
    const drafts = [];
    messages(text, now).forEach((msg) => {
      const t = msg.text;
      let airport = null;
      let airportMatch = null;
      for (const [re, code] of AIRPORT_WORDS) {
        const m = t.match(re);
        if (m && (!airportMatch || m.index < airportMatch.index)) { airport = code; airportMatch = m; }
      }
      if (!airport) return; // not a ride message
      const warnings = [];
      const time = findTime(t, warnings);
      if (!time) warnings.push('No time found');
      const date = findDate(t, msg.sent, warnings);
      if (date < today) warnings.push('Date is in the past');
      const sender = msg.sender.replace(/^~\s*/, '').trim();
      const senderIsPhone = phoneLike(sender);
      const phoneInText = (t.match(/(?:\+\d{1,3}[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/) || [''])[0];
      const phone = senderIsPhone ? sender : phoneInText;
      if (!phone) warnings.push('No phone number: add one');
      const firstName = senderIsPhone ? '' : sender.split(/\s+/)[0].slice(0, 40);
      if (!firstName) warnings.push('No name: add one');
      const loc = LOCATION_WORDS.find(([re]) => re.test(t));
      const airline = AIRLINE_WORDS.find(([re]) => re.test(t));
      drafts.push({
        firstName,
        phone: phone.trim(),
        direction: findDirection(t, airportMatch),
        airport,
        date: iso(date),
        time,
        location: loc ? loc[1] : 'Other',
        locationOther: loc ? '' : 'Campus',
        airline: airline ? airline[1] : '',
        message: t.trim(),
        warnings,
        ok: !!(time && phone && firstName && date >= today),
      });
    });
    return drafts;
  }

  const api = { parse, messages };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.WhatsAppImport = api;
})(typeof window !== 'undefined' ? window : globalThis);
