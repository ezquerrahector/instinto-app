'use strict';
// Server-only adapter. Quotes are public through checkoutApi; label purchase, pickups and
// cancellations are only reachable from authenticated, idempotent admin actions.
// Contract: https://app.skydropx.com/es-MX/api-docs.json (2026-10-27).
const BASE='https://api-pro.skydropx.com';
const ID=/^[a-zA-Z0-9_-]{1,100}$/;
function address(value) {
  if(!value || value.country_code!=='MX' || !/^\d{5}$/.test(value.postal_code))throw Error('invalid_address');
  const out={country_code:'MX',postal_code:value.postal_code};
  for(const key of ['area_level1','area_level2','area_level3']) {
    if(typeof value[key]!=='string' || !value[key].trim() || value[key].length>120)throw Error('invalid_address');
    out[key]=value[key].trim();
  }
  if(value.address_template_id) {
    if(!ID.test(value.address_template_id))throw Error('invalid_template');
    out.address_template_id=value.address_template_id;
  }
  return out; // No phone, street, email or tax ID needed for this quote contract.
}
function quotePayload(origin,destination,parcels) {
  if(!Array.isArray(parcels)||parcels.length<1||parcels.length>12)throw Error('invalid_parcels');
  return {quotation:{address_from:address(origin),address_to:address(destination),parcels:parcels.map(p=>{
    if(!p)throw Error('invalid_parcel');
    for(const k of ['length','width','height'])if(!Number.isSafeInteger(p[k])||p[k]<1||p[k]>200)throw Error('invalid_parcel');
    if(typeof p.weight!=='number'||!Number.isFinite(p.weight)||p.weight<=0||p.weight>70)throw Error('invalid_parcel');
    // Documented v1 quotation contract requires >= 1 kg. Preserve actual weight
    // in the packing result; apply this minimum only to the provider request.
    return {length:p.length,width:p.width,height:p.height,weight:Math.max(1,p.weight),package_protected:false};
  })}};
}
function cents(value) {
  if(typeof value!=='string'&&typeof value!=='number')return null;
  const match=String(value).match(/^(\d{1,7})(?:\.(\d{1,2}))?$/);
  if(!match)return null;
  const n=Number(match[1])*100+Number((match[2]||'').padEnd(2,'0'));
  return n>0?n:null;
}
function normalizeQuote(data,expectedId) {
  if(!data||typeof data.id!=='string'||!ID.test(data.id)||
     (expectedId&&data.id!==expectedId)||typeof data.is_completed!=='boolean')throw Error('invalid_provider_response');
  if(!data.is_completed)return {id:data.id,status:'pending',rates:[]};
  if(!Array.isArray(data.rates))throw Error('invalid_provider_response');
  const seen=new Set();
  const rates=data.rates.filter(r=>r && r.success===true && r.currency_code==='MXN' &&
    ['approved','coverage_checked','price_found_internal','price_found_external'].includes(r.status) &&
    r.requires_origin_verification!==true && typeof r.id==='string' && ID.test(r.id) &&
    typeof r.provider_display_name==='string' && typeof r.provider_service_name==='string' &&
    cents(r.total)!==null).flatMap(r=>{
      if(seen.has(r.id))return [];seen.add(r.id);
      return [{id:r.id,carrier:r.provider_display_name.slice(0,100),service:r.provider_service_name.slice(0,150),
        currency:'MXN',totalCents:cents(r.total),days:Number.isSafeInteger(r.days)&&r.days>=0?r.days:null,
        pickupAvailable:r.pickup===true,pickupAutomatic:r.pickup_automatic===true,
        minimumPickupPackages:Number.isSafeInteger(r.pickup_package_min)&&r.pickup_package_min>0?r.pickup_package_min:null}];
    });
  return {id:data.id,status:'completed',rates};
}
// ---- Rastreo: estatus canónico ----
// Skydropx reenvía el estatus de cada paquetería tal cual (inglés, español, con acentos, o solo en el texto
// del evento, p. ej. Paquetexpress «Mercancía Entregada A Domicilio, recibió …»). Todo se traduce a un
// conjunto cerrado; lo que no se reconoce devuelve '' (no se adivina) y el estatus crudo queda para diagnóstico.
const TRACK_RANK={created:0,picked_up:1,in_transit:2,delivered_to_branch:3,last_mile:3,delivery_attempt:4,
  exception:4,retained:4,in_return:4,destroyed:4,canceled:4,delivered:5};
const TRACK_SYNONYMS={
  created:['created','label_created','documented','documentado','mercancia_documentada','guia_generada','generated','pending','pendiente','awaiting_pickup','pre_transit','information_received'],
  picked_up:['picked_up','collected','recolectado','recolectada','recoleccion','pickup','picked'],
  in_transit:['in_transit','on_transit','transit','en_transito','shipped','enviado','departed','arrived_at_hub'],
  delivered_to_branch:['delivered_to_branch','at_branch','ready_for_pickup','en_sucursal','en_sucursal_de_destino','en_sucursal_destino','ocurre','listo_para_recoger'],
  last_mile:['last_mile','out_for_delivery','on_delivery','en_reparto','en_ruta_de_entrega','entrega_a_domicilio','en_entrega','con_mensajero'],
  delivery_attempt:['delivery_attempt','failed_attempt','attempt_fail','intento_de_entrega','no_entregado','not_delivered','undelivered','visita_sin_entrega'],
  exception:['exception','incidence','incidencia','siniestro','lost','extraviado','damaged','danado'],
  retained:['retained','retenido','on_hold','held'],
  in_return:['in_return','returned','return','returning','return_to_sender','en_devolucion','devuelto','devolucion'],
  destroyed:['destroyed','destruido'],
  canceled:['canceled','cancelled','cancelado','cancelada'],
  delivered:['delivered','entregado','entregada','delivery_completed','mercancia_entregada','entregado_a_domicilio','mercancia_entregada_a_domicilio'],
};
const TRACK_LOOKUP=new Map(Object.entries(TRACK_SYNONYMS).flatMap(([k,v])=>v.map(x=>[x,k])));
const slug=v=>typeof v==='string'?v.normalize('NFD').replace(/[̀-ͯ]/g,'').trim().toLowerCase().replace(/[^a-z0-9]+/g,'_').replace(/^_+|_+$/g,'').slice(0,80):'';
function canonicalTrackingStatus(value) {
  const k=slug(value);if(!k)return '';
  if(TRACK_LOOKUP.has(k))return TRACK_LOOKUP.get(k);
  // Texto libre del evento: negaciones/intentos primero, luego entregado, luego el resto.
  if(/(^|_)(no|sin)_(fue_)?entreg|not_deliver|undeliver|intento/.test(k))return 'delivery_attempt';
  if(/devoluc|devuelt|return/.test(k))return 'in_return';
  if(/entregad|(^|_)delivered($|_)/.test(k))return 'delivered';
  if(/reparto|ruta_de_entrega|out_for_deliver|entrega_a_domicilio/.test(k))return 'last_mile';
  if(/sucursal|ocurre|ready_for_pickup/.test(k))return 'delivered_to_branch';
  if(/transit|traslado|en_ruta/.test(k))return 'in_transit';
  if(/recolect|picked_up|collected/.test(k))return 'picked_up';
  if(/documentad|label_created/.test(k))return 'created';
  return '';
}
// El más avanzado gana; entregado siempre gana.
const trackingRank=s=>s in TRACK_RANK?TRACK_RANK[s]:-1;
const moreAdvanced=(a,b)=>trackingRank(b)>trackingRank(a)?b:a;
function readTracking(out) {
  const text=(v,n=120)=>typeof v==='string'?v.trim().slice(0,n):'';
  // Respuesta tolerante: objeto o lista, envuelta en data/attributes o no.
  const d=Array.isArray(out?.data)?out.data[0]:out?.data;
  const a=d?.attributes||(d&&typeof d==='object'?d:null)||out?.attributes||out||{};
  const ev=[a.events,a.tracking_events,a.history,a.checkpoints,a.tracking_history,out?.events].find(Array.isArray)||[];
  // El orden de los eventos varía por paquetería: se ordenan por fecha si la traen; si no, se respeta el orden.
  const when=e=>Date.parse(e?.occurred_at||e?.date||e?.datetime||e?.updated_at||e?.created_at||'');
  const dated=ev.every(e=>Number.isFinite(when(e)));
  const events=dated?[...ev].sort((x,y)=>when(x)-when(y)):ev;
  const evStatus=e=>canonicalTrackingStatus(e?.status||e?.tracking_status||e?.code)||canonicalTrackingStatus(e?.description||e?.status_description||e?.message||e?.event);
  // Estatus = el más avanzado entre el general y todos los eventos (el orden de la lista ya no importa).
  let status=canonicalTrackingStatus(a.tracking_status)||canonicalTrackingStatus(a.status);
  for(const e of events)status=moreAdvanced(status,evStatus(e));
  const newest=events.length?(dated?events[events.length-1]:(evStatus(events[0])===status?events[0]:events[events.length-1])):{};
  const pick=events.find(e=>evStatus(e)===status&&(e.description||e.status_description))||newest;
  return {status,
    raw:text(String(a.tracking_status||a.status||newest?.status||newest?.description||''),80),
    description:text(a.description||pick.description||pick.status_description||pick.message||'',300),
    location:text(a.location||pick.location||'',120),date:text(a.date||pick.occurred_at||pick.date||pick.updated_at||'',40)};
}
function createShippingClient({credentials,fetchImpl=fetch,now=Date.now}) {
  let cached=null,refresh=null;
  async function request(path,options) {
    let response;
    try {response=await fetchImpl(BASE+path,{...options,redirect:'error',signal:AbortSignal.timeout(10000)});}
    catch {throw Error('shipping_network_error');}
    if(!response.ok) {
      const e=Error('shipping_provider_error');e.status=response.status;
      // Mensaje de validación del proveedor (sin credenciales): necesario para atender excepciones.
      try{e.detail=(await response.text()).replace(/\s+/g,' ').slice(0,600);}catch{}
      throw e;
    }
    try {return await response.json();}catch {throw Error('invalid_provider_response');}
  }
  async function accessToken() {
    if(cached&&cached.until>now())return cached.value;
    if(refresh)return refresh;
    refresh=(async()=>{
      const c=await credentials();
      if(!c||typeof c.client_id!=='string'||!c.client_id||typeof c.client_secret!=='string'||!c.client_secret)throw Error('shipping_not_configured');
      const result=await request('/api/v1/oauth/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},
        body:new URLSearchParams({grant_type:'client_credentials',client_id:c.client_id,client_secret:c.client_secret,scope:'default'}).toString()});
      if(typeof result.access_token!=='string'||!result.access_token||!Number.isFinite(result.expires_in)||result.expires_in<=0)throw Error('invalid_provider_response');
      cached={value:result.access_token,until:now()+Math.max(0,result.expires_in-60)*1000};
      return cached.value;
    })();
    try{return await refresh;}finally{refresh=null;}
  }
  async function authorized(path,options) {
    const token=await accessToken();
    try{return await request(path,{...options,headers:{'Content-Type':'application/json',Authorization:'Bearer '+token}});}
    catch(e){if(e.status===401)cached=null;throw e;} // Do not blindly replay a timed-out POST.
  }
  const text=(v,n=120)=>typeof v==='string'?v.trim().slice(0,n):'';
  // 'In Transit' / 'IN_TRANSIT' / 'in-transit' → 'in_transit'
  const normStatus=v=>typeof v==='string'?v.trim().toLowerCase().replace(/[\s-]+/g,'_').slice(0,60):'';
  function shipmentView(body) {
    const d=body?.data,a=d?.attributes;
    if(!d||typeof d.id!=='string'||!ID.test(d.id))throw Error('invalid_provider_response');
    const pkgs=(Array.isArray(body.included)?body.included:[]).filter(x=>x?.type==='package').map(x=>({
      id:String(x.id),trackingNumber:text(x.attributes?.tracking_number,80)||null,labelUrl:text(x.attributes?.label_url,600)||null,
      trackingStatus:canonicalTrackingStatus(x.attributes?.tracking_status)||normStatus(x.attributes?.tracking_status)||null,trackingUrl:text(x.attributes?.tracking_url_provider,600)||null}));
    return {id:d.id,workflowStatus:text(a?.workflow_status,60),paymentStatus:text(a?.payment_status,60),
      carrier:text(a?.carrier_name,60),masterTrackingNumber:text(a?.master_tracking_number,80)||null,
      totalCents:cents(a?.total),errorCode:text(a?.error_code,80)||null,errorMessage:text(a?.error_message,300)||null,packages:pkgs};
  }
  return {
    async addressTemplate(id) {
      if(typeof id!=='string'||!/^[A-Za-z0-9-]{1,80}$/.test(id))throw Error('invalid_template');
      const out=await authorized('/api/v1/address_templates/'+encodeURIComponent(id),{method:'GET'});
      const a=out?.data?.address;if(!a)throw Error('invalid_provider_response');
      return {name:text(a.name),company:text(a.company)||text(a.name),street1:text(a.street1,200),phone:text(a.phone,30),
        email:text(a.email),reference:text(a.reference,200)||'Sin referencia',postal_code:text(a.postal_code,5)};
    },
    // Compra una guía REAL (cargo a créditos Skydropx). Solo se invoca desde una acción
    // administrativa autenticada e idempotente; nunca automáticamente sin interruptor privado.
    async createShipment({rateId,originTemplateId,from,to,packages,printingFormat='standard'}) {
      if(typeof rateId!=='string'||!ID.test(rateId))throw Error('invalid_rate');
      if(!Array.isArray(packages)||!packages.length||packages.length>12)throw Error('invalid_parcels');
      // Límites del proveedor: reference ≤ 40 (validación observada); nombre/empresa ≤ 40 por seguridad.
      const party=(x,ref)=>({street1:text(x.street1,45),name:text(x.name,40),company:(text(x.company)||text(x.name)).slice(0,40),
        phone:text(x.phone,30),email:text(x.email),reference:(text(x.reference,200)||ref).slice(0,40),
        ...(x.furtherInformation?{further_information:text(x.furtherInformation,200)}:{})});
      const body={shipment:{rate_id:rateId,printing_format:printingFormat,
        address_from:{address_template_id:originTemplateId,...party(from,'Origen INSTINTO')},
        address_to:party(to,'Sin referencia'),
        packages:packages.map((p,i)=>({package_number:String(i+1),consignment_note:p.consignmentNote,package_type:p.packageType,
          package_protected:false}))}};
      for(const side of ['address_from','address_to'])for(const k of ['street1','name','phone','email'])
        if(!body.shipment[side][k])throw Error('shipment_address_incomplete');
      let out;
      try{out=await authorized('/api/v1/shipments',{method:'POST',body:JSON.stringify(body)});}
      catch(e){if(e.message==='shipping_network_error')throw Error('shipment_request_uncertain');throw e;}
      return shipmentView(out);
    },
    async getShipment(id) {
      if(typeof id!=='string'||!ID.test(id))throw Error('invalid_shipment_id');
      return shipmentView(await authorized('/api/v1/shipments/'+encodeURIComponent(id),{method:'GET'}));
    },
    // Busca una guía hecha a mano en Skydropx por su número de rastreo (últimas páginas de envíos).
    async findShipmentByTracking(trackingNumber) {
      const t=String(trackingNumber||'').trim();
      if(!/^[A-Za-z0-9-]{4,60}$/.test(t))throw Error('invalid_tracking');
      for(let page=1;page<=4;page++){
        let out;try{out=await authorized('/api/v1/shipments?page='+page,{method:'GET'});}catch(e){return null;}
        const list=Array.isArray(out?.data)?out.data:[];
        const pk=(Array.isArray(out?.included)?out.included:[]).filter(x=>x?.type==='package'&&String(x.attributes?.tracking_number||'')===t);
        const hit=list.find(d=>String(d?.attributes?.master_tracking_number||'')===t||
          pk.some(x=>(d?.relationships?.packages?.data||[]).some(r=>String(r.id)===String(x.id))));
        if(hit&&typeof hit.id==='string'&&ID.test(hit.id))return this.getShipment(hit.id);
        if(list.length<10)break;
      }
      return null;
    },
    async cancelShipment(id,reason) {
      if(typeof id!=='string'||!ID.test(id))throw Error('invalid_shipment_id');
      const out=await authorized('/api/v1/shipments/'+encodeURIComponent(id)+'/cancellations',{method:'POST',
        body:JSON.stringify({reason:text(reason,200)||'Cancelación solicitada por INSTINTO',shipment_id:id})});
      return {status:text(out?.status,60),success:out?.success===true};
    },
    async tracking(trackingNumber,carrier) {
      if(!/^[A-Za-z0-9-]{4,60}$/.test(String(trackingNumber))||!/^[a-z0-9_-]{2,40}$/i.test(String(carrier)))throw Error('invalid_tracking');
      const out=await authorized('/api/v1/shipments/tracking?tracking_number='+encodeURIComponent(trackingNumber)+'&carrier_name='+encodeURIComponent(carrier),{method:'GET'});
      return readTracking(out);
    },
    async schedulePickup({shipmentIds,packages,totalWeightKg,from,to}) {
      const out=await authorized('/api/v2/pickups',{method:'POST',body:JSON.stringify({pickup:{shipment_ids:shipmentIds,
        packages,total_weight:String(totalWeightKg),scheduled_from:from,scheduled_to:to}})});
      const a=out?.data?.attributes||{};
      return {id:text(out?.data?.id,80),status:text(a.status,60),requestNumber:text(a.request_number,80),errorReason:text(a.error_reason,300)};
    },
    async createQuote(origin,destination,serverParcels) {
      const payload=quotePayload(origin,destination,serverParcels);
      return normalizeQuote(await authorized('/api/v1/quotations',{method:'POST',body:JSON.stringify(payload)}));
    },
    async getQuote(id) {
      if(typeof id!=='string'||!ID.test(id))throw Error('invalid_quotation_id');
      return normalizeQuote(await authorized('/api/v1/quotations/'+encodeURIComponent(id),{method:'GET'}),id);
    }
  };
}
module.exports={quotePayload,normalizeQuote,createShippingClient,cents,canonicalTrackingStatus,trackingRank,moreAdvanced,readTracking,TRACK_RANK};
