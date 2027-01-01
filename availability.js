// Jornadas operativas independientes de los permisos de acceso y las finanzas.
const zone = 'America/Monterrey';
const clock = new Intl.DateTimeFormat('en-GB',{timeZone:zone,hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
const validTime = t => typeof t==='string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(t);
const minutes = t => Number(t.slice(0,2))*60+Number(t.slice(3));
export function orderWindow(start,end,now=Date.now()){
 if(!validTime(start)||!validTime(end)||start===end)return null;
 const parts=Object.fromEntries(clock.formatToParts(new Date(now)).map(p=>[p.type,p.value]));
 const current=Number(parts.hour)*60+Number(parts.minute), a=minutes(start), b=minutes(end);
 const within=a<b?current>=a&&current<b:current>=a||current<b;
 if(!within)return null;
 // Doctor Arroyo usa la hora de Monterrey, sin cambio estacional vigente.
 return now-now%60000+((b-current+1440)%1440)*60000;
}
const eligibleDriver = `EXISTS (SELECT 1 FROM driver_verifications v WHERE v.driver_id=u.id AND v.status='approved' AND v.photo_file IS NOT NULL AND v.document_file IS NOT NULL)
 AND EXISTS (SELECT 1 FROM driver_vehicles m WHERE m.driver_id=u.id)`;
const eligible = `u.deleted_at IS NULL AND u.access_status='active' AND (u.role='seller' OR (u.role='driver' AND ${eligibleDriver}))`;
export function createAvailability(db,now=Date.now){
 db.exec(`
 CREATE TABLE IF NOT EXISTS seller_order_hours(
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  opens_at TEXT NOT NULL, closes_at TEXT NOT NULL
 );
 CREATE TABLE IF NOT EXISTS work_shifts(
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  started_at INTEGER NOT NULL, ended_at INTEGER, scheduled_end INTEGER, end_reason TEXT
 );
 CREATE INDEX IF NOT EXISTS work_shifts_user ON work_shifts(user_id,id DESC);
 CREATE UNIQUE INDEX IF NOT EXISTS work_shifts_one_open ON work_shifts(user_id) WHERE ended_at IS NULL;
 `);
 const finishExpired=db.prepare("UPDATE work_shifts SET ended_at=scheduled_end,end_reason='schedule' WHERE ended_at IS NULL AND scheduled_end IS NOT NULL AND scheduled_end<=?");
 const finishIneligible=db.prepare(`UPDATE work_shifts SET ended_at=?,end_reason='access' WHERE ended_at IS NULL AND NOT EXISTS(SELECT 1 FROM users u WHERE u.id=work_shifts.user_id AND ${eligible})`);
 function sync(){const t=now();finishExpired.run(t);finishIneligible.run(t);}
 const rowSql=`SELECT u.id,u.name,u.business_name,u.role,u.access_status,h.opens_at,h.closes_at,
  j.started_at,j.ended_at,j.scheduled_end,j.end_reason,
  CASE WHEN ${eligible} THEN 1 ELSE 0 END AS eligible
  FROM users u LEFT JOIN seller_order_hours h ON h.user_id=u.id
  LEFT JOIN work_shifts j ON j.id=(SELECT id FROM work_shifts WHERE user_id=u.id ORDER BY id DESC LIMIT 1)
  WHERE u.deleted_at IS NULL AND u.role IN ('seller','driver')`;
 const rowById=db.prepare(rowSql+' AND u.id=?');
 const allRows=db.prepare(rowSql+' ORDER BY u.role,COALESCE(u.business_name,u.name) COLLATE NOCASE');
 const map=r=>r?{...r,eligible:!!r.eligible,active:!!r.eligible&&r.started_at!==null&&r.ended_at===null}:null;
 const read=id=>map(rowById.get(id));
 const all=()=>allRows.all().map(map);
 const count=rows=>({drivers_active:rows.filter(r=>r.role==='driver'&&r.active).length,drivers_inactive:rows.filter(r=>r.role==='driver'&&!r.active).length,sellers_active:rows.filter(r=>r.role==='seller'&&r.active).length,sellers_inactive:rows.filter(r=>r.role==='seller'&&!r.active).length});
 const open=db.prepare('INSERT INTO work_shifts(user_id,started_at,scheduled_end) VALUES(?,?,?)');
 const close=db.prepare("UPDATE work_shifts SET ended_at=?,end_reason='manual' WHERE user_id=? AND ended_at IS NULL");
 const upsertHours=db.prepare('INSERT INTO seller_order_hours(user_id,opens_at,closes_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET opens_at=excluded.opens_at,closes_at=excluded.closes_at');
 const err=(status,error)=>({status,error});
 const setHours=db.transaction((id,start,end)=>{
  sync();const row=read(id);
  if(!row||row.role!=='seller'||!row.eligible)return err(403,'Cuenta de vendedor no habilitada.');
  if(!validTime(start)||!validTime(end)||start===end)return err(400,'Selecciona horas de inicio y cierre diferentes.');
  if(row.active)return err(409,'Deja de recibir pedidos antes de cambiar el horario.');
  upsertHours.run(id,start,end);return {shift:read(id)};
 });
 const setActive=db.transaction((id,on)=>{
  sync();const row=read(id);
  if(!row)return err(404,'Cuenta no encontrada.');
  if(typeof on!=='boolean')return err(400,'Estado de jornada no válido.');
  if(!on){close.run(now(),id);return {shift:read(id)};}
  if(!row.eligible)return err(403,row.role==='driver'?'Necesitas una cuenta habilitada, motocicleta registrada e identidad aprobada.':'Tu cuenta no está habilitada.');
  if(row.active)return {shift:row};
  const t=now(),end=row.role==='seller'?orderWindow(row.opens_at,row.closes_at,t):null;
  if(row.role==='seller'&&!end)return err(409,'Configura el horario de recepción y activa dentro de ese horario.');
  open.run(id,t,end);return {shift:read(id)};
 });
 return {
  sync,setHours,setActive,
  isActive(id){sync();return !!read(id)?.active;},
  catalog(){sync();return all().filter(r=>r.role==='seller'&&r.access_status==='active').map(r=>({id:r.id,receiving:r.active}));},
  snapshot(user){sync();const rows=all(),counts=count(rows);
   return user.role==='operator'?{counts,rows}:{shift:rows.find(r=>r.id===user.id)||null,counts:user.role==='seller'?{drivers_active:counts.drivers_active}:undefined};}
 };
}
