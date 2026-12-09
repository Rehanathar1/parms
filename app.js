// Patient’s Appointment & Record Management System: API (Express). Every access rule is enforced here, not in the browser.
const express = require('express'), crypto = require('crypto');
const D = require('./db'), { one, all, run, tx, ready } = D;
const TZ = process.env.APP_TZ || 'Asia/Karachi', SESSION_MS = 8 * 36e5, MAXFILE = 3 * 1024 * 1024; // 3 MB keeps uploads under Vercel's 4.5 MB request limit
const DN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DC = 'id,cnic,hospital_id,name,dept,days,opd_start as start,opd_end as "end",slot';
const RATE = (t, col, id) => `(select round(avg(stars)::numeric,1)::float8 from reviews where target='${t}' and ${col}=${id})`;
const mins = t => { const [a, b] = t.split(':'); return +a * 60 + +b; };
const clock = m => { const h = Math.floor(m / 60); return `${(h + 11) % 12 + 1}:${String(m % 60).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`; };
const nSlots = d => Math.floor(Math.floor((mins(d.end) - mins(d.start)) * 5 / 6) / d.slot); // book 2.5 h of every 3 h
const dstr = t => new Date(t).toLocaleDateString('en-CA', { timeZone: TZ });
const today = () => dstr(Date.now()), dow = k => new Date(k + 'T00:00').getDay();
const days = d => JSON.parse(d.days), timeOf = (d, i) => clock(mins(d.start) + i * d.slot);
const cn = s => { const d = String(s || '').replace(/\D/g, ''); return d.length === 13 ? d.slice(0, 5) + '-' + d.slice(5, 12) + '-' + d[12] : null; };
const hashPw = (p, salt) => crypto.scryptSync(String(p), salt, 32).toString('hex');
const okPw = (p, u) => { const a = Buffer.from(hashPw(p, u.salt), 'hex'), b = Buffer.from(u.hash, 'hex'); return a.length === b.length && crypto.timingSafeEqual(a, b); };
const cleanEmail = (v, required = false) => { const e = String(v || '').trim().toLowerCase(); if (!e) { if (required) throw E(400, 'Enter your email address. It is used to reset a forgotten password.'); return null; }
  if (e.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e)) throw E(400, 'Enter a valid email address.'); return e; };
let mailer;
async function sendMail(to, subject, text) {
  if (!process.env.SMTP_HOST) { if (!D.ONLINE) { console.log(`[email to ${to}] ${subject}\n${text}`); return; } throw E(503, 'Email sending is not set up yet. The owner must add the SMTP settings.'); }
  mailer = mailer || require('nodemailer').createTransport({ host: process.env.SMTP_HOST, port: +process.env.SMTP_PORT || 587, secure: process.env.SMTP_SECURE === '1' || process.env.SMTP_PORT === '465',
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined, connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000 });
  await mailer.sendMail({ from: process.env.MAIL_FROM || process.env.SMTP_USER || 'no-reply@localhost', to, subject, text });
}
const mkUser = (c, name, role, pw, x = {}, d = D) => { const salt = crypto.randomBytes(16).toString('hex');
  return d.run('insert into users(cnic,name,role,hospital_id,salt,hash,age,phone,email) values(?,?,?,?,?,?,?,?,?)' + (x.ignore ? ' on conflict (cnic) do nothing' : ''), c, name, role, x.hospital_id || null, salt, hashPw(pw, salt), x.age || null, x.phone || null, x.email || null); };
const E = (c, m) => Object.assign(new Error(m), { http: c });
const A = f => async (q, s) => { try { await f(q, s); } catch (e) { if (s.headersSent) return; if (e.http) return s.status(e.http).json({ error: e.message });
  if (e.code === '23505') return s.status(409).json({ error: 'That already exists or was just taken.' }); console.error(e); s.status(500).json({ error: 'Server error' }); } };
const need = (...r) => (q, s, n) => q.user && r.includes(q.user.role) ? n() : s.status(q.user ? 403 : 401).json({ error: q.user ? 'Not allowed for your account.' : 'Please log in.' });
const pat = need('patient', 'doctor', 'admin', 'owner', 'lab'); // staff can also use their own patient account
const pub = async u => ({ email: u.email || null, age: u.age, phone: u.phone, cnic: u.cnic, name: u.name, role: u.role, hospital_id: u.hospital_id, hospital: u.hospital_id ? ((await one('select name from hospitals where id=?', u.hospital_id)) || {}).name : null });
const H = q => { if (!q.user.hospital_id) throw E(403, 'No hospital linked to this account.'); return q.user.hospital_id; }; // admin scope comes ONLY from the session
const hosp = async id => ((await one('select name from hospitals where id=?', id)) || {}).name || '';
const closed = async (d, date) => {
  if (!/^\d{4}-\d\d-\d\d$/.test(String(date))) return 'Invalid date.';
  if (date < today()) return 'That date has passed.';
  if (!days(d).includes(dow(date))) return `${d.name} has no OPD on ${DN[dow(date)]}.`;
  if (await one('select 1 x from leaves where doctor_id=? and date=?', d.id, date)) return `${d.name} is off on this date.`; return null; };
const vDoc = b => {
  const o = { name: String(b.name || '').trim().slice(0, 80), dept: String(b.dept || '').trim().slice(0, 60), start: b.start, end: b.end, slot: +b.slot, days: [...new Set((b.days || []).map(Number))].filter(x => x >= 0 && x <= 6) };
  if (!o.name || !o.dept || !o.days.length) throw E(400, 'Fill name, department and at least one OPD day.');
  if (!/^\d\d:\d\d$/.test(o.start) || !/^\d\d:\d\d$/.test(o.end) || ![10, 15, 20, 30].includes(o.slot)) throw E(400, 'Check timings and minutes per patient.');
  if (mins(o.end) <= mins(o.start) || nSlots(o) < 1) throw E(400, 'OPD must be long enough for at least one patient.'); return o; };
const grant = async (c, n, role, pw, h, email = null, d = D) => { const u = await d.one('select * from users where cnic=?', c);
  if (!u) { await mkUser(c, n, role, pw, { hospital_id: h, email }, d); return false; }
  if (u.role !== 'patient') throw E(409, 'This ID card already belongs to a doctor, admin, lab or owner account. Use a different ID card number.');
  await d.run('update users set role=?,hospital_id=?,email=coalesce(email,?) where cnic=?', role, h, email, c); return true; };
// ---- appointment time rules (all in the hospital time zone APP_TZ)
const tzOff = ms => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - ms; };
const timeMins = t => { const m = /(\d+):(\d+)\s*(AM|PM)/i.exec(String(t)); if (!m) return null; let h = +m[1] % 12; if (m[3].toUpperCase() === 'PM') h += 12; return h * 60 + +m[2]; };
const apptMs = (date, t) => { const mn = timeMins(t); if (mn == null) return null; const [y, mo, d] = String(date).split('-').map(Number), g = Date.UTC(y, mo - 1, d) + mn * 6e4; return g - tzOff(g); };
const CANCEL_LOCK = 2 * 36e5; // a patient can cancel only while the appointment is more than 2 hours away
const canCancel = a => { if (a.status !== 'Waiting') return false; const t = apptMs(a.date, a.time); return t != null && t - Date.now() > CANCEL_LOCK; };
const expireStale = async pid => { for (const a of await all("select id,date,time from appts where pid=? and status='Waiting'", pid)) { const t = apptMs(a.date, a.time); if (t != null && t + 3 * 36e5 < Date.now()) await run("update appts set status='No-show' where id=?", a.id); } };
const hasActive = pid => one("select 1 x from appts where pid=? and status in ('Waiting','In room')", pid);
const cancelFuture = (id, d = D) => d.run("update appts set status='Cancelled' where doctor_id=? and date>=? and status='Waiting'", id, today());

// ---- first start: create the Owner from environment variables and remove the old demo accounts
const DEMO_IDS = ['99999-9999999-9', '11111-1111111-1', '12222-2222222-2', '88888-8888888-8', '87777-7777777-7', '33333-3333333-3', '22222-2222222-2', '44444-4444444-4', '55555-5555555-5', '66666-6666666-6'];
async function seed() {
  await run('update users set approved=1 where approved=0'); // old registrations that were waiting are active now; there is no approval step any more
  const oc = cn(process.env.OWNER_CNIC), op = String(process.env.OWNER_PASSWORD || ''), envOwner = oc && op.length >= 6;
  if (envOwner) { // old demo accounts (known passwords) are deleted, but only when a real owner can take over
    const ids = DEMO_IDS.filter(x => x !== oc), ph = ids.map(() => '?').join(','), sub = `(select id from doctors where cnic in (${ph}))`;
    if ((await one(`select count(*) n from users where cnic in (${ph})`, ...ids)).n) await tx(async t => {
      await t.run(`delete from report_files where report_id in (select id from lab_reports where pid in (${ph}) or doctor_id in ${sub})`, ...ids, ...ids);
      await t.run(`delete from lab_reports where pid in (${ph}) or doctor_id in ${sub}`, ...ids, ...ids);
      await t.run(`delete from reviews where pid in (${ph}) or doctor_id in ${sub}`, ...ids, ...ids);
      await t.run(`delete from appts where pid in (${ph}) or doctor_id in ${sub}`, ...ids, ...ids);
      await t.run(`delete from leaves where doctor_id in ${sub}`, ...ids);
      await t.run(`delete from doctors where cnic in (${ph})`, ...ids);
      await t.run(`delete from access_log where doctor_cnic in (${ph}) or pid in (${ph})`, ...ids, ...ids);
      await t.run(`delete from sessions where cnic in (${ph})`, ...ids);
      await t.run(`delete from users where cnic in (${ph})`, ...ids); console.log('Old demo accounts removed.'); });
  }
  if (envOwner && process.env.OWNER_EMAIL) { try { const oe = cleanEmail(process.env.OWNER_EMAIL); if (oe) await run("update users set email=? where cnic=? and role='owner' and email is null", oe, oc); } catch (e) {} }
  if (!(await one("select count(*) n from users where role='owner'")).n) {
    if (envOwner) { let oe = null; try { oe = cleanEmail(process.env.OWNER_EMAIL); } catch (e) { console.warn('OWNER_EMAIL is not a valid email address.'); } await mkUser(oc, process.env.OWNER_NAME || 'Platform Owner', 'owner', op, { ignore: true, email: oe }); console.log('Owner account created.'); }
    else if (!D.ONLINE) { const pw = crypto.randomBytes(5).toString('hex'); await mkUser('10000-0000000-1', 'Platform Owner', 'owner', pw, { ignore: true });
      console.log(`Local owner account created. ID card 10000-0000000-1, password ${pw} (write it down; set OWNER_CNIC and OWNER_PASSWORD to choose your own).`); }
    else console.warn('No owner account yet: set OWNER_CNIC and OWNER_PASSWORD in the project settings and redeploy.');
  } else if (!envOwner && (await one(`select count(*) n from users where cnic in (${DEMO_IDS.map(() => '?').join(',')})`, ...DEMO_IDS)).n)
    console.warn('Old demo accounts still exist: set OWNER_CNIC and OWNER_PASSWORD, then redeploy, to remove them.');
}
let bootP; const boot = () => bootP || (bootP = (async () => { await ready(); await seed(); })().catch(e => { bootP = null; throw e; }));

const app = express();
app.use('/api/lab/upload', express.json({ limit: '5mb' })); app.use(express.json({ limit: '50kb' }));
app.use('/api', async (q, s, n) => { try {
  await boot(); const m = (q.headers.cookie || '').match(/sid=(\w+)/); q.token = m && m[1];
  q.user = m ? await one('select u.*,x.as_role from sessions x join users u on u.cnic=x.cnic where x.token=? and x.ts>?', m[1], Date.now() - SESSION_MS) : null;
  if (q.user && q.user.as_role) { q.user.role = q.user.as_role; q.user.hospital_id = null; }
  if (q.user && !q.user.email && !['/me', '/logout', '/account', '/account/email'].includes(q.path)) return s.status(403).json({ error: 'Add your email address first (Account page). It is needed to reset a forgotten password.', need_email: true });
  n();
} catch (e) { console.error(e); s.status(500).json({ error: 'The database is not reachable. Check DATABASE_URL in the project settings.' }); } });

app.post('/api/login', A(async (q, s) => {
  const c = cn(q.body.cnic); if (!c) throw E(401, 'ID card number or password is wrong.');
  if ((await one('select count(*) n from login_attempts where cnic=? and ts>?', c, Date.now() - 6e5)).n >= 5) throw E(429, 'Too many attempts. Wait 10 minutes.');
  const u = await one('select * from users where cnic=?', c);
  if (!u || !okPw(q.body.password, u)) { await run('insert into login_attempts(cnic,ts) values(?,?)', c, Date.now()); throw E(401, 'ID card number or password is wrong.'); }
  if (u.role !== q.body.role && q.body.role !== 'patient') throw E(403, `This ID card isn’t registered as ${q.body.role}. Choose the right login type.`);
  const t = crypto.randomBytes(24).toString('hex'), asP = q.body.role === 'patient' && u.role !== 'patient';
  await run('insert into sessions(token,cnic,as_role,ts) values(?,?,?,?)', t, c, asP ? 'patient' : null, Date.now());
  await run('delete from login_attempts where cnic=? or ts<?', c, Date.now() - 6e5);
  s.setHeader('Set-Cookie', `sid=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800${process.env.VERCEL || process.env.HTTPS ? '; Secure' : ''}`);
  s.json(await pub(asP ? { ...u, role: 'patient', hospital_id: null } : u)); }));
app.post('/api/register', A(async (q, s) => {
  const c = cn(q.body.cnic), n = String(q.body.name || '').trim().slice(0, 80), ph = String(q.body.phone || '').trim().slice(0, 20), ag = +q.body.age;
  if (!c || !n || !ph || !(ag >= 0 && ag <= 120) || String(q.body.password || '').length < 6) throw E(400, 'Fill every field. The password needs 6 or more characters.');
  cleanEmail(q.body.email, true);
  if (await one('select 1 x from users where cnic=?', c)) throw E(409, 'This ID card already has an account. Log in instead (doctors, admins and the owner choose “Patient” under Login as).');
  await mkUser(c, n, 'patient', q.body.password, { age: ag, phone: ph, email: cleanEmail(q.body.email, true) }); s.json({ ok: 1 }); }));
app.post('/api/logout', A(async (q, s) => { if (q.token) await run('delete from sessions where token=?', q.token); s.setHeader('Set-Cookie', 'sid=; Path=/; Max-Age=0'); s.json({ ok: 1 }); }));
app.get('/api/me', A(async (q, s) => s.json(q.user ? await pub(q.user) : null)));
app.post('/api/profile', pat, A(async (q, s) => { const ag = +q.body.age, ph = String(q.body.phone || '').trim().slice(0, 20); if (!(ag >= 0 && ag <= 120) || !ph) throw E(400, 'Enter a valid age and phone number.');
  await run('update users set age=?,phone=? where cnic=?', ag, ph, q.user.cnic); s.json({ age: ag, phone: ph }); }));

// ---- patient (also used by staff logged in as Patient)
app.get('/api/hospitals', pat, A(async (q, s) => s.json(await all(`select id,name,${RATE('hospital', 'hospital_id', 'hospitals.id')} rating,(select count(*) from reviews where target='hospital' and hospital_id=hospitals.id) nrev from hospitals order by name`))));
app.get('/api/doctors', pat, A(async (q, s) => s.json((await all(`select ${DC},${RATE('doctor', 'doctor_id', 'doctors.id')} rating,(select count(*) from reviews where target='doctor' and doctor_id=doctors.id) nrev from doctors where hospital_id=? and cnic<>?`, Number(q.query.hospital) || 0, q.user.cnic)).map(d => ({ ...d, days: days(d) })))));
app.get('/api/slots', pat, A(async (q, s) => {
  const d = await one(`select ${DC} from doctors where id=?`, Number(q.query.doctor) || 0); if (!d) throw E(404, 'Doctor not found.');
  if (d.cnic === q.user.cnic) throw E(400, 'You can’t book an appointment with yourself.');
  const date = q.query.date, out = { info: `${d.dept} · sits ${days(d).map(x => DN[x]).join(', ')}, ${clock(mins(d.start))} – ${clock(mins(d.end))}` };
  out.msg = await closed(d, date); if (out.msg) return s.json(out);
  await expireStale(q.user.cnic); out.active = !!(await hasActive(q.user.cnic));
  const taken = await all("select slot,pid from appts where doctor_id=? and date=? and status<>'Cancelled'", d.id, date);
  out.slots = [...Array(nSlots(d)).keys()].map(i => { const a = taken.find(x => x.slot === i); const t = apptMs(date, timeOf(d, i)); return { i, time: timeOf(d, i), state: a ? (a.pid === q.user.cnic ? 'mine' : 'taken') : (t != null && t <= Date.now() ? 'past' : 'free') }; }); s.json(out); }));
app.post('/api/book', pat, A(async (q, s) => {
  const d = await one(`select ${DC} from doctors where id=?`, Number(q.body.doctor) || 0), c = String(q.body.complaint || '').trim().slice(0, 500), i = +q.body.slot;
  if (!d) throw E(404, 'Doctor not found.'); if (d.cnic === q.user.cnic) throw E(400, 'You can’t book an appointment with yourself.'); if (!c) throw E(400, 'Describe your complaint first.');
  const why = await closed(d, q.body.date); if (why) throw E(400, why);
  if (!(i >= 0 && i < nSlots(d))) throw E(400, 'Invalid slot.');
  const at = apptMs(q.body.date, timeOf(d, i)); if (at != null && at <= Date.now()) throw E(400, 'That time has already passed. Pick a later slot.');
  await expireStale(q.user.cnic);
  if (await hasActive(q.user.cnic)) throw E(409, 'You already have an appointment. You can book again after it is finished or cancelled.');
  const hn = await hosp(d.hospital_id); let row;
  try { row = await one('insert into appts(pid,doctor_id,doctor_name,hospital_id,hospital_name,date,slot,time,complaint,status,booked_at) values(?,?,?,?,?,?,?,?,?,?,?) returning id', q.user.cnic, d.id, d.name, d.hospital_id, hn, q.body.date, i, timeOf(d, i), c, 'Waiting', Date.now()); }
  catch (e) { if (e.code === '23505') throw E(409, e.constraint === 'appts_one_active' ? 'You already have an appointment. You can book again after it is finished or cancelled.' : 'That slot was just taken.'); throw e; }
  s.json({ ok: 1, id: row.id, slip_no: slipNo(row.id), token: i + 1, date: q.body.date, time: timeOf(d, i), doctor: d.name, hospital: hn }); }));
app.get('/api/visits', pat, A(async (q, s) => s.json((await all(`select a.id,a.doctor_name,a.hospital_name hospital,a.first_doctor,(select string_agg(target,',') from reviews where appt_id=a.id) reviewed,a.date,a.time,a.complaint,a.status,
  case when a.status in ('Done','Awaiting report') then a.dx else '' end dx,case when a.status in ('Done','Awaiting report') then a.rx else '' end rx from appts a where a.pid=? order by a.date desc,a.slot desc`, q.user.cnic)).map(r => ({ ...r, can_cancel: canCancel(r) })))));
const slipNo = id => 'PARMS-' + String(id).padStart(6, '0');
const fmtDT = ms => ms ? new Date(Number(ms)).toLocaleString('en-GB', { timeZone: TZ, day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }).replace(/\b(am|pm)\b/, m => m.toUpperCase()) : 'Not recorded';
app.get('/api/visits/:id/slip.pdf', pat, A(async (q, s) => { // the patient's own appointment slip (PDF with the PARMS logo watermark)
  const a = await one('select a.*,u.name pname,u.age page,u.phone pphone from appts a join users u on u.cnic=a.pid where a.id=? and a.pid=?', Number(q.params.id) || 0, q.user.cnic);
  if (!a) throw E(404, 'Appointment not found.'); if (a.status === 'Cancelled') throw E(400, 'This appointment was cancelled, so there is no slip.');
  const d = a.doctor_id ? await one(`select ${DC} from doctors where id=?`, a.doctor_id) : null, at = apptMs(a.date, a.time), lock = at != null ? at - CANCEL_LOCK : null;
  const pdf = await require('./slip').makeSlip({ slipNo: slipNo(a.id), token: a.slot + 1, status: a.status, hospital: a.hospital_name || '-', doctor: a.doctor_name || '-', dept: d ? d.dept : '-', opdTiming: d ? `${clock(mins(d.start))} - ${clock(mins(d.end))}` : '-',
    dateText: new Date(a.date + 'T00:00:00Z').toLocaleDateString('en-GB', { weekday: 'long', day: '2-digit', month: 'long', year: 'numeric', timeZone: 'UTC' }), timeText: a.time,
    patient: { name: a.pname, cnic: a.pid, age: a.page, phone: a.pphone }, complaint: a.complaint, bookedAtText: fmtDT(a.booked_at),
    cancelText: a.status === 'Waiting' ? (lock != null && lock > Date.now() ? fmtDT(lock) : 'Cancellation is closed') : 'Not applicable', apptId: a.id, generatedText: fmtDT(Date.now()) });
  s.setHeader('Content-Type', 'application/pdf'); s.setHeader('Cache-Control', 'no-store'); s.setHeader('Content-Disposition', `${q.query.dl ? 'attachment' : 'inline'}; filename="${slipNo(a.id)}.pdf"`); s.end(pdf); }));
const myWaiting = async q => { const a = await one("select * from appts where id=? and pid=? and status='Waiting'", Number(q.params.id) || 0, q.user.cnic); if (!a) throw E(404, 'Appointment not found or already started.'); return a; };
app.post('/api/visits/:id/cancel', pat, A(async (q, s) => { const a = await myWaiting(q); if (!canCancel(a)) throw E(403, 'Appointments can’t be cancelled within 2 hours of the appointment time.'); await run("update appts set status='Cancelled' where id=?", a.id); s.json({ ok: 1 }); }));
app.post('/api/visits/:id/complaint', pat, A(async (q, s) => { const a = await myWaiting(q), c = String(q.body.complaint || '').trim().slice(0, 500); if (!c) throw E(400, 'The complaint can’t be empty.'); await run('update appts set complaint=? where id=?', c, a.id); s.json({ ok: 1 }); }));
app.post('/api/reviews', pat, A(async (q, s) => {
  const a = await one("select * from appts where id=? and pid=? and status='Done'", Number(q.body.appt) || 0, q.user.cnic); if (!a) throw E(404, 'You can review only your completed visits.');
  const t = q.body.target, st = +q.body.stars, tx_ = String(q.body.text || '').trim().slice(0, 500);
  if (!['doctor', 'hospital'].includes(t)) throw E(400, 'Choose doctor or hospital.'); if (!Number.isInteger(st) || st < 1 || st > 5) throw E(400, 'Pick 1 to 5 stars.');
  if (await one('select 1 x from reviews where appt_id=? and target=?', a.id, t)) throw E(409, 'You already reviewed this visit.');
  await run('insert into reviews(appt_id,target,pid,doctor_id,doctor_name,hospital_id,hospital_name,stars,text,date) values(?,?,?,?,?,?,?,?,?,?)', a.id, t, a.pid, a.doctor_id, a.doctor_name, a.hospital_id, a.hospital_name, st, tx_, today()); s.json({ ok: 1 }); }));
app.get('/api/my-labs', pat, A(async (q, s) => s.json(await all('select id,test,status,summary,file_ext,hospital_name,doctor_name,requested_at,ready_at from lab_reports where pid=? order by id desc', q.user.cnic))));
const avg = l => l.length ? Math.round(l.reduce((x, r) => x + r.stars, 0) / l.length * 10) / 10 : null;

// ---- doctor: own schedule, one patient profile at a time, ID card lookup, follow-ups
const mine = async q => { const d = await one(`select ${DC} from doctors where cnic=?`, q.user.cnic); if (!d) throw E(404, 'Your doctor profile was removed. Contact your hospital admin.'); return d; };
const roomOf = async a => { const p = (await one('select * from users where cnic=?', a.pid)) || {};
  return { id: a.id, name: p.name, age: p.age, phone: p.phone, cnic: p.cnic, complaint: a.complaint, dx: a.dx, rx: a.rx, notes: a.notes,
    labs: await all('select id,appt_id,test,status,summary,file_ext,hospital_name,doctor_name,ready_at from lab_reports where pid=? order by id desc', a.pid),
    history: await all("select date,doctor_name,dx,rx,hospital_name hospital from appts where pid=? and status='Done' and id<>? order by date desc", a.pid, a.id) }; };
app.get('/api/opd', need('doctor'), A(async (q, s) => {
  const d = await mine(q), date = /^\d{4}-\d\d-\d\d$/.test(q.query.date) ? q.query.date : today(), cur = await one("select * from appts where doctor_id=? and status='In room'", d.id);
  const out = { info: `${d.dept} · ${days(d).map(x => DN[x]).join(', ')} · ${clock(mins(d.start))} – ${clock(mins(d.end))}`, room: cur ? await roomOf(cur) : null };
  out.follow = await all("select a.id,a.doctor_name,a.date,u.name patient,(select count(*) from lab_reports where appt_id=a.id and status<>'Ready') pending from appts a left join users u on u.cnic=a.pid where a.hospital_id=? and a.status='Awaiting report' order by a.date", d.hospital_id);
  if (!days(d).includes(dow(date))) { out.msg = `No OPD on ${DN[dow(date)]}.`; return s.json(out); }
  out.canLeave = date >= today(); out.off = !!(await one('select 1 x from leaves where doctor_id=? and date=?', d.id, date));
  if (out.off) { out.msg = 'You’re off on this day. Patients can’t book it.'; return s.json(out); }
  out.today = date === today(); out.buffer = `${clock(mins(d.start) + nSlots(d) * d.slot)} – ${clock(mins(d.end))}`;
  const rows = await all("select a.id,a.slot,a.status,u.name from appts a join users u on u.cnic=a.pid where a.doctor_id=? and a.date=? and a.status<>'Cancelled'", d.id, date);
  out.slots = [...Array(nSlots(d)).keys()].map(i => { const a = rows.find(r => r.slot === i); return { i, time: timeOf(d, i), appt: a ? { id: a.id, status: a.status, name: a.name } : null }; }); s.json(out); }));
app.post('/api/leave', need('doctor'), A(async (q, s) => {
  const d = await mine(q), date = q.body.date; if (!/^\d{4}-\d\d-\d\d$/.test(String(date)) || date < today()) throw E(400, 'Pick today or a future date.');
  if (q.body.off) { await run('insert into leaves values(?,?) on conflict do nothing', d.id, date); await run("update appts set status='Cancelled' where doctor_id=? and date=? and status='Waiting'", d.id, date); }
  else await run('delete from leaves where doctor_id=? and date=?', d.id, date); s.json({ ok: 1 }); }));
const myAppt = async (q, st) => { const d = await mine(q), a = await one('select * from appts where id=? and doctor_id=? and status=?', Number(q.params.id) || 0, d.id, st); if (!a) throw E(404, 'Appointment not found.'); return [d, a]; };
app.post('/api/appts/:id/callin', need('doctor'), A(async (q, s) => {
  const [d, a] = await myAppt(q, 'Waiting'); if (cn(q.body.cnic) !== a.pid) throw E(400, 'The ID card number you entered doesn’t match this patient.'); if (a.date !== today()) throw E(400, 'You can only call in patients booked for today.');
  if (await one("select 1 x from appts where doctor_id=? and status='In room'", d.id)) throw E(409, 'Finish the current patient first. Only one patient can be in the room.');
  await run("update appts set status='In room' where id=?", a.id); s.json({ ok: 1 }); }));
app.post('/api/appts/:id/noshow', need('doctor'), A(async (q, s) => { const [, a] = await myAppt(q, 'Waiting'); await run("update appts set status='No-show' where id=?", a.id); s.json({ ok: 1 }); }));
app.post('/api/appts/:id/finish', need('doctor'), A(async (q, s) => {
  // report and/or medicine: a visit with an open report request stays open ('Awaiting report'); otherwise it closes for good
  const [, a] = await myAppt(q, 'In room'), dx = String(q.body.dx || '').trim().slice(0, 300), rx = String(q.body.rx || '').trim().slice(0, 1000), nt = String(q.body.notes || '').trim().slice(0, 1000);
  const pend = (await one("select count(*) n from lab_reports where appt_id=? and status<>'Ready'", a.id)).n;
  if (!dx && !rx && !pend) throw E(400, 'Add a diagnosis, suggest medicine, or request a report before finishing.');
  const st = pend ? 'Awaiting report' : 'Done'; await run('update appts set dx=?,rx=?,notes=?,status=? where id=?', dx, rx, nt, st, a.id); s.json({ ok: 1, status: st }); }));
app.post('/api/appts/:id/labrequest', need('doctor'), A(async (q, s) => { const [d, a] = await myAppt(q, 'In room'), t = String(q.body.test || '').trim().slice(0, 120); if (!t) throw E(400, 'Enter the test name.');
  await run("insert into lab_reports(pid,hospital_id,hospital_name,doctor_id,doctor_name,test,status,requested_at,appt_id) values(?,?,?,?,?,?,'Requested',?,?)", a.pid, d.hospital_id, await hosp(d.hospital_id), d.id, d.name, t, today(), a.id); s.json({ ok: 1 }); }));
app.get('/api/my-reviews', need('doctor'), A(async (q, s) => { const d = await mine(q), l = await all("select stars,text,date from reviews where target='doctor' and doctor_id=? order by id desc", d.id); s.json({ avg: avg(l), list: l }); }));
app.get('/api/patient-lookup', need('doctor'), A(async (q, s) => { // every lookup is logged
  const d = await mine(q), c = cn(q.query.cnic); if (!c) throw E(400, 'Enter a valid 13-digit ID card number.');
  const p = await one('select cnic,name,age,phone from users where cnic=?', c); if (!p) throw E(404, 'No patient found with this ID card number.');
  await run('insert into access_log(doctor_cnic,pid,ts) values(?,?,?)', d.cnic, c, Date.now());
  const re = await one("select id from appts where pid=? and status='Awaiting report' and hospital_id=? order by id desc limit 1", c, d.hospital_id);
  s.json({ patient: p, reopen_id: re ? re.id : null, busy: !!(await one("select 1 x from appts where doctor_id=? and status='In room'", d.id)),
    visits: await all("select id,date,time,hospital_name,doctor_name,first_doctor,complaint,dx,rx,notes,status from appts where pid=? and status<>'Cancelled' order by date desc,slot desc", c),
    labs: await all('select id,test,status,summary,file_ext,hospital_name,doctor_name,requested_at,ready_at from lab_reports where pid=? order by id desc', c) }); }));
app.post('/api/appts/:id/reopen', need('doctor'), A(async (q, s) => { // only visits that had a report request ('Awaiting report'); same doctor or any doctor of that hospital
  const d = await mine(q), a = await one("select * from appts where id=? and status='Awaiting report' and hospital_id=?", Number(q.params.id) || 0, d.hospital_id);
  if (!a) throw E(404, 'This visit can’t be re-opened. Visits closed without a report request never re-open.');
  if (cn(q.body.cnic) !== a.pid) throw E(400, 'The ID card number you entered doesn’t match this patient.');
  if (await one("select 1 x from appts where doctor_id=? and status='In room'", d.id)) throw E(409, 'Finish the current patient first. Only one patient can be in the room.');
  await run("update appts set status='In room',doctor_id=?,doctor_name=?,first_doctor=? where id=?", d.id, d.name, d.id === a.doctor_id ? a.first_doctor : (a.first_doctor || a.doctor_name), a.id); s.json({ ok: 1 }); }));
app.post('/api/appts/:id/close', need('doctor'), A(async (q, s) => { const d = await mine(q), a = await one("select id from appts where id=? and status='Awaiting report' and hospital_id=?", Number(q.params.id) || 0, d.hospital_id);
  if (!a) throw E(404, 'Visit not found.'); await run("update appts set status='Done' where id=?", a.id); s.json({ ok: 1 }); }));

// ---- laboratory (reports are stored in the database, max 3 MB each)
const sniff = b => b.slice(0, 4).toString() === '%PDF' ? 'pdf' : b[0] === 0x89 && b.slice(1, 4).toString() === 'PNG' ? 'png' : b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF ? 'jpg' : null;
app.get('/api/lab/overview', need('lab'), A(async (q, s) => s.json({ pending: await all("select l.id,l.test,l.status,l.doctor_name,l.requested_at,l.pid,u.name patient,u.phone from lab_reports l left join users u on u.cnic=l.pid where l.hospital_id=? and l.status in ('Requested','At lab') order by (l.status='At lab') desc,l.id", H(q)) })));
app.post('/api/lab/arrived/:id', need('lab'), A(async (q, s) => { const r = await run("update lab_reports set status='At lab' where id=? and hospital_id=? and status='Requested'", Number(q.params.id) || 0, H(q)); if (!r.changes) throw E(404, 'Request not found.'); s.json({ ok: 1 }); }));
app.post('/api/lab/checkin', need('lab'), A(async (q, s) => { const h = H(q), pid = cn(q.body.cnic), t = String(q.body.test || '').trim().slice(0, 120);
  if (!pid || !(await one('select 1 x from users where cnic=?', pid))) throw E(404, 'No patient has this ID card number.'); if (!t) throw E(400, 'Enter the test name.');
  await run("insert into lab_reports(pid,hospital_id,hospital_name,test,status,lab_name,requested_at) values(?,?,?,?,'At lab',?,?)", pid, h, await hosp(h), t, q.user.name, today()); s.json({ ok: 1 }); }));
app.get('/api/lab/history', need('lab'), A(async (q, s) => { const like = '%' + String(q.query.q || '').trim() + '%';
  s.json(await all(`select l.id,l.test,l.summary,l.file_ext,l.ready_at,l.requested_at,l.doctor_name,l.pid,u.name patient,u.phone from lab_reports l left join users u on u.cnic=l.pid
   where l.hospital_id=? and l.status='Ready' and (u.name ilike ? or l.pid ilike ? or u.phone ilike ? or l.ready_at ilike ? or l.requested_at ilike ? or l.test ilike ?) order by l.id desc limit 1000`, H(q), like, like, like, like, like, like)); }));
app.post('/api/lab/upload', need('lab'), A(async (q, s) => {
  const h = H(q), b = q.body, summary = String(b.summary || '').trim().slice(0, 2000); let row = null, pid, test = String(b.test || '').trim().slice(0, 120);
  if (b.request_id) { row = await one("select * from lab_reports where id=? and hospital_id=? and status in ('Requested','At lab')", Number(b.request_id) || 0, h); if (!row) throw E(404, 'Request not found.'); pid = row.pid; test = row.test; }
  else { pid = cn(b.cnic); if (!pid || !(await one("select 1 x from users where cnic=?", pid))) throw E(404, 'No patient has this ID card number.'); if (!test) throw E(400, 'Enter the test name.'); }
  let buf = null, ext = null;
  if (b.data) { buf = Buffer.from(String(b.data), 'base64'); if (!buf.length || buf.length > MAXFILE) throw E(400, 'The file must be under 3 MB.'); ext = sniff(buf); if (!ext) throw E(400, 'Only PDF, PNG or JPG files are allowed.'); }
  if (!ext && !summary) throw E(400, 'Attach a file or write the result.');
  const fn = String(b.filename || '').replace(/[^\w.\- ]/g, '').slice(0, 100), now = today(), hn = await hosp(h);
  await tx(async t => { let id;
    if (row) { id = row.id; await t.run("update lab_reports set summary=?,status='Ready',file_ext=?,file_name=?,lab_name=?,ready_at=? where id=?", summary, ext, fn, q.user.name, now, id); }
    else id = (await t.one("insert into lab_reports(pid,hospital_id,hospital_name,test,summary,status,file_ext,file_name,lab_name,requested_at,ready_at) values(?,?,?,?,?,'Ready',?,?,?,?,?) returning id", pid, h, hn, test, summary, ext, fn, q.user.name, now, now)).id;
    if (buf) await t.run('insert into report_files(report_id,ext,data) values(?,?,?) on conflict (report_id) do update set ext=excluded.ext,data=excluded.data', id, ext, buf); });
  s.json({ ok: 1 }); }));
const MIME = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg' };
app.get('/api/reports/:id/file', pat, A(async (q, s) => {
  const r = await one('select * from lab_reports where id=?', Number(q.params.id) || 0); if (!r || !r.file_ext) throw E(404, 'File not found.'); const u = q.user;
  const ok = r.pid === u.cnic || (u.role === 'lab' && r.hospital_id === u.hospital_id) || (u.role === 'admin' && r.hospital_id === u.hospital_id) ||
    (u.role === 'doctor' && ((await one("select 1 x from appts a join doctors d on d.id=a.doctor_id where d.cnic=? and a.pid=? and a.status='In room'", u.cnic, r.pid)) || (await one('select 1 x from access_log where doctor_cnic=? and pid=? and ts>?', u.cnic, r.pid, Date.now() - 8 * 36e5))));
  if (!ok) throw E(403, 'Not allowed.'); const f = await one('select ext,data from report_files where report_id=?', r.id); if (!f) throw E(404, 'File not found.');
  s.setHeader('Content-Type', MIME[f.ext]); s.setHeader('X-Content-Type-Options', 'nosniff'); s.setHeader('Content-Disposition', `inline; filename="report-${r.id}.${f.ext}"`); s.end(Buffer.from(f.data)); }));

// ---- hospital admin: every query is pinned to the admin's own hospital_id
app.get('/api/admin/doctors', need('admin'), A(async (q, s) => s.json((await all(`select ${DC},(select email from users where users.cnic=doctors.cnic) email from doctors where hospital_id=? order by name`, H(q))).map(d => ({ ...d, days: days(d), patients: nSlots(d) })))));
app.post('/api/admin/doctors', need('admin'), A(async (q, s) => {
  const h = H(q), b = vDoc(q.body), c = cn(q.body.cnic);
  if (!c) throw E(400, 'Enter a 13-digit ID card number.'); if (String(q.body.password || '').length < 6) throw E(400, 'The password needs 6 or more characters.');
  const em = cleanEmail(q.body.email, true); let ex = false; await tx(async t => { ex = await grant(c, b.name, 'doctor', q.body.password, h, em, t);
    await t.run('insert into doctors(cnic,hospital_id,name,dept,days,opd_start,opd_end,slot) values(?,?,?,?,?,?,?,?)', c, h, b.name, b.dept, JSON.stringify(b.days), b.start, b.end, b.slot); });
  s.json({ ok: 1, existing: ex }); }));
const ownDoc = async q => { const d = await one(`select ${DC} from doctors where id=? and hospital_id=?`, Number(q.params.id) || 0, H(q)); if (!d) throw E(404, 'Doctor not found.'); return d; }; // other hospitals' doctors look non-existent
app.put('/api/admin/doctors/:id', need('admin'), A(async (q, s) => {
  const d = await ownDoc(q), b = vDoc(q.body);
  await tx(async t => { if (d.start !== b.start || d.end !== b.end || d.slot !== b.slot || days(d).join() !== b.days.slice().sort().join()) await cancelFuture(d.id, t);
    await t.run('update doctors set name=?,dept=?,days=?,opd_start=?,opd_end=?,slot=? where id=?', b.name, b.dept, JSON.stringify(b.days.sort()), b.start, b.end, b.slot, d.id);
    await t.run('update users set name=? where cnic=?', b.name, d.cnic); if (cleanEmail(q.body.email)) await t.run('update users set email=? where cnic=?', cleanEmail(q.body.email), d.cnic); await t.run('update appts set doctor_name=? where doctor_id=?', b.name, d.id); }); s.json({ ok: 1 }); }));
app.delete('/api/admin/doctors/:id', need('admin'), A(async (q, s) => {
  const d = await ownDoc(q); await tx(async t => { await cancelFuture(d.id, t); await t.run('delete from sessions where cnic=?', d.cnic); await t.run('delete from users where cnic=?', d.cnic);
    await t.run('delete from leaves where doctor_id=?', d.id); await t.run('delete from doctors where id=?', d.id); }); s.json({ ok: 1 }); }));
app.get('/api/admin/records', need('admin'), A(async (q, s) => {
  const like = '%' + String(q.query.q || '').trim() + '%', w = ['a.hospital_id=?', '(u.name ilike ? or a.pid ilike ?)'], a = [H(q), like, like];
  const st = q.query.status || 'Done'; if (st !== 'all') { w.push('a.status=?'); a.push(st); }
  if (q.query.doctor) { w.push('a.doctor_id=?'); a.push(Number(q.query.doctor) || 0); } if (q.query.date) { w.push('a.date=?'); a.push(String(q.query.date)); }
  s.json((await all(`select a.id,a.date,a.time,a.pid,u.name patient,u.phone,a.doctor_name,a.first_doctor,a.complaint,a.dx,a.rx,a.notes,a.status,
   (select coalesce(json_agg(json_build_object('id',l.id,'test',l.test,'ext',l.file_ext,'summary',l.summary,'status',l.status) order by l.id),'[]'::json) from lab_reports l where l.appt_id=a.id) reports
   from appts a left join users u on u.cnic=a.pid where ${w.join(' and ')} order by a.date desc,a.slot limit 500`, ...a)).map(r => ({ ...r, reports: typeof r.reports === 'string' ? JSON.parse(r.reports) : (r.reports || []) }))); }));
app.get('/api/admin/reviews', need('admin'), A(async (q, s) => { const l = await all('select r.target,r.doctor_name,r.stars,r.text,r.date,u.name patient from reviews r left join users u on u.cnic=r.pid where r.hospital_id=? order by r.id desc limit 200', H(q));
  s.json({ avg: avg(l.filter(r => r.target === 'hospital')), list: l }); }));
app.get('/api/admin/lab', need('admin'), A(async (q, s) => s.json(await all("select cnic,name from users where role='lab' and hospital_id=? order by name", H(q)))));
app.post('/api/admin/lab', need('admin'), A(async (q, s) => { const h = H(q), c = cn(q.body.cnic), n = String(q.body.name || '').trim().slice(0, 80);
  if (!c || !n || String(q.body.password || '').length < 6) throw E(400, 'Fill name, a 13-digit ID card number and a password of 6 or more characters.');
  s.json({ ok: 1, existing: await grant(c, n, 'lab', q.body.password, h, cleanEmail(q.body.email, true)) }); }));
app.delete('/api/admin/lab/:cnic', need('admin'), A(async (q, s) => { const u = await one("select * from users where cnic=? and role='lab' and hospital_id=?", q.params.cnic, H(q)); if (!u) throw E(404, 'Lab account not found.');
  await run('delete from users where cnic=?', u.cnic); await run('delete from sessions where cnic=?', u.cnic); s.json({ ok: 1 }); }));

// ---- platform owner
app.get('/api/owner/hospitals', need('owner'), A(async (q, s) => s.json(await Promise.all((await all('select id,name from hospitals order by name')).map(async h => ({ ...h,
  admins: await all("select cnic,name from users where role='admin' and hospital_id=?", h.id), doctors: (await one('select count(*) n from doctors where hospital_id=?', h.id)).n, labs: (await one("select count(*) n from users where role='lab' and hospital_id=?", h.id)).n,
  ...(await one("select round(avg(stars)::numeric,1)::float8 rating,count(*) nrev from reviews where target='hospital' and hospital_id=?", h.id)) }))))));
app.post('/api/owner/hospitals', need('owner'), A(async (q, s) => { const n = String(q.body.name || '').trim().slice(0, 100); if (!n) throw E(400, 'Enter a hospital name.');
  try { await run('insert into hospitals(name) values(?)', n); } catch (e) { if (e.code === '23505') throw E(409, 'That hospital already exists.'); throw e; } s.json({ ok: 1 }); }));
app.post('/api/owner/admins', need('owner'), A(async (q, s) => { const c = cn(q.body.cnic), n = String(q.body.name || '').trim().slice(0, 80), hid = Number(q.body.hospital_id) || 0;
  if (!c || !n || String(q.body.password || '').length < 6 || !(await one('select 1 x from hospitals where id=?', hid))) throw E(400, 'Fill every field. The password needs 6 or more characters.');
  s.json({ ok: 1, existing: await grant(c, n, 'admin', q.body.password, hid, cleanEmail(q.body.email, true)) }); }));
app.delete('/api/owner/hospitals/:id', need('owner'), A(async (q, s) => { // staff accounts go; past visits and reports stay in patients' history with the hospital name
  const h = await one('select * from hospitals where id=?', Number(q.params.id) || 0); if (!h) throw E(404, 'Hospital not found.');
  await tx(async t => { await t.run("update appts set status='Cancelled' where hospital_id=? and status in ('Waiting','In room','Awaiting report')", h.id); 
    await t.run('delete from sessions where cnic in (select cnic from users where hospital_id=?)', h.id); await t.run('delete from users where hospital_id=?', h.id);
    await t.run('delete from leaves where doctor_id in (select id from doctors where hospital_id=?)', h.id); await t.run('delete from doctors where hospital_id=?', h.id); await t.run('delete from hospitals where id=?', h.id); }); s.json({ ok: 1 }); }));

// ---- forgotten password (OTP by email), change password, account email
const codeHash = (salt, cnic, code) => crypto.createHash('sha256').update(`${salt}:${cnic}:${code}`).digest('hex');
const sameHex = (a, b) => { const x = Buffer.from(a, 'hex'), y = Buffer.from(b, 'hex'); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const newPw = pw => { const salt = crypto.randomBytes(16).toString('hex'); return { salt, hash: hashPw(pw, salt) }; };
const checkOwnPw = async (q, pw) => { // wrong-password guesses on a logged-in session are limited like logins
  if ((await one('select count(*) n from login_attempts where cnic=? and ts>?', q.user.cnic, Date.now() - 6e5)).n >= 5) throw E(429, 'Too many wrong passwords. Wait 10 minutes.');
  if (!okPw(pw, q.user)) { await run('insert into login_attempts(cnic,ts) values(?,?)', q.user.cnic, Date.now()); throw E(403, 'Your password is wrong.'); } };
app.post('/api/forgot', A(async (q, s) => {
  const c = cn(q.body.cnic); if (!c) throw E(400, 'Enter your 13-digit ID card number.');
  if (!process.env.SMTP_HOST && D.ONLINE) throw E(503, 'Email sending is not set up yet. The owner must add the SMTP settings.');
  const msg = { ok: 1, message: 'If this ID card has an email address saved, a 6-digit code was sent to it. It works for 10 minutes. If nothing arrives, wait a minute and ask again.' };
  const u = await one('select cnic,name,email from users where cnic=?', c); if (!u || !u.email) return s.json(msg);
  const last = await one('select ts from password_resets where cnic=? order by id desc limit 1', c);
  if (last && Date.now() - last.ts < 60000) return s.json(msg);
  if ((await one('select count(*) n from password_resets where cnic=? and ts>?', c, Date.now() - 36e5)).n >= 5) return s.json(msg);
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0'), salt = crypto.randomBytes(16).toString('hex');
  const row = await one('insert into password_resets(cnic,salt,code_hash,exp,ts) values(?,?,?,?,?) returning id', c, salt, codeHash(salt, c, code), Date.now() + 600000, Date.now());
  try { await sendMail(u.email, 'Your password reset code', `Hello ${u.name},\n\nYour password reset code for the Patient’s Appointment & Record Management System is:\n\n    ${code}\n\nIt works for 10 minutes. If you did not ask for it, ignore this email: your password stays the same.`); }
  catch (e) { await run('delete from password_resets where id=?', row.id); if (e.http) throw e; console.error('mail error:', e.message); throw E(503, 'The email could not be sent. Try again in a few minutes.'); }
  s.json(msg); }));
app.post('/api/reset', A(async (q, s) => {
  const c = cn(q.body.cnic), code = String(q.body.code || '').trim(), pw = String(q.body.password || '');
  if (!c || !/^\d{6}$/.test(code)) throw E(400, 'Enter the 6-digit code from your email.'); if (pw.length < 6) throw E(400, 'The new password needs 6 or more characters.');
  const r = await one('select * from password_resets where cnic=? and used=0 and exp>? order by id desc limit 1', c, Date.now());
  if (!r || r.attempts >= 5) throw E(400, 'This code is invalid or expired. Ask for a new code.');
  if (!sameHex(codeHash(r.salt, c, code), r.code_hash)) { await run('update password_resets set attempts=attempts+1 where id=?', r.id); throw E(400, r.attempts + 1 >= 5 ? 'Too many wrong codes. Ask for a new code.' : 'That code is wrong.'); }
  const np = newPw(pw);
  await tx(async t => { const u = await t.run('update password_resets set used=1 where id=? and used=0', r.id); if (!u.changes) throw E(400, 'This code was already used.');
    await t.run('update users set salt=?,hash=? where cnic=?', np.salt, np.hash, c); await t.run('delete from sessions where cnic=?', c); await t.run('delete from login_attempts where cnic=?', c); });
  s.json({ ok: 1 }); }));
app.get('/api/account', pat, A(async (q, s) => s.json(await one('select cnic,name,email from users where cnic=?', q.user.cnic))));
app.post('/api/account/email', pat, A(async (q, s) => { await checkOwnPw(q, q.body.password); const em = cleanEmail(q.body.email, true); await run('update users set email=? where cnic=?', em, q.user.cnic); s.json({ ok: 1, email: em }); }));
app.post('/api/change-password', pat, A(async (q, s) => {
  await checkOwnPw(q, q.body.current); const pw = String(q.body.password || ''); if (pw.length < 6) throw E(400, 'The new password needs 6 or more characters.');
  if (pw === String(q.body.current)) throw E(400, 'The new password must be different from the current one.'); const np = newPw(pw);
  await tx(async t => { await t.run('update users set salt=?,hash=? where cnic=?', np.salt, np.hash, q.user.cnic); await t.run('delete from sessions where cnic=? and token<>?', q.user.cnic, q.token); }); s.json({ ok: 1 }); }));

// ---- dashboards
const n1 = async (sql, ...a) => (await one(sql, ...a)).n;
const d7 = () => [...Array(7).keys()].map(i => dstr(Date.now() - (6 - i) * 864e5));
const wk = async (title, sql, ...a) => ({ title, labels: d7().map(x => x.slice(5)), values: await Promise.all(d7().map(x => n1(sql, ...a, x))) });
const dn = async (title, sql, ...a) => ({ title, items: await all(sql, ...a) });
app.get('/api/dashboard', pat, A(async (q, s) => {
  const u = q.user, t = today(); let o;
  if (u.role === 'doctor') { const d = await mine(q), r = await one("select round(avg(stars)::numeric,1)::float8 r,count(*) n from reviews where target='doctor' and doctor_id=?", d.id);
    o = { cards: [{ label: 'Booked today', value: await n1("select count(*) n from appts where doctor_id=? and date=? and status<>'Cancelled'", d.id, t), icon: 'calendar' },
      { label: 'Seen today', value: await n1("select count(*) n from appts where doctor_id=? and date=? and status in ('Done','Awaiting report')", d.id, t), icon: 'check', tone: 'ok' },
      { label: 'Waiting now', value: await n1("select count(*) n from appts where doctor_id=? and date=? and status='Waiting'", d.id, t), icon: 'clock', tone: 'warn' },
      { label: 'Awaiting reports', value: await n1("select count(*) n from appts where hospital_id=? and status='Awaiting report'", d.hospital_id), icon: 'flask' },
      { label: 'My rating', value: r.n ? r.r + ' ★' : '–', icon: 'star' }],
      bar: await wk('Patients seen, last 7 days', "select count(*) n from appts where doctor_id=? and status in ('Done','Awaiting report') and date=?", d.id),
      donut: await dn('My visits by status', 'select status label,count(*) value from appts where doctor_id=? group by status', d.id) }; }
  else if (u.role === 'admin') { const h = H(q), r = await one("select round(avg(stars)::numeric,1)::float8 r,count(*) n from reviews where target='hospital' and hospital_id=?", h);
    o = { cards: [{ label: 'Doctors', value: await n1('select count(*) n from doctors where hospital_id=?', h), icon: 'stethoscope' },
      { label: 'Patients treated', value: await n1("select count(distinct pid) n from appts where hospital_id=? and status='Done'", h), icon: 'users', tone: 'ok' },
      { label: 'Visits today', value: await n1("select count(*) n from appts where hospital_id=? and date=? and status<>'Cancelled'", h, t), icon: 'calendar' },
      { label: 'Lab pending', value: await n1("select count(*) n from lab_reports where hospital_id=? and status in ('Requested','At lab')", h), icon: 'flask' },
      { label: 'Hospital rating', value: r.n ? r.r + ' ★' : '–', icon: 'star' }],
      bar: await wk('Completed visits, last 7 days', "select count(*) n from appts where hospital_id=? and status='Done' and date=?", h),
      donut: await dn('Visits by status', 'select status label,count(*) value from appts where hospital_id=? group by status', h) }; }
  else if (u.role === 'lab') { const h = H(q);
    o = { cards: [{ label: 'Pending reports', value: await n1("select count(*) n from lab_reports where hospital_id=? and status in ('Requested','At lab')", h), icon: 'clock', tone: 'warn' },
      { label: 'Patients at lab', value: await n1("select count(*) n from lab_reports where hospital_id=? and status='At lab'", h), icon: 'users' },
      { label: 'Done today', value: await n1("select count(*) n from lab_reports where hospital_id=? and status='Ready' and ready_at=?", h, t), icon: 'check', tone: 'ok' },
      { label: 'All reports done', value: await n1("select count(*) n from lab_reports where hospital_id=? and status='Ready'", h), icon: 'file' }],
      bar: await wk('Reports completed, last 7 days', "select count(*) n from lab_reports where hospital_id=? and status='Ready' and ready_at=?", h),
      donut: await dn('Reports by status', 'select status label,count(*) value from lab_reports where hospital_id=? group by status', h) }; }
  else if (u.role === 'owner') { const r = await all("select h.name label,(select count(*) from appts where hospital_id=h.id and status='Done') value from hospitals h order by h.name");
    o = { cards: [{ label: 'Hospitals', value: await n1('select count(*) n from hospitals'), icon: 'hospital' }, { label: 'Doctors', value: await n1('select count(*) n from doctors'), icon: 'stethoscope' },
      { label: 'Patients', value: await n1("select count(*) n from users where role='patient'"), icon: 'users', tone: 'ok' }
      ],
      bar: { title: 'Completed visits by hospital', labels: r.map(x => x.label), values: r.map(x => x.value) }, donut: await dn('All visits by status', 'select status label,count(*) value from appts group by status') }; }
  else { o = { cards: [{ label: 'Upcoming', value: await n1("select count(*) n from appts where pid=? and status='Waiting' and date>=?", u.cnic, t), icon: 'calendar', tone: 'warn' },
      { label: 'Awaiting report', value: await n1("select count(*) n from appts where pid=? and status='Awaiting report'", u.cnic), icon: 'flask' },
      { label: 'Completed visits', value: await n1("select count(*) n from appts where pid=? and status='Done'", u.cnic), icon: 'check', tone: 'ok' },
      { label: 'Lab reports ready', value: await n1("select count(*) n from lab_reports where pid=? and status='Ready'", u.cnic), icon: 'file' }],
      donut: await dn('My visits by status', 'select status label,count(*) value from appts where pid=? group by status', u.cnic) }; }
  o.next = await all("select a.doctor_name,a.hospital_name,a.date,a.time from appts a where a.pid=? and a.status='Waiting' and a.date>=? order by a.date,a.slot limit 3", u.cnic, t);
  s.json(o); }));

module.exports = app;
