'use strict';
/* Stonebridge offline-first scheduler. No PHI is sent to GitHub by this app.
   Public edit metadata is NOT anonymous or automatically HIPAA-compliant. */
const Core = (() => {
  const ACTIONS = ['assign','unassign','reschedule','shift_time','cancel','cancel_caregiver','cancel_client','restore','complete','payroll_only','clear_completion','deactivate_client','reactivate_client'];
  const KEYS = new Set(['v','changeId','ts','by','baseline','action','shiftId','clientId','caregiverId','start','end','startDelta','endDelta']);
  const pad = n => String(n).padStart(2,'0');
  const norm = s => String(s||'').trim().replace(/\s+/g,' ');
  function parseCSV(text) {
    const out=[];let row=[],field='',quoted=false;
    text=text.replace(/^\uFEFF/,'');
    for(let i=0;i<text.length;i++) {const c=text[i];if(quoted){if(c==='"'){if(text[i+1]==='"'){field+='"';i++;}else quoted=false;}else field+=c;}
      else if(c==='"')quoted=true;else if(c===','){row.push(field);field='';}
      else if(c==='\r'||c==='\n'){if(c==='\r'&&text[i+1]==='\n')i++;row.push(field);out.push(row);row=[];field='';}else field+=c;}
    if(field||row.length){row.push(field);out.push(row);}return out;
  }
  function stamp(s){const m=/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(s||''));return m?`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}`:null;}
  function toDate(s){const [y,m,d,h,mi]=s.match(/\d+/g).map(Number);return new Date(y,m-1,d,h,mi);}
  function dateKey(d){return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;}
  function sunday(d){const x=new Date(d.getFullYear(),d.getMonth(),d.getDate());x.setDate(x.getDate()-x.getDay());return x;}
  function addMinutes(s,n){const d=toDate(s);d.setMinutes(d.getMinutes()+n);return `${dateKey(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`;}
  function diffMinutes(a,b){return Math.round((toDate(a)-toDate(b))/60000);}
  function statusGroup(s){const x=String(s.status||'').toLowerCase();if(x.includes('cancel'))return 'cancelled';if(x.includes('unknown'))return 'unknown';return s.caregiverId==null?'open':'scheduled';}
  function buildBaseline(text){const rows=parseCSV(text);if(!rows.length)throw Error('Empty CSV');const head=rows.shift().map(norm);
    for(const k of ['SCHEDULE_START_LOCAL','SCHEDULE_END_LOCAL','PATIENT_NAME','CAREGIVER_NAME','SHIFT_STATUS'])if(!head.includes(k))throw Error('Missing column: '+k);
    const get=(r,k)=>{const i=head.indexOf(k);return i<0?'':norm(r[i]);};
    const raw=rows.filter(r=>r.some(x=>norm(x))).map((r,i)=>{const start=stamp(get(r,'SCHEDULE_START_LOCAL')),end=stamp(get(r,'SCHEDULE_END_LOCAL'));
      if(!start||!end||end<=start)throw Error('Invalid shift time at data row '+(i+1));return {r,start,end,client:get(r,'PATIENT_NAME'),cg:get(r,'CAREGIVER_NAME'),status:get(r,'SHIFT_STATUS')||'Unknown'};});
    const sort=(a,b)=>a.localeCompare(b,'en',{sensitivity:'base'})||(a<b?-1:a>b?1:0);
    const cn=[...new Set(raw.map(x=>x.client).filter(Boolean))].sort(sort),gn=[...new Set(raw.map(x=>x.cg).filter(Boolean))].sort(sort);
    const cm=new Map(cn.map((n,i)=>[n,i+1])),gm=new Map(gn.map((n,i)=>[n,i+1]));
    const clients=new Map(cn.map((name,i)=>[i+1,{id:i+1,name}])),caregivers=new Map(gn.map((name,i)=>[i+1,{id:i+1,name}]));
    const fields={address:'ADDRESS',address2:'ADDRESS_LINE_2',city:'CITY',state:'STATE',zip:'ZIP',home:'HOME_PHONE',mobile:'MOBILE_PHONE',work:'WORK_PHONE',email:'EMAIL'};
    const shifts=new Map();raw.forEach((x,i)=>{const clientId=cm.get(x.client)||null,caregiverId=gm.get(x.cg)||null;
      if(clientId){const c=clients.get(clientId);for(const [k,v] of Object.entries(fields)){const val=get(x.r,v);if(val)c[k]=val;}}
      shifts.set(i+1,{id:i+1,clientId,caregiverId,start:x.start,end:x.end,status:x.status,completion:null});});
    return {shifts,clients,caregivers};}
  function validateChange(c,b){if(!c||typeof c!=='object'||Array.isArray(c))return 'invalid record';
    if(Object.keys(c).some(k=>!KEYS.has(k)))return 'unexpected field';
    if(c.v!==1||!/^[a-f0-9]{16}$/.test(c.changeId||'')||!/^[a-f0-9]{12}$/.test(c.baseline||''))return 'invalid metadata';
    if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(c.ts||''))return 'invalid timestamp';
    if(c.by!==undefined&&!/^[a-zA-Z0-9-]{1,39}$/.test(c.by))return 'invalid author';
    if(!ACTIONS.includes(c.action))return 'invalid action';
    if(c.action==='deactivate_client'||c.action==='reactivate_client'){ // Client-level events store only the numeric client ID.
      if(!Number.isInteger(c.clientId)||!b.clients.has(c.clientId)||c.shiftId!==undefined)return 'invalid client';
    }else if(!Number.isInteger(c.shiftId)||!b.shifts.has(c.shiftId)||c.clientId!==undefined)return 'invalid action/shift';
    if(c.action==='assign'){if(!Number.isInteger(c.caregiverId)||!b.caregivers.has(c.caregiverId))return 'invalid caregiver';}
    else if(c.caregiverId!==undefined)return 'unexpected caregiver';
    if(c.action==='shift_time'){
      if(!Number.isInteger(c.startDelta)||!Number.isInteger(c.endDelta)||Math.abs(c.startDelta)>44640||Math.abs(c.endDelta)>44640)return 'invalid time deltas';
      if(c.start!==undefined||c.end!==undefined)return 'absolute times not permitted';
    }else if(c.action==='reschedule'){ // Legacy historical edits, read only; never create new absolute-time edits.
      if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(c.start||'')||!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(c.end||'')||c.end<=c.start)return 'invalid legacy times';
    }else if(['start','end','startDelta','endDelta'].some(k=>c[k]!==undefined))return 'unexpected time data';
    return null;}
  function applyChanges(b,changes,tag){const shifts=new Map([...b.shifts].map(([id,s])=>[id,{...s,edited:false}]));const history=new Map(),applied=[],rejected=[],seen=new Set(),inactive=new Set();
    for(const c of [...changes].sort((a,b)=>(a.ts||'').localeCompare(b.ts||'')||(a.changeId||'').localeCompare(b.changeId||''))){
      if(seen.has(c.changeId))continue;seen.add(c.changeId);let err=validateChange(c,b)||(c.baseline!==tag?'wrong CSV baseline':null);
      if(err){rejected.push({change:c,reason:err});continue;}
      if(c.action==='deactivate_client'){inactive.add(c.clientId);applied.push(c);continue;}
      if(c.action==='reactivate_client'){inactive.delete(c.clientId);applied.push(c);continue;}
      const s=shifts.get(c.shiftId),cancelled=statusGroup(s)==='cancelled';
      switch(c.action){
        case 'assign':if(cancelled)err='cancelled shift';else{s.caregiverId=c.caregiverId;s.status='Scheduled';s.completion=null;}break;
        case 'unassign':if(cancelled)err='cancelled shift';else{s.caregiverId=null;s.status='Open Shift';s.completion=null;}break;
        case 'shift_time':{if(cancelled){err='cancelled shift';break;}const base=b.shifts.get(s.id);const start=addMinutes(base.start,c.startDelta),end=addMinutes(base.end,c.endDelta);
          if(end<=start)err='end before start';else{s.start=start;s.end=end;s.completion=null;}break;}
        case 'reschedule':if(cancelled)err='cancelled shift';else{s.start=c.start;s.end=c.end;s.completion=null;}break;
        case 'cancel':if(cancelled)err='already cancelled';else if(s.caregiverId!=null)err='office cancellation requires unstaffed shift';else{s.status='Cancelled by office';s.completion=null;}break;
        case 'cancel_caregiver':if(cancelled)err='already cancelled';else if(s.caregiverId==null)err='caregiver cancellation requires staffed shift';else{s.status='Cancelled by caregiver';s.completion=null;}break;
        case 'cancel_client':if(cancelled)err='already cancelled';else{s.status='Cancelled by client';s.completion=null;}break;
        case 'restore':if(!cancelled)err='not cancelled';else{s.status=s.caregiverId==null?'Open Shift':'Scheduled';s.completion=null;}break;
        case 'complete':case 'payroll_only':if(cancelled||s.caregiverId==null)err='requires active staffed shift';else s.completion=c.action==='complete'?'completed':'payroll_only';break;
        case 'clear_completion':s.completion=null;break;
      }
      if(err){rejected.push({change:c,reason:err});continue;}s.edited=true;if(!history.has(s.id))history.set(s.id,[]);history.get(s.id).push(c);applied.push(c);
    }return {shifts,history,applied,rejected,inactive};}
  function conflicts(shifts){const by=new Map(),bad=new Set();for(const s of shifts.values()){if(s.caregiverId==null||statusGroup(s)==='cancelled')continue;if(!by.has(s.caregiverId))by.set(s.caregiverId,[]);by.get(s.caregiverId).push(s);}
    for(const arr of by.values()){arr.sort((a,b)=>a.start.localeCompare(b.start));for(let i=0;i<arr.length;i++)for(let j=i+1;j<arr.length&&arr[j].start<arr[i].end;j++){bad.add(arr[i].id);bad.add(arr[j].id);}}return bad;}
  return {parseCSV,buildBaseline,validateChange,applyChanges,conflicts,toDate,dateKey,sunday,addMinutes,diffMinutes,statusGroup,pad};
})();
if(typeof module!=='undefined')module.exports=Core;

const GH=(()=>{let cfg={owner:'',repo:'',branch:'main',baselineHash:'',pollSeconds:60},token='',login='';const API='https://api.github.com';
  const path=()=>`/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}`;
  const b64=s=>btoa(unescape(encodeURIComponent(s))),unb64=s=>decodeURIComponent(escape(atob(s.replace(/\s/g,''))));
  async function api(route,opts={}){const h={Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28',...(opts.headers||{})};if(token)h.Authorization=`Bearer ${token}`;
    const r=await fetch(API+route,{...opts,headers:h,cache:'no-store'});if(!r.ok){const e=Error(`GitHub ${r.status}: ${(await r.text()).slice(0,180)}`);e.status=r.status;throw e;}return r.status===204?null:r.json();}
  async function loadConfig(){try{const r=await fetch('config.json',{cache:'no-store'});if(r.ok)cfg={...cfg,...await r.json()};}catch(_){ }
    if(!cfg.owner||!cfg.repo){const m=/^([^.]+)\.github\.io$/i.exec(location.hostname),seg=location.pathname.split('/').filter(Boolean)[0];if(m){cfg.owner||=m[1];cfg.repo||=seg||m[1]+'.github.io';}}
    try{token=sessionStorage.getItem('sbToken')||'';login=sessionStorage.getItem('sbLogin')||'';}catch(_){ }return cfg;}
  async function connect(t){token=t.trim();const me=await api('/user'),repo=await api(path());if(!repo.permissions?.push)throw Error('Token cannot write to this repository');login=me.login;
    try{sessionStorage.setItem('sbToken',token);sessionStorage.setItem('sbLogin',login);}catch(_){ }return login;}
  function disconnect(){token='';login='';try{sessionStorage.removeItem('sbToken');sessionStorage.removeItem('sbLogin');}catch(_){ }}
  async function listChanges(){if(!cfg.owner||!cfg.repo)return [];let tree;try{tree=await api(`${path()}/git/trees/${encodeURIComponent(cfg.branch)}?recursive=1`);}catch(e){if(e.status===404||e.status===409)return [];throw e;}
    if(tree.truncated)throw Error('Repository tree truncated; cannot safely synchronize all changes');
    const queue=(tree.tree||[]).filter(f=>f.type==='blob'&&/^changes\/[^/]+\.json$/.test(f.path));const out=[];
    async function worker(){while(queue.length){const f=queue.shift();let txt=null;try{txt=localStorage.getItem('sbChg:'+f.sha);}catch(_){ }
      if(!txt){const blob=await api(`${path()}/git/blobs/${f.sha}`);txt=unb64(blob.content);try{localStorage.setItem('sbChg:'+f.sha,txt);}catch(_){ }}
      try{out.push(JSON.parse(txt));}catch(_){ }}}
    await Promise.all(Array.from({length:6},worker));return out;}
  async function commitChange(c){const filename=`changes/${c.ts.replace(/[:.]/g,'-')}-${c.changeId}.json`;
    return api(`${path()}/contents/${filename}`,{method:'PUT',body:JSON.stringify({message:c.clientId?`Client ${c.clientId}: ${c.action}`:`Shift ${c.shiftId}: ${c.action}`,content:b64(JSON.stringify(c,null,2)+'\n'),branch:cfg.branch})});}
  async function setBaseline(hash){const old=await api(`${path()}/contents/config.json?ref=${encodeURIComponent(cfg.branch)}`),data={...JSON.parse(unb64(old.content)),baselineHash:hash};
    await api(`${path()}/contents/config.json`,{method:'PUT',body:JSON.stringify({message:'Set team baseline fingerprint',content:b64(JSON.stringify(data,null,2)+'\n'),sha:old.sha,branch:cfg.branch})});cfg.baselineHash=hash;}
  return {loadConfig,connect,disconnect,listChanges,commitChange,setBaseline,get cfg(){return cfg;},get connected(){return !!token;},get login(){return login;}};
})();
if(typeof document!=='undefined')(()=>{
 const $=id=>document.getElementById(id),esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const DAYS=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'],MONTHS=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
 const st={base:null,hash:'',tag:'',changes:[],view:null,bad:new Set(),tab:'clients',sel:{clients:null,caregivers:null},week:Core.sunday(new Date()),editing:null,busy:false};
 const nameC=id=>st.base.clients.get(id)?.name||'Unknown client',nameG=id=>id==null?'Unassigned':st.base.caregivers.get(id)?.name||'Unknown caregiver';
 const group=s=>Core.statusGroup(s),status=x=>$('statusBar').textContent=x;
 const fmtDate=d=>`${DAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${d.getDate()}`;
 const fmtTime=s=>{const d=Core.toDate(s);return `${d.getHours()%12||12}:${Core.pad(d.getMinutes())}${d.getHours()<12?'a':'p'}`;};
 const fmtRange=s=>`${fmtDate(Core.toDate(s.start))} ${fmtTime(s.start)}\u2013${s.end.slice(0,10)!==s.start.slice(0,10)?fmtDate(Core.toDate(s.end))+' ':''}${fmtTime(s.end)}`;
 const canEdit=()=>GH.connected&&!!GH.cfg.baselineHash&&st.hash===GH.cfg.baselineHash;
 function banner(html){$('banner').hidden=!html;$('banner').innerHTML=html||'';}
 function recompute(){st.view=Core.applyChanges(st.base,st.changes,st.tag);st.bad=Core.conflicts(new Map([...st.view.shifts].filter(([,s])=>!st.view.inactive.has(s.clientId))));}
 function chrome(){ $('connectBtn').textContent=GH.connected?`GitHub: ${GH.login}`:'Connect GitHub';$('syncBtn').disabled=!st.base;
   if(!st.base)return;if(!GH.cfg.owner||!GH.cfg.repo)return banner('Configure repository owner and name in config.json. Viewing only.');
   if(!GH.cfg.baselineHash)return banner(`No baseline set. <button id="setBaseBtn" class="btn" ${GH.connected?'':'disabled'}>Set uploaded CSV as team baseline</button>`);
   if(st.hash!==GH.cfg.baselineHash)return banner('CSV differs from team baseline. Shared changes hidden and editing disabled.');
   if(st.view?.rejected.length)return banner(`${st.view.rejected.length} change(s) could not be applied; review Change Log.`);
   banner(GH.connected?'':'Viewing shared schedule. Connect GitHub to edit.');}
 async function sync(quiet=false){if(!st.base)return;chrome();if(!GH.cfg.owner||!GH.cfg.repo||st.hash!==GH.cfg.baselineHash){recompute();render();return;}
   try{if(!quiet)status('Syncing\u2026');st.changes=await GH.listChanges();recompute();status(`Synced ${new Date().toLocaleTimeString()} \u00b7 ${st.view.applied.length} edits`);}catch(e){status('Sync failed: '+e.message);}chrome();render();}
 $('csvInput').addEventListener('change',async e=>{const f=e.target.files[0];e.target.value='';if(!f)return;try{const buf=await f.arrayBuffer(),text=new TextDecoder().decode(buf),base=Core.buildBaseline(text);
   const digest=await crypto.subtle.digest('SHA-256',buf);st.hash=[...new Uint8Array(digest)].map(x=>x.toString(16).padStart(2,'0')).join('');st.tag=st.hash.slice(0,12);
   st.base=base;st.changes=[];st.sel={clients:null,caregivers:null};recompute();$('empty').hidden=true;$('app').hidden=false;
   status(`Loaded ${base.shifts.size} shifts \u00b7 ${base.clients.size} clients \u00b7 ${base.caregivers.size} caregivers. CSV stays local.`);await sync();}
   catch(err){banner(esc('CSV error: '+err.message));}});
 $('syncBtn').addEventListener('click',()=>sync());
 $('banner').addEventListener('click',async e=>{if(e.target.id!=='setBaseBtn')return;if(!confirm('Set this exact CSV as the team baseline?'))return;
   try{await GH.setBaseline(st.hash);await sync();}catch(err){status(err.message);}});
 $('connectBtn').addEventListener('click',()=>{$('connectMsg').textContent='';$('tokenInput').value='';$('connectDlg').showModal();});
 $('closeConnect').addEventListener('click',()=>$('connectDlg').close());
 $('disconnectBtn').addEventListener('click',()=>{GH.disconnect();$('connectDlg').close();chrome();render();});
 $('connectForm').addEventListener('submit',async e=>{e.preventDefault();try{await GH.connect($('tokenInput').value);$('tokenInput').value='';$('connectDlg').close();await sync();}catch(err){GH.disconnect();$('connectMsg').textContent=err.message;}});
 document.querySelectorAll('.tab').forEach(b=>b.addEventListener('click',()=>{st.tab=b.dataset.tab;document.querySelectorAll('.tab').forEach(x=>x.classList.toggle('active',x===b));render();}));
 function render(){if(!st.base||!st.view)return;const people=st.tab==='clients'||st.tab==='caregivers';$('peopleView').hidden=!people;$('openView').hidden=st.tab!=='open';$('logView').hidden=st.tab!=='log';
   $('deactivatedFilter').hidden=st.tab!=='clients';
   if(people){renderList();renderProfile();renderWeek();}else if(st.tab==='open')renderOpen();else renderLog();}
 function renderList(){const src=st.tab==='clients'?st.base.clients:st.base.caregivers,q=$('search').value.toLowerCase();const isOff=p=>st.tab==='clients'&&st.view.inactive.has(p.id);
   const arr=[...src.values()].filter(p=>(!isOff(p)||$('showDeactivated').checked)&&[p.name,p.id,p.city,p.address,p.home,p.mobile].join(' ').toLowerCase().includes(q));
   if(!arr.some(p=>p.id===st.sel[st.tab]))st.sel[st.tab]=arr.length?arr[0].id:null;
   $('peopleList').innerHTML=arr.map(p=>`<li tabindex="0" data-id="${p.id}" class="${st.sel[st.tab]===p.id?'sel':''}${isOff(p)?' deactivated':''}"><span>${esc(p.name)}${isOff(p)?' (Inactive)':''}</span><span class="id">${st.tab==='clients'?'C':'CG'}${p.id}</span></li>`).join('');}
 $('search').addEventListener('input',renderList);
 $('showDeactivated').addEventListener('change',()=>render());
 function pick(e){const li=e.target.closest('[data-id]');if(!li)return;st.sel[st.tab]=Number(li.dataset.id);render();}
 $('peopleList').addEventListener('click',pick);$('peopleList').addEventListener('keydown',e=>{if(e.key==='Enter')pick(e);});
 function personShifts(){const key=st.tab==='clients'?'clientId':'caregiverId';return [...st.view.shifts.values()].filter(s=>s[key]===st.sel[st.tab]&&!st.view.inactive.has(s.clientId));}
 function renderProfile(){const id=st.sel[st.tab];if(!id){$('profile').innerHTML='';return;}const p=(st.tab==='clients'?st.base.clients:st.base.caregivers).get(id);if(!p)return;
   const active=personShifts().filter(s=>group(s)!=='cancelled');const fields=st.tab==='clients'?[['Address',[p.address,p.address2,p.city,p.state,p.zip].filter(Boolean).join(', ')],['Home',p.home],['Mobile',p.mobile],['Work',p.work],['Email',p.email]]:[];
   const inactive=st.tab==='clients'&&st.view.inactive.has(id);
   const actions=st.tab==='clients'
     ?`<button id="toggleClientBtn" type="button" class="btn ${inactive?'':'danger'}" ${canEdit()?'':'disabled'}>${inactive?'Reactivate Client':'Deactivate Client'}</button>`
     :`<button id="printScheduleBtn" type="button" class="btn primary">Print Schedule</button>`;
   $('profile').innerHTML=`<div class="profile"><h2>${esc(p.name)} <span class="muted">${st.tab==='clients'?'C':'CG'}${id}</span>${inactive?' <span class="notice">INACTIVE</span>':''}</h2><div class="grid">${fields.map(([k,v])=>`<div><b>${k}:</b> ${esc(v||'\u2014')}</div>`).join('')}<div><b>Active shifts:</b> ${active.length}</div></div><div class="profile-actions">${actions}</div>${inactive?'<p class="muted">This client is hidden from schedules and Open Shifts. Reactivate to show their visits again.</p>':''}</div>`;}
 $('profile').addEventListener('click',async e=>{
   if(e.target.id==='printScheduleBtn'){printSchedule();return;}
   if(e.target.id!=='toggleClientBtn'||!canEdit())return;
   const id=st.sel.clients,client=st.base.clients.get(id),inactive=st.view.inactive.has(id);if(!client)return;
   if(inactive){if(!confirm(`Reactivate ${client.name}? Their visits will show on the schedule and Open Shifts again.`))return;}
   else{
     if(!confirm(`Do you really want to deactivate ${client.name}?\n\nThis hides ALL of their shifts (including assigned visits) from every scheduler's view.\nIt does NOT cancel visits in WellSky or notify caregivers.`))return;
     if(prompt(`Type DEACTIVATE to confirm deactivating ${client.name}:`)!=='DEACTIVATE'){status('Deactivation cancelled.');return;}
   }
   try{await push([make(inactive?'reactivate_client':'deactivate_client',{clientId:id},true)]);}catch(err){status('Client update failed: '+err.message);}
 });
 function weekDays(){return Array.from({length:7},(_,i)=>{const d=new Date(st.week);d.setDate(d.getDate()+i);return d;});}
 function setWeek(n){st.week.setDate(st.week.getDate()+7*n);render();}
 $('prevWeek').addEventListener('click',()=>setWeek(-1));$('nextWeek').addEventListener('click',()=>setWeek(1));
 $('openPrev').addEventListener('click',()=>setWeek(-1));$('openNext').addEventListener('click',()=>setWeek(1));
 for(const id of ['thisWeek','openToday'])$(id).addEventListener('click',()=>{st.week=Core.sunday(new Date());render();});
 $('showCancelled').addEventListener('change',renderWeek);
 function renderWeek(){const days=weekDays(),last=days[6];$('weekLabel').textContent=`${fmtDate(days[0])} \u2013 ${fmtDate(last)} ${last.getFullYear()} (Sun\u2013Sat)`;
   const shifts=personShifts().filter(s=>$('showCancelled').checked||group(s)!=='cancelled');
   $('week').innerHTML=days.map(d=>{const day=Core.dateKey(d),next=new Date(d);next.setDate(d.getDate()+1);const nextKey=Core.dateKey(next)+'T00:00';
     const hits=shifts.filter(s=>s.start<nextKey&&s.end>day+'T00:00').sort((a,b)=>a.start.localeCompare(b.start));
     return `<div class="day"><h3>${fmtDate(d)}</h3>${hits.map(s=>`<button class="shift s-${group(s)}" data-shift="${s.id}"><b>${fmtTime(s.start)}\u2013${fmtTime(s.end)}</b><div>${esc(st.tab==='clients'?nameG(s.caregiverId):nameC(s.clientId))}</div><small>#${s.id} \u00b7 ${esc(s.status)}${s.completion?' \u00b7 '+(s.completion==='payroll_only'?'Payroll only':'Completed'):''}${st.bad.has(s.id)?' \u26a0':''}</small></button>`).join('')||'\u2014'}</div>`;}).join('');}
 $('week').addEventListener('click',e=>{const el=e.target.closest('[data-shift]');if(el)openEdit(+el.dataset.shift);});
 function renderOpen(){const days=weekDays(),end=new Date(days[6]);end.setDate(end.getDate()+1);const lo=Core.dateKey(days[0])+'T00:00',hi=Core.dateKey(end)+'T00:00';
   $('openWeekLabel').textContent=`${fmtDate(days[0])} \u2013 ${fmtDate(days[6])} (Sun\u2013Sat)`;
   const q=$('openSearch').value.toLowerCase(),byClient=new Map();
   for(const s of st.view.shifts.values()){
     if(st.view.inactive.has(s.clientId)||s.caregiverId!=null||group(s)==='cancelled'||group(s)!=='open'||s.start>=hi||s.end<=lo||s.clientId==null)continue;
     if(!byClient.has(s.clientId))byClient.set(s.clientId,[]);byClient.get(s.clientId).push(s);
   }
   const clients=[...byClient].map(([id,shifts])=>({p:st.base.clients.get(id),shifts})).filter(({p})=>[p.name,p.id,p.city,p.zip].join(' ').toLowerCase().includes(q)).sort((a,b)=>a.p.name.localeCompare(b.p.name));
   const count=clients.reduce((n,x)=>n+x.shifts.length,0);$('openCount').textContent=`${clients.length} clients \u00b7 ${count} open shifts`;
   $('openTable').innerHTML=`<thead><tr><th>Client</th>${days.map(d=>`<th>${fmtDate(d)}</th>`).join('')}<th>Total</th></tr></thead><tbody>`+
     clients.map(({p,shifts})=>`<tr><th>${esc(p.name)} <small class="muted">C${p.id}<br>${esc(p.city||'')}</small></th>${days.map(d=>{
       const day=Core.dateKey(d),next=new Date(d);next.setDate(d.getDate()+1);const matches=shifts.filter(s=>s.start<Core.dateKey(next)+'T00:00'&&s.end>day+'T00:00').sort((a,b)=>a.start.localeCompare(b.start));
       return `<td>${matches.length?`<b>${matches.length} open</b><br>`+matches.map(s=>`<button class="btn" data-shift="${s.id}" title="Edit shift #${s.id}">#${s.id} ${fmtTime(s.start)}\u2013${fmtTime(s.end)}</button>`).join('<br>'):'\u2014'}</td>`;}).join('')}<td><b>${shifts.length}</b></td></tr>`).join('')+'</tbody>';
 }
 $('openSearch').addEventListener('input',renderOpen);
 $('openTable').addEventListener('click',e=>{const el=e.target.closest('[data-shift]');if(el)openEdit(+el.dataset.shift);});
 function description(c){switch(c.action){case 'deactivate_client':return 'Deactivated client';case 'reactivate_client':return 'Reactivated client';case 'assign':return 'Fill: assigned '+nameG(c.caregiverId);case 'unassign':return 'Unassigned caregiver';
   case 'shift_time':case 'reschedule':return 'Time changed';
   case 'cancel_caregiver':return 'Cancelled by caregiver';case 'cancel_client':return 'Cancelled by client';case 'cancel':return 'Cancelled by office';
   case 'complete':return 'Completed';case 'payroll_only':return 'Payroll only / no billing';case 'clear_completion':return 'Completion cleared';case 'restore':return 'Restored';default:return c.action;}}
 /* ===== Change Log filters. Categories match the "action" field saved in each changes/*.json file. ===== */
 const LOG_FILTERS={all:null,cancel:['cancel','cancel_caregiver','cancel_client'],time:['shift_time','reschedule'],fill:['assign'],final:['complete','payroll_only']};
 function logShift(c){ // Client name + date/time for the log, rebuilt locally from the uploaded CSV.
   try{
     if(!c.shiftId)return '\u2014';const base=st.base.shifts.get(c.shiftId);if(!base)return 'Unknown shift';
     if(c.action==='shift_time')return `${fmtRange(base)} \u2192 ${fmtRange({start:Core.addMinutes(base.start,c.startDelta),end:Core.addMinutes(base.end,c.endDelta)})}`;
     if(c.action==='reschedule')return `${fmtRange(base)} \u2192 ${fmtRange(c)}`;
     return fmtRange(base);
   }catch(_){return 'Unknown shift';}}
 function renderLog(){const rejects=new Map(st.view.rejected.map(x=>[x.change.changeId,x.reason]));const all=[...st.view.applied,...st.view.rejected.map(x=>x.change)].sort((a,b)=>String(b.ts||'').localeCompare(String(a.ts||'')));
   const types=LOG_FILTERS[$('logFilter').value]||null,rows=types?all.filter(c=>types.includes(c.action)):all;
   $('logCount').textContent=`${rows.length} of ${all.length} change(s)`;
   $('logTable').innerHTML='<thead><tr><th>When changed</th><th>By</th><th>Client</th><th>Shift date/time</th><th>Change</th><th>Shift ID</th><th>Result</th></tr></thead><tbody>'+(rows.map(c=>`<tr><td>${esc(c.ts?new Date(c.ts).toLocaleString():'')}</td><td>${esc(c.by||'')}</td><td>${esc(nameC(c.clientId||st.base.shifts.get(c.shiftId)?.clientId))}</td><td>${esc(logShift(c))}</td><td>${esc(description(c))}</td><td>${c.clientId?'Client C'+c.clientId:'#'+esc(c.shiftId)}</td><td>${esc(rejects.get(c.changeId)||'Applied')}</td></tr>`).join('')||'<tr><td colspan="7" class="muted">No changes of this type.</td></tr>')+'</tbody>';}
 $('logFilter').addEventListener('change',renderLog);
 function conflicts(id,cg,start,end){if(cg==null)return [];return [...st.view.shifts.values()].filter(s=>s.id!==id&&!st.view.inactive.has(s.clientId)&&s.caregiverId===cg&&group(s)!=='cancelled'&&s.start<end&&s.end>start);}
 function warning(){const s=st.view.shifts.get(st.editing);if(!s)return;const cg=$('editCaregiver').value?+$('editCaregiver').value:null,a=$('editStart').value,b=$('editEnd').value;
   const hits=conflicts(s.id,cg,a,b);$('editWarn').textContent=[!canEdit()?'Connect GitHub and upload the team baseline to edit.':'',a&&b&&b<=a?'End must be after start.':'',hits.length?`\u26a0 Caregiver overlaps ${hits.map(x=>'#'+x.id).join(', ')}`:''].filter(Boolean).join(' ');}
 function openEdit(id){const s=st.view.shifts.get(id);if(!s)return;if(st.view.inactive.has(s.clientId)){status('This client is deactivated.');return;}st.editing=id;const cancelled=group(s)==='cancelled',ed=canEdit();
   $('editTitle').textContent=`Shift #${id} \u00b7 ${nameC(s.clientId)}`;$('editInfo').textContent=`${fmtRange(s)} \u00b7 ${s.status}${s.completion?' \u00b7 '+s.completion:''}`;
   $('editCaregiver').innerHTML='<option value="">\u2014 Unassigned \u2014</option>'+[...st.base.caregivers.values()].map(g=>`<option value="${g.id}" ${g.id===s.caregiverId?'selected':''}>${esc(g.name)} (CG${g.id})</option>`).join('');
   $('editStart').value=s.start;$('editEnd').value=s.end;
   for(const k of ['editCaregiver','editStart','editEnd'])$(k).disabled=!ed||cancelled;
   $('saveEdit').disabled=!ed||cancelled;
   $('cancelReason').value='';$('cancelReason').hidden=cancelled;
   $('cancelReason').querySelector('[value="cancel_caregiver"]').disabled=s.caregiverId==null;
   $('cancelReason').querySelector('[value="cancel"]').disabled=s.caregiverId!=null;
   $('cancelShiftBtn').hidden=cancelled;$('cancelShiftBtn').disabled=!ed;
   $('restoreShiftBtn').hidden=!cancelled;$('restoreShiftBtn').disabled=!ed;
   for(const k of ['completeShiftBtn','payrollOnlyBtn']){$(k).hidden=cancelled;$(k).disabled=!ed||s.caregiverId==null;}
   $('clearCompletionBtn').hidden=cancelled||!s.completion;$('clearCompletionBtn').disabled=!ed;
   $('editHistory').innerHTML=`<li>Original: ${esc(fmtRange(st.base.shifts.get(id)))}</li>`+(st.view.history.get(id)||[]).map(c=>`<li>${esc(new Date(c.ts).toLocaleString())}: ${esc(description(c))}</li>`).join('');
   warning();$('editDlg').showModal();}
 for(const k of ['editCaregiver','editStart','editEnd'])$(k).addEventListener('input',warning);
 $('closeEdit').addEventListener('click',()=>$('editDlg').close());
 function make(action,extra={},clientAction=false){const bytes=crypto.getRandomValues(new Uint8Array(8)),c={v:1,changeId:[...bytes].map(b=>b.toString(16).padStart(2,'0')).join(''),ts:new Date().toISOString(),baseline:st.tag,action,...(clientAction?{}:{shiftId:st.editing}),...extra};
   if(GH.login)c.by=GH.login;const err=Core.validateChange(c,st.base);if(err)throw Error(err);return c;}
 async function push(changes){if(!canEdit())throw Error('Not connected to team baseline');if(!changes.length){$('editDlg').close();return;}st.busy=true;
   try{for(const c of changes){await GH.commitChange(c);st.changes.push(c);}recompute();render();$('editDlg').close();status('Saved '+changes.length+' change(s)');setTimeout(()=>sync(true),1200);}
   catch(e){$('editWarn').textContent='Save failed: '+e.message;status('Save failed: '+e.message);}finally{st.busy=false;}}
 $('editForm').addEventListener('submit',async e=>{e.preventDefault();const s=st.view.shifts.get(st.editing),cg=$('editCaregiver').value?+$('editCaregiver').value:null,a=$('editStart').value,b=$('editEnd').value;
   if(!a||!b||b<=a){$('editWarn').textContent='Invalid time range';return;}const hits=conflicts(s.id,cg,a,b);if(hits.length&&!confirm('Caregiver is double-booked. Save anyway?'))return;
   const out=[];try{if(a!==s.start||b!==s.end){const base=st.base.shifts.get(s.id);out.push(make('shift_time',{startDelta:Core.diffMinutes(a,base.start),endDelta:Core.diffMinutes(b,base.end)}));}
     if(cg!==s.caregiverId)out.push(cg==null?make('unassign'):make('assign',{caregiverId:cg}));await push(out);}catch(err){$('editWarn').textContent=err.message;}});
 $('cancelShiftBtn').addEventListener('click',async()=>{const s=st.view.shifts.get(st.editing),reason=$('cancelReason').value;
   if(!reason){$('editWarn').textContent='Select a cancellation reason.';return;}
   if((reason==='cancel_caregiver'&&s.caregiverId==null)||(reason==='cancel'&&s.caregiverId!=null)){$('editWarn').textContent='Reason does not match staffing status.';return;}
   if(!confirm(`Cancel shift #${s.id} (${reason.replace('cancel_','')})?`))return;try{await push([make(reason)]);}catch(err){$('editWarn').textContent=err.message;}});
 $('restoreShiftBtn').addEventListener('click',async()=>{if(confirm('Restore this shift?'))await push([make('restore')]);});
 for(const [id,action,question] of [['completeShiftBtn','complete','Confirm caregiver attended this shift?'],['payrollOnlyBtn','payroll_only','Confirm caregiver attended and this is payroll only, no billing?'],['clearCompletionBtn','clear_completion','Clear completion status?']])$(id).addEventListener('click',async()=>{if(confirm(question))await push([make(action)]);});

 /* ===== Caregiver schedule printing (Option B: weekly calendar + client address list). Runs locally; nothing is sent to GitHub. ===== */
 function shortClient(full){const n=String(full||'').trim();if(!n)return 'Unknown';
   if(n.includes(',')){const [last,first]=n.split(',',2).map(x=>x.trim());return `${(first||last).split(/\s+/)[0]} ${last.charAt(0).toUpperCase()}.`;}
   const parts=n.split(/\s+/);return parts.length>1?`${parts[0]} ${parts[parts.length-1].charAt(0).toUpperCase()}.`:n;}
 function fullAddress(c){const street=[c.address,c.address2].filter(Boolean).join(', ');const cityLine=[[c.city,c.state].filter(Boolean).join(', '),c.zip].filter(Boolean).join(' ');return [street,cityLine].filter(Boolean).join(', ');}
 function printSchedule(){const cg=st.base.caregivers.get(st.sel.caregivers);if(!cg)return;
   const days=weekDays(),last=days[6],after=new Date(last);after.setDate(after.getDate()+1);
   const lo=Core.dateKey(days[0])+'T00:00',hi=Core.dateKey(after)+'T00:00';
   const shifts=[...st.view.shifts.values()].filter(s=>s.caregiverId===cg.id&&!st.view.inactive.has(s.clientId)&&group(s)!=='cancelled'&&s.start<hi&&s.end>lo).sort((a,b)=>a.start.localeCompare(b.start));
   const clients=new Map();for(const s of shifts){const c=st.base.clients.get(s.clientId);if(c)clients.set(c.id,c);}
   const cal=days.map(d=>{const day=Core.dateKey(d)+'T00:00',n=new Date(d);n.setDate(d.getDate()+1);const next=Core.dateKey(n)+'T00:00';
     const list=shifts.filter(s=>s.start<next&&s.end>day);
     return `<div class="day"><h3>${fmtDate(d)}</h3>${list.map(s=>`<div class="visit"><strong>${fmtTime(s.start)}\u2013${fmtTime(s.end)}</strong><div>${esc(shortClient(nameC(s.clientId)))}</div></div>`).join('')||'<p class="none">\u2014</p>'}</div>`;}).join('');
   const addrs=[...clients.values()].sort((a,b)=>a.name.localeCompare(b.name)).map(c=>`<div class="addr"><b>${esc(shortClient(c.name))}</b><span>${esc(fullAddress(c)||'Address unavailable')}</span></div>`).join('');
   const html=`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(cg.name)} \u2013 Schedule ${esc(fmtDate(days[0]))}\u2013${esc(fmtDate(last))}</title><style>
@page{size:letter landscape;margin:.4in}*{box-sizing:border-box}body{font-family:Arial,Helvetica,sans-serif;color:#14283c;margin:0;font-size:10px}
header{border-bottom:3px solid #0b777c;padding-bottom:8px;margin-bottom:12px}.brand{font-weight:700;color:#19415b;font-size:14px}h1{font-size:19px;margin:6px 0 3px}.meta{font-size:11px}
.cal{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:5px}.day{border:1px solid #aabac5;min-height:160px;break-inside:avoid}
.day h3{background:#19415b;color:#fff;text-align:center;font-size:11px;margin:0;padding:6px 2px}.visit{border:1px solid #80b9b8;background:#eaf7f5;margin:5px 3px;padding:5px 4px;border-radius:4px;line-height:1.4;break-inside:avoid}
.none{text-align:center;color:#9ca8b2;padding-top:24px}.addresses{margin-top:14px}.addresses h2{background:#19415b;color:#fff;padding:6px 9px;font-size:13px;margin:0 0 4px}
.addr{display:grid;grid-template-columns:100px 1fr;gap:10px;padding:6px 8px;border-bottom:1px solid #dbe4e8;break-inside:avoid}.addr:nth-child(odd){background:#f1f7f8}
.footer{border-top:1px solid #b4c3cb;margin-top:12px;padding-top:6px;color:#566879;font-size:9px}
.printbtn{padding:8px 14px;margin-bottom:12px;background:#19415b;color:#fff;border:0;border-radius:4px;cursor:pointer;font-size:13px}
@media print{.printbtn{display:none}body{-webkit-print-color-adjust:exact;print-color-adjust:exact}}@media screen{body{padding:18px;max-width:1150px;margin:auto}}
</style></head><body><button class="printbtn" onclick="window.print()">Print / Save as PDF</button>
<header><div class="brand">STONEBRIDGE HOME CARE</div><h1>Caregiver Schedule</h1><div class="meta"><b>Caregiver:</b> ${esc(cg.name)} &nbsp;|&nbsp; <b>Week:</b> ${esc(fmtDate(days[0]))} \u2013 ${esc(fmtDate(last))}, ${last.getFullYear()}</div></header>
<div class="cal">${cal}</div><section class="addresses"><h2>Client addresses</h2>${addrs||'<p>No visits scheduled this week.</p>'}</section>
<div class="footer">Generated ${esc(new Date().toLocaleString())} \u00b7 Schedules can change. Confirm with the office before each visit. Contains confidential client information. Keep secure and dispose of securely.</div></body></html>`;
   const w=window.open('','_blank');if(!w){status('Pop-up blocked. Allow pop-ups for this site to print schedules.');return;}
   w.document.open();w.document.write(html);w.document.close();w.focus();setTimeout(()=>w.print(),300);
   status('Print preview opened. Choose "Save as PDF" as the printer to save a PDF.');}
 GH.loadConfig().then(()=>{chrome();setInterval(()=>{if(st.base&&!st.busy&&document.visibilityState==='visible')sync(true);},Math.max(20,GH.cfg.pollSeconds||60)*1000);});
})();
