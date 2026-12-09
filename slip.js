// Appointment slip (PDF). Built with pdf-lib, which needs no font or file access, so it runs on Vercel.
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const { logoPng } = require('./slip-assets');
const C = { navy: rgb(.039, .2, .4), blue: rgb(.043, .435, .659), teal: rgb(.059, .71, .65), ink: rgb(.08, .16, .23), mute: rgb(.36, .45, .52), line: rgb(.8, .87, .91), soft: rgb(.93, .96, .98), white: rgb(1, 1, 1), green: rgb(.06, .42, .25), red: rgb(.64, .17, .12), amber: rgb(.52, .34, 0) };
const OK = new Set([0x2018, 0x2019, 0x201C, 0x201D, 0x2013, 0x2014, 0x2026, 0x20AC, 0x2022]); // extra characters the standard PDF fonts can draw
const clean = s => Array.from(String(s ?? '').replace(/[\r\n\t]+/g, ' ')).map(ch => { const c = ch.codePointAt(0); return (c >= 32 && c <= 126) || (c >= 160 && c <= 255) || OK.has(c) ? ch : '?'; }).join('').replace(/\?{2,}/g, '?');
const STATUS = { Waiting: ['CONFIRMED', C.green], 'In room': ['IN PROGRESS', C.blue], 'Awaiting report': ['AWAITING REPORT', C.amber], Done: ['COMPLETED', C.navy], 'No-show': ['MISSED', C.red], Cancelled: ['CANCELLED', C.red] };

async function makeSlip(d) {
  const doc = await PDFDocument.create();
  doc.setTitle(`Appointment Slip ${d.slipNo}`); doc.setAuthor('PARMS'); doc.setCreator('PARMS'); doc.setSubject('Patient’s Appointment & Record Management System');
  const W = 595.28, H = 841.89, M = 34, CW = W - 2 * M, page = doc.addPage([W, H]);
  const reg = await doc.embedFont(StandardFonts.Helvetica), bold = await doc.embedFont(StandardFonts.HelveticaBold), logo = await doc.embedPng(logoPng);
  const tw = (s, size, b) => (b ? bold : reg).widthOfTextAtSize(clean(s), size);
  const T = (s, x, top, size, o = {}) => page.drawText(clean(s), { x, y: H - top - size * 0.8, size, font: o.bold ? bold : reg, color: o.color || C.ink });
  const R = (x, top, w, h, o = {}) => page.drawRectangle({ x, y: H - top - h, width: w, height: h, color: o.fill, borderColor: o.border, borderWidth: o.border ? (o.bw || 0.8) : 0 });
  const wrap = (s, size, maxW, b) => { const f = b ? bold : reg, words = clean(s).split(' ').filter(Boolean), out = []; let cur = '';
    for (const w of words) { const t = cur ? cur + ' ' + w : w; if (f.widthOfTextAtSize(t, size) <= maxW) cur = t; else { if (cur) out.push(cur); cur = w;
      while (f.widthOfTextAtSize(cur, size) > maxW) { let i = cur.length; while (i > 1 && f.widthOfTextAtSize(cur.slice(0, i), size) > maxW) i--; out.push(cur.slice(0, i)); cur = cur.slice(i); } } }
    if (cur) out.push(cur); return out.length ? out : ['-']; };

  // watermark: the PARMS logo, very light so the text on top stays easy to read
  const ww = 400, wh = ww * logo.height / logo.width; page.drawImage(logo, { x: (W - ww) / 2, y: (H - wh) / 2 - 20, width: ww, height: wh, opacity: 0.06 });

  // header
  const lw = 92, lh = lw * logo.height / logo.width; page.drawImage(logo, { x: M, y: H - 26 - lh, width: lw, height: lh });
  T('PARMS', M + 108, 26, 27, { bold: 1, color: C.navy });
  T('Patient’s Appointment & Record Management System', M + 108, 60, 11.5, { bold: 1, color: C.blue });
  T('Online appointment confirmation', M + 108, 78, 9, { color: C.mute });
  page.drawRectangle({ x: M, y: H - 108, width: CW, height: 2.2, color: C.blue }); page.drawRectangle({ x: M, y: H - 110.2, width: CW * 0.22, height: 2.2, color: C.teal });

  // hospital + title
  T('HOSPITAL', M, 120, 7.5, { bold: 1, color: C.mute });
  const hl = wrap(d.hospital, 17, 330, 1).slice(0, 2); hl.forEach((l, i) => T(l, M, 131 + i * 20, 17, { bold: 1, color: C.navy }));
  const tt = 'APPOINTMENT SLIP'; T(tt, W - M - tw(tt, 14, 1), 121, 14, { bold: 1, color: C.blue });
  const [sl, sc] = STATUS[d.status] || [String(d.status).toUpperCase(), C.ink], sw = tw(sl, 9.5, 1) + 20;
  R(W - M - sw, 142, sw, 20, { border: sc, bw: 1.2 }); T(sl, W - M - sw + 10, 147, 9.5, { bold: 1, color: sc });

  // key boxes
  let y = 134 + Math.max(hl.length, 1) * 20 + 14; if (y < 176) y = 176;
  const bw = (CW - 20) / 3; [['SLIP NO.', d.slipNo], ['TOKEN NO.', String(d.token)], ['APPOINTMENT TIME', d.timeText]].forEach((b, i) => {
    const x = M + i * (bw + 10); R(x, y, bw, 50, { fill: C.soft, border: C.line }); page.drawRectangle({ x, y: H - y - 50, width: 3.5, height: 50, color: C.teal });
    T(b[0], x + 12, y + 9, 7.5, { bold: 1, color: C.mute }); T(b[1], x + 12, y + 24, 17, { bold: 1, color: C.navy }); });
  y += 50 + 12;

  const section = t => { R(M, y, CW, 17, { fill: C.blue }); T(t, M + 8, y + 4.5, 8.5, { bold: 1, color: C.white }); y += 17 + 7; };
  const row = fields => { const cw = (CW - 12) / fields.length; let h = 0; const cells = fields.map(([l, v]) => { const ls = wrap(v, 10.5, cw - 6, 1).slice(0, 2); h = Math.max(h, 12 + ls.length * 13); return { l, ls }; });
    cells.forEach((c, i) => { const x = M + 4 + i * cw; T(c.l.toUpperCase(), x, y, 7, { bold: 1, color: C.mute }); c.ls.forEach((t, k) => T(t, x, y + 10 + k * 13, 10.5, { bold: 1 })); });
    y += h + 4; page.drawRectangle({ x: M, y: H - y, width: CW, height: 0.5, color: C.line }); y += 5; };

  section('APPOINTMENT DETAILS');
  row([['Appointment date', d.dateText], ['Appointment time', d.timeText]]);
  row([['Consulting doctor', d.doctor], ['Department', d.dept]]);
  row([['Doctor’s OPD timing', d.opdTiming], ['Hospital', d.hospital]]);
  y += 3; section('PATIENT DETAILS');
  row([['Patient name', d.patient.name], ['ID card number', d.patient.cnic]]);
  row([['Age', d.patient.age != null ? d.patient.age + ' years' : '-'], ['Phone', d.patient.phone || '-']]);
  y += 3; section('REASON FOR VISIT');
  const clip = (ls, n, size, maxW) => { if (ls.length <= n) return ls; const k = ls.slice(0, n); let t = k[n - 1]; while (t.length > 1 && reg.widthOfTextAtSize(t + '…', size) > maxW) t = t.slice(0, -1); k[n - 1] = t + '…'; return k; };
  const cl = clip(wrap(d.complaint || '-', 10, CW - 20), 4, 10, CW - 20); const ch = cl.length * 13 + 12;
  R(M, y, CW, ch, { border: C.line }); cl.forEach((t, i) => T(t, M + 10, y + 7 + i * 13, 10)); y += ch + 8;
  section('BOOKING INFORMATION');
  row([['Booked on', d.bookedAtText], ['Booked through', 'PARMS online portal']]);
  row([['Can be cancelled until', d.cancelText], ['Appointment ID', String(d.apptId)]]);
  y += 3; section('IMPORTANT INSTRUCTIONS');
  const notes = ['Please arrive at least 15 minutes before your appointment time and show this slip at the reception.', 'Bring your original ID card and any earlier prescriptions or lab reports.',
    'This slip is valid only for the doctor, date and time printed above.', 'You can cancel from the PARMS portal (My visits) until 2 hours before the appointment time. After that it cannot be cancelled.',
    'Only one active appointment is allowed per patient. You can book again after this one is finished or cancelled.'];
  notes.forEach(n => { const ls = wrap(n, 8.6, CW - 22); page.drawCircle({ x: M + 8, y: H - y - 5.2, size: 1.6, color: C.teal }); ls.forEach((t, i) => T(t, M + 16, y + i * 11, 8.6, { color: C.ink })); y += ls.length * 11 + 2; });

  // footer
  page.drawRectangle({ x: M, y: 52, width: CW, height: 0.8, color: C.line });
  const f1 = 'This is a computer-generated slip and does not need a signature or stamp.'; T(f1, (W - tw(f1, 8)) / 2, H - 52 + 6, 8, { color: C.mute });
  const f2 = `Generated on ${d.generatedText}  |  PARMS - Patient’s Appointment & Record Management System`; T(f2, (W - tw(f2, 7.2)) / 2, H - 52 + 19, 7.2, { color: C.mute });
  return Buffer.from(await doc.save());
}
module.exports = { makeSlip };
