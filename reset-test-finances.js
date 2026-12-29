import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const RESET_KEY='production_financial_reset_v1';

// Solo se ejecuta por autorización explícita del administrador en Railway.
// Las tablas históricas se guardan dentro de la misma transacción que limpia los saldos.
export function resetTestFinances(db,dataDir,env=process.env,log=console.log){
 if(env.RESET_TEST_FINANCES_ONCE!=='true')return {reset:false,reason:'disabled'};
 if(db.prepare('SELECT 1 FROM app_migrations WHERE key=?').get(RESET_KEY)){
  log('FINANCE_RESET_ALREADY_APPLIED: no se modificaron los movimientos nuevos.');
  return {reset:false,reason:'already_applied'};
 }
 if(env.PAYMENTS_MODE!=='production'||env.MERCADOPAGO_TEST_MODE!=='false'){
  throw new Error('FINANCE_RESET_BLOCKED: requiere PAYMENTS_MODE=production y MERCADOPAGO_TEST_MODE=false.');
 }
 const exists=table=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
 const ensureNoLiveOrders=()=>{
  if(exists('mp_live_orders') && db.prepare('SELECT 1 FROM mp_live_orders LIMIT 1').get() &&
     env.RESET_CONFIRM_LIVE_RECORDS_ARE_TEST!=='true'){
   throw new Error('FINANCE_RESET_BLOCKED: existen registros de Mercado Pago en modo live. Verifica que TODOS sean pruebas antes de autorizar RESET_CONFIRM_LIVE_RECORDS_ARE_TEST=true.');
  }
 };
 ensureNoLiveOrders();

 // Respaldo local de SQLite en el volumen privado, no en GitHub ni en public/.
 // VACUUM INTO incluye cambios confirmados del WAL y genera una copia consistente.
 const backupDir=path.join(dataDir,'private-finance-backups');
 fs.mkdirSync(backupDir,{recursive:true,mode:0o700});
 const backupFile=path.join(backupDir,'pre-production-'+crypto.randomUUID()+'.sqlite');
 db.prepare('VACUUM INTO ?').run(backupFile);
 fs.chmodSync(backupFile,0o600);

 const run=db.transaction(()=>{
  // Idempotencia aun si dos procesos intentan iniciar con el mismo volumen.
  if(db.prepare('SELECT 1 FROM app_migrations WHERE key=?').get(RESET_KEY))return {reset:false,reason:'already_applied'};
  ensureNoLiveOrders();
  const tables=['financial_cut_items','financial_cuts','financial_ledger','settlements'];
  const counts={};
  for(const table of tables){
   counts[table]=db.prepare('SELECT COUNT(*) n FROM '+table).get().n;
   db.exec('CREATE TABLE launch_test_archive_'+table+' AS SELECT * FROM '+table);
  }
  // Integridad referencial: borrar primero los movimientos que pertenecen a cortes.
  for(const table of tables)db.exec('DELETE FROM '+table);
  // Conservar pedidos, importes, detalles y referencias de pago para auditoría;
  // los pendientes se cierran para que no puedan convertirse en nuevas ganancias.
  const archived=db.prepare(`UPDATE orders SET test_archived=1,
    status=CASE WHEN status IN ('delivered','cancelled') THEN status ELSE 'cancelled' END,
    updated_at=CURRENT_TIMESTAMP WHERE test_archived=0`).run().changes;
  // No enviar notificaciones pendientes de pedidos correspondientes a la prueba.
  for(const table of ['email_outbox','push_outbox']){
   if(exists(table))db.exec(`DELETE FROM ${table} WHERE status='pending'
    AND (event_key LIKE 'order:%' OR event_key LIKE 'new-delivery:%')`);
  }
  db.prepare('INSERT INTO app_migrations(key) VALUES(?)').run(RESET_KEY);
  return {reset:true,archived,counts};
 });
 const result=run.immediate();
 if(result.reset)log('FINANCE_RESET_APPLIED: '+JSON.stringify(result)+'; respaldo privado: '+path.basename(backupFile));
 return result;
}

// Los enlaces/comprobantes de cortes antiguos no deben coincidir con los de cortes nuevos.
export function nextFinancialId(db,table){
 if(!['financial_cuts','financial_cut_items'].includes(table))throw new Error('Tabla financiera no permitida.');
 const current=Number(db.prepare('SELECT COALESCE(MAX(id),0) n FROM '+table).get().n);
 const archivedTable='launch_test_archive_'+table;
 const archived=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(archivedTable)
  ? Number(db.prepare('SELECT COALESCE(MAX(id),0) n FROM '+archivedTable).get().n):0;
 return Math.max(current,archived)+1;
}
