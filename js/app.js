// Main page: post / edit a ride, filter and browse rides.
(function () {
  const {
    AIRLINES, DEMO, esc, minutesOf, fmtTime, fmtMinutes, isoToMDY, mdyToIso,
    fmtDateLong, nowMinutes, todayIso, isMutualMatch, overlapOf, fmtOverlap, windowOf, placeOf, myRides, call, session,
  } = window.CC;
  const { toast, initDateField, fillLocations } = window.UI;

  const $ = (sel) => document.querySelector(sel);
  const form = $('#rideForm');
  const listEl = $('#list');
  let rides = [];
  let editingId = null;

  // ---------- setup ----------
  if (DEMO) $('#demoNote').hidden = false;
  document.querySelectorAll('[data-date-field]').forEach(initDateField);
  fillLocations($('#location'));
  fillLocations($('#fLocation'), 'Any location');
  const airlineOptions = ['<option value="" disabled selected>Choose an airline…</option>']
    .concat(AIRLINES.map((a) => `<option>${esc(a)}</option>`)).join('');
  document.querySelectorAll('[data-airline]').forEach((sel) => { sel.innerHTML = airlineOptions; });

  // ---------- form ----------
  // Direction is a pair of checkboxes; each checked direction shows its own trip section
  // (airport, date, time, airline). Dorm, name, contact and alerts are shared. Posting with
  // both checked creates two rides.
  const DIRS = ['to', 'from'];
  const dirBox = (d) => form.querySelector(`input[name="dir"][value="${d}"]`);
  const checkedDirs = () => DIRS.filter((d) => dirBox(d).checked);

  function syncDirections() {
    DIRS.forEach((d) => { $(`#trip-${d}`).hidden = !dirBox(d).checked; });
    const dirs = checkedDirs();
    $('#locationLabel').textContent = dirs.length !== 1 ? 'Your dorm (pickup & drop-off)'
      : dirs[0] === 'from' ? 'Drop-off location' : 'Pickup location';
    if (!editingId) $('#submitBtn').textContent = dirs.length === 2 ? 'Add my 2 rides' : 'Add my ride';
  }
  form.addEventListener('change', (e) => {
    if (e.target.name === 'dir') {
      syncDirections();
      if (checkedDirs().length) $('#formError').textContent = '';
    }
    if (e.target.name === 'location') $('#otherField').hidden = form.location.value !== 'Other';
  });

  const tripField = (d, key) => form.elements[`${d}_${key}`];

  function readTrip(d) {
    const label = d === 'to' ? 'departure' : 'return';
    const dateEl = tripField(d, 'date');
    const date = mdyToIso(dateEl.value.trim());
    const trip = {
      direction: d,
      airport: form.querySelector(`input[name="${d}_airport"]:checked`).value,
      date,
      time: tripField(d, 'time').value,
      airline: tripField(d, 'airline').value.trim(),
      matchBefore: Number(tripField(d, 'matchBefore').value),
      matchAfter: Number(tripField(d, 'matchAfter').value),
    };
    if (!date) return [null, `Please enter the ${label} date as MM/DD/YYYY.`, dateEl];
    if (date < todayIso()) return [null, `The ${label} date is in the past.`, dateEl];
    if (!trip.time) return [null, `Please enter the ${label} time.`, tripField(d, 'time')];
    if (!trip.airline) return [null, `Please choose the ${label} airline.`, tripField(d, 'airline')];
    return [trip, null, null];
  }

  function readForm() {
    if (!checkedDirs().length) {
      return [null, 'Check "Leaving Stanford", "Returning to Stanford", or both.', dirBox('to')];
    }
    const trips = [];
    for (const d of checkedDirs()) {
      const [trip, err, field] = readTrip(d);
      if (err) return [null, err, field];
      trips.push(trip);
    }
    const shared = {
      location: form.location.value,
      locationOther: form.location.value === 'Other' ? form.locationOther.value.trim() : '',
      firstName: form.firstName.value.trim(),
      email: form.email.value.trim(),
      phone: form.phone.value.trim(),
    };
    shared.notify = !!shared.email && form.notify.checked;
    if (!shared.location) return [null, 'Please choose a location.', form.location];
    if (shared.location === 'Other' && !shared.locationOther) return [null, 'Please say where for "Other".', form.locationOther];
    if (!shared.firstName) return [null, 'Please enter your first name.', form.firstName];
    if (!shared.email && !shared.phone) return [null, 'Please add an email or phone number.', form.email];
    // Likely typo (stanford.com, standford.edu, stanford,edu, gmial.com…): stop once and ask. Submitting again keeps it.
    if (shared.email && emailFix(shared.email) && shared.email !== emailKept) {
      emailKept = shared.email;
      showEmailFix();
      return [null, `Did you mean ${emailFix(shared.email)}? Tap the suggestion to fix it, or submit again to keep yours.`, form.email];
    }
    if (shared.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(shared.email)) return [null, 'That email looks off.', form.email];
    if (shared.phone && !/^[0-9+().\-\s]{7,30}$/.test(shared.phone)) return [null, 'That phone number looks off.', form.phone];
    return [trips.map((t) => Object.assign({}, t, shared)), null, null];
  }

  function fillForm(r) {
    DIRS.forEach((d) => { dirBox(d).checked = d === r.direction; });
    const airport = form.querySelector(`input[name="${r.direction}_airport"][value="${r.airport}"]`);
    if (airport) airport.checked = true;
    tripField(r.direction, 'date').value = isoToMDY(r.date);
    tripField(r.direction, 'time').value = r.time;
    const airline = tripField(r.direction, 'airline');
    // Rides posted when this was a text box may name an airline that isn't in the list.
    if (r.airline && ![...airline.options].some((o) => o.value === r.airline)) {
      airline.add(new Option(r.airline, r.airline), airline.options[airline.options.length - 1]);
    }
    airline.value = r.airline;
    const win = windowOf(r);
    tripField(r.direction, 'matchBefore').value = String(win.before);
    tripField(r.direction, 'matchAfter').value = String(win.after);
    form.location.value = r.location;
    form.locationOther.value = r.locationOther || '';
    $('#otherField').hidden = r.location !== 'Other';
    form.firstName.value = r.firstName;
    form.email.value = r.email || '';
    form.phone.value = r.phone || '';
    form.notify.checked = r.notify !== false;
    syncNotify();
    syncDirections();
  }

  // The match-email checkbox only applies when there's an email address.
  function syncNotify() {
    form.notify.disabled = !form.email.value.trim();
  }
  form.email.addEventListener('input', syncNotify);

  // ---------- email typo check ----------
  const EMAIL_DOMAINS = ['stanford.edu', 'gmail.com', 'yahoo.com', 'icloud.com', 'outlook.com', 'hotmail.com'];
  // Real Stanford-affiliated domains that aren't stanford.edu
  const STANFORD_OTHER = ['stanfordhealthcare.org', 'stanfordchildrens.org', 'stanfordalumni.org', 'stanforddaily.com'];
  let emailKept = ''; // an address the rider chose to keep despite the suggestion

  // Typos between two strings; a swapped pair of letters ("stanfrod") counts as one.
  function editDistance(a, b) {
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i].concat(Array(b.length).fill(0)));
    for (let j = 1; j <= b.length; j++) d[0][j] = j;
    for (let i = 1; i <= a.length; i++) {
      for (let j = 1; j <= b.length; j++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
        if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
    return d[a.length][b.length];
  }

  // Does this look like a misspelling of "stanford"? standford, stanfrod, stnford, stamford,
  // sanford, standfrod, stanfordd, stanforduniversity… (subdomains like cs.stanford.edu are fine)
  function looksStanford(domain) {
    if (STANFORD_OTHER.includes(domain)) return false;
    const letters = domain.replace(/[^a-z]/g, '');
    // Compare the start of the domain (7-10 letters) so trailing junk like "edu"/"com" doesn't matter.
    for (let n = 6; n <= Math.min(10, letters.length); n++) {
      if (editDistance(letters.slice(0, n), 'stanford') <= 2) return true;
    }
    return false;
  }

  // The corrected address, or '' when the email looks fine.
  function emailFix(email) {
    const at = email.lastIndexOf('@');
    if (at < 1) return '';
    const local = email.slice(0, at).trim();
    const domain = email.slice(at + 1).trim().toLowerCase();
    if (!domain || EMAIL_DOMAINS.includes(domain) || /\.stanford\.edu$/.test(domain)) return '';
    if (looksStanford(domain)) return `${local}@stanford.edu`;
    const flat = domain.replace(/[^a-z.]/g, '.');
    const near = EMAIL_DOMAINS.find((d) => d !== 'stanford.edu' && editDistance(flat, d) <= 2);
    return near ? `${local}@${near}` : '';
  }

  const suggestEl = $('#emailSuggest');
  function showEmailFix() {
    const fix = emailFix(form.email.value.trim());
    suggestEl.hidden = !fix;
    if (fix) suggestEl.innerHTML = `Did you mean <button type="button" class="link-btn" data-email-fix>${esc(fix)}</button>?`;
  }
  form.email.addEventListener('blur', showEmailFix);
  form.email.addEventListener('input', () => { if (!suggestEl.hidden) showEmailFix(); });
  suggestEl.addEventListener('click', (e) => {
    if (!e.target.closest('[data-email-fix]')) return;
    form.email.value = emailFix(form.email.value.trim());
    suggestEl.hidden = true;
    form.email.setAttribute('aria-invalid', 'false');
    if (/email/i.test($('#formError').textContent)) $('#formError').textContent = '';
  });

  function startEdit(id) {
    const mine = myRides.get(id);
    if (!mine) return;
    // The public list has no email/phone, so those come from the copy saved when you posted.
    const latest = Object.assign({}, mine.ride, rides.find((r) => r.id === id));
    editingId = id;
    fillForm(latest);
    // A ride has one direction; to add the other trip, post it separately.
    DIRS.forEach((d) => { dirBox(d).disabled = d !== latest.direction; });
    $('#postCard').classList.add('editing');
    $('#postTitle').textContent = latest.direction === 'to' ? 'Edit your departure' : 'Edit your return';
    $('#submitBtn').textContent = 'Save changes';
    $('#formError').textContent = '';
    $('#postCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
    tripField(latest.direction, 'time').focus({ preventScroll: true });
  }

  function stopEdit() {
    editingId = null;
    const keep = { firstName: form.firstName.value, email: form.email.value, phone: form.phone.value };
    form.reset();
    DIRS.forEach((d) => { dirBox(d).disabled = false; });
    form.firstName.value = keep.firstName;
    form.email.value = keep.email;
    form.phone.value = keep.phone;
    syncNotify();
    $('#otherField').hidden = true;
    $('#postCard').classList.remove('editing');
    $('#postTitle').textContent = 'Post your ride';
    syncDirections();
  }
  $('#cancelEdit').addEventListener('click', stopEdit);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const [trips, err, field] = readForm();
    const errEl = $('#formError');
    errEl.textContent = err || '';
    if (err) {
      field.setAttribute('aria-invalid', 'true');
      field.focus();
      return;
    }
    form.querySelectorAll('[aria-invalid="true"]').forEach((el) => el.setAttribute('aria-invalid', 'false'));
    const btn = $('#submitBtn');
    btn.disabled = true;
    const saved = [];
    try {
      if (editingId) {
        const mine = myRides.get(editingId);
        const res = await call({ action: 'update', id: editingId, editKey: mine.editKey, ride: trips[0] });
        myRides.save(editingId, mine.editKey, res.ride);
        saved.push(res.ride);
        toast('Ride updated!');
      } else {
        for (const trip of trips) {
          const res = await call({ action: 'add', ride: trip });
          myRides.save(res.ride.id, res.editKey, res.ride);
          saved.push(res.ride);
        }
        const what = saved.length === 2 ? 'Both rides added!' : 'Ride added!';
        toast(`${what} Check Your matches at the top. You can edit ${saved.length === 2 ? 'them' : 'it'} any time from this browser.`);
      }
      saveProfile(saved[0]);
      stopEdit();
      if (window.Eggs) window.Eggs.onRidePosted(saved[0]);
      await load();
      const group = $('#matchesList').querySelector(`[data-trip="${CSS.escape(saved[0].id)}"]`);
      if (group) {
        $('#matchesCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
        group.querySelector('.match-trip-head').classList.add('highlight');
      }
    } catch (ex) {
      // If the first of two rides saved but the second failed, say so and keep the form filled.
      errEl.textContent = saved.length && !editingId ? `Your departure was saved, but the return wasn't: ${ex.message}` : ex.message;
      if (saved.length && !editingId) {
        dirBox('to').checked = false;
        syncDirections();
        load();
      }
    } finally {
      btn.disabled = false;
    }
  });

  // ---------- filters ----------
  const tMin = $('#tMin');
  const tMax = $('#tMax');
  function syncRange(e) {
    let a = +tMin.value;
    let b = +tMax.value;
    if (a > b) {
      if (e && e.target === tMin) tMin.value = a = b;
      else tMax.value = b = a;
    }
    $('#rangeFill').style.left = `${(a / 1440) * 100}%`;
    $('#rangeFill').style.width = `${((b - a) / 1440) * 100}%`;
    $('#rangeLabel').textContent = `${fmtMinutes(a)} – ${fmtMinutes(b)}`;
    // keep the upper thumb grabbable when both sit at the far right
    tMin.style.zIndex = a > 1300 ? 3 : 1;
  }
  [tMin, tMax].forEach((el) => el.addEventListener('input', (e) => { syncRange(e); render(); }));

  document.querySelectorAll('input[name="fDirection"], input[name="fAirport"], #fLocation')
    .forEach((el) => el.addEventListener('change', render));
  $('#fDate').addEventListener('input', () => {
    const v = $('#fDate').value;
    if (!v || v.length === 10) render();
  });

  function setRadio(name, value) {
    const el = document.querySelector(`input[name="${name}"][value="${value}"]`);
    if (el) el.checked = true;
  }

  function resetFilters() {
    setRadio('fDirection', '');
    setRadio('fAirport', '');
    $('#fDate').value = '';
    $('#fDate').setAttribute('aria-invalid', 'false');
    $('#fLocation').value = '';
    tMin.value = 0;
    tMax.value = 1440;
    syncRange();
    render();
  }
  $('#resetFilters').addEventListener('click', resetFilters);

  function upcomingMine() {
    const ids = myRides.all();
    return rides.filter((r) => ids[r.id]).sort((a, b) => minutesOf(a) - minutesOf(b));
  }

  function filtered() {
    const dir = document.querySelector('input[name="fDirection"]:checked').value;
    const ap = document.querySelector('input[name="fAirport"]:checked').value;
    const dateText = $('#fDate').value.trim();
    const date = dateText.length === 10 ? mdyToIso(dateText) : null;
    const loc = $('#fLocation').value;
    const a = +tMin.value;
    const b = +tMax.value;
    const cutoff = nowMinutes() - 60;
    return rides
      .filter((r) => minutesOf(r) >= cutoff)
      .filter((r) => !dir || r.direction === dir)
      .filter((r) => !ap || r.airport === ap)
      .filter((r) => !date || r.date === date)
      .filter((r) => !loc || r.location === loc)
      .filter((r) => {
        const [h, m] = r.time.split(':').map(Number);
        const t = h * 60 + m;
        return t >= a && t <= b;
      })
      .sort((x, y) => minutesOf(x) - minutesOf(y) || (x.type === 'shuttle' ? -1 : 1));
  }

  // ---------- rendering ----------
  const ICON = {
    mail: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-10 6L2 7"/></svg>',
    user: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></svg>',
    text: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
  };

  // `overlap` (Your matches only): the time range that works for both riders.
  function rideCard(r, mineList, inMatches, overlap) {
    const mine = !!myRides.get(r.id);
    const matchesMine = !mine && !inMatches && mineList.some((m) => isMutualMatch(m, r));
    const where = placeOf(r);
    const route = r.direction === 'to' ? `${esc(where)} → ${esc(r.airport)}` : `${esc(r.airport)} → ${esc(where)}`;
    const badges = [
      r.type === 'shuttle' ? '<span class="badge badge-shuttle">SSS</span>' : '',
      r.type === 'shuttle' && r.status === 'low' ? '<span class="badge badge-low">Few seats left</span>' : '',
      r.type === 'shuttle' && r.status === 'soldout' ? '<span class="badge badge-soldout">Sold out</span>' : '',
      mine ? '<span class="badge badge-mine">Your ride</span>' : '',
      matchesMine ? '<span class="badge badge-match">Matches your trip</span>' : '',
    ].join('');

    let actions = '';
    if (r.type === 'shuttle') {
      const hasUrl = r.orderUrl && /^https:\/\//.test(r.orderUrl);
      if (r.status === 'soldout') {
        // Seats can open up when someone cancels, so still link to the order form.
        actions = hasUrl
          ? `<a class="btn btn-ghost btn-sm" href="${esc(r.orderUrl)}" target="_blank" rel="noopener" title="Sold out. Someone may have cancelled.">Check for cancellations →</a>`
          : '<button class="btn btn-ghost btn-sm" type="button" disabled>Sold out</button>';
      } else if (hasUrl) {
        actions = `<a class="btn btn-primary btn-sm" href="${esc(r.orderUrl)}" target="_blank" rel="noopener">Reserve a seat →</a>`;
      }
    } else if (mine) {
      actions = `<button class="btn btn-ghost btn-sm" data-edit="${esc(r.id)}">Edit</button>
        <button class="btn btn-danger btn-sm" data-remove="${esc(r.id)}">Remove</button>`;
    } else {
      // The ride list doesn't include contacts. "Contact" fetches this rider's, then the
      // Email / Text buttons open the right app (or a popup with the details).
      const c = contacts.get(r.id);
      const btn = (how, icon, label) =>
        `<button class="btn btn-ghost btn-sm" type="button" data-contact="${how}" data-ride="${esc(r.id)}">${icon}${label}</button>`;
      if (c) {
        if (c.email) actions += btn('email', ICON.mail, 'Email');
        if (c.phone) actions += isUsPhone(c.phone) ? btn('text', ICON.text, 'Text') : btn('whatsapp', ICON.text, 'WhatsApp');
      } else if (r.hasEmail || r.hasPhone || r.email || r.phone) {
        actions = `<button class="btn btn-ghost btn-sm" type="button" data-show-contact="${esc(r.id)}">${ICON.user}Contact</button>`;
      }
    }

    const sub = r.type === 'shuttle'
      ? `${route}${r.notes ? ` · ${esc(r.notes)}` : ''}`
      : `${route}${r.airline ? ` · ${esc(r.airline)}` : ''}`;

    return `<article class="ride${r.type === 'shuttle' ? ' shuttle' : ''}${r.status === 'soldout' ? ' soldout' : ''}${r.type === 'shuttle' && r.status === 'low' ? ' low' : ''}${mine ? ' mine' : ''}" data-id="${esc(r.id)}">
      <div class="ride-time">${esc(fmtTime(r.time))}<small>${r.direction === 'to' ? 'To' : 'From'} ${esc(r.airport)}</small></div>
      <div class="ride-main">
        <div class="ride-name">${esc(r.type === 'shuttle' ? '$5 Shuttle' : r.firstName)} ${badges}</div>
        <div class="ride-meta">${sub}</div>
        ${overlap ? `<div class="ride-overlap">✓ Works for both: ${esc(fmtOverlap(overlap))}</div>` : ''}
      </div>
      <div class="ride-actions">${actions}</div>
    </article>`;
  }

  function render() {
    const list = filtered();
    const mineList = upcomingMine();
    renderMatches(mineList);
    $('#count').textContent = `${list.length} ride${list.length === 1 ? '' : 's'} found`;

    if (!list.length && gated) { listEl.innerHTML = ''; return; } // the sign-in card says it all
    if (!list.length) {
      listEl.innerHTML = `<div class="empty">
        <svg width="56" height="56" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 17h-2v-5l2-5h12l3 5h1v5h-2"/><circle cx="7.5" cy="17" r="2"/><circle cx="16.5" cy="17" r="2"/><path d="M9.5 17h5"/></svg>
        <p><strong>No rides match these filters yet.</strong><br>Post yours and nearby rides will show up in Your matches.</p>
      </div>`;
      return;
    }
    const groups = {};
    list.forEach((r) => (groups[r.date] = groups[r.date] || []).push(r));
    listEl.innerHTML = Object.keys(groups).map((d) => `
      <div class="day-group">
        <h3>${esc(fmtDateLong(d))} · ${esc(isoToMDY(d))}</h3>
        <div class="rides">${groups[d].map((r) => rideCard(r, mineList)).join('')}</div>
      </div>`).join('');
  }

  // ---------- contacting a rider ----------
  // Suggested meeting time: the midpoint of both times, rounded to 5 min, kept inside the overlap.
  function bestTime(a, b, overlap) {
    const mid = Math.round((minutesOf(a) + minutesOf(b)) / 2 / 5) * 5;
    return Math.min(overlap.end, Math.max(overlap.start, mid));
  }
  const minsToLabel = (m) => fmtOverlap({ start: m, end: m });

  // Text/email template. If one of your trips overlaps theirs, it says when you're leaving and
  // proposes a time that works for both; otherwise it's a simple hello.
  function contactMessage(r) {
    const leaving = r.direction === 'to' ? 'leaving Stanford' : `leaving ${r.airport}`;
    const theirs = `${fmtTime(r.time)} on ${fmtDateLong(r.date)}`;
    const mine = upcomingMine()
      .map((m) => ({ m, o: overlapOf(m, r) }))
      .filter((x) => x.o)
      .sort((x, y) => Math.abs(minutesOf(x.m) - minutesOf(r)) - Math.abs(minutesOf(y.m) - minutesOf(r)))[0];
    if (!mine) {
      return `Hi ${r.firstName}! Saw you're ${leaving} at ${theirs}. Interested in carpooling? (via Cardinal Carpool)`;
    }
    const myTime = minsToLabel(minutesOf(mine.m));
    const meet = minsToLabel(bestTime(mine.m, r, mine.o));
    const sameDate = mine.m.date === r.date;
    return `Hi ${r.firstName}! Saw you're ${leaving} at ${theirs}. I'm leaving at ${myTime}${sameDate ? '' : ` on ${fmtDateLong(mine.m.date)}`}. ` +
      `Are you interested in carpooling at ${meet}? - ${mine.m.firstName} (via Cardinal Carpool)`;
  }

  // Contacts fetched with "Contact" this visit, by ride id: { email, phone }.
  const contacts = new Map();

  async function showContact(btn) {
    const id = btn.dataset.showContact;
    const r = rides.find((x) => x.id === id);
    if (r && (r.email || r.phone)) { // list from a backend that still includes contacts
      contacts.set(id, { email: r.email || '', phone: r.phone || '' });
      render();
      return;
    }
    btn.disabled = true;
    btn.textContent = 'Loading…';
    try {
      const res = await call({ action: 'contact', id });
      contacts.set(id, res.contact || {});
      render();
    } catch (ex) {
      if (ex.auth) { load(); return; } // signed out meanwhile: show the sign-in card
      toast(ex.message, true);
      btn.disabled = false;
      btn.innerHTML = `${ICON.user}Contact`;
    }
  }

  // US/Canada numbers (+1, or 10 digits) get Text; other countries get WhatsApp.
  function isUsPhone(phone) {
    const p = String(phone || '').trim();
    const d = p.replace(/\D/g, '');
    if (p.startsWith('+')) return d.startsWith('1');
    return d.length === 10 || (d.length === 11 && d.startsWith('1'));
  }

  function contactRider(r, how) {
    const c = contacts.get(r.id) || {};
    const where = r.direction === 'to' ? r.airport : 'Stanford';
    const message = contactMessage(r);
    const digits = (c.phone || '').replace(/[^0-9+]/g, '');
    const href = how === 'email'
      ? `mailto:${c.email}?subject=${encodeURIComponent(`Carpool to ${where}?`)}&body=${encodeURIComponent(message)}`
      : how === 'whatsapp'
        ? `https://wa.me/${digits.replace(/\D/g, '')}?text=${encodeURIComponent(message)}`
        : `sms:${digits}?&body=${encodeURIComponent(message)}`;
    if (how === 'whatsapp') { window.open(href, '_blank', 'noopener'); return; } // WhatsApp's own page handles the rest
    const value = how === 'email' ? c.email : c.phone;
    window.UI.openWithFallback(href, { name: r.firstName, how, value, message });
  }

  // ---------- your matches ----------
  const dur = (m) => (m === 0 ? '0 min' : m >= 60 ? `${m / 60} hr` : `${m} min`);

  function renderMatches(mineList) {
    $('#matchesCard').hidden = mineList.length === 0;
    if (!mineList.length) return;
    const cutoff = nowMinutes() - 60;
    let total = 0;
    $('#matchesList').innerHTML = mineList.map((m) => {
      const win = windowOf(m);
      const flex = `${dur(win.before)} earlier to ${dur(win.after)} later`;
      const matches = rides
        .filter((r) => minutesOf(r) >= cutoff && isMutualMatch(m, r))
        .sort((x, y) => minutesOf(x) - minutesOf(y));
      total += matches.length;
      const where = placeOf(m);
      const route = m.direction === 'to' ? `${where} → ${m.airport}` : `${m.airport} → ${where}`;
      return `<div class="match-trip" data-trip="${esc(m.id)}">
        <div class="match-trip-head">
          <div>
            <strong>${m.direction === 'to' ? '✈️ Your departure' : '🌲 Your return'} · ${esc(fmtDateLong(m.date))} · ${esc(fmtTime(m.time))}</strong>
            <div class="count">${esc(route)} · ${matches.length} match${matches.length === 1 ? '' : 'es'} · you're flexible ${flex}</div>
          </div>
          <button class="btn btn-ghost btn-sm" type="button" data-edit="${esc(m.id)}">Edit</button>
        </div>
        ${matches.length
          ? `<div class="rides">${matches.map((r) => rideCard(r, mineList, true, overlapOf(m, r))).join('')}</div>`
          : '<p class="match-none">No matches yet. Check back soon, or share the site so more people post.</p>'}
      </div>`;
    }).join('');
    $('#matchesSub').textContent = total
      ? `${total} ride${total === 1 ? '' : 's'} near the trips you posted. Reach out to split the cost!`
      : '';
    $('#matchesSub').hidden = !total;
    $('#matchesSub').title = 'Only riders whose flexible times overlap yours are shown.';
  }

  async function onListClick(e) {
    const showBtn = e.target.closest('[data-show-contact]');
    if (showBtn) { showContact(showBtn); return; }
    const contactBtn = e.target.closest('[data-contact]');
    if (contactBtn) {
      const r = rides.find((x) => x.id === contactBtn.dataset.ride);
      if (r) contactRider(r, contactBtn.dataset.contact);
      return;
    }
    const edit = e.target.closest('[data-edit]');
    const remove = e.target.closest('[data-remove]');
    if (edit) startEdit(edit.dataset.edit);
    if (remove) {
      const id = remove.dataset.remove;
      if (!confirm('Remove your ride from Cardinal Carpool?')) return;
      remove.disabled = true;
      try {
        await call({ action: 'remove', id, editKey: myRides.get(id).editKey });
        myRides.remove(id);
        if (editingId === id) stopEdit();
        toast('Ride removed.');
        await load();
      } catch (ex) {
        toast(ex.message, true);
        remove.disabled = false;
      }
    }
  }
  listEl.addEventListener('click', onListClick);
  $('#matchesList').addEventListener('click', onListClick);

  // ---------- load ----------
  // Last ride list, kept in this browser so return visits show rides instantly
  // while the fresh list loads in the background.
  const CACHE_KEY = 'cc_rides_cache';
  const CACHE_MAX_AGE = 7 * 24 * 3600 * 1000;
  function readCache() {
    if (DEMO) return null;
    if (isGated() && !session.get()) return null; // signed out of a sign-in-only site: don't show old rides
    try {
      const c = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
      return c && Date.now() - c.at < CACHE_MAX_AGE && Array.isArray(c.rides) ? c.rides : null;
    } catch (e) { return null; }
  }
  function writeCache(list) {
    if (DEMO) return;
    try { localStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), rides: list })); } catch (e) { /* full or blocked */ }
  }

  // ---------- Stanford sign-in ----------
  // When the admin turns it on, the ride list and contact details need a Stanford Google sign-in.
  // Anyone can still post (and edit or remove their own rides); signed-out visitors see just their own rides.
  const GATED_KEY = 'cc_gated';
  let gated = false;
  const isGated = () => { try { return localStorage.getItem(GATED_KEY) === '1'; } catch (e) { return false; } };
  function setGated(on) {
    gated = on;
    try { on ? localStorage.setItem(GATED_KEY, '1') : localStorage.removeItem(GATED_KEY); } catch (e) { /* storage unavailable */ }
    $('#authGate').hidden = !on;
    syncSignOut();
  }
  function syncSignOut() {
    const s = session.get();
    $('#signOut').hidden = !s;
    if (s) $('#signOut').title = `Signed in as ${s.email}`;
  }

  let gsiReady = null;
  function loadGsi() {
    gsiReady = gsiReady || new Promise((resolve, reject) => {
      const tag = document.createElement('script');
      tag.src = 'https://accounts.google.com/gsi/client';
      tag.async = true;
      tag.onload = resolve;
      tag.onerror = () => { gsiReady = null; reject(new Error('Couldn\'t load Google sign-in. Check your connection and try again.')); };
      document.head.appendChild(tag);
    });
    return gsiReady;
  }

  let gateClientId = '';
  async function showGate(clientId) {
    try { localStorage.removeItem(CACHE_KEY); } catch (e) { /* storage unavailable */ }
    const wasGated = gated;
    setGated(true);
    showingCached = false;
    // Just your own upcoming rides (saved in this browser), so you can still edit or remove them.
    const cutoff = nowMinutes() - 60;
    rides = Object.values(myRides.all()).map((m) => m.ride).filter((r) => r && r.date && r.time && minutesOf(r) >= cutoff);
    render();
    $('#count').textContent = 'Sign in to see everyone\'s rides';
    if (wasGated && clientId === gateClientId) return; // already showing the button
    gateClientId = clientId;
    const err = $('#authError');
    err.textContent = '';
    if (!clientId) { err.textContent = 'Sign-in isn\'t available right now.'; return; }
    try {
      await loadGsi();
      google.accounts.id.initialize({ client_id: clientId, callback: onCredential, hd: 'stanford.edu', ux_mode: 'popup' });
      const btn = $('#gsiBtn');
      btn.innerHTML = '';
      google.accounts.id.renderButton(btn, { theme: 'filled_blue', size: 'large', shape: 'pill', text: 'signin_with', width: 260 });
    } catch (ex) {
      err.textContent = ex.message;
    }
  }

  async function onCredential(resp) {
    const err = $('#authError');
    err.textContent = 'Signing you in…';
    try {
      const res = await call({ action: 'login', credential: resp.credential });
      session.set({ token: res.session, email: res.email, name: res.name, expires: res.expires });
      err.textContent = '';
      if (!form.email.value.trim()) { form.email.value = res.email; syncNotify(); }
      if (!form.firstName.value.trim() && res.name) form.firstName.value = res.name;
      gateClientId = '';
      toast(`Signed in as ${res.email}`);
      await load();
    } catch (ex) {
      err.textContent = ex.message;
    }
  }

  $('#signOut').addEventListener('click', () => {
    // Forget rides tied to this Stanford email too, so a shared computer can't edit them after sign-out.
    const s = session.get();
    const email = s && String(s.email || '').toLowerCase();
    if (email) {
      Object.entries(myRides.all()).forEach(([id, m]) => {
        if (m && m.ride && String(m.ride.email || '').toLowerCase() === email) myRides.remove(id);
      });
    }
    session.clear();
    if (window.google && google.accounts) google.accounts.id.disableAutoSelect();
    contacts.clear();
    rides = [];
    toast('Signed out.');
    load();
  });
  syncSignOut();

  let showingCached = false;
  async function load() {
    if (!rides.length) {
      const cached = readCache();
      if (cached) {
        rides = cached;
        showingCached = true;
        render();
        $('#count').textContent += ' · updating…';
      }
    }
    try {
      // Signed in: also fetch the rides posted with your Stanford email, so you can edit them on any device.
      const signedIn = !DEMO && session.get();
      const [res, mine] = await Promise.all([
        call({ action: 'list' }),
        signedIn ? call({ action: 'mine' }).catch(() => null) : null,
      ]);
      if (mine && mine.rides) mine.rides.forEach((m) => myRides.save(m.ride.id, m.editKey, m.ride));
      setGated(false);
      rides = res.rides || [];
      if (res.season && window.Season) window.Season.set(res.season);
      showingCached = false;
      writeCache(rides);
      // forget local edit keys for rides that are gone (removed by an admin or long past)
      const ids = new Set(rides.map((r) => r.id));
      Object.keys(myRides.all()).forEach((id) => { if (!ids.has(id)) myRides.remove(id); });
      render();
    } catch (ex) {
      if (ex.auth) return showGate(ex.clientId);
      if (showingCached) {
        $('#count').textContent = $('#count').textContent.replace(' · updating…', ' · offline copy');
        toast(`Couldn't refresh rides: ${ex.message}`, true);
        return;
      }
      listEl.innerHTML = `<div class="empty"><p><strong>Couldn't load rides.</strong><br>${esc(ex.message)}</p>
        <button class="btn btn-ghost btn-sm" type="button" id="retry">Try again</button></div>`;
      $('#retry').onclick = load;
    }
  }

  // Name/email/phone from your last post, kept on this device even after the ride itself is
  // gone (past, removed, or deleted by an admin), so the form is filled in when you come back.
  const PROFILE_KEY = 'cc_profile';
  function saveProfile(r) {
    if (!r) return;
    const p = { firstName: r.firstName || '', email: r.email || '', phone: r.phone || '' };
    try { localStorage.setItem(PROFILE_KEY, JSON.stringify(p)); } catch (e) { /* storage unavailable */ }
  }
  function loadProfile() {
    try {
      const p = JSON.parse(localStorage.getItem(PROFILE_KEY) || 'null');
      if (p) return p;
    } catch (e) { /* fall through */ }
    // Posted before this existed: start from the last ride still saved here.
    const last = Object.values(myRides.all()).pop();
    if (last && last.ride) { saveProfile(last.ride); return last.ride; }
    return null;
  }
  const profile = loadProfile();
  if (profile) {
    form.firstName.value = profile.firstName || '';
    form.email.value = profile.email || '';
    form.phone.value = profile.phone || '';
  }

  // ---------- "Post my return ride" link from the reminder email ----------
  // #return&name=..&email=..&phone=..&airport=..&loc=..&locOther=..  The details sit after "#",
  // so they never reach a server, and they're cleared from the address bar right away.
  (function prefillFromLink() {
    if (!/^#return(&|$)/.test(location.hash)) return;
    const q = new URLSearchParams(location.hash.slice('#return'.length + 1));
    history.replaceState(null, '', location.pathname + location.search);
    // The email's details replace what this device had filled in (even a blank phone), for this visit only.
    const fromLink = {
      firstName: (q.get('name') || '').slice(0, 40),
      email: (q.get('email') || '').slice(0, 120),
      phone: (q.get('phone') || '').slice(0, 30),
    };
    form.firstName.value = fromLink.firstName;
    form.email.value = fromLink.email;
    form.phone.value = fromLink.phone;
    DIRS.forEach((d) => { dirBox(d).checked = d === 'from'; });
    const airport = form.querySelector(`input[name="from_airport"][value="${CSS.escape(q.get('airport') || '')}"]`);
    if (airport) airport.checked = true;
    const loc = q.get('loc');
    if (loc && [...form.location.options].some((o) => o.value === loc)) {
      form.location.value = loc;
      $('#otherField').hidden = loc !== 'Other';
      if (loc === 'Other') form.locationOther.value = (q.get('locOther') || '').slice(0, 80);
    }
    syncNotify();
    syncDirections();
    try { localStorage.setItem('cc_welcomed', '1'); } catch (e) { /* storage unavailable */ } // skip the welcome popup
    setTimeout(() => {
      $('#postCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
      tripField('from', 'date').focus({ preventScroll: true });
    }, 300);
  })();

  // ---------- first-visit welcome ----------
  // Shown once per device. People who already posted from this browser count as returning.
  const WELCOME_KEY = 'cc_welcomed';
  function maybeWelcome() {
    try {
      if (localStorage.getItem(WELCOME_KEY) || profile || Object.keys(myRides.all()).length) return;
      localStorage.setItem(WELCOME_KEY, '1');
    } catch (e) { return; } // no storage: it would show on every visit, so skip it
    const dlg = $('#shareDialog');
    if (dlg.open) return;
    dlg.innerHTML = `
      <div class="dialog-body welcome" style="position:relative">
        <button class="btn btn-ghost btn-sm dialog-close" type="button" aria-label="Close" data-close>✕</button>
        <div class="welcome-emoji" aria-hidden="true">🚗</div>
        <h2 id="shareTitle">Thanks for using Cardinal Carpool!</h2>
        <p class="sub">Share the site to increase your chances of getting a ride.</p>
        <button class="btn btn-primary btn-block" type="button" id="welcomeShare">Share the site</button>
        <button class="btn btn-ghost btn-block" type="button" data-close style="margin-top:8px">Maybe later</button>
      </div>`;
    dlg.querySelectorAll('[data-close]').forEach((b) => { b.onclick = () => dlg.close(); });
    dlg.querySelector('#welcomeShare').onclick = () => { dlg.close(); window.UI.openShare(); };
    dlg.onclick = (e) => { if (e.target === dlg) dlg.close(); };
    dlg.showModal();
  }

  syncNotify();
  syncDirections();
  syncRange();
  load();
  setTimeout(maybeWelcome, 1200);
  setInterval(() => { if (!document.hidden && !editingId) load(); }, 60000);
})();
