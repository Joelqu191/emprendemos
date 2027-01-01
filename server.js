import express from 'express';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import bcrypt from 'bcryptjs';
import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import fs from 'node:fs';
import multer from 'multer';
import webpush from 'web-push';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {resetTestFinances,nextFinancialId} from './reset-test-finances.js';
import {createAvailability} from './availability.js';

const ROOT=path.dirname(fileURLToPath(import.meta.url));
const DATA=process.env.DATA_DIR||process.env.RAILWAY_VOLUME_MOUNT_PATH||path.join(ROOT,'data'); fs.mkdirSync(DATA,{recursive:true});
const UPLOADS=path.join(DATA,'product-images'); fs.mkdirSync(UPLOADS,{recursive:true});
// Cifrado de datos bancarios: llave privada persistida en el volumen de Railway.
const PAYOUT_KEY_FILE=path.join(DATA,'payout-data.key');
let PAYOUT_KEY;
try{PAYOUT_KEY=fs.readFileSync(PAYOUT_KEY_FILE);if(PAYOUT_KEY.length!==32)throw new Error('Invalid payout key length');}
catch(e){if(e.code!=='ENOENT')throw e;PAYOUT_KEY=crypto.randomBytes(32);try{fs.writeFileSync(PAYOUT_KEY_FILE,PAYOUT_KEY,{flag:'wx',mode:0o600});}catch(writeError){if(writeError.code!=='EEXIST')throw writeError;PAYOUT_KEY=fs.readFileSync(PAYOUT_KEY_FILE);}}
function encryptPayoutDetails(value){const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',PAYOUT_KEY,iv);const body=Buffer.concat([cipher.update(JSON.stringify(value),'utf8'),cipher.final()]);return JSON.stringify({v:1,iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),data:body.toString('base64')});}
function decryptPayoutDetails(value){if(!value)return null;try{const x=JSON.parse(value);if(x.v!==1)return null;const decipher=crypto.createDecipheriv('aes-256-gcm',PAYOUT_KEY,Buffer.from(x.iv,'base64'));decipher.setAuthTag(Buffer.from(x.tag,'base64'));return JSON.parse(Buffer.concat([decipher.update(Buffer.from(x.data,'base64')),decipher.final()]).toString('utf8'));}catch{return null;}}

const db=new Database(path.join(DATA,'emprendemos.sqlite')); db.pragma('journal_mode=WAL'); db.pragma('foreign_keys=ON');
db.exec(`
CREATE TABLE IF NOT EXISTS app_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('customer','seller','driver','operator')), access_status TEXT NOT NULL DEFAULT 'active', business_name TEXT, business_address TEXT, phone TEXT, hours TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY,user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS products(id INTEGER PRIMARY KEY,seller_id INTEGER NOT NULL REFERENCES users(id),name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', price_cents INTEGER NOT NULL CHECK(price_cents>0),category TEXT NOT NULL DEFAULT 'Comida',photo_url TEXT NOT NULL DEFAULT '',available INTEGER NOT NULL DEFAULT 1,created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY,customer_id INTEGER NOT NULL REFERENCES users(id),seller_id INTEGER NOT NULL REFERENCES users(id),driver_id INTEGER REFERENCES users(id),status TEXT NOT NULL DEFAULT 'pending_payment',address TEXT NOT NULL,notes TEXT NOT NULL DEFAULT '',subtotal_cents INTEGER NOT NULL,delivery_fee_cents INTEGER NOT NULL DEFAULT 0,delivery_pay_cents INTEGER,created_at TEXT DEFAULT CURRENT_TIMESTAMP,updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS order_items(id INTEGER PRIMARY KEY,order_id INTEGER NOT NULL REFERENCES orders(id),product_id INTEGER REFERENCES products(id),name TEXT NOT NULL,qty INTEGER NOT NULL,unit_price_cents INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS ratings(id INTEGER PRIMARY KEY,order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id),driver_id INTEGER NOT NULL REFERENCES users(id),customer_id INTEGER NOT NULL REFERENCES users(id),stars INTEGER NOT NULL CHECK(stars BETWEEN 1 AND 5),comment TEXT NOT NULL DEFAULT '',created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS incidents(id INTEGER PRIMARY KEY,order_id INTEGER NOT NULL REFERENCES orders(id),driver_id INTEGER NOT NULL REFERENCES users(id),reporter_id INTEGER NOT NULL REFERENCES users(id),reason TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending_review',created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS settlements(id INTEGER PRIMARY KEY,order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id),driver_id INTEGER NOT NULL REFERENCES users(id),amount_cents INTEGER,status TEXT NOT NULL DEFAULT 'unconfigured',created_at TEXT DEFAULT CURRENT_TIMESTAMP);
`);

db.exec(`CREATE TABLE IF NOT EXISTS registration_authorizations (
 id INTEGER PRIMARY KEY, email TEXT NOT NULL COLLATE NOCASE,
 role TEXT NOT NULL CHECK(role IN ('seller','driver')),
 created_by INTEGER NOT NULL REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 consumed_at TEXT, consumed_user_id INTEGER REFERENCES users(id), revoked_at TEXT,
 UNIQUE(email,role)
);`);

// Migración única: los precios existentes pasan a incluir $15 por unidad para Emprendemos,
// conservando el precio neto que el vendedor ya había definido.
db.exec(`CREATE TABLE IF NOT EXISTS app_migrations(key TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);`);
// Campos de preparación: se guardan también como fotografía histórica en cada línea del pedido.
const userCols=db.prepare("PRAGMA table_info(users)").all().map(c=>c.name);
if(!userCols.includes('business_lat'))db.exec("ALTER TABLE users ADD COLUMN business_lat REAL");
if(!userCols.includes('business_lng'))db.exec("ALTER TABLE users ADD COLUMN business_lng REAL");

if(!userCols.includes('deleted_at'))db.exec("ALTER TABLE users ADD COLUMN deleted_at TEXT");
if(!userCols.includes('payout_details_enc'))db.exec("ALTER TABLE users ADD COLUMN payout_details_enc TEXT");
const productCols=db.prepare("PRAGMA table_info(products)").all().map(c=>c.name);
if(!productCols.includes('preparation_minutes'))db.exec("ALTER TABLE products ADD COLUMN preparation_minutes INTEGER NOT NULL DEFAULT 20 CHECK(preparation_minutes BETWEEN 1 AND 240)");
const itemCols=db.prepare("PRAGMA table_info(order_items)").all().map(c=>c.name);
if(!itemCols.includes('preparation_minutes'))db.exec("ALTER TABLE order_items ADD COLUMN preparation_minutes INTEGER NOT NULL DEFAULT 20 CHECK(preparation_minutes BETWEEN 1 AND 240)");
const commissionPriceMigration=db.prepare("SELECT 1 FROM app_migrations WHERE key='product_commission_15_per_unit'").get();
if(!commissionPriceMigration){
 const migratePrices=db.transaction(()=>{
  db.prepare('UPDATE products SET price_cents=price_cents+1500').run();
  // Pedidos que ya estaban abiertos conservan el neto que esperaba el vendedor.
  db.prepare(`UPDATE order_items SET unit_price_cents=unit_price_cents+1500
   WHERE order_id IN (SELECT id FROM orders WHERE status NOT IN ('delivered','cancelled'))`).run();
  db.prepare(`UPDATE orders SET subtotal_cents=subtotal_cents+
   (SELECT COALESCE(SUM(qty*1500),0) FROM order_items WHERE order_items.order_id=orders.id)
   WHERE status NOT IN ('delivered','cancelled')`).run();
  db.prepare("INSERT INTO app_migrations(key) VALUES('product_commission_15_per_unit')").run();
 });
 migratePrices();
}

// Módulos financieros Emprendemos: esquema aditivo y compatible con datos existentes.
db.exec(`
CREATE TABLE IF NOT EXISTS financial_ledger (
 id INTEGER PRIMARY KEY, order_id INTEGER REFERENCES orders(id), user_id INTEGER REFERENCES users(id),
 entry_type TEXT NOT NULL CHECK(entry_type IN ('seller_earning','platform_commission','driver_earning','refund_adjustment')),
 amount_cents INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'available' CHECK(status IN ('available','in_cut','settled','void')),
 description TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 UNIQUE(order_id,user_id,entry_type)
);
CREATE INDEX IF NOT EXISTS idx_financial_ledger_user_status ON financial_ledger(user_id,status);
CREATE TABLE IF NOT EXISTS financial_cuts (
 id INTEGER PRIMARY KEY, created_by INTEGER NOT NULL REFERENCES users(id), note TEXT NOT NULL DEFAULT '',
 status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed')),
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, closed_at TEXT
);
CREATE TABLE IF NOT EXISTS financial_cut_items (
 id INTEGER PRIMARY KEY, cut_id INTEGER NOT NULL REFERENCES financial_cuts(id),
 ledger_id INTEGER NOT NULL UNIQUE REFERENCES financial_ledger(id), user_id INTEGER NOT NULL REFERENCES users(id),
 amount_cents INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','paid')),
 transfer_reference TEXT NOT NULL DEFAULT '', paid_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_financial_cut_items_cut ON financial_cut_items(cut_id,user_id,status);
CREATE TABLE IF NOT EXISTS customer_account_events (
 id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES users(id), operator_id INTEGER NOT NULL REFERENCES users(id),
 action TEXT NOT NULL CHECK(action IN ('suspended','reactivated')), reason TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS payment_records (
 id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id), provider TEXT NOT NULL,
 method TEXT NOT NULL DEFAULT 'mercadopago', status TEXT NOT NULL DEFAULT 'pending',
 amount_cents INTEGER NOT NULL, provider_reference TEXT NOT NULL DEFAULT '',
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`);

// Verificación manual de repartidores. Archivos privados: nunca expuestos con express.static.
const ID_DIR=path.join(DATA,'driver-identity');fs.mkdirSync(ID_DIR,{recursive:true});
const PAYMENT_PROOF_DIR=path.join(DATA,'payment-proofs');fs.mkdirSync(PAYMENT_PROOF_DIR,{recursive:true});
const cutItemCols=db.pragma('table_info(financial_cut_items)');
for(const [n,t] of [['proof_file','TEXT'],['proof_mime','TEXT'],['proof_name','TEXT']])if(!cutItemCols.some(c=>c.name===n))db.exec(`ALTER TABLE financial_cut_items ADD COLUMN ${n} ${t}`);
const proofUpload=multer({storage:multer.memoryStorage(),limits:{fileSize:5*1024*1024,files:1},fileFilter(req,file,cb){if(!['image/jpeg','image/png','image/webp','application/pdf'].includes(file.mimetype))return cb(new Error('Solo se permiten imágenes JPG, PNG, WEBP o PDF.'));cb(null,true);}});
function validProof(buf,mime){if(mime==='application/pdf')return buf.subarray(0,5).toString()==='%PDF-';if(mime==='image/jpeg')return buf[0]===255&&buf[1]===216&&buf[2]===255;if(mime==='image/png')return buf.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));if(mime==='image/webp')return buf.toString('ascii',0,4)==='RIFF'&&buf.toString('ascii',8,12)==='WEBP';return false;}
db.exec(`CREATE TABLE IF NOT EXISTS driver_verifications (
 driver_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
 photo_file TEXT, document_file TEXT,
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','changes_requested','rejected')),
 note TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 reviewed_at TEXT, reviewed_by INTEGER REFERENCES users(id)
);`);
// Datos de motocicleta: tabla adicional, sin eliminar ni modificar registros anteriores.
db.exec(`CREATE TABLE IF NOT EXISTS driver_vehicles (
 driver_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
 brand TEXT NOT NULL, model TEXT NOT NULL, color TEXT NOT NULL, plate TEXT NOT NULL,
 updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);`);
function vehicle(id){return db.prepare('SELECT brand,model,color,plate,updated_at FROM driver_vehicles WHERE driver_id=?').get(id)||null;}
function vehicleValues(x){
 const brand=short(x?.brand,50),model=short(x?.model,50),color=short(x?.color,40),plate=short(x?.plate,16).toUpperCase().replace(/\s+/g,'');
 if(brand.length<2||model.length<1||color.length<2||!(/^[A-Z0-9-]{4,16}$/.test(plate)))return null;
 return {brand,model,color,plate};
}
function businessCoordinates(body){
 const lat=Number(body?.business_lat),lng=Number(body?.business_lng);
 if(!Number.isFinite(lat)||!Number.isFinite(lng)||lat<23.15||lat>24.15||lng< -100.85||lng> -99.55)return null;
 return {lat,lng};
}
function saveVehicle(id,v){db.prepare(`INSERT INTO driver_vehicles(driver_id,brand,model,color,plate) VALUES(?,?,?,?,?)
 ON CONFLICT(driver_id) DO UPDATE SET brand=excluded.brand,model=excluded.model,color=excluded.color,plate=excluded.plate,updated_at=CURRENT_TIMESTAMP`).run(id,v.brand,v.model,v.color,v.plate);}
function verification(id){return db.prepare('SELECT driver_id,status,note,updated_at,photo_file IS NOT NULL AS has_photo,document_file IS NOT NULL AS has_document FROM driver_verifications WHERE driver_id=?').get(id)||null;}
function isVerified(id){return !!db.prepare("SELECT 1 FROM driver_verifications WHERE driver_id=? AND status='approved' AND photo_file IS NOT NULL AND document_file IS NOT NULL").get(id);}
const idUpload=multer({storage:multer.memoryStorage(),limits:{fileSize:3*1024*1024,files:2}});
function photoExt(buf){if(buf.length>4&&buf[0]===255&&buf[1]===216&&buf[2]===255)return '.jpg';if(buf.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return '.png';if(buf.toString('ascii',0,4)==='RIFF'&&buf.toString('ascii',8,12)==='WEBP')return '.webp';return null;}
function savePrivate(buf){const ext=photoExt(buf);if(!ext)throw new Error('Formato no permitido. Sube JPG, PNG o WEBP.');const file=crypto.randomUUID()+ext;fs.writeFileSync(path.join(ID_DIR,file),buf,{flag:'wx',mode:0o600});return file;}
const columns=db.pragma('table_info(users)');
if(!columns.some(c=>c.name==='customer_code'))db.exec('ALTER TABLE users ADD COLUMN customer_code TEXT');
if(!columns.some(c=>c.name==='home_address'))db.exec('ALTER TABLE users ADD COLUMN home_address TEXT');
const orderColumns=db.pragma('table_info(orders)'); if(!orderColumns.some(c=>c.name==='whatsapp_phone'))db.exec("ALTER TABLE orders ADD COLUMN whatsapp_phone TEXT NOT NULL DEFAULT ''");
for(const [name,type] of [['delivery_details',"TEXT NOT NULL DEFAULT ''"],['delivery_reference',"TEXT NOT NULL DEFAULT ''"],['contact_phone',"TEXT NOT NULL DEFAULT ''"]])if(!orderColumns.some(c=>c.name===name))db.exec(`ALTER TABLE orders ADD COLUMN ${name} ${type}`);
if(!orderColumns.some(c=>c.name==='delivery_colony'))db.exec("ALTER TABLE orders ADD COLUMN delivery_colony TEXT NOT NULL DEFAULT ''");
// Transición a producción: la marca identifica pedidos de prueba sin eliminar su historial.
if(!orderColumns.some(c=>c.name==='test_archived'))db.exec("ALTER TABLE orders ADD COLUMN test_archived INTEGER NOT NULL DEFAULT 0");
resetTestFinances(db,DATA);
const availability=createAvailability(db);
availability.sync();
const shiftWorker=setInterval(()=>{try{availability.sync();}catch(e){console.error('JORNADA_SYNC',e.message);}},30000);shiftWorker.unref();

const APP=express(); APP.set('trust proxy',1); APP.disable('x-powered-by'); APP.use(helmet({contentSecurityPolicy:{directives:{defaultSrc:["'self'"],scriptSrc:["'self'",'https://unpkg.com'],styleSrc:["'self'",'https://unpkg.com',"'unsafe-inline'"],imgSrc:["'self'",'https:','data:'],connectSrc:["'self'",'https://*.tile.openstreetmap.org']}}})); APP.use(express.json({limit:'50kb'})); APP.use(cookieParser()); APP.use(express.static(path.join(ROOT,'public')));
APP.use('/product-images',express.static(UPLOADS,{index:false,fallthrough:false,immutable:true,maxAge:'30d',setHeaders(res){res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Content-Security-Policy',"default-src 'none'; sandbox");}}));
APP.use('/api',(req,res,next)=>{res.setHeader('Cache-Control','no-store');next();});
APP.use('/api',rateLimit({windowMs:60_000,limit:200,standardHeaders:'draft-7',legacyHeaders:false}));
const authLimit=rateLimit({windowMs:15*60_000,limit:20,standardHeaders:'draft-7',legacyHeaders:false});
const fail=(res,status,error)=>res.status(status).json({error});
const normalize=x=>typeof x==='string'?x.trim():'';
const short=(x,n)=>normalize(x).slice(0,n);
const roles=['customer','seller','driver'];
const price=(x)=>Number.isSafeInteger(x)&&x>0&&x<=10000000;
const tokenHash=x=>crypto.createHash('sha256').update(x).digest('hex');
const demo=()=>process.env.PAYMENTS_MODE!=='production';
const supportPhone=()=>db.prepare("SELECT value FROM app_settings WHERE key='support_whatsapp'").get()?.value||'';
const settings=()=>({supportPhone:supportPhone(),demo:demo(),sellerFee:process.env.SELLER_ACCESS_FEE_CENTS?Number(process.env.SELLER_ACCESS_FEE_CENTS):null,driverFee:process.env.DRIVER_ACCESS_FEE_CENTS?Number(process.env.DRIVER_ACCESS_FEE_CENTS):null,deliveryPay:process.env.DELIVERY_PAY_CENTS!==undefined?Number(process.env.DELIVERY_PAY_CENTS):2500});

// Repara liquidaciones de entregas ya completadas cuando DELIVERY_PAY_CENTS
// se configura después de la entrega. Idempotente: no duplica movimientos.
{
 const deliveryPay = settings().deliveryPay;
 if (Number.isSafeInteger(deliveryPay) && deliveryPay >= 0) {
  const repair = db.transaction(() => {
   const old = db.prepare(`
    SELECT s.order_id,s.driver_id
    FROM settlements s
    JOIN orders o ON o.id=s.order_id
    WHERE o.status='delivered' AND o.test_archived=0
      AND s.status='unconfigured'
      AND s.amount_cents IS NULL
      AND s.driver_id IS NOT NULL
   `).all();
   const updateSettlement = db.prepare(`
    UPDATE settlements SET amount_cents=?,status='pending'
    WHERE order_id=? AND driver_id=? AND status='unconfigured' AND amount_cents IS NULL
   `);
   const addLedger = db.prepare(`
    INSERT OR IGNORE INTO financial_ledger
      (order_id,user_id,entry_type,amount_cents,status,description)
    VALUES(?,?,'driver_earning',?,'available','Pago de entrega configurado; reparación de liquidación')
   `);
   for (const row of old) {
    const changed = updateSettlement.run(deliveryPay,row.order_id,row.driver_id);
    if (changed.changes) addLedger.run(row.order_id,row.driver_id,deliveryPay);
   }
  });
  repair();
 }
}

const userView=u=>({id:u.id,name:u.name,email:u.email,role:u.role,access_status:u.access_status,business_name:u.business_name,business_address:u.business_address,phone:u.phone,home_address:u.role==='customer'?u.home_address:null,hours:u.hours,customer_code:u.role==='customer'?u.customer_code:null,verification:u.role==='driver'?verification(u.id):null,vehicle:u.role==='driver'?vehicle(u.id):null});
function session(res,id){const t=crypto.randomBytes(32).toString('base64url');db.prepare('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)').run(tokenHash(t),id,Date.now()+30*86400000);res.cookie('emprendemos_session',t,{httpOnly:true,sameSite:'lax',secure:process.env.NODE_ENV==='production',path:'/',maxAge:30*86400000});}
function auth(req,res,next){const t=req.cookies.emprendemos_session;if(!t||typeof t!=='string')return fail(res,401,'Inicia sesión.');const u=db.prepare('SELECT u.* FROM users u JOIN sessions s ON s.user_id=u.id WHERE s.token_hash=? AND s.expires_at>?').get(tokenHash(t),Date.now());if(!u)return fail(res,401,'Tu sesión terminó.');const now=Date.now();const hash=tokenHash(t);const row=db.prepare('SELECT expires_at FROM sessions WHERE token_hash=?').get(hash);if(row.expires_at-now<29*86400000){db.prepare('UPDATE sessions SET expires_at=? WHERE token_hash=?').run(now+30*86400000,hash);res.cookie('emprendemos_session',t,{httpOnly:true,sameSite:'lax',secure:process.env.NODE_ENV==='production',path:'/',maxAge:30*86400000});}req.user=u;next();}
const only=(...allowed)=>(req,res,next)=>allowed.includes(req.user.role)?next():fail(res,403,'No tienes permisos para realizar esta acción.');
const active=(req,res,next)=>(req.user.role==='operator'||req.user.access_status==='active')?next():fail(res,403,'Tu cuenta está suspendida o no está habilitada. Contacta a soporte.');
// Cada trabajador modifica únicamente su propia jornada. El administrador consulta todas.
APP.get('/api/jornada/catalogo',(req,res)=>res.json({sellers:availability.catalog()}));
APP.get('/api/jornada',auth,only('seller','driver','operator'),(req,res)=>res.json(availability.snapshot(req.user)));
APP.post('/api/jornada/horario',auth,only('seller'),active,(req,res)=>{
 const result=availability.setHours(req.user.id,req.body?.opens_at,req.body?.closes_at);
 if(result.error)return fail(res,result.status,result.error);
 res.json(availability.snapshot(req.user));
});
APP.post('/api/jornada/estado',auth,only('seller','driver'),(req,res)=>{
 const result=availability.setActive(req.user.id,req.body?.active);
 if(result.error)return fail(res,result.status,result.error);
 res.json(availability.snapshot(req.user));
});

const changeStatus=(id,status)=>db.prepare('UPDATE orders SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(status,id);
// Elimina únicamente pedidos sin pago real. Conserva el rastro financiero y
// evita romper claves foráneas de liquidaciones/cortes.
function deleteUnpaidOrder(id, customerId=null){
 const order=customerId===null
  ? db.prepare('SELECT id,status FROM orders WHERE id=?').get(id)
  : db.prepare('SELECT id,status FROM orders WHERE id=? AND customer_id=?').get(id,customerId);
 if(!order)return {error:'not_found'};
 if(!['pending_payment','cancelled'].includes(order.status))return {error:'not_deletable'};
 if(db.prepare("SELECT 1 FROM payment_records WHERE order_id=? AND status='paid'").get(id))return {error:'paid'};
 // Si el pedido ya fue incluido en un corte o liquidado, no se elimina ni se altera.
 const cut= db.prepare(`SELECT 1 FROM financial_cut_items fci
  JOIN financial_ledger fl ON fl.id=fci.ledger_id WHERE fl.order_id=? LIMIT 1`).get(id);
 if(cut)return {error:'financial_history'};
 const settled=db.prepare("SELECT 1 FROM settlements WHERE order_id=? AND lower(COALESCE(status,'')) IN ('paid','settled','closed') LIMIT 1").get(id);
 if(settled)return {error:'financial_history'};
 const remove=db.transaction(()=>{
  // Dependencias no financieras del pedido.
  db.prepare('DELETE FROM ratings WHERE order_id=?').run(id);
  db.prepare('DELETE FROM incidents WHERE order_id=?').run(id);
  db.prepare('DELETE FROM settlements WHERE order_id=?').run(id);
  // Mantener el asiento como rastro de auditoría, desvinculado del pedido y anulado.
  db.prepare("UPDATE financial_ledger SET order_id=NULL,status='void',description=CASE WHEN description='' THEN 'Pedido eliminado: pendiente/cancelado' ELSE description || ' | Pedido eliminado: pendiente/cancelado' END WHERE order_id=?").run(id);
  // Limpiar referencias de pasarela tanto de pruebas como de producción.
  db.prepare('DELETE FROM mp_test_orders WHERE order_id=?').run(id);
  db.prepare('DELETE FROM mp_live_orders WHERE order_id=?').run(id);
  db.prepare('DELETE FROM payment_records WHERE order_id=?').run(id);
  db.prepare('DELETE FROM order_items WHERE order_id=?').run(id);
  const result=customerId===null
   ? db.prepare("DELETE FROM orders WHERE id=? AND status IN ('pending_payment','cancelled')").run(id)
   : db.prepare("DELETE FROM orders WHERE id=? AND customer_id=? AND status IN ('pending_payment','cancelled')").run(id,customerId);
  if(!result.changes)throw new Error('ORDER_DELETE_RACE');
 });
 remove();
 return {ok:true};
}
// Correos transaccionales: outbox persistente, envío mediante Resend.
// No se envían contraseñas, PIN, códigos de cliente, direcciones de entrega ni documentos.
db.exec(`CREATE TABLE IF NOT EXISTS email_outbox (
 id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
 recipient TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL,
 event_key TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'pending',
 attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, sent_at TEXT, last_error TEXT
);`);
const mailEnabled=()=>Boolean(process.env.RESEND_API_KEY&&process.env.EMAIL_FROM);
const mailAddress=(email)=>typeof email==='string'&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)&&email.length<161;
// Web Push: suscripciones privadas por cuenta/dispositivo, almacenadas en /data.
db.exec(`CREATE TABLE IF NOT EXISTS push_subscriptions (
 id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 endpoint TEXT NOT NULL UNIQUE, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS push_outbox (
 id INTEGER PRIMARY KEY, subscription_id INTEGER NOT NULL REFERENCES push_subscriptions(id) ON DELETE CASCADE,
 event_key TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, target TEXT NOT NULL DEFAULT '/?panel=orders',
 status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
 next_attempt_at INTEGER NOT NULL DEFAULT 0,
 UNIQUE(subscription_id,event_key)
);`);
// Crea claves Web Push la primera vez y las conserva en el Volume /data.
// No es necesario copiarlas ni publicarlas en GitHub.
const vapidFile=path.join(DATA,'push-vapid.json');
let vapidKeys=null;
try{
 if(process.env.VAPID_PUBLIC_KEY&&process.env.VAPID_PRIVATE_KEY){
  vapidKeys={publicKey:process.env.VAPID_PUBLIC_KEY,privateKey:process.env.VAPID_PRIVATE_KEY};
 }else if(fs.existsSync(vapidFile)){
  vapidKeys=JSON.parse(fs.readFileSync(vapidFile,'utf8'));
 }else{
  vapidKeys=webpush.generateVAPIDKeys();
  fs.writeFileSync(vapidFile,JSON.stringify(vapidKeys),{flag:'wx',mode:0o600});
 }
 webpush.setVapidDetails('mailto:soporte@emprendemosapp.com',vapidKeys.publicKey,vapidKeys.privateKey);
}catch(e){vapidKeys=null;console.error('Web Push no configurado:',e.message);}
const pushConfigured=()=>Boolean(vapidKeys);
function pushMessage(eventKey,subject){
 const match=/^order:(\d+):([a-z_]+):(customer|seller|driver)$/.exec(eventKey);
 if(match){
  const [,id,state,role]=match;
  const labels={pending_payment:'Pedido creado',paid:'Pedido pagado',preparing:'Pedido en preparación',shipping:'Pedido en camino',doorstep:'Pedido en tu puerta',delivered:'Pedido entregado'};
  if(role==='seller'&&state==='pending_payment')return null; // esperar pago
  if(role==='driver'&&!['shipping','doorstep','delivered'].includes(state))return null;
  return {title:`Emprendemos · ${labels[state]||'Pedido actualizado'}`,body:`Pedido #${id}: consulta su estado en tu cuenta.`,target:'/?panel=orders'};
 }
 if(eventKey.startsWith('new-delivery:'))return {title:'🛵 Nueva entrega disponible',body:subject.replace('Emprendemos · ','')+'. Entra para aceptarla.',target:'/?panel=orders'};
 if(eventKey.startsWith('driver-review:'))return {title:'🛡️ Verificación de identidad',body:'Tu solicitud de repartidor tiene una actualización.',target:'/?panel=main'};
 if(eventKey.startsWith('access:')||eventKey.startsWith('demo-access:'))return {title:'Emprendemos · Estado de tu cuenta',body:'Consulta la actualización de tu acceso.',target:'/?panel=main'};
 if(eventKey.startsWith('rating:'))return {title:'⭐ Nueva calificación',body:'Recibiste una opinión de un cliente.',target:'/?panel=main'};
 if(eventKey.startsWith('incident:'))return {title:'Actualización de reporte',body:'Tu reporte recibió una respuesta.',target:'/?panel=orders'};
 if(eventKey.startsWith('identity-request:'))return {title:'🛡️ Solicitud de verificación',body:'Recibimos tus documentos para revisión.',target:'/?panel=main'};
 if(eventKey.startsWith('report:')||eventKey.startsWith('identity-report:')||eventKey.startsWith('new-account:'))return {title:'Emprendemos · Aviso de operación',body:'Hay una nueva solicitud o reporte para revisar.',target:'/?panel=main'};
 return null;
}
function queueRolePush(userId,eventKey,subject){
 if(!pushConfigured())return;
 const message=pushMessage(eventKey,subject);
 if(!message)return;
 const subs=db.prepare('SELECT id FROM push_subscriptions WHERE user_id=?').all(userId);
 const insert=db.prepare('INSERT OR IGNORE INTO push_outbox(subscription_id,event_key,title,body,target) VALUES(?,?,?,?,?)');
 for(const sub of subs)insert.run(sub.id,eventKey,message.title,message.body,message.target);
}
let processingPush=false;
async function deliverPush(){
 if(processingPush||!pushConfigured())return;
 processingPush=true;
 try{
  const items=db.prepare(`SELECT q.*,s.endpoint,s.p256dh,s.auth FROM push_outbox q
   JOIN push_subscriptions s ON s.id=q.subscription_id
   WHERE q.status='pending' AND q.next_attempt_at<=? ORDER BY q.id LIMIT 20`).all(Date.now());
  for(const item of items){
   try{
    await webpush.sendNotification({endpoint:item.endpoint,keys:{p256dh:item.p256dh,auth:item.auth}},
     JSON.stringify({title:item.title,body:item.body,url:item.target,tag:item.event_key}),{TTL:3600,timeout:10000});
    db.prepare("UPDATE push_outbox SET status='sent' WHERE id=?").run(item.id);
   }catch(error){
    if(error.statusCode===404||error.statusCode===410){
     db.prepare('DELETE FROM push_subscriptions WHERE id=?').run(item.subscription_id);
    }else{
     const attempts=item.attempts+1;
     db.prepare("UPDATE push_outbox SET attempts=?,next_attempt_at=?,status=? WHERE id=?")
       .run(attempts,Date.now()+Math.min(3600000,60000*2**Math.min(attempts,6)),attempts>=8?'failed':'pending',item.id);
     console.error('Error Web Push:',error.statusCode||error.message);
    }
   }
  }
 }finally{processingPush=false;}
}
const pushWorker=setInterval(()=>deliverPush().catch(e=>console.error('Error del trabajador Web Push:',e.message)),15000);
pushWorker.unref();
APP.get('/api/push/config',auth,(req,res)=>res.json({enabled:pushConfigured(),publicKey:pushConfigured()?vapidKeys.publicKey:null}));
APP.post('/api/push/subscribe',auth,(req,res)=>{
 if(!pushConfigured())return fail(res,503,'Notificaciones pendientes de configurar en Railway.');
 const sub=req.body?.subscription;
 if(typeof sub?.endpoint!=='string'||sub.endpoint.length>2048||!/^https:\/\//.test(sub.endpoint)
  ||!/^[-_A-Za-z0-9]{40,200}$/.test(sub.keys?.p256dh||'')||!/^[-_A-Za-z0-9]{10,100}$/.test(sub.keys?.auth||''))
  return fail(res,400,'Suscripción de notificaciones inválida.');
 db.prepare(`INSERT INTO push_subscriptions(user_id,endpoint,p256dh,auth) VALUES(?,?,?,?)
 ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id,p256dh=excluded.p256dh,auth=excluded.auth`).run(req.user.id,sub.endpoint,sub.keys.p256dh,sub.keys.auth);
 res.json({ok:true});
});
APP.post('/api/push/test',auth,(req,res)=>{
 if(!pushConfigured())return fail(res,503,'Servicio de notificaciones no disponible.');
 const eventKey='push-test:'+crypto.randomUUID();
 const subs=db.prepare('SELECT id FROM push_subscriptions WHERE user_id=?').all(req.user.id);
 for(const sub of subs)db.prepare('INSERT OR IGNORE INTO push_outbox(subscription_id,event_key,title,body,target) VALUES(?,?,?,?,?)')
   .run(sub.id,eventKey,'🔔 Prueba de Emprendemos','¡Las notificaciones están funcionando en tu dispositivo!','/?panel=main');
 res.json({ok:true,devices:subs.length});
});
APP.post('/api/push/unsubscribe',auth,(req,res)=>{
 const endpoint=req.body?.endpoint;
 if(typeof endpoint==='string'&&endpoint.length<=2048)
  db.prepare('DELETE FROM push_subscriptions WHERE endpoint=? AND user_id=?').run(endpoint,req.user.id);
 res.json({ok:true});
});

function queueEmail(userId,eventKey,subject,body){
 queueRolePush(userId,eventKey,subject);
 if(!mailEnabled())return;
 const u=db.prepare('SELECT email FROM users WHERE id=?').get(userId);
 if(!mailAddress(u?.email))return;
 db.prepare('INSERT OR IGNORE INTO email_outbox(user_id,recipient,subject,body,event_key) VALUES(?,?,?,?,?)')
   .run(userId,u.email,subject.slice(0,160),body.slice(0,2000),eventKey);
}
function notifyOperator(eventKey,subject,body){
 const u=db.prepare("SELECT id FROM users WHERE role='operator'").all();
 for(const x of u)queueEmail(x.id,eventKey+':'+x.id,subject,body);
}
const siteUrl=(process.env.APP_BASE_URL||'https://emprendemosapp.com').replace(/\/+$/,'');
const notice=(text)=>text+'\n\nConsulta los detalles iniciando sesión en Emprendemos: '+siteUrl+'\nSi no reconoces esta actividad, contacta al equipo de Emprendemos.';
function orderNotice(id,status){
 const o=db.prepare('SELECT customer_id,seller_id,driver_id FROM orders WHERE id=?').get(id);
 if(!o)return;
 const labels={pending_payment:'Pedido registrado: pendiente de pago',paid:'Pedido pagado',preparing:'Pedido en proceso',shipping:'Pedido en envío',doorstep:'Pedido en tu puerta',delivered:'Pedido entregado'};
 const label=labels[status]||'Actualización de pedido';
 for(const [role,userId] of [['customer',o.customer_id],['seller',o.seller_id],['driver',o.driver_id]]){
  if(userId)queueEmail(userId,'order:'+id+':'+status+':'+role,`Emprendemos · Pedido #${id}: ${label}`,notice(`El pedido #${id} cambió a: ${label}.`));
 }
}
// Avisos para nuevas entregas. Sin exponer domicilio ni datos del cliente.
// Clave unica por pedido/repartidor: no genera avisos duplicados al reintentar.
function notifyAvailableDrivers(orderId){
 availability.sync();
 const order=db.prepare(`SELECT o.id,o.delivery_colony,s.business_name
  FROM orders o JOIN users s ON s.id=o.seller_id
  WHERE o.id=? AND o.status='ready' AND o.driver_id IS NULL`).get(orderId);
 if(!order)return;
 const drivers=db.prepare(`SELECT u.id FROM users u
  JOIN driver_verifications v ON v.driver_id=u.id
  JOIN driver_vehicles m ON m.driver_id=u.id
  JOIN work_shifts j ON j.user_id=u.id AND j.ended_at IS NULL
  WHERE u.role='driver' AND u.access_status='active'
   AND v.status='approved' AND v.photo_file IS NOT NULL AND v.document_file IS NOT NULL`).all();
 for(const driver of drivers){
  queueEmail(driver.id,`new-delivery:${orderId}:driver:${driver.id}`,
   `Emprendemos · Nueva entrega disponible #${orderId}`,
   notice(`¡Hay una nueva entrega disponible!\n\nPedido #${orderId}\nNegocio: ${order.business_name||'Emprendemos'}\nColonia de entrega: ${order.delivery_colony||'No proporcionada'}\n\nIngresa a tu cuenta para consultar y aceptar la entrega. La dirección del cliente se muestra después de aceptarla.`));
 }
}
function queueRegistration(id,role){
 const label={customer:'cliente',seller:'vendedor',driver:'repartidor'}[role]||'usuario';
 queueEmail(id,'register:'+id,'Bienvenido a Emprendemos',notice(`Tu cuenta de ${label} se registró correctamente. ${role==='customer'?'Ya puedes explorar productos.':'La activación de acceso y, cuando corresponda, la revisión de identidad se gestionan desde tu cuenta.'}`));
 notifyOperator('new-account:'+id,'Emprendemos · Nuevo registro',notice(`Se registró una nueva cuenta de ${label} (#${id}).`));
}
let processingMail=false;
async function deliverPendingEmail(){
 if(processingMail||!mailEnabled())return;
 processingMail=true;
 try{
  const pending=db.prepare("SELECT * FROM email_outbox WHERE status='pending' AND next_attempt_at <= ? ORDER BY id LIMIT 10").all(Date.now());
  for(const item of pending){
   try{
    const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),10000);
    let resp;
    try{resp=await fetch('https://api.resend.com/emails',{
      method:'POST',signal:controller.signal,
      headers:{Authorization:`Bearer ${process.env.RESEND_API_KEY}`,'Content-Type':'application/json','User-Agent':'emprendemos/1.0','Idempotency-Key':`emprendemos-notice-${item.id}`},
      body:JSON.stringify({from:process.env.EMAIL_FROM,to:[item.recipient],subject:item.subject,text:item.body})
    });}finally{clearTimeout(timer);}
    if(resp.ok){db.prepare("UPDATE email_outbox SET status='sent',sent_at=CURRENT_TIMESTAMP,last_error=NULL WHERE id=?").run(item.id);}
    else {const body=(await resp.text()).slice(0,200);throw new Error(`HTTP ${resp.status}: ${body}`);}
   }catch(error){
    const attempts=item.attempts+1;
    const retry=Date.now()+Math.min(3600000,60000*2**Math.min(attempts,6));
    db.prepare('UPDATE email_outbox SET attempts=?,next_attempt_at=?,last_error=?,status=? WHERE id=?')
      .run(attempts,retry,String(error.message).slice(0,250),attempts>=8?'failed':'pending',item.id);
    console.error('No se pudo enviar aviso por correo #'+item.id, String(error.message).slice(0,180));
   }
  }
 }finally{processingMail=false;}
}
const mailWorker=setInterval(()=>{deliverPendingEmail().catch(e=>console.error('Error del trabajador de correos',e.message));},15000);
mailWorker.unref();
const orderFull=id=>{const o=db.prepare(`SELECT o.*,s.business_name AS seller_name,s.business_address AS seller_address,s.business_lat AS seller_lat,s.business_lng AS seller_lng,c.name AS customer_name,d.name AS driver_name FROM orders o JOIN users s ON o.seller_id=s.id JOIN users c ON o.customer_id=c.id LEFT JOIN users d ON o.driver_id=d.id WHERE o.id=?`).get(id);if(!o)return null;return {...o,driver_verified:o.driver_id?isVerified(o.driver_id):false,driver_vehicle:o.driver_id?vehicle(o.driver_id):null,items:db.prepare('SELECT name,qty,unit_price_cents FROM order_items WHERE order_id=?').all(id),rated:!!db.prepare('SELECT id FROM ratings WHERE order_id=?').get(id)};};


APP.post('/api/driver/vehicle',auth,only('driver'),(req,res)=>{
 const v=vehicleValues(req.body);if(!v)return fail(res,400,'Completa marca, modelo, color y placa válida de tu motocicleta.');
 const old=vehicle(req.user.id);
 const changed=!old||['brand','model','color','plate'].some(k=>old[k]!==v[k]);
 const fn=db.transaction(()=>{
  saveVehicle(req.user.id,v);
  if(changed&&old){db.prepare("UPDATE driver_verifications SET status='pending',note='Datos de motocicleta actualizados; requiere nueva revisión.',updated_at=CURRENT_TIMESTAMP WHERE driver_id=?").run(req.user.id);queueEmail(req.user.id,'vehicle:'+req.user.id+':'+Date.now(),'Emprendemos · Motocicleta actualizada',notice('Se actualizaron los datos de tu motocicleta. Tu verificación puede requerir una nueva revisión.'));}
 });fn();availability.sync();res.json({ok:true,vehicle:v,review_required:changed&&!!old});
});
// Registro de fotografía de rostro y documento (ambos privados). Solicitud pendiente hasta revisión humana.
APP.post('/api/driver/identity',auth,only('driver'),(req,res,next)=>{
 idUpload.fields([{name:'face',maxCount:1},{name:'document',maxCount:1}])(req,res,err=>{
  if(!err)return next();
  if(err instanceof multer.MulterError){
   const message=err.code==='LIMIT_FILE_SIZE'?'Cada imagen debe pesar como máximo 3 MB.':
    err.code==='LIMIT_FILE_COUNT'?'Debes enviar solo dos imágenes (rostro e identificación).':
    err.code==='LIMIT_UNEXPECTED_FILE'?'Selecciona una foto del rostro y una identificación, una en cada campo.':
    'No se pudieron recibir las imágenes. Intenta de nuevo.';
   return fail(res,400,message);
  }
  return fail(res,400,'No se pudieron procesar las imágenes. Revisa los archivos e intenta de nuevo.');
 });
},(req,res)=>{
 if(!vehicle(req.user.id))return fail(res,400,'Primero registra los datos de tu motocicleta.');
 const face=req.files?.face?.[0],document=req.files?.document?.[0];
 if(!face||!document)return fail(res,400,'Necesitamos una foto de rostro y una identificación para solicitar revisión.');
 let fp,dp;try{fp=savePrivate(face.buffer);dp=savePrivate(document.buffer);}catch(e){if(fp)fs.rmSync(path.join(ID_DIR,fp),{force:true});return fail(res,400,e.message);}
 const old=db.prepare('SELECT * FROM driver_verifications WHERE driver_id=?').get(req.user.id);
 db.prepare(`INSERT INTO driver_verifications(driver_id,photo_file,document_file,status,note,reviewed_at,reviewed_by,updated_at)
 VALUES(?,?,?,'pending','',NULL,NULL,CURRENT_TIMESTAMP)
 ON CONFLICT(driver_id) DO UPDATE SET photo_file=excluded.photo_file,document_file=excluded.document_file,status='pending',note='',reviewed_at=NULL,reviewed_by=NULL,updated_at=CURRENT_TIMESTAMP`).run(req.user.id,fp,dp);
 availability.sync();
 for(const f of [old?.photo_file,old?.document_file])if(f)fs.rmSync(path.join(ID_DIR,f),{force:true});
 queueEmail(req.user.id,'identity-request:'+req.user.id+':'+Date.now(),'Emprendemos · Verificación recibida',notice('Recibimos tu solicitud de revisión de identidad. Te avisaremos cuando se revise.'));notifyOperator('identity-request:'+req.user.id+':'+Date.now(),'Emprendemos · Identidad pendiente',notice('Hay una solicitud nueva de verificación de repartidor que necesita revisión.'));res.json({verification:verification(req.user.id),note:'Solicitud recibida; un operador debe revisarla.'});
});
APP.get('/api/driver/photo/:id',auth,(req,res)=>{
 const driverId=Number(req.params.id);if(!Number.isSafeInteger(driverId))return fail(res,404,'No existe.');
 const permitted=req.user.role==='operator'||(req.user.role==='driver'&&req.user.id===driverId)||
 (req.user.role==='customer'&&!!db.prepare('SELECT 1 FROM orders WHERE customer_id=? AND driver_id=? LIMIT 1').get(req.user.id,driverId));
 if(!permitted)return fail(res,403,'Sin acceso a esta foto.');
 const v=db.prepare('SELECT photo_file,status FROM driver_verifications WHERE driver_id=?').get(driverId);
 if(!v?.photo_file||(req.user.role==='customer'&&v.status!=='approved'))return fail(res,404,'Fotografía no disponible.');
 const file=path.join(ID_DIR,path.basename(v.photo_file));if(!fs.existsSync(file))return fail(res,404,'Fotografía no disponible.');
 res.setHeader('Cache-Control','private, no-store');res.setHeader('X-Content-Type-Options','nosniff');res.type(path.extname(file)==='.png'?'png':path.extname(file)==='.webp'?'webp':'jpeg');res.sendFile(file);
});
APP.get('/api/operator/driver-document/:id',auth,only('operator'),(req,res)=>{
 const v=db.prepare('SELECT document_file FROM driver_verifications WHERE driver_id=?').get(req.params.id);
 if(!v?.document_file)return fail(res,404,'Identificación no disponible.');const file=path.join(ID_DIR,path.basename(v.document_file));if(!fs.existsSync(file))return fail(res,404,'No disponible.');
 res.setHeader('Cache-Control','private, no-store');res.setHeader('X-Content-Type-Options','nosniff');res.type(path.extname(file)==='.png'?'png':path.extname(file)==='.webp'?'webp':'jpeg');res.sendFile(file);
});
APP.post('/api/orders/:id/identity-report',auth,only('customer'),(req,res)=>{
 const o=db.prepare('SELECT * FROM orders WHERE id=? AND customer_id=? AND driver_id IS NOT NULL').get(req.params.id,req.user.id);
 if(!o)return fail(res,404,'Pedido no encontrado.');
 const already=db.prepare("SELECT 1 FROM incidents WHERE order_id=? AND reporter_id=? AND reason LIKE 'IDENTIDAD:%'").get(o.id,req.user.id);
 if(already)return fail(res,409,'Ya reportaste una diferencia de identidad en este pedido.');
 const labels={different:'La persona no coincide con la fotografía',substitute:'Llegó otra persona en su lugar',refused:'Se negó a identificarse',unsafe:'Me sentí inseguro durante la entrega'};
 const category=req.body?.category,details=normalize(req.body?.details);
 if(!Object.hasOwn(labels,category)||details.length<10||details.length>500)return fail(res,400,'Selecciona el motivo y describe lo ocurrido (10 a 500 caracteres).');
 db.prepare('INSERT INTO incidents(order_id,driver_id,reporter_id,reason) VALUES(?,?,?,?)').run(o.id,o.driver_id,req.user.id,'IDENTIDAD: '+labels[category]+' — '+details);
 notifyOperator('identity-report:'+o.id+':'+req.user.id,'Emprendemos · Reporte de identidad',notice(`Se recibió un reporte de identidad del pedido #${o.id}. Revísalo en el panel de operación.`));res.json({ok:true,note:'Reporte enviado a revisión humana.'});
});
APP.patch('/api/operator/driver/:id/profile',auth,only('operator'),(req,res)=>{
 const id=Number(req.params.id);
 if(!Number.isSafeInteger(id)||id<1)return fail(res,400,'Identificador de repartidor no válido.');
 const driver=db.prepare("SELECT id FROM users WHERE id=? AND role='driver' AND deleted_at IS NULL").get(id);
 if(!driver)return fail(res,404,'Repartidor no encontrado.');
 const name=short(req.body?.name,100);
 const email=normalize(req.body?.email).toLowerCase();
 const phone=short(req.body?.phone,30);
 const v=vehicleValues(req.body);
 const password=typeof req.body?.password==='string'?req.body.password:'';
 if(name.length<2)return fail(res,400,'El nombre debe tener al menos 2 caracteres.');
 if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||email.length>160)return fail(res,400,'Correo electrónico no válido.');
 if(phone.length<8)return fail(res,400,'El teléfono debe tener al menos 8 caracteres.');
 if(!v)return fail(res,400,'Completa marca, modelo, color y placa válida de la motocicleta.');
 if(password&&(password.length<10||Buffer.byteLength(password,'utf8')>72))return fail(res,400,'La contraseña debe tener al menos 10 caracteres y máximo 72 bytes.');
 if(db.prepare('SELECT 1 FROM users WHERE email=? AND id<>? AND deleted_at IS NULL').get(email,id))return fail(res,409,'Ese correo ya está registrado en otra cuenta.');
 const oldVehicle=vehicle(id);
 const vehicleChanged=!oldVehicle||['brand','model','color','plate'].some(k=>String(oldVehicle[k]||'')!==String(v[k]||''));
 try{
  const update=db.transaction(()=>{
   const changed=db.prepare('UPDATE users SET name=?,email=?,phone=? WHERE id=? AND role=?').run(name,email,phone,id,'driver');
   if(changed.changes!==1)throw new Error('USER_UPDATE_FAILED');
   saveVehicle(id,v);
   if(password){
    const hashed=bcrypt.hashSync(password,12);
    const pw=db.prepare('UPDATE users SET password_hash=? WHERE id=? AND role=?').run(hashed,id,'driver');
    if(pw.changes!==1)throw new Error('PASSWORD_UPDATE_FAILED');
   }
   if(vehicleChanged&&oldVehicle){
    db.prepare("UPDATE driver_verifications SET status='pending',note='Datos de motocicleta actualizados por administración; requiere nueva revisión.',reviewed_at=NULL,reviewed_by=NULL,updated_at=CURRENT_TIMESTAMP WHERE driver_id=?").run(id);
   }
  });
  update();
 }catch(err){
  console.error('ADMIN_DRIVER_PROFILE_UPDATE_FAILED',err);
  return fail(res,500,'No se pudieron guardar los cambios. Revisa los datos e inténtalo nuevamente.');
 }
 availability.sync();
 const saved=db.prepare('SELECT id,name,email,phone FROM users WHERE id=? AND role=?').get(id,'driver');
 const savedVehicle=vehicle(id);
 if(!saved||!savedVehicle||saved.name!==name||saved.email!==email||saved.phone!==phone||['brand','model','color','plate'].some(k=>savedVehicle[k]!==v[k])){
  return fail(res,500,'El servidor no pudo verificar que todos los datos quedaran guardados.');
 }
 res.json({ok:true,driver:saved,vehicle:savedVehicle,vehicle_review_required:vehicleChanged&&!!oldVehicle,password_changed:!!password});
});
APP.post('/api/operator/driver-review/:id',auth,only('operator'),(req,res)=>{
 const status=req.body?.status,note=short(req.body?.note,300);
 if(!['approved','changes_requested','rejected'].includes(status))return fail(res,400,'Estado incorrecto.');
 const v=db.prepare('SELECT * FROM driver_verifications WHERE driver_id=?').get(req.params.id);
 if(!v?.photo_file||!v?.document_file)return fail(res,409,'Faltan imágenes para revisar.');
 if(status==='approved'&&!vehicle(Number(req.params.id)))return fail(res,409,'El repartidor debe completar los datos de motocicleta antes de su aprobación.');
 db.prepare('UPDATE driver_verifications SET status=?,note=?,reviewed_at=CURRENT_TIMESTAMP,reviewed_by=?,updated_at=CURRENT_TIMESTAMP WHERE driver_id=?').run(status,note,req.user.id,req.params.id);
 availability.sync();
 queueEmail(Number(req.params.id),'driver-review:'+req.params.id+':'+status+':'+Date.now(),'Emprendemos · Estado de verificación',notice(`Tu solicitud de identidad cambió a: ${status}. Revisa tu cuenta para más detalles.`));res.json({ok:true});
});
// MERCADO PAGO: Checkout Pro + Orders API.
// Cada servicio Railway usa sus propias variables y su propia base/volumen.
// Staging: PAYMENTS_MODE=test + MERCADOPAGO_TEST_MODE=true.
// Producción: PAYMENTS_MODE=production + MERCADOPAGO_TEST_MODE=false.
const mpMode=()=>{
 const mode=String(process.env.PAYMENTS_MODE||'test').toLowerCase();
 if(mode==='production' && process.env.MERCADOPAGO_TEST_MODE==='false') return 'production';
 if(mode==='test' && process.env.MERCADOPAGO_TEST_MODE==='true') return 'test';
 return 'disabled';
};
const mpEnabled=()=>mpMode()!=='disabled'&&Boolean(process.env.MERCADOPAGO_ACCESS_TOKEN)&&Boolean(process.env.MERCADOPAGO_WEBHOOK_SECRET);
const mpIsTest=()=>mpMode()==='test';
const mpTable=()=>mpIsTest()?'mp_test_orders':'mp_live_orders';
const mpMoney=c=>(c/100).toFixed(2);
const mpReference=id=>`emprendemos-${mpIsTest()?'test':'live'}-${id}`;
// Tablas aditivas: el historial de pruebas y el de producción nunca se mezclan.
const mpTableSql=table=>`CREATE TABLE IF NOT EXISTS ${table} (
 order_id INTEGER PRIMARY KEY REFERENCES orders(id),
 idempotency_key TEXT NOT NULL UNIQUE,
 mp_order_id TEXT UNIQUE,
 checkout_url TEXT,
 last_status TEXT NOT NULL DEFAULT 'pending',
 last_error TEXT,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);`;
db.exec(mpTableSql('mp_test_orders'));
db.exec(mpTableSql('mp_live_orders'));
function mpRecord(orderId){return db.prepare(`SELECT * FROM ${mpTable()} WHERE order_id=?`).get(orderId);}
async function mpRequest(resource,options={}){
 const controller=new AbortController();const timeout=setTimeout(()=>controller.abort(),12000);
 try{
  const resp=await fetch('https://api.mercadopago.com/v1/orders'+resource,{
   ...options, signal:controller.signal,
   headers:{'Authorization':`Bearer ${process.env.MERCADOPAGO_ACCESS_TOKEN}`,'Content-Type':'application/json','Accept':'application/json',...(options.headers||{})}
  });
  const raw=await resp.text();let data;try{data=JSON.parse(raw);}catch{data={};}
  if(!resp.ok){console.error('Mercado Pago respondió HTTP',resp.status,String(data?.message||data?.error||'').slice(0,150));throw new Error('Mercado Pago no pudo completar la solicitud. Revisa credenciales y Logs.');}
  return data;
 }finally{clearTimeout(timeout);}
}
async function mpReconcile(localOrderId,remoteId){
 if(!mpEnabled())throw new Error('Mercado Pago no está configurado correctamente.');
 if(!/^ORD[A-Z0-9]{12,75}$/i.test(remoteId||''))throw new Error('ID remoto inválido.');
 const table=mpTable();
 const local=db.prepare(`SELECT o.*,m.mp_order_id FROM orders o JOIN ${table} m ON m.order_id=o.id WHERE o.id=?`).get(localOrderId);
 if(!local||local.mp_order_id!==remoteId)throw new Error('La orden no corresponde al pedido.');
 if(local.test_archived)return {paid:false,orderStatus:local.status,mpStatus:'test_archived'};
 const remote=await mpRequest('/'+encodeURIComponent(remoteId));
 const expected=mpReference(localOrderId);
 const expectedAmount=mpMoney(local.subtotal_cents+local.delivery_fee_cents);
 if(String(remote.id)!==remoteId||remote.external_reference!==expected||String(remote.total_amount)!==expectedAmount||
     (remote.currency&&remote.currency!=='MXN')||remote.type!=='online'){
  console.error('Discrepancia de orden Mercado Pago',localOrderId);throw new Error('No coinciden los datos de la orden. Requiere revisión.');
 }
 const accredited=remote.status==='processed'&&remote.status_detail==='accredited'&&String(remote.total_paid_amount)===expectedAmount;
 db.prepare(`UPDATE ${table} SET last_status=?,last_error=NULL,updated_at=CURRENT_TIMESTAMP WHERE order_id=?`).run(String(remote.status||'unknown').slice(0,60),localOrderId);
 if(accredited){
  const updated=db.prepare("UPDATE orders SET status='paid',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending_payment'").run(localOrderId);
  db.prepare(`INSERT INTO payment_records(order_id,provider,method,status,amount_cents,provider_reference,updated_at)
   VALUES(?,'Mercado Pago','mercadopago','paid',?,?,CURRENT_TIMESTAMP)
   ON CONFLICT(order_id) DO UPDATE SET status='paid',provider_reference=excluded.provider_reference,updated_at=CURRENT_TIMESTAMP`)
   .run(localOrderId,local.subtotal_cents+local.delivery_fee_cents,remoteId);
  if(updated.changes)orderNotice(localOrderId,'paid');
 }
 return {paid:accredited,orderStatus:db.prepare('SELECT status FROM orders WHERE id=?').get(localOrderId)?.status,mpStatus:remote.status};
}
const mpCreating=new Set();
APP.post('/api/orders/:id/mercadopago',auth,only('customer'),active,async(req,res)=>{
 if(!mpEnabled())return fail(res,503,'Mercado Pago no está configurado para este entorno.');
 const id=Number(req.params.id);
 if(!Number.isSafeInteger(id)||id<1)return fail(res,400,'Pedido inválido.');
 const o=db.prepare("SELECT o.*,u.email FROM orders o JOIN users u ON u.id=o.customer_id WHERE o.id=? AND o.customer_id=?").get(id,req.user.id);
 if(!o||o.status!=='pending_payment')return fail(res,409,'Este pedido no está pendiente de pago.');
 // No se crean nuevos enlaces fuera de jornada. Enlaces ya emitidos y conciliaciones se conservan.
 const previousCheckout=mpRecord(id);
 if(!(previousCheckout?.checkout_url&&previousCheckout?.mp_order_id)&&!availability.isActive(o.seller_id))return fail(res,409,'El negocio no está recibiendo pedidos. Podrás pagar cuando vuelva a estar disponible.');
 if(mpCreating.has(id))return fail(res,409,'Ya estamos preparando el enlace. Reintenta en unos segundos.');
 mpCreating.add(id);
 try{
  const table=mpTable();
  db.prepare(`INSERT OR IGNORE INTO ${table}(order_id,idempotency_key) VALUES(?,?)`).run(id,crypto.randomUUID());
  let record=mpRecord(id);
  if(record.checkout_url&&record.mp_order_id){
   const result=await mpReconcile(id,record.mp_order_id);
   if(result.paid)return res.json({paid:true});
   return res.json({checkout_url:record.checkout_url,test:mpIsTest(),mode:mpMode()});
  }
  const total=o.subtotal_cents+o.delivery_fee_cents;
  if(!Number.isSafeInteger(total)||total<=0)return fail(res,400,'Total inválido.');
  const body={
    type:'online',processing_mode:'manual',capture_mode:'automatic_async',
    total_amount:mpMoney(total),external_reference:mpReference(id),
    payer:{email:o.email},
    items:[{title:`Pedido #${id} en Emprendemos`,unit_price:mpMoney(total),quantity:1}],
    config:{online:{success_url:`${siteUrl}/?mp_return=success&panel=orders`,failure_url:`${siteUrl}/?mp_return=failure&panel=orders`,pending_url:`${siteUrl}/?mp_return=pending&panel=orders`,auto_return:'all'}}
  };
  const remote=await mpRequest('',{method:'POST',headers:{'X-Idempotency-Key':record.idempotency_key},body:JSON.stringify(body)});
  const safeUrl=(()=>{try{const u=new URL(remote.checkout_url);return u.protocol==='https:'&&/(^|\.)mercadopago\.com(\.mx)?$/.test(u.hostname)?u.toString():null;}catch{return null;}})();
  if(!/^ORD[A-Z0-9]{12,75}$/i.test(remote.id||'')||!safeUrl)throw new Error('Mercado Pago devolvió una respuesta sin orden o enlace seguro.');
  db.prepare(`UPDATE ${table} SET mp_order_id=?,checkout_url=?,last_status=?,last_error=NULL,updated_at=CURRENT_TIMESTAMP WHERE order_id=?`)
    .run(remote.id,safeUrl,String(remote.status||'created').slice(0,60),id);
  res.json({checkout_url:safeUrl,test:mpIsTest(),mode:mpMode()});
 }catch(e){console.error('Error al crear orden Mercado Pago',e.message);return fail(res,502,'No se pudo generar el enlace de pago. Revisa Railway Logs y Mercado Pago.');}
 finally{mpCreating.delete(id);}
});
APP.get('/api/orders/:id/mercadopago-status',auth,only('customer'),active,async(req,res)=>{
 const id=Number(req.params.id);const o=db.prepare('SELECT id,test_archived FROM orders WHERE id=? AND customer_id=?').get(id,req.user.id);
 if(!o)return fail(res,404,'Pedido no encontrado.');
 if(o.test_archived)return res.json({paid:false,mpStatus:'test_archived'});
 const m=mpRecord(id);if(!m?.mp_order_id)return res.json({paid:false,mpStatus:'not_started'});
 try{res.json(await mpReconcile(id,m.mp_order_id));}catch(e){console.error('Error consultando orden Mercado Pago',e.message);fail(res,502,'No fue posible verificar el pago. Intenta más tarde.');}
});
function mpSignatureOk(req,id){
 const secret=process.env.MERCADOPAGO_WEBHOOK_SECRET;
 const sig=String(req.get('x-signature')||'');const requestId=String(req.get('x-request-id')||'');
 if(!secret||!requestId||!id||!/^ORD[A-Z0-9]{12,75}$/i.test(id))return false;
 const ts=/\bts=([0-9]+)\b/.exec(sig)?.[1],v1=/\bv1=([a-fA-F0-9]{64})\b/.exec(sig)?.[1];
 if(!ts||!v1)return false;
 const t=Number(ts);if(!Number.isFinite(t)||Math.abs(Date.now()-t)>5*60*1000)return false;
 const payload=`id:${id.toLowerCase()};request-id:${requestId};ts:${ts};`;
 const hash=crypto.createHmac('sha256',secret).update(payload).digest('hex');
 return crypto.timingSafeEqual(Buffer.from(hash,'hex'),Buffer.from(v1,'hex'));
}
APP.post('/api/mercadopago/webhook',async(req,res)=>{
 if(!mpEnabled())return res.sendStatus(503);
 const id=String(req.query['data.id']||'');
 if(!mpSignatureOk(req,id))return res.sendStatus(401);
 const record=db.prepare(`SELECT * FROM ${mpTable()} WHERE mp_order_id=?`).get(id);
 if(!record)return res.sendStatus(200);
 try{await mpReconcile(record.order_id,id);return res.sendStatus(200);}
 catch(e){console.error('Webhook Mercado Pago: falla conciliación',e.message);return res.sendStatus(503);}
});
APP.get('/api/config',(req,res)=>res.json({...settings(),mercadopagoTest:mpEnabled()&&mpIsTest(),mercadopagoLive:mpEnabled()&&!mpIsTest(),mercadopagoEnabled:mpEnabled(),mercadopagoMode:mpMode()}));
APP.post('/api/operator/support-whatsapp',auth,only('operator'),(req,res)=>{
 const raw=String(req.body?.phone||'').trim();
 const digits=raw.replace(/\\D/g,'');
 if(raw && (digits.length<10||digits.length>15))return fail(res,400,'Ingresa un número de WhatsApp con código de país, entre 10 y 15 dígitos.');
 db.prepare("INSERT INTO app_settings(key,value) VALUES('support_whatsapp',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=CURRENT_TIMESTAMP").run(digits);
 res.json({ok:true,phone:digits});
});

APP.post('/api/register',authLimit,(req,res)=>{
 const {name,email,password,role,business_name,business_address,phone,hours,home_address}=req.body||{};
 const nm=short(name,70), em=short(email,160).toLowerCase(),pw=typeof password==='string'?password:'';
 if(nm.length<2||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)||pw.length<10||pw.length>128||!roles.includes(role))return fail(res,400,'Revisa nombre, correo, contraseña (mínimo 10 caracteres) y tipo de cuenta.');
 if(role==='seller'&&(short(business_name,100).length<2||short(business_address,250).length<6))return fail(res,400,'Agrega nombre y dirección del negocio.');
 const businessCoords=role==='seller'?businessCoordinates(req.body):null;
 if(role==='seller'&&!businessCoords)return fail(res,400,'Selecciona la ubicación aproximada del negocio en el mapa de Doctor Arroyo.');
 if(typeof phone!=='string'||phone.trim().length>30||!/^[+\d\s().-]+$/.test(phone.trim())||phone.replace(/\D/g,'').length<8||phone.replace(/\D/g,'').length>15)return fail(res,400,'Agrega un teléfono de contacto válido (8 a 15 dígitos).');
 if(role==='customer'&&(short(home_address,250).length<8||typeof home_address!=='string'||home_address.trim().length>250))return fail(res,400,'Agrega tu domicilio completo.');
 const moto=role==='driver'?vehicleValues(req.body):null;
 if(role==='driver'&&!moto)return fail(res,400,'Completa marca, modelo, color y placa válida de tu motocicleta.');
 let registrationAuthorization=null;
 if(role==='seller'||role==='driver'){
  registrationAuthorization=db.prepare("SELECT * FROM registration_authorizations WHERE email=? AND role=? AND consumed_at IS NULL AND revoked_at IS NULL").get(em,role);
  if(!registrationAuthorization)return fail(res,403,'Para completar tu registro como vendedor o repartidor, contacta al administrador de Emprendemos para solicitar tu alta.');
 }
 try {const access=role==='customer'?'active':'pending_payment';
 const createAccount=db.transaction(()=>{
  if(role==='seller'||role==='driver'){
   const valid=db.prepare("SELECT id FROM registration_authorizations WHERE id=? AND email=? AND role=? AND consumed_at IS NULL AND revoked_at IS NULL").get(registrationAuthorization.id,em,role);
   if(!valid)throw new Error('AUTHORIZATION_USED');
  }
  const r=db.prepare(`INSERT INTO users(name,email,password_hash,role,access_status,business_name,business_address,phone,hours,business_lat,business_lng) VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(nm,em,bcrypt.hashSync(pw,12),role,access,role==='seller'?short(business_name,100):null,role==='seller'?short(business_address,250):null,short(phone,30)||null,role==='seller'?short(hours,300)||'Horario por confirmar':null,role==='seller'?businessCoords.lat:null,role==='seller'?businessCoords.lng:null);
  if(role==='seller'||role==='driver'){
   const consumed=db.prepare("UPDATE registration_authorizations SET consumed_at=CURRENT_TIMESTAMP,consumed_user_id=? WHERE id=? AND consumed_at IS NULL AND revoked_at IS NULL").run(r.lastInsertRowid,registrationAuthorization.id);
   if(!consumed.changes)throw new Error('AUTHORIZATION_USED');
  }
  return r;
 });
 const r=createAccount();if(role==='customer'){const code='EMP-'+crypto.randomBytes(4).toString('hex').toUpperCase();db.prepare('UPDATE users SET customer_code=?,home_address=? WHERE id=?').run(code,short(home_address,250),r.lastInsertRowid);}if(role==='driver')saveVehicle(r.lastInsertRowid,moto);session(res,r.lastInsertRowid);queueRegistration(r.lastInsertRowid,role);res.status(201).json({user:userView(db.prepare('SELECT * FROM users WHERE id=?').get(r.lastInsertRowid))});}
 catch(e){if(e.message==='AUTHORIZATION_USED')return fail(res,403,'La autorización ya fue utilizada o revocada. Contacta al administrador.');if(e.code?.startsWith('SQLITE_CONSTRAINT'))return fail(res,409,'Ese correo ya está registrado.');throw e;}
});
APP.post('/api/login',authLimit,(req,res)=>{const em=short(req.body?.email,160).toLowerCase(),pw=req.body?.password;const u=db.prepare('SELECT * FROM users WHERE email=?').get(em);if(!u||typeof pw!=='string'||!bcrypt.compareSync(pw,u.password_hash))return fail(res,401,'Correo o contraseña incorrectos.');session(res,u.id);if(process.env.EMAIL_NOTIFY_LOGINS!=='false')queueEmail(u.id,'login:'+u.id+':'+crypto.randomUUID(),'Emprendemos · Nuevo inicio de sesión',notice('Tu cuenta acaba de iniciar sesión.'));res.json({user:userView(u)});});
APP.post('/api/logout',auth,(req,res)=>{db.prepare('DELETE FROM sessions WHERE token_hash=?').run(tokenHash(req.cookies.emprendemos_session));res.clearCookie('emprendemos_session',{path:'/'});res.json({ok:true});});
APP.get('/api/me',auth,(req,res)=>res.json({user:userView(req.user)}));
APP.patch('/api/customer-profile',auth,only('customer'),(req,res)=>{const {phone,home_address}=req.body||{};if(typeof phone!=='string'||phone.trim().length>30||!/^[+\d\s().-]+$/.test(phone.trim())||phone.replace(/\D/g,'').length<8||phone.replace(/\D/g,'').length>15)return fail(res,400,'Agrega un teléfono válido.');if(typeof home_address!=='string'||home_address.trim().length>250||short(home_address,250).length<8)return fail(res,400,'Agrega tu domicilio completo.');db.prepare('UPDATE users SET phone=?,home_address=? WHERE id=?').run(short(phone,30),short(home_address,250),req.user.id);res.json({user:userView(db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id))});});
APP.patch('/api/profile',auth,(req,res)=>{if(req.user.role!=='seller')return fail(res,403,'Solo vendedores.');const {business_name,business_address,phone,hours}=req.body||{};const coords=businessCoordinates(req.body);if(short(business_name,100).length<2||short(business_address,250).length<6)return fail(res,400,'Nombre y dirección obligatorios.');if(!coords)return fail(res,400,'Selecciona la ubicación aproximada del negocio en el mapa.');db.prepare('UPDATE users SET business_name=?,business_address=?,phone=?,hours=?,business_lat=?,business_lng=? WHERE id=?').run(short(business_name,100),short(business_address,250),short(phone,30),short(hours,300),coords.lat,coords.lng,req.user.id);res.json({ok:true});});
// Solo para pruebas: NO procesa dinero ni confirma transacciones reales.
APP.post('/api/demo-access',auth,only('seller','driver'),(req,res)=>{if(!demo())return fail(res,403,'La pasarela de pago todavía no está configurada.');if(req.user.access_status!=='pending_payment')return fail(res,409,'El acceso ya fue procesado.');db.prepare("UPDATE users SET access_status='active' WHERE id=?").run(req.user.id);queueEmail(req.user.id,'demo-access:'+req.user.id,'Emprendemos · Acceso activado',notice('Tu acceso de demostración fue activado. No se realizó ningún cobro real.'));res.json({ok:true,note:'Acceso de demostración; no se cobró dinero.'});});
// Fotos del vendedor: hasta 5 MB, JPG/PNG/WEBP/GIF, nombres aleatorios y persistencia en DATA_DIR.
const photoUpload=multer({storage:multer.memoryStorage(),limits:{fileSize:5*1024*1024,files:1,fields:0},fileFilter(req,file,cb){if(!['image/jpeg','image/png','image/webp','image/gif'].includes(file.mimetype))return cb(new Error('Elige una foto JPG, PNG, WEBP o GIF.'));cb(null,true);}});
const photoLimit=rateLimit({windowMs:60*60_000,limit:30,standardHeaders:'draft-7',legacyHeaders:false});
function imageExtension(b){if(b.length>=4&&b[0]===0xff&&b[1]===0xd8&&b[2]===0xff)return 'jpg';if(b.length>=8&&b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return 'png';if(b.length>=12&&b.toString('ascii',0,4)==='RIFF'&&b.toString('ascii',8,12)==='WEBP')return 'webp';if(b.length>=6&&['GIF87a','GIF89a'].includes(b.toString('ascii',0,6)))return 'gif';return null;}
APP.post('/api/product-image',auth,only('seller'),active,photoLimit,(req,res,next)=>photoUpload.single('photo')(req,res,e=>{if(e)return fail(res,400,e.code==='LIMIT_FILE_SIZE'?'La imagen supera 5 MB.':e.message);next();}),(req,res)=>{
 if(!req.file)return fail(res,400,'Selecciona una foto.');const ext=imageExtension(req.file.buffer);
 if(!ext)return fail(res,400,'El archivo no es una imagen compatible.');
 const count=db.prepare("SELECT COUNT(*) AS n FROM products WHERE seller_id=? AND photo_url LIKE '/product-images/%'").get(req.user.id).n;
 if(count>=100)return fail(res,409,'Has alcanzado el límite de 100 fotos publicadas.');
 const filename=crypto.randomUUID()+'.'+ext;fs.writeFileSync(path.join(UPLOADS,filename),req.file.buffer,{flag:'wx'});
 res.status(201).json({url:'/product-images/'+filename});
});
const photoUrlOk=u=>!u||/^https:\/\/[^\s]+$/i.test(u)||/^\/product-images\/[a-f0-9-]{36}\.(jpg|png|webp|gif)$/.test(u);
APP.get('/api/sellers',(req,res)=>{const receiving=new Set(availability.catalog().filter(x=>x.receiving).map(x=>x.id));res.json({sellers:db.prepare("SELECT id,business_name,business_address,hours,phone FROM users WHERE role='seller' AND access_status='active' AND deleted_at IS NULL ORDER BY business_name").all().map(x=>({...x,receiving:receiving.has(x.id)}))});});
APP.get('/api/products',(req,res)=>{const receiving=new Set(availability.catalog().filter(x=>x.receiving).map(x=>x.id));res.json({products:db.prepare(`SELECT p.*,u.business_name,u.business_address,u.hours FROM products p JOIN users u ON p.seller_id=u.id WHERE p.available=1 AND u.access_status='active' AND u.deleted_at IS NULL ORDER BY p.id DESC`).all().map(p=>({...p,receiving:receiving.has(p.seller_id)}))});});
APP.get('/api/my-products',auth,only('seller'),(req,res)=>res.json({products:db.prepare('SELECT * FROM products WHERE seller_id=? ORDER BY id DESC').all(req.user.id)}));
APP.post('/api/products',auth,only('seller'),active,(req,res)=>{const {name,description,price_cents,category,photo_url}=req.body||{};const preparation_minutes=Number(req.body?.preparation_minutes??20);if(!Number.isInteger(preparation_minutes)||preparation_minutes<1||preparation_minutes>240)return fail(res,400,'El tiempo de preparación debe estar entre 1 y 240 minutos.');if(short(name,100).length<2||!price(price_cents)||price_cents<=1500)return fail(res,400,'El precio final debe ser mayor a la comisión de $15.00 por unidad.');const u=short(photo_url,500);if(!photoUrlOk(u))return fail(res,400,'La foto debe tener una dirección HTTPS.');const r=db.prepare('INSERT INTO products(seller_id,name,description,price_cents,category,photo_url,preparation_minutes) VALUES(?,?,?,?,?,?,?)').run(req.user.id,short(name,100),short(description,500),price_cents,short(category,40)||'Comida',u,preparation_minutes);res.status(201).json({id:r.lastInsertRowid});});
APP.patch('/api/products/:id',auth,only('seller'),active,(req,res)=>{
 const id=Number(req.params.id);
 const current=db.prepare('SELECT * FROM products WHERE id=? AND seller_id=?').get(id,req.user.id);
 if(!current)return fail(res,404,'Producto no encontrado o no pertenece a tu negocio.');
 const body=req.body||{};
 const name=short(body.name??current.name,100);
 const description=short(body.description??current.description,500);
 const category=short(body.category??current.category,40)||'Comida';
 const priceCents=body.price_cents===undefined?current.price_cents:Number(body.price_cents);
 const prepRaw=body.preparation_minutes===undefined?current.preparation_minutes:Number(body.preparation_minutes);
 const prep=Number(prepRaw);
 const available=body.available===undefined?current.available:(body.available===true||body.available===1||body.available==='1'?1:0);
 const photo=body.photo_url===undefined?current.photo_url:short(body.photo_url,500);
 if(name.length<2)return fail(res,400,'El nombre del producto debe tener al menos 2 caracteres.');
 if(!price(priceCents)||priceCents<=1500)return fail(res,400,'El precio final debe ser mayor a la comisión de $15.00 por unidad.');
 if(!Number.isInteger(prep)||prep<1||prep>240)return fail(res,400,'El tiempo de preparación debe estar entre 1 y 240 minutos.');
 if(!photoUrlOk(photo))return fail(res,400,'La foto debe ser una dirección HTTPS válida.');
 const result=db.prepare('UPDATE products SET name=?,description=?,price_cents=?,category=?,photo_url=?,available=?,preparation_minutes=? WHERE id=? AND seller_id=?')
  .run(name,description,priceCents,category,photo,available,prep,id,req.user.id);
 if(!result.changes)return fail(res,409,'No se pudo guardar el producto. Actualiza la pantalla e inténtalo nuevamente.');
 res.json({ok:true,product:db.prepare('SELECT * FROM products WHERE id=?').get(id)});
});
APP.delete('/api/products/:id',auth,only('seller'),active,(req,res)=>{const r=db.prepare('DELETE FROM products WHERE id=? AND seller_id=?').run(req.params.id,req.user.id);if(!r.changes)return fail(res,404,'Producto no encontrado.');res.json({ok:true});});
APP.post('/api/orders',auth,only('customer'),active,(req,res)=>{
 const {items,notes,delivery_mode,delivery_details,delivery_reference}=req.body||{};const deliveryColony=short(req.body?.delivery_colony,100);
 const allowedDeliveryColonies=['5 de Julio','Alfonso Martinez Dominguez','Doctor Arroyo Centro','El Corazon','El Progreso','Jorge Treviño','La Curva','Las Brisas','Mariano Escobedo','Pintores Mexicanos','Santa cruz','Socrates Rizzo','Socrates Rizzo Sur','Valle de la Purisima','Salida a Linares','La Cochina'];
 if(!allowedDeliveryColonies.includes(deliveryColony))return fail(res,400,'Selecciona una colonia válida de la lista.');
const savedHome=String(req.user.home_address||'').trim();const address=delivery_mode==='home'&&savedHome.length>=8?savedHome:req.body?.address;const contactPhone=short(req.body?.contact_phone||req.user.phone,30);const whatsappPhone=short(req.body?.whatsapp_phone||req.user.phone,30);if(!Array.isArray(items)||!items.length||items.length>30||short(address,250).length<8)return fail(res,400,'Indica productos y dirección de entrega.');if(!/^[+\d\s().-]+$/.test(contactPhone)||contactPhone.replace(/\D/g,'').length<8||contactPhone.replace(/\D/g,'').length>15)return fail(res,400,'Agrega un número de contacto válido (8 a 15 dígitos).');if(!/^[+\d\s().-]+$/.test(whatsappPhone)||whatsappPhone.replace(/\D/g,'').length<8||whatsappPhone.replace(/\D/g,'').length>15)return fail(res,400,'Agrega un número de WhatsApp válido (8 a 15 dígitos).');if(!deliveryColony||deliveryColony.length<2)return fail(res,400,'Indica la colonia de entrega.');if(short(delivery_details,300).length>300||short(delivery_reference,300).length>300)return fail(res,400,'Los detalles y referencias no deben superar 300 caracteres.');
 let seller=null,sum=0;const lines=[];for(const i of items){const id=Number(i.id),q=Number(i.qty);if(!Number.isSafeInteger(id)||!Number.isSafeInteger(q)||q<1||q>20)return fail(res,400,'Cantidad no válida.');const p=db.prepare(`SELECT p.*,u.access_status FROM products p JOIN users u ON p.seller_id=u.id WHERE p.id=? AND p.available=1`).get(id);if(!p||p.access_status!=='active')return fail(res,409,'Un producto ya no está disponible.');if(seller!==null&&seller!==p.seller_id)return fail(res,400,'Cada pedido debe ser de un solo negocio.');if(seller===null&&!availability.isActive(p.seller_id))return fail(res,409,'El negocio no está recibiendo pedidos por el momento.');seller=p.seller_id;sum+=p.price_cents*q;lines.push({p,q});}
 if(sum<=0)return fail(res,400,'El subtotal del pedido no es válido.');if(sum>100000000)return fail(res,400,'Pedido demasiado grande.');const DELIVERY_FEE_CENTS=2500;const create=db.transaction(()=>{const o=db.prepare('INSERT INTO orders(customer_id,seller_id,address,notes,delivery_details,delivery_reference,delivery_colony,contact_phone,whatsapp_phone,subtotal_cents,delivery_fee_cents) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(req.user.id,seller,short(address,250),short(notes,300),short(delivery_details,300),short(delivery_reference,300),deliveryColony,contactPhone,whatsappPhone,sum,DELIVERY_FEE_CENTS);for(const {p,q} of lines)db.prepare('INSERT INTO order_items(order_id,product_id,name,qty,unit_price_cents,preparation_minutes) VALUES(?,?,?,?,?,?)').run(o.lastInsertRowid,p.id,p.name,q,p.price_cents,p.preparation_minutes||20);return o.lastInsertRowid;});const id=create();orderNotice(id,'pending_payment');res.status(201).json({order:orderFull(id)});
});
 APP.delete('/api/orders/:id',auth,only('customer'),active,(req,res)=>{
  const id=Number(req.params.id);
  if(!Number.isSafeInteger(id)||id<1)return fail(res,400,'Pedido no válido.');
  try{
   const result=deleteUnpaidOrder(id,req.user.id);
   if(result.error==='not_found')return fail(res,404,'Pedido no encontrado.');
   if(result.error==='not_deletable')return fail(res,409,'Solo puedes eliminar pedidos pendientes de pago o cancelados.');
   if(result.error==='paid')return fail(res,409,'Este pedido ya tiene un pago registrado y no puede eliminarse.');
   if(result.error==='financial_history')return fail(res,409,'El pedido tiene movimientos incluidos en un corte o liquidación y debe conservarse.');
   return res.json({ok:true,message:'Pedido eliminado.'});
  }catch(e){console.error('Error eliminando pedido del cliente:',e);return fail(res,500,'No se pudo eliminar el pedido. Intenta nuevamente.');}
 });
APP.post('/api/orders/:id/demo-pay',auth,only('customer'),active,(req,res)=>{if(!demo()||mpEnabled())return fail(res,403,'Pago simulado deshabilitado cuando Mercado Pago de prueba está activo.');const o=db.prepare('SELECT * FROM orders WHERE id=? AND customer_id=?').get(req.params.id,req.user.id);if(!o||o.status!=='pending_payment')return fail(res,409,'Pedido no disponible para pagar.');if(!availability.isActive(o.seller_id))return fail(res,409,'El negocio no está recibiendo pedidos.');changeStatus(o.id,'paid');orderNotice(o.id,'paid');res.json({order:orderFull(o.id),note:'Pago simulado: no se efectuó cargo.'});});
APP.get('/api/orders',auth,(req,res)=>{let q,params=[];if(req.user.role==='customer'){q='SELECT id FROM orders WHERE test_archived=0 AND customer_id=? ORDER BY id DESC';params=[req.user.id];}else if(req.user.role==='seller'){q='SELECT id FROM orders WHERE test_archived=0 AND seller_id=? ORDER BY id DESC';params=[req.user.id];}else if(req.user.role==='driver'){q=availability.isActive(req.user.id)?"SELECT id FROM orders WHERE test_archived=0 AND (driver_id=? OR (driver_id IS NULL AND status='ready')) ORDER BY id DESC":"SELECT id FROM orders WHERE test_archived=0 AND driver_id=? ORDER BY id DESC";params=[req.user.id];}else {q='SELECT id FROM orders WHERE test_archived=0 ORDER BY id DESC';}res.json({orders:db.prepare(q).all(...params).map(x=>{const o=orderFull(x.id);if(req.user.role==='driver'&&!o.driver_id){o.address='Dirección visible después de aceptar el pedido';o.customer_name='Cliente';o.notes='';o.delivery_details='';o.delivery_reference='';o.contact_phone='';}return o;})});});
APP.post('/api/orders/:id/prepare',auth,only('seller'),active,(req,res)=>{const o=db.prepare('SELECT * FROM orders WHERE id=? AND seller_id=?').get(req.params.id,req.user.id);if(!o||o.status!=='paid')return fail(res,409,'Solo puedes comenzar pedidos pagados de tu negocio.');changeStatus(o.id,'preparing');orderNotice(o.id,'preparing');res.json({ok:true});}); APP.post('/api/orders/:id/ready',auth,only('seller'),active,(req,res)=>{const o=db.prepare('SELECT * FROM orders WHERE id=? AND seller_id=?').get(req.params.id,req.user.id);if(!o||o.status!=='preparing')return fail(res,409,'Solo puedes marcar como listo un pedido que esté en preparación.');changeStatus(o.id,'ready');orderNotice(o.id,'ready');notifyAvailableDrivers(o.id);res.json({ok:true});});
APP.post('/api/orders/:id/claim',auth,only('driver'),active,(req,res)=>{if(!isVerified(req.user.id))return fail(res,403,'Debes completar la verificación de identidad antes de aceptar entregas.');if(!vehicle(req.user.id))return fail(res,403,'Primero registra los datos de tu motocicleta.');if(!availability.isActive(req.user.id))return fail(res,403,'Inicia tu jornada antes de aceptar entregas.');const r=db.prepare("UPDATE orders SET driver_id=?,status='shipping',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='ready' AND driver_id IS NULL").run(req.user.id,req.params.id);if(!r.changes)return fail(res,409,'Pedido no disponible.');orderNotice(Number(req.params.id),'shipping');res.json({ok:true});});
APP.post('/api/orders/:id/doorstep',auth,only('driver'),active,(req,res)=>{const r=db.prepare("UPDATE orders SET status='doorstep',updated_at=CURRENT_TIMESTAMP WHERE id=? AND driver_id=? AND status='shipping'").run(req.params.id,req.user.id);if(!r.changes)return fail(res,409,'No puedes actualizar este pedido.');orderNotice(Number(req.params.id),'doorstep');res.json({ok:true});});
APP.post('/api/orders/:id/delivered',auth,only('customer'),active,(req,res)=>{
 const o=db.prepare("SELECT * FROM orders WHERE id=? AND customer_id=? AND status='doorstep'").get(req.params.id,req.user.id);
 if(!o)return fail(res,409,'Primero debe aparecer En tu puerta.');
 const soldUnits=db.prepare('SELECT COALESCE(SUM(qty),0) AS units FROM order_items WHERE order_id=?').get(o.id).units;
 const commission=1500*soldUnits,sellerNet=o.subtotal_cents-commission,pay=settings().deliveryPay;
 const fn=db.transaction(()=>{
  changeStatus(o.id,'delivered');
  db.prepare(`INSERT OR IGNORE INTO financial_ledger(order_id,user_id,entry_type,amount_cents,status,description)
   VALUES(?,?,'seller_earning',?,'available','Venta neta después de comisión de $15 por unidad')`).run(o.id,o.seller_id,sellerNet);
  db.prepare(`INSERT OR IGNORE INTO financial_ledger(order_id,user_id,entry_type,amount_cents,status,description)
   VALUES(?,NULL,'platform_commission',?,'available','Comisión Emprendemos: $15.00 por unidad vendida')`).run(o.id,commission);
  if(o.driver_id){
   const configured=Number.isSafeInteger(pay)&&pay>=0;
   db.prepare('INSERT OR IGNORE INTO settlements(order_id,driver_id,amount_cents,status) VALUES(?,?,?,?)')
    .run(o.id,o.driver_id,configured?pay:null,configured?'pending':'unconfigured');
   if(configured)db.prepare(`INSERT OR IGNORE INTO financial_ledger(order_id,user_id,entry_type,amount_cents,status,description)
    VALUES(?,?,'driver_earning',?,'available','Pago de entrega configurado')`).run(o.id,o.driver_id,pay);
  }
 });
 fn();orderNotice(o.id,'delivered');res.json({ok:true,note:'Pedido entregado. La ganancia del vendedor y la comisión de $15 por unidad vendida quedaron registradas; la liquidación requiere un corte del administrador.'});
});
APP.post('/api/orders/:id/rate',auth,only('customer'),(req,res)=>{const stars=Number(req.body?.stars),comment=short(req.body?.comment,400);const o=db.prepare("SELECT * FROM orders WHERE id=? AND customer_id=? AND status='delivered' AND driver_id IS NOT NULL AND test_archived=0").get(req.params.id,req.user.id);if(!o||!Number.isInteger(stars)||stars<1||stars>5)return fail(res,400,'Calificación inválida.');try{db.prepare('INSERT INTO ratings(order_id,driver_id,customer_id,stars,comment) VALUES(?,?,?,?,?)').run(o.id,o.driver_id,req.user.id,stars,comment);queueEmail(o.driver_id,'rating:'+o.id,'Emprendemos · Nueva calificación',notice(`Recibiste una nueva calificación por el pedido #${o.id}.`));res.json({ok:true});}catch(e){if(e.code?.startsWith('SQLITE_CONSTRAINT'))return fail(res,409,'Ya calificaste este pedido.');throw e;}});
APP.post('/api/orders/:id/report',auth,only('customer'),(req,res)=>{const reason=short(req.body?.reason,400);const o=db.prepare("SELECT * FROM orders WHERE id=? AND customer_id=? AND driver_id IS NOT NULL AND test_archived=0").get(req.params.id,req.user.id);if(!o||reason.length<10)return fail(res,400,'Escribe el problema de la entrega.');db.prepare('INSERT INTO incidents(order_id,driver_id,reporter_id,reason) VALUES(?,?,?,?)').run(o.id,o.driver_id,req.user.id,reason);notifyOperator('report:'+o.id+':'+Date.now(),'Emprendemos · Reporte de pedido',notice(`Se recibió un reporte del pedido #${o.id}. Revísalo en el panel.`));res.json({ok:true,note:'Reporte enviado a revisión. No se bloquea automáticamente al repartidor.'});});
// Calificaciones propias del repartidor: sin nombre, correo ni dirección del cliente.
APP.get('/api/driver-reviews',auth,only('driver'),(req,res)=>{
 const reviews=db.prepare(`
  SELECT r.order_id,r.stars,r.comment,r.created_at
  FROM ratings r
  WHERE r.driver_id=?
  ORDER BY r.created_at DESC,r.id DESC
  LIMIT 50
 `).all(req.user.id);
 res.setHeader('Cache-Control','private, no-store');
 res.json({reviews});
});
APP.get('/api/driver-stats',auth,only('driver'),(req,res)=>{const x=db.prepare('SELECT COUNT(*) count,ROUND(AVG(stars),2) average FROM ratings WHERE driver_id=?').get(req.user.id);const incidents=db.prepare("SELECT COUNT(*) count FROM incidents WHERE driver_id=? AND status='confirmed'").get(req.user.id).count;const payments=db.prepare("SELECT COUNT(*) deliveries,COALESCE(SUM(CASE WHEN status='paid' THEN amount_cents ELSE 0 END),0) paid_cents FROM settlements WHERE driver_id=?").get(req.user.id);res.json({stats:{...x,confirmed_incidents:incidents,...payments,review_recommended:(x.count>=5&&x.average<3)||incidents>=2}});});
// Operación humana para seguridad, incidencias y pagos. No se habilita sin credenciales configuradas.
const oe=process.env.OPERATOR_EMAIL?.trim().toLowerCase(),op=process.env.OPERATOR_PASSWORD;
if(oe&&op&&op.length>=12){const existing=db.prepare('SELECT id FROM users WHERE email=?').get(oe);if(!existing)db.prepare("INSERT INTO users(name,email,password_hash,role,access_status) VALUES('Operación',?,?, 'operator','active')").run(oe,bcrypt.hashSync(op,12));}
APP.get('/api/payout-details',auth,only('seller','driver'),(req,res)=>{
 const row=db.prepare('SELECT payout_details_enc FROM users WHERE id=?').get(req.user.id);
 res.setHeader('Cache-Control','private, no-store');
 res.json({details:decryptPayoutDetails(row?.payout_details_enc)||null});
});
APP.patch('/api/payout-details',auth,only('seller','driver'),(req,res)=>{
 const bank=short(req.body?.bank,60);
 const method=req.body?.method==='clabe'?'clabe':req.body?.method==='account'?'account':null;
 const account=String(req.body?.account_number||'').replace(/\D/g,'');
 const confirmation=String(req.body?.account_confirmation||'').replace(/\D/g,'');
 const holder=short(req.body?.account_holder,100);
 if(bank.length<2)return fail(res,400,'Escribe el nombre del banco.');
 if(!method)return fail(res,400,'Selecciona si registrarás CLABE o número de cuenta.');
 if(method==='clabe'&&account.length!==18)return fail(res,400,'La CLABE interbancaria debe tener exactamente 18 dígitos.');
 if(method==='account'&&(account.length<6||account.length>20))return fail(res,400,'El número de cuenta debe tener entre 6 y 20 dígitos.');
 if(confirmation!==account)return fail(res,400,'La confirmación no coincide con el número de cuenta o CLABE.');
 if(holder.length<3)return fail(res,400,'Escribe el nombre completo del titular de la cuenta.');
 const details={bank,method,account_number:account,account_holder:holder,updated_at:new Date().toISOString()};
 db.prepare('UPDATE users SET payout_details_enc=? WHERE id=? AND role IN (?,?)').run(encryptPayoutDetails(details),req.user.id,'seller','driver');
 res.setHeader('Cache-Control','private, no-store');res.json({ok:true,details});
});
APP.get('/api/my-finances',auth,only('seller','driver'),active,(req,res)=>{
 const rows=db.prepare(`SELECT
  COALESCE(SUM(CASE WHEN status='available' THEN amount_cents ELSE 0 END),0) AS available_cents,
  COALESCE(SUM(CASE WHEN status='in_cut' THEN amount_cents ELSE 0 END),0) AS in_cut_cents,
  COALESCE(SUM(CASE WHEN status='settled' THEN amount_cents ELSE 0 END),0) AS settled_cents,
  COALESCE(SUM(amount_cents),0) AS total_cents,COUNT(*) AS movements
  FROM financial_ledger WHERE user_id=? AND entry_type IN ('seller_earning','driver_earning')`).get(req.user.id);
 const history=db.prepare(`SELECT l.order_id,l.entry_type,l.amount_cents,l.status,l.created_at,
  i.id AS cut_item_id,i.cut_id,i.status AS payment_status,i.paid_at,
  i.proof_file IS NOT NULL AS has_proof,i.proof_name
  FROM financial_ledger l LEFT JOIN financial_cut_items i ON i.ledger_id=l.id
  WHERE l.user_id=? ORDER BY l.id DESC LIMIT 50`).all(req.user.id);
 res.setHeader('Cache-Control','private, no-store');res.json({finance:rows,history,commission_cents:1500,commission_per_unit_cents:1500});
});

APP.get('/api/operator/launch-cleanup/preview',auth,only('operator'),(req,res)=>{
 const counts={
  customers:db.prepare("SELECT COUNT(*) n FROM users WHERE role='customer'").get().n,
  drivers:db.prepare("SELECT COUNT(*) n FROM users WHERE role='driver'").get().n,
  orders:db.prepare("SELECT COUNT(*) n FROM orders WHERE customer_id IN (SELECT id FROM users WHERE role='customer') OR driver_id IN (SELECT id FROM users WHERE role='driver')").get().n,
  products:db.prepare("SELECT COUNT(*) n FROM products").get().n,
  sellers:db.prepare("SELECT COUNT(*) n FROM users WHERE role='seller'").get().n,
  operators:db.prepare("SELECT COUNT(*) n FROM users WHERE role='operator'").get().n
 };
 res.setHeader('Cache-Control','private, no-store');res.json({counts});
});
APP.post('/api/operator/launch-cleanup/execute',auth,only('operator'),authLimit,(req,res)=>{
 const {confirmation,operator_password}=req.body||{};
 if(confirmation!=='BORRAR REGISTROS DE PRUEBA')return fail(res,400,'La frase de confirmación no coincide.');
 if(typeof operator_password!=='string'||!bcrypt.compareSync(operator_password,req.user.password_hash))return fail(res,403,'Contraseña del administrador incorrecta.');
 try{
  const result=db.transaction(()=>{
   const orderIds=db.prepare("SELECT id FROM orders WHERE customer_id IN (SELECT id FROM users WHERE role='customer') OR driver_id IN (SELECT id FROM users WHERE role='driver')").all().map(x=>x.id);
   const placeholders=orderIds.length?'('+orderIds.map(()=>'?').join(',')+')':'(NULL)';
   if(orderIds.length){
    db.prepare(`DELETE FROM financial_cut_items WHERE ledger_id IN (SELECT id FROM financial_ledger WHERE order_id IN ${placeholders})`).run(...orderIds);
    db.prepare(`DELETE FROM financial_ledger WHERE order_id IN ${placeholders}`).run(...orderIds);
    db.prepare(`DELETE FROM payment_records WHERE order_id IN ${placeholders}`).run(...orderIds);
    db.prepare(`DELETE FROM settlements WHERE order_id IN ${placeholders}`).run(...orderIds);
    db.prepare(`DELETE FROM incidents WHERE order_id IN ${placeholders}`).run(...orderIds);
    db.prepare(`DELETE FROM ratings WHERE order_id IN ${placeholders}`).run(...orderIds);
    db.prepare(`DELETE FROM order_items WHERE order_id IN ${placeholders}`).run(...orderIds);
    db.prepare(`DELETE FROM orders WHERE id IN ${placeholders}`).run(...orderIds);
   }
   db.prepare("DELETE FROM customer_account_events WHERE customer_id IN (SELECT id FROM users WHERE role='customer')").run();
   db.prepare("DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE role IN ('customer','driver'))").run();
   db.prepare("DELETE FROM push_subscriptions WHERE user_id IN (SELECT id FROM users WHERE role IN ('customer','driver'))").run();
   db.prepare("DELETE FROM email_outbox WHERE user_id IN (SELECT id FROM users WHERE role IN ('customer','driver'))").run();
   db.prepare("DELETE FROM driver_verifications WHERE driver_id IN (SELECT id FROM users WHERE role='driver')").run();
   db.prepare("DELETE FROM driver_vehicles WHERE driver_id IN (SELECT id FROM users WHERE role='driver')").run();
   db.prepare("DELETE FROM registration_authorizations WHERE role='driver' AND consumed_at IS NOT NULL").run();
   db.prepare("DELETE FROM users WHERE role IN ('customer','driver')").run();
   return {customers_deleted:db.prepare("SELECT changes() n").get().n,orders_deleted:orderIds.length};
  })();
  const remaining={
   customers:db.prepare("SELECT COUNT(*) n FROM users WHERE role='customer'").get().n,
   drivers:db.prepare("SELECT COUNT(*) n FROM users WHERE role='driver'").get().n,
   sellers:db.prepare("SELECT COUNT(*) n FROM users WHERE role='seller'").get().n,
   operators:db.prepare("SELECT COUNT(*) n FROM users WHERE role='operator'").get().n,
   products:db.prepare("SELECT COUNT(*) n FROM products").get().n
  };
  res.setHeader('Cache-Control','private, no-store');res.json({ok:true,orders_deleted:result.orders_deleted,remaining});
 }catch(err){console.error('LAUNCH_CLEANUP_FAILED',err);return fail(res,500,'La limpieza fue cancelada; no se confirmó ningún cambio. Revisa los registros del servidor.');}
});
APP.get('/api/operator/registration-authorizations',auth,only('operator'),(req,res)=>{
 const authorizations=db.prepare(`SELECT a.*,u.name AS registered_name FROM registration_authorizations a LEFT JOIN users u ON u.id=a.consumed_user_id ORDER BY a.id DESC LIMIT 300`).all();
 res.setHeader('Cache-Control','private, no-store');res.json({authorizations});
});
APP.post('/api/operator/registration-authorizations',auth,only('operator'),(req,res)=>{
 const email=short(req.body?.email,160).toLowerCase(),role=req.body?.role;
 if(!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email)||!['seller','driver'].includes(role))return fail(res,400,'Correo o tipo de cuenta inválido.');
 if(db.prepare('SELECT id FROM users WHERE email=?').get(email))return fail(res,409,'Ese correo ya tiene una cuenta registrada.');
 const existing=db.prepare('SELECT * FROM registration_authorizations WHERE email=? AND role=?').get(email,role);
 if(existing&&existing.consumed_at)return fail(res,409,'Ese correo ya utilizó su autorización. Revisa la cuenta existente antes de volver a habilitarlo.');
 if(existing)db.prepare('UPDATE registration_authorizations SET revoked_at=NULL,created_by=?,created_at=CURRENT_TIMESTAMP WHERE id=?').run(req.user.id,existing.id);
 else db.prepare('INSERT INTO registration_authorizations(email,role,created_by) VALUES(?,?,?)').run(email,role,req.user.id);
 res.status(201).json({ok:true});
});
APP.post('/api/operator/registration-authorizations/:id/revoke',auth,only('operator'),(req,res)=>{
 const r=db.prepare('UPDATE registration_authorizations SET revoked_at=CURRENT_TIMESTAMP WHERE id=? AND consumed_at IS NULL AND revoked_at IS NULL').run(Number(req.params.id));
 if(!r.changes)return fail(res,409,'La autorización no existe, ya fue utilizada o ya está revocada.');
 res.json({ok:true});
});
APP.patch('/api/operator/orders/:id/status',auth,only('operator'),(req,res)=>{
 const id=Number(req.params.id),status=String(req.body?.status||'');
 const allowed=['paid','preparing','ready','shipping','doorstep','delivered','cancelled'];
 if(!Number.isSafeInteger(id)||id<1||!allowed.includes(status))return fail(res,400,'Pedido o estado no válido.');
 const order=db.prepare('SELECT * FROM orders WHERE id=?').get(id);
 if(!order)return fail(res,404,'Pedido no encontrado.');
 if(order.test_archived)return fail(res,409,'Este pedido de prueba está archivado.');
 if(status==='paid'){
  if(order.status!=='pending_payment')return fail(res,409,'Solo puedes confirmar como pagado un pedido pendiente de pago.');
  db.transaction(()=>{
   db.prepare("INSERT INTO payment_records(order_id,provider,method,status,amount_cents,provider_reference) VALUES(?,'admin_manual','manual','paid',?,'confirmed_by_admin') ON CONFLICT(order_id) DO UPDATE SET provider='admin_manual',method='manual',status='paid',amount_cents=excluded.amount_cents,provider_reference='confirmed_by_admin',updated_at=CURRENT_TIMESTAMP").run(id,order.subtotal_cents+order.delivery_fee_cents);
   db.prepare("UPDATE orders SET status='paid',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending_payment'").run(id);
  })();
 }else{
  const from=order.status;
  if(from==='delivered'||from==='cancelled')return fail(res,409,'Un pedido entregado o cancelado no puede cambiarse desde aquí.');
  if(status==='cancelled'&&from!=='pending_payment')return fail(res,409,'Solo puedes cancelar desde administración pedidos que aún no han sido pagados.');
  db.prepare('UPDATE orders SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(status,id);
 }
 orderNotice(id,status);
 res.json({ok:true,order:orderFull(id)});
});
 APP.delete('/api/operator/orders/:id',auth,only('operator'),(req,res)=>{
  const id=Number(req.params.id);
  if(!Number.isSafeInteger(id)||id<1)return fail(res,400,'Pedido no válido.');
  try{
   const result=deleteUnpaidOrder(id,null);
   if(result.error==='not_found')return fail(res,404,'Pedido no encontrado.');
   if(result.error==='not_deletable')return fail(res,409,'Solo se pueden eliminar pedidos pendientes de pago o cancelados.');
   if(result.error==='paid')return fail(res,409,'El pedido tiene un pago registrado y no puede eliminarse.');
   if(result.error==='financial_history')return fail(res,409,'El pedido tiene movimientos incluidos en un corte o liquidación y debe conservarse.');
   return res.json({ok:true,message:'Pedido eliminado.'});
  }catch(e){console.error('Error eliminando pedido desde administración:',e);return fail(res,500,'No se pudo eliminar el pedido. Intenta nuevamente.');}
 });
APP.get('/api/operator/overview',auth,only('operator'),(req,res)=>res.json({
  accounts:db.prepare("SELECT id,name,email,role,access_status,phone,home_address,created_at FROM users WHERE role IN ('customer','seller','driver') AND deleted_at IS NULL ORDER BY id DESC").all().map(a=>({...a,verification:a.role==='driver'?verification(a.id):null,vehicle:a.role==='driver'?vehicle(a.id):null})),
  incidents:db.prepare(`SELECT i.*,u.name AS driver_name FROM incidents i JOIN users u ON i.driver_id=u.id ORDER BY i.id DESC`).all(),
  settlements:db.prepare('SELECT * FROM settlements ORDER BY id DESC').all(),
  customerEvents:db.prepare(`SELECT e.*,c.name AS customer_name,o.name AS operator_name FROM customer_account_events e JOIN users c ON c.id=e.customer_id JOIN users o ON o.id=e.operator_id ORDER BY e.id DESC LIMIT 50`).all()
 }));
 db.exec(`CREATE TABLE IF NOT EXISTS seller_credential_events (id INTEGER PRIMARY KEY, seller_id INTEGER NOT NULL REFERENCES users(id), operator_id INTEGER NOT NULL REFERENCES users(id), email_changed INTEGER NOT NULL, password_changed INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
 APP.post('/api/operator/seller/:id/credentials',auth,only('operator'),authLimit,(req,res)=>{
  const {email,password='',confirmation='',operator_password}=req.body||{};
  if(typeof operator_password!=='string'||!bcrypt.compareSync(operator_password,req.user.password_hash))return fail(res,403,'Contraseña del administrador incorrecta.');
  const em=normalize(email).toLowerCase();
  if(em.length>160||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em))return fail(res,400,'Correo no válido.');
  if(typeof password!=='string'||password!==confirmation||(password&&(password.length<10||Buffer.byteLength(password,'utf8')>72)))return fail(res,400,'La nueva contraseña debe coincidir y tener al menos 10 caracteres y máximo 72 bytes.');
  const target=db.prepare("SELECT * FROM users WHERE id=? AND role='seller'").get(req.params.id);
  if(!target)return fail(res,404,'Vendedor no encontrado.');
  if(db.prepare('SELECT id FROM users WHERE email=? AND id<>?').get(em,target.id))return fail(res,409,'El correo ya está registrado.');
  const changed=em!==target.email;
  if(!changed&&!password)return fail(res,400,'No hay cambios para guardar.');
  db.transaction(()=>{
   db.prepare('UPDATE users SET email=?,password_hash=? WHERE id=?').run(em,password?bcrypt.hashSync(password,12):target.password_hash,target.id);
   db.prepare('DELETE FROM sessions WHERE user_id=?').run(target.id);
   db.prepare('INSERT INTO seller_credential_events(seller_id,operator_id,email_changed,password_changed) VALUES(?,?,?,?)').run(target.id,req.user.id,Number(changed),Number(Boolean(password)));
  })();
  res.json({ok:true});
 });
 APP.post('/api/operator/account/:id/credentials',auth,only('operator'),authLimit,(req,res)=>{
  const {email,password='',confirmation='',operator_password}=req.body||{};
  if(typeof operator_password!=='string'||!bcrypt.compareSync(operator_password,req.user.password_hash))return fail(res,403,'Contraseña del administrador incorrecta.');
  const em=normalize(email).toLowerCase();
  if(em.length>160||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em))return fail(res,400,'Correo no válido.');
  if(typeof password!=='string'||password!==confirmation||(password&&(password.length<10||Buffer.byteLength(password,'utf8')>72)))return fail(res,400,'La nueva contraseña debe coincidir y tener al menos 10 caracteres y máximo 72 bytes.');
  const target=db.prepare("SELECT * FROM users WHERE id=? AND role IN ('seller','driver')").get(req.params.id);
  if(!target)return fail(res,404,'Cuenta no encontrada.');
  if(db.prepare('SELECT id FROM users WHERE email=? AND id<>?').get(em,target.id))return fail(res,409,'El correo ya está registrado.');
  const changed=em!==target.email;
  if(!changed&&!password)return fail(res,400,'No hay cambios para guardar.');
  db.transaction(()=>{
   db.prepare('UPDATE users SET email=?,password_hash=? WHERE id=?').run(em,password?bcrypt.hashSync(password,12):target.password_hash,target.id);
   db.prepare('DELETE FROM sessions WHERE user_id=?').run(target.id);
  })();
  res.json({ok:true,email_changed:changed,password_changed:Boolean(password)});
 });
 APP.post('/api/operator/access/:id',auth,only('operator'),(req,res)=>{
  const status=req.body?.status,reason=short(req.body?.reason,500);
  if(!['active','suspended','pending_payment'].includes(status))return fail(res,400,'Estado no válido.');
  const target=db.prepare("SELECT id FROM users WHERE id=? AND role IN ('seller','driver')").get(req.params.id);
  if(!target)return fail(res,404,'Cuenta no encontrada.');
  if(status==='suspended'&&reason.length<10)return fail(res,400,'Escribe un motivo de al menos 10 caracteres.');
  db.prepare('UPDATE users SET access_status=? WHERE id=?').run(status,req.params.id);
  availability.sync();
  queueEmail(Number(req.params.id),'access:'+req.params.id+':'+status+':'+Date.now(),'Emprendemos · Estado de acceso',notice(`El estado de tu cuenta cambió a: ${status}. Consulta tu panel.`));
  res.json({ok:true});
 });
 
APP.delete('/api/operator/driver/:id',auth,only('operator'),(req,res)=>{
 const id=Number(req.params.id);
 const driver=db.prepare("SELECT id,email FROM users WHERE id=? AND role='driver' AND deleted_at IS NULL").get(id);
 if(!driver)return fail(res,404,'Repartidor no encontrado.');
 const replacement=`deleted+driver.${driver.id}.${Date.now()}@accounts.invalid`;
 try{
  db.transaction(()=>{
   db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
   db.prepare('DELETE FROM push_subscriptions WHERE user_id=?').run(id);
   db.prepare("UPDATE email_outbox SET recipient=? WHERE user_id=? AND status='pending'").run(replacement,id);
   db.prepare('DELETE FROM driver_verifications WHERE driver_id=?').run(id);
   db.prepare('DELETE FROM driver_vehicles WHERE driver_id=?').run(id);
   db.prepare("DELETE FROM registration_authorizations WHERE email=? AND role='driver'").run(driver.email);
   db.prepare("UPDATE users SET name='Repartidor eliminado',email=?,password_hash=?,phone=NULL,access_status='suspended',deleted_at=CURRENT_TIMESTAMP WHERE id=?")
    .run(replacement,bcrypt.hashSync(crypto.randomBytes(32).toString('hex'),12),id);
  })();
  res.json({ok:true,email_released:driver.email});
 }catch(err){console.error('DRIVER_DELETE_FAILED',err);return fail(res,500,'No se pudo eliminar el registro. No se realizaron cambios.');}
});
APP.delete('/api/operator/customer/:id',auth,only('operator'),(req,res)=>{
 const id=Number(req.params.id);
 const customer=db.prepare("SELECT id,email FROM users WHERE id=? AND role='customer' AND deleted_at IS NULL").get(id);
 if(!customer)return fail(res,404,'Cliente no encontrado.');
 const replacement=`deleted+${customer.id}.${Date.now()}@accounts.invalid`;
 try{
  const cleanup=db.transaction(()=>{
   const orderIds=db.prepare('SELECT id FROM orders WHERE customer_id=?').all(id).map(x=>x.id);
   let commissionsRemoved=0;
   if(orderIds.length){
    const marks='('+orderIds.map(()=>'?').join(',')+')';
    // Eliminar únicamente comisiones de esos pedidos que aún no fueron pagadas.
    // Los movimientos liquidados se conservan como historial contable.
    const unpaid=db.prepare(`SELECT id FROM financial_ledger WHERE order_id IN ${marks} AND status IN ('available','in_cut')`).all(...orderIds).map(x=>x.id);
    if(unpaid.length){
     const ledgerMarks='('+unpaid.map(()=>'?').join(',')+')';
     db.prepare(`DELETE FROM financial_cut_items WHERE ledger_id IN ${ledgerMarks} AND status='pending'`).run(...unpaid);
     db.prepare(`DELETE FROM financial_ledger WHERE id IN ${ledgerMarks} AND status IN ('available','in_cut')`).run(...unpaid);
     commissionsRemoved=unpaid.length;
    }
   }
   db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
   db.prepare('DELETE FROM push_subscriptions WHERE user_id=?').run(id);
   db.prepare("UPDATE email_outbox SET recipient=? WHERE user_id=? AND status='pending'").run(replacement,id);
   db.prepare("UPDATE users SET name='Cuenta eliminada',email=?,password_hash=?,phone=NULL,home_address=NULL,access_status='suspended',customer_code=NULL,deleted_at=CURRENT_TIMESTAMP WHERE id=?")
    .run(replacement,bcrypt.hashSync(crypto.randomBytes(32).toString('hex'),12),id);
   return {commissions_removed:commissionsRemoved};
  })();
  res.json({ok:true,email_released:customer.email,commissions_removed:cleanup.commissions_removed});
 }catch(err){console.error('CUSTOMER_DELETE_FAILED',err);return fail(res,500,'No se pudo eliminar el cliente ni ajustar sus comisiones. No se realizaron cambios.');}
});

APP.post('/api/operator/customer/:id/access',auth,only('operator'),(req,res)=>{
  const status=req.body?.status,reason=short(req.body?.reason,500);
  if(!['active','suspended'].includes(status))return fail(res,400,'Estado de cliente no válido.');
  if(status==='suspended'&&reason.length<10)return fail(res,400,'Escribe un motivo de al menos 10 caracteres.');
  const customer=db.prepare("SELECT id FROM users WHERE id=? AND role='customer'").get(req.params.id);
  if(!customer)return fail(res,404,'Cliente no encontrado.');
  const action=status==='suspended'?'suspended':'reactivated';
  db.transaction(()=>{
   db.prepare('UPDATE users SET access_status=? WHERE id=?').run(status,customer.id);
   db.prepare('INSERT INTO customer_account_events(customer_id,operator_id,action,reason) VALUES(?,?,?,?)').run(customer.id,req.user.id,action,reason||'Reactivación administrativa.');
  })();
  queueEmail(customer.id,'customer-access:'+customer.id+':'+status+':'+Date.now(),'Emprendemos · Estado de tu cuenta',notice(status==='suspended'?`Tu cuenta fue suspendida. Motivo: ${reason}`:'Tu cuenta fue reactivada.'));
  res.json({ok:true});
 });
 APP.get('/api/operator/finance',auth,only('operator'),(req,res)=>{
  const balances=db.prepare(`SELECT u.id,u.name,u.email,u.role,u.payout_details_enc,
   COALESCE(SUM(CASE WHEN l.status='available' THEN l.amount_cents ELSE 0 END),0) AS available_cents,
   COALESCE(SUM(CASE WHEN l.status='in_cut' THEN l.amount_cents ELSE 0 END),0) AS in_cut_cents,
   COALESCE(SUM(CASE WHEN l.status='settled' THEN l.amount_cents ELSE 0 END),0) AS settled_cents
   FROM users u LEFT JOIN financial_ledger l ON l.user_id=u.id
   WHERE u.role IN ('seller','driver') GROUP BY u.id ORDER BY u.role,u.name`).all();
  const totals=db.prepare(`SELECT
   COALESCE(SUM(CASE WHEN entry_type='platform_commission' THEN amount_cents ELSE 0 END),0) AS commissions_cents,
   COALESCE(SUM(CASE WHEN status='available' AND user_id IS NOT NULL THEN amount_cents ELSE 0 END),0) AS payable_cents
   FROM financial_ledger`).get();
  const cuts=db.prepare(`SELECT c.*,u.name AS operator_name,COUNT(i.id) AS items_count,COALESCE(SUM(i.amount_cents),0) AS total_cents
   FROM financial_cuts c JOIN users u ON u.id=c.created_by LEFT JOIN financial_cut_items i ON i.cut_id=c.id
   GROUP BY c.id ORDER BY c.id DESC LIMIT 50`).all();
  const cutItems=db.prepare(`SELECT i.*,i.proof_file IS NOT NULL AS has_proof,u.name,u.email,u.role,u.payout_details_enc FROM financial_cut_items i JOIN users u ON u.id=i.user_id ORDER BY i.cut_id DESC,u.name`).all().map(x=>({...x,payout_details:decryptPayoutDetails(x.payout_details_enc)}));
  const balancesWithPayout=balances.map(x=>({...x,payout_details:decryptPayoutDetails(x.payout_details_enc)}));
  const movements=db.prepare(`
   SELECT l.id,l.order_id,l.user_id,l.entry_type,l.amount_cents,l.status,l.created_at,
    u.name AS beneficiary_name,u.role AS beneficiary_role,
    o.subtotal_cents,o.delivery_fee_cents,o.status AS order_status,
    s.name AS seller_name,d.name AS driver_name,
    COALESCE((SELECT SUM(qty) FROM order_items oi WHERE oi.order_id=o.id),0) AS units,
    COALESCE((SELECT GROUP_CONCAT(qty || ' × ' || name, ', ') FROM order_items oi WHERE oi.order_id=o.id),'Sin detalle de productos') AS items_summary
   FROM financial_ledger l
   LEFT JOIN users u ON u.id=l.user_id
   LEFT JOIN orders o ON o.id=l.order_id
   LEFT JOIN users s ON s.id=o.seller_id
   LEFT JOIN users d ON d.id=o.driver_id
   WHERE l.entry_type IN ('seller_earning','driver_earning','platform_commission')
   ORDER BY l.id DESC LIMIT 250
  `).all();
  res.json({commission_cents:1500,commission_per_unit_cents:1500,balances:balancesWithPayout,totals,cuts,cutItems,movements});
 });
 APP.post('/api/operator/finance/cuts',auth,only('operator'),(req,res)=>{
  const note=short(req.body?.note,200);
  const userId=Number(req.body?.user_id);
  if(!Number.isSafeInteger(userId)||userId<1)return fail(res,400,'Selecciona un vendedor o repartidor para generar su corte individual.');
  const beneficiary=db.prepare("SELECT id,role FROM users WHERE id=? AND role IN ('seller','driver') AND deleted_at IS NULL").get(userId);
  if(!beneficiary)return fail(res,404,'No se encontró el beneficiario.');
  const entryType=beneficiary.role==='seller'?'seller_earning':'driver_earning';
  const tx=db.transaction(()=>{
   const rows=db.prepare("SELECT * FROM financial_ledger WHERE user_id=? AND entry_type=? AND status='available' AND amount_cents>0 ORDER BY id").all(userId,entryType);
   if(!rows.length)return null;
   const cutId=nextFinancialId(db,'financial_cuts');
   db.prepare('INSERT INTO financial_cuts(id,created_by,note) VALUES(?,?,?)').run(cutId,req.user.id,note||`Corte individual de ${beneficiary.role==='seller'?'vendedor':'repartidor'} #${userId}`);
   const ins=db.prepare('INSERT INTO financial_cut_items(id,cut_id,ledger_id,user_id,amount_cents) VALUES(?,?,?,?,?)');
   const upd=db.prepare("UPDATE financial_ledger SET status='in_cut' WHERE id=? AND user_id=? AND entry_type=? AND status='available'");
   let itemId=nextFinancialId(db,'financial_cut_items');
   for(const r of rows){
    ins.run(itemId++,cutId,r.id,r.user_id,r.amount_cents);
    const changed=upd.run(r.id,userId,entryType);
    if(changed.changes!==1)throw new Error('FINANCIAL_CUT_CONCURRENT_CHANGE');
   }
   return {cutId,items:rows.length,totalCents:rows.reduce((sum,r)=>sum+r.amount_cents,0)};
  });
  const result=tx();
  if(!result)return fail(res,409,'Este beneficiario no tiene ganancias disponibles para generar un corte.');
  res.status(201).json({ok:true,cut_id:result.cutId,items:result.items,total_cents:result.totalCents,user_id:userId});
 });
APP.post('/api/operator/finance/cuts/:cutId/pay/:userId',auth,only('operator'),(req,res,next)=>{
  proofUpload.single('proof')(req,res,err=>{if(!err)return next();if(err instanceof multer.MulterError)return fail(res,400,err.code==='LIMIT_FILE_SIZE'?'El comprobante no puede superar 5 MB.':'No se pudo recibir el comprobante.');return fail(res,400,err.message||'Archivo no válido.');});
 },(req,res)=>{
  const file=req.file;
  if(!file||!validProof(file.buffer,file.mimetype))return fail(res,400,'Adjunta un comprobante válido en imagen o PDF.');
  const cutId=Number(req.params.cutId),userId=Number(req.params.userId);
  const pending=db.prepare("SELECT i.id FROM financial_cut_items i WHERE i.cut_id=? AND i.user_id=? AND i.status='pending'").all(cutId,userId);
  if(!pending.length)return fail(res,409,'No hay movimientos pendientes para este beneficiario.');
  const ext=file.mimetype==='application/pdf'?'.pdf':file.mimetype==='image/png'?'.png':file.mimetype==='image/webp'?'.webp':'.jpg';
  const name=crypto.randomUUID()+ext, target=path.join(PAYMENT_PROOF_DIR,name);
  fs.writeFileSync(target,file.buffer,{flag:'wx',mode:0o600});
  const tx=db.transaction(()=>{
   const items=db.prepare("SELECT i.ledger_id,l.order_id,l.entry_type FROM financial_cut_items i JOIN financial_ledger l ON l.id=i.ledger_id WHERE i.cut_id=? AND i.user_id=? AND i.status='pending'").all(cutId,userId);
   if(!items.length)return false;
   db.prepare("UPDATE financial_cut_items SET status='paid',proof_file=?,proof_mime=?,proof_name=?,paid_at=CURRENT_TIMESTAMP WHERE cut_id=? AND user_id=? AND status='pending'").run(name,file.mimetype,short(file.originalname,120),cutId,userId);
   const update=db.prepare("UPDATE financial_ledger SET status='settled' WHERE id=? AND status='in_cut'");
   for(const item of items){update.run(item.ledger_id);if(item.entry_type==='driver_earning')db.prepare("UPDATE settlements SET status='paid' WHERE order_id=? AND driver_id=?").run(item.order_id,userId);}
   const pendingCount=db.prepare("SELECT COUNT(*) n FROM financial_cut_items WHERE cut_id=? AND status='pending'").get(cutId).n;
   if(!pendingCount)db.prepare("UPDATE financial_cuts SET status='closed',closed_at=CURRENT_TIMESTAMP WHERE id=?").run(cutId);
   return true;
  });
  if(!tx()){fs.unlinkSync(target);return fail(res,409,'No hay movimientos pendientes para este beneficiario.');}
  res.json({ok:true});
 });
 APP.get('/api/finance/proof/:itemId',auth,(req,res)=>{
  const item=db.prepare(`SELECT i.user_id,i.proof_file,i.proof_mime,i.proof_name FROM financial_cut_items i WHERE i.id=?`).get(req.params.itemId);
  if(!item||!item.proof_file)return fail(res,404,'Comprobante no encontrado.');
  if(req.user.role!=='operator'&&req.user.id!==item.user_id)return fail(res,403,'No tienes permiso para consultar este comprobante.');
  const file=path.join(PAYMENT_PROOF_DIR,item.proof_file);if(!fs.existsSync(file))return fail(res,404,'El archivo ya no está disponible.');
  res.setHeader('Content-Type',item.proof_mime||'application/octet-stream');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Content-Disposition',`inline; filename="${encodeURIComponent(item.proof_name||'comprobante')}"`);res.sendFile(file);
 });
 APP.post('/api/operator/incident/:id',auth,only('operator'),(req,res)=>{const status=req.body?.status;if(!['confirmed','dismissed'].includes(status))return fail(res,400,'Estado no válido.');const r=db.prepare('UPDATE incidents SET status=? WHERE id=?').run(status,req.params.id);if(!r.changes)return fail(res,404,'Reporte no encontrado.');const item=db.prepare('SELECT reporter_id FROM incidents WHERE id=?').get(req.params.id);if(item)queueEmail(item.reporter_id,'incident:'+req.params.id+':'+status,'Emprendemos · Reporte actualizado',notice(`Tu reporte #${req.params.id} cambió de estado. Revisa la plataforma.`));res.json({ok:true});});
APP.get('/api/operator/email-status',auth,only('operator'),(req,res)=>res.json({enabled:mailEnabled(),counts:db.prepare('SELECT status,COUNT(*) count FROM email_outbox GROUP BY status').all()}));
APP.use('/api',(req,res)=>fail(res,404,'Ruta no encontrada.'));
APP.use((err,req,res,next)=>{console.error(err);fail(res,500,'Error interno del servidor.');});
APP.listen(Number(process.env.PORT||3000),()=>console.log('Emprendemos en funcionamiento. Modo de pagos:',mpEnabled()?mpMode().toUpperCase():'NO CONFIGURADO'));
