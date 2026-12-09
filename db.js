// Database layer. Online: PostgreSQL via DATABASE_URL (Neon on Vercel). Local fallback: PGlite (real PostgreSQL in a local folder).
const path = require('path'), fs = require('fs');
const URL_ = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRES_URL_NON_POOLING || '';
const ONLINE = !!URL_;
const conv = sql => { let i = 0; return sql.replace(/\?/g, () => '$' + (++i)); };           // ? -> $1, $2 ...
const norm = rows => (rows || []).map(r => { for (const k in r) { const v = r[k]; if (typeof v === 'bigint') r[k] = Number(v); else if (v instanceof Uint8Array && !Buffer.isBuffer(v)) r[k] = Buffer.from(v); } return r; });
const clean = p => p.map(x => (x === undefined ? null : x));
const api = exec => {
  const all = async (sql, ...p) => norm((await exec(conv(sql), clean(p))).rows);
  return { all, one: async (sql, ...p) => (await all(sql, ...p))[0], run: async (sql, ...p) => { const r = await exec(conv(sql), clean(p)); return { changes: r.rowCount ?? r.affectedRows ?? 0 }; } };
};
let G, txf;
async function connect() {
  if (ONLINE) {
    const { Pool, types } = require('pg');
    types.setTypeParser(20, v => parseInt(v, 10)); types.setTypeParser(1700, v => parseFloat(v));
    const u = new URL(URL_); u.searchParams.delete('channel_binding');
    const local = /^(localhost|127\.0\.0\.1)$/.test(u.hostname);
    const pool = new Pool({ connectionString: u.toString(), max: +process.env.PG_POOL_MAX || 3, idleTimeoutMillis: 10000, connectionTimeoutMillis: 15000, ssl: local ? false : { rejectUnauthorized: false } });
    pool.on('error', e => console.error('db pool error:', e.message));
    G = api((t, p) => pool.query(t, p));
    txf = async fn => { const c = await pool.connect(); try { await c.query('begin'); const r = await fn(api((t, p) => c.query(t, p))); await c.query('commit'); return r; } catch (e) { try { await c.query('rollback'); } catch (_) {} throw e; } finally { c.release(); } };
  } else {
    if (process.env.VERCEL) throw new Error('DATABASE_URL is not set. Add the Neon database to this Vercel project (Storage tab) and redeploy.');
    const mod = '@electric-sql/pglite'; const { PGlite } = await import(mod);
    const dir = process.env.LOCAL_DB || path.join(__dirname, 'data', 'pglite'); fs.mkdirSync(path.dirname(dir), { recursive: true });
    const lite = new PGlite(dir); await lite.waitReady;
    G = api((t, p) => lite.query(t, p));
    txf = fn => lite.transaction(async t => fn(api((s, p) => t.query(s, p))));
  }
}
const SCHEMA = [
  `create table if not exists hospitals(id serial primary key,name text unique not null)`,
  `create table if not exists users(cnic text primary key,name text not null,role text not null,hospital_id integer,salt text,hash text,age integer,phone text,approved integer default 1,reg_hospital_id integer)`,
  `alter table users add column if not exists email text`,
  `create table if not exists password_resets(id serial primary key,cnic text,salt text,code_hash text,exp bigint,attempts integer default 0,used integer default 0,ts bigint)`,
  `create table if not exists doctors(id serial primary key,cnic text unique,hospital_id integer not null,name text,dept text,days text,opd_start text,opd_end text,slot integer)`,
  `create table if not exists leaves(doctor_id integer,date text,primary key(doctor_id,date))`,
  `create table if not exists appts(id serial primary key,pid text,doctor_id integer,doctor_name text,hospital_id integer,hospital_name text,date text,slot integer,time text,complaint text,status text,dx text default '',rx text default '',notes text default '',first_doctor text)`,
  `alter table appts add column if not exists booked_at bigint`,
  `create unique index if not exists appts_slot_uq on appts(doctor_id,date,slot) where status<>'Cancelled'`,
  `create table if not exists sessions(token text primary key,cnic text,as_role text,ts bigint)`,
  `create table if not exists reviews(id serial primary key,appt_id integer,target text,pid text,doctor_id integer,doctor_name text,hospital_id integer,hospital_name text,stars integer,text text,date text,unique(appt_id,target))`,
  `create table if not exists lab_reports(id serial primary key,pid text,hospital_id integer,hospital_name text,doctor_id integer,doctor_name text,test text,summary text default '',status text,file_ext text,file_name text,lab_name text,requested_at text,ready_at text,appt_id integer)`,
  `create table if not exists report_files(report_id integer primary key,ext text,data bytea)`,
  `create table if not exists access_log(id serial primary key,doctor_cnic text,pid text,ts bigint)`,
  `create table if not exists login_attempts(cnic text,ts bigint)`
];
const OPTIONAL = [`create unique index if not exists appts_one_active on appts(pid) where status in ('Waiting','In room')`]; // one active appointment per patient (skipped if old data already breaks the rule)
let readyP;
const ready = () => readyP || (readyP = (async () => { await connect(); for (const s of SCHEMA) await G.run(s); for (const s of OPTIONAL) { try { await G.run(s); } catch (e) { console.warn('Optional index skipped:', e.message); } } })().catch(e => { readyP = null; throw e; }));
module.exports = { ready, ONLINE, one: (...a) => G.one(...a), all: (...a) => G.all(...a), run: (...a) => G.run(...a), tx: fn => txf(fn) };
