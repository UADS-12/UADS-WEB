
const grid=document.getElementById('grid');
const money=n=>'GH₵ '+Number(n).toFixed(2);
const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
async function api(path){try{const r=await fetch('/api'+path,{headers:{'Accept':'application/json'}});const j=await r.json();return {ok:r.ok,j};}catch(e){return {ok:false,j:{error:'Cannot connect to UADS right now. Please try again.'}}}}
async function loadCatalogue(){
 const [r,settings,ann]=await Promise.all([api('/products'),api('/public-settings'),api('/announcements')]);
 const cfg=settings.j||{};
 if(cfg.businessName){document.querySelector('.brand span:last-child').innerHTML='UADS<small>'+esc(cfg.businessName)+'</small>';document.querySelector('.hero-panel .big').textContent=cfg.businessName;document.querySelector('#about p').textContent=cfg.description||'Unique and Authorised Data Shop is a Ghana-based online shop for MTN data bundles.';document.title=cfg.businessName+' | UADS'}
 const contacts=[];if(cfg.supportPhone)contacts.push('<p><b>Phone:</b> <a href=\"tel:'+esc(cfg.supportPhone.replace(/[^+0-9]/g,''))+'\">'+esc(cfg.supportPhone)+'</a></p>');if(cfg.supportEmail)contacts.push('<p><b>Email:</b> <a href=\"mailto:'+esc(cfg.supportEmail)+'\">'+esc(cfg.supportEmail)+'</a></p>');if(cfg.whatsappLink)contacts.push('<p><a href=\"'+esc(cfg.whatsappLink)+'\" rel=\"noopener noreferrer\">WhatsApp support</a></p>');if(cfg.supportHours)contacts.push('<p><b>Support hours:</b> '+esc(cfg.supportHours)+'</p>');document.getElementById('supportContact').innerHTML=contacts.join('');
 if(cfg.siteNotice||cfg.maintenanceMode){const el=document.createElement('div');el.className='note';el.style.margin='12px auto';el.style.maxWidth='1100px';el.textContent=(cfg.maintenanceMode?'Maintenance mode is active. New orders are temporarily unavailable. ':'')+(cfg.siteNotice||'');document.querySelector('.hero').after(el)}
 if(ann.ok&&ann.j.length){const sec=document.getElementById('public-notices');sec.hidden=false;document.getElementById('noticeCards').innerHTML=ann.j.map(a=>'<article class="box"><b>'+esc(a.title)+'</b><p>'+esc(a.body)+'</p><small>'+esc(a.type)+' · '+esc(new Date(a.created_at).toLocaleString())+'</small></article>').join('')}
 if(cfg.maintenanceMode){document.getElementById('buy').querySelector('.wrap').insertAdjacentHTML('afterbegin','<p class="note">Ordering is temporarily disabled during maintenance.</p>')}

 if(!r.ok){document.getElementById('pricenote').textContent=r.j.error||'Bundles could not be loaded.';return;}
 grid.innerHTML='';let available=0;
 r.j.forEach(p=>{const ok=!!p.available&&!cfg.maintenanceMode;if(ok)available++;
  const d=document.createElement('div');d.className='bundle'+(ok?'':' off');
  d.innerHTML='<b>'+p.gb+'GB</b><span>'+(p.price!=null?money(p.price):'Price not set')+'</span><a class="btn" style="display:block;'+(!ok?'opacity:.65;pointer-events:none;':'')+'" href="/app.html#'+(ok?'login':'login')+'">'+(ok?'Order now':'Unavailable')+'</a>';
  grid.appendChild(d);
 });
 document.getElementById('pricenote').textContent=available? 'Live prices from the UADS catalogue. Sign in or create an account to place an order.':cfg.maintenanceMode?'Ordering is temporarily disabled during maintenance.':'Prices are being prepared. Bundles will become available when the shop owner adds prices.';
}
document.getElementById('trackform').onsubmit=async e=>{
 e.preventDefault();const ref=document.getElementById('ref').value.trim().toUpperCase(),out=document.getElementById('trackout');
 if(!ref){out.innerHTML='<div class="msg err">Enter your order reference first.</div>';return;}
 out.innerHTML='<div class="msg">Checking your order…</div>';
 const r=await api('/track/'+encodeURIComponent(ref));
 out.innerHTML=r.ok?'<div class="msg"><b>'+esc(r.j.ref)+'</b><br>Bundle: '+r.j.gb+'GB<br>Order status: <b>'+esc(r.j.status)+'</b><br>Delivery status: '+esc(r.j.delivery_status)+'<br>Order date: '+esc(new Date(r.j.created_at).toLocaleString())+'</div>':'<div class="msg err">'+esc(r.j.error||'Order not found. Check the reference and try again.')+'</div>';
};

loadCatalogue();
