// Patient’s Appointment & Record Management System: API (Express). Every access rule is enforced here, not in the browser.
const express = require('express'), crypto = require('crypto');
const D = require('./db'), { one, all, run, tx, ready } = D;
const DEMO = process.env.SEED_DEMO === '1' || !D.ONLINE;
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
const mkUser = (c, name, role, pw, x = {}, d = D) => { const salt = crypto.randomBytes(16).toString('hex');
  return d.run('insert into users(cnic,name,role,hospital_id,salt,hash,age,phone,approved,reg_hospital_id) values(?,?,?,?,?,?,?,?,?,?)' + (x.ignore ? ' on conflict (cnic) do nothing' : ''), c, name, role, x.hospital_id || null, salt, hashPw(pw, salt), x.age || null, x.phone || null, x.approved ?? 1, x.reg || null); };
const E = (c, m) => Object.assign(new Error(m), { http: c });
const A = f => async (q, s) => { try { await f(q, s); } catch (e) { if (s.headersSent) return; if (e.http) return s.status(e.http).json({ error: e.message });
  if (e.code === '23505') return s.status(409).json({ error: 'That already exists or was just taken.' }); console.error(e); s.status(500).json({ error: 'Server error' }); } };
const need = (...r) => (q, s, n) => q.user && r.includes(q.user.role) ? n() : s.status(q.user ? 403 : 401).json({ error: q.user ? 'Not allowed for your account.' : 'Please log in.' });
const pat = need('patient', 'doctor', 'admin', 'owner', 'lab'); // staff can also use their own patient account
const pub = async u => ({ age: u.age, phone: u.phone, cnic: u.cnic, name: u.name, role: u.role, hospital_id: u.hospital_id, hospital: u.hospital_id ? ((await one('select name from hospitals where id=?', u.hospital_id)) || {}).name : null });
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
const grant = async (c, n, role, pw, h, d = D) => { const u = await d.one('select * from users where cnic=?', c);
  if (!u) { await mkUser(c, n, role, pw, { hospital_id: h }, d); return false; }
  if (u.role !== 'patient' || !u.approved) throw E(409, 'This ID card already has a staff account or a registration waiting for approval.');
  await d.run('update users set role=?,hospital_id=? where cnic=?', role, h, c); return true; };
const cancelFuture = (id, d = D) => d.run("update appts set status='Cancelled' where doctor_id=? and date>=? and status='Waiting'", id, today());

// ---- first start: create the Owner (and demo data when asked)
async function seed() {
  if (DEMO && !(await one('select count(*) n from hospitals')).n) {
    await run('insert into hospitals(name) values(?),(?) on conflict (name) do nothing', 'City General Hospital', 'Al-Shifa Medical Centre');
    const h1 = (await one('select id from hospitals where name=?', 'City General Hospital')).id, h2 = (await one('select id from hospitals where name=?', 'Al-Shifa Medical Centre')).id, ig = { ignore: true };
    await mkUser('99999-9999999-9', 'Platform Owner', 'owner', 'owner123', ig);
    await mkUser('11111-1111111-1', 'City General Admin', 'admin', 'admin123', { hospital_id: h1, ...ig });
    await mkUser('12222-2222222-2', 'Al-Shifa Admin', 'admin', 'admin123', { hospital_id: h2, ...ig });
    await mkUser('88888-8888888-8', 'City General Lab', 'lab', 'lab123', { hospital_id: h1, ...ig });
    await mkUser('87777-7777777-7', 'Al-Shifa Lab', 'lab', 'lab123', { hospital_id: h2, ...ig });
    await mkUser('33333-3333333-3', 'Hamid Raza', 'patient', 'patient123', { age: 42, phone: '0300-1234567', ...ig });
    for (const d of [['22222-2222222-2', 'Dr. Ayesha Malik', 'General Medicine', h1, [1, 2, 3, 4, 5], '09:00', '12:00', 15], ['44444-4444444-4', 'Dr. Imran Qureshi', 'Pediatrics', h1, [1, 3, 5], '10:00', '13:00', 15],
      ['55555-5555555-5', 'Dr. Sana Rauf', 'Gynecology', h2, [2, 4, 6], '16:00', '19:00', 20], ['66666-6666666-6', 'Dr. Bilal Ahmad', 'Orthopedics', h2, [0, 1, 2, 3, 4, 5, 6], '17:00', '19:00', 15]]) {
      await mkUser(d[0], d[1], 'doctor', 'doctor123', { hospital_id: d[3], ...ig });
      await run('insert into doctors(cnic,name,dept,hospital_id,days,opd_start,opd_end,slot) values(?,?,?,?,?,?,?,?) on conflict (cnic) do nothing', d[0], d[1], d[2], d[3], JSON.stringify(d[4]), d[5], d[6], d[7]); }
    console.log('Demo data created (demo passwords: owner123 / admin123 / doctor123 / lab123 / patient123).');
  }
  if (!(await one("select count(*) n from users where role='owner'")).n) {
    const c = cn(process.env.OWNER_CNIC);
    if (c && process.env.OWNER_PASSWORD) { await mkUser(c, process.env.OWNER_NAME || 'Platform Owner', 'owner', process.env.OWNER_PASSWORD, { ignore: true }); console.log('Owner account created.'); }
    else console.warn('No owner account yet: set OWNER_CNIC and OWNER_PASSWORD (or SEED_DEMO=1) and redeploy.');
  }
}
let bootP; const boot = () => bootP || (bootP = (async () => { await ready(); await seed(); })().catch(e => { bootP = null; throw e; }));

const app = express();
app.use('/api/lab/upload', express.json({ limit: '5mb' })); app.use(express.json({ limit: '50kb' }));
app.use('/api', async (q, s, n) => { try {
  await boot(); const m = (q.headers.cookie || '').match(/sid=(\w+)/); q.token = m && m[1];
  q.user = m ? await one('select u.*,x.as_role from sessions x join users u on u.cnic=x.cnic where x.token=? and x.ts>?', m[1], Date.now() - SESSION_MS) : null;
  if (q.user && q.user.as_role) { q.user.role = q.user.as_role; q.user.hospital_id = null; } n();
} catch (e) { console.error(e); s.status(500).json({ error: 'The database is not reachable. Check DATABASE_URL in the project settings.' }); } });

app.get('/api/config', (q, s) => s.json({ demo: DEMO }));
app.post('/api/login', A(async (q, s) => {
  const c = cn(q.body.cnic); if (!c) throw E(401, 'ID card number or password is wrong.');
  if ((await one('select count(*) n from login_attempts where cnic=? and ts>?', c, Date.now() - 6e5)).n >= 5) throw E(429, 'Too many attempts. Wait 10 minutes.');
  const u = await one('select * from users where cnic=?', c);
  if (!u || !okPw(q.body.password, u)) { await run('insert into login_attempts(cnic,ts) values(?,?)', c, Date.now()); throw E(401, 'ID card number or password is wrong.'); }
  if (u.role !== q.body.role && q.body.role !== 'patient') throw E(403, `This ID card isn’t registered as ${q.body.role}. Choose the right login type.`);
  if (u.role === 'patient' && !u.approved) throw E(403, 'Your account is waiting for approval. You can log in after the hospital admin or owner registers you.');
  const t = crypto.randomBytes(24).toString('hex'), asP = q.body.role === 'patient' && u.role !== 'patient';
  await run('insert into sessions(token,cnic,as_role,ts) values(?,?,?,?)', t, c, asP ? 'patient' : null, Date.now());
  await run('delete from login_attempts where cnic=? or ts<?', c, Date.now() - 6e5);
  s.setHeader('Set-Cookie', `sid=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800${process.env.VERCEL || process.env.HTTPS ? '; Secure' : ''}`);
  s.json(await pub(asP ? { ...u, role: 'patient', hospital_id: null } : u)); }));
app.post('/api/register', A(async (q, s) => {
  const c = cn(q.body.cnic), n = String(q.body.name || '').trim().slice(0, 80), ph = String(q.body.phone || '').trim().slice(0, 20), ag = +q.body.age;
  if (!c || !n || !ph || !(ag >= 0 && ag <= 120) || String(q.body.password || '').length < 6) throw E(400, 'Fill every field. The password needs 6 or more characters.');
  if (await one('select 1 x from users where cnic=?', c)) throw E(409, 'This ID card already has an account. Log in instead (doctors, admins and the owner choose “Patient” under Login as).');
  const rh = +q.body.hospital_id || 0;
  await mkUser(c, n, 'patient', q.body.password, { age: ag, phone: ph, approved: 0, reg: (await one('select 1 x from hospitals where id=?', rh)) ? rh : null }); s.json({ ok: 1, pending: true }); }));
app.get('/api/public/hospitals', A(async (q, s) => s.json(await all('select id,name from hospitals order by name'))));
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
  const taken = await all("select slot,pid from appts where doctor_id=? and date=? and status<>'Cancelled'", d.id, date);
  out.slots = [...Array(nSlots(d)).keys()].map(i => { const a = taken.find(x => x.slot === i); return { i, time: timeOf(d, i), state: a ? (a.pid === q.user.cnic ? 'mine' : 'taken') : 'free' }; }); s.json(out); }));
app.post('/api/book', pat, A(async (q, s) => {
  const d = await one(`select ${DC} from doctors where id=?`, Number(q.body.doctor) || 0), c = String(q.body.complaint || '').trim().slice(0, 500), i = +q.body.slot;
  if (!d) throw E(404, 'Doctor not found.'); if (d.cnic === q.user.cnic) throw E(400, 'You can’t book an appointment with yourself.'); if (!c) throw E(400, 'Describe your complaint first.');
  const why = await closed(d, q.body.date); if (why) throw E(400, why);
  if (!(i >= 0 && i < nSlots(d))) throw E(400, 'Invalid slot.');
  try { await run('insert into appts(pid,doctor_id,doctor_name,hospital_id,hospital_name,date,slot,time,complaint,status) values(?,?,?,?,?,?,?,?,?,?)', q.user.cnic, d.id, d.name, d.hospital_id, await hosp(d.hospital_id), q.body.date, i, timeOf(d, i), c, 'Waiting'); }
  catch (e) { if (e.code === '23505') throw E(409, 'That slot was just taken.'); throw e; } s.json({ ok: 1 }); }));
app.get('/api/visits', pat, A(async (q, s) => s.json(await all(`select a.id,a.doctor_name,a.hospital_name hospital,a.first_doctor,(select string_agg(target,',') from reviews where appt_id=a.id) reviewed,a.date,a.time,a.complaint,a.status,
  case when a.status in ('Done','Awaiting report') then a.dx else '' end dx,case when a.status in ('Done','Awaiting report') then a.rx else '' end rx from appts a where a.pid=? order by a.date desc,a.slot desc`, q.user.cnic))));
const myWaiting = async q => { const a = await one("select * from appts where id=? and pid=? and status='Waiting'", Number(q.params.id) || 0, q.user.cnic); if (!a) throw E(404, 'Appointment not found or already started.'); return a; };
app.post('/api/visits/:id/cancel', pat, A(async (q, s) => { const a = await myWaiting(q); await run("update appts set status='Cancelled' where id=?", a.id); s.json({ ok: 1 }); }));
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
app.get('/api/admin/doctors', need('admin'), A(async (q, s) => s.json((await all(`select ${DC} from doctors where hospital_id=? order by name`, H(q))).map(d => ({ ...d, days: days(d), patients: nSlots(d) })))));
app.post('/api/admin/doctors', need('admin'), A(async (q, s) => {
  const h = H(q), b = vDoc(q.body), c = cn(q.body.cnic);
  if (!c) throw E(400, 'Enter a 13-digit ID card number.'); if (String(q.body.password || '').length < 6) throw E(400, 'The password needs 6 or more characters.');
  let ex = false; await tx(async t => { ex = await grant(c, b.name, 'doctor', q.body.password, h, t);
    await t.run('insert into doctors(cnic,hospital_id,name,dept,days,opd_start,opd_end,slot) values(?,?,?,?,?,?,?,?)', c, h, b.name, b.dept, JSON.stringify(b.days), b.start, b.end, b.slot); });
  s.json({ ok: 1, existing: ex }); }));
const ownDoc = async q => { const d = await one(`select ${DC} from doctors where id=? and hospital_id=?`, Number(q.params.id) || 0, H(q)); if (!d) throw E(404, 'Doctor not found.'); return d; }; // other hospitals' doctors look non-existent
app.put('/api/admin/doctors/:id', need('admin'), A(async (q, s) => {
  const d = await ownDoc(q), b = vDoc(q.body);
  await tx(async t => { if (d.start !== b.start || d.end !== b.end || d.slot !== b.slot || days(d).join() !== b.days.slice().sort().join()) await cancelFuture(d.id, t);
    await t.run('update doctors set name=?,dept=?,days=?,opd_start=?,opd_end=?,slot=? where id=?', b.name, b.dept, JSON.stringify(b.days.sort()), b.start, b.end, b.slot, d.id);
    await t.run('update users set name=? where cnic=?', b.name, d.cnic); await t.run('update appts set doctor_name=? where doctor_id=?', b.name, d.id); }); s.json({ ok: 1 }); }));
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
  s.json({ ok: 1, existing: await grant(c, n, 'lab', q.body.password, h) }); }));
app.delete('/api/admin/lab/:cnic', need('admin'), A(async (q, s) => { const u = await one("select * from users where cnic=? and role='lab' and hospital_id=?", q.params.cnic, H(q)); if (!u) throw E(404, 'Lab account not found.');
  await run('delete from users where cnic=?', u.cnic); await run('delete from sessions where cnic=?', u.cnic); s.json({ ok: 1 }); }));

// ---- owner and admin: approve or register patients (admins only see patients who chose their hospital)
const scope = q => q.user.role === 'admin' ? H(q) : null;
app.get('/api/staff/patients/pending', need('admin', 'owner'), A(async (q, s) => { const h = scope(q);
  s.json(await all("select u.cnic,u.name,u.age,u.phone,(select name from hospitals where id=u.reg_hospital_id) hospital from users u where u.role='patient' and u.approved=0" + (h ? ' and u.reg_hospital_id=?' : '') + ' order by u.name', ...(h ? [h] : []))); }));
const pend = async q => { const h = scope(q), u = await one("select * from users where cnic=? and role='patient' and approved=0" + (h ? ' and reg_hospital_id=?' : ''), q.params.cnic, ...(h ? [h] : [])); if (!u) throw E(404, 'Patient not found.'); return u; };
app.post('/api/staff/patients/:cnic/approve', need('admin', 'owner'), A(async (q, s) => { const u = await pend(q); await run('update users set approved=1 where cnic=?', u.cnic); s.json({ ok: 1 }); }));
app.delete('/api/staff/patients/:cnic', need('admin', 'owner'), A(async (q, s) => { const u = await pend(q); await run('delete from users where cnic=?', u.cnic); s.json({ ok: 1 }); }));
app.post('/api/staff/patients', need('admin', 'owner'), A(async (q, s) => {
  const c = cn(q.body.cnic), n = String(q.body.name || '').trim().slice(0, 80), ph = String(q.body.phone || '').trim().slice(0, 20), ag = +q.body.age;
  if (!c || !n || !ph || !(ag >= 0 && ag <= 120) || String(q.body.password || '').length < 6) throw E(400, 'Fill every field. The password needs 6 or more characters.');
  if (await one('select 1 x from users where cnic=?', c)) throw E(409, 'This ID card already has an account.');
  await mkUser(c, n, 'patient', q.body.password, { age: ag, phone: ph, approved: 1, reg: scope(q) }); s.json({ ok: 1 }); }));

// ---- platform owner
app.get('/api/owner/hospitals', need('owner'), A(async (q, s) => s.json(await Promise.all((await all('select id,name from hospitals order by name')).map(async h => ({ ...h,
  admins: await all("select cnic,name from users where role='admin' and hospital_id=?", h.id), doctors: (await one('select count(*) n from doctors where hospital_id=?', h.id)).n, labs: (await one("select count(*) n from users where role='lab' and hospital_id=?", h.id)).n,
  ...(await one("select round(avg(stars)::numeric,1)::float8 rating,count(*) nrev from reviews where target='hospital' and hospital_id=?", h.id)) }))))));
app.post('/api/owner/hospitals', need('owner'), A(async (q, s) => { const n = String(q.body.name || '').trim().slice(0, 100); if (!n) throw E(400, 'Enter a hospital name.');
  try { await run('insert into hospitals(name) values(?)', n); } catch (e) { if (e.code === '23505') throw E(409, 'That hospital already exists.'); throw e; } s.json({ ok: 1 }); }));
app.post('/api/owner/admins', need('owner'), A(async (q, s) => { const c = cn(q.body.cnic), n = String(q.body.name || '').trim().slice(0, 80), hid = Number(q.body.hospital_id) || 0;
  if (!c || !n || String(q.body.password || '').length < 6 || !(await one('select 1 x from hospitals where id=?', hid))) throw E(400, 'Fill every field. The password needs 6 or more characters.');
  s.json({ ok: 1, existing: await grant(c, n, 'admin', q.body.password, hid) }); }));
app.delete('/api/owner/hospitals/:id', need('owner'), A(async (q, s) => { // staff accounts go; past visits and reports stay in patients' history with the hospital name
  const h = await one('select * from hospitals where id=?', Number(q.params.id) || 0); if (!h) throw E(404, 'Hospital not found.');
  await tx(async t => { await t.run("update appts set status='Cancelled' where hospital_id=? and status in ('Waiting','In room','Awaiting report')", h.id); await t.run('update users set reg_hospital_id=null where reg_hospital_id=?', h.id);
    await t.run('delete from sessions where cnic in (select cnic from users where hospital_id=?)', h.id); await t.run('delete from users where hospital_id=?', h.id);
    await t.run('delete from leaves where doctor_id in (select id from doctors where hospital_id=?)', h.id); await t.run('delete from doctors where hospital_id=?', h.id); await t.run('delete from hospitals where id=?', h.id); }); s.json({ ok: 1 }); }));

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
      { label: 'Waiting for approval', value: await n1("select count(*) n from users where role='patient' and approved=0 and reg_hospital_id=?", h), icon: 'usercheck', tone: 'warn' },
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
      { label: 'Patients', value: await n1("select count(*) n from users where role='patient' and approved=1"), icon: 'users', tone: 'ok' },
      { label: 'Waiting for approval', value: await n1("select count(*) n from users where role='patient' and approved=0"), icon: 'usercheck', tone: 'warn' }],
      bar: { title: 'Completed visits by hospital', labels: r.map(x => x.label), values: r.map(x => x.value) }, donut: await dn('All visits by status', 'select status label,count(*) value from appts group by status') }; }
  else { o = { cards: [{ label: 'Upcoming', value: await n1("select count(*) n from appts where pid=? and status='Waiting' and date>=?", u.cnic, t), icon: 'calendar', tone: 'warn' },
      { label: 'Awaiting report', value: await n1("select count(*) n from appts where pid=? and status='Awaiting report'", u.cnic), icon: 'flask' },
      { label: 'Completed visits', value: await n1("select count(*) n from appts where pid=? and status='Done'", u.cnic), icon: 'check', tone: 'ok' },
      { label: 'Lab reports ready', value: await n1("select count(*) n from lab_reports where pid=? and status='Ready'", u.cnic), icon: 'file' }],
      donut: await dn('My visits by status', 'select status label,count(*) value from appts where pid=? group by status', u.cnic) }; }
  o.next = await all("select a.doctor_name,a.hospital_name,a.date,a.time from appts a where a.pid=? and a.status='Waiting' and a.date>=? order by a.date,a.slot limit 3", u.cnic, t);
  s.json(o); }));

module.exports = app;
