// Läuft automatisch bei jeder bestätigten Formular-Einsendung (Netlify-Ereignis "submission-created").
// Für das Formular "bestellung" wird die Bestellung per E-Mail über das Strato-Postfach verschickt.
// Einstellungen in Netlify unter Project configuration, Environment variables:
//   SMTP_USER          Absender-Postfach, z. B. info@kkv-2012.de (Pflicht)
//   SMTP_PASS          Passwort dieses Postfachs (Pflicht, nur bei Netlify hinterlegen)
//   BESTELL_AN         Empfänger, kommagetrennt (Standard: timo@kkv-2012.de)
//   BESTELL_CC         Kopie, kommagetrennt (Standard: keine)
//   BESTAETIGUNG       "ja" = zusätzlich Bestätigung an den Besteller (Standard: aus)
import tls from 'node:tls';
import net from 'node:net';
import { randomBytes } from 'node:crypto';

// Kleiner SMTP-Versand ohne Zusatzpakete (SSL auf Port 465, wie bei Strato).
function smtpSenden({ host, port, secure = true, user, pass }, { from, to, data }) {
  return new Promise((resolve, reject) => {
    const sock = secure ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
    sock.setEncoding('utf8'); sock.setTimeout(20000, () => { sock.destroy(); reject(new Error('SMTP Zeitüberschreitung')); });
    let buf = ''; const queue = [];
    sock.on('data', c => { buf += c; let m; while ((m = buf.match(/^(\d{3})([ -])(.*)\r?\n/m))) { const idx = buf.indexOf(m[0]); const line = buf.slice(0, idx + m[0].length); buf = buf.slice(idx + m[0].length); if (m[2] === ' ') { const w = queue.shift(); w && w(parseInt(m[1], 10), line); } } });
    sock.on('error', reject);
    const lies = () => new Promise(r => queue.push((code, line) => r({ code, line })));
    const cmd = async (c, ok) => { if (c !== null) sock.write(c + '\r\n'); const r = await lies(); if (!ok.includes(r.code)) throw new Error('SMTP ' + r.code + ' bei ' + (c || 'Verbindung').split(' ')[0] + ': ' + r.line.trim()); return r; };
    (async () => {
      await cmd(null, [220]);
      await cmd('EHLO kkv-2012.de', [250]);
      await cmd('AUTH LOGIN', [334]);
      await cmd(Buffer.from(user).toString('base64'), [334]);
      await cmd(Buffer.from(pass).toString('base64'), [235]);
      await cmd(`MAIL FROM:<${from}>`, [250]);
      for (const t of to) await cmd(`RCPT TO:<${t}>`, [250, 251]);
      await cmd('DATA', [354]);
      await cmd(data.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..') + '\r\n.', [250]);
      try { await cmd('QUIT', [221]); } catch {}
      sock.end(); resolve();
    })().catch(e => { sock.destroy(); reject(e); });
  });
}

const b64 = s => Buffer.from(s).toString('base64').replace(/.{76}/g, '$&\r\n');
const kopf = s => /^[\x20-\x7e]*$/.test(s) ? s : '=?UTF-8?B?' + Buffer.from(s).toString('base64') + '?=';
function mime({ from, fromName, to, cc, replyTo, subject, text, html, attachments = [] }) {
  const b1 = 'kkv' + randomBytes(8).toString('hex'), b2 = 'alt' + randomBytes(8).toString('hex');
  const h = [`From: ${kopf(fromName)} <${from}>`, `To: ${to.join(', ')}`];
  if (cc && cc.length) h.push(`Cc: ${cc.join(', ')}`);
  if (replyTo) h.push(`Reply-To: ${replyTo}`);
  h.push(`Subject: ${kopf(subject)}`, `Date: ${new Date().toUTCString()}`, `Message-ID: <${randomBytes(12).toString('hex')}@kkv-2012.de>`, 'MIME-Version: 1.0', `Content-Type: multipart/mixed; boundary="${b1}"`);
  let body = `--${b1}\r\nContent-Type: multipart/alternative; boundary="${b2}"\r\n\r\n`
    + `--${b2}\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64(text)}\r\n`
    + (html ? `--${b2}\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64(html)}\r\n` : '')
    + `--${b2}--\r\n`;
  for (const a of attachments) body += `--${b1}\r\nContent-Type: ${a.contentType}; name="${a.filename}"\r\nContent-Disposition: attachment; filename="${a.filename}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${a.content.toString('base64').replace(/.{76}/g, '$&\r\n')}\r\n`;
  return h.join('\r\n') + '\r\n\r\n' + body + `--${b1}--`;
}

async function senden(cfg, m) {
  const empf = [...m.to, ...(m.cc || [])];
  await smtpSenden(cfg, { from: m.from, to: empf, data: mime(m) });
}

const FELDER = [
  ['bestellnummer', 'Bestellnummer'], ['vorname', 'Vorname'], ['nachname', 'Nachname'],
  ['email', 'E-Mail'], ['telefon', 'Telefon'], ['warengruppen', 'Warengruppen'],
  ['positionen', 'Positionen'], ['summe', 'Summe'], ['anmerkungen', 'Anmerkungen'],
];
const liste = (s, d) => String(s || d || '').split(',').map(x => x.trim()).filter(Boolean);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function dateiUrl(v) {
  if (!v) return '';
  if (typeof v === 'string') return v;
  return v.url || '';
}

export async function handler(event) {
  let p;
  try { p = JSON.parse(event.body).payload; } catch { return { statusCode: 400, body: 'kein Payload' }; }
  if (!p || p.form_name !== 'bestellung') return { statusCode: 200, body: 'nicht relevant' };

  const env = process.env;
  if (!env.SMTP_USER || !env.SMTP_PASS) { console.error('SMTP_USER oder SMTP_PASS fehlt'); return { statusCode: 200, body: 'SMTP nicht konfiguriert' }; }

  const d = p.data || {};
  const name = [d.vorname, d.nachname].filter(Boolean).join(' ');
  const nr = d.bestellnummer || p.id;

  const text = FELDER.filter(([k]) => d[k]).map(([k, l]) => `${l}:\n${d[k]}`).join('\n\n')
    + `\n\nEingegangen: ${p.created_at || ''}\nAlle Bestellungen: Netlify, Forms, "bestellung"`;
  const html = `<h2 style="font-family:Arial,sans-serif;color:#7A2A6E">Neue Bestellung ${esc(nr)}</h2>`
    + '<table style="font-family:Arial,sans-serif;font-size:14px;border-collapse:collapse">'
    + FELDER.filter(([k]) => d[k]).map(([k, l]) => `<tr><td style="padding:6px 12px 6px 0;vertical-align:top;color:#6E6172"><b>${l}</b></td><td style="padding:6px 0;white-space:pre-wrap">${esc(d[k])}</td></tr>`).join('')
    + '</table>';

  const attachments = [];
  const url = dateiUrl(d.bestellschein);
  if (url) {
    try {
      const r = await fetch(url);
      if (r.ok) attachments.push({ filename: `Bestellung_${nr}.pdf`, content: Buffer.from(await r.arrayBuffer()), contentType: 'application/pdf' });
    } catch (e) { console.error('Bestellschein nicht geladen', e.message); }
  }

  const cfg = { host: env.SMTP_HOST || 'smtp.strato.de', port: Number(env.SMTP_PORT || 465), secure: env.SMTP_SECURE !== 'nein', user: env.SMTP_USER, pass: env.SMTP_PASS };
  const an = liste(env.BESTELL_AN, 'timo@kkv-2012.de');

  try {
    await senden(cfg, {
      from: env.SMTP_USER, fromName: 'KKV Shop', to: an, cc: liste(env.BESTELL_CC, ''),
      replyTo: d.email || undefined,
      subject: `Neue Bestellung ${nr} von ${name}${d.summe ? ' (' + d.summe + ')' : ''}`,
      text, html, attachments,
    });
    if (String(env.BESTAETIGUNG).toLowerCase() === 'ja' && d.email) {
      await senden(cfg, {
        from: env.SMTP_USER, fromName: 'KKV Shop', to: [d.email], replyTo: an[0],
        subject: `Deine Bestellanfrage beim KKV (${nr})`,
        text: `Hallo ${d.vorname || ''},\n\nvielen Dank für deine Bestellanfrage. Wir melden uns, sobald alles da ist. Bezahlt wird bei Abholung.\n\n${text.split('\n\nEingegangen:')[0]}\n\nKürten Alaaf!\nKürtener Karnevalsverein von 2012 e.V.`,
        attachments,
      });
    }
    return { statusCode: 200, body: 'versendet' };
  } catch (e) {
    console.error('Versand fehlgeschlagen', e.message);
    return { statusCode: 500, body: 'Versand fehlgeschlagen' };
  }
}
