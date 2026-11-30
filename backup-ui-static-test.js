const fs=require('fs'),assert=require('assert');const s=fs.readFileSync('server.js','utf8'),u=fs.readFileSync('public/app.html','utf8');let n=0;function c(k,v){assert.ok(v,k);n++;console.log('PASS',k)}
c('private backup directory is outside public',/BACKUP_DIR=process\.env\.UADS_BACKUP_DIR\|\|path\.join\(__dirname,'backups'\)/.test(s));
c('backup filenames are constrained',/safeBackupName/.test(s));
c('backup integrity check uses SQLite integrity_check',/PRAGMA integrity_check/.test(s));
c('essential business tables are checked',/customers','orders','payments','refunds','settings'/.test(s));
c('admin-only backup list endpoint exists',/app\.get\('\/api\/admin\/backups',A/.test(s));
c('admin-only backup creation endpoint exists',/app\.post\('\/api\/admin\/backups',A/.test(s));
c('backup creation is rate limited',/backupcreate',3,3600000/.test(s));
c('backup is verified before success',/if\(!verifyBackupFile\(dest\)\)/.test(s));
c('last verified time is persisted',/backup_last_verified/.test(s));
c('audit log records backup creation',/backup_created/.test(s));
c('admin dashboard includes backup section',/id="admin-backups"/.test(u));
c('admin can create backup from dashboard',/createUadsBackup/.test(u));
c('dashboard explains off-server copy and restore limitation',/off-server copy|separate environment/.test(u));
console.log(`\n${n}/${n} backup UI static checks passed.`);
