// API de la tienda V10: catálogo con disponibilidad compartida, cotización Skydropx, checkout
// Mercado Pago y estado de compra. Precios, existencias y totales los decide el servidor.
window.INSTINTO_API_BASE = 'https://us-central1-instinto-fragancias.cloudfunctions.net/checkoutApi';

// Promoción de temporada. Se muestra como barra dorada arriba de la página entre "from" y "until"
// (fechas de CDMX, inclusivas) y deja el código precargado en el carrito. El descuento real lo valida el
// servidor con el cupón del panel (Cupones y regalos): créalo ANTES de subir este archivo.
// Para apagarla: borra este bloque o pon window.INSTINTO_PROMO = null.
window.INSTINTO_PROMO = {
  code: 'REYES15',
  text: '✨ AÑO NUEVO Y REYES · 15% EN TODAS LAS FRAGANCIAS · HASTA EL 6 DE ENERO',
  from: '2026-12-26',
  until: '2027-01-06'
};
