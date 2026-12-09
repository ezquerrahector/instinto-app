'use strict';
// INSTINTO V10 — tareas programadas idempotentes (cada 5 min).
// 1) Conciliación de compras abiertas contra la API de Mercado Pago (recupera webhooks perdidos).
// 2) Liberación de reservas vencidas SOLO si la API confirma que no hay pago aprobado ni en curso.
// 3) Consumidor del outbox con arrendamiento, reintentos limitados y alerta al agotar intentos.
// 4) Actualización de rastreo de guías emitidas.
// 5) Verificación de integridad: pedidos Web en instinto/datos contra la compra autoritativa.
const {reconcilePayment} = require('./reconcile');
const {sendPurchaseEmail} = require('./email');
const {canonicalTrackingStatus, trackingRank, moreAdvanced} = require('./shipping');

const GRACE_MS = 10 * 60000;
const MAX_ATTEMPTS = 6;

async function alert(db, key, data, now = Date.now()) {
  // Un documento por clave: repetir una alerta no la duplica; se actualiza el contador.
  const ref = db.doc('instinto_alerts/' + key.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120));
  await db.runTransaction(async tx => {
    const prev = (await tx.get(ref)).data();
    tx.set(ref, {...data, key, state: prev?.state === 'resolved' ? 'open' : (prev?.state || 'open'),
      count: (prev?.count || 0) + 1, firstAt: prev?.firstAt || now, lastAt: now});
  });
}

async function reconcileOpenPurchases({db, mp, now = Date.now(), limit = 25}) {
  const out = {checked: 0, applied: 0, released: 0, waiting: 0, errors: 0};
  const snap = await db.collection('instinto_web_purchases').where('state', '==', 'awaiting_payment').limit(limit).get();
  for (const doc of snap.docs) {
    const p = doc.data(); out.checked++;
    try {
      const payments = await mp.searchPayments(p.id);
      for (const pay of payments) {
        // Fuente: respuesta fresca de la API, nunca el cuerpo del webhook ni la URL de retorno.
        const fresh = await mp.getPayment(pay.id);
        const r = await reconcilePayment(db, fresh, {now}).catch(e => ({outcome: 'error', reason: e.message}));
        if (r.outcome === 'applied') out.applied++;
        if (r.outcome === 'error' || r.outcome === 'review_required') await alert(db, 'payment_' + pay.id,
          {type: 'payment_review', purchaseId: p.id, paymentId: String(pay.id), reason: r.reason || r.outcome}, now);
      }
      const after = (await doc.ref.get()).data();
      if (after.state !== 'awaiting_payment') continue;
      const inFlight = payments.some(x => ['approved', 'pending', 'in_process', 'authorized'].includes(x.status));
      if (inFlight) { out.waiting++; if (now - p.createdAt > 48 * 3600000) await alert(db, 'stuck_' + p.id, {type: 'payment_in_flight_48h', purchaseId: p.id}, now); continue; }
      if (p.expiresAt + GRACE_MS > now) continue;
      if (await releaseReservation(db, p.id, now)) out.released++;
    } catch (e) {
      out.errors++;
      await alert(db, 'reconcile_' + p.id, {type: 'reconcile_error', purchaseId: p.id, reason: e.message}, now);
    }
  }
  return out;
}

async function releaseReservation(db, purchaseId, now = Date.now()) {
  const purchaseRef = db.doc('instinto_web_purchases/' + purchaseId), inventoryRef = db.doc('instinto/datos');
  return db.runTransaction(async tx => {
    const p = (await tx.get(purchaseRef)).data();
    if (!p || p.state !== 'awaiting_payment' || p.reservation?.state !== 'held') return false;
    const inv = (await tx.get(inventoryRef)).data();
    const couponRef = p.coupon?.state === 'held' ? db.doc('instinto_coupons/' + p.coupon.code) : null;
    const coupon = couponRef ? (await tx.get(couponRef)).data() : null;
    const cat = inv.cat.map(x => ({...x}));
    for (const [sku, g] of Object.entries(p.reservation.grams || {})) {
      const entry = cat.find(x => x.id === sku);
      if (!entry) { tx.update(purchaseRef, {reviewRequired: true, reviewReason: 'release_missing_product'}); return false; }
      entry.stockGramos = Math.round((Number(entry.stockGramos) + g) * 100) / 100;
    }
    tx.update(inventoryRef, {cat, syncRevision: (inv.syncRevision ?? 0) + 1, syncClient: 'v10', lastWriteId: 'release_' + purchaseId,
      updatedAt: new Date(now).toISOString()});
    const upd = {state: 'expired', expiredAt: now, reservation: {...p.reservation, state: 'released', releasedAt: now}};
    if (couponRef && coupon) {
      tx.update(couponRef, coupon.kind === 'gift' ? {balanceCents: (coupon.balanceCents || 0) + p.coupon.discountCents} : {uses: Math.max(0, (coupon.uses || 0) - 1)});
      upd.coupon = {...p.coupon, state: 'released', releasedAt: now};
    }
    tx.update(purchaseRef, upd);
    return true;
  });
}

async function processOutbox({db, handlers, now = Date.now(), limit = 20}) {
  const out = {done: 0, retried: 0, failed: 0};
  const snap = await db.collection('instinto_web_outbox').where('state', 'in', ['pending', 'retry']).limit(limit).get();
  for (const doc of snap.docs) {
    const leased = await db.runTransaction(async tx => {
      const t = (await tx.get(doc.ref)).data();
      if (!t || !['pending', 'retry'].includes(t.state) || (t.nextAttemptAt || 0) > now) return null;
      tx.update(doc.ref, {state: 'processing', leaseUntil: now + 120000, attempts: (t.attempts || 0) + 1});
      return {...t, attempts: (t.attempts || 0) + 1};
    });
    if (!leased) continue;
    try {
      const handler = handlers[leased.type];
      if (!handler) throw Error('no_handler');
      await handler(leased, {db, now, mailerFactory: handlers.mailerFactory});
      await doc.ref.update({state: 'done', doneAt: now}); out.done++;
    } catch (e) {
      if (leased.attempts >= MAX_ATTEMPTS) {
        await doc.ref.update({state: 'failed', lastError: e.message}); out.failed++;
        await alert(db, 'outbox_' + doc.id, {type: 'outbox_failed', task: doc.id, reason: e.message}, now);
      } else {
        await doc.ref.update({state: 'retry', lastError: e.message, nextAttemptAt: now + Math.min(2 ** leased.attempts, 60) * 60000}); out.retried++;
      }
    }
  }
  // Tareas con arrendamiento vencido (caída a mitad de proceso) vuelven a la cola.
  const stale = await db.collection('instinto_web_outbox').where('state', '==', 'processing').limit(limit).get();
  for (const doc of stale.docs) if ((doc.data().leaseUntil || 0) < now) await doc.ref.update({state: 'retry', nextAttemptAt: now});
  return out;
}

// Aviso operativo de compra pagada: queda visible en el panel de pedidos en línea.
async function purchasePaidHandler(task, {db, now, mailerFactory}) {
  const p = (await db.doc('instinto_web_purchases/' + task.purchaseId).get()).data();
  if (!p || p.state !== 'paid') throw Error('purchase_not_paid');
  // create(): un reintento o reencolado no reabre una alerta ya atendida.
  await db.doc('instinto_alerts/paid_' + p.id).create({type: 'new_paid_order', purchaseId: p.id, adminOrderIds: p.adminOrderIds, key: 'paid_' + p.id,
    totalCents: p.totalCents, units: p.items.reduce((n, i) => n + i.qty, 0), state: 'open', firstAt: now, lastAt: now, count: 1}).catch(e => { if (e.code !== 6 && !/already exists/i.test(e.message)) throw e; });
  // Correo "pedido confirmado" al cliente (si está habilitado). Un fallo de envío reintenta la tarea.
  if (mailerFactory) await sendPurchaseEmail({db, mailerFactory, kind: 'paid', purchaseId: p.id, now});
}
async function labelReadyHandler(task, {db, now, mailerFactory}) {
  if (mailerFactory) await sendPurchaseEmail({db, mailerFactory, kind: 'shipped', purchaseId: task.purchaseId, now});
}

const TRACK_STAGE_OF = {picked_up: 'transit', in_transit: 'transit', last_mile: 'out', delivered_to_branch: 'branch', delivered: 'delivered',
  delivery_attempt: 'problem', exception: 'problem', retained: 'problem', in_return: 'problem',
  // Variantes que algunas paqueterías reportan vía Skydropx
  collected: 'transit', on_transit: 'transit', out_for_delivery: 'out', on_delivery: 'out', at_branch: 'branch', ready_for_pickup: 'branch'};
async function trackingUpdateHandler(task, {db, now, mailerFactory}) {
  if (mailerFactory) await require('./email').sendTrackingEmail({db, mailerFactory, purchaseId: task.purchaseId, stage: task.stage, now});
}
async function refreshTracking({db, shipping, now = Date.now(), limit = 40, everyMs = 30 * 60000, purchaseId = null}) {
  // purchaseId: actualización manual desde el panel (sin esperar el ciclo).
  const snap = purchaseId
    ? {docs: [await db.doc('instinto_web_purchases/' + purchaseId).get()].filter(d => d.exists && d.data().shipment?.state === 'label_ready')}
    : await db.collection('instinto_web_purchases').where('shipment.state', '==', 'label_ready').limit(limit).get();
  let updated = 0, errors = 0;
  for (const doc of snap.docs) {
    const s = doc.data().shipment;
    if (s.trackingStatus === 'delivered' || (s.trackingCheckedAt || 0) > now - everyMs) continue;
    try {
      // Se consultan las dos fuentes y gana el estatus más avanzado:
      // 1) endpoint de rastreo por número (estatus general + eventos); 2) estatus del paquete en Skydropx.
      // Antes un estatus no vacío pero no reconocido (p. ej. «documentado» o texto en español) del endpoint
      // bloqueaba la consulta del paquete y el pedido se quedaba en «Esperando paquetería» aunque ya se entregó.
      let t = {}, trackErr = null;
      try { t = await shipping.tracking(s.trackingNumber, String(s.carrier || '').trim().toLowerCase().replace(/\s+/g, '_')) || {}; } catch (e) { trackErr = e; }
      let status = canonicalTrackingStatus(t.status);
      const raw = [t.raw || t.status].filter(Boolean);
      if (status !== 'delivered' && s.id && shipping.getShipment) {
        const sh = await shipping.getShipment(s.id).catch(() => null);
        const pk = sh?.packages?.find(x => x.trackingNumber === s.trackingNumber) || sh?.packages?.[0];
        if (pk?.trackingStatus) { raw.push('pkg:' + pk.trackingStatus); status = moreAdvanced(status, canonicalTrackingStatus(pk.trackingStatus)); }
      }
      if (!status && !raw.length) throw trackErr || Error('tracking_without_status');
      // Nunca retroceder (una fuente atrasada no regresa «En tránsito» a «Guía creada»). Desde un problema
      // (intento fallido, incidencia) sí se puede volver a «En reparto»/«En tránsito» cuando la paquetería lo resuelve.
      const prev = canonicalTrackingStatus(s.trackingStatus);
      const prevIsProblem = trackingRank(prev) === 4;
      if (!status || (!prevIsProblem && trackingRank(status) < trackingRank(prev))) status = prev || status;
      const rawText = raw.join(' | ').slice(0, 160);
      await doc.ref.update({'shipment.trackingStatus': status || s.trackingStatus || 'created', 'shipment.trackingDetail': t.description || s.trackingDetail || '',
        'shipment.trackingRaw': rawText, 'shipment.trackingCheckedAt': now, 'shipment.trackingError': null, 'shipment.trackingErrors': 0,
        ...(status && status !== s.trackingStatus ? {'shipment.trackingChangedAt': now} : {})});
      t.status = status;
      // Correo de seguimiento al cliente (copia a INSTINTO) solo cuando cambia de etapa; uno por etapa.
      const stage = TRACK_STAGE_OF[t.status];
      if (stage && t.status !== s.trackingStatus)
        await db.doc(`instinto_web_outbox/track_${doc.id}_${stage}`).create({type: 'tracking_update', purchaseId: doc.id, stage, state: 'pending', createdAt: now}).catch(() => {});
      if (['exception', 'in_return', 'retained', 'destroyed', 'delivery_attempt'].includes(t.status))
        await alert(db, 'tracking_' + doc.id, {type: 'shipping_exception', purchaseId: doc.id, status: t.status, detail: t.description}, now);
      updated++;
    } catch (e) {
      // Antes el error se descartaba en silencio: ahora queda visible y alerta tras 3 ciclos fallidos.
      errors++;
      const n = (s.trackingErrors || 0) + 1;
      await doc.ref.update({'shipment.trackingCheckedAt': now, 'shipment.trackingError': String(e.message || e).slice(0, 200), 'shipment.trackingErrors': n}).catch(() => {});
      if (n >= 3) await alert(db, 'tracking_err_' + doc.id, {type: 'tracking_unavailable', purchaseId: doc.id, reason: String(e.message || e).slice(0, 200)}, now);
    }
  }
  return {updated, errors};
}

// Integridad: cada compra pagada debe tener exactamente sus pedidos Web en instinto/datos,
// con fragancia, presentación y banderas intactas. Detecta borrados/ediciones manuales.
async function verifyIntegrity({db, now = Date.now()}) {
  const inv = (await db.doc('instinto/datos').get()).data();
  const peds = Array.isArray(inv?.peds) ? inv.peds : [];
  const snap = await db.collection('instinto_web_purchases').where('state', '==', 'paid').get();
  const issues = [];
  for (const doc of snap.docs) {
    const p = doc.data();
    for (const [n, adminId] of (p.adminOrderIds || []).entries()) {
      const o = peds.find(x => x.id === adminId);
      if (!o) { issues.push({purchaseId: p.id, adminId, issue: 'missing'}); continue; }
      if (o.folioWeb !== p.id || o.pagoId !== p.paymentId || o.esenciaDescontada !== true || o.pagoConfirmadoServidor !== true || o.canal !== 'Web')
        issues.push({purchaseId: p.id, adminId, issue: 'tampered', n});
    }
  }
  const cancelled = await db.collection('instinto_web_purchases').where('state', '==', 'cancelled').get();
  const known = new Set([...snap.docs, ...cancelled.docs].map(d => d.id));
  const orphan = peds.filter(o => o.origenWeb === true && !known.has(o.folioWeb));
  for (const o of orphan) issues.push({purchaseId: o.folioWeb, adminId: o.id, issue: 'orphan_web_order'});
  for (const i of issues) await alert(db, `integrity_${i.purchaseId}_${i.adminId}`, {type: 'web_order_integrity', ...i}, now);
  return {checked: snap.size, issues: issues.length};
}

module.exports = {TRACK_STAGE_OF, alert, reconcileOpenPurchases, releaseReservation, processOutbox, purchasePaidHandler, labelReadyHandler, trackingUpdateHandler, refreshTracking, verifyIntegrity};
