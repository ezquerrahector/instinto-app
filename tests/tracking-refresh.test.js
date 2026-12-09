'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {refreshTracking} = require('../payments/maintenance');

// Firestore mínimo en memoria: solo lo que usa refreshTracking.
function fakeDb(purchases) {
  const docs = new Map(Object.entries(purchases).map(([id, d]) => ['instinto_web_purchases/' + id, structuredClone(d)]));
  const created = [];
  const setPath = (obj, path, v) => { const k = path.split('.'); let o = obj; while (k.length > 1) { const x = k.shift(); o = o[x] ??= {}; } o[k[0]] = v; };
  const ref = path => ({
    id: path.split('/').pop(), path,
    async get() { const d = docs.get(path); return {exists: !!d, id: path.split('/').pop(), ref: ref(path), data: () => structuredClone(d)}; },
    async update(u) { const d = docs.get(path); for (const [k, v] of Object.entries(u)) setPath(d, k, v); },
    async create(d) { if (docs.has(path)) throw Error('already exists'); docs.set(path, d); created.push(path); }
  });
  return {
    docs, created,
    doc: ref,
    collection: name => ({where: () => ({limit: () => ({async get() {
      const out = [...docs.entries()].filter(([k, v]) => k.startsWith(name + '/') && v.shipment?.state === 'label_ready')
        .map(([k, v]) => ({id: k.split('/').pop(), ref: ref(k), data: () => structuredClone(v)}));
      return {docs: out};
    }})})}),
    async runTransaction(fn) { return fn({get: r => r.get(), set: (r, d) => docs.set(r.path, d)}); }
  };
}
const base = {state: 'paid', shipment: {state: 'label_ready', id: 'shp1', carrier: 'Paquetexpress', trackingNumber: '221255606694', trackingStatus: 'created'}};

test('normaliza el estatus y encola correo cuando cambia de etapa', async () => {
  const db = fakeDb({wabc12345: structuredClone(base)});
  const shipping = {tracking: async (n, c) => { assert.equal(c, 'paquetexpress'); return {status: 'in_transit', description: 'En ruta'}; }};
  const r = await refreshTracking({db, shipping, now: 1e12});
  assert.equal(r.updated, 1);
  assert.equal(db.docs.get('instinto_web_purchases/wabc12345').shipment.trackingStatus, 'in_transit');
  assert.ok(db.created.includes('instinto_web_outbox/track_wabc12345_transit'));
});

test('si el endpoint de rastreo no trae estatus usa el del paquete en Skydropx', async () => {
  const db = fakeDb({wabc12345: structuredClone(base)});
  const shipping = {tracking: async () => ({status: ''}),
    getShipment: async () => ({packages: [{trackingNumber: '221255606694', trackingStatus: 'last_mile'}]})};
  await refreshTracking({db, shipping, now: 1e12});
  assert.equal(db.docs.get('instinto_web_purchases/wabc12345').shipment.trackingStatus, 'last_mile');
  assert.ok(db.created.includes('instinto_web_outbox/track_wabc12345_out'));
});

test('los errores ya no se ocultan: quedan en la compra y alertan al tercer intento', async () => {
  const db = fakeDb({wabc12345: structuredClone(base)});
  const shipping = {tracking: async () => { throw Error('provider_503'); }};
  for (let i = 0; i < 3; i++) await refreshTracking({db, shipping, now: 1e12 + i, everyMs: 0});
  const s = db.docs.get('instinto_web_purchases/wabc12345').shipment;
  assert.equal(s.trackingError, 'provider_503');
  assert.equal(s.trackingErrors, 3);
  assert.ok([...db.docs.keys()].some(k => k.startsWith('instinto_alerts/tracking_err_')));
});

test('actualización manual de una sola compra ignora el intervalo', async () => {
  const p = structuredClone(base); p.shipment.trackingCheckedAt = 1e12;
  const db = fakeDb({wabc12345: p});
  const r = await refreshTracking({db, shipping: {tracking: async () => ({status: 'Delivered'})}, now: 1e12 + 1, everyMs: 0, purchaseId: 'wabc12345'});
  assert.equal(r.updated, 1);
  assert.equal(db.docs.get('instinto_web_purchases/wabc12345').shipment.trackingStatus, 'delivered');
});

// ---- Caso real: Folio 28B5CCF5 (Paquetexpress 221259474414) entregado el 8 dic y el panel seguía en «Esperando paquetería». ----
const {canonicalTrackingStatus, readTracking} = require('../payments/shipping');

test('estatus de paqueterías en español, con acentos o en texto libre se traducen al canónico', () => {
  for (const [raw, want] of [['Entregado', 'delivered'], ['DELIVERED', 'delivered'], ['Mercancía Entregada A Domicilio, recibió edgar', 'delivered'],
    ['En tránsito', 'in_transit'], ['En sucursal de destino', 'delivered_to_branch'], ['Entrega a Domicilio', 'last_mile'], ['En reparto', 'last_mile'],
    ['Mercancía documentada', 'created'], ['Out for delivery', 'last_mile'], ['No entregado: domicilio cerrado', 'delivery_attempt'],
    ['in-transit', 'in_transit'], ['success', ''], ['', '']])
    assert.equal(canonicalTrackingStatus(raw), want, raw);
});

test('lee el evento más avanzado aunque la lista venga del más nuevo al más viejo', () => {
  const t = readTracking({data: {attributes: {status: 'Mercancía documentada', events: [
    {description: 'Mercancía Entregada A Domicilio, recibió edgar', occurred_at: '2026-12-08T10:53:00-08:00'},
    {description: 'En ruta de entrega', occurred_at: '2026-12-08T08:10:00-08:00'},
    {description: 'Mercancía documentada', occurred_at: '2026-11-30T21:00:00-06:00'}]}}});
  assert.equal(t.status, 'delivered');
  assert.match(t.description, /recibió edgar/);
});

test('un estatus no reconocido del endpoint ya no impide usar el del paquete en Skydropx', async () => {
  const p = structuredClone(base); p.shipment.trackingNumber = '221259474414';
  const db = fakeDb({w28b5ccf5: p});
  const shipping = {tracking: async () => ({status: 'documentado', raw: 'documentado'}),
    getShipment: async () => ({packages: [{trackingNumber: '221259474414', trackingStatus: 'delivered'}]})};
  await refreshTracking({db, shipping, now: 1e12});
  const s = db.docs.get('instinto_web_purchases/w28b5ccf5').shipment;
  assert.equal(s.trackingStatus, 'delivered');
  assert.match(s.trackingRaw, /pkg:delivered/);
  assert.ok(db.created.includes('instinto_web_outbox/track_w28b5ccf5_delivered'));
});

test('una fuente atrasada no regresa el estatus ni reenvía correos', async () => {
  const p = structuredClone(base); p.shipment.trackingStatus = 'in_transit';
  const db = fakeDb({wabc12345: p});
  const shipping = {tracking: async () => ({status: 'created'}), getShipment: async () => ({packages: [{trackingNumber: '221255606694', trackingStatus: 'created'}]})};
  await refreshTracking({db, shipping, now: 1e12});
  assert.equal(db.docs.get('instinto_web_purchases/wabc12345').shipment.trackingStatus, 'in_transit');
  assert.equal(db.created.length, 0);
});

test('después de un intento fallido puede volver a «En reparto»', async () => {
  const p = structuredClone(base); p.shipment.trackingStatus = 'delivery_attempt';
  const db = fakeDb({wabc12345: p});
  await refreshTracking({db, shipping: {tracking: async () => ({status: 'Out for delivery'})}, now: 1e12});
  assert.equal(db.docs.get('instinto_web_purchases/wabc12345').shipment.trackingStatus, 'last_mile');
  assert.ok(db.created.includes('instinto_web_outbox/track_wabc12345_out'));
});
