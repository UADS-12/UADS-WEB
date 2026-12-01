// UADS backend: Express + SQLite (node:sqlite). Supplier integration intentionally postponed.
const express=require('express'),bcrypt=require('bcryptjs'),crypto=require('crypto'),path=require('path'),fs=require('fs');
const {DatabaseSync,backup}=require('node:sqlite');
const PROD=process.env.NODE_ENV==='production';
const db=new DatabaseSync(process.env.DB_FILE||path.join(__dirname,'uads.db'));
db.exec(`PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS customers(id TEXT PRIMARY KEY,name TEXT NOT NULL,phone TEXT UNIQUE NOT NULL,email TEXT UNIQUE,pass_hash TEXT NOT NULL,created_at TEXT NOT NULL,failed INTEGER DEFAULT 0,locked_until INTEGER DEFAULT 0,reset_hash TEXT,reset_exp INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS admins(id TEXT PRIMARY KEY,email TEXT UNIQUE NOT NULL,pass_hash TEXT NOT NULL,role TEXT NOT NULL DEFAULT 'owner',created_at TEXT NOT NULL,failed INTEGER DEFAULT 0,locked_until INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY,user_id TEXT NOT NULL,kind TEXT NOT NULL,expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS products(gb INTEGER PRIMARY KEY,network TEXT DEFAULT 'MTN',price REAL,active INTEGER DEFAULT 1,description TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY,ref TEXT UNIQUE NOT NULL,customer_id TEXT NOT NULL REFERENCES customers(id),gb INTEGER NOT NULL REFERENCES products(gb),recipient TEXT NOT NULL,amount REAL NOT NULL,status TEXT NOT NULL,payment_status TEXT NOT NULL DEFAULT 'Unpaid',delivery_status TEXT NOT NULL DEFAULT 'Not started',idem_key TEXT,created_at TEXT NOT NULL,delivered_at TEXT,delivered_by TEXT,delivery_reference TEXT,delivery_notes TEXT,UNIQUE(customer_id,idem_key));
CREATE TABLE IF NOT EXISTS order_events(id INTEGER PRIMARY KEY AUTOINCREMENT,order_id TEXT NOT NULL REFERENCES orders(id),status TEXT NOT NULL,actor TEXT NOT NULL,at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS delivery_attempts(id INTEGER PRIMARY KEY AUTOINCREMENT,order_id TEXT NOT NULL REFERENCES orders(id),outcome TEXT NOT NULL,reason TEXT NOT NULL,notes TEXT NOT NULL DEFAULT '',actor TEXT NOT NULL,at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS payments(id TEXT PRIMARY KEY,order_id TEXT NOT NULL REFERENCES orders(id),provider TEXT NOT NULL,reference TEXT UNIQUE NOT NULL,amount REAL NOT NULL,status TEXT NOT NULL,created_at TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS one_pending_payment_per_order ON payments(order_id) WHERE status='Pending';
CREATE TABLE IF NOT EXISTS transactions(id INTEGER PRIMARY KEY AUTOINCREMENT,order_id TEXT,kind TEXT NOT NULL,amount REAL NOT NULL,note TEXT,at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS notifications(id INTEGER PRIMARY KEY AUTOINCREMENT,customer_id TEXT NOT NULL REFERENCES customers(id),title TEXT NOT NULL,body TEXT,at TEXT NOT NULL,read_at TEXT);
CREATE TABLE IF NOT EXISTS tickets(id INTEGER PRIMARY KEY AUTOINCREMENT,ticket_no TEXT UNIQUE NOT NULL,customer_id TEXT NOT NULL REFERENCES customers(id),order_ref TEXT,category TEXT NOT NULL,description TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'Open',response TEXT,created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT);
CREATE TABLE IF NOT EXISTS activity_log(id INTEGER PRIMARY KEY AUTOINCREMENT,actor TEXT,action TEXT,detail TEXT,at TEXT);
CREATE TABLE IF NOT EXISTS system_alerts(id INTEGER PRIMARY KEY AUTOINCREMENT,fingerprint TEXT UNIQUE NOT NULL,title TEXT NOT NULL,description TEXT NOT NULL,priority TEXT NOT NULL,source TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'Active',first_seen TEXT NOT NULL,last_seen TEXT NOT NULL,resolved_at TEXT,acknowledged_by TEXT,acknowledged_at TEXT,notes TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS announcements(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL,body TEXT NOT NULL,type TEXT NOT NULL DEFAULT 'General',active INTEGER NOT NULL DEFAULT 1,pinned INTEGER NOT NULL DEFAULT 0,start_at TEXT,expires_at TEXT,created_by TEXT NOT NULL,created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS refunds(id INTEGER PRIMARY KEY AUTOINCREMENT,refund_ref TEXT UNIQUE NOT NULL,order_id TEXT NOT NULL REFERENCES orders(id),customer_id TEXT NOT NULL REFERENCES customers(id),reason TEXT NOT NULL,details TEXT NOT NULL DEFAULT '',status TEXT NOT NULL DEFAULT 'Requested',admin_note TEXT NOT NULL DEFAULT '',confirmation_evidence TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS delivery_disputes(id INTEGER PRIMARY KEY AUTOINCREMENT,dispute_ref TEXT UNIQUE NOT NULL,order_id TEXT NOT NULL REFERENCES orders(id),customer_id TEXT NOT NULL REFERENCES customers(id),reason TEXT NOT NULL,details TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'Submitted',admin_note TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL,updated_at TEXT NOT NULL,resolved_at TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_delivery_dispute_per_order ON delivery_disputes(order_id) WHERE status IN('Submitted','Under review','Awaiting customer');
CREATE UNIQUE INDEX IF NOT EXISTS one_active_refund_per_order ON refunds(order_id) WHERE status IN('Requested','Under review','Approved','Processing');
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
`);
// Safe migration for databases created before notification read tracking.
try{db.exec('ALTER TABLE notifications ADD COLUMN read_at TEXT')}catch(e){if(!/duplicate column/i.test(e.message))throw e}
// Safe delivery-confirmation migration for existing databases.
for(const col of ['delivered_at TEXT','delivered_by TEXT','delivery_reference TEXT','delivery_notes TEXT','payment_confirmed_at TEXT','delivery_started_at TEXT']){try{db.exec('ALTER TABLE orders ADD COLUMN '+col)}catch(e){if(!/duplicate column/i.test(e.message))throw e}}
// Safe migrations for administrator two-step login (authenticator app) and business expenses.
for(const col of ['totp_secret TEXT','totp_enabled INTEGER DEFAULT 0','totp_last INTEGER DEFAULT 0','totp_pending TEXT','recovery_codes TEXT']){try{db.exec('ALTER TABLE admins ADD COLUMN '+col)}catch(e){if(!/duplicate column/i.test(e.message))throw e}}
db.exec('CREATE TABLE IF NOT EXISTS expenses(id INTEGER PRIMARY KEY AUTOINCREMENT,spent_on TEXT NOT NULL,label TEXT NOT NULL,amount REAL NOT NULL,created_by TEXT NOT NULL,created_at TEXT NOT NULL)');
for(let g=1;g<=30;g++)db.prepare('INSERT OR IGNORE INTO products(gb) VALUES(?)').run(g); // price NULL: owner sets prices
const q=(s,...a)=>db.prepare(s).all(...a), one=(s,...a)=>db.prepare(s).get(...a), run=(s,...a)=>db.prepare(s).run(...a);
const DEFAULT_CONFIG={businessName:'UNIQUE AND AUTHORISED DATA SHOP',description:'Ghana-based MTN data bundle shop.',supportPhone:'',supportEmail:'',whatsappLink:'',supportHours:'Support hours to be announced',currency:'GHS',country:'Ghana',siteNotice:'',maintenanceMode:false,pendingExpiryHours:24,deliveryMode:'Manual (not automated)',privacyPolicyUrl:'',termsUrl:'',refundPolicyUrl:'',paystackFeePercent:1.95};
const readConfig=()=>{const row=one("SELECT value FROM settings WHERE key='business_config'");try{return {...DEFAULT_CONFIG,...(row?JSON.parse(row.value):{})}}catch{return {...DEFAULT_CONFIG}}};
const writeConfig=c=>run("INSERT INTO settings(key,value) VALUES('business_config',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",JSON.stringify(c));
const alertUpsert=(fingerprint,title,description,priority,source)=>{const t=now();run(`INSERT INTO system_alerts(fingerprint,title,description,priority,source,status,first_seen,last_seen) VALUES(?,?,?,?,?,'Active',?,?) ON CONFLICT(fingerprint) DO UPDATE SET title=excluded.title,description=excluded.description,priority=excluded.priority,source=excluded.source,last_seen=excluded.last_seen,status=CASE WHEN system_alerts.status='Resolved' THEN 'Active' ELSE system_alerts.status END,resolved_at=CASE WHEN system_alerts.status='Resolved' THEN NULL ELSE system_alerts.resolved_at END`,fingerprint,title,description,priority,source,t,t)};
const systemScan=()=>{const findings=[];try{one('SELECT 1 n');findings.push({code:'db-ok',title:'Database connection healthy',description:'Database query check succeeded.',priority:'Low',source:'database',informational:true})}catch(e){findings.push({code:'db-down',title:'Database check failed',description:'Database query failed. New orders must not proceed.',priority:'Critical',source:'database'})}
if(!paystackSecret())findings.push({code:'paystack-missing',title:'Paystack is not configured',description:'Payment keys are not configured in the server environment. Payment checkout should remain unavailable.',priority:'High',source:'payments'});
const aged=one("SELECT COUNT(*) n FROM payments WHERE status='Pending' AND julianday(created_at) < julianday('now','-30 minutes')");if(aged?.n)findings.push({code:'pending-payments-aged',title:'Payments awaiting verification',description:`${aged.n} pending payment record(s) are older than 30 minutes. Recheck with Paystack; do not ask customers to pay again while uncertain.`,priority:'High',source:'payments'});
const mismatch=one("SELECT COUNT(*) n FROM orders o WHERE o.payment_status='Paid' AND NOT EXISTS(SELECT 1 FROM payments p WHERE p.order_id=o.id AND p.status='Paid')");if(mismatch?.n)findings.push({code:'payment-order-mismatch',title:'Payment/order inconsistency',description:`${mismatch.n} order(s) show Paid but have no paid payment record. Review urgently.`,priority:'Critical',source:'payments'});
const waiting=one("SELECT COUNT(*) n FROM orders WHERE payment_status='Paid' AND delivery_status IN('Not started','Pending')");if(waiting?.n)findings.push({code:'manual-delivery-queue',title:'Paid orders need manual fulfilment',description:`${waiting.n} paid order(s) are awaiting manual fulfilment. Supplier and automatic delivery are intentionally not connected.`,priority:'Medium',source:'delivery'});
const oldTickets=one("SELECT COUNT(*) n FROM tickets WHERE status IN('Open','Under review') AND julianday(created_at) < julianday('now','-24 hours')");if(oldTickets?.n)findings.push({code:'old-support-tickets',title:'Support tickets need attention',description:`${oldTickets.n} open ticket(s) are older than 24 hours.`,priority:'Medium',source:'support'});
findings.push({code:'backup-not-verified',title:'Backup restoration is not verified',description:'Local backup creation and integrity checks are available, but a restore drill and separate off-server copy are not verified. Complete both before launch.',priority:'Medium',source:'backup'});
findings.push({code:'supplier-not-connected',title:'Supplier integration postponed',description:'No supplier connection or automated delivery is configured, by design, until core testing is complete.',priority:'Low',source:'supplier'});
// Persist active findings without creating duplicates. Informational checks are not alert records.
findings.filter(f=>!f.informational).forEach(f=>alertUpsert(f.code,f.title,f.description,f.priority,f.source));
const autoResolveCodes=['paystack-missing','pending-payments-aged','payment-order-mismatch','manual-delivery-queue','old-support-tickets'];const activeCodes=new Set(findings.map(f=>f.code));for(const code of autoResolveCodes){if(!activeCodes.has(code))run("UPDATE system_alerts SET status='Resolved',resolved_at=?,last_seen=? WHERE fingerprint=? AND status IN('Active','Acknowledged')",now(),now(),code)}
return {checkedAt:now(),uptimeSeconds:Math.floor(process.uptime()),website:'Operational',database:findings.some(f=>f.code==='db-down')?'Offline':'Operational',payment:paystackSecret()?'Configured':'Not configured',paymentMode:paystackSecret().startsWith('sk_test_')?'Test mode':paystackSecret().startsWith('sk_live_')?'Live mode':'Unknown mode',supplier:'Not connected (postponed)',delivery:'Manual (not automated)',maintenanceMode:!!readConfig().maintenanceMode,findings};};

// Remove expired sessions and reset links at startup; expired records must never remain usable.
run('DELETE FROM sessions WHERE expires<=?',Date.now());run('UPDATE customers SET reset_hash=NULL,reset_exp=0 WHERE reset_exp<=?',Date.now());
const now=()=>new Date().toISOString(), sha=s=>crypto.createHash('sha256').update(s).digest('hex');
const log=(actor,action,detail)=>run('INSERT INTO activity_log(actor,action,detail,at) VALUES(?,?,?,?)',actor,action,detail||'',now());
const STATUSES=['Order Received','Awaiting Payment','Payment Confirmed','Processing','Delivered','Failed','Cancelled','Refund Pending','Refunded'];
const CATS=['Data not received','Wrong phone number','Payment problem','Delivery delay','Wrong bundle','Refund request','Other'];
const TSTAT=['Open','Under review','Awaiting customer','Resolved','Closed'];
const MTN=['024','054','055','059','025','053'];
const notify=(cid,title,body)=>run('INSERT INTO notifications(customer_id,title,body,at) VALUES(?,?,?,?)',cid,title,body||'',now()); // stored in-app only; no email/SMS connected
if(process.env.ADMIN_EMAIL&&process.env.ADMIN_PASSWORD&&!one('SELECT id FROM admins')){
  run('INSERT INTO admins(id,email,pass_hash,role,created_at) VALUES(?,?,?,?,?)',crypto.randomUUID(),process.env.ADMIN_EMAIL.toLowerCase(),bcrypt.hashSync(process.env.ADMIN_PASSWORD,10),'owner',now());
  console.log('Admin account created for',process.env.ADMIN_EMAIL);
}
// ---- Two-step login helpers (RFC 6238 authenticator codes, no extra packages)
const B32='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const b32enc=buf=>{let bits='',out='';for(const b of buf)bits+=b.toString(2).padStart(8,'0');for(let i=0;i<bits.length;i+=5)out+=B32[parseInt(bits.slice(i,i+5).padEnd(5,'0'),2)];return out};
const b32dec=str=>{let bits='';for(const ch of String(str).replace(/=+$/,'').toUpperCase()){const v=B32.indexOf(ch);if(v<0)throw new Error('bad base32');bits+=v.toString(2).padStart(5,'0')}const out=[];for(let i=0;i+8<=bits.length;i+=8)out.push(parseInt(bits.slice(i,i+8),2));return Buffer.from(out)};
const hotp=(secret,counter)=>{const b=Buffer.alloc(8);b.writeBigUInt64BE(BigInt(counter));const h=crypto.createHmac('sha1',b32dec(secret)).update(b).digest(),o=h[19]&15,n=((h[o]&0x7f)<<24)|(h[o+1]<<16)|(h[o+2]<<8)|h[o+3];return String(n%1000000).padStart(6,'0')};
// Returns the matching time-step number (truthy) or 0. A step that was already used is refused, so a code cannot be reused.
const totpCheck=(secret,code,lastUsed)=>{code=String(code||'').replace(/\s/g,'');if(!/^\d{6}$/.test(code)||!secret)return 0;const c=Math.floor(Date.now()/30000);for(let d=-1;d<=1;d++){if(c+d<=(lastUsed||0))continue;if(crypto.timingSafeEqual(Buffer.from(hotp(secret,c+d)),Buffer.from(code)))return c+d}return 0};
const newRecoveryCodes=()=>Array.from({length:8},()=>{const h=crypto.randomBytes(5).toString('hex').toUpperCase();return h.slice(0,5)+'-'+h.slice(5)});
const recoveryNorm=v=>String(v||'').toUpperCase().replace(/[^A-Z0-9]/g,'');
const useRecoveryCode=(admin,code)=>{let list=[];try{list=JSON.parse(admin.recovery_codes||'[]')}catch{}const h=sha(recoveryNorm(code));if(recoveryNorm(code).length<8||!list.includes(h))return false;run('UPDATE admins SET recovery_codes=? WHERE id=?',JSON.stringify(list.filter(x=>x!==h)),admin.id);return true};
const strongAdminPw=(p,email)=>typeof p==='string'&&p.length>=10&&p.length<=100&&/[A-Za-z]/.test(p)&&/\d/.test(p)&&p.toLowerCase()!==String(email||'').toLowerCase();
// Host-level recovery if the authenticator phone is lost: set ADMIN_RESET_2FA=1 with ADMIN_EMAIL, redeploy once, then remove it.
if(process.env.ADMIN_RESET_2FA==='1'&&process.env.ADMIN_EMAIL){const r=run('UPDATE admins SET totp_enabled=0,totp_secret=NULL,totp_pending=NULL,totp_last=0,recovery_codes=NULL WHERE email=?',process.env.ADMIN_EMAIL.toLowerCase());if(r.changes){log('system','admin_2fa_reset_by_host',process.env.ADMIN_EMAIL.toLowerCase());console.log('Two-step login was switched off for',process.env.ADMIN_EMAIL,'- remove ADMIN_RESET_2FA now.')}}
const app=express(); app.disable('x-powered-by'); app.set('trust proxy',1);
app.use((req,res,next)=>{res.set({'X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY','Referrer-Policy':'same-origin','Content-Security-Policy':"default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; frame-ancestors 'none'"});next()});
app.use(express.json({limit:'10kb',verify:(req,res,buf)=>{req.rawBody=Buffer.from(buf)}}));
const hits=new Map();
const limit=(name,max,ms)=>(req,res,next)=>{const k=name+req.ip,t=Date.now();let h=(hits.get(k)||[]).filter(x=>t-x<ms);if(h.length>=max)return res.status(429).json({error:'Too many attempts. Please wait a few minutes and try again.'});h.push(t);hits.set(k,h);if(hits.size>1000){for(const [key,items] of hits){if(!items.some(x=>t-x<ms))hits.delete(key);if(hits.size<=800)break;}}next()};
app.use('/api',(req,res,next)=>{if(req.path==='/paystack/webhook')return next();if(req.method!=='GET'&&req.get('x-requested-with')!=='uads')return res.status(403).json({error:'Request blocked.'});next()});
const cookie=(req,n)=>((req.headers.cookie||'').split(';').map(s=>s.trim().split('=')).find(p=>p[0]===n)||[])[1];
const COOK={customer:'uads_s',admin:'uads_a'};
function startSession(res,kind,uid){const t=crypto.randomBytes(32).toString('hex'),ex=Date.now()+(kind==='admin'?2:7)*864e5/(kind==='admin'?4:1);
  run('INSERT INTO sessions VALUES(?,?,?,?)',sha(t),uid,kind,ex);
  res.append('Set-Cookie',`${COOK[kind]}=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor((ex-Date.now())/1000)}${PROD?'; Secure':''}`);}
const auth=kind=>(req,res,next)=>{const t=cookie(req,COOK[kind]);const s=t&&one('SELECT * FROM sessions WHERE token_hash=? AND kind=? AND expires>?',sha(t),kind,Date.now());
  if(!s)return res.status(401).json({error:'Please log in.'});
  req.user=one(kind==='admin'?'SELECT id,email,role FROM admins WHERE id=?':'SELECT id,name,phone,email,created_at FROM customers WHERE id=?',s.user_id);
  if(!req.user){run('DELETE FROM sessions WHERE token_hash=?',s.token_hash);res.append('Set-Cookie',`${COOK[kind]}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${PROD?'; Secure':''}`);return res.status(401).json({error:'Please log in.'});}
  req.tok=sha(t);next()};
const endSession=(req,res,kind)=>{run('DELETE FROM sessions WHERE token_hash=?',req.tok);res.append('Set-Cookie',`${COOK[kind]}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${PROD?'; Secure':''}`)};
const bad=(res,m,c=400)=>res.status(c).json({error:m});
const paystackSecret=()=>process.env.PAYSTACK_SECRET_KEY||'';
async function paystackVerify(reference){
  const key=paystackSecret();if(!key)throw new Error('Paystack is not configured.');
  const response=await fetch('https://api.paystack.co/transaction/verify/'+encodeURIComponent(reference),{headers:{Authorization:'Bearer '+key},signal:AbortSignal.timeout(10000)});
  const data=await response.json().catch(()=>({}));
  if(!response.ok||!data.status||!data.data)throw new Error('Could not verify this payment with Paystack.');
  return data.data;
}
function applyVerifiedPayment(tx){
  // Make payment settlement atomic: duplicate/concurrent webhooks must not
  // create duplicate order events or customer notifications.
  db.exec('BEGIN IMMEDIATE');
  try{
    const p=one('SELECT * FROM payments WHERE reference=?',tx.reference);
    if(!p){db.exec('ROLLBACK');return {ok:false,reason:'Unknown payment reference'}};
    const o=one('SELECT * FROM orders WHERE id=?',p.order_id);
    if(!o){db.exec('ROLLBACK');return {ok:false,reason:'Order not found'}};
    if(tx.reference!==p.reference||tx.status!=='success'||tx.currency!=='GHS'||Number(tx.amount)!==Math.round(o.amount*100)){db.exec('ROLLBACK');return {ok:false,reason:'Payment details do not match the order'}};
    if(p.status==='Paid'&&o.payment_status==='Paid'){db.exec('COMMIT');return {ok:true,already:true,order:o};}
    run("UPDATE payments SET status='Paid' WHERE reference=?",tx.reference);
    run("UPDATE orders SET payment_status='Paid',status='Payment Confirmed',payment_confirmed_at=COALESCE(payment_confirmed_at,?) WHERE id=?",now(),o.id);
    run("INSERT INTO order_events(order_id,status,actor,at) VALUES(?,?,?,?)",o.id,'Payment Confirmed','paystack-verified',now());
    notify(o.customer_id,'Payment confirmed',`${o.ref}: Your payment was verified successfully. Data delivery is not automated yet.`);
    log('paystack','payment_verified',`${o.ref} ${tx.reference}`);
    db.exec('COMMIT');
    return {ok:true,order:o};
  }catch(e){try{db.exec('ROLLBACK')}catch{}throw e;}
}
const strongPw=p=>typeof p==='string'&&p.length>=8&&p.length<=100&&/[A-Za-z]/.test(p)&&/\d/.test(p);
const clean=(s,n)=>String(s||'').replace(/[\u0000-\u001f<>]/g,'').trim().slice(0,n);
const normPhone=p=>{let v=String(p||'').trim().replace(/[\s().-]/g,'');if(v.startsWith('+233'))v='0'+v.slice(4);else if(v.startsWith('00233'))v='0'+v.slice(5);else if(v.startsWith('233'))v='0'+v.slice(3);return v};
const isGhanaMobile=p=>/^0[0-9]{9}$/.test(p);
const hasMtnPrefix=p=>MTN.includes(p.slice(0,3));
// ---- customers
app.post('/api/register',limit('reg',10,36e5),(req,res)=>{
  const name=clean(req.body.name,80),phone=normPhone(req.body.phone),email=clean(req.body.email,120).toLowerCase(),pw=req.body.password;
  if(name.length<2)return bad(res,'Enter your full name.');
  if(!isGhanaMobile(phone))return bad(res,'Enter a valid Ghana mobile number, for example 0541234567 or +233541234567.');
  if(email&&!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))return bad(res,'That email address does not look right.');
  if(!strongPw(pw))return bad(res,'Password must be at least 8 characters with a letter and a number.');
  if(pw!==req.body.confirm)return bad(res,'The two passwords do not match.');
  if(one('SELECT id FROM customers WHERE phone=? OR (email IS NOT NULL AND email=?)',phone,email||'-'))return bad(res,'An account with this phone number or email already exists.',409);
  const id=crypto.randomUUID();run('INSERT INTO customers(id,name,phone,email,pass_hash,created_at) VALUES(?,?,?,?,?,?)',id,name,phone,email||null,bcrypt.hashSync(pw,10),now());
  startSession(res,'customer',id);log('customer:'+id,'register');res.json({ok:true});});
app.post('/api/login',limit('login',15,9e5),(req,res)=>{
  const idf=normPhone(req.body.id).toLowerCase(),c=one('SELECT * FROM customers WHERE phone=? OR email=?',idf,idf);
  if(c&&c.locked_until>Date.now())return bad(res,'Account locked for 15 minutes after too many wrong passwords.',423);
  if(!c||!bcrypt.compareSync(String(req.body.password||''),c.pass_hash)){if(c){const f=c.failed+1;run('UPDATE customers SET failed=?,locked_until=? WHERE id=?',f>=5?0:f,f>=5?Date.now()+9e5:0,c.id)}return bad(res,'Wrong phone/email or password.',401)}
  run('UPDATE customers SET failed=0 WHERE id=?',c.id);startSession(res,'customer',c.id);res.json({ok:true});});
app.post('/api/logout',auth('customer'),(req,res)=>{endSession(req,res,'customer');res.json({ok:true})});
app.get('/api/me',auth('customer'),(req,res)=>res.json(req.user));
app.patch('/api/me',auth('customer'),(req,res)=>{const name=clean(req.body.name,80),email=clean(req.body.email,120).toLowerCase();
  if(name.length<2)return bad(res,'Enter your full name.');if(email&&!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))return bad(res,'That email address does not look right.');
  try{run('UPDATE customers SET name=?,email=? WHERE id=?',name,email||null,req.user.id)}catch(e){return bad(res,'That email is already used.',409)}res.json({ok:true})});
app.post('/api/forgot',limit('forgot',5,36e5),(req,res)=>{const idf=normPhone(req.body.id).toLowerCase(),c=one('SELECT * FROM customers WHERE phone=? OR email=?',idf,idf);
  if(c){const t=crypto.randomBytes(16).toString('hex');run('UPDATE customers SET reset_hash=?,reset_exp=? WHERE id=?',sha(t),Date.now()+36e5,c.id);
    if(!PROD)console.log('[DEV ONLY] reset token for',c.phone,':',t); } // production needs an email/SMS service; none is connected
  res.json({ok:true,message:'If the account exists, reset instructions would be sent. Email/SMS sending is not connected yet.'});});
app.post('/api/reset',limit('reset',10,36e5),(req,res)=>{const c=one('SELECT * FROM customers WHERE reset_hash=? AND reset_exp>?',sha(String(req.body.token||'')),Date.now());
  if(!c)return bad(res,'This reset link is invalid or has expired.');if(!strongPw(req.body.password))return bad(res,'Password must be at least 8 characters with a letter and a number.');
  run('UPDATE customers SET pass_hash=?,reset_hash=NULL,failed=0,locked_until=0 WHERE id=?',bcrypt.hashSync(req.body.password,10),c.id);run("DELETE FROM sessions WHERE user_id=? AND kind='customer'",c.id);log('customer:'+c.id,'password_reset');res.json({ok:true});});
// ---- catalogue and orders
app.get('/api/products',(req,res)=>res.json(q('SELECT gb,network,price,active,description FROM products ORDER BY gb').map(p=>({...p,available:!!p.active&&p.price!=null}))));
app.get('/api/public-settings',(req,res)=>{const c=readConfig();res.json({businessName:c.businessName,description:c.description,siteNotice:c.siteNotice,maintenanceMode:!!c.maintenanceMode,supportHours:c.supportHours,supportPhone:c.supportPhone,supportEmail:c.supportEmail,whatsappLink:c.whatsappLink})});
app.get('/api/announcements',(req,res)=>res.json(q(`SELECT id,title,body,type,pinned,created_at FROM announcements WHERE active=1 AND (start_at IS NULL OR start_at<=?) AND (expires_at IS NULL OR expires_at>?) ORDER BY pinned DESC,id DESC LIMIT 20`,now(),now())));
app.post('/api/orders',auth('customer'),limit('order',20,36e5),(req,res)=>{
  if(readConfig().maintenanceMode)return bad(res,'Ordering is temporarily disabled while UADS is under maintenance. Please try again later.',503);
  const gb=Number(req.body.gb),rc=normPhone(req.body.recipient),idem=clean(req.body.idem_key,60)||null,p=one('SELECT * FROM products WHERE gb=?',gb);
  if(!p||!p.active||p.price==null)return bad(res,'This bundle is not available right now.');
  if(!isGhanaMobile(rc))return bad(res,'Enter a valid Ghana mobile number, for example 0541234567 or +233541234567.');
  if(!hasMtnPrefix(rc))return bad(res,'This number does not use a commonly allocated MTN Ghana prefix. Check the number or use an MTN number.');
  const dup=one("SELECT * FROM orders WHERE customer_id=? AND ((idem_key IS NOT NULL AND idem_key=?) OR (gb=? AND recipient=? AND status='Awaiting Payment' AND created_at>?))",req.user.id,idem,gb,rc,new Date(Date.now()-6e5).toISOString());
  if(dup)return res.json({ref:dup.ref,duplicate:true});
  const id=crypto.randomUUID(),ref='UADS-'+now().slice(0,10).replace(/-/g,'')+'-'+crypto.randomBytes(6).toString('hex').toUpperCase();
  run('INSERT INTO orders(id,ref,customer_id,gb,recipient,amount,status,idem_key,created_at) VALUES(?,?,?,?,?,?,?,?,?)',id,ref,req.user.id,gb,rc,p.price,'Awaiting Payment',idem,now());
  run('INSERT INTO order_events(order_id,status,actor,at) VALUES(?,?,?,?)',id,'Order Received','system',now());run('INSERT INTO order_events(order_id,status,actor,at) VALUES(?,?,?,?)',id,'Awaiting Payment','system',now());
  notify(req.user.id,'Order received',`${ref}: ${gb}GB for ${rc}. Payment is not connected yet.`);res.json({ref,duplicate:false,recipient:rc,network_check:'MTN prefix match only; active network and SIM ownership have not been verified.'});});
app.post('/api/orders/:ref/cancel',auth('customer'),limit('cancel',10,36e5),(req,res)=>{const o=one('SELECT * FROM orders WHERE ref=? AND customer_id=?',clean(req.params.ref,48).toUpperCase(),req.user.id);if(!o)return bad(res,'Order not found on your account.',404);if(o.payment_status==='Paid')return bad(res,'Paid orders cannot be cancelled here. Please contact support.',409);if(one("SELECT id FROM payments WHERE order_id=? AND status='Pending' LIMIT 1",o.id))return bad(res,'A payment attempt is pending. Please check payment status or contact support before cancelling.',409);if(o.status!=='Awaiting Payment')return bad(res,'This order can no longer be cancelled.',409);run("UPDATE orders SET status='Cancelled' WHERE id=?",o.id);run('INSERT INTO order_events(order_id,status,actor,at) VALUES(?,?,?,?)',o.id,'Cancelled','customer:'+req.user.id,now());notify(req.user.id,'Order cancelled',`${o.ref}: Your unpaid order was cancelled.`);res.json({ok:true});});
// ---- Paystack payment lifecycle (requires PAYSTACK_SECRET_KEY set server-side)
app.post('/api/payments/initialize',auth('customer'),limit('payinit',12,36e5),async(req,res)=>{
  const ref=clean(req.body.ref,48).toUpperCase(),o=one('SELECT * FROM orders WHERE ref=? AND customer_id=?',ref,req.user.id);
  if(!o)return bad(res,'Order not found on your account.',404);
  if(o.payment_status==='Paid')return res.json({ok:true,paid:true,ref:o.ref});
  if(o.status!=='Awaiting Payment')return bad(res,'Only orders awaiting payment can start checkout.',409);
  if(!paystackSecret()||!process.env.PUBLIC_URL)return bad(res,'Payment is not configured yet. Please contact UADS support.',503);if(!paystackSecret().startsWith('sk_test_'))return bad(res,'UADS prototype accepts Paystack test keys only. Live payments are disabled.',503);try{const site=new URL(process.env.PUBLIC_URL);if(site.protocol!=='https:')return bad(res,'Payment website must use HTTPS.',503)}catch{return bad(res,'Payment website URL is not configured correctly.',503)}
  const customer=one('SELECT name,email,phone FROM customers WHERE id=?',req.user.id);
  if(!customer.email)return bad(res,'Add your email address to your account before paying.');
  // Reserve a single pending attempt before calling Paystack. The partial unique
  // index makes this safe even if two checkout requests arrive together.
  const reference='UADS_'+Date.now()+'_'+crypto.randomBytes(8).toString('hex');
  try{run('INSERT INTO payments(id,order_id,provider,reference,amount,status,created_at) VALUES(?,?,?,?,?,?,?)',crypto.randomUUID(),o.id,'Paystack',reference,o.amount,'Pending',now());}
  catch(e){if(String(e.message).includes('one_pending_payment_per_order')||String(e.message).includes('UNIQUE constraint failed: payments.order_id'))return bad(res,'A payment attempt already exists for this order. Check its status before trying again.',409);throw e;}
  try{
    const response=await fetch('https://api.paystack.co/transaction/initialize',{method:'POST',headers:{Authorization:'Bearer '+paystackSecret(),'Content-Type':'application/json'},body:JSON.stringify({email:customer.email,amount:Math.round(o.amount*100),currency:'GHS',reference,metadata:{order_ref:o.ref,customer_id:o.customer_id,gb:o.gb,recipient:o.recipient},callback_url:(process.env.PUBLIC_URL||'')+'/app.html?reference='+encodeURIComponent(reference)+'#dash'}),signal:AbortSignal.timeout(10000)});
    const data=await response.json().catch(()=>({}));
    if(!response.ok||!data.status||!data.data?.authorization_url){run("UPDATE payments SET status='Failed' WHERE reference=?",reference);return bad(res,'Paystack could not start checkout. Please try again.',502);}
    log('customer:'+req.user.id,'payment_initialized',o.ref);
    res.json({ok:true,authorization_url:data.data.authorization_url,reference});
  }catch(e){
    // A network timeout can happen after Paystack received the request. Keep the
    // attempt pending so a retry cannot accidentally create a second charge.
    console.error('Paystack initialization error:',e.message);bad(res,'Payment setup could not be confirmed. Do not retry yet; contact support with your order reference.',502)
  }
});
app.post('/api/payments/verify',auth('customer'),limit('payverify',20,36e5),async(req,res)=>{
  const reference=clean(req.body.reference,100),p=one('SELECT * FROM payments WHERE reference=? AND order_id IN (SELECT id FROM orders WHERE customer_id=?)',reference,req.user.id);
  if(!p)return bad(res,'Payment reference not found.',404);
  try{const tx=await paystackVerify(reference);const result=applyVerifiedPayment(tx);if(!result.ok)return bad(res,result.reason,400);res.json({ok:true,paid:true,order_ref:result.order.ref,already:!!result.already});}
  catch(e){console.error('Paystack verification error:',e.message);bad(res,'Payment could not be verified yet. If you were charged, contact support with your order reference.',502)}
});
app.post('/api/paystack/webhook',async(req,res)=>{
  const key=paystackSecret(),sig=req.get('x-paystack-signature');if(!key||!sig||!req.rawBody)return res.sendStatus(401);
  const expected=crypto.createHmac('sha512',key).update(req.rawBody).digest('hex');
  const a=Buffer.from(sig),b=Buffer.from(expected);if(a.length!==b.length||!crypto.timingSafeEqual(a,b))return res.sendStatus(401);
  if(req.body?.event==='charge.success'&&req.body?.data?.reference){
    try{const tx=await paystackVerify(req.body.data.reference);applyVerifiedPayment(tx);}catch(e){console.error('Paystack webhook verification error:',e.message);return res.sendStatus(500)}
  }
  res.sendStatus(200);
});
const ORD='SELECT ref,gb,recipient,amount,status,payment_status,delivery_status,created_at,payment_confirmed_at,delivery_started_at,delivered_at,delivery_reference,delivery_notes FROM orders';
app.get('/api/orders',auth('customer'),(req,res)=>res.json(q(ORD+' WHERE customer_id=? ORDER BY created_at DESC',req.user.id)));
app.get('/api/orders/:ref',auth('customer'),(req,res)=>{const o=one(ORD+' WHERE ref=? AND customer_id=?',req.params.ref,req.user.id);if(!o)return bad(res,'Order not found.',404);
  res.json({...o,history:q('SELECT status,at FROM order_events WHERE order_id=(SELECT id FROM orders WHERE ref=?) ORDER BY id',req.params.ref)})});
// Customer-only payment status refresh. It exposes only the signed-in customer's own order.
app.get('/api/orders/:ref/payment-status',auth('customer'),limit('paymentstatus',60,9e5),(req,res)=>{
  const ref=clean(req.params.ref,48).toUpperCase();
  const o=one('SELECT id,ref,status,payment_status,delivery_status,created_at FROM orders WHERE ref=? AND customer_id=?',ref,req.user.id);
  if(!o)return bad(res,'Order not found on your account.',404);
  const p=one('SELECT status,created_at FROM payments WHERE order_id=? ORDER BY created_at DESC LIMIT 1',o.id);
  let payment_state='awaiting_payment',message='No payment attempt has been started for this order.';
  if(o.payment_status==='Paid'){payment_state='confirmed';message='Payment confirmed by server verification. Data delivery is not automated yet.';}
  else if(p?.status==='Pending'){payment_state='processing';message='Payment is still being checked. Do not pay again while this status is showing.';}
  else if(p?.status==='Failed'){payment_state='unsuccessful';message='The latest payment attempt was not completed. You may start a new checkout if the order is still awaiting payment.';}
  res.json({ref:o.ref,order_status:o.status,payment_status:o.payment_status,delivery_status:o.delivery_status,payment_state,message,updated_at:p?.created_at||o.created_at});
});
app.get('/api/track/:ref',limit('track',30,9e5),(req,res)=>{const o=one('SELECT ref,gb,status,payment_status,delivery_status,created_at,payment_confirmed_at,delivery_started_at,delivered_at FROM orders WHERE ref=?',clean(req.params.ref,40).toUpperCase());
  if(!o)return bad(res,'No order found with that reference.',404);const end=o.delivered_at||now(),start=o.payment_confirmed_at;const elapsed=start?Math.max(0,Math.floor((Date.parse(end)-Date.parse(start))/1000)):null;const deliverySeconds=o.delivery_started_at&&o.delivered_at?Math.max(0,Math.floor((Date.parse(o.delivered_at)-Date.parse(o.delivery_started_at))/1000)):null;res.json({...o,elapsedSeconds:elapsed,deliverySeconds,history:q('SELECT status,at FROM order_events WHERE order_id=(SELECT id FROM orders WHERE ref=?) ORDER BY id',o.ref)});});
app.get('/api/notifications',auth('customer'),(req,res)=>res.json(q('SELECT id,title,body,at,read_at,(read_at IS NULL) AS unread FROM notifications WHERE customer_id=? ORDER BY id DESC LIMIT 50',req.user.id)));
app.patch('/api/notifications/:id/read',auth('customer'),(req,res)=>{const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<1)return bad(res,'Notification not found.',404);const n=one('SELECT id FROM notifications WHERE id=? AND customer_id=?',id,req.user.id);if(!n)return bad(res,'Notification not found.',404);run('UPDATE notifications SET read_at=COALESCE(read_at,?) WHERE id=? AND customer_id=?',now(),id,req.user.id);res.json({ok:true})});
app.post('/api/tickets',auth('customer'),limit('ticket',10,36e5),(req,res)=>{const cat=req.body.category,d=clean(req.body.description,1000),ref=clean(req.body.order_ref,40).toUpperCase()||null;
  if(!CATS.includes(cat))return bad(res,'Choose a problem category.');if(d.length<10)return bad(res,'Describe the problem in at least 10 characters.');
  if(ref&&!one('SELECT id FROM orders WHERE ref=? AND customer_id=?',ref,req.user.id))return bad(res,'That order reference is not on your account.');
  const no='TKT-'+crypto.randomBytes(8).toString('hex').toUpperCase();run('INSERT INTO tickets(ticket_no,customer_id,order_ref,category,description,created_at) VALUES(?,?,?,?,?,?)',no,req.user.id,ref,cat,d,now());notify(req.user.id,'Support request received',`${no}: We have received your request and will review it.`);res.json({ticket_no:no})});
app.get('/api/tickets',auth('customer'),(req,res)=>res.json(q('SELECT ticket_no,order_ref,category,description,status,response,created_at FROM tickets WHERE customer_id=? ORDER BY id DESC',req.user.id)));
// Refund workflow is record/review only. No refund payout integration exists.
const REFUND_REASONS=['Payment deducted/order not created','Paid but not delivered','Duplicate payment','Order failed','Wrong recipient','Other'];
const REFUND_STATES=['Requested','Under review','Approved','Rejected','Processing','Completed','Failed'];
app.post('/api/refunds',auth('customer'),limit('refundrequest',5,36e5),(req,res)=>{const ref=clean(req.body.order_ref,48).toUpperCase(),reason=req.body.reason,details=clean(req.body.details,1000);if(!ref||!REFUND_REASONS.includes(reason))return bad(res,'Choose a valid order and refund reason.');const o=one('SELECT * FROM orders WHERE ref=? AND customer_id=?',ref,req.user.id);if(!o)return bad(res,'Order not found on your account.',404);if(o.payment_status!=='Paid')return bad(res,'Refund requests can only be submitted for verified paid orders.',409);if(o.status==='Refunded')return bad(res,'This order is already marked refunded.',409);if(one("SELECT id FROM refunds WHERE order_id=? AND status IN('Requested','Under review','Approved','Processing')",o.id))return bad(res,'A refund request for this order is already active.',409);const rr='RFD-'+crypto.randomBytes(7).toString('hex').toUpperCase();run('INSERT INTO refunds(refund_ref,order_id,customer_id,reason,details,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',rr,o.id,req.user.id,reason,details,now(),now());notify(req.user.id,'Refund request received',`${rr} for order ${ref} is Requested. Refunds are reviewed manually; no refund has been sent yet.`);log('customer:'+req.user.id,'refund_requested',`${rr} ${ref} ${reason}`);res.status(201).json({refund_ref:rr,status:'Requested',message:'Your request is recorded. This does not mean a refund has been sent.'});});
app.get('/api/refunds',auth('customer'),(req,res)=>res.json(q('SELECT r.refund_ref,o.ref order_ref,o.amount order_amount,r.reason,r.details,r.status,r.admin_note,r.confirmation_evidence,r.created_at,r.updated_at FROM refunds r JOIN orders o ON o.id=r.order_id WHERE r.customer_id=? ORDER BY r.id DESC',req.user.id)));
// Delivery disputes are separate from refunds. Only the owning customer may dispute a delivered order.
const DISPUTE_REASONS=['Data not received','Wrong bundle delivered','Wrong recipient received data','Delivery confirmation looks incorrect','Other'];
const DISPUTE_STATES=['Submitted','Under review','Awaiting customer','Resolved','Rejected'];
app.post('/api/delivery-disputes',auth('customer'),limit('deliverydispute',5,36e5),(req,res)=>{const ref=clean(req.body.order_ref,48).toUpperCase(),reason=req.body.reason,details=clean(req.body.details,1000);if(!ref||!DISPUTE_REASONS.includes(reason))return bad(res,'Choose a valid order and dispute reason.');if(details.length<10)return bad(res,'Explain the delivery problem in at least 10 characters.');const o=one('SELECT * FROM orders WHERE ref=? AND customer_id=?',ref,req.user.id);if(!o)return bad(res,'Order not found on your account.',404);if(o.payment_status!=='Paid'||o.delivery_status!=='Delivered'||o.status!=='Delivered')return bad(res,'Only a verified paid order marked Delivered can be disputed here.');if(one("SELECT id FROM delivery_disputes WHERE order_id=? AND status IN('Submitted','Under review','Awaiting customer')",o.id))return bad(res,'An active delivery dispute already exists for this order.',409);const dr='DSP-'+crypto.randomBytes(7).toString('hex').toUpperCase(),at=now();run('INSERT INTO delivery_disputes(dispute_ref,order_id,customer_id,reason,details,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',dr,o.id,req.user.id,reason,details,at,at);notify(req.user.id,'Delivery dispute received',`${dr} for order ${ref} has been submitted for review. Your order remains marked Delivered while we investigate.`);log('customer:'+req.user.id,'delivery_dispute_submitted',`${dr} ${ref} ${reason}`);res.status(201).json({ok:true,dispute_ref:dr,status:'Submitted',message:'Your report has been received. This does not automatically change the order or issue a refund.'});});
app.get('/api/delivery-disputes',auth('customer'),(req,res)=>res.json(q('SELECT d.dispute_ref,o.ref order_ref,d.reason,d.details,d.status,d.admin_note,d.created_at,d.updated_at,d.resolved_at FROM delivery_disputes d JOIN orders o ON o.id=d.order_id WHERE d.customer_id=? ORDER BY d.id DESC',req.user.id)));
// ---- admin (separate login and cookie)
app.post('/api/admin/login',limit('alogin',8,9e5),(req,res)=>{const email=clean(req.body.email,120).toLowerCase(),a=one('SELECT * FROM admins WHERE email=?',email);
  if(a&&a.locked_until>Date.now())return bad(res,'Locked for 15 minutes.',423);
  const fail=(why)=>{if(a){const f=a.failed+1;run('UPDATE admins SET failed=?,locked_until=? WHERE id=?',f>=5?0:f,f>=5?Date.now()+9e5:0,a.id)}log('admin:'+(email||'unknown'),'login_failed',why+' · ip '+clean(req.ip,60));return bad(res,why==='wrong code'?'That code is not correct. Check the code in your authenticator app, or use a recovery code.':'Wrong email or password.',401)};
  if(!a||!bcrypt.compareSync(String(req.body.password||''),a.pass_hash))return fail('wrong password');
  if(a.totp_enabled){const code=String(req.body.code||'').trim();
    if(!code)return res.status(401).json({error:'Enter the 6-digit code from your authenticator app.',needCode:true});
    const step=totpCheck(a.totp_secret,code,a.totp_last);
    if(step)run('UPDATE admins SET totp_last=? WHERE id=?',step,a.id);
    else if(useRecoveryCode(a,code))log('admin:'+a.email,'recovery_code_used','one recovery code was used to sign in');
    else return fail('wrong code');}
  run('UPDATE admins SET failed=0 WHERE id=?',a.id);startSession(res,'admin',a.id);log('admin:'+a.email,'login','ip '+clean(req.ip,60)+(a.totp_enabled?' · two-step passed':''));res.json({ok:true});});
app.post('/api/admin/logout',auth('admin'),(req,res)=>{endSession(req,res,'admin');res.json({ok:true})});
const A=auth('admin');
app.get('/api/admin/settings',A,(req,res)=>{const c=readConfig();res.json({...c,paystackConfigured:!!paystackSecret(),paystackMode:paystackSecret().startsWith('sk_test_')?'Test mode':paystackSecret().startsWith('sk_live_')?'Live mode':'Unknown mode',deliveryMode:'Manual (not automated)'})});
app.put('/api/admin/settings',A,(req,res)=>{const old=readConfig(),b=req.body||{},c={...old};
for(const k of ['businessName','description','supportPhone','supportEmail','whatsappLink','supportHours','siteNotice','privacyPolicyUrl','termsUrl','refundPolicyUrl'])if(k in b)c[k]=clean(b[k],k==='siteNotice'?500:k==='description'?300:160);
if(!c.businessName.trim())return bad(res,'Business name cannot be empty.');
if(c.supportEmail&&!/^\S+@\S+\.\S+$/.test(c.supportEmail))return bad(res,'Enter a valid support email address.');
for(const k of ['whatsappLink','privacyPolicyUrl','termsUrl','refundPolicyUrl'])if(c[k]){try{const u=new URL(c[k]);if(u.protocol!=='https:')return bad(res,'Website links must use HTTPS.')}catch{return bad(res,'One of the website links is invalid.')}}
if('maintenanceMode' in b)c.maintenanceMode=!!b.maintenanceMode;
if('pendingExpiryHours' in b){const n=Number(b.pendingExpiryHours);if(!Number.isInteger(n)||n<1||n>72)return bad(res,'Pending order expiry must be between 1 and 72 hours.');c.pendingExpiryHours=n;}
if('paystackFeePercent' in b){const n=Number(b.paystackFeePercent);if(!Number.isFinite(n)||n<0||n>10)return bad(res,'Paystack fee % must be between 0 and 10.');c.paystackFeePercent=n;}
// Currency and country are fixed for the initial Ghana launch; delivery mode is not editable while supplier integration is postponed.
c.currency='GHS';c.country='Ghana';c.deliveryMode='Manual (not automated)';writeConfig(c);log('admin:'+req.user.email,'business_settings',JSON.stringify({changed:Object.keys(b).filter(k=>k in c),maintenanceMode:c.maintenanceMode}));res.json({ok:true,settings:c})});
app.get('/api/admin/system-health',A,(req,res)=>{try{res.json(systemScan())}catch(e){res.status(500).json({website:'Unknown',database:'Unknown',error:'Health check could not complete safely.'})}});
// Local, admin-only SQLite backups. Files are stored outside public assets and are never exposed as static downloads.
const BACKUP_DIR=process.env.UADS_BACKUP_DIR||path.join(__dirname,'backups');
const safeBackupName=n=>typeof n==='string'&&/^uads-backup-[0-9TZ-]+\.sqlite$/.test(n)&&path.basename(n)===n;
const verifyBackupFile=file=>{const check=new DatabaseSync(file,{readOnly:true});try{const integrity=check.prepare('PRAGMA integrity_check').get();const tables=check.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(x=>x.name);return integrity?.integrity_check==='ok'&&['customers','orders','payments','refunds','settings'].every(t=>tables.includes(t))}finally{check.close()}};
app.get('/api/admin/backups',A,(req,res)=>{try{fs.mkdirSync(BACKUP_DIR,{recursive:true,mode:0o700});const files=fs.readdirSync(BACKUP_DIR).filter(safeBackupName).map(name=>{const st=fs.statSync(path.join(BACKUP_DIR,name));return{name,sizeBytes:st.size,createdAt:st.mtime.toISOString(),verified:(()=>{try{return verifyBackupFile(path.join(BACKUP_DIR,name))}catch{return false}})()}}).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));res.json({backups:files,storage:'Local server storage; not downloadable from the public website.',lastVerified:one("SELECT value FROM settings WHERE key='backup_last_verified'")?.value||null})}catch(e){res.status(500).json({error:'Could not safely list or verify backups.'})}});
app.post('/api/admin/backups',A,limit('backupcreate',3,3600000),async(req,res)=>{let file='';try{fs.mkdirSync(BACKUP_DIR,{recursive:true,mode:0o700});file='uads-backup-'+new Date().toISOString().replace(/[:.]/g,'-')+'.sqlite';const dest=path.join(BACKUP_DIR,file);await backup(db,dest);if(!verifyBackupFile(dest)){fs.unlinkSync(dest);return bad(res,'Backup verification failed; invalid backup was removed.',500)}run("INSERT INTO settings(key,value) VALUES('backup_last_verified',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",now());log('admin:'+req.user.email,'backup_created',file+' (integrity verified)');res.json({ok:true,name:file,verified:true,sizeBytes:fs.statSync(dest).size,note:'Backup stored privately on the server. Copy it to a separate secure location before relying on it for disaster recovery.'})}catch(e){if(file){try{fs.unlinkSync(path.join(BACKUP_DIR,file))}catch{}}res.status(500).json({error:'Backup creation or verification failed.'})}});
app.get('/api/admin/alerts',A,(req,res)=>res.json(q("SELECT * FROM system_alerts ORDER BY CASE priority WHEN 'Critical' THEN 1 WHEN 'High' THEN 2 WHEN 'Medium' THEN 3 ELSE 4 END,first_seen DESC LIMIT 100")));
app.patch('/api/admin/alerts/:id',A,(req,res)=>{const a=one('SELECT * FROM system_alerts WHERE id=?',Number(req.params.id));if(!a)return bad(res,'Alert not found.',404);const status=req.body.status;if(!['Active','Acknowledged','Resolved'].includes(status))return bad(res,'Invalid alert status.');const note=clean(req.body.notes,500);run('UPDATE system_alerts SET status=?,acknowledged_by=CASE WHEN ?="Acknowledged" THEN ? ELSE acknowledged_by END,acknowledged_at=CASE WHEN ?="Acknowledged" THEN ? ELSE acknowledged_at END,resolved_at=CASE WHEN ?="Resolved" THEN ? WHEN ?="Active" THEN NULL ELSE resolved_at END,notes=CASE WHEN ?<>"" THEN ? ELSE notes END WHERE id=?',status,status,'admin:'+req.user.email,status,now(),status,now(),status,note,note,a.id);log('admin:'+req.user.email,'alert_status',`${a.fingerprint} -> ${status}`);res.json({ok:true})});
app.post('/api/admin/announcements',A,(req,res)=>{const title=clean(req.body.title,100),body=clean(req.body.body,1000),type=['General','Network issue','Payment notice','Delivery delay','Maintenance','Promotion','Security'].includes(req.body.type)?req.body.type:'General';if(!title||body.length<2)return bad(res,'Enter an announcement title and message.');let start=req.body.start_at||null,expiry=req.body.expires_at||null;if(start&&isNaN(Date.parse(start)))return bad(res,'Start date is invalid.');if(expiry&&isNaN(Date.parse(expiry)))return bad(res,'Expiry date is invalid.');if(start&&expiry&&Date.parse(expiry)<=Date.parse(start))return bad(res,'Expiry must be after start.');run('INSERT INTO announcements(title,body,type,active,pinned,start_at,expires_at,created_by,created_at) VALUES(?,?,?,1,?,?,?, ?,?)',title,body,type,req.body.pinned?1:0,start,expiry,'admin:'+req.user.email,now());if(req.body.notifyCustomers){for(const c of q('SELECT id FROM customers'))notify(c.id,title,body)}log('admin:'+req.user.email,'announcement_created',title);res.json({ok:true})});
app.get('/api/admin/announcements',A,(req,res)=>res.json(q('SELECT * FROM announcements ORDER BY id DESC LIMIT 100')));
app.patch('/api/admin/announcements/:id',A,(req,res)=>{const a=one('SELECT * FROM announcements WHERE id=?',Number(req.params.id));if(!a)return bad(res,'Announcement not found.',404);if('active' in req.body)run('UPDATE announcements SET active=? WHERE id=?',req.body.active?1:0,a.id);if('pinned' in req.body)run('UPDATE announcements SET pinned=? WHERE id=?',req.body.pinned?1:0,a.id);log('admin:'+req.user.email,'announcement_update',`${a.id}`);res.json({ok:true})});
app.get('/api/admin/stats',A,(req,res)=>{const c=s=>one(s).n;const speed=one("SELECT COUNT(*) n,COALESCE(AVG((julianday(delivered_at)-julianday(payment_confirmed_at))*86400),0) avg,COALESCE(MIN((julianday(delivered_at)-julianday(payment_confirmed_at))*86400),0) fastest,COALESCE(MAX((julianday(delivered_at)-julianday(payment_confirmed_at))*86400),0) slowest FROM orders WHERE payment_confirmed_at IS NOT NULL AND delivered_at IS NOT NULL");const waiting=one("SELECT COUNT(*) n FROM orders WHERE payment_status='Paid' AND delivery_status<>'Delivered' AND payment_confirmed_at IS NOT NULL");res.json({orders:c('SELECT COUNT(*) n FROM orders'),pending:c("SELECT COUNT(*) n FROM orders WHERE status IN('Awaiting Payment','Payment Confirmed','Processing')"),delivered:c("SELECT COUNT(*) n FROM orders WHERE status='Delivered'"),failed:c("SELECT COUNT(*) n FROM orders WHERE status='Failed'"),customers:c('SELECT COUNT(*) n FROM customers'),openTickets:c("SELECT COUNT(*) n FROM tickets WHERE status IN('Open','Under review')"),revenue:one("SELECT COALESCE(SUM(amount),0) n FROM orders WHERE payment_status='Paid'").n,deliverySpeed:{completedCount:speed.n,averageSeconds:Math.round(speed.avg),fastestSeconds:Math.round(speed.fastest),slowestSeconds:Math.round(speed.slowest),waitingCount:waiting.n,successRate:one("SELECT CASE WHEN COUNT(*)=0 THEN 0 ELSE ROUND(100.0*SUM(CASE WHEN status='Delivered' THEN 1 ELSE 0 END)/COUNT(*),1) END rate FROM orders WHERE payment_status='Paid' AND status IN('Delivered','Failed')").rate},profit:null,profitNote:'For profit after supplier cost, Paystack fees and other costs, see the Net profit report.'})});
app.get('/api/admin/orders',A,(req,res)=>res.json(q('SELECT o.ref,o.gb,o.recipient,o.amount,o.status,o.payment_status,o.delivery_status,o.created_at,o.payment_confirmed_at,o.delivery_started_at,o.delivered_at,o.delivered_by,o.delivery_reference,o.delivery_notes,c.name,c.phone customer_phone,(SELECT COUNT(*) FROM delivery_attempts da WHERE da.order_id=o.id) delivery_attempt_count FROM orders o JOIN customers c ON c.id=o.customer_id ORDER BY o.created_at DESC LIMIT 200')));
app.get('/api/admin/delivery-speed-report',A,(req,res)=>res.json(q("SELECT date(delivered_at) day,COUNT(*) delivered_count,ROUND(AVG((julianday(delivered_at)-julianday(payment_confirmed_at))*86400)) average_seconds,ROUND(MIN((julianday(delivered_at)-julianday(payment_confirmed_at))*86400)) fastest_seconds,ROUND(MAX((julianday(delivered_at)-julianday(payment_confirmed_at))*86400)) slowest_seconds FROM orders WHERE payment_confirmed_at IS NOT NULL AND delivered_at IS NOT NULL AND delivered_at>=datetime('now','-14 days') GROUP BY date(delivered_at) ORDER BY day DESC")));
app.get('/api/admin/customers',A,(req,res)=>res.json(q('SELECT id,name,phone,email,created_at FROM customers ORDER BY created_at DESC LIMIT 200')));
app.get('/api/admin/sales-analytics',A,(req,res)=>{const daily=q("SELECT date(created_at) day,COUNT(*) orders,COALESCE(SUM(CASE WHEN payment_status='Paid' THEN amount ELSE 0 END),0) revenue FROM orders WHERE created_at>=datetime('now','-30 days') GROUP BY date(created_at) ORDER BY day DESC");const bundles=q("SELECT gb,COUNT(*) orders,COALESCE(SUM(CASE WHEN payment_status='Paid' THEN amount ELSE 0 END),0) revenue,COALESCE(SUM(CASE WHEN payment_status='Paid' THEN 1 ELSE 0 END),0) paid_orders FROM orders GROUP BY gb ORDER BY orders DESC,gb");const repeat=one("SELECT COUNT(*) n FROM (SELECT customer_id FROM orders WHERE payment_status='Paid' GROUP BY customer_id HAVING COUNT(*)>1)").n;const total=one("SELECT COUNT(DISTINCT customer_id) n FROM orders WHERE payment_status='Paid'").n;res.json({daily,bundles,repeatCustomers:repeat,paidCustomers:total});});
app.get('/api/admin/products',A,(req,res)=>res.json(q('SELECT * FROM products ORDER BY gb')));
// Reseller management: supplier directory and wholesale-cost records. This is bookkeeping only; suppliers are not contacted.
const resellerData=()=>{const row=one("SELECT value FROM settings WHERE key='reseller_data'");try{return row?JSON.parse(row.value):{suppliers:[],costs:{}}}catch{return {suppliers:[],costs:{}}}};
app.get('/api/admin/reselling',A,(req,res)=>{const d=resellerData(),products=q('SELECT gb,price,active FROM products ORDER BY gb');res.json({suppliers:d.suppliers,costs:d.costs,products:products.map(p=>({...p,wholesaleCost:d.costs[String(p.gb)]??null,profit:p.price!=null&&d.costs[String(p.gb)]!=null?Number((p.price-d.costs[String(p.gb)]).toFixed(2)):null}))});});
app.put('/api/admin/reselling',A,(req,res)=>{let suppliers=Array.isArray(req.body.suppliers)?req.body.suppliers:[],costs=req.body.costs&&typeof req.body.costs==='object'?req.body.costs:{};suppliers=suppliers.slice(0,100).map(x=>({id:clean(x.id,40)||crypto.randomUUID(),name:clean(x.name,100),contact:clean(x.contact,100),notes:clean(x.notes,300),status:['Considering','Verified','Paused'].includes(x.status)?x.status:'Considering'})).filter(x=>x.name);const cleanCosts={};for(const [gb,v] of Object.entries(costs)){if(!/^([1-9]|[12][0-9]|30)$/.test(gb))continue;if(v===''||v==null)continue;const n=Number(v);if(Number.isFinite(n)&&n>=0&&n<=10000)cleanCosts[gb]=n}run("INSERT INTO settings(key,value) VALUES('reseller_data',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",JSON.stringify({suppliers,costs:cleanCosts}));log('admin:'+req.user.email,'reseller_data_updated',`${suppliers.length} suppliers; ${Object.keys(cleanCosts).length} wholesale costs`);res.json({ok:true})});
app.put('/api/admin/products/:gb',A,(req,res)=>{const p=one('SELECT * FROM products WHERE gb=?',Number(req.params.gb));if(!p)return bad(res,'Bundle not found.',404);
  let price=req.body.price;if(price===''||price==null)price=null;else{price=Number(price);if(!Number.isFinite(price)||price<=0||price>10000)return bad(res,'Enter a price greater than 0.')}
  run('UPDATE products SET price=?,active=?,description=? WHERE gb=?',price,req.body.active?1:0,clean(req.body.description,200),p.gb);log('admin:'+req.user.email,'product',`${p.gb}GB price=${price} active=${req.body.active?1:0}`);res.json({ok:true})});
// Manual delivery failure and retry workflow. It records operator actions only; it never sends data.
app.get('/api/admin/orders/:ref/delivery-attempts',A,(req,res)=>{const o=one('SELECT id FROM orders WHERE ref=?',clean(req.params.ref,48).toUpperCase());if(!o)return bad(res,'Order not found.',404);res.json(q('SELECT outcome,reason,notes,actor,at FROM delivery_attempts WHERE order_id=? ORDER BY id DESC LIMIT 30',o.id))});
app.patch('/api/admin/orders/:ref/delivery-failure',A,(req,res)=>{
 const ref=clean(req.params.ref,48).toUpperCase(),o=one('SELECT * FROM orders WHERE ref=?',ref);if(!o)return bad(res,'Order not found.',404);
 if(o.payment_status!=='Paid')return bad(res,'Only server-verified paid orders can have a delivery attempt recorded.',409);
 if(['Delivered','Refunded','Cancelled'].includes(o.status)||o.delivery_status==='Delivered')return bad(res,'This order is closed or already delivered.',409);
 const allowed=['Recipient number issue','Network or supplier issue','Bundle unavailable','Delivery not confirmed','Other'];const reason=allowed.includes(req.body.reason)?req.body.reason:'';const notes=clean(req.body.notes,500);if(!reason)return bad(res,'Choose a valid delivery failure reason.');
 const actor='admin:'+req.user.email,at=now();try{db.exec('BEGIN IMMEDIATE');run("INSERT INTO delivery_attempts(order_id,outcome,reason,notes,actor,at) VALUES(?,'Failed',?,?,?,?)",o.id,reason,notes,actor,at);run("UPDATE orders SET status='Processing',delivery_status='Failed' WHERE id=? AND payment_status='Paid' AND delivery_status<>'Delivered'",o.id);run("INSERT INTO order_events(order_id,status,actor,at) VALUES(?,?,?,?)",o.id,'Delivery failed — '+reason,actor,at);run('INSERT INTO activity_log(actor,action,detail,at) VALUES(?,?,?,?)',actor,'delivery_failed',`${ref} · ${reason}`,at);db.exec('COMMIT');notify(o.customer_id,'Delivery update',`${ref}: We could not confirm delivery yet. Our team is reviewing the issue. Please contact support if needed.`);res.json({ok:true,ref,delivery_status:'Failed',reason,at,note:'Failure recorded for manual investigation. No data was sent automatically.'})}catch(e){try{db.exec('ROLLBACK')}catch{};console.error('Delivery failure error:',e.message);return bad(res,'Could not record delivery failure.',500)}
});
app.patch('/api/admin/orders/:ref/delivery-retry',A,(req,res)=>{
 const ref=clean(req.params.ref,48).toUpperCase(),o=one('SELECT * FROM orders WHERE ref=?',ref);if(!o)return bad(res,'Order not found.',404);
 if(o.payment_status!=='Paid')return bad(res,'Only server-verified paid orders can be retried.',409);
 if(o.delivery_status!=='Failed')return bad(res,'Only orders with a recorded delivery failure can be retried.',409);
 if(['Delivered','Refunded','Cancelled'].includes(o.status))return bad(res,'This order is closed and cannot be retried.',409);
 const actor='admin:'+req.user.email,at=now(),note=clean(req.body.notes,500);if(note.length<3)return bad(res,'Enter a short note explaining the manual retry.',400);
 try{db.exec('BEGIN IMMEDIATE');run("UPDATE orders SET status='Processing',delivery_status='Pending',delivery_started_at=? WHERE id=? AND payment_status='Paid' AND delivery_status='Failed'",at,o.id);run("INSERT INTO delivery_attempts(order_id,outcome,reason,notes,actor,at) VALUES(?,'Retry requested','Manual retry',?,?,?)",o.id,note,actor,at);run("INSERT INTO order_events(order_id,status,actor,at) VALUES(?,?,?,?)",o.id,'Manual delivery retry requested',actor,at);run('INSERT INTO activity_log(actor,action,detail,at) VALUES(?,?,?,?)',actor,'delivery_retry_requested',`${ref} · ${note}`,at);db.exec('COMMIT');notify(o.customer_id,'Delivery retry in progress',`${ref}: We are checking your order again. This does not mean delivery is complete.`);res.json({ok:true,ref,delivery_status:'Pending',note:'Order returned to the manual delivery queue. No data was sent automatically.'})}catch(e){try{db.exec('ROLLBACK')}catch{};return bad(res,'Could not request a delivery retry.',500)}
});
// Mark the manual delivery work start for speed metrics. It does not send data.
app.post('/api/admin/orders/:ref/delivery-start',A,(req,res)=>{const ref=clean(req.params.ref,48).toUpperCase(),o=one('SELECT * FROM orders WHERE ref=?',ref);if(!o)return bad(res,'Order not found.',404);if(o.payment_status!=='Paid'||['Delivered','Refunded','Cancelled'].includes(o.status))return bad(res,'This order cannot enter delivery processing.',409);const at=now();run("UPDATE orders SET status='Processing',delivery_status='Processing',delivery_started_at=COALESCE(delivery_started_at,?) WHERE id=?",at,o.id);run('INSERT INTO order_events(order_id,status,actor,at) VALUES(?,?,?,?)',o.id,'Delivery processing started','admin:'+req.user.email,at);log('admin:'+req.user.email,'delivery_started',ref);notify(o.customer_id,'Delivery processing started',`${ref}: We have started processing your manual delivery.`);res.json({ok:true,startedAt:one('SELECT delivery_started_at FROM orders WHERE id=?',o.id).delivery_started_at});});
// Delivery confirmation is a separate, audited action. It never sends data or contacts a supplier.
app.patch('/api/admin/orders/:ref/delivery-confirmation',A,(req,res)=>{
 const ref=clean(req.params.ref,48).toUpperCase(),o=one('SELECT * FROM orders WHERE ref=?',ref);if(!o)return bad(res,'Order not found.',404);
 if(o.payment_status!=='Paid')return bad(res,'Delivery can only be confirmed after server-verified payment.',409);
 if(o.status==='Refunded'||o.status==='Cancelled'||o.status==='Failed')return bad(res,'This order is closed and cannot be marked delivered.',409);
 if(o.delivery_status==='Delivered'||o.status==='Delivered')return bad(res,'Delivery is already confirmed for this order.',409);
 const deliveryRef=clean(req.body.delivery_reference,120),notes=clean(req.body.delivery_notes,500);
 if(deliveryRef.length<3)return bad(res,'Enter a delivery reference or confirmation detail (at least 3 characters).');
 const actor='admin:'+req.user.email,at=now();
 try{db.exec('BEGIN IMMEDIATE');run("UPDATE orders SET status='Delivered',delivery_status='Delivered',delivered_at=?,delivery_started_at=COALESCE(delivery_started_at,?),delivered_by=?,delivery_reference=?,delivery_notes=? WHERE id=? AND payment_status='Paid' AND delivery_status<>'Delivered'",at,at,actor,deliveryRef,notes,o.id);
 const updated=one('SELECT status,delivery_status,delivered_at FROM orders WHERE id=?',o.id);if(updated.delivery_status!=='Delivered'){db.exec('ROLLBACK');return bad(res,'Delivery confirmation was not saved. Refresh and try again.',409)}
 run('INSERT INTO order_events(order_id,status,actor,at) VALUES(?,?,?,?)',o.id,'Delivered',actor,at);run('INSERT INTO activity_log(actor,action,detail,at) VALUES(?,?,?,?)',actor,'delivery_confirmed',`${ref} · ${deliveryRef}`,at);db.exec('COMMIT');
 notify(o.customer_id,'Order delivered',`${ref}: Your ${o.gb}GB order has been marked delivered. If you did not receive it, contact support immediately.`);res.json({ok:true,ref,status:'Delivered',delivery_status:'Delivered',delivered_at:at,note:'This records a manual confirmation only; it does not send data or verify network delivery independently.'});
 }catch(e){try{db.exec('ROLLBACK')}catch{};console.error('Delivery confirmation error:',e.message);return bad(res,'Could not save delivery confirmation.',500)}
});
app.patch('/api/admin/orders/:ref/status',A,(req,res)=>{const o=one('SELECT * FROM orders WHERE ref=?',req.params.ref),s=req.body.status;if(!o)return bad(res,'Order not found.',404);if(!STATUSES.includes(s))return bad(res,'Unknown status.');
  if(['Payment Confirmed','Processing','Delivered'].includes(s))return bad(res,'Payment confirmation and delivery stages are system-controlled. They cannot be set manually.',409);
  if(['Refund Pending','Refunded'].includes(s))return bad(res,'Refunds are not integrated yet. Do not mark a refund manually.',409);
  if(s==='Cancelled'&&o.payment_status==='Paid')return bad(res,'Paid orders cannot be cancelled until a refund process is available. Contact support instead.',409);
  if(s==='Cancelled'&&one("SELECT id FROM payments WHERE order_id=? AND status='Pending' LIMIT 1",o.id))return bad(res,'This order has a pending payment attempt. Check its payment status before cancelling.',409);
  if(s==='Failed'&&one("SELECT id FROM payments WHERE order_id=? AND status='Pending' LIMIT 1",o.id))return bad(res,'This order has a pending payment attempt. Check its payment status before marking it failed.',409);
  if(s==='Failed'&&o.payment_status==='Paid')return bad(res,'Paid orders cannot be marked failed until refund handling is integrated. Contact support instead.',409);
  if(!['Cancelled','Failed'].includes(s))return bad(res,'This status cannot be changed manually.',409);
  if(['Cancelled','Failed'].includes(o.status))return bad(res,'This order is already closed.',409);
  const pay=o.payment_status,del=s==='Failed'?'Failed':o.delivery_status;
  run('UPDATE orders SET status=?,payment_status=?,delivery_status=? WHERE id=?',s,pay,del,o.id);run('INSERT INTO order_events(order_id,status,actor,at) VALUES(?,?,?,?)',o.id,s,'admin:'+req.user.email,now());
  notify(o.customer_id,'Order update',`${o.ref} is now: ${s}.`);log('admin:'+req.user.email,'order_status',`${o.ref} -> ${s}`);res.json({ok:true})});
// Admin refund review. Completed requires evidence; actual payout is external/manual.
app.get('/api/admin/delivery-disputes',A,(req,res)=>res.json(q('SELECT d.*,o.ref order_ref,o.gb,o.recipient,o.amount,o.payment_status,o.delivery_status,c.name customer_name,c.phone customer_phone FROM delivery_disputes d JOIN orders o ON o.id=d.order_id JOIN customers c ON c.id=d.customer_id ORDER BY d.id DESC LIMIT 200')));
app.patch('/api/admin/delivery-disputes/:ref',A,(req,res)=>{const d=one('SELECT * FROM delivery_disputes WHERE dispute_ref=?',clean(req.params.ref,40).toUpperCase());if(!d)return bad(res,'Delivery dispute not found.',404);const status=req.body.status,note=clean(req.body.admin_note,1000);if(!DISPUTE_STATES.includes(status))return bad(res,'Unknown dispute status.');if(['Resolved','Rejected'].includes(status)&&!note)return bad(res,'Add an explanation before closing this dispute.');const transitions={'Submitted':['Submitted','Under review','Awaiting customer','Resolved','Rejected'],'Under review':['Under review','Awaiting customer','Resolved','Rejected'],'Awaiting customer':['Awaiting customer','Under review','Resolved','Rejected'],'Resolved':['Resolved'],'Rejected':['Rejected']};if(!transitions[d.status]?.includes(status))return bad(res,`Dispute cannot move from ${d.status} to ${status}.`,409);const at=now();run("UPDATE delivery_disputes SET status=?,admin_note=CASE WHEN ?<>'' THEN ? ELSE admin_note END,updated_at=?,resolved_at=CASE WHEN ? IN('Resolved','Rejected') THEN ? ELSE resolved_at END WHERE id=?",status,note,note,at,status,at,d.id);notify(d.customer_id,'Delivery dispute update',`${d.dispute_ref} is now ${status}.${note?' Shop response: '+note:''} Your order status is not changed automatically.`);log('admin:'+req.user.email,'delivery_dispute_status',`${d.dispute_ref} -> ${status}`);res.json({ok:true,status,order_changed:false,refund_issued:false});});
app.get('/api/admin/refunds',A,(req,res)=>res.json(q('SELECT r.*,o.ref order_ref,o.amount order_amount,o.payment_status,c.name customer_name,c.phone customer_phone FROM refunds r JOIN orders o ON o.id=r.order_id JOIN customers c ON c.id=r.customer_id ORDER BY r.id DESC LIMIT 200')));
app.patch('/api/admin/refunds/:ref',A,(req,res)=>{const r=one('SELECT * FROM refunds WHERE refund_ref=?',clean(req.params.ref,40).toUpperCase());if(!r)return bad(res,'Refund request not found.',404);const status=req.body.status,note=clean(req.body.admin_note,1000),evidence=clean(req.body.confirmation_evidence,1000);if(!REFUND_STATES.includes(status))return bad(res,'Invalid refund status.');if(r.status==='Completed')return bad(res,'Completed refunds cannot be changed.',409);if(status==='Rejected'&&!note)return bad(res,'Provide a clear reason for rejecting this request.');if(status==='Completed'&&!evidence)return bad(res,'Verified refund confirmation evidence is required before marking Completed.');const refundTransitions={'Requested':['Requested','Under review','Approved','Rejected'],'Under review':['Under review','Approved','Rejected'],'Approved':['Approved','Processing'],'Processing':['Processing','Completed','Failed'],'Failed':['Failed','Under review','Processing'],'Rejected':['Rejected']};if(!refundTransitions[r.status]?.includes(status))return bad(res,`Refund cannot move from ${r.status} to ${status}.`,409);if(status==='Completed'&&r.status!=='Processing')return bad(res,'A refund must be Processing before it can be marked Completed.',409);run("UPDATE refunds SET status=?,admin_note=CASE WHEN ?<>'' THEN ? ELSE admin_note END,confirmation_evidence=CASE WHEN ?<>'' THEN ? ELSE confirmation_evidence END,updated_at=? WHERE refund_ref=?",status,note,note,evidence,evidence,now(),r.refund_ref);if(status==='Completed'){run("UPDATE orders SET status='Refunded' WHERE id=?",r.order_id);run("INSERT INTO order_events(order_id,status,actor,at) VALUES(?,?,?,?)",r.order_id,'Refunded','admin:'+req.user.email,now());}notify(r.customer_id,'Refund request update',`${r.refund_ref} is now ${status}.${note?' Admin note: '+note:''}`);log('admin:'+req.user.email,'refund_status',`${r.refund_ref} -> ${status}`);res.json({ok:true,status,refund_sent:false,note:'This API only records workflow status; no refund payout is automated.'});});
app.get('/api/admin/tickets',A,(req,res)=>res.json(q('SELECT t.*,c.name,c.phone FROM tickets t JOIN customers c ON c.id=t.customer_id ORDER BY t.id DESC LIMIT 200')));
app.patch('/api/admin/tickets/:no',A,(req,res)=>{const t=one('SELECT * FROM tickets WHERE ticket_no=?',req.params.no);if(!t)return bad(res,'Ticket not found.',404);if(!TSTAT.includes(req.body.status))return bad(res,'Unknown status.');
  const response=clean(req.body.response,1000);if(['Awaiting customer','Resolved'].includes(req.body.status)&&!response)return bad(res,'Add a clear reply before awaiting the customer or resolving this request.');
  const changed=t.status!==req.body.status||(response||'')!==(t.response||'');if(!changed)return res.json({ok:true,unchanged:true});
  run('UPDATE tickets SET status=?,response=? WHERE id=?',req.body.status,response||null,t.id);notify(t.customer_id,'Support update',`${t.ticket_no}: ${req.body.status}.${response?' '+response:''}`);log('admin:'+req.user.email,'ticket',t.ticket_no+' '+req.body.status);res.json({ok:true})});
app.post('/api/admin/announce',A,(req,res)=>{const t=clean(req.body.title,80),b=clean(req.body.body,500);if(!t||!b)return bad(res,'Enter a title and message.');run("INSERT INTO announcements(title,body,type,active,pinned,created_by,created_at) VALUES(?,?,'General',1,0,?,?)",t,b,'admin:'+req.user.email,now());for(const c of q('SELECT id FROM customers'))notify(c.id,t,b);log('admin:'+req.user.email,'announce',t);res.json({ok:true})});
app.post('/api/admin/payments/:reference/recheck',A,limit('adminpayrecheck',30,36e5),async(req,res)=>{
  const reference=clean(req.params.reference,100),p=one('SELECT * FROM payments WHERE reference=?',reference);
  if(!p)return bad(res,'Payment reference not found.',404);
  if(p.status==='Paid')return res.json({ok:true,paid:true,already:true});
  if(p.status!=='Pending')return bad(res,'Only pending payments can be rechecked.',409);
  try{
    const tx=await paystackVerify(reference);
    if(tx.status==='success'){
      const result=applyVerifiedPayment(tx);
      if(!result.ok)return bad(res,result.reason,409);
      log('admin:'+req.user.email,'payment_rechecked',reference+' verified paid');
      return res.json({ok:true,paid:true,order_ref:result.order.ref,already:!!result.already});
    }
    // Only definitive unsuccessful statuses close an attempt. Pending/unknown
    // states remain pending to avoid treating a delayed payment as unpaid.
    if(['failed','abandoned'].includes(String(tx.status||'').toLowerCase())){
      run("UPDATE payments SET status='Failed' WHERE reference=? AND status='Pending'",reference);
      log('admin:'+req.user.email,'payment_rechecked',reference+' '+tx.status);
      return res.json({ok:true,paid:false,status:'Failed'});
    }
    return res.json({ok:true,paid:false,status:'Pending',message:'Paystack has not reported a final result. Check again later.'});
  }catch(e){console.error('Admin payment recheck error:',e.message);return bad(res,'Paystack could not confirm the result. The payment remains pending; do not start another payment.',502)}
});
app.get('/api/admin/payments',A,(req,res)=>{const payments=q(`SELECT p.reference,p.provider,p.amount,p.status,p.created_at,o.ref order_ref,o.gb,o.recipient,o.payment_status,c.name customer_name,c.phone customer_phone,c.email customer_email FROM payments p JOIN orders o ON o.id=p.order_id JOIN customers c ON c.id=o.customer_id ORDER BY p.created_at DESC LIMIT 200`);const summary=one(`SELECT COUNT(*) total,COALESCE(SUM(CASE WHEN status='Paid' THEN 1 ELSE 0 END),0) paid_count,COALESCE(SUM(CASE WHEN status='Pending' THEN 1 ELSE 0 END),0) pending_count,COALESCE(SUM(CASE WHEN status='Paid' THEN amount ELSE 0 END),0) verified_amount FROM payments`);res.json({payments,summary,configured:!!paystackSecret(),note:'Payment status is updated only after server-side Paystack verification. Suppliers and data delivery are not connected.'})});
app.get('/api/admin/log',A,(req,res)=>res.json(q('SELECT actor,action,detail,at FROM activity_log ORDER BY id DESC LIMIT 100')));

// ---- Admin security: two-step login and password change
const adminRow=id=>one('SELECT * FROM admins WHERE id=?',id);
app.get('/api/admin/security',A,(req,res)=>{const a=adminRow(req.user.id);let left=0;try{left=JSON.parse(a.recovery_codes||'[]').length}catch{}res.json({email:a.email,twoFactorEnabled:!!a.totp_enabled,recoveryCodesLeft:a.totp_enabled?left:0})});
app.post('/api/admin/2fa/setup',A,limit('tfasetup',10,36e5),(req,res)=>{const a=adminRow(req.user.id);if(a.totp_enabled)return bad(res,'Two-step login is already on.',409);const secret=b32enc(crypto.randomBytes(20));run('UPDATE admins SET totp_pending=? WHERE id=?',secret,a.id);res.json({secret,otpauthUrl:`otpauth://totp/UADS:${encodeURIComponent(a.email)}?secret=${secret}&issuer=UADS&digits=6&period=30`})});
app.post('/api/admin/2fa/enable',A,limit('tfaenable',10,9e5),(req,res)=>{const a=adminRow(req.user.id);if(a.totp_enabled)return bad(res,'Two-step login is already on.',409);if(!a.totp_pending)return bad(res,'Start setup first.');const step=totpCheck(a.totp_pending,req.body.code,0);if(!step)return bad(res,'That code is not correct. Wait for a new code in your app and try again.');const codes=newRecoveryCodes();run('UPDATE admins SET totp_secret=totp_pending,totp_pending=NULL,totp_enabled=1,totp_last=?,recovery_codes=? WHERE id=?',step,JSON.stringify(codes.map(c=>sha(recoveryNorm(c)))),a.id);log('admin:'+a.email,'2fa_enabled','two-step login turned on');res.json({ok:true,recoveryCodes:codes,note:'Save these recovery codes now. They are shown only once. Each works one time.'})});
app.post('/api/admin/2fa/disable',A,limit('tfadisable',6,9e5),(req,res)=>{const a=adminRow(req.user.id);if(!a.totp_enabled)return bad(res,'Two-step login is already off.',409);if(!bcrypt.compareSync(String(req.body.password||''),a.pass_hash))return bad(res,'Wrong password.',401);const step=totpCheck(a.totp_secret,req.body.code,a.totp_last);if(!step&&!useRecoveryCode(a,req.body.code))return bad(res,'That code is not correct.',401);run('UPDATE admins SET totp_enabled=0,totp_secret=NULL,totp_pending=NULL,totp_last=0,recovery_codes=NULL WHERE id=?',a.id);log('admin:'+a.email,'2fa_disabled','two-step login turned off');res.json({ok:true})});
app.post('/api/admin/2fa/recovery-codes',A,limit('tfarecover',6,9e5),(req,res)=>{const a=adminRow(req.user.id);if(!a.totp_enabled)return bad(res,'Turn on two-step login first.',409);if(!bcrypt.compareSync(String(req.body.password||''),a.pass_hash))return bad(res,'Wrong password.',401);const step=totpCheck(a.totp_secret,req.body.code,a.totp_last);if(!step)return bad(res,'That code is not correct.',401);const codes=newRecoveryCodes();run('UPDATE admins SET totp_last=?,recovery_codes=? WHERE id=?',step,JSON.stringify(codes.map(c=>sha(recoveryNorm(c)))),a.id);log('admin:'+a.email,'recovery_codes_renewed','new recovery codes created; old ones stopped working');res.json({ok:true,recoveryCodes:codes})});
app.post('/api/admin/password',A,limit('adminpw',6,9e5),(req,res)=>{const a=adminRow(req.user.id);if(!bcrypt.compareSync(String(req.body.current||''),a.pass_hash))return bad(res,'Your current password is not correct.',401);
  const np=String(req.body.next||'');if(!strongAdminPw(np,a.email))return bad(res,'New password must be 10 to 100 characters, include a letter and a number, and not be your email.');if(bcrypt.compareSync(np,a.pass_hash))return bad(res,'Choose a password different from the current one.');
  if(a.totp_enabled){const step=totpCheck(a.totp_secret,req.body.code,a.totp_last);if(!step)return bad(res,'Enter the current 6-digit code from your authenticator app.',401);run('UPDATE admins SET totp_last=? WHERE id=?',step,a.id)}
  run('UPDATE admins SET pass_hash=?,failed=0,locked_until=0 WHERE id=?',bcrypt.hashSync(np,10),a.id);run("DELETE FROM sessions WHERE user_id=? AND kind='admin' AND token_hash<>?",a.id,req.tok);log('admin:'+a.email,'admin_password_changed','password changed; other admin sessions signed out');res.json({ok:true,note:'Password changed. Any other signed-in admin devices were signed out.'})});

// ---- Needs-attention summary for the Overview page
app.get('/api/admin/attention',A,(req,res)=>{const c=(sql,...a)=>one(sql,...a).n;
  const waiting=q("SELECT payment_confirmed_at FROM orders WHERE payment_status='Paid' AND status NOT IN('Delivered','Refunded','Cancelled','Failed') AND delivery_status<>'Delivered' AND payment_confirmed_at IS NOT NULL ORDER BY payment_confirmed_at ASC");
  const mins=t=>Math.floor((Date.now()-Date.parse(t))/6e4),over30=waiting.filter(w=>mins(w.payment_confirmed_at)>30).length;
  const items=[];
  if(over30)items.push({level:'urgent',text:`${over30} paid order${over30>1?'s have':' has'} waited more than 30 minutes for data. Deliver ${over30>1?'them':'it'} now.`,link:'#admin-orders'});
  if(waiting.length-over30>0)items.push({level:'info',text:`${waiting.length-over30} paid order${waiting.length-over30>1?'s are':' is'} waiting for delivery (under 30 minutes).`,link:'#admin-orders'});
  const failed=c("SELECT COUNT(*) n FROM orders WHERE status='Failed'");if(failed)items.push({level:'urgent',text:`${failed} order${failed>1?'s':''} marked Failed. Retry or refund.`,link:'#admin-orders'});
  const pp=c("SELECT COUNT(*) n FROM payments WHERE status='Pending' AND julianday(created_at)<julianday('now','-30 minutes')");if(pp)items.push({level:'urgent',text:`${pp} payment${pp>1?'s':''} pending over 30 minutes. Recheck with Paystack.`,link:'#admin-payments'});
  const tk=c("SELECT COUNT(*) n FROM tickets WHERE status IN('Open','Under review')");if(tk)items.push({level:c("SELECT COUNT(*) n FROM tickets WHERE status IN('Open','Under review') AND julianday(created_at)<julianday('now','-24 hours')")?'urgent':'info',text:`${tk} open support ticket${tk>1?'s':''}.`,link:'#admin-support'});
  const dp=c("SELECT COUNT(*) n FROM delivery_disputes WHERE status IN('Submitted','Under review','Awaiting customer')");if(dp)items.push({level:'info',text:`${dp} delivery dispute${dp>1?'s':''} open.`,link:'#admin-disputes'});
  const rf=c("SELECT COUNT(*) n FROM refunds WHERE status IN('Requested','Under review','Approved','Processing')");if(rf)items.push({level:'info',text:`${rf} refund request${rf>1?'s':''} open.`,link:'#admin-refunds'});
  const off=c("SELECT COUNT(*) n FROM products WHERE price IS NULL OR active=0");if(off)items.push({level:'info',text:`${off} of 30 bundles are not on sale (no price or switched off). Stock levels are not tracked yet because no supplier is connected.`,link:'#admin-prices'});
  res.json({items,paidWaiting:waiting.length,paidWaitingOver30:over30,oldestWaitMinutes:waiting.length?mins(waiting[0].payment_confirmed_at):0})});

// ---- Activity log viewer (search + filter)
app.get('/api/admin/activity',A,(req,res)=>{const term=clean(req.query.q,60).toLowerCase(),n=Math.min(Math.max(parseInt(req.query.limit)||150,1),500);const rows=term?q("SELECT id,actor,action,detail,at FROM activity_log WHERE lower(actor||' '||action||' '||COALESCE(detail,'')) LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT ?",'%'+term.replace(/[\\%_]/g,m=>'\\'+m)+'%',n):q('SELECT id,actor,action,detail,at FROM activity_log ORDER BY id DESC LIMIT ?',n);res.json(rows)});

// ---- CSV exports (spreadsheet-safe)
const csvCell=v=>{let t=v==null?'':String(v);if(/^[=+\-@\t\r]/.test(t))t="'"+t;return /[",\n\r]/.test(t)?'"'+t.replace(/"/g,'""')+'"':t};
const sendCsv=(res,name,headers,rows)=>{res.set({'Content-Type':'text/csv; charset=utf-8','Content-Disposition':`attachment; filename="${name}-${now().slice(0,10)}.csv"`,'Cache-Control':'no-store'});res.send('\ufeff'+[headers.join(','),...rows.map(r=>headers.map(h=>csvCell(r[h])).join(','))].join('\r\n')+'\r\n')};
const dateRange=req=>{const ok=d=>/^\d{4}-\d{2}-\d{2}$/.test(String(d||''))&&!isNaN(Date.parse(d));const to=ok(req.query.to)?req.query.to:now().slice(0,10),from=ok(req.query.from)?req.query.from:new Date(Date.now()-29*864e5).toISOString().slice(0,10);return {from,to,fromTs:from+'T00:00:00.000Z',toTs:to+'T23:59:59.999Z'}};
app.get('/api/admin/export/orders.csv',A,limit('export',20,36e5),(req,res)=>{const r=dateRange(req);const rows=q("SELECT o.ref,o.created_at,c.name customer,c.phone customer_phone,o.recipient,o.gb,o.amount,o.status,o.payment_status,o.delivery_status,o.payment_confirmed_at,o.delivered_at,o.delivery_reference FROM orders o JOIN customers c ON c.id=o.customer_id WHERE o.created_at>=? AND o.created_at<=? ORDER BY o.created_at DESC",r.fromTs,r.toTs);log('admin:'+req.user.email,'export_orders',`${rows.length} rows ${r.from}..${r.to}`);sendCsv(res,'uads-orders',['ref','created_at','customer','customer_phone','recipient','gb','amount','status','payment_status','delivery_status','payment_confirmed_at','delivered_at','delivery_reference'],rows)});
app.get('/api/admin/export/payments.csv',A,limit('export',20,36e5),(req,res)=>{const r=dateRange(req);const rows=q("SELECT p.reference,p.created_at,p.provider,p.amount,p.status,o.ref order_ref,o.gb,o.payment_status order_payment_status FROM payments p JOIN orders o ON o.id=p.order_id WHERE p.created_at>=? AND p.created_at<=? ORDER BY p.created_at DESC",r.fromTs,r.toTs);log('admin:'+req.user.email,'export_payments',`${rows.length} rows ${r.from}..${r.to}`);sendCsv(res,'uads-payments',['reference','created_at','provider','amount','status','order_ref','gb','order_payment_status'],rows)});
app.get('/api/admin/export/customers.csv',A,limit('export',20,36e5),(req,res)=>{const rows=q("SELECT c.name,c.phone,c.email,c.created_at,(SELECT COUNT(*) FROM orders o WHERE o.customer_id=c.id AND o.payment_status='Paid') paid_orders,COALESCE((SELECT SUM(amount) FROM orders o WHERE o.customer_id=c.id AND o.payment_status='Paid'),0) total_paid FROM customers c ORDER BY c.created_at DESC");log('admin:'+req.user.email,'export_customers',`${rows.length} rows (personal data)`);sendCsv(res,'uads-customers',['name','phone','email','created_at','paid_orders','total_paid'],rows)});

// ---- Expenses and net profit report
app.get('/api/admin/expenses',A,(req,res)=>{const r=dateRange(req);res.json(q('SELECT id,spent_on,label,amount,created_by FROM expenses WHERE spent_on>=? AND spent_on<=? ORDER BY spent_on DESC,id DESC LIMIT 300',r.from,r.to))});
app.post('/api/admin/expenses',A,limit('expense',60,36e5),(req,res)=>{const label=clean(req.body.label,100),amount=Number(req.body.amount),on=String(req.body.spent_on||now().slice(0,10));if(!label)return bad(res,'Write what the money was spent on.');if(!Number.isFinite(amount)||amount<=0||amount>1e6)return bad(res,'Enter an amount greater than 0.');if(!/^\d{4}-\d{2}-\d{2}$/.test(on)||isNaN(Date.parse(on)))return bad(res,'Choose a valid date.');run('INSERT INTO expenses(spent_on,label,amount,created_by,created_at) VALUES(?,?,?,?,?)',on,label,Math.round(amount*100)/100,'admin:'+req.user.email,now());log('admin:'+req.user.email,'expense_added',`${label} GH₵${amount}`);res.status(201).json({ok:true})});
app.delete('/api/admin/expenses/:id',A,(req,res)=>{const id=Number(req.params.id),e=Number.isSafeInteger(id)?one('SELECT * FROM expenses WHERE id=?',id):null;if(!e)return bad(res,'Expense not found.',404);run('DELETE FROM expenses WHERE id=?',id);log('admin:'+req.user.email,'expense_deleted',`${e.label} GH₵${e.amount} (${e.spent_on})`);res.json({ok:true})});
app.get('/api/admin/profit-report',A,(req,res)=>{const r=dateRange(req),cfg=readConfig(),feePct=Number.isFinite(Number(cfg.paystackFeePercent))?Number(cfg.paystackFeePercent):1.95,costs=resellerData().costs||{};
  const paid=q("SELECT gb,amount,status,delivery_status FROM orders WHERE payment_status='Paid' AND payment_confirmed_at>=? AND payment_confirmed_at<=?",r.fromTs,r.toTs);
  const money2=n=>Math.round(n*100)/100;let gross=0,refunded=0,supplierCost=0,missing=new Set(),delivered=0;
  for(const o of paid){gross+=o.amount;if(o.status==='Refunded')refunded+=o.amount;else if(o.status==='Delivered'){delivered++;const c=costs[String(o.gb)];if(c==null)missing.add(o.gb);else supplierCost+=Number(c)}}
  const fees=gross*feePct/100,exp=one('SELECT COALESCE(SUM(amount),0) n FROM expenses WHERE spent_on>=? AND spent_on<=?',r.from,r.to).n,netSales=gross-refunded,net=netSales-supplierCost-fees-exp;
  res.json({from:r.from,to:r.to,paidOrders:paid.length,deliveredOrders:delivered,grossSales:money2(gross),refunded:money2(refunded),netSales:money2(netSales),supplierCost:money2(supplierCost),paystackFeePercent:feePct,paystackFees:money2(fees),otherExpenses:money2(exp),netProfit:money2(net),complete:missing.size===0,missingCostBundles:[...missing].sort((a,b)=>a-b),notes:['Supplier cost counts only Delivered orders, using the wholesale costs saved in Reselling.','Paystack fees are an estimate: your fee % times gross sales. Check your Paystack dashboard for exact fees.','Orders paid but not yet delivered cost nothing yet. Refunded orders are removed from sales; their supplier cost is not recorded.']})});

// ---- Customer receipt (only for the signed-in customer's own paid order)
app.get('/api/orders/:ref/receipt',auth('customer'),limit('receipt',60,9e5),(req,res)=>{const o=one('SELECT * FROM orders WHERE ref=? AND customer_id=?',clean(req.params.ref,48).toUpperCase(),req.user.id);if(!o)return bad(res,'Order not found.',404);if(o.payment_status!=='Paid')return bad(res,'A receipt is available only after payment is verified.',409);const p=one("SELECT reference,provider FROM payments WHERE order_id=? AND status='Paid' ORDER BY created_at DESC LIMIT 1",o.id),cfg=readConfig();res.json({business:cfg.businessName,supportPhone:cfg.supportPhone,supportEmail:cfg.supportEmail,receiptNo:o.ref,orderDate:o.created_at,paidAt:o.payment_confirmed_at,customerName:req.user.name,recipient:o.recipient,bundle:o.gb+'GB MTN data',amount:o.amount,currency:'GHS',paymentReference:p?p.reference:null,paymentProvider:p?p.provider:null,orderStatus:o.status,deliveryStatus:o.delivery_status,deliveredAt:o.delivered_at||null,note:o.status==='Delivered'?'Delivery has been confirmed by UADS.':'Payment is verified. Delivery is processed manually; this receipt does not confirm that data has arrived.'})});

app.use('/api',(req,res)=>bad(res,'Not found.',404));
app.use(express.static(path.join(__dirname,'public')));
app.use((err,req,res,next)=>{console.error(err.message);res.status(err.status||500).json({error:err.status===400?'Bad request.':'Something went wrong. Please try again.'})});
const PORT=process.env.PORT||3000;
if(require.main===module){setInterval(()=>{try{systemScan()}catch(e){console.error('Monitoring scan failed:',e.message)}},5*60*1000).unref();app.listen(PORT,()=>console.log('UADS running on port',PORT));}
module.exports=app;
