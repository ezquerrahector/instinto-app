'use strict';
// INSTINTO V10 — acciones administrativas sobre ventas Web (solo colaboradores autorizados).
// Identidad: SIEMPRE del token verificado con revocación. Cada acción con efecto externo
// (guía, reembolso) es idempotente por operationId y queda auditada en instinto_admin_operations.
const {shippingLabelConfig, checkoutConfig} = require('./config');
const {packCart} = require('./packing');
const {alert} = require('./maintenance');

const ALLOWED = new Set(['ezquerrahector@gmail.com', 'osmararobles@hotmail.com']);
const OP = /^[A-Za-z0-9_-]{16,100}$/;
const PID = /^w[a-f0-9]{24}$/;
function err(status, code, extra) { const e = Error(code); e.status = status; Object.assign(e, extra || {}); return e; }
function actorOf(identity) {
  const email = String(identity?.email || '').toLowerCase();
  if (identity?.email_verified !== true || !ALLOWED.has(email)) throw err(403, 'forbidden');
  return email;
}

async function audit(db, operationId, data) {
  const ref = db.doc('instinto_admin_operations/' + operationId);
  return db.runTransaction(async tx => {
    const prev = (await tx.get(ref)).data();
    if (prev) {
      if (prev.action !== data.action || prev.purchaseId !== data.purchaseId || prev.actor !== data.actor) throw err(409, 'operation_reused');
      return prev;
    }
    tx.create(ref, data); return null;
  });
}

async function overview({db, identity}) {
  actorOf(identity);
  const [purchases, alerts] = await Promise.all([
    db.collection('instinto_web_purchases').orderBy('createdAt', 'desc').limit(60).get(),
    db.collection('instinto_alerts').where('state', '==', 'open').limit(100).get()]);
  return {
    purchases: purchases.docs.map(d => {
      const p = d.data();
      return {id: p.id, state: p.state, liveMode: p.liveMode === true, createdAt: p.createdAt, paidAt: p.paidAt || null,
        totalCents: p.totalCents, shippingCents: p.shippingCents, paymentId: p.paymentId || null, adminOrderIds: p.adminOrderIds || [],
        reviewRequired: p.reviewRequired === true, reviewReason: p.reviewReason || null,
        items: p.items.map(i => ({id: i.id, name: i.name, brand: i.brand, size: i.size, qty: i.qty, gift: i.gift, giftText: i.giftText})),
        address: p.address, shippingChoice: p.shipping, reservation: p.reservation?.state || null,
        shipment: p.shipment || null, pickup: p.pickup || null, refund: p.refund || null,
        discountCents: p.discountCents || 0, coupon: p.coupon ? {code: p.coupon.code, kind: p.coupon.kind} : null,
        emails: {paidSentAt: p.emails?.paidSentAt || null, shippedSentAt: p.emails?.shippedSentAt || null}};
    }),
    alerts: alerts.docs.map(d => d.data()).sort((a, b) => b.lastAt - a.lastAt)};
}

function partyTo(address) {
  const name = `${address.firstName} ${address.lastName}`.trim();
  // La colonia ya viaja en la cotización (area_level3); varias paqueterías limitan street1 a ~45 caracteres.
  // Límites de Skydropx observados en producción 27/10/2026: reference ≤ 40 caracteres.
  // El texto completo de referencias viaja en further_information.
  const full = [address.references, 'Col. ' + address.colony].filter(Boolean).join(' · ');
  return {street1: String(address.street).slice(0, 45), name: name.slice(0, 40), company: name.slice(0, 40), phone: String(address.phone).replace(/\D/g, '').slice(-10),
    email: address.email, reference: full.slice(0, 40), furtherInformation: full.slice(0, 200)};
}

async function createLabel({db, shipping, identity, body, now = Date.now()}) {
  const actor = actorOf(identity);
  const {purchaseId, operationId, acceptCostDifference} = body || {};
  if (!PID.test(String(purchaseId)) || !OP.test(String(operationId))) throw err(400, 'invalid_request');
  // Opcional: otra paquetería elegida en «Elegir otra paquetería» (tarifa de una recotización reciente de este pedido).
  const altRateId = body?.rateId ? String(body.rateId) : null;
  let altRate = null;
  if (altRateId) {
    const lq = (await db.doc('instinto_web_label_quotes/' + purchaseId).get()).data();
    altRate = lq && now - lq.createdAt < 23 * 3600000 ? (lq.rates || []).find(r => r.id === altRateId) : null;
    if (!altRate) throw err(409, 'rate_expired');
  }
  const runtime = (await db.doc('instinto_private/runtime').get()).data();
  let labels, config;
  try { labels = shippingLabelConfig(runtime); config = checkoutConfig(runtime); } catch (e) { throw err(503, e.message === 'labels_disabled' ? 'labels_disabled' : 'labels_not_configured'); }
  const ref = db.doc('instinto_web_purchases/' + purchaseId);
  const claim = await db.runTransaction(async tx => {
    const p = (await tx.get(ref)).data();
    if (!p) throw err(404, 'not_found');
    if (p.state !== 'paid' || p.reviewRequired === true) throw err(409, 'purchase_not_shippable');
    if (p.shipment?.state === 'label_ready') return {done: p.shipment};
    // Un intento "creating" sin id de envío por más de 10 min no llegó a crear guía (la creación es
    // síncrona dentro de la misma petición); se permite reintentar. "processing"/"uncertain" nunca.
    const staleCreating = p.shipment?.state === 'creating' && !p.shipment.id && now - (p.shipment.startedAt || 0) > 10 * 60000;
    if (p.shipment && p.shipment.operationId !== operationId && !staleCreating && ['creating', 'processing', 'uncertain'].includes(p.shipment.state))
      throw err(409, 'shipment_in_progress');
    if (p.shipment?.state === 'uncertain') throw err(409, 'shipment_uncertain_check_provider');
    tx.update(ref, {shipment: {...(p.shipment || {}), state: p.shipment?.id ? 'processing' : 'creating', operationId, actor, startedAt: p.shipment?.startedAt || now}});
    return {purchase: p};
  });
  if (claim.done) return {outcome: 'already_ready', shipment: claim.done};
  const p = claim.purchase;
  await audit(db, operationId, {action: 'create_label', purchaseId, actor, createdAt: now}).catch(e => { if (e.message === 'operation_reused') throw e; });
  let shipmentId = p.shipment?.id;
  try {
    if (!shipmentId) {
      // Las tarifas de Skydropx valen 24 h; si venció se recotiza el mismo transportista/servicio.
      let rateId = altRate ? altRate.id : p.shipping.rateId, costCents = altRate ? altRate.totalCents : p.shippingCents;
      const quoteDoc = altRate ? {createdAt: now} : (await db.doc('instinto_web_quotes/' + p.shipping.quotationId).get()).data();
      if (!quoteDoc || now - quoteDoc.createdAt > 23 * 3600000) {
        const parcels = packCart(p.items.map(i => ({sizeMl: i.size, quantity: i.qty})), config.boxes);
        let k = 0; for (const i of p.items) for (let u = 0; u < i.qty; u++) parcels[k++].weight = config.boxes[i.size].packedWeightKg;
        let q = await shipping.createQuote(config.origin, {country_code: 'MX', postal_code: p.address.postal, area_level1: p.address.state,
          area_level2: p.address.city, area_level3: p.address.colony}, parcels);
        for (let n = 0; n < 6 && q.status === 'pending'; n++) { await new Promise(r => setTimeout(r, 1500)); q = await shipping.getQuote(q.id); }
        const same = q.rates.find(r => r.carrier === p.shipping.carrier && r.service === p.shipping.service);
        if (!same) throw err(409, 'original_service_unavailable');
        rateId = same.id; costCents = same.totalCents;
      }
      const diff = costCents - p.shippingCents;
      if (diff > labels.maxCostDifferenceCents && acceptCostDifference !== true) {
        await ref.update({'shipment.state': 'failed', 'shipment.error': 'cost_difference'});
        throw err(409, 'cost_difference', {paidCents: p.shippingCents, currentCents: costCents});
      }
      const from = await shipping.addressTemplate(labels.originTemplateId);
      const packages = Array.from({length: p.items.reduce((n, i) => n + i.qty, 0)}, () => ({consignmentNote: labels.consignmentNote, packageType: labels.packageType}));
      const created = await shipping.createShipment({rateId, originTemplateId: labels.originTemplateId, from, to: partyTo(p.address),
        packages, printingFormat: labels.printingFormat});
      shipmentId = created.id;
      await ref.update({'shipment.id': shipmentId, 'shipment.state': 'processing', 'shipment.rateId': rateId, 'shipment.quotedCents': costCents,
        ...(altRate ? {'shipment.service': altRate.service, 'shipment.alternative': true} : {})});
    }
    let s;
    for (let n = 0; n < 8; n++) {
      s = await shipping.getShipment(shipmentId);
      if (s.packages.length && s.packages.every(x => x.labelUrl && x.trackingNumber)) break;
      if (['error', 'cancelled', 'canceled'].includes(s.workflowStatus)) break;
      await new Promise(r => setTimeout(r, 2000));
    }
    if (s.packages.length && s.packages.every(x => x.labelUrl && x.trackingNumber)) {
      const shipment = {state: 'label_ready', id: shipmentId, operationId, actor, carrier: s.carrier, costCents: s.totalCents,
        ...(altRate ? {service: altRate.service, alternative: true} : {}),
        trackingNumber: s.masterTrackingNumber || s.packages[0].trackingNumber, packages: s.packages, readyAt: now};
      await ref.update({shipment});
      // Aviso durable "pedido enviado" (correo al cliente vía outbox, con reintentos).
      await db.doc('instinto_web_outbox/shipped_' + purchaseId).create({type: 'label_ready', purchaseId, state: 'pending', createdAt: now}).catch(() => {});
      return {outcome: 'label_ready', shipment};
    }
    if (['error', 'cancelled', 'canceled'].includes(s.workflowStatus)) {
      await ref.update({'shipment.state': 'failed', 'shipment.error': s.errorMessage || s.workflowStatus});
      await alert(db, 'label_' + purchaseId, {type: 'label_failed', purchaseId, reason: s.errorMessage || s.workflowStatus}, now);
      throw err(502, 'label_failed', {detail: s.errorMessage});
    }
    return {outcome: 'processing', shipmentId};
  } catch (e) {
    if (e.message === 'shipment_request_uncertain') {
      await ref.update({'shipment.state': 'uncertain'});
      await alert(db, 'label_' + purchaseId, {type: 'label_uncertain', purchaseId, reason: 'Revisar en Skydropx si se generó la guía antes de reintentar.'}, now);
      throw err(503, 'shipment_uncertain_check_provider');
    }
    // Cualquier fallo determinista deja el envío en "failed" con el motivo del proveedor y permite reintentar.
    if (e.message !== 'cost_difference') await ref.update({'shipment.state': shipmentId ? 'processing' : 'failed', 'shipment.error': e.message,
      'shipment.providerStatus': e.status || null, 'shipment.providerDetail': e.detail || null, 'shipment.failedAt': now});
    if (!shipmentId) await alert(db, 'label_' + purchaseId, {type: 'label_failed', purchaseId, reason: (e.detail || e.message).slice(0, 300)}, now);
    if (e.message === 'shipping_provider_error') throw err(502, 'label_provider_rejected', {detail: e.detail || null});
    if (!e.status) throw err(502, e.message);
    throw e;
  }
}

// Paqueterías disponibles para el pedido (cuando la original falla, p. ej. «no tiene cobertura para esta dirección»).
async function labelOptions({db, shipping, identity, body, now = Date.now()}) {
  actorOf(identity);
  const purchaseId = String(body?.purchaseId || '');
  if (!PID.test(purchaseId)) throw err(400, 'invalid_request');
  const p = (await db.doc('instinto_web_purchases/' + purchaseId).get()).data();
  if (!p) throw err(404, 'not_found');
  if (p.state !== 'paid' || p.shipment?.state === 'label_ready') throw err(409, 'purchase_not_shippable');
  const runtime = (await db.doc('instinto_private/runtime').get()).data();
  let config; try { config = checkoutConfig(runtime); } catch (e) { throw err(503, 'labels_not_configured'); }
  const parcels = packCart(p.items.map(i => ({sizeMl: i.size, quantity: i.qty})), config.boxes);
  let k = 0; for (const i of p.items) for (let u = 0; u < i.qty; u++) parcels[k++].weight = config.boxes[i.size].packedWeightKg;
  let q = await shipping.createQuote(config.origin, {country_code: 'MX', postal_code: p.address.postal, area_level1: p.address.state,
    area_level2: p.address.city, area_level3: p.address.colony}, parcels);
  for (let n = 0; n < 6 && q.status === 'pending'; n++) { await new Promise(r => setTimeout(r, 1500)); q = await shipping.getQuote(q.id); }
  const rates = (q.rates || []).map(r => ({id: r.id, carrier: r.carrier, service: r.service, days: r.days ?? null, totalCents: r.totalCents}))
    .sort((a, b) => a.totalCents - b.totalCents).slice(0, 20);
  await db.doc('instinto_web_label_quotes/' + purchaseId).set({purchaseId, quotationId: q.id, rates, createdAt: now});
  return {rates, paidCents: p.shippingCents, original: {carrier: p.shipping?.carrier, service: p.shipping?.service}};
}

// Vincula una guía hecha directamente en Skydropx (p. ej. duplicada tras un error) para que el pedido avance,
// el cliente reciba su correo con el rastreo y el seguimiento se actualice solo. No compra nada.
const CARRIERS = ['paquetexpress', 'estafeta', 'fedex', 'dhl', 'redpack', 'ups', 'sendex', 'jtexpress', 'ampm', '99minutos', 'quiken', 'tresguerras', 'carssa'];
async function linkLabel({db, shipping, identity, body, now = Date.now()}) {
  const actor = actorOf(identity);
  const {purchaseId, operationId} = body || {};
  const tracking = String(body?.trackingNumber || '').replace(/\s+/g, '').replace(/^#/, '');
  if (!PID.test(String(purchaseId)) || !OP.test(String(operationId))) throw err(400, 'invalid_request');
  if (!/^[A-Za-z0-9-]{4,60}$/.test(tracking)) throw err(400, 'invalid_tracking');
  const ref = db.doc('instinto_web_purchases/' + purchaseId);
  const p0 = (await ref.get()).data();
  if (!p0) throw err(404, 'not_found');
  if (p0.state !== 'paid') throw err(409, 'purchase_not_shippable');
  if (p0.shipment?.state === 'label_ready') {
    if (p0.shipment.trackingNumber === tracking) return {outcome: 'already_ready', shipment: p0.shipment};
    throw err(409, 'label_already_ready');
  }
  if (['creating', 'processing', 'uncertain'].includes(p0.shipment?.state) && p0.shipment?.id) {
    // El intento anterior solo bloquea si es reciente (< 10 min) y sigue vivo, o si Skydropx sí le asignó rastreo (guía real).
    let prev = null; try { prev = await shipping.getShipment(p0.shipment.id); } catch (_e) { prev = null; }
    const prevTracking = prev && (prev.masterTrackingNumber || prev.packages.find(x => x.trackingNumber)?.trackingNumber);
    if (prevTracking && prevTracking !== tracking) throw err(409, 'previous_label_active', {detail: prevTracking});
    const dead = prev && (['error', 'cancelled', 'canceled', 'failed'].includes(String(prev.workflowStatus).toLowerCase()) || prev.errorMessage);
    if (!prevTracking && !dead && now - (p0.shipment.startedAt || 0) < 10 * 60000) throw err(409, 'shipment_in_progress');
  }
  await audit(db, operationId, {action: 'link_label', purchaseId, actor, trackingNumber: tracking, createdAt: now});
  let found = null;
  try { found = await shipping.findShipmentByTracking(tracking); } catch (_e) { found = null; }
  let shipment;
  if (found && found.packages.length) {
    shipment = {state: 'label_ready', id: found.id, operationId, actor, carrier: found.carrier, costCents: found.totalCents,
      trackingNumber: tracking, packages: found.packages, readyAt: now, linked: 'skydropx'};
  } else {
    const carrier = String(body?.carrier || '').toLowerCase();
    if (!CARRIERS.includes(carrier)) throw err(409, 'link_needs_carrier');
    shipment = {state: 'label_ready', id: null, operationId, actor, carrier, costCents: null, trackingNumber: tracking,
      packages: [{id: 'manual', trackingNumber: tracking, labelUrl: null, trackingStatus: null, trackingUrl: null}], readyAt: now, linked: 'manual'};
  }
  const previous = p0.shipment ? {state: p0.shipment.state, error: p0.shipment.error || null, providerDetail: p0.shipment.providerDetail || null} : null;
  await ref.update({shipment: {...shipment, previousAttempt: previous}});
  await db.doc('instinto_web_outbox/shipped_' + purchaseId).create({type: 'label_ready', purchaseId, state: 'pending', createdAt: now}).catch(() => {});
  await db.doc('instinto_alerts/label_' + purchaseId).update({state: 'resolved', resolvedBy: actor, resolvedAt: now, note: 'Guía vinculada ' + tracking}).catch(() => {});
  return {outcome: 'linked', shipment};
}

async function cancelLabel({db, shipping, identity, body, now = Date.now()}) {
  const actor = actorOf(identity);
  const {purchaseId, operationId, reason} = body || {};
  if (!PID.test(String(purchaseId)) || !OP.test(String(operationId))) throw err(400, 'invalid_request');
  const ref = db.doc('instinto_web_purchases/' + purchaseId);
  const p = (await ref.get()).data();
  if (!p?.shipment?.id || !['label_ready', 'processing'].includes(p.shipment.state)) throw err(409, 'no_active_label');
  await audit(db, operationId, {action: 'cancel_label', purchaseId, actor, createdAt: now, reason: String(reason || '').slice(0, 200)});
  const r = await shipping.cancelShipment(p.shipment.id, reason);
  await ref.update({shipment: {...p.shipment, state: 'cancel_requested', cancel: {...r, actor, at: now}}, shipmentHistory: [...(p.shipmentHistory || []), p.shipment]});
  return {outcome: 'cancel_requested', provider: r};
}

// Cancelación / devolución autorizada. Distingue explícitamente:
//  - dinero: refund 'full' | 'none' (reembolso real vía Mercado Pago con idempotencia);
//  - esencia: restockEssence solo para frascos aún NO elaborados (esencia sin usar);
//  - materiales: nunca se reponen aquí (un frasco elaborado no regresa envase/atomizador).
// Un contracargo/mediación no se resuelve aquí: queda en revisión hasta su resolución.
async function cancelPurchase({db, mp, shipping, identity, body, now = Date.now()}) {
  const actor = actorOf(identity);
  const {purchaseId, operationId, refund, restockEssence, reason} = body || {};
  if (!PID.test(String(purchaseId)) || !OP.test(String(operationId)) || !['full', 'none'].includes(refund) || typeof restockEssence !== 'boolean')
    throw err(400, 'invalid_request');
  const why = String(reason || '').trim().slice(0, 300);
  if (why.length < 5) throw err(400, 'reason_required');
  const ref = db.doc('instinto_web_purchases/' + purchaseId), invRef = db.doc('instinto/datos');
  const prev = await audit(db, operationId, {action: 'cancel_purchase', purchaseId, actor, refund, restockEssence, reason: why, createdAt: now});
  // 1) Dinero primero (idempotente por operationId en Mercado Pago).
  let p = (await ref.get()).data();
  if (!p || !['paid', 'cancelled'].includes(p.state)) throw err(409, 'purchase_not_cancellable');
  if (p.shipment?.state === 'label_ready' && p.shipment.trackingStatus && p.shipment.trackingStatus !== 'created')
    throw err(409, 'already_in_transit_handle_return');
  let refundResult = p.refund || null;
  if (refund === 'full' && !refundResult && (!p.paymentId || String(p.paymentId).startsWith('cupon-') || !(p.totalCents > 0))) {
    refundResult = {id: 'sin-cargo', status: 'not_needed', amount: 0}; // pagado 100% con cupón/saldo: no hay dinero que devolver
    await ref.update({refund: {...refundResult, actor, at: now, operationId}});
  }
  if (refund === 'full' && !refundResult) {
    try { refundResult = await mp.refund(p.paymentId, {idempotencyKey: 'refund_' + operationId}); }
    catch (e) { await alert(db, 'refund_' + purchaseId, {type: 'refund_failed', purchaseId, reason: e.message}, now); throw err(502, 'refund_failed'); }
    // Persistir de inmediato: si la transacción siguiente falla, el reintento no reembolsa dos veces.
    await ref.update({refund: {...refundResult, actor, at: now, operationId}});
  }
  // 2) Inventario y pedidos administrativos en una transacción.
  const result = await db.runTransaction(async tx => {
    p = (await tx.get(ref)).data();
    const inv = (await tx.get(invRef)).data();
    if (p.state === 'cancelled') return {outcome: 'already_cancelled', refund: p.refund || refundResult};
    const couponRef = p.coupon?.state === 'consumed' ? db.doc('instinto_coupons/' + p.coupon.code) : null;
    const coupon = couponRef ? (await tx.get(couponRef)).data() : null;
    const peds = inv.peds.map(x => ({...x})), cat = inv.cat.map(x => ({...x}));
    const mine = peds.filter(x => x.folioWeb === purchaseId);
    if (mine.length !== (p.adminOrderIds || []).length) throw err(409, 'admin_orders_mismatch');
    const restocked = {};
    for (const o of mine) {
      const unused = ['Pedido', 'Comprado proveedor'].includes(o.estatus) && o.matDescontado !== true;
      if (restockEssence && unused && o.esenciaDescontada === true) {
        const entry = cat.find(x => x.id === o.codigo);
        if (!entry) throw err(409, 'catalog_missing');
        entry.stockGramos = Math.round((Number(entry.stockGramos) + o.gramosEsencia) * 100) / 100;
        restocked[o.codigo] = (restocked[o.codigo] || 0) + o.gramosEsencia;
        o.esenciaDescontada = false; o.esenciaRepuesta = true;
      }
      o.estatusAnterior = o.estatus; o.estatus = 'Cancelado';
      o.notas = `${o.notas ? o.notas + ' · ' : ''}Cancelado Web (${actor}): ${why}${refund === 'full' ? ' · Reembolsado' : ''}`.slice(0, 500);
    }
    tx.update(invRef, {peds, cat, syncRevision: (inv.syncRevision ?? 0) + 1, syncClient: 'v10', lastWriteId: 'cancel_' + operationId,
      updatedAt: new Date(now).toISOString()});
    if (couponRef && coupon) tx.update(couponRef, coupon.kind === 'gift' ? {balanceCents: (coupon.balanceCents || 0) + p.coupon.discountCents} : {uses: Math.max(0, (coupon.uses || 0) - 1)});
    tx.update(ref, {state: 'cancelled', cancelledAt: now, cancel: {actor, reason: why, refund, restockEssence, restocked, operationId, couponRestored: !!coupon},
      ...(refundResult ? {refund: refundResult} : {})});
    return {outcome: 'cancelled', restocked, refund: refundResult};
  });
  // 3) Guía: si existe y el paquete no ha salido, se solicita su cancelación a Skydropx (best-effort,
  //    nunca revierte la cancelación ya aplicada). Las recolecciones no tienen API de cancelación aquí.
  p = (await ref.get()).data();
  const s = p.shipment;
  if (shipping && s?.id && ['label_ready', 'processing'].includes(s.state) && (!s.trackingStatus || s.trackingStatus === 'created')) {
    try {
      const r = await shipping.cancelShipment(s.id, 'Pedido cancelado: ' + why);
      await ref.update({shipment: {...s, state: 'cancel_requested', cancel: {...r, actor, at: now}}, shipmentHistory: [...(p.shipmentHistory || []), s]});
      result.label = 'cancel_requested';
    } catch (e) {
      await alert(db, 'label_cancel_' + purchaseId, {type: 'label_cancel_failed', purchaseId, reason: String(e.detail || e.message).slice(0, 300)}, now);
      result.label = 'cancel_failed';
    }
  }
  if (p.pickup?.state === 'scheduled') result.pickup = 'manual';
  return result;
}

// Solicita a la paquetería que recoja el paquete (Skydropx v2 pickups). Idempotente por operationId;
// ventana elegida por el operador en hora del centro de México (UTC-6, sin horario de verano).
async function schedulePickup({db, shipping, identity, body, now = Date.now()}) {
  const actor = actorOf(identity);
  const {purchaseId, operationId, date, from, to} = body || {};
  if (!PID.test(String(purchaseId)) || !OP.test(String(operationId)) || !/^\d{4}-\d{2}-\d{2}$/.test(String(date)) ||
    !/^\d{2}:\d{2}$/.test(String(from)) || !/^\d{2}:\d{2}$/.test(String(to)) || from >= to) throw err(400, 'invalid_request');
  const startMs = Date.parse(`${date}T${from}:00-06:00`), endMs = Date.parse(`${date}T${to}:00-06:00`);
  if (!Number.isFinite(startMs) || startMs < now || startMs > now + 10 * 86400000 || endMs - startMs < 2 * 3600000) throw err(400, 'invalid_pickup_window');
  const ref = db.doc('instinto_web_purchases/' + purchaseId);
  const p = (await ref.get()).data();
  if (!p || p.shipment?.state !== 'label_ready') throw err(409, 'label_not_ready');
  if (p.pickup?.state === 'scheduled') return {outcome: 'already_scheduled', pickup: p.pickup};
  await audit(db, operationId, {action: 'schedule_pickup', purchaseId, actor, createdAt: now, date, from, to});
  const packages = p.items.reduce((n, i) => n + i.qty, 0);
  const runtime = (await db.doc('instinto_private/runtime').get()).data() || {};
  const kg = Math.max(1, Math.round(p.items.reduce((w, i) => w + i.qty * (runtime.boxes?.[i.size]?.packedWeightKg || 0.3), 0) * 100) / 100);
  try {
    const r = await shipping.schedulePickup({shipmentIds: [p.shipment.id], packages, totalWeightKg: kg,
      from: `${date}T${from}:00-06:00`, to: `${date}T${to}:00-06:00`});
    const pickup = {state: r.errorReason ? 'failed' : 'scheduled', id: r.id, requestNumber: r.requestNumber || null, providerStatus: r.status,
      error: r.errorReason || null, date, from, to, actor, operationId, at: now};
    await ref.update({pickup});
    return {outcome: pickup.state, pickup};
  } catch (e) {
    await ref.update({pickup: {state: 'failed', error: e.message, providerDetail: e.detail || null, date, from, to, actor, operationId, at: now}});
    throw err(502, 'pickup_provider_rejected', {detail: e.detail || e.message});
  }
}

async function resolveAlert({db, identity, body, now = Date.now()}) {
  const actor = actorOf(identity);
  const key = String(body?.key || '');
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(key)) throw err(400, 'invalid_request');
  const ref = db.doc('instinto_alerts/' + key);
  if (!(await ref.get()).exists) throw err(404, 'not_found');
  await ref.update({state: 'resolved', resolvedBy: actor, resolvedAt: now, note: String(body?.note || '').slice(0, 300)});
  return {outcome: 'resolved'};
}


// ── Cupones y regalos (admin) ───────────────────────────────────────────
async function listCoupons({db, identity}) {
  actorOf(identity);
  const [c, g] = await Promise.all([db.collection('instinto_coupons').orderBy('createdAt', 'desc').limit(300).get(),
    db.collection('instinto_web_gifts').orderBy('createdAt', 'desc').limit(150).get()]);
  return {coupons: c.docs.map(d => d.data()), gifts: g.docs.map(d => { const x = d.data();
    return {id: x.id, state: x.state, mode: x.mode, productName: x.productName, valueCents: x.valueCents, shippingIncluded: x.shippingIncluded,
      totalCents: x.totalCents, chargedCents: x.chargedCents ?? x.totalCents, couponCode: x.coupon?.code || null, from: x.from, to: x.to, message: x.message, deliverAt: x.deliverAt || null, delivered: x.delivered || null,
      code: x.code || null, createdAt: x.createdAt, paidAt: x.paidAt || null, reviewRequired: x.reviewRequired === true}; })};
}
async function saveCoupon({db, identity, body, now = Date.now()}) {
  const actor = actorOf(identity);
  const {validateAdminCoupon} = require('./coupons');
  let c; try { c = validateAdminCoupon(body); } catch (e) { throw err(400, e.message); }
  const ref = db.doc('instinto_coupons/' + c.code);
  await db.runTransaction(async tx => {
    const prev = (await tx.get(ref)).data();
    if (prev && prev.kind === 'gift') throw err(409, 'coupon_is_gift');
    if (prev && body.create === true) throw err(409, 'coupon_exists');
    tx.set(ref, {...c, uses: prev?.uses || 0, createdAt: prev?.createdAt || now, createdBy: prev?.createdBy || actor, updatedAt: now, updatedBy: actor});
  });
  return {outcome: 'saved', code: c.code};
}
async function toggleCoupon({db, identity, body, now = Date.now()}) {
  const actor = actorOf(identity);
  const code = String(body?.code || '').toUpperCase();
  if (!/^[A-Z0-9-]{4,24}$/.test(code)) throw err(400, 'invalid_request');
  const ref = db.doc('instinto_coupons/' + code);
  if (!(await ref.get()).exists) throw err(404, 'not_found');
  await ref.update({active: body.active === true, updatedAt: now, updatedBy: actor});
  return {outcome: 'saved'};
}
module.exports = {listCoupons, saveCoupon, toggleCoupon, overview, createLabel, labelOptions, linkLabel, cancelLabel, cancelPurchase, schedulePickup, resolveAlert, actorOf};
