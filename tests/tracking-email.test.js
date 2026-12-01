'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {trackingEmail, TRACK_STAGES} = require('../payments/email');
test('tracking emails: one per stage with carrier, tracking and folio', () => {
  const p = {id: 'w28b5ccf5aaaaaaaaaaaaaaaa', address: {firstName: 'Ana', email: 'cliente@example.com'},
    shipment: {carrier: 'paquetexpress', trackingNumber: '221259474414', trackingDetail: 'En ruta', packages: [{trackingUrl: 'https://example.com/t'}]}};
  for (const st of Object.keys(TRACK_STAGES)) {
    const m = trackingEmail(p, st);
    assert.equal(m.to, 'cliente@example.com');
    assert.match(m.subject, /28B5CCF5/);
    assert.match(m.html, /221259474414/);
  }
});
