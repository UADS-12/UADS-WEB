// Authenticator-app codes (TOTP, RFC 6238). No extra packages needed.
const crypto=require('crypto');
const ABC='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32enc(buf){let bits=0,v=0,o='';for(const b of buf){v=(v<<8)|b;bits+=8;while(bits>=5){o+=ABC[(v>>>(bits-5))&31];bits-=5}v&=(1<<bits)-1}if(bits>0)o+=ABC[(v<<(5-bits))&31];return o}
function b32dec(s){let bits=0,v=0;const out=[];for(const c of String(s).toUpperCase()){const i=ABC.indexOf(c);if(i<0)continue;v=(v<<5)|i;bits+=5;if(bits>=8){out.push((v>>>(bits-8))&255);bits-=8;v&=(1<<bits)-1}}return Buffer.from(out)}
function hotp(secret,counter){const b=Buffer.alloc(8);b.writeBigUInt64BE(BigInt(counter));const h=crypto.createHmac('sha1',b32dec(secret)).update(b).digest();const o=h[19]&15;const n=((h[o]&127)<<24)|(h[o+1]<<16)|(h[o+2]<<8)|h[o+3];return String(n%1e6).padStart(6,'0')}
// Returns the matching time step (a number > 0) or 0 when the code is wrong.
function verify(secret,code){code=String(code||'').replace(/\s/g,'');if(!/^\d{6}$/.test(code)||!secret)return 0;const step=Math.floor(Date.now()/30000);for(const d of [0,-1,1]){const exp=hotp(secret,step+d);if(crypto.timingSafeEqual(Buffer.from(exp),Buffer.from(code)))return step+d}return 0}
const newSecret=()=>b32enc(crypto.randomBytes(20));
const uri=(secret,email)=>'otpauth://totp/'+encodeURIComponent('UADS:'+email)+'?secret='+secret+'&issuer=UADS&digits=6&period=30';
module.exports={verify,newSecret,uri,hotp};
