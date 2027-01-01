// Permisos Web Push: el usuario activa los avisos desde su propia cuenta.
function base64ToBytes(x){const s=atob((x+'='.repeat((4-x.length%4)%4)).replace(/-/g,'+').replace(/_/g,'/'));return Uint8Array.from(s,c=>c.charCodeAt(0));}
let pushService=null;
async function registerPushService(){if(!('serviceWorker' in navigator))return null;try{pushService=await navigator.serviceWorker.register('/sw.js',{scope:'/'});return pushService;}catch(e){console.warn('Service worker no disponible',e);return null;}}
function pushPane(){return `<div class="panel" id="pushPanel"><h3>🔔 Notificaciones de Emprendemos</h3><p class="muted small-text">Recibe avisos de tus pedidos y actividades según tu cuenta, incluso con la aplicación cerrada. Solo se enviarán después de tu autorización.</p><button id="pushEnable" class="pill primary tiny" type="button">Activar notificaciones 🔔</button> <button id="pushTest" class="pill outline tiny" type="button">Enviar prueba</button> <button id="pushDisable" class="pill outline tiny" type="button">Desactivar en este dispositivo</button><p id="pushStatus" class="muted small-text"></p></div>`;}
function attachPushPane(){
 const on=$('#pushEnable'),off=$('#pushDisable'),status=$('#pushStatus');if(!on)return;
 const supported=window.isSecureContext&&'serviceWorker' in navigator&&'PushManager' in window&&'Notification' in window;
 if(!supported){status.textContent='En iPhone abre Emprendemos desde el icono de la pantalla de inicio (iOS 16.4 o superior). En Android utiliza un navegador compatible.';on.disabled=true;off.disabled=true;return;}
 status.textContent=Notification.permission==='granted'?'Permiso autorizado. Puedes activar avisos para esta cuenta.':'Presiona Activar notificaciones para recibir avisos.';
 $('#pushTest').onclick=handle(async()=>{const d=await send('/push/test');if(d.devices===0)throw new Error('Primero activa las notificaciones.');toast('Prueba enviada. Revisa los avisos del teléfono.');});
 on.onclick=handle(async()=>{
  // Safari/iOS exige solicitar el permiso directamente desde el toque del usuario.
  const permission=Notification.permission==='granted'?'granted':await Notification.requestPermission();
  if(permission!=='granted')throw new Error('Debes permitir las notificaciones desde los ajustes del dispositivo.');
  const cfg=await api('/push/config');if(!cfg.enabled||!cfg.publicKey)throw new Error('No se pudo configurar Web Push en Railway.');
  const reg=await registerPushService();if(!reg)throw new Error('No se pudo activar el servicio de notificaciones.');
  const ready=await navigator.serviceWorker.ready;
  let sub=await ready.pushManager.getSubscription();
  if(!sub)sub=await ready.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:base64ToBytes(cfg.publicKey)});
  await send('/push/subscribe',{subscription:sub.toJSON()});
  status.textContent='✅ Notificaciones activadas en este dispositivo para esta cuenta.';
  toast('¡Avisos activados! 🔔');
 });
 off.onclick=handle(async()=>{
  const reg=await navigator.serviceWorker.ready,sub=await reg.pushManager.getSubscription();
  if(sub){await send('/push/unsubscribe',{endpoint:sub.endpoint});await sub.unsubscribe();}
  status.textContent='Notificaciones desactivadas en este dispositivo.';toast('Avisos desactivados');
 });
}

const $=s=>document.querySelector(s);const $$=s=>Array.from(document.querySelectorAll(s));
let refreshing=false;
let me=null,config=null,products=[],filter='Todos',cart=[],sellerProducts=[],orders=[],workspaceTab='main';
if(new URLSearchParams(location.search).get('panel')==='orders')workspaceTab='orders';
const esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money=c=>(Number(c||0)/100).toLocaleString('es-MX',{style:'currency',currency:'MXN'});
const statuses={pending_payment:'Pendiente de pago',paid:'Pedido pagado',preparing:'En preparación',ready:'Listo para recoger',shipping:'Pedido en envío',doorstep:'Pedido en tu puerta',delivered:'Entregado'};
const steps=['paid','preparing','shipping','doorstep','delivered'];
const toast=s=>{const t=$('#toast');t.textContent=s;t.classList.add('show');clearTimeout(window.toastTimeout);window.toastTimeout=setTimeout(()=>t.classList.remove('show'),3500)};
async function api(url,options={}){let r;try{r=await fetch('/api'+url,{credentials:'same-origin',cache:'no-store',headers:{'Content-Type':'application/json'},...options});}catch{throw new Error('No hay conexión con el servidor.');}let d=await r.json().catch(()=>({}));if(!r.ok){const e=new Error(d.error||'Ocurrió un problema.');e.status=r.status;throw e;}return d;}
const send=(path,data)=>api(path,{method:'POST',body:JSON.stringify(data||{})});
const patch=(path,data)=>api(path,{method:'PATCH',body:JSON.stringify(data||{})});
const del=path=>api(path,{method:'DELETE'});
const handle=fn=>async(...args)=>{try{await fn(...args)}catch(e){toast(e.message)}};
function modal(html){$('#modalContent').innerHTML=html;$('#modalLayer').classList.remove('hidden');$('#modalContent').querySelector('input,button,select')?.focus();}
function close(){ $('#modalLayer').classList.add('hidden'); }
function field(label,name,type='text',value='',extra=''){return `<label class="field"><span>${label}</span><input name="${name}" type="${type}" value="${esc(value)}" ${extra}></label>`}
function formData(form){return Object.fromEntries(new FormData(form).entries())}
let businessPickerMap=null,businessPickerMarker=null,businessPickerInitToken=0;
function ensureLeaflet(){
 if(window.L)return Promise.resolve(true);
 return new Promise(resolve=>{
  let script=document.querySelector('script[data-leaflet-loader]');
  if(!script){
   script=document.createElement('script');script.src='https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';script.dataset.leafletLoader='1';
   script.onload=()=>resolve(!!window.L);script.onerror=()=>resolve(false);document.head.appendChild(script);
  }else{
   let attempts=0;const wait=()=>{if(window.L)return resolve(true);if(attempts++>30)return resolve(false);setTimeout(wait,100);};wait();
  }
 });
}
function initBusinessPicker(){
 const token=++businessPickerInitToken;
 const el=document.getElementById('businessMap');
 if(!el)return;
 const showError=()=>{if(el&&!window.L)el.innerHTML='<div class="business-map-error">No se pudo cargar el mapa. Revisa tu conexión e intenta abrir nuevamente el registro.</div>';};
 ensureLeaflet().then(ok=>{
  if(!ok){showError();return;}
  if(token!==businessPickerInitToken||!document.getElementById('businessMap'))return;
  const mapEl=document.getElementById('businessMap');
  const latInput=document.getElementById('business_lat'),lngInput=document.getElementById('business_lng');
  if(!latInput||!lngInput)return;
  const lat=Number(latInput.value)||23.6725,lng=Number(lngInput.value)||-100.1815;
  if(businessPickerMap){businessPickerMap.remove();businessPickerMap=null;businessPickerMarker=null;}
  businessPickerMap=L.map(mapEl).setView([lat,lng],15);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:19,attribution:'&copy; OpenStreetMap'}).addTo(businessPickerMap);
  businessPickerMarker=L.marker([lat,lng],{draggable:true}).addTo(businessPickerMap);
  const update=p=>{latInput.value=p.lat.toFixed(7);lngInput.value=p.lng.toFixed(7);const label=document.getElementById('businessMapCoords');if(label)label.textContent=`Ubicación seleccionada: ${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}`;};
  businessPickerMap.on('click',e=>{businessPickerMarker.setLatLng(e.latlng);update(e.latlng);});
  businessPickerMarker.on('dragend',()=>update(businessPickerMarker.getLatLng()));
  requestAnimationFrame(()=>businessPickerMap?.invalidateSize());
  setTimeout(()=>businessPickerMap?.invalidateSize(),350);
 });
}

function authModal(role='customer',isLogin=false){const roleChoices=`<label class="field"><span>Quiero participar como</span><select name="role" id="roleChoice"><option value="customer" ${role==='customer'?'selected':''}>🛍️ Cliente</option><option value="seller" ${role==='seller'?'selected':''}>👩‍🍳 Vendedor</option><option value="driver" ${role==='driver'?'selected':''}>🛵 Repartidor</option></select></label>`;
 modal(`<span class="kicker">${isLogin?'BIENVENIDO DE NUEVO':'ÚNETE A NUESTRA COMUNIDAD'}</span><h2>${isLogin?'Iniciar sesión':'Crear mi cuenta'} ✨</h2><form id="authForm">${isLogin?'':roleChoices+field('Tu nombre','name','text','', 'required maxlength="70"')} ${field('Correo electrónico','email','email','', 'required autocomplete="email"')}${field('Contraseña (mínimo 10 caracteres)','password','password','',`required minlength="${isLogin?1:10}" autocomplete="${isLogin?'current-password':'new-password'}"`)}${!isLogin?`<div id="customerFields">${field('Teléfono de contacto','phone','tel','', 'required minlength="8" maxlength="30" autocomplete="tel"')}${field('Domicilio completo','home_address','text','', 'required minlength="8" maxlength="250" autocomplete="street-address"')}</div>`:''}<div id="roleExtra"></div><div class="form-actions"><button class="pill primary" type="submit">${isLogin?'Entrar':'Crear cuenta'} ↗</button><button class="link" type="button" id="switchAuth">${isLogin?'Crear cuenta':'Ya tengo cuenta'}</button></div></form>`);
 const extra=()=>{const r=$('#roleChoice')?.value;if(!r)return;const cf=$('#customerFields');cf.classList.toggle('hidden',r!=='customer');cf.querySelectorAll('input').forEach(i=>i.disabled=r!=='customer');$('#roleExtra').innerHTML=r==='seller'?field('Nombre del negocio','business_name','text','', 'required')+field('Dirección del negocio','business_address','text','', 'required')+`<div class="field"><span>📍 Ubicación aproximada del negocio en Doctor Arroyo</span><p class="muted small-text">Mueve el marcador o toca el mapa para señalar dónde recogerá el repartidor.</p><div id="businessMap" class="business-map"></div><input type="hidden" name="business_lat" id="business_lat" value="23.6725"><input type="hidden" name="business_lng" id="business_lng" value="-100.1815"><small id="businessMapCoords" class="muted">Ubicación aproximada: centro de Doctor Arroyo</small></div>`+field('Teléfono','phone','tel','', 'required minlength="8" maxlength="30" autocomplete="tel"')+field('Horario (ejemplo: lun-sáb 9:00-18:00)','hours','text') : r==='driver'?field('Teléfono de contacto','phone','tel','', 'required minlength="8" maxlength="30" autocomplete="tel"')+field('Marca de motocicleta','brand','text','', 'required maxlength="50"')+field('Modelo de motocicleta','model','text','', 'required maxlength="50"')+field('Color de motocicleta','color','text','', 'required maxlength="40"')+field('Placa de motocicleta','plate','text','', 'required maxlength="16"'):''};extra();initBusinessPicker();$('#roleChoice')?.addEventListener('change',()=>{extra();initBusinessPicker();});
 $('#switchAuth').onclick=()=>authModal($('#roleChoice')?.value||role,!isLogin);$('#authForm').onsubmit=handle(async e=>{e.preventDefault();const data=formData(e.target);let d;try{d=await send(isLogin?'/login':'/register',data);}catch(err){
   if(!isLogin&&['seller','driver'].includes(data.role)&&String(err.message||'').toLowerCase().includes('contacta al administrador')){
    let box=$('#registrationGateMessage');if(!box){box=document.createElement('div');box.id='registrationGateMessage';box.className='notice soft';$('#authForm').prepend(box);}
    box.textContent='Para completar tu registro como vendedor o repartidor, contacta al administrador de Emprendemos para solicitar tu alta.';return;
   }throw err;
  }me=d.user;close();syncNav();toast('¡Bienvenido a Emprendemos!');await renderWorkspace();go('dashboard')});}
function syncNav(){ $('#workspace').classList.toggle('hidden',!me);for(const id of ['hero','roleCards'])$('#'+id).classList.toggle('hidden',!!me&&me.role!=='customer'); $('#authBtn').textContent=me?'Salir':'Ingresar';$('#hello').textContent=me?'Hola, '+me.name.split(' ')[0]+' 👋':'';}
function go(to){if(to==='dashboard'||to==='orders'){if(!me){authModal();return}$('#workspace').classList.remove('hidden');if(to==='orders')workspaceTab='orders';renderWorkspace();$('#workspace').scrollIntoView({behavior:'smooth',block:'start'});}else if(to==='explore'){$('#explore').scrollIntoView({behavior:'smooth'});}else{window.scrollTo({top:0,behavior:'smooth'})}}
function join(){modal(`<span class="kicker">FORMA PARTE DE EMPRENDEMOS</span><h2>Crezcamos juntos 💛</h2><p>Selecciona cómo deseas participar:</p><div class="list"><button class="pill outline" data-modal-role="seller">👩‍🍳 Registrarme como vendedor</button><button class="pill outline" data-modal-role="driver">🛵 Registrarme como repartidor</button><button class="pill outline" data-modal-role="customer">🛍️ Crear cuenta de cliente</button></div>`);$$('[data-modal-role]').forEach(b=>b.onclick=()=>authModal(b.dataset.modalRole));}
// Disponibilidad en vivo. La jornada se guarda en el servidor, no en el navegador.
const jornadaDate=t=>t==null?'—':new Intl.DateTimeFormat('es-MX',{timeZone:'America/Monterrey',dateStyle:'short',timeStyle:'short'}).format(new Date(t));
const jornadaBadge=(on,yes,no)=>`<span class="jornada-badge ${on?'jornada-on':'jornada-off'}"><span aria-hidden="true">●</span> ${esc(on?yes:no)}</span>`;
let jornadaBusy=false,jornadaMutating=false,jornadaRevision=0;
function jornadaShell(){
 return '<section class="panel jornada-panel" id="jornadaPanel"><h3>'+(me.role==='operator'?'Disponibilidad de vendedores y repartidores':me.role==='seller'?'Recepción de pedidos':'Mi jornada de reparto')+'</h3><div id="jornadaContent"><p class="muted">Consultando disponibilidad…</p></div><p id="jornadaError" class="muted small-text" role="status"></p></section>';
}
function jornadaTimes(row){
 return `<div class="small-text muted">Inicio: ${esc(jornadaDate(row.started_at))} · Fin: ${row.active?'En curso':esc(jornadaDate(row.ended_at))}${row.end_reason==='schedule'?' (cierre automático)':row.end_reason==='access'?' (acceso no habilitado)':''}</div>`;
}
function jornadaAdmin(data){
 const c=data.counts||{},rows=data.rows||[];
 const group=(role,title)=>`<h4>${title}</h4><div class="jornada-list">${rows.filter(r=>r.role===role).map(r=>`<div class="jornada-row"><div><b>${esc(role==='seller'?(r.business_name||r.name):r.name)}</b>${role==='seller'?`<div class="muted small-text">Horario de recepción: ${r.opens_at?esc(r.opens_at+' – '+r.closes_at):'Sin configurar'}</div>`:''}${jornadaTimes(r)}${!r.eligible?'<div class="muted small-text">Cuenta no habilitada o verificación pendiente</div>':''}</div>${jornadaBadge(r.active,role==='seller'?'Recibiendo pedidos':'Activo',role==='seller'?'No recibe pedidos':'Inactivo')}</div>`).join('')||'<p class="muted">Sin registros.</p>'}</div>`;
 return `<div class="jornada-stats"><div><strong class="jornada-number on">${Number(c.sellers_active||0)}</strong><span>Negocios recibiendo pedidos</span></div><div><strong class="jornada-number off">${Number(c.sellers_inactive||0)}</strong><span>Negocios inactivos</span></div><div><strong class="jornada-number on">${Number(c.drivers_active||0)}</strong><span>Repartidores activos</span></div><div><strong class="jornada-number off">${Number(c.drivers_inactive||0)}</strong><span>Repartidores inactivos</span></div></div>${group('seller','Vendedores')}${group('driver','Repartidores')}`;
}
function jornadaWorker(data){
 const r=data.shift;if(!r)return '<p class="muted">No se encontró la jornada.</p>';
 const seller=me.role==='seller',on=r.active;
 return `<div class="jornada-worker"><div>${jornadaBadge(on,seller?'Recibiendo pedidos':'Activo',seller?'No recibe pedidos':'Inactivo')}${jornadaTimes(r)}${on&&r.scheduled_end?`<p class="small-text muted">Cierre automático: ${esc(jornadaDate(r.scheduled_end))}</p>`:''}</div><button class="pill jornada-toggle ${on?'stop':'start'}" type="button" id="jornadaToggle" ${!r.eligible||seller&&!on&&!r.opens_at?'disabled':''}>${on?(seller?'Dejar de recibir pedidos':'Finalizar jornada'):(seller?'Comenzar a recibir pedidos':'Iniciar jornada')}</button></div>
 ${!r.eligible?'<p class="muted small-text">Para activar necesitas una cuenta habilitada y, si eres repartidor, verificación aprobada y motocicleta registrada.</p>':''}
 <p class="small-text muted">${seller?'Los pedidos ya pagados pueden finalizarse aunque cierres la recepción.':'Al finalizar la jornada no podrás aceptar entregas nuevas; podrás terminar las asignadas.'}</p>
 ${seller?`<div class="jornada-driver-count"><strong>${Number(data.counts?.drivers_active||0)}</strong> repartidores activos en la jornada</div><form id="jornadaHours" class="jornada-hours"><h4>Horario de recepción de pedidos</h4><p class="muted small-text">Configura las horas locales de inicio y cierre. Debes activar manualmente cada jornada dentro de este horario. Se cerrará automáticamente a la hora indicada; si el cierre es menor al inicio, termina al día siguiente.</p><div class="jornada-time-grid">${field('Recibir desde','opens_at','time',r.opens_at||'','required '+(on||!r.eligible?'disabled':''))}${field('Recibir hasta','closes_at','time',r.closes_at||'','required '+(on||!r.eligible?'disabled':''))}<button class="pill outline tiny" type="submit" ${on||!r.eligible?'disabled':''}>Guardar horario</button></div>${on?'<p class="small-text muted">Deja de recibir pedidos para editar el horario.</p>':''}</form>`:''}`;
}
function paintJornada(data,{force=false}={}){
 const panel=$('#jornadaContent');if(!panel||!me)return;
 if(me.role==='operator'){
  const html=jornadaAdmin(data);
  if(panel.dataset.render!==html){panel.innerHTML=html;panel.dataset.render=html;}
  return;
 }
 const r=data.shift;if(!r)return;
 const count=panel.querySelector('.jornada-driver-count strong');
 if(count)count.textContent=String(data.counts?.drivers_active||0);
 // No se reemplaza un formulario que se está editando ni se pierde el foco.
 const signature=JSON.stringify(r);
 if(!force&&panel.dataset.render===signature)return;
 // Un cambio real (por ejemplo el cierre automático) sí actualiza las acciones.
 const prevForm=panel.querySelector('#jornadaHours');
 const savedDraft=prevForm&&prevForm.dataset.dirty==='1'&&!r.active&&r.eligible?formData(prevForm):null;
 panel.innerHTML=jornadaWorker(data);panel.dataset.render=signature;
 const toggle=$('#jornadaToggle');
 if(toggle)toggle.onclick=handle(async()=>{
  jornadaMutating=true;jornadaRevision++;toggle.disabled=true;
  try{
   const result=await send('/jornada/estado',{active:!r.active});paintJornada(result,{force:true});
   toast(result.shift.active?'Jornada activada':'Jornada finalizada');
   if(me?.role==='driver'){
    pendingOrderAlerts.clear();renderOrderAlerts();await renderWorkspace();paintJornada(result,{force:true});
   }
  }finally{jornadaMutating=false;if(toggle.isConnected)toggle.disabled=false;}
 });
 const form=$('#jornadaHours');
 if(form){
  if(savedDraft&&!force){form.elements.opens_at.value=savedDraft.opens_at;form.elements.closes_at.value=savedDraft.closes_at;form.dataset.dirty='1';}
  form.oninput=()=>form.dataset.dirty='1';
  form.onsubmit=handle(async e=>{
   e.preventDefault();jornadaMutating=true;jornadaRevision++;const b=form.querySelector('button');b.disabled=true;
   try{const result=await send('/jornada/horario',formData(form));paintJornada(result,{force:true});toast('Horario de recepción guardado');}
   finally{jornadaMutating=false;if(b.isConnected)b.disabled=false;}
  });
 }
}
async function refreshJornada(){
 if(jornadaBusy||jornadaMutating||!me||!$('#jornadaPanel')||!['seller','driver','operator'].includes(me.role))return;
 jornadaBusy=true;const account=me.id,revision=jornadaRevision;
 try{const data=await api('/jornada');if(me?.id!==account||jornadaMutating||revision!==jornadaRevision)return;paintJornada(data);const e=$('#jornadaError');if(e)e.textContent='';}
 catch(e){const label=$('#jornadaError');if(label)label.textContent='No se pudo actualizar la disponibilidad. Último estado conocido.';}
 finally{jornadaBusy=false;}
}
async function refreshCatalogAvailability(){
 if(document.hidden||(me&&me.role!=='customer')||!products.length)return;
 try{
  const data=await api('/jornada/catalogo'),map=new Map(data.sellers.map(s=>[s.id,s.receiving]));
  for(const p of products)p.receiving=map.get(p.seller_id)===true;
  // Solo se actualizan los indicadores y botones: no se borra el carrito ni los formularios.
  for(const b of $$('[data-add]')){
   const p=products.find(x=>x.id===Number(b.dataset.add));if(!p)continue;
   b.disabled=!p.receiving;b.textContent=p.receiving?'Agregar +':'No disponible';
   const badge=b.closest('.product-card')?.querySelector('.catalog-jornada');
   if(badge)badge.innerHTML=jornadaBadge(p.receiving,'Recibiendo pedidos','No recibe pedidos');
  }
  const checkout=$('#checkout');
  if(checkout){const allowed=cart.length&&cart.every(i=>products.find(p=>p.id===i.id)?.receiving);const b=checkout.querySelector('button[type=submit]');if(b)b.disabled=!allowed;const n=$('#cartJornadaNotice');if(n)n.textContent=allowed?'':'El negocio no está recibiendo pedidos. Puedes conservar tu carrito.';}
 }catch(e){console.warn('Disponibilidad del catálogo no actualizada',e);}
}
setInterval(()=>{if(!document.hidden){refreshJornada();refreshCatalogAvailability();}},15000);

function productCard(p){const emoji=p.category==='Bebidas'?'🥤':p.category==='Postres'?'🍰':p.category==='Antojitos'?'🌮':'🍲';return `<article class="product-card"><div class="product-art">${p.photo_url?`<img src="${esc(p.photo_url)}" alt="${esc(p.name)}" loading="lazy" onerror="this.style.display='none'">`:emoji}</div><div class="product-info"><span class="seller-name">🏡 ${esc(p.business_name)}</span><h3>${esc(p.name)}</h3><p class="muted">${esc(p.description||'Preparado con mucho cariño.')}</p><div class="small-text muted">🕘 ${esc(p.hours||'Consulta disponibilidad')}</div><div class="catalog-jornada">${jornadaBadge(p.receiving,'Recibiendo pedidos','No recibe pedidos')}</div><div class="small-text muted">⏱️ Preparación estimada: ${Number(p.preparation_minutes||20)} min</div><div class="product-foot"><span class="price">${money(p.price_cents)}</span><button class="pill primary tiny" data-add="${p.id}" ${p.receiving?'':'disabled'}>${p.receiving?'Agregar +':'No disponible'}</button></div></div></article>`;}
async function loadProducts(){const d=await api('/products');products=d.products;paintProducts()}
function paintProducts(){const list=products.filter(p=>filter==='Todos'||p.category===filter);$('#products').innerHTML=list.length?list.map(productCard).join(''):'<div class="empty">Todavía no hay comida en esta categoría. ¡Invita a un negocio a registrarse! 🍽️</div>';$$('[data-add]').forEach(b=>b.onclick=()=>addCart(Number(b.dataset.add)))}
function addCart(id){if(!me){authModal();return}if(me.role!=='customer'){toast('Para comprar necesitas una cuenta de cliente.');return}const p=products.find(x=>x.id===id);if(!p)return;if(!p.receiving){toast('El negocio no está recibiendo pedidos.');return;}if(cart.length&&products.find(x=>x.id===cart[0].id)?.seller_id!==p.seller_id){if(!confirm('Cada pedido debe ser de un solo negocio. ¿Vaciar tu carrito anterior?'))return;cart=[]}const item=cart.find(x=>x.id===id);if(item)item.qty++;else cart.push({id,qty:1});toast('Agregado al carrito 🛍️');cartModal();}
function cartModal(){const sum=cart.reduce((s,i)=>s+(products.find(p=>p.id===i.id)?.price_cents||0)*i.qty,0);modal(`<span class="kicker">TU PEDIDO</span><h2>Tu carrito 🛍️</h2>${cart.length?`<div class="list">${cart.map(i=>{const p=products.find(x=>x.id===i.id);return `<div class="list-row"><div><b>${esc(p?.name)}</b><div class="muted">${money(p?.price_cents)} × ${i.qty}</div></div><div class="row-actions"><button class="pill outline" data-minus="${i.id}">−</button><span class="counter">${i.qty}</span><button class="pill outline" data-plus="${i.id}">+</button></div></div>`}).join('')}</div><div class="checkout-totals"><div class="checkout-total-row"><span>Subtotal de productos</span><b>${money(sum)}</b></div><div class="checkout-total-row"><span>Envío</span><b>${money(2500)}</b></div><div class="checkout-total-row checkout-grand-total"><span>Total del pedido</span><b>${money(sum+2500)}</b></div></div><div class="notice">🚚 El envío se incluye en el total de tu pedido.</div><form id="checkout"><label class="field"><span>¿Dónde entregamos tu pedido?</span><select name="delivery_mode" id="deliveryMode"><option value="home" selected>Pedir a mi domicilio</option><option value="new">Nueva dirección</option></select></label><p id="savedAddress" class="muted ${me.home_address?'':'hidden'}">${esc(me.home_address||'')}</p><div id="newAddress" class="${me.home_address?'hidden':''}">${field('Domicilio de entrega','address','text','', 'required minlength="8" maxlength="250"')}</div><label class="field"><span>Colonia de entrega</span><select name="delivery_colony" required><option value="">Selecciona tu colonia</option><option value="5 de Julio">5 de Julio</option><option value="Alfonso Martinez Dominguez">Alfonso Martinez Dominguez</option><option value="Doctor Arroyo Centro">Doctor Arroyo Centro</option><option value="El Corazon">El Corazon</option><option value="El Progreso">El Progreso</option><option value="Jorge Treviño">Jorge Treviño</option><option value="La Curva">La Curva</option><option value="Las Brisas">Las Brisas</option><option value="Mariano Escobedo">Mariano Escobedo</option><option value="Pintores Mexicanos">Pintores Mexicanos</option><option value="Santa cruz">Santa cruz</option><option value="Socrates Rizzo">Socrates Rizzo</option><option value="Socrates Rizzo Sur">Socrates Rizzo Sur</option><option value="Valle de la Purisima">Valle de la Purisima</option><option value="Salida a Linares">Salida a Linares</option><option value="La Cochina">La Cochina</option></select></label>${field('Detalles del domicilio (casa, color de puerta, piso, interior, etc.)','delivery_details','text','', 'maxlength="300" placeholder="Ej. Casa de dos pisos, portón negro, interior 2"')}<label class="field"><span>Agrega referencias del domicilio</span><textarea name="delivery_reference" maxlength="300" placeholder="Ej. Frente a la tienda, junto al parque..."></textarea></label>${field('Número para llamadas','contact_phone','tel',me.phone||'', 'required minlength="8" maxlength="30" autocomplete="tel" placeholder="Teléfono para llamadas"')}${field('Número de WhatsApp','whatsapp_phone','tel',me.phone||'', 'required minlength="8" maxlength="30" autocomplete="tel" placeholder="WhatsApp para coordinar la entrega"')}<p id="cartJornadaNotice" class="muted small-text">${cart.every(i=>products.find(p=>p.id===i.id)?.receiving)?'':'El negocio no está recibiendo pedidos. Puedes conservar tu carrito.'}</p><button class="pill primary" type="submit" ${cart.every(i=>products.find(p=>p.id===i.id)?.receiving)?'':'disabled'}>Crear pedido ↗</button></form>`:'<p>Tu carrito está vacío.</p>'}`);$$('[data-minus]').forEach(b=>b.onclick=()=>{let x=cart.find(i=>i.id===Number(b.dataset.minus));x.qty--;cart=cart.filter(i=>i.qty>0);cartModal()});$$('[data-plus]').forEach(b=>b.onclick=()=>{const x=cart.find(i=>i.id===Number(b.dataset.plus));if(x.qty<20)x.qty++;cartModal()});const mode=$('#deliveryMode');if(mode){const toggle=()=>{const home=mode.value==='home';const hasSaved=Boolean(me.home_address&&me.home_address.trim());const useSaved=home&&hasSaved;$('#savedAddress').classList.toggle('hidden',!useSaved);$('#newAddress').classList.toggle('hidden',useSaved);$('#newAddress input').disabled=useSaved;$('#newAddress input').required=!useSaved;$('#newAddress label span').textContent=home?'Domicilio de mi cuenta':'Nueva dirección de entrega';};mode.onchange=toggle;toggle();}$('#checkout')?.addEventListener('submit',handle(async e=>{e.preventDefault();const {address,notes,delivery_mode,delivery_details,delivery_reference,delivery_colony,contact_phone,whatsapp_phone}=formData(e.target);const effectiveMode=delivery_mode==='home'&&!String(me.home_address||'').trim()?'new':delivery_mode;const d=await send('/orders',{items:cart,address,notes,delivery_mode:effectiveMode,delivery_details,delivery_reference,delivery_colony,contact_phone,whatsapp_phone});cart=[];close();toast('Pedido creado. Selecciona el pago digital disponible para continuar.');await renderWorkspace();go('orders');}));}
function customerOrderProgress(o){
 if(me.role!=='customer')return '';
 const progressSteps=['paid','preparing','ready','shipping','doorstep','delivered'];
 const labels={paid:'Pago confirmado',preparing:'Preparando tu pedido',ready:'Listo para recoger',shipping:'En camino',doorstep:'Llegó a tu domicilio',delivered:'Pedido entregado'};
 const explanations={pending_payment:'Completa tu pago para que el negocio pueda comenzar a preparar tu pedido.',paid:'El pago fue confirmado. El negocio ya puede comenzar a preparar tu pedido.',preparing:'El negocio está preparando tus productos.',ready:'Tu pedido está listo y esperando que el repartidor lo recoja.',shipping:'El repartidor ya recogió tu pedido y va en camino.',doorstep:'¡Tu pedido está en tu domicilio! Confirma cuando lo recibas.',delivered:'¡Pedido entregado! Gracias por apoyar los negocios locales.'};
 const current=progressSteps.indexOf(o.status);
 const icons=['💳','👩‍🍳','📦','🛵','🏠','🎉'];
 return `<section class="customer-order-progress ${o.status==='delivered'?'is-delivered':''}">
  <div class="customer-progress-heading"><span class="customer-progress-icon">${icons[Math.max(0,current)]||'🛍️'}</span><div><small>SEGUIMIENTO DE TU PEDIDO</small><h3>${o.status==='pending_payment'?'Tu pedido está pendiente de pago':(labels[o.status]||statuses[o.status]||'Actualizando pedido')}</h3></div></div>
  <p>${explanations[o.status]||'Estamos actualizando el estado de tu pedido.'}</p>
  ${o.status==='pending_payment'?'<div class="customer-payment-pending">⏳ Esperando confirmación del pago</div>':`<div class="customer-progress-track">${progressSteps.map((s,i)=>`<div class="customer-progress-step ${current>=i?'completed':''} ${current===i?'current':''}"><span>${current>=i?'✓':icons[i]}</span><small>${labels[s]}</small></div>`).join('')}</div>`}
 </section>`;
}
function statusBar(o){const current=steps.indexOf(o.status);return `<div class="timeline">${steps.map((s,i)=>`<span class="${current>=i?'done':''}">${i+1}. ${statuses[s]}</span>`).join('')}</div>`}
function orderActions(o){if(me.role==='customer'){if(o.status==='pending_payment')return `${config?.mercadopagoEnabled
 ? `<button class="pill primary tiny" data-mp-pay="${o.id}">💳 Pagar con Mercado Pago${config.mercadopagoTest?' (PRUEBA)':''}</button> <button class="pill outline tiny" data-mp-check="${o.id}">Verificar pago</button>`
 : `<span class="muted small-text">Pago digital no disponible temporalmente. Mercado Pago debe configurarse en Railway.</span>`} <button class="pill red tiny" type="button" data-delete-order="${o.id}">🗑️ Eliminar pedido</button>`;if(o.status==='cancelled')return `<button class="pill red tiny" type="button" data-delete-order="${o.id}">🗑️ Eliminar pedido</button>`;if(o.status==='doorstep')return `<button class="pill primary tiny" data-delivered="${o.id}">Confirmar que recibí el pedido ✅</button>`;if(o.status==='delivered'&&o.driver_id&&!o.rated)return `<button class="pill outline tiny" data-rate="${o.id}">⭐ Calificar repartidor</button>`;return ''}if(me.role==='seller'&&o.status==='paid')return `<button class="pill primary tiny" data-prepare="${o.id}">Comenzar preparación 👩‍🍳</button>`;if(me.role==='seller'&&o.status==='preparing')return `<button class="pill primary tiny" data-ready="${o.id}">Pedido listo para recoger ✅</button>`;if(me.role==='driver'&&me.verification?.status==='approved'&&o.status==='ready'&&!o.driver_id)return `<button class="pill primary tiny" data-claim="${o.id}">Aceptar entrega 🛵</button>`;if(me.role==='driver'&&o.driver_id===me.id&&o.status==='shipping')return `<button class="pill primary tiny" data-doorstep="${o.id}">Marcar: En tu puerta 🚪</button>`;return ''}
function orderCard(o){return `<div class="panel order-group" data-order-card="${o.id}"><div class="panel-head"><div><h3>Pedido #${o.id}</h3><span class="muted small-text">${esc(o.created_at)} · ${esc(o.seller_name)}</span></div><span class="status ${esc(o.status)}">${esc(statuses[o.status]||o.status)}</span></div>${customerOrderProgress(o)}${me.role==='customer'?'':statusBar(o)}<div class="small-text">${o.items.map(i=>`${i.qty} × ${esc(i.name)} (${money(i.unit_price_cents)}) · preparación ${Number(i.preparation_minutes||20)} min`).join(' · ')}</div><p class="muted small-text">Subtotal de productos: ${money(o.subtotal_cents)}</p><p class="muted small-text">Envío: ${money(o.delivery_fee_cents||0)}</p><p><b>Total del pedido: ${money(o.subtotal_cents+(o.delivery_fee_cents||0))}</b></p>${me.role==='driver'&&!o.driver_id&&o.status==='ready'?`<section class="delivery-customer-card"><h4>🛵 Nueva entrega disponible</h4><p><b>Negocio:</b> ${esc(o.seller_name||'No disponible')}</p><p><b>📍 Dirección para recoger:</b> ${esc(o.seller_address||'El negocio aún no registró su dirección.')}</p>${o.seller_lat&&o.seller_lng?`<p><a class="pill outline tiny" href="https://www.google.com/maps/dir/?api=1&destination=${o.seller_lat},${o.seller_lng}" target="_blank" rel="noopener">Cómo llegar al negocio ↗</a></p>`:o.seller_address?`<p><a class="pill outline tiny" href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(o.seller_address+', Doctor Arroyo, Nuevo León')}" target="_blank" rel="noopener">Buscar negocio en Maps ↗</a></p>`:''}<p><b>Colonia de entrega:</b> ${esc(o.delivery_colony||'No proporcionada')}</p></section>`:''}${me.role==='driver'&&o.driver_id===me.id?`<section class="delivery-customer-card"><h4>📦 Recoger en el negocio</h4><p><b>Negocio:</b> ${esc(o.seller_name||'No disponible')}</p><p><b>Dirección:</b> ${esc(o.seller_address||'El negocio aún no registró su dirección.')}</p>${o.seller_lat&&o.seller_lng?`<p><a class="pill outline tiny" href="https://www.google.com/maps/dir/?api=1&destination=${o.seller_lat},${o.seller_lng}" target="_blank" rel="noopener">Cómo llegar al negocio ↗</a></p>`:o.seller_address?`<p><a class="pill outline tiny" href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(o.seller_address+', Doctor Arroyo, Nuevo León')}" target="_blank" rel="noopener">Buscar negocio en Maps ↗</a></p>`:''}</section><section class="delivery-customer-card"><h4>👤 Datos del cliente</h4><p><b>Nombre:</b> ${esc(o.customer_name||'No disponible')}</p><p><b>Llamadas:</b> ${o.contact_phone?`<a href="tel:${esc(o.contact_phone)}">${esc(o.contact_phone)}</a>`:'No proporcionado'}</p><p><b>WhatsApp:</b> ${o.whatsapp_phone?`<a href="https://wa.me/${String(o.whatsapp_phone).replace(/\D/g,'')}" target="_blank" rel="noopener">${esc(o.whatsapp_phone)}</a>`:'No proporcionado'}</p><p><b>Dirección de entrega:</b> ${esc(o.address||'No disponible')}</p>${o.delivery_details?`<p><b>Detalles:</b> ${esc(o.delivery_details)}</p>`:''}${o.delivery_reference?`<p><b>Referencias:</b> ${esc(o.delivery_reference)}</p>`:''}</section>`:''}<p class="muted small-text">📍 <b>Domicilio:</b> ${esc(o.address)} ${o.driver_name?' · 🛵 '+esc(o.driver_name):''}</p>${o.delivery_details?`<p class="muted small-text">🏠 <b>Detalles del domicilio:</b> ${esc(o.delivery_details)}</p>`:''}${o.delivery_reference?`<p class="muted small-text">🧭 <b>Referencia:</b> ${esc(o.delivery_reference)}</p>`:''}${o.contact_phone?`<p class="muted small-text">☎️ <b>Llamadas:</b> <a href="tel:${esc(o.contact_phone)}">${esc(o.contact_phone)}</a></p>`:''}${o.whatsapp_phone?`<p class="muted small-text">💬 <b>WhatsApp:</b> <a href="https://wa.me/${String(o.whatsapp_phone).replace(/\D/g,'')}" target="_blank" rel="noopener">${esc(o.whatsapp_phone)}</a></p>`:''}${o.notes?`<p class="muted small-text">Referencias del domicilio: ${esc(o.notes)}</p>`:''}${me.role==='customer'&&o.driver_id&&o.driver_verified?`<div class="driver-identity-card"><img class="driver-avatar" src="/api/driver/photo/${o.driver_id}" alt="Fotografía del repartidor"><div><b>Tu repartidor: ${esc(o.driver_name)}</b><br><small>Identidad revisada por Emprendemos</small><br>${o.driver_vehicle?`<small>🏍️ ${esc(o.driver_vehicle.brand)} ${esc(o.driver_vehicle.model)} · Color: ${esc(o.driver_vehicle.color)} · Placas: ${esc(o.driver_vehicle.plate)}</small><br>`:`<small>🏍️ Datos de motocicleta no disponibles</small><br>`}<button class="pill outline tiny" data-identity-report="${o.id}">No coincide con quien llegó</button></div></div>`:''}<div class="row-actions">${orderActions(o)}${me.role==='customer'&&o.driver_id?`<button class="pill outline tiny" data-report="${o.id}">Reportar problema</button>`:''}</div></div>`}
function bindOrders(){
 $$('[data-delete-order]').forEach(b=>b.onclick=handle(async()=>{
  if(!confirm('¿Eliminar definitivamente este pedido pendiente de pago o cancelado? Esta acción no se puede deshacer.'))return;
  await del(`/orders/${b.dataset.deleteOrder}`);
  toast('Pedido eliminado correctamente.');
  await renderWorkspace();
 }));
 $$('[data-mp-pay]').forEach(b=>b.onclick=handle(async()=>{
  if(!confirm(config?.mercadopagoTest?'Vas a entrar al entorno de PRUEBA de Mercado Pago. No utilices tarjetas reales. ¿Continuar?':'Vas a realizar un pago REAL con Mercado Pago. Se cobrará dinero de tu medio de pago. ¿Continuar?'))return;
  const result=await send(`/orders/${b.dataset.mpPay}/mercadopago`);
  if(result.paid){toast(config?.mercadopagoTest?'Pago de prueba confirmado.':'Pago confirmado por Mercado Pago.');await renderWorkspace();return;}
  if(!result.checkout_url)throw new Error('No se recibió el enlace de pago.');
  const u=new URL(result.checkout_url);
  if(u.protocol!=='https:'||!/(^|\.)mercadopago\.com(\.mx)?$/.test(u.hostname))throw new Error('Enlace de pago no válido.');
  window.location.assign(u.href);
 }));
 $$('[data-mp-check]').forEach(b=>b.onclick=handle(async()=>{
  const d=await api(`/orders/${b.dataset.mpCheck}/mercadopago-status`);
  toast(d.paid?'Pago verificado por Mercado Pago ✅':'Aún no está acreditado en Mercado Pago.');
  await renderWorkspace();
 }));
 $$('[data-identity-report]').forEach(b=>b.onclick=()=>identityReportModal(b.dataset.identityReport));const labels={pay:'/demo-pay',prepare:'/prepare',ready:'/ready',claim:'/claim',doorstep:'/doorstep',delivered:'/delivered'};for(const [k,suffix] of Object.entries(labels))$$(`[data-${k}]`).forEach(b=>b.onclick=handle(async()=>{if(k==='pay'&&!confirm('Esto simula un pago; no se cobrará dinero real. ¿Continuar?'))return;const d=await send(`/orders/${b.dataset[k]}${suffix}`);toast(d.note||'Pedido actualizado');await renderWorkspace()}));$$('[data-rate]').forEach(b=>b.onclick=()=>rateModal(b.dataset.rate));$$('[data-report]').forEach(b=>b.onclick=()=>reportModal(b.dataset.report));}
function identityReportModal(id){
 modal(`<span class="kicker">SEGURIDAD DEL CLIENTE</span><h2>Reportar diferencia de identidad</h2><p class="muted">Pedido #${esc(id)}. Describe qué sucedió. Tu reporte será revisado por operación; no suspende automáticamente al repartidor.</p><form id="identityReportForm"><label class="field"><span>Motivo</span><select name="category" required><option value="different">La persona no coincide con la fotografía</option><option value="substitute">Llegó otra persona en su lugar</option><option value="refused">Se negó a identificarse</option><option value="unsafe">Me sentí inseguro durante la entrega</option></select></label><label class="field"><span>Describe lo ocurrido (mínimo 10 caracteres)</span><textarea name="details" minlength="10" maxlength="500" required placeholder="Explica qué sucedió sin compartir datos sensibles."></textarea></label><div class="notice soft">El equipo de operación revisará el reporte antes de tomar decisiones.</div><button class="pill primary" type="submit">Enviar reporte a revisión</button></form>`);
 $('#identityReportForm').onsubmit=handle(async e=>{e.preventDefault();const d=formData(e.target);await send('/orders/'+id+'/identity-report',d);close();toast('Reporte enviado para revisión');});
}
function rateModal(id){modal(`<span class="kicker">TU OPINIÓN CUENTA</span><h2>Califica tu entrega ⭐</h2><form id="rateForm"><label class="field"><span>Calificación</span><select name="stars"><option value="5">⭐⭐⭐⭐⭐ Excelente</option><option value="4">⭐⭐⭐⭐ Muy bien</option><option value="3">⭐⭐⭐ Bien</option><option value="2">⭐⭐ Regular</option><option value="1">⭐ Mal</option></select></label><label class="field"><span>Comentario (opcional)</span><textarea name="comment"></textarea></label><button class="pill primary">Enviar calificación</button></form>`);$('#rateForm').onsubmit=handle(async e=>{e.preventDefault();await send(`/orders/${id}/rate`,{...formData(e.target),stars:Number(new FormData(e.target).get('stars'))});close();toast('Gracias por calificar');renderWorkspace()})}
function reportModal(id){modal(`<span class="kicker">AYÚDANOS A MEJORAR</span><h2>Reportar una entrega</h2><p class="muted">Los reportes serán revisados antes de aplicar restricciones. No se suspende automáticamente por una sola opinión.</p><form id="reportForm"><label class="field"><span>¿Qué ocurrió?</span><textarea name="reason" minlength="10" required></textarea></label><button class="pill primary">Enviar reporte</button></form>`);$('#reportForm').onsubmit=handle(async e=>{e.preventDefault();await send(`/orders/${id}/report`,formData(e.target));close();toast('Reporte recibido para revisión')})}
function vehiclePanel(){const v=me.vehicle||{};return `<div class="panel"><h3>🏍️ Datos de mi motocicleta</h3><p class="muted small-text">Estos datos se revisan con tu identidad. Si cambias una motocicleta ya registrada, se solicitará una nueva revisión.</p><form id="vehicleForm">${field('Marca','brand','text',v.brand||'','required maxlength="50"')}${field('Modelo','model','text',v.model||'','required maxlength="50"')}${field('Color','color','text',v.color||'','required maxlength="40"')}${field('Placa','plate','text',v.plate||'','required maxlength="16"')}<button class="pill primary" type="submit">Guardar datos de motocicleta</button></form></div>`;}
function bindVehicle(){const f=$('#vehicleForm');if(!f)return;f.onsubmit=handle(async e=>{e.preventDefault();await send('/driver/vehicle',formData(f));me=(await api('/me')).user;toast('Datos de motocicleta guardados');await renderWorkspace();});}
function identityPanel(){const v=me.verification;const status={pending:'En revisión',approved:'Verificado',changes_requested:'Solicitan corrección',rejected:'No aprobado'}[v?.status]||'Sin verificar';return vehiclePanel()+`<div class="panel identity-panel"><h3>🛡️ Verificación del repartidor</h3><p>Estado: <b>${status}</b></p><p class="muted small-text">El operador revisará tus imágenes antes de permitir entregas. Solo tu fotografía de rostro podrá mostrarse a clientes con pedidos asignados. Tu identificación permanece privada.</p>${v?.note?`<div class="notice">Observación: ${esc(v.note)}</div>`:''}${v?.has_photo?`<img class="driver-avatar" src="/api/driver/photo/${me.id}" alt="Mi foto de repartidor">`:''}${v?.status==='approved'?'<p class="notice soft">✅ Identidad revisada por el operador.</p>':`<form id="identityForm" class="identity-form"><label class="field"><span>Fotografía clara de tu rostro (JPG, PNG o WEBP)</span><input type="file" name="face" accept="image/jpeg,image/png,image/webp" required></label><label class="field"><span>Fotografía de identificación oficial (solo operadores)</span><input type="file" name="document" accept="image/jpeg,image/png,image/webp" required></label><label class="small-text"><input type="checkbox" required> Entiendo el tratamiento de mis imágenes descrito en el aviso de privacidad.</label><button class="pill primary" type="submit">Enviar fotos a revisión</button></form>`}<p class="muted small-text">No se realiza reconocimiento facial automatizado. La fotografía y la identificación deben protegerse según el aviso de privacidad.</p></div>`;}
function bindIdentity(){bindVehicle();const f=$('#identityForm');if(!f)return;f.onsubmit=handle(async e=>{e.preventDefault();const face=f.elements.face.files[0],doc=f.elements.document.files[0];if(!face||!doc||face.size>3*1024*1024||doc.size>3*1024*1024)throw new Error('Selecciona dos imágenes de máximo 3 MB cada una.');const fd=new FormData();fd.append('face',face);fd.append('document',doc);const res=await fetch('/api/driver/identity',{method:'POST',credentials:'same-origin',body:fd});const r=await res.json().catch(()=>({}));if(!res.ok)throw new Error(r.error||'No se pudieron enviar las fotos');me=(await api('/me')).user;toast('Solicitud enviada a revisión');await renderWorkspace();});}
function accessPanel(){const fee=me.role==='seller'?config.sellerFee:config.driverFee;return `<div class="panel"><span class="kicker">ACTIVACIÓN DE ACCESO</span><h2>¡Tu cuenta está creada! 🎉</h2><p>Antes de publicar productos o aceptar pedidos, debes activar tu acceso.</p><div class="notice">${fee===null?'Consulta con administración las condiciones de activación.':`Cuota de acceso: ${money(fee)}`}</div>${config.demo?'<button id="demoActivate" class="pill primary" style="margin-top:18px">Activar acceso</button>':''}</div>`}
function productEditor(p=null){
 const currentPrep=Number(p?.preparation_minutes)||20;
 modal(`<span class="kicker">TU MENÚ</span><h2>${p?'Editar':'Publicar'} producto 🍲</h2>
 <form id="productForm" novalidate>
  ${field('Nombre del platillo','name','text',p?.name||'','required maxlength="100"')}
  <label class="field"><span>Descripción</span><textarea name="description" maxlength="500">${esc(p?.description||'')}</textarea></label>
  <label class="field"><span>⏱️ Tiempo aproximado de preparación</span><div class="row"><input name="preparation_minutes" type="number" min="1" max="240" step="1" required value="${currentPrep}"><span class="muted">minutos</span></div><small class="muted">El cliente podrá ver este tiempo antes de pedir.</small></label>
  <div class="form-grid">
   ${field('¿Cuánto quieres recibir por unidad?','price','number',p?((p.price_cents-1500)/100).toFixed(2):'','required min="0.01" step="0.01"')}
   <div class="notice" style="grid-column:1/-1">💡 Emprendemos agrega automáticamente $15.00 por unidad vendida.</div>
   <label class="field"><span>Categoría</span><select name="category">${['Comida','Bebidas','Postres','Antojitos'].map(c=>`<option value="${c}" ${p?.category===c?'selected':''}>${c}</option>`).join('')}</select></label>
  </div>
  <label class="field"><span>📸 Foto del platillo (opcional)</span><input id="photoFile" name="photoFile" type="file" accept="image/jpeg,image/png,image/webp,image/gif"><small class="muted">Si no seleccionas otra foto, se conservará la actual. Máximo 5 MB.</small></label>
  <div id="photoPreview" class="photo-preview">${p?.photo_url?`<img src="${esc(p.photo_url)}" alt="Foto actual">`:''}</div>
  <details class="photo-url-details"><summary>Usar enlace HTTPS en su lugar (opcional)</summary>${field('URL de la foto','photo_url','url',p?.photo_url||'')}</details>
  <label class="field"><span>Disponibilidad</span><select name="available"><option value="1" ${p?.available!==0?'selected':''}>Disponible</option><option value="0" ${p?.available===0?'selected':''}>Agotado / oculto</option></select></label>
  <div id="productSaveStatus" class="small-text muted" role="status" aria-live="polite"></div>
  <button id="saveProductButton" class="pill primary" type="button">Guardar producto ↗</button>
 </form>`);
 const form=$('#productForm'),saveButton=$('#saveProductButton'),status=$('#productSaveStatus');
 $('#photoFile')?.addEventListener('change',e=>{
  const file=e.target.files?.[0],preview=$('#photoPreview');
  if(!file){preview.innerHTML=p?.photo_url?`<img src="${esc(p.photo_url)}" alt="Foto actual">`:'';return;}
  if(!file.type.startsWith('image/')){toast('Selecciona una imagen válida.');return;}
  const reader=new FileReader();reader.onload=()=>{preview.innerHTML='';const img=document.createElement('img');img.src=reader.result;img.alt='Vista previa del platillo';preview.append(img);};reader.readAsDataURL(file);
 });
 const save=async()=>{
  if(saveButton.disabled)return;
  const name=form.elements.name.value.trim(),priceValue=Number(form.elements.price.value),prep=Number(form.elements.preparation_minutes.value);
  if(name.length<2){status.textContent='Escribe un nombre de al menos 2 caracteres.';form.elements.name.focus();return;}
  if(!Number.isFinite(priceValue)||priceValue<=0){status.textContent='Escribe un precio válido.';form.elements.price.focus();return;}
  if(!Number.isInteger(prep)||prep<1||prep>240){status.textContent='El tiempo debe ser un número entero entre 1 y 240 minutos.';form.elements.preparation_minutes.focus();return;}
  saveButton.disabled=true;saveButton.textContent='Guardando…';status.textContent='Guardando los cambios…';
  try{
   const data=formData(form),chosen=form.querySelector('#photoFile')?.files?.[0];
   if(chosen){
    if(chosen.size>5*1024*1024)throw new Error('La foto supera 5 MB.');
    const fd=new FormData();fd.append('photo',chosen);
    const r=await fetch('/api/product-image',{method:'POST',credentials:'same-origin',body:fd});
    const result=await r.json().catch(()=>({}));
    if(!r.ok)throw new Error(result.error||`No se pudo subir la foto (HTTP ${r.status}).`);
    data.photo_url=result.url;
   }else if(p?.photo_url&&!data.photo_url)data.photo_url=p.photo_url;
   delete data.photoFile;
   data.price_cents=Math.round(priceValue*100)+1500;
   data.preparation_minutes=prep;
   data.available=data.available==='1';
   delete data.price;
   const result=p?await patch('/products/'+p.id,data):await send('/products',data);
   if(p&&result?.ok!==true)throw new Error('El servidor no confirmó la actualización del producto.');if(!p&&!result?.id)throw new Error('El servidor no confirmó la publicación del producto.');
   close();toast(p?'Producto actualizado correctamente':'Producto publicado correctamente');
   await loadProducts();await renderWorkspace();
  }catch(err){
   status.textContent=err?.message||'No se pudo guardar el producto.';
   toast(status.textContent);
   saveButton.disabled=false;saveButton.textContent='Guardar producto ↗';
  }
 };
 saveButton.addEventListener('click',save);
 form.addEventListener('submit',e=>{e.preventDefault();save();});
}
function personalFinancePanel(data){
 const f=data.finance;
 const paymentNotice=me?.role==='seller'
  ? `<div class="payment-notice payment-notice-seller"><strong>¡TUS GANANCIAS SON IMPORTANTES!</strong><p>Tus ventas y comisiones se registran automáticamente. El administrador genera tu corte individual y registra tu liquidación. Aquí puedes consultar tus saldos, cortes y comprobantes.</p></div>`
  : `<div class="payment-notice payment-notice-driver"><strong>¡CADA ENTREGA CUENTA!</strong><p>Por cada entrega completada se registran ${money(config?.deliveryPay??2500)}. El administrador genera tu corte individual y registra tu pago. Aquí puedes consultar tus ganancias, cortes y comprobantes.</p></div>`;
 const history=(data.history||[]).map(h=>{
  const status=h.status==='settled'?'Pagado':h.status==='in_cut'?'En corte':'Disponible';
  const proof=h.has_proof&&h.cut_item_id?`<a class="pill outline tiny" href="/api/finance/proof/${Number(h.cut_item_id)}" target="_blank" rel="noopener">Ver comprobante</a>`:'';
  const paid=h.payment_status==='paid'&&h.paid_at?`<div class="muted small-text">Pagado el ${esc(h.paid_at)}</div>`:'';
  return `<div class="list-row"><div><b>Pedido #${esc(h.order_id)}</b><div class="muted small-text">${h.entry_type==='seller_earning'?'Venta neta':'Pago de entrega'} · ${esc(h.created_at)} · ${status}</div>${paid}${h.payment_status==='paid'&&!h.has_proof?'<div class="muted small-text">El administrador registró el pago; el comprobante aún no está disponible.</div>':''}</div><div class="row-actions"><b>${money(h.amount_cents)}</b>${proof}</div></div>`;
 }).join('');
 return `${paymentNotice}<div class="panel"><h3>💰 Mis ganancias</h3><p class="muted small-text">Consulta tus ganancias, pagos pendientes y comprobantes adjuntados por administración.</p><div class="grid stats-grid"><div><span class="muted small-text">Disponible</span><h3>${money(f.available_cents)}</h3></div><div><span class="muted small-text">En corte</span><h3>${money(f.in_cut_cents)}</h3></div><div><span class="muted small-text">Liquidado</span><h3>${money(f.settled_cents)}</h3></div></div><h4>Mis pagos y comprobantes</h4><div class="list">${history||'<p class="muted">Aún no hay ganancias registradas.</p>'}</div></div>`;
}
function payoutDetailsPanel(data){
 const d=data?.details;
 const masked=d?.account_number?`${'•'.repeat(Math.max(0,d.account_number.length-4))}${d.account_number.slice(-4)}`:'Sin registrar';
 return `<div class="panel payout-details-panel"><div class="panel-head"><div><h3>🏦 Datos para recibir mis pagos</h3><p class="muted small-text">Registra la cuenta donde Emprendemos podrá transferirte tus cortes y ganancias.</p></div><button id="editPayoutDetails" class="pill outline tiny">${d?'Editar datos':'Registrar cuenta'}</button></div>${d?`<div class="small-text"><b>${esc(d.bank)}</b> · ${d.method==='clabe'?'CLABE interbancaria':'Cuenta bancaria'}<br>Titular: ${esc(d.account_holder)}<br>Número: ${esc(masked)}</div><div class="muted small-text">Actualizado: ${esc(d.updated_at||'')}</div>`:'<p class="muted small-text">Aún no has registrado un medio de pago. Es necesario para que administración pueda realizar tus liquidaciones.</p>'}</div>`;
}
function payoutDetailsModal(data){
 const d=data?.details||{};
 modal(`<h2>🏦 Datos para recibir mis pagos</h2><p class="muted small-text">Usaremos estos datos únicamente para identificar la cuenta donde se realizarán tus cortes. Verifica que estén correctos.</p><form id="payoutDetailsForm">
 ${field('Banco','bank','text',d.bank||'','required maxlength="60" placeholder="Ej. BBVA, Banorte, Santander, Nu"')}
 <label class="field"><span>Tipo de dato bancario</span><select name="method" id="payoutMethod"><option value="clabe" ${d.method==='clabe'?'selected':''}>CLABE interbancaria (18 dígitos)</option><option value="account" ${d.method==='account'?'selected':''}>Número de cuenta (6 a 20 dígitos)</option></select></label>
 ${field('Número de cuenta o CLABE','account_number','text',d.account_number||'','required inputmode="numeric" autocomplete="off" maxlength="20"')}
 ${field('Confirma el número de cuenta o CLABE','account_confirmation','text',d.account_number||'','required inputmode="numeric" autocomplete="off" maxlength="20"')}
 ${field('Nombre completo del titular','account_holder','text',d.account_holder||'','required maxlength="100" autocomplete="name"')}
 <p class="muted small-text">No ingreses NIP, contraseña bancaria, CVV ni códigos de seguridad. Emprendemos nunca te los solicitará.</p>
 <button class="pill primary" type="submit">Guardar datos bancarios</button></form>`);
 $('#payoutDetailsForm').onsubmit=handle(async e=>{e.preventDefault();const values=formData(e.target);if(values.account_number.replace(/\D/g,'')!==values.account_confirmation.replace(/\D/g,''))throw new Error('La confirmación no coincide.');const result=await patch('/payout-details',values);close();toast('Datos para recibir pagos guardados');await renderWorkspace();});
}
function sellerPanel(){return `<div class="panel"><div class="panel-head"><div><h3>🏡 ${esc(me.business_name)}</h3><p class="muted">${esc(me.business_address)} · 🕘 ${esc(me.hours||'Horario por confirmar')}</p></div><button id="editProfile" class="pill outline tiny">Editar negocio</button></div></div><div class="panel"><div class="panel-head"><h3>🍽️ Mis productos (${sellerProducts.length})</h3><button id="addProduct" class="pill primary tiny">+ Añadir platillo</button></div><div class="list">${sellerProducts.length?sellerProducts.map(p=>`<div class="list-row"><div><h4>${esc(p.name)} ${p.available?'':'(oculto)'}</h4><span class="muted">${money(p.price_cents)} · ${esc(p.category)}</span></div><div class="row-actions"><button class="pill outline tiny" data-edit-product="${p.id}">Editar</button><button class="pill red tiny" data-delete-product="${p.id}">Eliminar</button></div></div>`).join(''):'<p class="muted">Publica tu primer platillo para aparecer en el catálogo.</p>'}</div></div>`}
function driverPanel(stats){return `<div class="stat-grid"><div class="stat"><span>⭐ Calificación promedio</span><strong>${stats?.average||'—'}</strong><small>${stats?.count||0} opiniones</small></div><div class="stat"><span>📦 Entregas</span><strong>${stats?.deliveries||0}</strong></div><div class="stat"><span>💵 Liquidado</span><strong>${money(stats?.paid_cents||0)}</strong></div></div><div class="panel" style="margin-top:14px"><h3>🛵 Mi actividad</h3><p>Pago por entrega completada: <b>${money(config.deliveryPay??2500)}</b>.</p><div class="notice soft">Cada entrega confirmada registra esta ganancia en tu saldo. La liquidación se realiza desde administración.</div>${stats?.review_recommended?'<p class="bad">Tu cuenta requiere revisión por reportes confirmados o bajas calificaciones reiteradas. La decisión final será humana.</p>':''}</div>`}
function driverReviewsPanel(reviews){
 return `<div class="panel" style="margin-top:14px"><h3>⭐ Mis calificaciones y opiniones</h3><p class="muted small-text">Aquí aparecen las últimas 50 opiniones recibidas por tus entregas. No se muestran datos personales de los clientes.</p>${reviews.length?`<div class="list">${reviews.map(r=>`<div class="list-row"><div><b>Pedido #${esc(r.order_id)}</b> · <span aria-label="${r.stars} de 5 estrellas">${'⭐'.repeat(Math.min(5,Math.max(0,Number(r.stars)||0)))}</span><div class="muted small-text">${esc(r.created_at)}</div><p>${r.comment?esc(r.comment):'<span class="muted">Sin comentario escrito.</span>'}</p></div></div>`).join('')}</div>`:'<p class="muted">Todavía no has recibido calificaciones de clientes.</p>'}</div>`;
}
function customerProfileModal(){modal(`<h2>Mis datos de contacto</h2><form id="customerProfileForm">${field('Teléfono','phone','tel',me.phone,'required minlength="8" maxlength="30"')}${field('Domicilio completo','home_address','text',me.home_address,'required minlength="8" maxlength="250"')}<button class="pill primary" type="submit">Guardar datos</button></form>`);$('#customerProfileForm').onsubmit=handle(async e=>{e.preventDefault();const d=await patch('/customer-profile',formData(e.target));me=d.user;close();toast('Datos guardados');await renderWorkspace();});}
function profileModal(){modal(`<span class="kicker">DATOS DEL NEGOCIO</span><h2>Editar mi local 🏡</h2><form id="profileForm">${field('Nombre del negocio','business_name','text',me.business_name,'required')}${field('Dirección','business_address','text',me.business_address,'required')}<div class="field"><span>📍 Ubicación aproximada del negocio</span><p class="muted small-text">Arrastra el marcador o toca el mapa para corregir el punto de recogida.</p><div id="businessMap" class="business-map"></div><input type="hidden" name="business_lat" id="business_lat" value="${Number(me.business_lat)||23.6725}"><input type="hidden" name="business_lng" id="business_lng" value="${Number(me.business_lng)||-100.1815}"><small id="businessMapCoords" class="muted">Ubicación del negocio</small></div>${field('Teléfono','phone','tel',me.phone||'')}${field('Horario de apertura','hours','text',me.hours||'')}<button class="pill primary">Guardar cambios</button></form>`);initBusinessPicker();$('#profileForm').onsubmit=handle(async e=>{e.preventDefault();await patch('/profile',formData(e.target));me=(await api('/me')).user;close();renderWorkspace();toast('Datos actualizados')})}

function supportPane(){
 const phone=String(config?.supportPhone||'').replace(/\D/g,'');
 const message=encodeURIComponent('Hola, necesito ayuda con Emprendemos.');
 return `<section class="support-contact-panel" aria-label="Soporte de Emprendemos">
  <div class="support-contact-copy"><b>¿Algún problema?</b><span>Contacta a soporte</span></div>
  ${phone?`<a class="support-contact-button" href="https://wa.me/${phone}?text=${message}" target="_blank" rel="noopener noreferrer" aria-label="Contactar a soporte por WhatsApp">◉ Contactar por WhatsApp</a>`:`<span class="support-contact-unavailable">Soporte aún no configurado</span>`}
 </section>`;
}

function registrationAuthorizationPanel(rows){
 const status=a=>a.consumed_at?'Utilizada':a.revoked_at?'Revocada':'Disponible';
 return `<div class="panel"><h3>🔑 Autorizaciones de registro</h3><p class="muted small-text">Solo los correos autorizados podrán completar el alta como vendedor o repartidor. Cada permiso se utiliza una sola vez.</p>
 <form id="registrationAuthorizationForm" class="form-grid">
  <label class="field"><span>Correo electrónico</span><input name="email" type="email" maxlength="160" required placeholder="correo@ejemplo.com"></label>
  <label class="field"><span>Tipo de cuenta</span><select name="role"><option value="seller">Vendedor</option><option value="driver">Repartidor</option></select></label>
  <button class="pill primary" type="submit">Autorizar correo</button>
 </form>
 <div class="list">${rows.length?rows.map(a=>`<div class="list-row"><div><b>${esc(a.email)}</b><div class="muted small-text">${a.role==='seller'?'Vendedor':'Repartidor'} · ${status(a)}${a.registered_name?' · '+esc(a.registered_name):''}</div></div><div class="row-actions">${!a.consumed_at&&!a.revoked_at?`<button class="pill red tiny" data-revoke-auth="${a.id}">Revocar</button>`:''}</div></div>`).join(''):'<p class="muted">Todavía no hay correos autorizados.</p>'}</div></div>`;
}
function adminOrdersPanel(orders){
 const labels={pending_payment:'Pendiente de pago',paid:'Pagado',preparing:'En preparación',ready:'Listo para recoger',shipping:'En camino',doorstep:'En tu puerta',delivered:'Entregado',cancelled:'Cancelado'};
 const groups=new Map();
 for(const o of orders){
  const key=String(o.customer_id||o.customer_name||'cliente');
  if(!groups.has(key))groups.set(key,{name:o.customer_name||'Cliente',orders:[]});
  groups.get(key).orders.push(o);
 }
 const renderOrder=o=>`<details class="admin-order-detail"><summary><span><b>Pedido #${o.id}</b><small class="muted">${esc(o.seller_name||'')} · ${labels[o.status]||esc(o.status)}</small></span><b>${money((o.subtotal_cents||0)+(o.delivery_fee_cents||0))}</b></summary><div class="admin-order-expanded"><div class="small-text muted">${esc(o.created_at||'')}</div><div class="small-text">${(o.items||[]).map(i=>`${i.qty} × ${esc(i.name)}`).join(' · ')}</div><div class="row-actions"><button class="pill outline tiny" data-admin-status="${o.id}">Modificar estado</button>${o.status==='pending_payment'?`<button class="pill primary tiny" data-admin-paid="${o.id}">Marcar pagado</button>`:''}${['pending_payment','cancelled'].includes(o.status)?`<button class="pill red tiny" type="button" data-admin-delete-order="${o.id}">🗑️ Eliminar pedido</button>`:''}</div></div></details>`;
 const grouped=[...groups.values()].sort((a,b)=>a.name.localeCompare(b.name,'es'));
 const pending=orders.filter(o=>o.status==='pending_payment').length;
 return `<div class="panel"><h3>📦 Pedidos por cliente (${groups.size} clientes · ${orders.length} pedidos)</h3><p class="muted small-text">${pending} pedidos pendientes de pago. Abre cada cliente para consultar y administrar sus pedidos.</p><div class="list">${grouped.map(g=>`<details class="admin-section-dropdown"><summary><b>👤 ${esc(g.name)} (${g.orders.length} pedidos)</b><span class="muted small-text">${g.orders.filter(o=>o.status==='pending_payment').length} pendientes</span></summary><div class="admin-order-expanded">${g.orders.map(renderOrder).join('')}</div></details>`).join('')||'<p class="muted">Todavía no hay pedidos.</p>'}</div></div>`;
}
function operatorPanel(data,finance){
 const admin_support_panel = `<div class="panel support-admin-panel"><h3>💬 Configuración de soporte por WhatsApp</h3><p class="muted small-text">Este número se utilizará en los paneles de clientes, vendedores y repartidores. Incluye el código de país, sin espacios.</p><form id="supportWhatsappForm" class="support-admin-form"><label class="field"><span>Número de WhatsApp de soporte</span><input name="phone" type="tel" inputmode="tel" autocomplete="tel" maxlength="24" placeholder="Ej. 521XXXXXXXXXX" value="${esc(config?.supportPhone||'')}"></label><button class="pill primary" type="submit">Guardar número de soporte</button></form></div>`;
 const business=data.accounts.filter(a=>a.role!=='customer');
 const customers=data.accounts.filter(a=>a.role==='customer');
 const cutCards=(finance.cuts||[]).map(c=>{
  const items=(finance.cutItems||[]).filter(i=>i.cut_id===c.id);
  const grouped=new Map();for(const i of items){if(!grouped.has(i.user_id))grouped.set(i.user_id,{...i,total:0,pending:0});const g=grouped.get(i.user_id);g.total+=i.amount_cents;if(i.status==='pending')g.pending+=i.amount_cents;}
  return `<div class="panel"><div class="panel-head"><div><b>Corte #${c.id}</b><div class="muted small-text">${esc(c.created_at)} · ${esc(c.status)} · ${c.items_count} movimientos</div></div><b>${money(c.total_cents)}</b></div>${[...grouped.values()].map(g=>`<div class="list-row"><div><b>${esc(g.name)}</b><div class="muted small-text">${g.role==='seller'?'Vendedor':'Repartidor'} · Pendiente ${money(g.pending)} · Total ${money(g.total)}${g.payout_details?`<br>Banco: ${esc(g.payout_details.bank)} · ${g.payout_details.method==='clabe'?'CLABE':'Cuenta'}: ${esc(g.payout_details.account_number)}<br>Titular: ${esc(g.payout_details.account_holder)}`:'<br><span class=\"bad\">Sin datos bancarios registrados</span>'}</div></div>${g.pending>0?`<button class="pill primary tiny" data-cut-pay data-cut-id="${c.id}" data-user-id="${g.user_id}">Registrar pago y comprobante</button>`:`<span class="status delivered">Liquidado</span>`} ${items.filter(i=>i.user_id===g.user_id&&i.has_proof).map(i=>`<a class="small-text" href="/api/finance/proof/${i.id}" target="_blank" rel="noopener">Ver comprobante</a>`).join(' ')}</div>`).join('')||'<p class="muted">Sin movimientos en este corte.</p>'}</div>`;
 }).join('');
 return `${admin_support_panel}${adminOrdersPanel(data.orders||[])}<div class="panel"><h3>🔐 Vendedores y repartidores</h3><div class="list">${business.map(a=>`<div class="list-row"><div><b>${esc(a.name)}</b> · ${a.role==='seller'?'Vendedor':'Repartidor'}<div class="muted">${esc(a.email)} · ${esc(a.phone||'Sin teléfono')} · ${esc(a.access_status)}</div></div><div class="row-actions">${a.role==='seller'?`<button class="pill outline tiny" data-edit-seller="${a.id}">Editar cuenta</button>`:''}<button class="pill outline tiny" data-access="${a.id}" data-newstatus="active">Activar</button><button class="pill red tiny" data-access="${a.id}" data-newstatus="suspended">Suspender</button></div></div>`).join('')||'<p class="muted">Sin cuentas.</p>'}</div></div>
 <div class="panel"><h3>👥 Administración de clientes</h3><p class="muted small-text">Consulta cuentas de clientes y registra el motivo de cada suspensión o reactivación.</p><div class="list">${customers.map(a=>`<div class="list-row"><div><b>${esc(a.name)}</b><div class="muted small-text">${esc(a.email)} · ${esc(a.phone||'Sin teléfono')} · ${esc(a.access_status)}</div><div class="muted small-text">Domicilio: ${esc(a.home_address||'Sin domicilio')}</div><div class="muted small-text">Registro: ${esc(a.created_at||'')}</div></div><div class="row-actions">${a.access_status==='suspended'?`<button class="pill primary tiny" data-customer-access="${a.id}" data-status="active">Reactivar</button>`:`<button class="pill red tiny" data-customer-access="${a.id}" data-status="suspended">Suspender</button>`}<button class="pill red tiny" data-delete-customer="${a.id}">Eliminar cuenta</button></div></div>`).join('')||'<p class="muted">Sin clientes registrados.</p>'}</div></div>
 <div class="panel"><h3>🛡️ Verificación de repartidores</h3><div class="list">${data.accounts.filter(a=>a.role==='driver').map(a=>`<div class="list-row"><div><b>${esc(a.name)}</b><div class="muted">${esc(a.verification?.status||'Sin documentos')} · ${esc(a.phone||'Sin teléfono')}</div><div class="muted small-text">🏍️ ${a.vehicle?`${esc(a.vehicle.brand)} ${esc(a.vehicle.model)} · ${esc(a.vehicle.color)} · placa ${esc(a.vehicle.plate)}`:'Motocicleta sin registrar'}</div>${a.verification?.has_photo?`<img class="driver-avatar" src="/api/driver/photo/${a.id}" alt="Fotografía de ${esc(a.name)}">`:''}${a.verification?.has_document?`<div><a href="/api/operator/driver-document/${a.id}" target="_blank" rel="noopener">Revisar identificación (privada)</a></div>`:''}</div><div class="row-actions"><button class="pill outline tiny" data-edit-driver="${a.id}">Editar datos</button><button class="pill red tiny" data-delete-driver="${a.id}">Eliminar y liberar correo</button></div>${a.verification?.has_photo&&a.verification?.has_document?`<div class="row-actions"><button class="pill primary tiny" data-review="${a.id}" data-verdict="approved">Aprobar</button><button class="pill outline tiny" data-review="${a.id}" data-verdict="changes_requested">Pedir corrección</button><button class="pill red tiny" data-review="${a.id}" data-verdict="rejected">Rechazar</button></div>`:''}</div>`).join('')||'<p>Sin repartidores</p>'}</div></div>
 <div class="panel"><h3>⚖️ Reportes a revisar</h3><div class="list">${data.incidents.map(i=>`<div class="list-row"><div><b>Pedido #${i.order_id} · ${esc(i.driver_name)}</b><div class="muted">${esc(i.reason)} · ${esc(i.status)}</div></div>${i.status==='pending_review'?`<div class="row-actions"><button class="pill outline tiny" data-incident="${i.id}" data-resolution="dismissed">Descartar</button><button class="pill red tiny" data-incident="${i.id}" data-resolution="confirmed">Confirmar</button></div>`:''}</div>`).join('')||'Sin reportes'}</div></div>
 <div class="panel"><h3>💰 Centro financiero</h3><p class="muted small-text">Comisión fija: <b>$15.00 por unidad vendida</b>. Sin efectivo. Los cortes se generan cuando el administrador lo decida.</p><div class="grid stats-grid"><div><span class="muted small-text">Comisiones registradas</span><h3>${money(finance.totals.commissions_cents)}</h3></div><div><span class="muted small-text">Por liquidar</span><h3>${money(finance.totals.payable_cents)}</h3></div></div><p class="muted small-text">Genera cada corte por separado. Los demás vendedores y repartidores no se verán afectados.</p><div class="list">${finance.balances.map(b=>`<div class="list-row"><div><b>${esc(b.name)}</b><div class="muted small-text">${b.role==='seller'?'Vendedor':'Repartidor'} · ${esc(b.email)}</div><div class="muted small-text">Disponible ${money(b.available_cents)}<br>En corte ${money(b.in_cut_cents)}<br>Liquidado ${money(b.settled_cents)}<br>${b.payout_details?`Banco: ${esc(b.payout_details.bank)} · ${b.payout_details.method==='clabe'?'CLABE':'Cuenta'}: ${esc(b.payout_details.account_number)}<br>Titular: ${esc(b.payout_details.account_holder)}`:'<span class="bad">Sin datos bancarios registrados</span>'}</div></div><div class="row-actions">${b.available_cents>0?`<button class="pill primary tiny" data-create-user-cut="${b.id}" data-user-name="${esc(b.name)}">Generar corte individual</button>`:`<span class="muted small-text">Sin saldo disponible</span>`}</div></div>`).join('')||'<p class="muted">Todavía no hay ganancias registradas.</p>'}</div></div>
 <div class="panel"><h3>🧾 Ganancias por usuario</h3><p class="muted small-text">Abre cada vendedor, repartidor o Emprendemos para consultar sus ganancias por pedido.</p><div class="list">${(()=>{
 const groups=new Map();
 for(const m of (finance.movements||[])){
  const role=m.entry_type||'commission';
  const key=String(m.beneficiary_id||m.beneficiary_name||'Emprendemos')+'|'+role;
  if(!groups.has(key))groups.set(key,{name:m.beneficiary_name||'Emprendemos',role,items:[],total:0});
  const g=groups.get(key);g.items.push(m);g.total+=Number(m.amount_cents||0);
 }
 return [...groups.values()].map(g=>`<details class="admin-section-dropdown"><summary><b>${g.role==='seller_earning'?'🏪':g.role==='driver_earning'?'🛵':'🏢'} ${esc(g.name)}</b><span class="muted small-text">${g.items.length} movimientos · ${money(g.total)}</span></summary><div class="admin-order-expanded">${g.items.map(m=>`<details class="admin-order-detail"><summary><span><b>Pedido #${esc(m.order_id||'—')}</b><small class="muted">${m.role==='seller_earning'?'Ganancia del vendedor':m.role==='driver_earning'?'Pago del repartidor':'Comisión de Emprendemos'}</small></span><b>${money(m.amount_cents)}</b></summary><div class="admin-order-expanded"><div class="small-text">${esc(m.items_summary||'Sin detalle')}</div><div class="muted small-text">${esc(m.created_at||'')}${m.seller_name?' · Vendedor: '+esc(m.seller_name):''}${m.driver_name?' · Repartidor: '+esc(m.driver_name):''}</div><span class="muted small-text">${esc(m.status||'')}</span></div></details>`).join('')}</div></details>`).join('')||'<p class="muted">Todavía no hay movimientos por venta.</p>';
})()}</div></div>
 <div class="panel"><h3>🧾 Historial de cortes</h3>${cutCards||'<p class="muted">Todavía no se han generado cortes.</p>'}</div>
 <div class="panel"><h3>💵 Pagos a repartidores</h3><p>Pago por entrega configurado: $25.00 MXN. Las ganancias se registran al confirmar la entrega. El registro de entrega no constituye una transferencia realizada.</p></div>`;
}

// Alertas acumulables de pedidos nuevos para vendedores y repartidores.
const pendingOrderAlerts = new Map();
const attendedOrderAlerts = new Set();
let orderAlertPollBusy = false;
function orderAlertEligible(o){
 if(!me)return false;
 if(me.role==='seller')return o.status==='paid';
 if(me.role==='driver')return o.status==='ready'&&!o.driver_id;
 return false;
}
function renderOrderAlerts(){
 const old=document.getElementById('orderAlertOverlay');
 if(old)old.remove();
 if(!pendingOrderAlerts.size)return;
 const items=[...pendingOrderAlerts.values()].sort((a,b)=>Number(a.id)-Number(b.id));
 const overlay=document.createElement('div');
 overlay.id='orderAlertOverlay';
 overlay.className='order-alert-overlay';
 overlay.innerHTML=`<section class="order-alert-window" role="dialog" aria-modal="true" aria-labelledby="orderAlertTitle">
  <div class="order-alert-head"><div><span class="order-alert-kicker">EMPRENDEMOS · PEDIDOS</span><h2 id="orderAlertTitle">Tienes pedidos por atender</h2><p>${items.length} ${items.length===1?'pedido pendiente':'pedidos pendientes'}</p></div><span class="order-alert-count">${items.length}</span></div>
  <div class="order-alert-list">${items.map(o=>`<article class="order-alert-item"><div><b>Pedido #${esc(o.id)}</b><p>${esc(o.customer_name||'Nuevo pedido')} · ${o.status==='paid'?'Esperando que el negocio lo prepare':'Pedido listo para recoger · Disponible para reparto'}</p></div><button class="pill primary" data-attend-order="${Number(o.id)}">Atender pedido</button></article>`).join('')}</div>
  <div class="order-alert-foot"><span>La alerta se quitará al abrir cada pedido para atenderlo.</span><button class="pill outline" id="closeOrderAlerts">Ver después</button></div>
 </section>`;
 document.body.append(overlay);
 overlay.querySelectorAll('[data-attend-order]').forEach(btn=>btn.addEventListener('click',()=>{
  const id=Number(btn.dataset.attendOrder);
  pendingOrderAlerts.delete(id);attendedOrderAlerts.add(id);
  overlay.remove();
  workspaceTab='orders';
  renderWorkspace().then(()=>{
   const tab=document.querySelector('[data-tab="orders"]');tab?.click();
   const card=[...document.querySelectorAll('[data-order-card]')].find(x=>Number(x.dataset.orderCard)===id);
   card?.scrollIntoView({behavior:'smooth',block:'center'});
   renderOrderAlerts();
  });
 }));
 overlay.querySelector('#closeOrderAlerts')?.addEventListener('click',()=>overlay.remove());
}
async function pollOrderAlerts(){
 if(orderAlertPollBusy||!me||!['seller','driver'].includes(me.role))return;
 orderAlertPollBusy=true;const account=me.id,revision=jornadaRevision;
 try{
  const data=await api('/orders');
  if(me?.id!==account||jornadaMutating||revision!==jornadaRevision)return;
  if(me.role==='driver'&&$('#ordersPane')&&!$('#ordersPane').contains(document.activeElement)&&JSON.stringify(orders)!==JSON.stringify(data.orders)){
   orders=data.orders||[];$('#ordersPane').innerHTML=orders.length?orders.map(orderCard).join(''):'<div class="empty">No hay entregas disponibles o asignadas.</div>';bindOrders();
  }
  const currentIds=new Set((data.orders||[]).map(o=>Number(o.id)));
  for(const id of pendingOrderAlerts.keys())if(!currentIds.has(id))pendingOrderAlerts.delete(id);
  for(const o of data.orders||[]){
   const id=Number(o.id);
   if(orderAlertEligible(o)&&!attendedOrderAlerts.has(id))pendingOrderAlerts.set(id,o);
   else if(!orderAlertEligible(o))pendingOrderAlerts.delete(id);
  }
  renderOrderAlerts();
 }catch(e){console.warn('No se pudieron actualizar las alertas de pedidos',e);}
 finally{orderAlertPollBusy=false;}
}
setInterval(pollOrderAlerts,5000);
// Seguimiento superpuesto para clientes: avisa cuando cambia el estado de un pedido propio.
const customerKnownOrderStates=new Map();
let customerOrderOverlayBusy=false;
function showCustomerOrderUpdate(order,previousStatus){
 const labels={pending_payment:'Pendiente de pago',paid:'Pago confirmado',preparing:'En preparación',ready:'Listo para recoger',shipping:'En camino',doorstep:'El repartidor está llegando',delivered:'Pedido entregado',cancelled:'Pedido cancelado'};
 const messages={paid:'Tu pago fue confirmado. El negocio ya puede comenzar a preparar tu pedido.',preparing:'El negocio está preparando tu pedido.',ready:'Tu pedido está listo y puede pasar a reparto.',shipping:'¡Tu pedido está en camino!',doorstep:'¡El repartidor está llegando a tu domicilio!',delivered:'Tu pedido fue entregado. ¡Gracias por comprar en Emprendemos!',cancelled:'Tu pedido fue cancelado. Si necesitas ayuda, contacta al administrador.'};
 const old=document.getElementById('customerOrderUpdateOverlay');if(old)old.remove();
 const overlay=document.createElement('div');overlay.id='customerOrderUpdateOverlay';overlay.className='order-alert-overlay';
 overlay.innerHTML=`<section class="order-alert-window customer-order-update" role="dialog" aria-modal="true" aria-labelledby="customerOrderUpdateTitle"><div class="order-alert-head"><div><span class="order-alert-kicker">EMPRENDEMOS · ACTUALIZACIÓN</span><h2 id="customerOrderUpdateTitle">¡Tu pedido tiene novedades!</h2><p>Pedido #${Number(order.id)}</p></div><span class="order-alert-count">✓</span></div><div class="order-alert-list"><article class="order-alert-item"><div><b>${esc(labels[order.status]||order.status)}</b><p>${esc(messages[order.status]||'El estado de tu pedido fue actualizado.')}</p><small class="muted">Estado anterior: ${esc(labels[previousStatus]||previousStatus||'Registrado')}</small></div></article></div><button class="pill primary" id="closeCustomerOrderUpdate">Entendido</button></section>`;
 document.body.append(overlay);overlay.querySelector('#closeCustomerOrderUpdate')?.addEventListener('click',()=>overlay.remove());
}
let customerReceiptBusy=false;
function showMandatoryReceiptOverlay(order){
 if(me?.role!=='customer'||order.status!=='doorstep'||document.getElementById('mandatoryReceiptOverlay'))return;
 const overlay=document.createElement('div');
 overlay.id='mandatoryReceiptOverlay';
 overlay.className='order-alert-overlay';
 overlay.style.cssText='position:fixed;inset:0;z-index:100000;background:rgba(15,23,42,.78);display:flex;align-items:center;justify-content:center;padding:18px;backdrop-filter:blur(5px)';
 overlay.innerHTML=`<section class="order-alert-window" role="dialog" aria-modal="true" aria-labelledby="receiptTitle" style="width:min(520px,100%);max-height:90vh;overflow:auto;text-align:center;padding:28px;border-radius:22px;background:#fff"><div style="font-size:54px;margin-bottom:8px">🛵</div><span class="order-alert-kicker">EMPRENDEMOS · CONFIRMACIÓN DE ENTREGA</span><h2 id="receiptTitle" style="margin:12px 0">¡Tu pedido está en tu puerta!</h2><p>El repartidor indicó que llegó con tu pedido <b>#${Number(order.id)}</b>.</p><p>Para finalizar la compra, confirma cuando tengas físicamente tu pedido.</p><div id="receiptConfirmError" class="small-text" role="alert" style="color:#b91c1c;margin:12px 0"></div><button id="confirmReceivedButton" class="pill primary" style="width:100%;min-height:52px;font-size:16px">¡Recibí mi pedido! ✅</button><small class="muted" style="display:block;margin-top:12px">Esta pantalla permanecerá abierta hasta que confirmes la recepción.</small></section>`;
 document.body.append(overlay);
 const btn=overlay.querySelector('#confirmReceivedButton');
 // Modalidad bloqueante: no cerrar con Escape ni permitir navegar a controles de fondo.
 overlay.addEventListener('keydown',e=>{
  if(e.key==='Escape'||e.key==='Tab'){e.preventDefault();btn.focus();}
 });
 overlay.addEventListener('click',e=>e.stopPropagation());
 btn.focus();
 btn.addEventListener('click',async()=>{
  if(customerReceiptBusy)return;
  customerReceiptBusy=true;btn.disabled=true;btn.textContent='Confirmando recepción…';
  const error=overlay.querySelector('#receiptConfirmError');
  try{
   await send(`/orders/${Number(order.id)}/delivered`);
   overlay.remove();
   toast('¡Gracias! Confirmaste que recibiste tu pedido.');
   await renderWorkspace();
  }catch(e){
   error.textContent=e?.message||'No se pudo confirmar. Intenta nuevamente.';
   btn.disabled=false;btn.textContent='¡Recibí mi pedido! ✅';
  }finally{customerReceiptBusy=false;}
 });
}

async function pollCustomerOrderUpdates(){
 if(customerOrderOverlayBusy||!me||me.role!=='customer')return;
 customerOrderOverlayBusy=true;
 try{
  const data=await api('/orders');
  const changed=[];
  for(const order of data.orders||[]){
   const id=Number(order.id),current=String(order.status||'');
   if(!customerKnownOrderStates.has(id)){customerKnownOrderStates.set(id,current);if(current==='doorstep')showMandatoryReceiptOverlay(order);continue;}
   const previous=customerKnownOrderStates.get(id);
   if(previous!==current){customerKnownOrderStates.set(id,current);changed.push({order,previous});}
  }
  if(changed.length){
   // Actualiza las tarjetas y la barra de progreso sin recargar toda la página.
   await renderWorkspace();
   const receiptOrder=(data.orders||[]).find(o=>o.status==='doorstep');
   const latest=changed[changed.length-1];
   if(receiptOrder)showMandatoryReceiptOverlay(receiptOrder);
   else showCustomerOrderUpdate(latest.order,latest.previous);
  }
 }catch(e){console.warn('No se pudo revisar la actualización de pedidos del cliente',e);}
 finally{customerOrderOverlayBusy=false;}
}

setInterval(pollCustomerOrderUpdates,5000);

async function renderWorkspace(){if(!me)return;$('#workspace').classList.remove('hidden');$('#workspaceTitle').textContent={customer:'Mis pedidos y compras',seller:'Mi negocio',driver:'Mis entregas',operator:'Panel de operación'}[me.role];const area=$('#workspaceContent');if((me.role==='seller'||me.role==='driver')&&me.access_status!=='active'){area.innerHTML=pushPane()+(me.role==='driver'?identityPanel():'')+accessPanel()+supportPane();attachPushPane();bindIdentity();$('#demoActivate')?.addEventListener('click',handle(async()=>{await send('/demo-access');me=(await api('/me')).user;toast('Acceso de demostración activado');renderWorkspace()}));$('#registrationAuthorizationForm')?.addEventListener('submit',handle(async e=>{
   e.preventDefault();await send('/operator/registration-authorizations',formData(e.target));toast('Correo autorizado para registro');await renderWorkspace();
  }));
  $$('[data-revoke-auth]').forEach(b=>b.onclick=handle(async()=>{
   if(!confirm('¿Revocar esta autorización?'))return;
   await send('/operator/registration-authorizations/'+b.dataset.revokeAuth+'/revoke');toast('Autorización revocada');await renderWorkspace();
  }));
  return}
 if(me.role==='seller')sellerProducts=(await api('/my-products')).products;
 if(me.role==='operator'){const [d,finance,auths,orderData]=await Promise.all([api('/operator/overview'),api('/operator/finance'),api('/operator/registration-authorizations'),api('/orders')]);d.orders=orderData.orders||[];area.innerHTML=jornadaShell()+pushPane()+registrationAuthorizationPanel(auths.authorizations||[])+operatorPanel(d,finance);attachPushPane();refreshJornada();
   const supportForm=$('#supportWhatsappForm');
   if(supportForm)supportForm.onsubmit=handle(async e=>{
    e.preventDefault();
    const result=await send('/operator/support-whatsapp',{phone:formData(supportForm).phone||''});
    config.supportPhone=result.phone||'';
    toast('Número de soporte actualizado');
    await renderWorkspace();
   });
  $$('[data-admin-paid]').forEach(b=>b.onclick=handle(async()=>{
   if(!confirm(`¿Confirmas que el pedido #${b.dataset.adminPaid} fue pagado? Usa esta opción solo después de verificar el cobro.`))return;
   await patch('/operator/orders/'+b.dataset.adminPaid+'/status',{status:'paid'});toast('Pago confirmado manualmente');await renderWorkspace();
  }));
  $$('[data-admin-status]').forEach(b=>b.onclick=handle(async()=>{
   const id=b.dataset.adminStatus;
   const current=d.orders.find(o=>String(o.id)===id);if(!current)return;
   const choices=[['paid','Pagado'],['preparing','En preparación'],['ready','Listo para recoger'],['shipping','En camino'],['doorstep','En tu puerta'],['delivered','Entregado'],['cancelled','Cancelado']];
   const selected=prompt('Escribe el nuevo estado:\n'+choices.map(x=>x.join(' = ')).join('\n'));
   if(!selected)return;
   if(!choices.some(x=>x[0]===selected)){toast('Estado no válido.');return;}
   if(selected==='paid'&&!confirm('Confirma que verificaste el pago recibido.'))return;
   await patch('/operator/orders/'+id+'/status',{status:selected});toast('Estado del pedido actualizado');await renderWorkspace();
  }));
  $$('[data-admin-delete-order]').forEach(b=>b.onclick=handle(async()=>{
   if(!confirm(`¿Eliminar definitivamente el pedido #${b.dataset.adminDeleteOrder} (pendiente de pago o cancelado)? Esta acción no se puede deshacer.`))return;
   await del('/operator/orders/'+b.dataset.adminDeleteOrder);toast('Pedido eliminado');await renderWorkspace();
  }));

 $$('[data-edit-seller]').forEach(b=>b.onclick=()=>{
 const a=d.accounts.find(x=>String(x.id)===b.dataset.editSeller&&x.role==='seller');if(!a)return;
 modal(`<h2>Editar cuenta del vendedor</h2><p>${esc(a.name)}</p><form id="editSellerForm"><label class="field"><span>Correo electrónico</span><input name="email" type="email" maxlength="160" value="${esc(a.email)}" required></label><label class="field"><span>Nueva contraseña (opcional)</span><input name="password" type="password" minlength="10" maxlength="72" autocomplete="new-password"></label><label class="field"><span>Confirmar nueva contraseña</span><input name="confirmation" type="password" autocomplete="new-password"></label><label class="field"><span>Contraseña del administrador</span><input name="operator_password" type="password" autocomplete="current-password" required></label><p class="muted">Se cerrarán las sesiones del vendedor. Sus pedidos y productos se conservan.</p><button class="pill primary" type="submit">Guardar cambios</button></form>`);
 $('#editSellerForm').onsubmit=handle(async e=>{e.preventDefault();await send('/operator/seller/'+a.id+'/credentials',formData(e.target));close();toast('Cuenta actualizada');await renderWorkspace();});
 });
 $$('[data-access]').forEach(b=>b.onclick=handle(async()=>{let reason='';if(b.dataset.newstatus==='suspended'){reason=prompt('Motivo de suspensión (mínimo 10 caracteres):')||'';if(reason.trim().length<10)return;}await send('/operator/access/'+b.dataset.access,{status:b.dataset.newstatus,reason});toast('Cuenta actualizada');renderWorkspace()}));
 $$('[data-customer-access]').forEach(b=>b.onclick=handle(async()=>{let reason='';if(b.dataset.status==='suspended'){reason=prompt('Motivo de suspensión del cliente (mínimo 10 caracteres):')||'';if(reason.trim().length<10)return;}else{reason=prompt('Motivo de reactivación (opcional):')||'Reactivación solicitada por administración.';}await send('/operator/customer/'+b.dataset.customerAccess+'/access',{status:b.dataset.status,reason});toast('Cuenta de cliente actualizada');renderWorkspace()}));
 $$('[data-delete-driver]').forEach(b=>b.onclick=handle(async()=>{
  const row=b.closest('.list-row');
  const label=row?.querySelector('b')?.textContent||'este repartidor';
  if(!confirm(`¿Eliminar el registro de ${label}? Se liberará su correo para que pueda ser autorizado nuevamente. Sus movimientos financieros históricos se conservarán para auditoría.`))return;
  const result=await del('/operator/driver/'+b.dataset.deleteDriver);
  toast(`Registro eliminado. Correo liberado: ${result.email_released}`);
  await renderWorkspace();
 }));
 $$('[data-delete-customer]').forEach(b=>b.onclick=handle(async()=>{
  const row=b.closest('.list-row'),email=row?.querySelector('b')?.textContent||'';
  if(!confirm(`¿Eliminar la cuenta de ${email}? Se liberará su correo para un nuevo registro. Los pedidos y movimientos históricos se conservarán de forma anonimizada.`))return;
  const result=await del('/operator/customer/'+b.dataset.deleteCustomer);
  toast(`Cuenta eliminada. Correo liberado: ${result.email_released}. Comisiones de prueba retiradas: ${result.commissions_removed||0}.`);await renderWorkspace();
 }));
 $$('[data-create-user-cut]').forEach(b=>b.addEventListener('click',handle(async()=>{
  const userId=Number(b.dataset.createUserCut),name=b.dataset.userName||'beneficiario';
  if(!confirm(`¿Generar un corte individual para ${name}? Solo se incluirán sus ganancias disponibles.`))return;
  const note=prompt(`Nota del corte de ${name} (opcional):`)||'';
  const result=await send('/operator/finance/cuts',{user_id:userId,note});
  toast(`Corte individual #${result.cut_id} generado por ${money(result.total_cents)}.`);
  await renderWorkspace();
 })));
 $$('[data-cut-pay]').forEach(b=>b.onclick=handle(async()=>{const proof=document.createElement('input');proof.type='file';proof.accept='image/jpeg,image/png,image/webp,application/pdf';proof.onchange=async()=>{const file=proof.files?.[0];if(!file)return;if(file.size>5*1024*1024)throw new Error('El comprobante no puede superar 5 MB.');const fd=new FormData();fd.append('proof',file);const resp=await fetch(`/api/operator/finance/cuts/${b.dataset.cutId}/pay/${b.dataset.userId}`,{method:'POST',credentials:'same-origin',body:fd});const result=await resp.json().catch(()=>({}));if(!resp.ok)throw new Error(result.error||'No se pudo registrar el pago.');toast('Pago y comprobante registrados');await renderWorkspace()};proof.click()}));
 $$('[data-edit-driver]').forEach(b=>b.onclick=handle(async()=>{
  const driver=d.accounts.find(a=>String(a.id)===String(b.dataset.editDriver)&&a.role==='driver');
  if(!driver)throw new Error('No se encontró la cuenta del repartidor. Actualiza el panel e inténtalo nuevamente.');
  const v=driver.vehicle||{};
  modal(`<h2>Editar registro del repartidor</h2><p class="muted small-text">Aquí puedes actualizar todos los datos solicitados durante el registro. La contraseña es opcional; déjala vacía para conservar la actual.</p><form id="editDriverForm">
   <h3>Datos personales</h3>
   <label class="field"><span>Nombre completo</span><input name="name" type="text" maxlength="100" value="${esc(driver.name||'')}" required></label>
   <label class="field"><span>Correo electrónico</span><input name="email" type="email" maxlength="160" value="${esc(driver.email||'')}" required></label>
   <label class="field"><span>Teléfono de contacto</span><input name="phone" type="tel" minlength="8" maxlength="30" value="${esc(driver.phone||'')}" required></label>
   <h3>Datos de motocicleta</h3>
   <label class="field"><span>Marca de motocicleta</span><input name="brand" type="text" maxlength="50" value="${esc(v.brand||'')}" required></label>
   <label class="field"><span>Modelo de motocicleta</span><input name="model" type="text" maxlength="50" value="${esc(v.model||'')}" required></label>
   <label class="field"><span>Color de motocicleta</span><input name="color" type="text" maxlength="40" value="${esc(v.color||'')}" required></label>
   <label class="field"><span>Placa de motocicleta</span><input name="plate" type="text" maxlength="16" value="${esc(v.plate||'')}" required></label>
   <h3>Acceso a la cuenta</h3>
   <label class="field"><span>Nueva contraseña (opcional)</span><input name="password" type="password" minlength="10" maxlength="72" autocomplete="new-password" placeholder="Dejar vacía para no cambiarla"></label>
   <button class="pill primary" type="submit">Guardar todos los datos</button></form>`);
  const form=$('#editDriverForm');
  form.onsubmit=handle(async e=>{
   e.preventDefault();
   const values=formData(form);
   const result=await patch('/operator/driver/'+driver.id+'/profile',values);
   if(!result?.ok||!result?.driver||!result?.vehicle)throw new Error('El servidor no confirmó el guardado de todos los campos.');
   close();
   toast('Todos los datos del repartidor quedaron guardados'+(result.password_changed?' y la contraseña fue actualizada':''));
   await renderWorkspace();
  });
 }));
 $$('[data-review]').forEach(b=>b.onclick=handle(async()=>{const note=b.dataset.verdict==='approved'?'':(prompt('Explica el motivo al repartidor (sin datos sensibles):')||'');await send('/operator/driver-review/'+b.dataset.review,{status:b.dataset.verdict,note});toast('Verificación actualizada');await renderWorkspace();}));
 $$('[data-incident]').forEach(b=>b.onclick=handle(async()=>{await send('/operator/incident/'+b.dataset.incident,{status:b.dataset.resolution});toast('Reporte actualizado');renderWorkspace()}));return}
 const d=await api('/orders');orders=d.orders;let extra='';if(me.role==='seller'){const [finances,payout]=await Promise.all([api('/my-finances'),api('/payout-details')]);extra=sellerPanel()+personalFinancePanel(finances)+payoutDetailsPanel(payout);}if(me.role==='driver'){const stats=(await api('/driver-stats')).stats;const reviews=(await api('/driver-reviews')).reviews;const [finances,payout]=await Promise.all([api('/my-finances'),api('/payout-details')]);extra=identityPanel()+driverPanel(stats)+driverReviewsPanel(reviews)+personalFinancePanel(finances)+payoutDetailsPanel(payout)}if(me.role==='customer')extra=`<div class="panel"><h3>👤 Mi cuenta de cliente</h3><p>Teléfono: ${esc(me.phone||'Sin teléfono')}</p><p>Domicilio: ${esc(me.home_address||'Sin domicilio')}</p><button id="editCustomerProfile" class="pill outline tiny">Editar teléfono y domicilio</button><p>Tu código personal: <b>${esc(me.customer_code||'Pendiente')}</b></p><p class="muted small-text">Guarda tu código para identificar tus pedidos. No compartas tu contraseña.</p></div><div class="notice soft">🛍️ Explora el catálogo para hacer tu primer pedido. El pago digital se confirma automáticamente cuando Mercado Pago acredita la operación.</div>`;
 area.innerHTML=(["seller","driver"].includes(me.role)?jornadaShell():'')+`<div class="tabs"><button class="${workspaceTab==='main'?'active':''}" data-tab="main">${me.role==='seller'?'Mi menú':me.role==='driver'?'Mi actividad':'Mi cuenta'}</button><button class="${workspaceTab==='orders'?'active':''}" data-tab="orders">${me.role==='customer'?'Mis pedidos':me.role==='driver'?'Entregas disponibles':'Pedidos'}</button></div><div id="mainPane" class="${workspaceTab==='main'?'':'hidden'}">${pushPane()}${extra}</div><div id="ordersPane" class="${workspaceTab==='orders'?'':'hidden'}">${orders.length?orders.map(orderCard).join(''):'<div class="empty">Todavía no hay pedidos por aquí. 🌮</div>'}</div>${supportPane()}`;
 if(me.role==='customer'){const awaitingReceipt=orders.find(o=>o.status==='doorstep');if(awaitingReceipt)showMandatoryReceiptOverlay(awaitingReceipt);}
 $$('[data-tab]').forEach(b=>b.onclick=()=>{workspaceTab=b.dataset.tab;$('#mainPane').classList.toggle('hidden',workspaceTab!=='main');$('#ordersPane').classList.toggle('hidden',workspaceTab!=='orders');$$('[data-tab]').forEach(x=>x.classList.toggle('active',x.dataset.tab===workspaceTab))});$('#addProduct')?.addEventListener('click',()=>productEditor());$('#editCustomerProfile')?.addEventListener('click',customerProfileModal);$('#editProfile')?.addEventListener('click',profileModal);$('#editPayoutDetails')?.addEventListener('click',async()=>{const payout=await api('/payout-details');payoutDetailsModal(payout)});$$('[data-edit-product]').forEach(b=>b.onclick=()=>productEditor(sellerProducts.find(p=>p.id===Number(b.dataset.editProduct))));$$('[data-delete-product]').forEach(b=>b.onclick=handle(async()=>{if(!confirm('¿Eliminar este producto?'))return;await del('/products/'+b.dataset.deleteProduct);await loadProducts();renderWorkspace()}));bindOrders();bindIdentity();attachPushPane();if(['seller','driver'].includes(me.role)){refreshJornada();pollOrderAlerts();}}
$$('[data-go]').forEach(b=>b.addEventListener('click',()=>go(b.dataset.go)));$$('[data-action="join"]').forEach(b=>b.onclick=join);$$('[data-role]').forEach(b=>b.onclick=()=>b.dataset.role==='customer'?go('explore'):authModal(b.dataset.role));$$('[data-category]').forEach(b=>b.onclick=()=>{filter=b.dataset.category;$$('[data-category]').forEach(x=>x.classList.toggle('selected',x===b));paintProducts()});$('#authBtn').onclick=handle(async()=>{if(!me){authModal();return}try{const reg=await navigator.serviceWorker?.getRegistration('/');const sub=await reg?.pushManager?.getSubscription();if(sub){await send('/push/unsubscribe',{endpoint:sub.endpoint});await sub.unsubscribe();}}catch(e){console.warn('No se pudo desactivar la suscripción al salir',e);}await send('/logout');me=null;cart=[];$('#workspace').classList.add('hidden');syncNav();toast('Sesión cerrada')});$('#modalBackdrop').onclick=close;$('#closeModal').onclick=close;window.addEventListener('keydown',e=>{if(e.key==='Escape')close()});$('#refreshProducts').onclick=handle(loadProducts);$('#refreshWorkspace').onclick=handle(refreshAccount);$('#homeLink').onclick=e=>{e.preventDefault();go('home')};
// Recuperar la sesión al arrancar, sin depender del foco de la pestaña.
async function refreshAccount(){
 if(refreshing)return;refreshing=true;
 try{
  if(!config)config=await api('/config');
  try{me=(await api('/me')).user;}catch(e){if(e.status!==401)throw e;me=null;$('#workspaceContent').replaceChildren();}
  syncNav();if(me)await renderWorkspace();
 }finally{refreshing=false;}
}
async function startAccount(){
 const button=$('#authBtn');button.disabled=true;button.textContent='Cargando…';
 try{
  for(let attempt=0;attempt<3;attempt++){
   try{await refreshAccount();return;}catch(e){if(attempt===2)throw e;await new Promise(resolve=>setTimeout(resolve,700*(attempt+1)));}
  }
 }catch(e){toast(e.message);$('#workspaceContent').textContent=me?'No se pudo cargar el panel. Pulsa Actualizar para reintentar.':'';}
 finally{button.disabled=false;syncNav();}
}
async function boot(){
 const ret=new URLSearchParams(location.search).get('mp_return');
 if(ret){toast('Volviste de Mercado Pago. Abre Mis pedidos y pulsa Verificar pago; el retorno no confirma el cobro.');history.replaceState({},'',location.pathname+'?panel=orders');}
 await startAccount();

 handle(loadProducts)();registerPushService();
}
// Los eventos de foco son complementarios, no necesarios para el arranque.
window.addEventListener('pageshow',e=>{if(e.persisted)handle(refreshAccount)();});
window.addEventListener('online',handle(refreshAccount));
document.addEventListener('visibilitychange',()=>{if(!document.hidden){refreshCatalogAvailability();refreshJornada();}if(!document.hidden&&$('#modalLayer').classList.contains('hidden')&&!$('#workspaceContent').contains(document.activeElement))handle(refreshAccount)();});

if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',boot,{once:true});else boot();
