// Admin dashboard. The password is checked by the backend on every request;
// it is kept in sessionStorage only for this tab so you don't retype it.
(function () {
  const { DEMO, esc, minutesOf, fmtTime, isoToMDY, mdyToIso, nowMinutes, todayIso, placeOf, isMatch, call } = window.CC;
  const { toast, initDateField, fillLocations } = window.UI;
  const $ = (sel) => document.querySelector(sel);
  const PW_KEY = 'cc_admin_pw';

  let password = '';
  let rides = [];
  let unsubscribed = new Set(); // emails that clicked Unsubscribe; left out of both exports
  const emailable = (r) => r.type === 'rider' && r.email && !unsubscribed.has(r.email.toLowerCase());

  if (DEMO) $('#demoNote').hidden = false;
  document.querySelectorAll('[data-date-field]').forEach(initDateField);
  fillLocations($('#sLocation'));

  const admin = (action, extra) => call(Object.assign({ action, password }, extra));

  // ---------- login ----------
  async function login(pw) {
    password = pw;
    await admin('adminLogin');
    try { sessionStorage.setItem(PW_KEY, pw); } catch (e) { /* storage unavailable */ }
    $('#loginCard').hidden = true;
    $('#dash').hidden = false;
    $('#logout').hidden = false;
    await refresh();
  }

  $('#loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button');
    btn.disabled = true;
    $('#loginError').textContent = '';
    try {
      await login($('#password').value);
    } catch (ex) {
      $('#loginError').textContent = ex.message;
    } finally {
      btn.disabled = false;
    }
  });

  $('#logout').addEventListener('click', () => {
    try { sessionStorage.removeItem(PW_KEY); } catch (e) { /* storage unavailable */ }
    location.reload();
  });

  // ---------- shuttle ----------
  const sForm = $('#shuttleForm');
  sForm.location.addEventListener('change', () => { $('#sOtherField').hidden = sForm.location.value !== 'Other'; });

  sForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#shuttleError');
    const date = mdyToIso(sForm.date.value.trim());
    const shuttle = {
      direction: sForm.direction.value,
      airport: sForm.airport.value,
      date,
      time: sForm.time.value,
      location: sForm.location.value,
      locationOther: sForm.location.value === 'Other' ? sForm.locationOther.value.trim() : '',
      orderUrl: sForm.orderUrl.value.trim(),
      notes: sForm.notes.value.trim(),
    };
    err.textContent =
      !date ? 'Enter the date as MM/DD/YYYY.' :
      date < todayIso() ? 'That date is in the past.' :
      !shuttle.time ? 'Enter a time.' :
      !shuttle.location ? 'Choose a location.' :
      shuttle.location === 'Other' && !shuttle.locationOther ? 'Say where for "Other".' :
      !/^https:\/\/\S{3,}$/.test(shuttle.orderUrl) ? 'Enter the order form link (starting with https://).' : '';
    if (err.textContent) return;

    const btn = $('#shuttleBtn');
    btn.disabled = true;
    try {
      const res = await admin('adminAddShuttle', { shuttle });
      toast('Shuttle added.');
      sForm.reset();
      $('#sOtherField').hidden = true;
      await refresh();
    } catch (ex) {
      err.textContent = ex.message;
    } finally {
      btn.disabled = false;
    }
  });

  // ---------- table ----------
  async function refresh() {
    const res = await admin('adminList');
    rides = res.rides || [];
    unsubscribed = new Set((res.unsubscribed || []).map((e) => e.toLowerCase()));
    if (res.season && window.Season) window.Season.set(res.season);
    $('#seasonToggle').checked = (window.Season ? window.Season.get() : 'holiday') === 'holiday';
    syncAuth(res.auth);
    render();
  }

  // ---------- site settings ----------
  $('#seasonToggle').addEventListener('change', async (e) => {
    const box = e.target;
    const season = box.checked ? 'holiday' : 'default';
    box.disabled = true;
    try {
      const res = await admin('adminSetSeason', { season });
      if (window.Season) window.Season.set(res.season);
      toast(res.season === 'holiday' ? 'Holiday theme is on for everyone.' : 'Holiday theme is off.');
    } catch (ex) {
      box.checked = !box.checked;
      toast(ex.message, true);
    } finally {
      box.disabled = false;
    }
  });

  function syncAuth(auth) {
    const a = auth || { on: false, clientIdSet: false };
    $('#authToggle').checked = !!a.on;
    $('#authToggle').disabled = !a.clientIdSet && !a.on;
    $('#authNote').hidden = !!a.clientIdSet;
  }
  $('#authToggle').addEventListener('change', async (e) => {
    const box = e.target;
    box.disabled = true;
    try {
      const res = await admin('adminSetAuth', { on: box.checked });
      syncAuth(res.auth);
      toast(res.auth.on ? 'Seeing rides now needs a Stanford sign-in.' : 'Rides are visible to everyone again.');
    } catch (ex) {
      box.checked = !box.checked;
      box.disabled = false;
      toast(ex.message, true);
    }
  });

  function render() {
    const cutoff = nowMinutes() - 60;
    const upcoming = rides.filter((r) => minutesOf(r) >= cutoff);
    $('#statRides').textContent = upcoming.filter((r) => r.type === 'rider').length;
    $('#statShuttles').textContent = upcoming.filter((r) => r.type === 'shuttle').length;

    renderShuttles(cutoff);

    const list = ($('#showPast').checked ? rides : upcoming).filter((r) => r.type === 'rider')
      .sort((a, b) => minutesOf(a) - minutesOf(b));
    if (!list.length) {
      $('#rideRows').innerHTML = '<tr><td colspan="6" class="empty">No rider posts yet.</td></tr>';
      return;
    }
    $('#rideRows').innerHTML = list.map((r) => {
      const past = minutesOf(r) < cutoff;
      const trip = r.direction === 'to' ? `Stanford → ${r.airport}` : `${r.airport} → Stanford`;
      const who = `${esc(r.firstName)}<div class="count">${esc([r.airline, r.source === 'whatsapp' ? 'From WhatsApp' : ''].filter(Boolean).join(' · '))}</div>`;
      const contact = [r.email ? `<a href="mailto:${esc(r.email)}">${esc(r.email)}</a>` : '', esc(r.phone || '')]
        .filter(Boolean).join('<br>');
      return `<tr class="${past ? 'past' : ''}">
        <td><strong>${esc(isoToMDY(r.date))}</strong><div class="count">${esc(fmtTime(r.time))}</div></td>
        <td>${esc(trip)}</td>
        <td>${who}</td>
        <td>${esc(placeOf(r))}</td>
        <td style="overflow-wrap:anywhere">${contact}</td>
        <td><button class="btn btn-danger btn-sm" data-del="${esc(r.id)}">Delete</button></td>
      </tr>`;
    }).join('');
  }
  $('#showPast').addEventListener('change', render);

  // ---------- edit shuttles ----------
  const STATUS_LABELS = [['', 'Seats available'], ['low', 'Low tickets'], ['soldout', 'Sold out']];
  const opt = (v, label, cur) => `<option value="${esc(v)}"${cur === v ? ' selected' : ''}>${esc(label)}</option>`;
  let editingShuttle = null; // id of the shuttle whose edit form is open

  function renderShuttles(cutoff) {
    const list = rides.filter((r) => r.type === 'shuttle' && ($('#showPastShuttles').checked || minutesOf(r) >= cutoff))
      .sort((a, b) => minutesOf(a) - minutesOf(b));
    if (!list.length) {
      $('#shuttleList').innerHTML = '<p class="empty" style="padding:20px 0">No upcoming shuttles. Add one with the form.</p>';
      return;
    }
    $('#shuttleList').innerHTML = list.map((s) => {
      const past = minutesOf(s) < cutoff;
      const trip = s.direction === 'to' ? `${placeOf(s)} → ${s.airport}` : `${s.airport} → ${placeOf(s)}`;
      const statusPick = `<select class="status-pick" data-status="${esc(s.id)}" aria-label="Ticket status">
          ${STATUS_LABELS.map(([v, label]) => opt(v, label, s.status || '')).join('')}</select>`;
      const editing = editingShuttle === s.id;
      return `<div class="shuttle-item${past ? ' past' : ''}${s.status === 'low' ? ' low' : ''}${s.status === 'soldout' ? ' soldout' : ''}" data-id="${esc(s.id)}">
        <div class="shuttle-head">
          <div class="shuttle-sum">
            <strong>${esc(isoToMDY(s.date))} · ${esc(fmtTime(s.time))}</strong>
            <div>${esc(trip)}</div>
            ${s.notes ? `<div class="count">${esc(s.notes)}</div>` : ''}
            ${s.orderUrl ? `<a class="count" href="${esc(s.orderUrl)}" target="_blank" rel="noopener">Ticket link ↗</a>` : ''}
          </div>
          <div class="shuttle-actions">
            ${statusPick}
            <button class="btn btn-ghost btn-sm" type="button" data-edit-shuttle="${esc(s.id)}">${editing ? 'Close' : 'Edit'}</button>
            <button class="btn btn-danger btn-sm" type="button" data-del="${esc(s.id)}">Delete</button>
          </div>
        </div>
        ${editing ? shuttleEditForm(s) : ''}
      </div>`;
    }).join('');
    const form = $('#shuttleList .shuttle-edit');
    if (form) {
      fillLocations(form.location);
      form.location.value = (rides.find((r) => r.id === editingShuttle) || {}).location || '';
      form.location.addEventListener('change', () => { form.querySelector('.other-field').hidden = form.location.value !== 'Other'; });
    }
  }

  function shuttleEditForm(s) {
    return `<form class="shuttle-edit" data-id="${esc(s.id)}" novalidate>
      <div class="row-2">
        <div class="field"><label>Direction</label><select name="direction">
          ${opt('to', 'To airport', s.direction)}${opt('from', 'To Stanford', s.direction)}</select></div>
        <div class="field"><label>Airport</label><select name="airport">
          ${['SFO', 'SJC', 'OAK'].map((a) => opt(a, a, s.airport)).join('')}</select></div>
      </div>
      <div class="row-2">
        <div class="field"><label>Date</label>
          <input type="text" name="date" value="${esc(isoToMDY(s.date))}" placeholder="MM/DD/YYYY" inputmode="numeric" maxlength="10"></div>
        <div class="field"><label>Departure time</label><input type="time" name="time" value="${esc(s.time)}"></div>
      </div>
      <div class="field"><label>Pickup / drop-off location</label><select name="location"></select></div>
      <div class="field other-field"${s.location === 'Other' ? '' : ' hidden'}><label>Where exactly?</label>
        <input type="text" name="locationOther" maxlength="80" value="${esc(s.locationOther || '')}"></div>
      <div class="field"><label>Ticket link</label><input type="url" name="orderUrl" value="${esc(s.orderUrl || '')}"></div>
      <div class="field"><label>Notes (optional)</label><textarea name="notes" maxlength="300">${esc(s.notes || '')}</textarea></div>
      <div class="shuttle-edit-actions">
        <button class="btn btn-primary btn-sm" type="submit">Save changes</button>
        <button class="btn btn-ghost btn-sm" type="button" data-edit-shuttle="${esc(s.id)}">Cancel</button>
      </div>
      <p class="form-error" role="alert"></p>
    </form>`;
  }

  $('#showPastShuttles').addEventListener('change', render);

  $('#shuttleList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-edit-shuttle]');
    if (!btn) return;
    editingShuttle = editingShuttle === btn.dataset.editShuttle ? null : btn.dataset.editShuttle;
    render();
    const form = $('#shuttleList .shuttle-edit');
    if (form) form.time.focus();
  });

  $('#shuttleList').addEventListener('submit', async (e) => {
    const form = e.target.closest('.shuttle-edit');
    if (!form) return;
    e.preventDefault();
    const err = form.querySelector('.form-error');
    const date = mdyToIso(form.date.value.trim());
    const shuttle = {
      direction: form.direction.value,
      airport: form.airport.value,
      date,
      time: form.time.value,
      location: form.location.value,
      locationOther: form.location.value === 'Other' ? form.locationOther.value.trim() : '',
      orderUrl: form.orderUrl.value.trim(),
      notes: form.notes.value.trim(),
    };
    err.textContent =
      !date ? 'Enter the date as MM/DD/YYYY.' :
      !shuttle.time ? 'Enter a time.' :
      !shuttle.location ? 'Choose a location.' :
      shuttle.location === 'Other' && !shuttle.locationOther ? 'Say where for "Other".' :
      !/^https:\/\/\S{3,}$/.test(shuttle.orderUrl) ? 'Enter the ticket link (starting with https://).' : '';
    if (err.textContent) return;
    const save = form.querySelector('[type=submit]');
    save.disabled = true;
    try {
      await admin('adminUpdateShuttle', { id: form.dataset.id, shuttle });
      editingShuttle = null;
      toast('Shuttle updated.');
      await refresh();
    } catch (ex) {
      err.textContent = ex.message;
      save.disabled = false;
    }
  });

  // ---------- CSV exports (built here from the loaded rides) ----------
  const EXPORT_WINDOW = { before: 30, after: 30 };

  function csvCell(v) {
    let s = String(v == null ? '' : v);
    // Keep spreadsheets from treating text as a formula (phone numbers like +1 650… are fine).
    if (/^[=+\-@]/.test(s) && !/^\+?[\d\s().-]+$/.test(s)) s = "'" + s;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  function downloadCsv(name, header, rows) {
    const text = [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n');
    const blob = new Blob(['\ufeff' + text], { type: 'text/csv;charset=utf-8' }); // BOM so Excel reads UTF-8
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${name}-${todayIso()}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  const upcomingRides = () => rides.filter((r) => minutesOf(r) >= nowMinutes() - 60);
  const tripLabel = (r) => (r.direction === 'to' ? 'Leaving Stanford' : 'Returning to Stanford');
  const offsetText = (diff) => (diff === 0 ? 'at the same time'
    : `${Math.abs(diff)} minute${Math.abs(diff) === 1 ? '' : 's'} ${diff < 0 ? 'before' : 'after'}`);

  $('#exportEmails').addEventListener('click', () => {
    const byEmail = new Map();
    rides // past and upcoming: everyone who has ever posted (and not deleted) a ride
      .filter(emailable)
      .sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''))
      .forEach((r) => {
        const key = r.email.toLowerCase();
        const row = byEmail.get(key) || { firstName: r.firstName, email: r.email, trips: 0 };
        row.firstName = r.firstName; // most recent name wins
        row.trips++;
        byEmail.set(key, row);
      });
    const rows = [...byEmail.values()].map((r) => [r.firstName, r.email, r.trips]);
    if (!rows.length) { $('#exportResult').textContent = 'No emails to export yet.'; return; }
    downloadCsv('cardinal-carpool-emails', ['First Name', 'Email', 'Trips'], rows);
    $('#exportResult').textContent = `Exported ${rows.length} email${rows.length === 1 ? '' : 's'}.`;
  });

  $('#exportMatches').addEventListener('click', () => {
    const list = upcomingRides();
    const rows = [];
    list
      .filter(emailable)
      .sort((a, b) => minutesOf(a) - minutesOf(b))
      .forEach((me) => {
        const matches = list
          .filter((o) => isMatch(me, o, EXPORT_WINDOW) && (o.type === 'shuttle' || o.email !== me.email))
          .sort((a, b) => minutesOf(a) - minutesOf(b));
        if (!matches.length) return;
        const first = matches[0]; // soonest (earliest) match
        const diff = minutesOf(first) - minutesOf(me);
        rows.push([
          me.firstName, me.email, tripLabel(me), me.airport, isoToMDY(me.date), fmtTime(me.time), placeOf(me),
          matches.length,
          offsetText(diff),
          first.type === 'shuttle' ? '$5 Shuttle' : first.firstName,
          fmtTime(first.time),
          first.type === 'shuttle' ? (first.orderUrl || '') : [first.email, first.phone].filter(Boolean).join(' / '),
          matches.map((m) => `${m.type === 'shuttle' ? '$5 Shuttle' : m.firstName} (${fmtTime(m.time)}, ${offsetText(minutesOf(m) - minutesOf(me))})`).join('; '),
        ]);
      });
    if (!rows.length) { $('#exportResult').textContent = 'No riders with a match within ±30 minutes yet.'; return; }
    downloadCsv('cardinal-carpool-matches', [
      'First Name', 'Email', 'Trip', 'Airport', 'Date', 'Time', 'Pickup/Drop-off',
      'Match Count', 'Soonest Match Offset', 'Soonest Match Name', 'Soonest Match Time', 'Soonest Match Contact', 'All Matches',
    ], rows);
    $('#exportResult').textContent = `Exported ${rows.length} trip${rows.length === 1 ? '' : 's'} with a match.`;
  });

  $('#shuttleList').addEventListener('change', async (e) => {
    const pick = e.target.closest('[data-status]');
    if (!pick) return;
    const r = rides.find((x) => x.id === pick.dataset.status);
    const before = (r && r.status) || '';
    pick.disabled = true;
    try {
      await admin('adminSetStatus', { id: pick.dataset.status, status: pick.value });
      if (r) r.status = pick.value;
      const item = pick.closest('.shuttle-item');
      if (item) {
        item.classList.toggle('low', pick.value === 'low');
        item.classList.toggle('soldout', pick.value === 'soldout');
      }
      toast(pick.value === 'soldout' ? 'Marked sold out.' : pick.value === 'low' ? 'Marked low tickets.' : 'Marked seats available.');
    } catch (ex) {
      pick.value = before;
      toast(ex.message, true);
    } finally {
      pick.disabled = false;
    }
  });

  const onDelete = async (e) => {
    const del = e.target.closest('[data-del]');
    if (!del) return;
    const r = rides.find((x) => x.id === del.dataset.del);
    if (!confirm(`Delete ${r && r.type === 'shuttle' ? 'this shuttle' : `${r ? r.firstName + "'s" : 'this'} ride`}?`)) return;
    del.disabled = true;
    try {
      await admin('adminDelete', { id: del.dataset.del });
      toast('Deleted.');
      await refresh();
    } catch (ex) {
      toast(ex.message, true);
      del.disabled = false;
    }
  };
  $('#rideRows').addEventListener('click', onDelete);
  $('#shuttleList').addEventListener('click', onDelete);

  // ---------- resume session ----------
  let saved = '';
  try { saved = sessionStorage.getItem(PW_KEY) || ''; } catch (e) { /* storage unavailable */ }
  if (saved) login(saved).catch(() => { try { sessionStorage.removeItem(PW_KEY); } catch (e) { /* ignore */ } });
  // ---------- import from WhatsApp ----------
  // Paste messages, review what was found (fix or untick anything), then add. Parsing is in whatsapp.js.
  let drafts = [];
  const LOC_OPTIONS = window.CC.LOCATIONS.concat(['Other']);

  $('#waOpen').addEventListener('click', () => {
    const panel = $('#waPanel');
    panel.hidden = !panel.hidden;
    $('#waOpen').textContent = panel.hidden ? 'Import from WhatsApp' : 'Close import';
    if (!panel.hidden) $('#waText').focus();
  });

  $('#waFind').addEventListener('click', () => {
    drafts = window.WhatsAppImport.parse($('#waText').value);
    renderDrafts();
  });

  function renderDrafts() {
    const ready = drafts.filter((d) => d.ok).length;
    $('#waSummary').textContent = drafts.length
      ? `Found ${drafts.length} ride${drafts.length === 1 ? '' : 's'}. ${ready} ready to add; the others need a fix (shown in orange) or can be unticked.`
      : 'No rides found. Messages need an airport (SFO, SJC or OAK) to count as a ride.';
    $('#waActions').hidden = !drafts.length;
    $('#waList').innerHTML = drafts.map((d, i) => `
      <div class="wa-item${d.ok ? '' : ' needs-fix'}" data-i="${i}">
        <label class="wa-pick"><input type="checkbox" data-f="pick"${d.ok ? ' checked' : ''}> Add</label>
        <blockquote class="wa-msg">${esc(d.message)}</blockquote>
        ${d.warnings.length ? `<div class="wa-warn">${d.warnings.map(esc).join(' · ')}</div>` : ''}
        <div class="wa-grid">
          <label>Name<input data-f="firstName" value="${esc(d.firstName)}" maxlength="40" placeholder="First name"></label>
          <label>Phone<input data-f="phone" value="${esc(d.phone)}" maxlength="30" placeholder="+1 650 555 0123"></label>
          <label>Trip<select data-f="direction">${opt('to', 'To airport', d.direction)}${opt('from', 'To campus', d.direction)}</select></label>
          <label>Airport<select data-f="airport">${['SFO', 'SJC', 'OAK'].map((a) => opt(a, a, d.airport)).join('')}</select></label>
          <label>Date<input type="date" data-f="date" value="${esc(d.date)}"></label>
          <label>Time<input type="time" data-f="time" value="${esc(d.time)}"></label>
          <label>Dorm<select data-f="location">${LOC_OPTIONS.map((l) => opt(l, l, d.location)).join('')}</select></label>
          <label${d.location === 'Other' ? '' : ' hidden'} data-other>Where<input data-f="locationOther" value="${esc(d.locationOther)}" maxlength="80"></label>
        </div>
      </div>`).join('');
  }

  // Edits in the preview go straight into the draft.
  $('#waList').addEventListener('input', (e) => {
    const item = e.target.closest('.wa-item');
    const f = e.target.dataset.f;
    if (!item || !f) return;
    const d = drafts[item.dataset.i];
    if (f === 'pick') return;
    d[f] = e.target.value;
    if (f === 'location') item.querySelector('[data-other]').hidden = d.location !== 'Other';
    // Fixing the missing pieces makes it ready, and ticks it.
    const ready = d.firstName.trim() && d.phone.trim() && d.time && d.date >= todayIso();
    item.classList.toggle('needs-fix', !ready);
    if (ready && !d.ok) item.querySelector('[data-f="pick"]').checked = true;
    d.ok = !!ready;
  });

  $('#waAdd').addEventListener('click', async () => {
    const picked = [...document.querySelectorAll('#waList .wa-item')]
      .filter((el) => el.querySelector('[data-f="pick"]').checked)
      .map((el) => drafts[el.dataset.i]);
    if (!picked.length) return toast('Tick at least one ride to add.', true);
    const btn = $('#waAdd');
    btn.disabled = true;
    try {
      const res = await admin('adminImportRides', {
        rides: picked.map(({ firstName, phone, direction, airport, date, time, location, locationOther, airline }) => (
          { firstName: firstName.trim(), phone: phone.trim(), direction, airport, date, time, location, locationOther: location === 'Other' ? (locationOther || 'Campus') : '', airline })),
      });
      const problems = res.skipped.filter((x) => x.reason !== 'Already listed');
      const dupes = res.skipped.length - problems.length;
      toast(`Added ${res.added.length} ride${res.added.length === 1 ? '' : 's'}.` + (dupes ? ` ${dupes} already listed.` : ''));
      // Keep only the rides that failed, with the reason, so they can be fixed and retried.
      drafts = problems.map((x) => Object.assign({}, picked[x.i], { ok: false, warnings: [x.reason] }));
      renderDrafts();
      if (!drafts.length) { $('#waText').value = ''; $('#waSummary').textContent = `Done: ${res.added.length} added${dupes ? `, ${dupes} skipped (already listed)` : ''}.`; }
      await refresh();
    } catch (ex) {
      toast(ex.message, true);
    } finally {
      btn.disabled = false;
    }
  });
})();
