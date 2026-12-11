/**
 * שרת ההרשמה למפגשי אימון אישי – תוכנית רקיע
 * מודבק בתוך Google Sheet (Extensions → Apps Script). ראו README.md.
 *
 * דרוש: Services → "+" → Google Calendar API (שירות מתקדם, בשם Calendar).
 *
 * ביטול מפגש: מסמנים שורה בגיליון Bookings → תפריט "מפגשים" → "ביטול המפגש בשורה המסומנת".
 * (גם מחיקת האירוע מהיומן עובדת – הסנכרון ישחרר את המועד תוך 15 דקות.)
 */

const CONFIG = {
  CLIENT_ID: '534010978875-ruq19hl5k9tgfi2rc678gm4qrrnv7989.apps.googleusercontent.com',
  SITE_URL: 'https://themagtri.github.io/rakia-booking/',
  CALENDAR_ID: 'primary',
  TIMEZONE: 'Asia/Jerusalem',
  MEETING_TITLE: 'מפגש אימון אישי – תוכנית רקיע',
  OWNER_NAME: 'לורן זילברשטיין',
  DURATION_MINUTES: 50,       // אורך מפגש
  MIN_MINUTES_AHEAD: 60,      // עד כמה דקות לפני מועד עוד אפשר להירשם
  NOTIFY_OWNER: true,         // אימייל אליך על כל הרשמה חדשה
  OWNER_WA_NUDGE: true        // יום לפני כל מפגש: אימייל אליך עם כפתור לשליחת תזכורת בוואטסאפ
};

const SHEET_NAME = 'Bookings';
const HEADERS = ['id', 'createdAt', 'email', 'name', 'date', 'time', 'eventId', 'meetLink',
  'status', 'reminder24', 'reminder2', 'cancelledAt'];
const COL = {};
HEADERS.forEach((h, i) => (COL[h] = i + 1));

// טבלת המשתתפים: נמלאת פעם אחת לכל אימייל, בהרשמה הראשונה
const PEOPLE_SHEET = 'Participants';
const PEOPLE_HEADERS = ['email', 'fullName', 'phone', 'googleName', 'createdAt'];

// המועדים הפתוחים: נפתחים ונסגרים מהאתר במצב ניהול (שעון ישראל)
// רשימת כל הסטודנטים בתוכנית (מודבקת ידנית), כדי לדעת מי עוד לא נרשם
const ROSTER_SHEET = 'Students';
const ROSTER_HEADERS = ['fullName', 'phone', 'email', 'institution'];

const SLOTS_SHEET = 'Slots';
const SLOTS_HEADERS = ['date', 'time', 'createdAt'];

/* ================= Web App ================= */

function doGet() {
  return json_({ ok: true, service: 'booking' });
}

function doPost(e) {
  let body;
  try { body = JSON.parse(e.postData.contents); } catch (err) { return json_({ ok: false, error: 'bad_request' }); }

  try {
    switch (body.action) {
      case 'init':
      case 'mine': {
        const user = verify_(body.idToken);
        if (!user) return json_({ ok: false, error: 'auth' });
        const active = activeBookings_();
        const people = participants_();
        const me = people[user.email];
        const res = {
          ok: true,
          duration: CONFIG.DURATION_MINUTES,
          slots: futureSlots_(),
          taken: takenSlots_(active),
          profile: me ? { fullName: me.fullName, phone: me.phone } : null,
          bookings: active.filter(b => b.email === user.email)
            .map(b => ({ date: b.date, time: b.time, meetLink: b.meetLink }))
        };
        if (user.email === ownerEmail_()) {
          // תצוגת בעלים: כל המפגשים הקרובים
          // כל המפגשים מהיום והלאה (לפי שעון ישראל) – כולל מפגשים של היום שכבר הסתיימו
          const todayIL = Utilities.formatDate(new Date(), CONFIG.TIMEZONE, 'yyyy-MM-dd');
          res.isOwner = true;
          res.all = active.filter(b => b.date >= todayIL)
            .sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time))
            .map(b => ({
              name: b.name, email: b.email, phone: people[b.email] ? people[b.email].phone : '',
              date: b.date, time: b.time, meetLink: b.meetLink
            }));
          // רשימת המשתתפים, לקביעת מפגש בשביל מישהו שכבר נרשם בעבר
          res.people = Object.keys(people).map(em => ({ email: em, fullName: people[em].fullName, phone: people[em].phone }))
            .sort((a, b) => a.fullName.localeCompare(b.fullName, 'he'));
        }
        return json_(res);
      }
      case 'book':
        return json_(book_(body));
      case 'ownerBook':
        return json_(ownerBook_(body));
      case 'missing':
        return json_(missing_(body));
      case 'markExternal':
        return json_(markExternal_(body));
      case 'addSlots':
        return json_(addSlots_(body));
      case 'removeSlots':
        return json_(removeSlots_(body));
      case 'cancelBooking':
        return json_(ownerCancel_(body));
      case 'report': {
        // הפקת דו"ח חודשי מהאתר (רק לבעלים)
        const auth = requireOwner_(body);
        if (auth.error) return json_({ ok: false, error: auth.error });
        const mk = String(body.month || '');
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(mk)) return json_({ ok: false, error: 'bad_request' });
        const r = createMonthlyReport_(mk, true);
        return json_({ ok: true, url: r.url, count: r.count, total: r.total, excluded: r.excluded, message: r.message });
      }
      default:
        return json_({ ok: false, error: 'bad_request' });
    }
  } catch (err) {
    console.error(err);
    return json_({ ok: false, error: 'server' });
  }
}

function book_(body) {
  const user = verify_(body.idToken);
  if (!user) return { ok: false, error: 'auth' };
  return createBooking_({ email: user.email, googleName: user.name, date: body.date, time: body.time,
    fullName: body.fullName, phone: body.phone, byOwner: false });
}

/** קביעת מפגש על ידי המנהלת בשביל מישהו אחר (משתתף קיים או חדש) */
function ownerBook_(body) {
  const auth = requireOwner_(body);
  if (auth.error) return { ok: false, error: auth.error };
  const email = String(body.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, error: 'email' };
  return createBooking_({ email: email, googleName: '', date: body.date, time: body.time,
    fullName: body.fullName, phone: body.phone, byOwner: true });
}

function cleanProfile_(fullName, phone) {
  fullName = String(fullName || '').trim().replace(/\s+/g, ' ').slice(0, 80);
  phone = String(phone || '').trim().slice(0, 30);
  if (fullName.split(' ').length < 2 || !/^[+\d][\d\s\-()]*$/.test(phone) || phone.replace(/\D/g, '').length < 9) return null;
  return { fullName: fullName, phone: phone };
}

function createBooking_(o) {
  const date = String(o.date || '');
  const time = String(o.time || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) return { ok: false, error: 'invalid' };

  const avail = availability_();
  if (!(avail.slots[date] || []).includes(time)) return { ok: false, error: 'invalid' };

  const start = slotStart_(date, time);
  const minutesAhead = (start.getTime() - Date.now()) / 60000;
  // נרשמים: לפחות שעה מראש. המנהלת: כל מועד שעוד לא עבר
  if (minutesAhead < (o.byOwner ? 0 : CONFIG.MIN_MINUTES_AHEAD)) return { ok: false, error: 'past' };
  const end = new Date(start.getTime() + CONFIG.DURATION_MINUTES * 60000);

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const active = activeBookings_();
    if (active.some(b => b.date === date && b.time === time)) return { ok: false, error: 'taken' };
    const month = date.slice(0, 7);
    // מפגש אחד בחודש – המנהלת יכולה לקבוע גם מעבר למגבלה
    if (!o.byOwner && active.some(b => b.email === o.email && b.date.slice(0, 7) === month)) return { ok: false, error: 'limit' };

    // משתתף חדש: חובה שם מלא וטלפון, ונשמרים בטבלת המשתתפים
    let person = participants_()[o.email];
    const isNew = !person;
    if (!person) {
      const p = cleanProfile_(o.fullName, o.phone);
      if (!p) return { ok: false, error: 'profile' };
      appendRow_(peopleSheet_(), [o.email, p.fullName, p.phone, o.googleName || (o.byOwner ? '(נוסף על ידי המנהלת)' : ''), new Date()], [0, 1, 2, 3]);
      person = p;
    }
    const name = person.fullName;

    const id = Utilities.getUuid();
    // אירוע ביומן שלך + הזמנה ליומן של המשתתף + קישור Google Meet
    const event = Calendar.Events.insert({
      summary: CONFIG.MEETING_TITLE + ' – ' + name,
      description: (o.byOwner ? 'מפגש שנקבע על ידי ' + CONFIG.OWNER_NAME + '.' : 'מפגש שנקבע דרך אתר ההרשמה.') +
        '\nלשינוי מועד או לביטול יש לפנות ללורן בוואטסאפ, לא יאוחר מ-24 שעות לפני מועד המפגש.',
      start: { dateTime: start.toISOString(), timeZone: CONFIG.TIMEZONE },
      end: { dateTime: end.toISOString(), timeZone: CONFIG.TIMEZONE },
      attendees: [
        { email: o.email, displayName: name },
        // גם את/ה ברשימת המשתתפים, ממתין/ה לאישור ידני ("כן") ביומן
        { email: ownerEmail_(), displayName: CONFIG.OWNER_NAME, responseStatus: 'needsAction' }
      ],
      conferenceData: { createRequest: { requestId: id, conferenceSolutionKey: { type: 'hangoutsMeet' } } },
      reminders: { useDefault: true }
    }, CONFIG.CALENDAR_ID, { conferenceDataVersion: 1, sendUpdates: 'none' });   // בלי אימייל נפרד מ-Google

    const meetLink = event.hangoutLink || '';
    appendRow_(sheet_(), [
      id, new Date(), o.email, name, date, time, event.id, meetLink, 'active',
      minutesAhead <= 24 * 60 ? 'skip' : '',   // נקבע פחות מיום מראש – בלי תזכורת של 24 שעות
      minutesAhead <= 2 * 60 ? 'skip' : '',    // פחות משעתיים מראש – בלי תזכורת של שעתיים
      o.byOwner ? 'נקבע על ידי המנהלת' : ''
    ], [0, 2, 3, 4, 5, 6, 7, 8]);
    SpreadsheetApp.flush();

    const b = {
      email: o.email, name: name, phone: person.phone, date: date, time: time,
      meetLink: meetLink, duration: CONFIG.DURATION_MINUTES,
      iCalUID: event.iCalUID || '', eventLink: event.htmlLink || '', seq: event.sequence || 0
    };
    sendConfirmation_(b);
    if (CONFIG.NOTIFY_OWNER && !o.byOwner) {
      b.isNew = isNew;
      b.sheetUrl = SpreadsheetApp.getActiveSpreadsheet().getUrl();
      sendOwnerNotice_(b);
    }
    return { ok: true, booking: { date: date, time: time, meetLink: meetLink, name: name, email: o.email, phone: person.phone } };
  } finally {
    lock.releaseLock();
  }
}

/* ================= מי עוד לא נרשם החודש (רק לבעלים) ================= */

function rosterSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(ROSTER_SHEET);
  if (!sh) {
    sh = ss.insertSheet(ROSTER_SHEET);
    sh.appendRow(ROSTER_HEADERS);
    sh.setFrozenRows(1);
    sh.getRange('B:B').setNumberFormat('@');
  }
  return sh;
}

/** מספר טלפון להשוואה: 9 הספרות האחרונות, בלי 0 או 972 בהתחלה */
function phoneKey_(p) {
  let d = String(p || '').replace(/\D/g, '');
  if (d.indexOf('972') === 0) d = d.slice(3);
  d = d.replace(/^0+/, '');
  return d.slice(-9);
}

function readRoster_() {
  const values = rosterSheet_().getDataRange().getValues();
  if (values.length < 2) return [];
  const head = values[0].map(h => String(h).trim().toLowerCase());
  const col = (names, fallback) => {
    for (let i = 0; i < head.length; i++) if (names.some(n => head[i].indexOf(n) >= 0)) return i;
    return fallback;
  };
  const cName = col(['fullname', 'name', 'שם'], 0), cPhone = col(['phone', 'טלפון'], 1),
    cEmail = col(['email', 'mail', 'מייל', 'דואר'], 2), cInst = col(['institution', 'מוסד'], 3);
  const out = [];
  for (let i = 1; i < values.length; i++) {
    const r = values[i];
    const name = String(r[cName] || '').trim();
    if (!name) continue;
    out.push({ name: name, phone: String(r[cPhone] || '').trim(), email: String(r[cEmail] || '').trim().toLowerCase(),
      institution: cInst < r.length ? String(r[cInst] || '').trim() : '' });
  }
  return out;
}

function missing_(body) {
  const auth = requireOwner_(body);
  if (auth.error) return { ok: false, error: auth.error };
  let mk = String(body.month || '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(mk)) mk = Utilities.formatDate(new Date(), CONFIG.TIMEZONE, 'yyyy-MM');

  const people = participants_();
  const all = allBookings_().filter(b => b.date.slice(0, 7) === mk);
  const keysOf = (email) => {
    if (email.indexOf('tel:') === 0) return ['p' + email.slice(4)];
    const k = [email];
    if (people[email] && people[email].phone) k.push('p' + phoneKey_(people[email].phone));
    return k;
  };
  const booked = new Set(), cancelled = new Set();
  all.forEach(b => keysOf(b.email).forEach(k => (BOOKED_STATUS_[b.status] ? booked : cancelled).add(k)));
  const registered = new Set();
  Object.keys(people).forEach(em => keysOf(em).forEach(k => registered.add(k)));

  const roster = readRoster_();
  // אם יש רשימת סטודנטים – בודקים אותה. אחרת: כל מי שנרשם פעם ואין לו מפגש החודש.
  const candidates = roster.length ? roster : Object.keys(people).map(em =>
    ({ name: people[em].fullName, phone: people[em].phone, email: em, institution: '' }));

  const list = [];
  candidates.forEach(c => {
    const keys = [];
    if (c.email) keys.push(c.email);
    if (phoneKey_(c.phone)) keys.push('p' + phoneKey_(c.phone));
    if (keys.some(k => booked.has(k))) return;
    list.push({
      name: c.name, phone: c.phone, email: c.email, institution: c.institution,
      registered: keys.some(k => registered.has(k)),
      cancelled: keys.some(k => cancelled.has(k))
    });
  });
  list.sort((a, b) => a.name.localeCompare(b.name, 'he'));
  return { ok: true, month: mk, rosterSize: roster.length, total: candidates.length, missing: list };
}

// סטטוסים שנחשבים "יש מפגש החודש". external = נקבע מחוץ לאתר וסומן ידנית מרשימת "מי עוד לא נרשם"
const BOOKED_STATUS_ = { active: true, external: true, late: true, noshow: true };

/** סימון ידני: הסטודנט/ית קבע/ה מפגש בדרך אחרת. נרשמת שורה בטבלת המפגשים (בלי יומן, בלי תזכורות) */
function markExternal_(body) {
  const auth = requireOwner_(body);
  if (auth.error) return { ok: false, error: auth.error };
  const date = String(body.date || ''), time = String(body.time || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return { ok: false, error: 'invalid' };
  const name = String(body.name || '').trim().replace(/\s+/g, ' ').slice(0, 80);
  if (!name) return { ok: false, error: 'invalid' };
  let email = String(body.email || '').trim().toLowerCase();
  const phone = String(body.phone || '').trim().slice(0, 30);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) email = '';
  if (!email && !phoneKey_(phone)) return { ok: false, error: 'invalid' };

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    if (email && !participants_()[email]) {
      appendRow_(peopleSheet_(), [email, name, phone, '(סומן ידנית)', new Date()], [0, 1, 2, 3]);
    }
    appendRow_(sheet_(), [
      Utilities.getUuid(), new Date(), email || ('tel:' + phoneKey_(phone)), name, date, time, '', '', 'external',
      'skip', 'skip', '', 'נקבע מחוץ לאתר (סומן ידנית)'
    ], [0, 2, 3, 4, 5, 6, 7, 8]);
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
  return { ok: true };
}

/* ================= אימות משתמש Google ================= */

function verify_(idToken) {
  if (!idToken) return null;
  // מהירות: אימות שכבר נעשה נשמר בזיכרון של השרת עד שתוקף הכניסה פג (עד שעה)
  const cache = CacheService.getScriptCache();
  const key = 'tok_' + Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, idToken)).slice(0, 40);
  const hit = cache.get(key);
  if (hit) {
    const u = JSON.parse(hit);
    if (u.exp * 1000 > Date.now()) return { email: u.email, name: u.name };
  }
  const user = verifyRemote_(idToken);
  if (user) {
    const ttl = Math.min(3500, Math.floor(user.exp - Date.now() / 1000));
    if (ttl > 30) cache.put(key, JSON.stringify(user), ttl);
    return { email: user.email, name: user.name };
  }
  return null;
}

function verifyRemote_(idToken) {
  const res = UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(idToken),
    { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) return null;
  const info = JSON.parse(res.getContentText());
  if (info.aud !== CONFIG.CLIENT_ID) return null;
  if (String(info.email_verified) !== 'true') return null;
  if (Number(info.exp) * 1000 < Date.now()) return null;
  return { email: String(info.email).toLowerCase(), name: info.name || info.email, exp: Number(info.exp) };
}

function ownerEmail_() { return String(Session.getEffectiveUser().getEmail()).toLowerCase(); }

/* ================= נתונים ================= */

function sheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) {
    sh = ss.insertSheet(SHEET_NAME);
    sh.appendRow(HEADERS);
    sh.setFrozenRows(1);
    sh.getRange('E:F').setNumberFormat('@');
  }
  return sh;
}

function peopleSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(PEOPLE_SHEET);
  if (!sh) {
    sh = ss.insertSheet(PEOPLE_SHEET);
    sh.appendRow(PEOPLE_HEADERS);
    sh.setFrozenRows(1);
    sh.getRange('C:C').setNumberFormat('@');   // שומר את ה-0 בתחילת מספר הטלפון
  }
  return sh;
}

/** מחזיר { email: { fullName, phone } } */
function participants_() {
  const values = peopleSheet_().getDataRange().getValues();
  const out = {};
  for (let i = 1; i < values.length; i++) {
    const email = String(values[i][0]).toLowerCase();
    let phone = String(values[i][2]).trim();
    if (/^5\d{8}$/.test(phone)) phone = '0' + phone;   // ה-0 שנעלם כש-Sheets שמר את המספר כמספר
    if (email) out[email] = { fullName: String(values[i][1]), phone: phone };
  }
  return out;
}

function allBookings_() {
  const values = sheet_().getDataRange().getValues();
  const out = [];
  for (let i = 1; i < values.length; i++) {
    const r = values[i];
    if (!r[0]) continue;
    out.push({
      row: i + 1, id: r[0], email: String(r[COL.email - 1]).toLowerCase(), name: r[COL.name - 1],
      date: normDate_(r[COL.date - 1]), time: normTime_(r[COL.time - 1]),
      eventId: r[COL.eventId - 1], meetLink: r[COL.meetLink - 1], status: r[COL.status - 1],
      reminder24: r[COL.reminder24 - 1], reminder2: r[COL.reminder2 - 1]
    });
  }
  return out;
}

function activeBookings_() { return allBookings_().filter(b => b.status === 'active'); }

function takenSlots_(active) {
  const today = Utilities.formatDate(new Date(), CONFIG.TIMEZONE, 'yyyy-MM-dd');
  return (active || activeBookings_()).filter(b => b.date >= today).map(b => b.date + ' ' + b.time);
}

function availability_() {
  return { durationMinutes: CONFIG.DURATION_MINUTES, slots: readSlots_() };
}

/* ---------- מועדים פתוחים (גיליון Slots) ---------- */

function slotsSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SLOTS_SHEET);
  if (!sh) {
    sh = ss.insertSheet(SLOTS_SHEET);
    sh.appendRow(SLOTS_HEADERS);
    sh.setFrozenRows(1);
    sh.getRange('A:B').setNumberFormat('@');
  }
  return sh;
}

/** { "YYYY-MM-DD": ["HH:mm", ...] } */
function readSlots_() {
  const values = slotsSheet_().getDataRange().getValues();
  const out = {};
  for (let i = 1; i < values.length; i++) {
    const d = normDate_(values[i][0]), t = normTime_(values[i][1]);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !/^\d{2}:\d{2}$/.test(t)) continue;
    (out[d] = out[d] || []).push(t);
  }
  Object.keys(out).forEach(d => { out[d] = Array.from(new Set(out[d])).sort(); });
  return out;
}

function futureSlots_() {
  const today = Utilities.formatDate(new Date(), CONFIG.TIMEZONE, 'yyyy-MM-dd');
  const all = readSlots_(), out = {};
  Object.keys(all).forEach(d => { if (d >= today) out[d] = all[d]; });
  return out;
}

function requireOwner_(body) {
  const user = verify_(body.idToken);
  if (!user) return { error: 'auth' };
  if (user.email !== ownerEmail_()) return { error: 'forbidden' };
  return { user: user };
}

function cleanSlotList_(list) {
  const out = [];
  (Array.isArray(list) ? list : []).slice(0, 1000).forEach(x => {
    const d = String((x || [])[0] || ''), t = String((x || [])[1] || '');
    if (/^\d{4}-\d{2}-\d{2}$/.test(d) && /^([01]\d|2[0-3]):[0-5]\d$/.test(t)) out.push([d, t]);
  });
  return out;
}

/** פתיחת מועדים (רק לבעלים). slots: [["YYYY-MM-DD","HH:mm"], ...] בשעון ישראל */
function addSlots_(body) {
  const auth = requireOwner_(body);
  if (auth.error) return { ok: false, error: auth.error };
  const list = cleanSlotList_(body.slots);
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const existing = readSlots_();
    const now = Date.now();
    const seen = {};
    const rows = [];
    let skipped = 0;
    list.forEach(([d, t]) => {
      const key = d + ' ' + t;
      if (seen[key] || (existing[d] || []).includes(t) || slotStart_(d, t).getTime() <= now) { skipped++; return; }
      seen[key] = true;
      rows.push([d, t, new Date()]);
    });
    if (rows.length) {
      const sh = slotsSheet_();
      sh.getRange(sh.getLastRow() + 1, 1, rows.length, 3).setNumberFormats(rows.map(() => ['@', '@', 'General'])).setValues(rows);
    }
    return { ok: true, added: rows.length, skipped: skipped, slots: futureSlots_() };
  } finally {
    lock.releaseLock();
  }
}

/** סגירת מועדים פנויים (רק לבעלים). מועד שכבר נקבע בו מפגש לא נמחק. */
function removeSlots_(body) {
  const auth = requireOwner_(body);
  if (auth.error) return { ok: false, error: auth.error };
  const remove = {};
  cleanSlotList_(body.slots).forEach(([d, t]) => (remove[d + ' ' + t] = true));
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const booked = {};
    activeBookings_().forEach(b => (booked[b.date + ' ' + b.time] = true));
    const sh = slotsSheet_();
    const values = sh.getDataRange().getValues();
    const keep = [];
    let removed = 0, keptBooked = 0;
    for (let i = 1; i < values.length; i++) {
      const d = normDate_(values[i][0]), t = normTime_(values[i][1]);
      const key = d + ' ' + t;
      if (remove[key] && !booked[key]) { removed++; continue; }
      if (remove[key]) keptBooked++;
      keep.push([d, t, values[i][2]]);
    }
    if (values.length > 1) sh.getRange(2, 1, values.length - 1, 3).clearContent();
    if (keep.length) {
      sh.getRange(2, 1, keep.length, 3).setNumberFormats(keep.map(() => ['@', '@', 'General'])).setValues(keep);
    }
    return { ok: true, removed: removed, keptBooked: keptBooked, slots: futureSlots_() };
  } finally {
    lock.releaseLock();
  }
}

// Google Sheets לפעמים הופך טקסט כמו "2026-11-25" או "18:00" לערך תאריך/שעה.
// קוראים אותו בחזרה לפי אזור הזמן של הגיליון עצמו, כדי לקבל בדיוק את מה שנכתב.
let SHEET_TZ_ = null;
function sheetTz_() { return SHEET_TZ_ || (SHEET_TZ_ = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone()); }
function normDate_(v) { return v instanceof Date ? Utilities.formatDate(v, sheetTz_(), 'yyyy-MM-dd') : String(v).trim(); }
function normTime_(v) { return v instanceof Date ? Utilities.formatDate(v, sheetTz_(), 'HH:mm') : String(v).trim(); }

/** הוספת שורה, כשהעמודות שב-textCols נשמרות כטקסט בלבד (בלי המרה אוטומטית לתאריך/מספר) */
function appendRow_(sh, row, textCols) {
  const r = sh.getLastRow() + 1;
  const fmts = row.map((_, i) => (textCols.indexOf(i) >= 0 ? '@' : 'General'));
  sh.getRange(r, 1, 1, row.length).setNumberFormats([fmts]).setValues([row]);
}
function slotStart_(date, time) { return Utilities.parseDate(date + ' ' + time, CONFIG.TIMEZONE, 'yyyy-MM-dd HH:mm'); }

function hebDate_(date) {
  const d = slotStart_(date, '12:00');
  const days = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'];
  const dow = Number(Utilities.formatDate(d, CONFIG.TIMEZONE, 'u')) % 7; // u: 1=שני ... 7=ראשון
  return 'יום ' + days[dow] + ', ' + Utilities.formatDate(d, CONFIG.TIMEZONE, 'd.M.yyyy');
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/* ================= אימיילים ================= */

const SENDER_NAME = 'לורן זילברשטיין · תוכנית רקיע';

const E_ = {
  bg: '#f2efe9', card: '#ffffff', ink: '#28322e', soft: '#4a5651', muted: '#8a928e', line: '#ebe6dd',
  accent: '#5d7d6f', accentDark: '#4b685b', tint: '#f1f5f2', sand: '#f7f2e8', sandLine: '#c9b98f',
  font: "'Assistant','Segoe UI','Helvetica Neue',Arial,sans-serif"
};

const HEB_DAYS_ = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'];
const HEB_MONTHS_ = ['ינואר', 'פברואר', 'מרץ', 'אפריל', 'מאי', 'יוני', 'יולי', 'אוגוסט', 'ספטמבר', 'אוקטובר', 'נובמבר', 'דצמבר'];

/** "יום חמישי, 3 בדצמבר 2026" */
function hebDateLong_(date) {
  const p = date.split('-').map(Number);
  const d = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
  return 'יום ' + HEB_DAYS_[d.getUTCDay()] + ', ' + p[2] + ' ב' + HEB_MONTHS_[p[1] - 1] + ' ' + p[0];
}

/** "3 בדצמבר" */
function hebDateShort_(date) {
  const p = date.split('-').map(Number);
  return p[2] + ' ב' + HEB_MONTHS_[p[1] - 1];
}

/** "10:00–10:50" */
function timeRange_(time, minutes) {
  const t = time.split(':').map(Number);
  const end = t[0] * 60 + t[1] + (minutes || 50);
  const pad = n => String(n).padStart(2, '0');
  return '<span dir="ltr">' + time + '–' + pad(Math.floor(end / 60) % 24) + ':' + pad(end % 60) + '</span>';
}

function esc_(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function durationMin_() { return CONFIG.DURATION_MINUTES; }

/**
 * תבנית אחידה לכל האימיילים.
 * o: { preheader, eyebrow, title, paragraphs[], details[[label, html]], button{href,text}, buttonNote, note{title,html}, small[], signature }
 */
function emailLayout_(o) {
  const E = E_;
  const para = h => '<p style="margin:0 0 14px;font-size:16px;line-height:1.75;color:' + E.soft + '">' + h + '</p>';

  let details = '';
  if (o.details && o.details.length) {
    details = '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:22px 0 4px;background:' +
      E.tint + ';border-radius:14px">' + '<tr><td style="padding:6px 22px">' +
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0">' +
      o.details.map((d, i) => {
        const bt = i ? 'border-top:1px solid #dfe8e2;' : '';
        return '<tr><td style="' + bt + 'padding:13px 0;width:96px;font-size:13px;color:' + E.muted +
          ';vertical-align:top;letter-spacing:.3px">' + d[0] + '</td><td style="' + bt + 'padding:13px 0;font-size:16px;color:' +
          E.ink + ';font-weight:600;line-height:1.5">' + d[1] + '</td></tr>';
      }).join('') + '</table></td></tr></table>';
  }

  let button = '';
  if (o.button) {
    button = '<table role="presentation" cellpadding="0" cellspacing="0" style="margin:26px 0 8px"><tr>' +
      '<td bgcolor="' + E.accent + '" style="border-radius:12px">' +
      '<a href="' + esc_(o.button.href) + '" style="display:inline-block;padding:14px 30px;font-family:' + E.font +
      ';font-size:16px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:12px">' + o.button.text + '</a>' +
      '</td></tr></table>' +
      (o.buttonNote ? '<p style="margin:0 0 6px;font-size:12px;color:' + E.muted + ';direction:ltr;text-align:right">' + o.buttonNote + '</p>' : '');
  }

  const note = o.note
    ? '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:26px 0 0"><tr>' +
      '<td style="background:' + E.sand + ';border-right:3px solid ' + E.sandLine + ';border-radius:10px;padding:16px 20px">' +
      '<p style="margin:0 0 6px;font-size:14px;font-weight:700;color:' + E.ink + '">' + o.note.title + '</p>' +
      '<p style="margin:0;font-size:14px;line-height:1.7;color:' + E.soft + '">' + o.note.html + '</p></td></tr></table>'
    : '';

  const small = (o.small || []).map(h =>
    '<p style="margin:14px 0 0;font-size:13px;line-height:1.7;color:' + E.muted + '">' + h + '</p>').join('');

  const signature = o.signature === false ? '' :
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:32px 0 0;border-top:1px solid ' +
    E.line + '"><tr><td style="padding-top:22px">' +
    '<p style="margin:0;font-size:15px;color:' + E.soft + '">בברכה,</p>' +
    '<p style="margin:4px 0 0;font-size:18px;color:' + E.ink + ';font-weight:600">' + CONFIG.OWNER_NAME + '</p>' +
    '<p style="margin:2px 0 0;font-size:13px;color:' + E.muted + ';letter-spacing:.4px">תוכנית רקיע · אימון אישי</p>' +
    '</td></tr></table>';

  return '<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light">' +
    '<link href="https://fonts.googleapis.com/css2?family=Assistant:wght@400;600;700&display=swap" rel="stylesheet">' +
    '</head><body style="margin:0;padding:0;background:' + E.bg + '">' +
    '<div style="display:none;max-height:0;overflow:hidden;opacity:0">' + esc_(o.preheader || '') + '</div>' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" dir="rtl" style="background:' + E.bg + '">' +
    '<tr><td align="center" style="padding:36px 14px">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;font-family:' + E.font + ';text-align:right">' +

    // כותרת עליונה
    '<tr><td align="center" style="padding:0 0 22px">' +
    '<p style="margin:0;font-size:12px;letter-spacing:4px;color:' + E.accentDark + ';font-weight:700">תוכנית רקיע</p>' +
    '<p style="margin:6px 0 0;font-size:13px;color:' + E.muted + ';letter-spacing:.5px">אימון אישי · ' + CONFIG.OWNER_NAME + '</p>' +
    '</td></tr>' +

    // כרטיס
    '<tr><td style="background:' + E.card + ';border:1px solid ' + E.line + ';border-radius:20px;overflow:hidden">' +
    '<div style="height:4px;background:' + E.accent + ';line-height:4px;font-size:0">&nbsp;</div>' +
    '<div style="padding:36px 36px 34px">' +
    (o.eyebrow ? '<p style="margin:0 0 10px;font-size:12px;letter-spacing:2px;color:' + E.accent + ';font-weight:700">' + o.eyebrow + '</p>' : '') +
    '<h1 style="margin:0 0 18px;font-size:28px;line-height:1.3;font-weight:400;color:' + E.ink + '">' + o.title + '</h1>' +
    (o.paragraphs || []).map(para).join('') + details + button + note + small + signature +
    '</div></td></tr>' +

    // תחתית
    '<tr><td align="center" style="padding:22px 10px 0">' +
    '<p style="margin:0;font-size:12px;line-height:1.7;color:' + E.muted + '">אימייל זה נשלח אוטומטית ממערכת ההרשמה של תוכנית רקיע.</p>' +
    '</td></tr></table></td></tr></table></body></html>';
}

function meetingDetails_(b) {
  return [
    ['תאריך', hebDateLong_(b.date)],
    ['שעה', timeRange_(b.time, b.duration) + ' <span style="font-weight:400;color:' + E_.muted + ';font-size:14px">· שעון ישראל</span>'],
    ['משך', (b.duration || 50) + ' דקות'],
    ['מיקום', 'מפגש מקוון ב-Google Meet']
  ];
}

const CHANGE_NOTE_ = {
  title: 'מדיניות שינויים וביטולים',
  html: 'לא ניתן לבטל או לשנות מפגש דרך האתר. לשינוי מועד או לביטול יש לפנות ללורן בוואטסאפ, ' +
    '<strong>לא יאוחר מ-24 שעות לפני מועד המפגש</strong>. לאחר אישור הביטול ניתן לקבוע מועד חדש באתר.'
};

function meetButton_(b) {
  return b.meetLink ? { href: b.meetLink, text: 'הצטרפות למפגש ב-Google Meet' } : null;
}

/* ---------- בניית התוכן (פונקציות טהורות, אפשר לבדוק בתצוגה מקדימה) ---------- */

function confirmationEmail_(b) {
  return {
    subject: 'אישור מפגש · ' + hebDateLong_(b.date) + ' · ' + b.time,
    html: emailLayout_({
      preheader: 'המפגש שלך נקבע ל' + hebDateLong_(b.date) + ' בשעה ' + b.time + '.',
      eyebrow: 'אישור הרשמה',
      title: 'המפגש שלך נקבע',
      paragraphs: [
        'שלום ' + esc_(b.name) + ',',
        'תודה על ההרשמה למפגש אימון אישי במסגרת תוכנית רקיע. אלו פרטי המפגש:'
      ],
      details: meetingDetails_(b),
      button: meetButton_(b),
      buttonNote: b.meetLink ? esc_(b.meetLink) : '',
      note: CHANGE_NOTE_,
      small: [
        'ההזמנה ליומן מצורפת לאימייל הזה. כדי שהמפגש יופיע ביומן שלך, יש ללחוץ "כן" או "הוספה ליומן"' +
          (b.eventLink ? ', או <a href="' + esc_(b.eventLink) + '" style="color:' + E_.accentDark + '">לפתוח את המפגש ב-Google Calendar</a>' : '') + '.',
        'תזכורת תישלח יום לפני המפגש, ושוב שעתיים לפניו.'
      ]
    })
  };
}

function reminderEmail_(b, kind) {
  const soon = kind === '2';
  return {
    subject: soon ? 'בעוד שעתיים: המפגש שלנו ב-' + b.time : 'תזכורת: נתראה מחר ב-' + b.time,
    html: emailLayout_({
      preheader: soon ? 'המפגש מתחיל היום בשעה ' + b.time + '.' : 'המפגש שלנו מחר, ' + hebDateLong_(b.date) + ', בשעה ' + b.time + '.',
      eyebrow: 'תזכורת',
      title: soon ? 'נתראה בעוד שעתיים' : 'נתראה מחר',
      paragraphs: [
        'שלום ' + esc_(b.name) + ',',
        soon ? 'המפגש שלנו מתחיל בעוד כשעתיים. מומלץ להצטרף כמה דקות לפני, ממקום שקט ועם חיבור יציב לאינטרנט.'
             : 'רק תזכורת קטנה לקראת המפגש שלנו מחר:'
      ],
      details: meetingDetails_(b),
      button: meetButton_(b),
      buttonNote: b.meetLink ? esc_(b.meetLink) : '',
      note: soon ? null : CHANGE_NOTE_
    })
  };
}

function cancellationEmail_(b) {
  return {
    subject: 'המפגש ב-' + hebDateShort_(b.date) + ' בוטל',
    html: emailLayout_({
      preheader: 'המפגש שנקבע ל' + hebDateLong_(b.date) + ' בשעה ' + b.time + ' בוטל.',
      eyebrow: 'עדכון',
      title: 'המפגש בוטל',
      paragraphs: [
        'שלום ' + esc_(b.name) + ',',
        'המפגש שנקבע ל<strong>' + hebDateLong_(b.date) + '</strong> בשעה <strong>' + b.time + '</strong> בוטל, והוסר מהיומן.',
        'אפשר לבחור מועד חדש באתר ההרשמה:'
      ],
      button: { href: CONFIG.SITE_URL, text: 'בחירת מועד חדש' }
    })
  };
}

function ownerEmail_html_(b) {
  const phoneDigits = String(b.phone || '').replace(/[^\d+]/g, '');
  const link = (href, text) => '<a href="' + esc_(href) + '" style="color:' + E_.accentDark + ';text-decoration:none">' + text + '</a>';
  const details = [
    ['שם', esc_(b.name) + (b.isNew ? ' <span style="display:inline-block;margin-right:6px;padding:2px 10px;border-radius:20px;background:' +
      E_.sand + ';color:#8a6d2e;font-size:12px;font-weight:600">נרשם/ה לראשונה</span>' : '')],
    ['אימייל', link('mailto:' + b.email, esc_(b.email))],
    ['טלפון', b.phone ? link('tel:' + phoneDigits, '<span dir="ltr">' + esc_(b.phone) + '</span>') : '—'],
    ['תאריך', hebDateLong_(b.date)],
    ['שעה', timeRange_(b.time, b.duration) + ' <span style="font-weight:400;color:' + E_.muted + ';font-size:14px">· שעון ישראל</span>']
  ];
  return {
    subject: 'הרשמה חדשה · ' + b.name + ' · ' + hebDateShort_(b.date) + ', ' + b.time,
    html: emailLayout_({
      preheader: b.name + ' נרשם/ה למפגש ב' + hebDateLong_(b.date) + ' בשעה ' + b.time + '.',
      eyebrow: 'הרשמה חדשה',
      title: esc_(b.name),
      paragraphs: ['נקבע מפגש חדש דרך אתר ההרשמה. האירוע כבר ביומן שלך, עם קישור ל-Google Meet. ' +
        'כדי לאשר את ההגעה שלך, יש ללחוץ "כן" באירוע ביומן.'],
      details: details,
      button: b.meetLink ? { href: b.meetLink, text: 'קישור ל-Meet' } : null,
      small: [
        (b.eventLink ? link(b.eventLink, 'פתיחת האירוע ביומן') + ' · ' : '') +
        (b.sheetUrl ? link(b.sheetUrl, 'גיליון ההרשמות') : '')
      ],
      signature: false
    })
  };
}

/* ---------- שליחה ---------- */

function send_(to, mail) {
  const msg = { to: to, subject: mail.subject, htmlBody: mail.html, name: SENDER_NAME };
  if (mail.attachments && mail.attachments.length) msg.attachments = mail.attachments;
  MailApp.sendEmail(msg);
}

/* ---------- הזמנה ליומן בתוך האימייל (קובץ ics) ---------- */

function icsEscape_(t) {
  return String(t || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}

/** קיפול שורות לפי התקן (עד 75 בייט בשורה), כולל טקסט בעברית */
function icsFold_(line) {
  const out = [];
  let cur = '', bytes = 0;
  for (const ch of line) {
    const n = Utilities.newBlob(ch).getBytes().length;
    if (bytes + n > 73) { out.push(cur); cur = ' '; bytes = 1; }
    cur += ch; bytes += n;
  }
  out.push(cur);
  return out.join('\r\n');
}

function icsDate_(d) { return Utilities.formatDate(d, 'UTC', "yyyyMMdd'T'HHmmss'Z'"); }

/** method: 'REQUEST' (הזמנה) או 'CANCEL' (ביטול) */
function buildIcs_(b, method) {
  const start = slotStart_(b.date, b.time);
  const end = new Date(start.getTime() + (b.duration || CONFIG.DURATION_MINUTES) * 60000);
  const owner = ownerEmail_();
  const uid = b.iCalUID || (String(b.eventId || Utilities.getUuid()) + '@google.com');
  const lines = [
    'BEGIN:VCALENDAR',
    'PRODID:-//Rakia//Booking//HE',
    'VERSION:2.0',
    'CALSCALE:GREGORIAN',
    'METHOD:' + method,
    'BEGIN:VEVENT',
    'UID:' + uid,
    'DTSTAMP:' + icsDate_(new Date()),
    'DTSTART:' + icsDate_(start),
    'DTEND:' + icsDate_(end),
    'SEQUENCE:' + (b.seq || 0),
    'STATUS:' + (method === 'CANCEL' ? 'CANCELLED' : 'CONFIRMED'),
    'SUMMARY:' + icsEscape_(CONFIG.MEETING_TITLE),
    'DESCRIPTION:' + icsEscape_('מפגש אימון אישי עם ' + CONFIG.OWNER_NAME + '.' +
      (b.meetLink ? '\nקישור ל-Google Meet: ' + b.meetLink : '') +
      '\nלשינוי מועד או לביטול יש לפנות ללורן בוואטסאפ, לא יאוחר מ-24 שעות לפני מועד המפגש.'),
    'LOCATION:' + icsEscape_(b.meetLink || 'Google Meet'),
    'ORGANIZER;CN=' + icsEscape_(CONFIG.OWNER_NAME) + ':mailto:' + owner,
    'ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE;CN=' +
      icsEscape_(b.name) + ':mailto:' + b.email,
    'END:VEVENT',
    'END:VCALENDAR'
  ];
  const body = lines.map(icsFold_).join('\r\n') + '\r\n';
  return Utilities.newBlob(body, 'text/calendar; charset=UTF-8; method=' + method,
    method === 'CANCEL' ? 'cancel.ics' : 'invite.ics');
}

function withDuration_(b) {
  if (!b.duration) b.duration = durationMin_();
  return b;
}

function sendConfirmation_(b) {
  const mail = confirmationEmail_(withDuration_(b));
  try { mail.attachments = [buildIcs_(b, 'REQUEST')]; } catch (err) { console.error(err); }
  send_(b.email, mail);
}
function sendReminder_(b, kind) { send_(b.email, reminderEmail_(withDuration_(b), kind)); }
function sendCancellation_(b) {
  const mail = cancellationEmail_(withDuration_(b));
  try { if (b.iCalUID) mail.attachments = [buildIcs_(b, 'CANCEL')]; } catch (err) { console.error(err); }
  send_(b.email, mail);
}
function sendOwnerNotice_(b) { send_(ownerEmail_(), ownerEmail_html_(withDuration_(b))); }

/* ---------- תזכורת בוואטסאפ (חצי-אוטומטית: נפתחת בוואטסאפ שלך עם הודעה מוכנה) ---------- */

function intlPhone_(p) {
  const d = String(p || '').replace(/\D/g, '');
  if (!d) return '';
  if (d.indexOf('972') === 0) return d;
  if (d.charAt(0) === '0') return '972' + d.slice(1);
  if (/^5\d{8}$/.test(d)) return '972' + d;
  return d;
}

function waReminderLink_(b, phone) {
  const intl = intlPhone_(phone);
  if (!intl) return '';
  const first = String(b.name || '').trim().split(/\s+/)[0] || '';
  const msg = 'היי ' + first + ', תזכורת קטנה למפגש שלנו מחר בשעה ' + b.time + ' (שעון ישראל) 🌿' +
    (b.meetLink ? '\nקישור למפגש ב-Google Meet:\n' + b.meetLink : '') + '\nנתראה!\nלורן';
  return 'https://wa.me/' + intl + '?text=' + encodeURIComponent(msg);
}

/** יום לפני מפגש: אימייל קצר אליך עם כפתור שפותח וואטסאפ עם התזכורת מוכנה */
function sendOwnerWaNudge_(b, phone) {
  const link = waReminderLink_(b, phone);
  if (!link) return;
  withDuration_(b);
  send_(ownerEmail_(), {
    subject: 'מחר: מפגש עם ' + b.name + ' ב-' + b.time + ' · תזכורת בוואטסאפ',
    html: emailLayout_({
      preheader: 'לחיצה אחת ותזכורת בוואטסאפ יוצאת ל' + b.name + '.',
      eyebrow: 'מחר',
      title: 'מפגש עם ' + esc_(b.name),
      paragraphs: ['תזכורת באימייל כבר נשלחה. אם תרצה/י לשלוח גם תזכורת אישית בוואטסאפ, הכפתור פותח את הוואטסאפ שלך עם הודעה מוכנה:'],
      details: [
        ['תאריך', hebDateLong_(b.date)],
        ['שעה', timeRange_(b.time, b.duration) + ' <span style="font-weight:400;color:' + E_.muted + ';font-size:14px">· שעון ישראל</span>'],
        ['טלפון', '<span dir="ltr">' + esc_(phone) + '</span>']
      ],
      button: { href: link, text: 'שליחת תזכורת בוואטסאפ' },
      signature: false
    })
  });
}

/* ================= ביטול (רק על ידך) ================= */

/** ביטול מפגש מהאתר (רק לבעלים). המועד נשאר פתוח, והנרשם/ת מקבל/ת אימייל ביטול. */
function ownerCancel_(body) {
  const auth = requireOwner_(body);
  if (auth.error) return { ok: false, error: auth.error };
  const date = String(body.date || ''), time = String(body.time || '');
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const b = activeBookings_().find(x => x.date === date && x.time === time);
    if (!b) return { ok: false, error: 'notfound' };
    cancelBooking_(b, true);
    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

function cancelBooking_(b, notify) {
  try {
    const ev = Calendar.Events.get(CONFIG.CALENDAR_ID, b.eventId);
    b.iCalUID = ev.iCalUID; b.seq = (ev.sequence || 0) + 1;
  } catch (err) { /* האירוע כבר נמחק */ }
  try {
    Calendar.Events.remove(CONFIG.CALENDAR_ID, b.eventId, { sendUpdates: 'none' });
  } catch (err) { /* האירוע כבר נמחק */ }
  const sh = sheet_();
  sh.getRange(b.row, COL.status).setValue('cancelled');
  sh.getRange(b.row, COL.cancelledAt).setValue(new Date());
  if (notify) sendCancellation_(b);
}

function cancelSelected() {
  const ui = SpreadsheetApp.getUi();
  const sh = SpreadsheetApp.getActiveSheet();
  if (sh.getName() !== SHEET_NAME) { ui.alert('יש לסמן שורה בגיליון ' + SHEET_NAME); return; }
  const row = sh.getActiveRange().getRow();
  const b = activeBookings_().find(x => x.row === row);
  if (!b) { ui.alert('בשורה הזו אין מפגש פעיל.'); return; }
  const ans = ui.alert('ביטול מפגש',
    'לבטל את המפגש של ' + b.name + ' (' + b.email + ') ב' + hebDate_(b.date) + ' ' + b.time + '?\n' +
    'יישלח אימייל ביטול, והמועד ייפתח מחדש.', ui.ButtonSet.YES_NO);
  if (ans !== ui.Button.YES) return;
  cancelBooking_(b, true);
  ui.alert('המפגש בוטל.');
}

/* ================= כל 15 דקות: תזכורות + סנכרון ================= */

function reminderJob() {
  const sh = sheet_();
  const now = Date.now();
  let people = null;   // נטען רק אם צריך
  activeBookings_().forEach(b => {
    const start = slotStart_(b.date, b.time).getTime();
    if (start < now) return;

    // אם מחקת את האירוע ישירות מהיומן – משחררים את המועד
    // רק כשהיומן אומר בוודאות שהאירוע נמחק. תקלה זמנית של Google לא מבטלת מפגש.
    let gone = false;
    try {
      const ev = Calendar.Events.get(CONFIG.CALENDAR_ID, b.eventId);
      gone = ev.status === 'cancelled';
    } catch (err) {
      const msg = String(err && err.message || err);
      gone = /not\s*found|deleted|\b404\b|\b410\b/i.test(msg);
      if (!gone) { console.warn('בדיקת יומן נכשלה זמנית, מדלגים: ' + b.email + ' ' + b.date + ' ' + b.time + ' · ' + msg); return; }
    }
    if (gone) {
      sh.getRange(b.row, COL.status).setValue('cancelled');
      sh.getRange(b.row, COL.cancelledAt).setValue(new Date());
      const note = sh.getRange(b.row, 13);
      note.setValue((note.getValue() ? note.getValue() + ' · ' : '') + 'בוטל אוטומטית: האירוע נמחק מהיומן');
      sendCancellation_(b);
      return;
    }

    const left = start - now;
    if (!b.reminder24 && left <= 24 * 3600000 && left > 2 * 3600000) {
      sendReminder_(b, '24');
      sh.getRange(b.row, COL.reminder24).setValue(new Date());
      if (CONFIG.OWNER_WA_NUDGE) {
        people = people || participants_();
        const person = people[b.email];
        if (person && person.phone) { try { sendOwnerWaNudge_(b, person.phone); } catch (err) { console.error(err); } }
      }
    }
    if (!b.reminder2 && left <= 2 * 3600000) {
      sendReminder_(b, '2');
      sh.getRange(b.row, COL.reminder2).setValue(new Date());
    }
  });
}

/* ================= התקנה ================= */

function onOpen() {
  SpreadsheetApp.getUi().createMenu('מפגשים')
    .addItem('ביטול המפגש בשורה המסומנת', 'cancelSelected')
    .addItem('הרצת תזכורות וסנכרון עכשיו', 'reminderJob')
    .addToUi();
}

/** להריץ פעם אחת מהעורך: יוצר את הגיליון ואת הטריגר שרץ כל 15 דקות */
function setup() {
  sheet_();
  peopleSheet_();
  slotsSheet_();
  rosterSheet_();
  ScriptApp.getProjectTriggers().forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('reminderJob').timeBased().everyMinutes(15).create();
  installReportTriggers_();   // דו"ח חודשי ב-1 לחודש + תפריט "דוחות"
}

/* ================= דו"ח חודשי לחברה (נוצר אוטומטית ב-1 לכל חודש) ================= */

const REPORT = {
  RATE: 180,                       // ₪ לשעה
  PLATFORM: 'Google Meet',
  BILL_UNIT: '1 שעה',
  HOUR: 8                          // באיזו שעה (שעון ישראל) ב-1 לחודש הדו"ח נוצר
};

// סטטוסים בגיליון Bookings שנכנסים לדו"ח. אפשר לשנות ידנית בעמודת status:
//   active = בוצעה · late = ביטול מאוחר (מחויב) · noshow = אי-הגעה (מחויב)
// מפגש שבוטל (cancelled) לא נכנס לדו"ח. הערות: לכתוב בעמודה M (notes) בגיליון Bookings.
const REPORT_STATUS_ = { active: 'בוצעה', external: 'בוצעה', late: 'ביטול מאוחר (מחויב)', noshow: 'אי-הגעה (מחויב)' };

/** להריץ פעם אחת: יוצר את ההפקה החודשית ואת תפריט "דוחות" בגיליון */
function setupReports() {
  ScriptApp.getProjectTriggers()
    .filter(t => ['monthlyReport', 'onOpenReports'].indexOf(t.getHandlerFunction()) >= 0)
    .forEach(t => ScriptApp.deleteTrigger(t));
  installReportTriggers_();
  const sh = sheet_();
  if (!sh.getRange(1, 13).getValue()) sh.getRange(1, 13).setValue('notes');
}

function installReportTriggers_() {
  ScriptApp.newTrigger('monthlyReport').timeBased().onMonthDay(1).atHour(REPORT.HOUR)
    .inTimezone(CONFIG.TIMEZONE).create();
  ScriptApp.newTrigger('onOpenReports').forSpreadsheet(SpreadsheetApp.getActiveSpreadsheet()).onOpen().create();
}

function onOpenReports() {
  SpreadsheetApp.getUi().createMenu('דוחות')
    .addItem('הפקת דו"ח לחודש הקודם', 'reportLastMonthNow')
    .addItem('הפקת דו"ח לחודש מסוים...', 'reportForMonth')
    .addToUi();
}

/** מופעל אוטומטית ב-1 לכל חודש */
function monthlyReport() {
  createMonthlyReport_(prevMonthKey_(), true);
}

function reportLastMonthNow() {
  const r = createMonthlyReport_(prevMonthKey_(), true);
  SpreadsheetApp.getUi().alert('הדו"ח נוצר ונשלח לאימייל שלך.\n\n' + r.url);
}

function reportForMonth() {
  const ui = SpreadsheetApp.getUi();
  const ans = ui.prompt('הפקת דו"ח', 'לאיזה חודש? למשל: 2026-11', ui.ButtonSet.OK_CANCEL);
  if (ans.getSelectedButton() !== ui.Button.OK) return;
  const mk = ans.getResponseText().trim();
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(mk)) { ui.alert('יש לכתוב שנה וחודש בפורמט 2026-11'); return; }
  const r = createMonthlyReport_(mk, true);
  ui.alert('הדו"ח נוצר ונשלח לאימייל שלך.\n\n' + r.url);
}

function prevMonthKey_() {
  const p = Utilities.formatDate(new Date(), CONFIG.TIMEZONE, 'yyyy-MM').split('-').map(Number);
  const y = p[1] === 1 ? p[0] - 1 : p[0];
  const m = p[1] === 1 ? 12 : p[1] - 1;
  return y + '-' + String(m).padStart(2, '0');
}

function fmtDMY_(ds) { return ds.split('-').reverse().join('/'); }

/** "מ-01/11/2026 עד 30/11/2026" (מילים במקום מקף, כדי שהכיוון לא יתהפך בעברית) */
function fmtRange_(a, b) { return 'מ-' + fmtDMY_(a) + ' עד ' + fmtDMY_(b); }

function timePlain_(time, minutes) {
  const t = time.split(':').map(Number);
  const end = t[0] * 60 + t[1] + (minutes || 50);
  const pad = n => String(n).padStart(2, '0');
  return time + '–' + pad(Math.floor(end / 60) % 24) + ':' + pad(end % 60);
}

function shekels_(n) { return n.toLocaleString('en-US') + ' ₪'; }

/** בונה את הדו"ח כקובץ Google Sheets חדש. מחזיר { url, count, total } */
function createMonthlyReport_(mk, sendEmail) {
  const y = Number(mk.slice(0, 4)), m = Number(mk.slice(5, 7));
  const monthName = HEB_MONTHS_[m - 1] + ' ' + y;
  const first = mk + '-01';
  const last = mk + '-' + String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0');
  const today = Utilities.formatDate(new Date(), CONFIG.TIMEZONE, 'dd/MM/yyyy');

  // הערות מעמודה M (notes) בגיליון Bookings, אם יש
  const raw = sheet_().getDataRange().getValues();
  const notesById = {};
  for (let i = 1; i < raw.length; i++) if (raw[i][0]) notesById[raw[i][0]] = raw[i][12] ? String(raw[i][12]).trim() : '';

  // בדיקה רטרואקטיבית בזמן ההפקה: נספרים רק מפגשים שכבר הסתיימו ולא בוטלו
  const now = Date.now();
  const durMs = (CONFIG.DURATION_MINUTES || 50) * 60000;
  const owner = ownerEmail_();
  const excluded = [];
  const rows = [];
  allBookings_()
    .filter(b => b.date.slice(0, 7) === mk && REPORT_STATUS_[b.status])
    .sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time))
    .forEach(b => {
      const label = fmtDMY_(b.date) + ' ' + b.time + ' · ' + (b.name || '');
      // 1. רק מפגש ששעת הסיום שלו כבר עברה
      if (!b.time || slotStart_(b.date, b.time).getTime() + durMs > now) { excluded.push(label + ' (עוד לא התקיים)'); return; }
      // 2. "בוצעה" נבדק מול היומן עצמו. late / noshow מחויבים בכל מקרה ולא נבדקים
      if (b.status === 'active') {
        let ev = null;
        try { ev = Calendar.Events.get(CONFIG.CALENDAR_ID, b.eventId); } catch (err) { ev = null; }
        if (!ev || ev.status === 'cancelled') { excluded.push(label + ' (בוטל ביומן)'); return; }
        const me = (ev.attendees || []).find(a => String(a.email).toLowerCase() === owner);
        if (me && me.responseStatus === 'declined') { excluded.push(label + ' (סימנת "לא" ביומן)'); return; }
        const guest = (ev.attendees || []).find(a => String(a.email).toLowerCase() === b.email);
        if (guest && guest.responseStatus === 'declined' && !notesById[b.id]) {
          notesById[b.id] = 'לבדיקה: המשתתף/ת השיב/ה "לא" בהזמנה ביומן';
        }
      }
      rows.push(b);
    });

  const missing = [];
  const data = rows.map((b, i) => {
    const name = String(b.name || '').trim();
    if (!name) missing.push('שורה ' + (i + 1) + ': שם המשתתף');
    return [
      i + 1, fmtDMY_(b.date), timePlain_(b.time, CONFIG.DURATION_MINUTES || 50),
      name || '[להשלמה]', REPORT.PLATFORM, REPORT_STATUS_[b.status], REPORT.BILL_UNIT, REPORT.RATE,
      notesById[b.id] || '—'
    ];
  });
  const n = data.length;
  const total = n * REPORT.RATE;

  const message =
    'שלום,\n\n' +
    'מצורף דו"ח פגישות הייעוץ (1:1, Google Meet) לתקופה ' + fmtRange_(first, last) + '.\n' +
    'סה"כ ' + n + ' פגישות / ' + n + ' שעות לחיוב, לפי תעריף של ' + REPORT.RATE + ' ₪ לשעה.\n' +
    'סה"כ לתשלום: ' + shekels_(total) + '.\n\n' +
    'אשמח לאישורכם לדו"ח, כדי שאוכל להפיק חשבונית/קבלה.\n\n' +
    'תודה,\n' + CONFIG.OWNER_NAME;

  // ----- יצירת הקובץ -----
  const ss = SpreadsheetApp.create('דו"ח פגישות – תוכנית רקיע – ' + monthName);
  const sh = ss.getSheets()[0];
  sh.setName('דו"ח ' + monthName);
  sh.setRightToLeft(true);
  sh.getRange('A:I').setFontFamily('Arial').setFontSize(11).setVerticalAlignment('middle');

  const ACCENT = '#5d7d6f', TINT = '#eef3f0', LINE = '#d9e2dc', SAND = '#f7f2e8';

  // כותרת
  sh.getRange('A1:I1').merge().setValue('דו"ח פגישות ייעוץ – תוכנית רקיע')
    .setFontSize(18).setFontWeight('bold').setFontColor('#28322e');
  sh.getRange('A2:I2').merge().setValue(CONFIG.OWNER_NAME + ' · ' + monthName).setFontColor(ACCENT);

  // 1. בלוק סיכום
  const firstRow = 12;
  const amountRange = 'H' + firstRow + ':H' + (firstRow + Math.max(n, 1) - 1);
  const summary = [
    ['תקופת דיווח', fmtRange_(first, last)],
    ['פלטפורמה', 'Google Meet (פגישות 1:1)'],
    ['סה"כ פגישות / שעות לחיוב', n ? '=COUNT(' + amountRange + ')' : 0],
    ['תעריף לשעה', REPORT.RATE],
    ['סה"כ לתשלום', n ? '=SUM(' + amountRange + ')' : 0],
    ['תאריך הפקת הדו"ח', today]
  ];
  sh.getRange('B4').setNumberFormat('@');
  sh.getRange('B5').setNumberFormat('@');
  sh.getRange('B9').setNumberFormat('@');
  sh.getRange('B6').setNumberFormat('0 "שעות"');
  sh.getRange('B7:B8').setNumberFormat('#,##0 "₪"');
  sh.getRange(4, 1, 6, 2).setValues(summary);
  for (let r = 4; r <= 9; r++) sh.getRange(r, 2, 1, 3).merge();
  sh.getRange('A4:A9').setFontColor('#5f6b66').setBackground(TINT);
  sh.getRange('B4:D9').setFontWeight('bold').setHorizontalAlignment('right').setBackground('#ffffff');
  sh.getRange('B8:D8').setFontColor(ACCENT).setFontSize(13);
  sh.getRange('A4:D9').setBorder(true, true, true, true, true, true, LINE, SpreadsheetApp.BorderStyle.SOLID);

  // 2. טבלת פירוט
  const head = ['#', 'תאריך', 'שעות', 'שם המשתתף / הלקוח', 'פלטפורמה', 'סטטוס', 'חיוב', 'סכום', 'הערות'];
  sh.getRange(firstRow - 1, 1, 1, 9).setValues([head])
    .setBackground(ACCENT).setFontColor('#ffffff').setFontWeight('bold').setHorizontalAlignment('center');
  let after;
  if (n) {
    const body = sh.getRange(firstRow, 1, n, 9);
    sh.getRange(firstRow, 2, n, 2).setNumberFormat('@');            // תאריך ושעות כטקסט
    sh.getRange(firstRow, 8, n, 1).setNumberFormat('#,##0 "₪"');
    body.setValues(data);
    body.setBorder(true, true, true, true, true, true, LINE, SpreadsheetApp.BorderStyle.SOLID);
    sh.getRange(firstRow, 1, n, 3).setHorizontalAlignment('center');
    sh.getRange(firstRow, 5, n, 4).setHorizontalAlignment('center');
    for (let i = 1; i < n; i += 2) sh.getRange(firstRow + i, 1, 1, 9).setBackground('#fafbfa');
    // שורת סה"כ
    const tr = firstRow + n;
    sh.getRange(tr, 7).setValue('סה"כ').setFontWeight('bold').setHorizontalAlignment('center');
    sh.getRange(tr, 8).setFormula('=SUM(' + amountRange + ')').setNumberFormat('#,##0 "₪"')
      .setFontWeight('bold').setHorizontalAlignment('center').setBackground(TINT);
    after = tr + 2;
  } else {
    sh.getRange(firstRow, 1, 1, 9).merge().setValue('לא נמצאו פגישות לחיוב בתקופה זו.')
      .setHorizontalAlignment('center').setFontColor('#8a928e');
    after = firstRow + 2;
  }

  // 3. נוסח הודעה מוכן לשליחה
  sh.getRange(after, 1, 1, 9).merge().setValue('נוסח הודעה לשליחה במייל / וואטסאפ (להעתקה)')
    .setFontWeight('bold').setFontColor('#28322e');
  sh.getRange(after + 1, 1, 1, 9).merge().setValue(message).setWrap(true).setVerticalAlignment('top')
    .setBackground(SAND).setBorder(true, true, true, true, null, null, '#c9b98f', SpreadsheetApp.BorderStyle.SOLID);
  sh.setRowHeight(after + 1, 190);

  // נתונים חסרים
  if (missing.length) {
    sh.getRange(after + 3, 1, 1, 9).merge()
      .setValue('לתשומת לבך – חסרים נתונים שסומנו [להשלמה]: ' + missing.join(' · '))
      .setFontColor('#a65a4e').setWrap(true);
  }
  if (excluded.length) {
    sh.getRange(after + (missing.length ? 4 : 3), 1, 1, 9).merge()
      .setValue('לא נכללו בדו"ח (נבדק מול היומן בזמן ההפקה): ' + excluded.join(' · '))
      .setFontColor('#8a928e').setWrap(true);
  }

  // רוחב עמודות
  [44, 100, 110, 200, 120, 170, 70, 90, 260].forEach((w, i) => sh.setColumnWidth(i + 1, w));
  sh.setRowHeight(1, 36);
  SpreadsheetApp.flush();

  const url = ss.getUrl();
  if (sendEmail) sendReportEmail_(monthName, first, last, n, total, url, message, missing, excluded);
  return { url: url, count: n, total: total, excluded: excluded, message: message };
}

function sendReportEmail_(monthName, first, last, n, total, url, message, missing, excluded) {
  const small = [];
  if (excluded && excluded.length) small.push('לא נכללו בדו"ח: ' + esc_(excluded.join(' · ')));
  if (missing.length) small.push('חסרים נתונים שסומנו [להשלמה]: ' + esc_(missing.join(' · ')));
  send_(ownerEmail_(), {
    subject: 'דו"ח הפגישות של ' + monthName + ' מוכן · ' + n + ' שעות · ' + shekels_(total),
    html: emailLayout_({
      preheader: 'הדו"ח החודשי מוכן לשליחה לחברה.',
      eyebrow: 'דו"ח חודשי',
      title: 'דו"ח הפגישות של ' + monthName,
      paragraphs: ['הדו"ח לחודש שעבר נוצר ב-Google Sheets ומוכן לשליחה לחברה.'],
      details: [
        ['תקופה', fmtRange_(first, last)],
        ['שעות לחיוב', n + ' שעות'],
        ['תעריף', REPORT.RATE + ' ₪ לשעה'],
        ['סה"כ לתשלום', shekels_(total)]
      ],
      button: { href: url, text: 'פתיחת הדו"ח' },
      note: { title: 'נוסח הודעה לשליחה (להעתקה)', html: esc_(message).replace(/\n/g, '<br>') },
      small: small,
      signature: false
    })
  });
}
