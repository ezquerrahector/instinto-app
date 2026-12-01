'use strict';
// INSTINTO V10 — correos transaccionales al cliente (pedido confirmado, pedido enviado).
// Se envían desde el outbox (reintentos limitados) y solo si runtime.emails.enabled === true y existe el
// secreto INSTINTO_SMTP = {"host","port","user","pass","from"} (buzón del dominio en Webempresa).
// Idempotencia: cada correo marca purchase.emails.<tipo>SentAt; un reintento no reenvía uno ya enviado.
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const money = c => (Number(c || 0) / 100).toLocaleString('es-MX', {style: 'currency', currency: 'MXN'});
const folio = p => p.id.slice(1, 9).toUpperCase();

function layout(title, bodyHtml) {
  return `<!doctype html><html lang="es"><body style="margin:0;background:#f6f4ef;font-family:Arial,sans-serif;color:#12120f">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:28px 12px">
<table role="presentation" width="100%" style="max-width:560px;background:#fffcf7;border:1px solid #e5dfd5" cellpadding="0" cellspacing="0">
<tr><td style="padding:26px 28px;border-bottom:1px solid #e5dfd5;text-align:center">
<div style="font-family:Cinzel,Georgia,serif;letter-spacing:.24em;font-size:20px">INSTINTO</div>
<div style="font-size:9px;letter-spacing:.36em;color:#7e776c;padding-top:6px">FRAGANCIAS</div></td></tr>
<tr><td style="padding:26px 28px"><h1 style="font-family:Georgia,serif;font-weight:400;font-size:22px;margin:0 0 14px">${esc(title)}</h1>${bodyHtml}</td></tr>
<tr><td style="padding:18px 28px;border-top:1px solid #e5dfd5;font-size:12px;color:#756f64;text-align:center">
<em>No todo se ve, algunas cosas se sienten.</em><br>instintofragancias.com</td></tr></table></td></tr></table></body></html>`;
}
function itemsTable(p) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:14px;margin:12px 0">${p.items.map(i =>
    `<tr><td style="padding:8px 0;border-bottom:1px solid #eee">${i.qty} × ${esc(i.brand)} · ${esc(i.name)} · ${i.size} ml${i.gift ? `<br><span style="color:#756f64;font-size:12px">Regalo: ${esc(i.giftText || 'sin dedicatoria')}</span>` : ''}</td>
     <td align="right" style="padding:8px 0;border-bottom:1px solid #eee">${money(i.unitPriceCents * i.qty)}</td></tr>`).join('')}
    <tr><td style="padding:8px 0">Envío (${esc(p.shipping?.carrier || '')} ${esc(p.shipping?.service || '')})</td><td align="right">${money(p.shippingCents)}</td></tr>
    ${p.discountCents ? `<tr><td style="padding:8px 0">${p.coupon?.kind === 'gift' ? 'Saldo de regalo' : 'Cupón'} ${esc(p.coupon?.code || '')}</td><td align="right">−${money(p.discountCents)}</td></tr>` : ''}
    <tr><td style="padding:8px 0;font-weight:bold">Total pagado</td><td align="right" style="font-weight:bold">${money(p.totalCents)}</td></tr></table>`;
}
function paidEmail(p) {
  const a = p.address;
  const html = layout(`Gracias, ${a.firstName}. Tu pedido está confirmado`,
    `<p style="font-size:14px;line-height:1.6">${p.totalCents === 0 ? 'Tu pedido quedó cubierto con tu saldo de regalo.' : 'Mercado Pago confirmó tu pago.'} Folio <strong>${folio(p)}</strong>. Elaboraremos tu fragancia y te enviaremos otro correo con tu número de rastreo cuando salga.</p>
    ${itemsTable(p)}
    <p style="font-size:13px;line-height:1.6;color:#4a463f"><strong>Entrega:</strong> ${esc(a.street)}, ${esc(a.colony)}, ${esc(a.city)}, ${esc(a.state)}, CP ${esc(a.postal)}</p>
    <p style="font-size:12px;color:#756f64">¿Dudas? Responde a este correo citando tu folio.</p>`);
  return {to: a.email, subject: `INSTINTO · Pedido ${folio(p)} confirmado`, html,
    text: `Gracias, ${a.firstName}. Tu pedido ${folio(p)} está confirmado. Total ${money(p.totalCents)}. Te enviaremos el rastreo cuando salga.`};
}
function shippedEmail(p) {
  const s = p.shipment, a = p.address;
  const url = s.packages?.find(x => x.trackingUrl)?.trackingUrl || '';
  const html = layout('Tu pedido va en camino',
    `<p style="font-size:14px;line-height:1.6">Tu pedido <strong>${folio(p)}</strong> ya tiene guía de envío.</p>
    <p style="font-size:15px;line-height:1.8">Paquetería: <strong>${esc(s.carrier)}</strong><br>Número de rastreo: <strong>${esc(s.trackingNumber)}</strong></p>
    ${url ? `<p><a href="${esc(url)}" style="display:inline-block;background:#12120f;color:#fff;padding:12px 18px;text-decoration:none;font-size:13px;letter-spacing:.08em">RASTREAR MI ENVÍO</a></p>` : ''}
    <p style="font-size:13px;color:#4a463f">Destino: ${esc(a.city)}, ${esc(a.state)}, CP ${esc(a.postal)}</p>`);
  return {to: a.email, subject: `INSTINTO · Pedido ${folio(p)} enviado · rastreo ${s.trackingNumber}`, html,
    text: `Tu pedido ${folio(p)} va en camino. ${s.carrier} · rastreo ${s.trackingNumber}${url ? ' · ' + url : ''}`};
}

// Seguimiento: un correo por etapa (en camino, en reparto, en sucursal, entregado, problema). Copia a INSTINTO (copyTo).
const TRACK_STAGES = {
  transit: ['Tu pedido va en camino', 'La paquetería ya tiene tu paquete y está en tránsito hacia tu ciudad.'],
  out: ['Tu pedido llega hoy', 'Tu paquete salió a reparto: hoy debería llegar a tu dirección. Procura que haya alguien para recibirlo.'],
  branch: ['Tu pedido está en sucursal', 'Tu paquete está en una sucursal de la paquetería. Si no te lo entregan a domicilio, puedes recogerlo ahí con una identificación y tu número de rastreo.'],
  delivered: ['Tu pedido fue entregado', '¡Tu fragancia ya está contigo! Gracias por elegir INSTINTO. Nos encantará saber qué te pareció: responde a este correo cuando la pruebes.'],
  problem: ['Hubo un inconveniente con tu entrega', 'La paquetería reportó un inconveniente al entregar tu paquete. Responde a este correo o escríbenos para resolverlo cuanto antes.']};
function trackingEmail(p, stage) {
  const [title, body] = TRACK_STAGES[stage], s = p.shipment, a = p.address;
  const url = s.packages?.find(x => x.trackingUrl)?.trackingUrl || '';
  const html = layout(title, `<p style="font-size:14px;line-height:1.6">Hola ${esc(a.firstName)}, ${esc(body)}</p>
    <p style="font-size:14px;line-height:1.8">Pedido <strong>${folio(p)}</strong><br>Paquetería: <strong>${esc(s.carrier)}</strong> · Rastreo: <strong>${esc(s.trackingNumber)}</strong>${s.trackingDetail ? `<br><span style="color:#756f64;font-size:12px">Último estatus: ${esc(s.trackingDetail)}</span>` : ''}</p>
    ${url ? `<p><a href="${esc(url)}" style="display:inline-block;background:#12120f;color:#fff;padding:12px 18px;text-decoration:none;font-size:13px;letter-spacing:.08em">RASTREAR MI ENVÍO</a></p>` : ''}`);
  return {to: a.email, subject: `INSTINTO · ${title} · pedido ${folio(p)}`, html,
    text: `Hola ${a.firstName}, ${body} Pedido ${folio(p)} · ${s.carrier} · rastreo ${s.trackingNumber}${url ? ' · ' + url : ''}`};
}
async function sendTrackingEmail({db, mailerFactory, purchaseId, stage, now = Date.now()}) {
  if (!TRACK_STAGES[stage]) throw Error('invalid_stage');
  const runtime = (await db.doc('instinto_private/runtime').get()).data() || {};
  if (runtime.emails?.enabled !== true) return 'disabled';
  const ref = db.doc('instinto_web_purchases/' + purchaseId), p = (await ref.get()).data();
  if (!p || p.state !== 'paid' || p.shipment?.state !== 'label_ready') return 'skipped';
  const key = 'track_' + stage + 'SentAt';
  if (p.emails?.[key]) return 'already_sent';
  const info = await mailerFactory().send(trackingEmail(p, stage), {bcc: runtime.emails.copyTo || undefined});
  await ref.update({['emails.' + key]: now, ['emails.track_' + stage + 'MessageId']: info.messageId});
  return 'sent';
}

function createMailer({smtp, transportFactory}) {
  if (!smtp || !smtp.host || !smtp.user || !smtp.pass || !smtp.from) throw Error('smtp_not_configured');
  const transport = (transportFactory || (o => require('nodemailer').createTransport(o)))({
    host: smtp.host, port: Number(smtp.port) || 465, secure: (Number(smtp.port) || 465) === 465, auth: {user: smtp.user, pass: smtp.pass}});
  return {async send(msg, {bcc} = {}) {
    const info = await transport.sendMail({from: smtp.from, replyTo: smtp.replyTo || smtp.from, ...(bcc ? {bcc} : {}), ...msg});
    return {messageId: String(info.messageId || '')};
  }};
}

// kind: 'paid' | 'shipped'. Devuelve 'sent' | 'already_sent' | 'disabled'.
async function sendPurchaseEmail({db, mailerFactory, kind, purchaseId, now = Date.now()}) {
  const runtime = (await db.doc('instinto_private/runtime').get()).data() || {};
  if (runtime.emails?.enabled !== true) return 'disabled';
  const ref = db.doc('instinto_web_purchases/' + purchaseId);
  const p = (await ref.get()).data();
  if (!p) throw Error('purchase_not_found');
  if (p.emails?.[kind + 'SentAt']) return 'already_sent';
  if (kind === 'paid' && p.state !== 'paid') throw Error('purchase_not_paid');
  if (kind === 'shipped' && p.shipment?.state !== 'label_ready') throw Error('label_not_ready');
  const msg = kind === 'paid' ? paidEmail(p) : shippedEmail(p);
  const info = await mailerFactory().send(msg, {bcc: runtime.emails.copyTo || undefined});
  await ref.update({['emails.' + kind + 'SentAt']: now, ['emails.' + kind + 'MessageId']: info.messageId});
  return 'sent';
}

// ── Regalos ─────────────────────────────────────────────────────────────
const giftWhat = g => g.mode === 'open' ? `un saldo de ${money(g.valueCents)} para la fragancia que tú elijas` : `<strong>${esc(g.productName)}</strong>`;
function giftPaidEmail(g) {
  const link = `https://instintofragancias.com/regalo.html?t=${g.token}`;
  const delivery = g.to.email ? (g.deliverAt ? `Se lo enviaremos por correo a ${esc(g.to.email)} el ${new Date(g.deliverAt).toLocaleDateString('es-MX', {timeZone: 'America/Mexico_City', day: 'numeric', month: 'long'})}.` : `Ya se lo enviamos por correo a ${esc(g.to.email)}.`)
    : 'Entra a tu liga privada para elegir su tarjeta y mandársela por WhatsApp.';
  const html = layout(`¡Listo, ${esc(g.from.name)}! Tu regalo para ${esc(g.to.name)} está pagado`,
    `<p style="font-size:14px;line-height:1.6">Regalaste ${giftWhat(g)}${g.shippingIncluded ? ' con envío incluido' : ''}. ${delivery}</p>
    <p style="font-size:14px">Código de regalo: <strong style="font-size:18px;letter-spacing:.06em">${esc(g.code)}</strong><br><span style="color:#756f64;font-size:12px">Válido 12 meses. Total pagado ${money(g.chargedCents ?? g.totalCents)}.</span></p>
    <p><a href="${link}" style="display:inline-block;background:#12120f;color:#fff;padding:12px 18px;text-decoration:none;font-size:13px;letter-spacing:.08em">VER O CAMBIAR MI REGALO</a></p>
    <p style="font-size:12px;color:#756f64">Con esa liga puedes cambiar el destinatario, el mensaje o la fecha mientras no se use, y descargar la tarjeta para WhatsApp. No la compartas.</p>`);
  return {to: g.from.email, subject: `INSTINTO · Tu regalo para ${g.to.name} está listo`, html,
    text: `Tu regalo para ${g.to.name} está pagado. Código ${g.code}. Ver o cambiar: ${link}`};
}
function giftDeliverEmail(g) {
  const url = `https://instintofragancias.com/?cupon=${encodeURIComponent(g.code)}`;
  const html = layout(`${esc(g.to.name)}, ${esc(g.from.name)} te regaló una fragancia`,
    `${g.message ? `<p style="font:italic 17px/1.6 Georgia,serif;color:#4a463f;border-left:3px solid #b69761;padding-left:12px">“${esc(g.message)}”</p>` : ''}
    <p style="font-size:14px;line-height:1.6">Tu regalo: ${giftWhat(g)}${g.shippingIncluded ? ', con envío incluido' : ''}.</p>
    <p style="font-size:14px">Tu código: <strong style="font-size:18px;letter-spacing:.06em">${esc(g.code)}</strong></p>
    <p><a href="${url}" style="display:inline-block;background:#b69761;color:#1b1710;padding:12px 18px;text-decoration:none;font-size:13px;letter-spacing:.08em">CANJEAR MI REGALO</a></p>
    <p style="font-size:12px;color:#756f64">Elige tu fragancia, escribe tu dirección y aplica el código en tu carrito. Válido 12 meses.</p>`);
  return {to: g.to.email, subject: `🎁 ${g.from.name} te regaló una fragancia INSTINTO`, html,
    text: `${g.from.name} te regaló una fragancia INSTINTO. Código ${g.code}. Canjéalo en ${url}`};
}
async function sendGiftEmail({db, mailerFactory, kind, giftId, now = Date.now()}) {
  const runtime = (await db.doc('instinto_private/runtime').get()).data() || {};
  if (runtime.emails?.enabled !== true) return 'disabled';
  const ref = db.doc('instinto_web_gifts/' + giftId), g = (await ref.get()).data();
  if (!g || g.state !== 'paid') throw Error('gift_not_paid');
  if (kind === 'paid') {
    if (g.emails?.paidSentAt) return 'already_sent';
    const info = await mailerFactory().send(giftPaidEmail(g), {bcc: runtime.emails.copyTo || undefined});
    await ref.update({'emails.paidSentAt': now, 'emails.paidMessageId': info.messageId}); return 'sent';
  }
  if (!g.to.email || g.delivered || (g.deliverAt && g.deliverAt > now)) return 'skipped';
  const info = await mailerFactory().send(giftDeliverEmail(g), {bcc: runtime.emails.copyTo || undefined});
  await ref.update({delivered: {at: now, email: g.to.email, messageId: info.messageId}}); return 'sent';
}
module.exports = {trackingEmail, sendTrackingEmail, TRACK_STAGES, paidEmail, shippedEmail, createMailer, sendPurchaseEmail, giftPaidEmail, giftDeliverEmail, sendGiftEmail};
