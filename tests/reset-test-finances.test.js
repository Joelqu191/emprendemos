import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {resetTestFinances,RESET_KEY,nextFinancialId} from '../reset-test-finances.js';

// Preferir el motor real del proyecto. Si no hay dependencias instaladas,
// Node 22+ permite comprobar la misma migración SQL con SQLite integrado.
let open;
try{
 const {default:Database}=await import('better-sqlite3');
 open=file=>new Database(file);
}catch(error){
 if(error.code!=='ERR_MODULE_NOT_FOUND')throw error;
 const {DatabaseSync}=await import('node:sqlite');
 open=file=>{
  const db=new DatabaseSync(file);
  db.transaction=fn=>({immediate(){
   db.exec('BEGIN IMMEDIATE');
   try{const result=fn();db.exec('COMMIT');return result;}
   catch(error){db.exec('ROLLBACK');throw error;}
  }});
  return db;
 };
}
const env={RESET_TEST_FINANCES_ONCE:'true',PAYMENTS_MODE:'production',MERCADOPAGO_TEST_MODE:'false'};
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'emprendemos-reset-'));
const db=open(path.join(dir,'emprendemos.sqlite'));
const count=table=>Number(db.prepare('SELECT COUNT(*) n FROM '+table).get().n);
const log=()=>{};
try{
 db.exec(`
 PRAGMA foreign_keys=ON;
 CREATE TABLE app_migrations(key TEXT PRIMARY KEY,applied_at TEXT DEFAULT CURRENT_TIMESTAMP);
 CREATE TABLE users(id INTEGER PRIMARY KEY,role TEXT);
 CREATE TABLE products(id INTEGER PRIMARY KEY,seller_id INTEGER REFERENCES users(id),price_cents INTEGER);
 CREATE TABLE orders(id INTEGER PRIMARY KEY,status TEXT,test_archived INTEGER NOT NULL DEFAULT 0,updated_at TEXT,subtotal_cents INTEGER);
 CREATE TABLE payment_records(order_id INTEGER PRIMARY KEY REFERENCES orders(id),amount_cents INTEGER);
 CREATE TABLE mp_test_orders(order_id INTEGER PRIMARY KEY REFERENCES orders(id));
 CREATE TABLE mp_live_orders(order_id INTEGER PRIMARY KEY REFERENCES orders(id));
 CREATE TABLE financial_ledger(id INTEGER PRIMARY KEY,order_id INTEGER REFERENCES orders(id),user_id INTEGER REFERENCES users(id),amount_cents INTEGER,entry_type TEXT,status TEXT);
 CREATE TABLE financial_cuts(id INTEGER PRIMARY KEY,created_by INTEGER REFERENCES users(id),status TEXT);
 CREATE TABLE financial_cut_items(id INTEGER PRIMARY KEY,cut_id INTEGER REFERENCES financial_cuts(id),ledger_id INTEGER UNIQUE REFERENCES financial_ledger(id),amount_cents INTEGER,status TEXT,proof_file TEXT);
 CREATE TABLE settlements(id INTEGER PRIMARY KEY,order_id INTEGER REFERENCES orders(id),amount_cents INTEGER,status TEXT);
 CREATE TABLE email_outbox(id INTEGER PRIMARY KEY,status TEXT,event_key TEXT);
 CREATE TABLE push_outbox(id INTEGER PRIMARY KEY,status TEXT,event_key TEXT);
 INSERT INTO users VALUES(1,'operator'),(2,'seller'),(3,'driver'),(4,'customer');
 INSERT INTO products VALUES(1,2,6500);
 INSERT INTO orders VALUES(1,'delivered',0,NULL,13000),(2,'doorstep',0,NULL,6500),(3,'pending_payment',0,NULL,6500);
 INSERT INTO payment_records VALUES(1,15500);
 INSERT INTO mp_test_orders VALUES(1);
 INSERT INTO financial_ledger VALUES(1,1,2,10000,'seller_earning','settled'),(2,1,NULL,3000,'platform_commission','available'),(3,1,3,2500,'driver_earning','in_cut');
 INSERT INTO financial_cuts VALUES(4,1,'closed'),(8,1,'open');
 INSERT INTO financial_cut_items VALUES(10,4,1,10000,'paid','prueba.pdf'),(20,8,3,2500,'pending',NULL);
 INSERT INTO settlements VALUES(1,1,2500,'pending');
 INSERT INTO email_outbox VALUES(1,'pending','order:2:doorstep:customer'),(2,'pending','register:1');
 INSERT INTO push_outbox VALUES(1,'pending','new-delivery:2:driver:3'),(2,'sent','order:1:paid:customer');
 `);
 // Sin autorización, en staging, o si existen registros live, no se altera el dinero.
 assert.equal(resetTestFinances(db,dir,{},log).reason,'disabled');
 assert.throws(()=>resetTestFinances(db,dir,{...env,PAYMENTS_MODE:'test'},log),/FINANCE_RESET_BLOCKED/);
 db.exec('INSERT INTO mp_live_orders VALUES(1)');
 assert.throws(()=>resetTestFinances(db,dir,env,log),/FINANCE_RESET_BLOCKED/);
 assert.equal(count('financial_ledger'),3);
 // El titular ya verificó que este fixture live es una prueba.
 const result=resetTestFinances(db,dir,{...env,RESET_CONFIRM_LIVE_RECORDS_ARE_TEST:'true'},log);
 assert.equal(result.reset,true);
 assert.equal(result.archived,3);
 for(const [table,n] of Object.entries(result.counts)){
  assert.equal(count(table),0);
  assert.equal(count('launch_test_archive_'+table),n);
 }
 assert.equal(count('users'),4);
 assert.equal(db.prepare('SELECT price_cents FROM products WHERE id=1').get().price_cents,6500);
 assert.equal(count('payment_records'),1);
 assert.equal(count('mp_test_orders'),1);
 assert.equal(count('mp_live_orders'),1);
 assert.equal(count('email_outbox'),1);
 assert.equal(count('push_outbox'),1);
 assert.equal(db.prepare('SELECT status FROM orders WHERE id=1').get().status,'delivered');
 assert.equal(db.prepare('SELECT status FROM orders WHERE id=2').get().status,'cancelled');
 assert.equal(db.prepare('SELECT status FROM orders WHERE id=3').get().status,'cancelled');
 assert.equal(db.prepare('SELECT COUNT(*) n FROM orders WHERE test_archived=0').get().n,0);
 assert.ok(db.prepare('SELECT 1 FROM app_migrations WHERE key=?').get(RESET_KEY));
 assert.equal(nextFinancialId(db,'financial_cuts'),9);
 assert.equal(nextFinancialId(db,'financial_cut_items'),21);
 const backup=path.join(dir,'private-finance-backups',fs.readdirSync(path.join(dir,'private-finance-backups'))[0]);
 const old=open(backup);
 assert.equal(old.prepare('SELECT SUM(amount_cents) n FROM financial_ledger').get().n,15500);
 old.close();
 // Simular una nueva venta con 2 unidades, $15 de comisión por unidad y $25 de reparto.
 db.exec(`
 INSERT INTO orders(id,status,subtotal_cents) VALUES(4,'delivered',13000);
 INSERT INTO financial_ledger VALUES(1,4,2,10000,'seller_earning','available'),(2,4,NULL,3000,'platform_commission','available'),(3,4,3,2500,'driver_earning','available');
 INSERT INTO settlements VALUES(1,4,2500,'pending');
 `);
 assert.equal(resetTestFinances(db,dir,env,log).reason,'already_applied');
 assert.equal(db.prepare("SELECT SUM(amount_cents) n FROM financial_ledger WHERE entry_type='platform_commission'").get().n,3000);
 assert.equal(count('financial_ledger'),3);
 assert.equal(db.prepare('SELECT test_archived FROM orders WHERE id=4').get().test_archived,0);
 assert.equal(fs.readdirSync(path.join(dir,'private-finance-backups')).length,1);
 console.log('OK: reset autorizado, resguardo, integridad, idempotencia, bloqueo live y preservación de nuevas ventas.');
}finally{
 db.close();
 fs.rmSync(dir,{recursive:true,force:true});
}
