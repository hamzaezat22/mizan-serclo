// هارنس عيّنات الطباعة: بيشغّل صفحة الويب الحقيقية، بيضغط زر الطباعة الحقيقي،
// بيمسك ورقة الطباعة اللي printOut/openPrint بيكتبها (DOM وهمي)، بيتحقق من الأرقام، وبعدين يطبعها PDF.
// الرد المزيّف للكمبيوتر (fetch) مذكور هنا صريح: أرقام الحمولات تحت متطابقة مع صيغة الحساب.
const http=require('http'),crypto=require('crypto'),fs=require('fs'),{execFileSync,spawn}=require('child_process');
process.env.SESSION_SECRET='test-secret-0123456789-0123456789-abcdef';
const handler=require('/downloads/work/src/mizan_v102/mizan_v102/mizan_serclo-main/api/index.js');
const {__store}=require('@upstash/redis');
const KEY='AGENCY-A-KEY';
const pb=(p)=>{const s=crypto.randomBytes(16);const h=crypto.pbkdf2Sync(p,s,100000,32,'sha256');return `PBKDF2-SHA256$100000$${s.toString('base64')}$${h.toString('base64')}`;};
__store.clear();__store.set(`keyidx:${KEY}`,'o');
__store.set(`terms_accepted:${KEY}`, '1'); // الشروط مقبولة قبل الاختبار
__store.set(`agency:${KEY}`,{agency_name:'وكالة النور',users:[{Id:1,Username:'boss',FullName:'المدير العام',Role:'admin',IsActive:true,PasswordHash:pb('sirr-000'),ServerPermissions:''}],metrics:{},settings:{},recentSales:[],expenses:[],collections:[]});
let base;const req=(m,p,b,h)=>new Promise(res=>{const d=b?JSON.stringify(b):null;const r=http.request(base+p,{method:m,headers:Object.assign({'Content-Type':'application/json'},h||{},d?{'Content-Length':Buffer.byteLength(d)}:{})},x=>{let s='';x.on('data',c=>s+=c);x.on('end',()=>res({status:x.statusCode,text:s,headers:x.headers}));});if(d)r.write(d);r.end();});

// صفوف الحمولات: كل صف بيحقق صيغة الحساب الموثقة (ربح الوكالة = العمولة − تالف الوكالة،
// مستحق المورد = مبيعات − عمولة)، والمجاميع محسوبة من الصفوف نفسها زي ما السيرفر بيعمل (rows.Sum).
const LP_ROWS=[
 {loadKey:'L-1',date:'2026-12-14',vehicle:'س1',supplier:'مورد الدلتا',grossSales:-2500,commission:500,wastageAgency:40,agencyProfit:460,supplierDue:-3000,statusText:'منتهية'},
 {loadKey:'L-2',date:'2026-12-16',vehicle:'س2',supplier:'شركة النور للتوريدات الزراعية',grossSales:1000,commission:350,wastageAgency:50,agencyProfit:300,supplierDue:650,statusText:'مفتوحة'}
];
const sum=(k)=>LP_ROWS.reduce((a,r)=>a+r[k],0);
const ROWS={source:'desktop',authoritative:true,readOnly:true,count:LP_ROWS.length,
 totals:{grossSales:sum('grossSales'),agencyProfit:sum('agencyProfit'),supplierDue:sum('supplierDue')},rows:LP_ROWS};

(async()=>{const srv=http.createServer((a,b)=>handler(a,b));await new Promise(r=>srv.listen(0,'127.0.0.1',r));base=`http://127.0.0.1:${srv.address().port}`;
const lg=await req('POST','/api/web/user-login',{agency_key:KEY,username:'boss',password:'sirr-000'});
const cookie=(lg.headers['set-cookie']||[]).map(c=>c.split(';')[0]).join('; ');
const j=JSON.parse(lg.text);
const user={full_name:j.user.full_name,role:j.user.role,p:true,perms:'ALL',token:j.token,ops_token:j.ops_token};
const pg=await req('GET','/app?key='+KEY,undefined,{Cookie:cookie});
let html=pg.text;
const stub="<script>(function(){window.__WIDE="+(process.env.WIDE==='1'?"true":"false")+";try{localStorage.setItem('mizan_staff_"+KEY+"', "+JSON.stringify(JSON.stringify(user))+");}catch(e){}var of=window.fetch;window.fetch=function(u,o){var s=String(u);if(s.indexOf('/api/web/ops')===-1)return of?of.apply(this,arguments):Promise.reject(new Error('offline'));var body={};try{body=JSON.parse((o&&o.body)||'{}');}catch(e){}var act=body.action_type,data=null;if(act==='LOAD_PROFIT')data="+JSON.stringify(ROWS)+";var pl={success:true,authoritative:true,op_type:act,data:data};var t=JSON.stringify(pl);return Promise.resolve({ok:true,status:200,headers:{get:function(){return 'application/json';}},json:function(){return Promise.resolve(pl);},text:function(){return Promise.resolve(t);}});};})();<\/script>";
const hi=html.indexOf('<head>')+6; html=html.slice(0,hi)+stub+html.slice(hi);
const runner=`<script>window.addEventListener('load',function(){setTimeout(async function(){
  var check={scenario: window.__WIDE===true ? 'wide12' : 'loadprofit', errors:[], facts:{}};
  try{ switchTab('tab-loadprofit'); var t=document.getElementById('tab-loadprofit'); if(t) t.style.setProperty('display','block','important'); }catch(e){}
  try{ await loadLoadProfit(); }catch(e){ check.errors.push('loadLoadProfit: '+e.message); }
  var pd = document.implementation.createHTMLDocument('print');
  window.open=function(){ return { document:{ write:function(h){ pd.open(); pd.write(h); pd.close(); }, close:function(){}, querySelectorAll:function(sel){ return pd.querySelectorAll(sel); } }, focus:function(){}, print:function(){} }; };
  function num(t){ t=String(t||'').replace(/[,\\s\\u00a0\\u066c]/g,''); var v=parseFloat(t); return isFinite(v)?v:null; }
  function near(a,b){ return a!==null&&b!==null&&Math.abs(a-b)<0.005; }
  try{
    if (window.__WIDE === true) {
      var host = document.createElement('div'); host.id = 'wideOut';
      var cols = ['التاريخ','الفاتورة','العميل','الصنف','السيارة','الكمية','الوزن','السعر','الخصم','القيمة','المدفوع','المتبقي'];
      var h = '<div class="tbl-wrap"><table><thead><tr>' + cols.map(function(c){return '<th>'+c+'</th>';}).join('') + '</tr></thead><tbody>';
      for (var i=0;i<3;i++) {
        h += '<tr><td>2026-12-1'+(i+1)+'</td><td>S-10'+(40+i)+'</td><td>شركة النور للتوريدات الزراعية والصناعية</td><td>طماطم بلدي فرز أول ممتاز</td><td>س'+(i+1)+'</td><td>-40.00</td><td>-1,250.75</td><td>12.50</td><td>-35.25</td><td>-1,500.00</td><td>1,000.00</td><td>-500.00</td></tr>';
      }
      h += '</tbody></table></div>';
      host.innerHTML = h; document.body.appendChild(host);
      printOut('wideOut','كشف مبيعات عريض (12 عمود)');
      check.facts.headerCells = pd.querySelectorAll('thead th').length;
      check.facts.bodyRows = pd.querySelectorAll('tbody tr').length;
      var firstRow = pd.querySelectorAll('tbody tr')[0];
      check.facts.firstRowCells = firstRow ? firstRow.children.length : 0;
      check.facts.longNameIntact = pd.body.textContent.indexOf('شركة النور للتوريدات الزراعية والصناعية') > -1;
      var signed = pd.querySelectorAll('tbody td');
      check.facts.signedCells = 0;
      for (var k=0;k<signed.length;k++){ var tx=(signed[k].textContent||'').trim(); if(/^-\\d/.test(tx)) check.facts.signedCells++; }
      var st = pd.querySelector('style');
      check.facts.pageSize = st && /size:\\s*A4 portrait/.test(st.textContent) ? 'A4 portrait' : (st ? 'other:'+ (st.textContent.match(/size:[^;}]+/)||[''])[0] : 'none');
      if (check.facts.headerCells !== 12) check.errors.push('عدد رؤوس الأعمدة ' + check.facts.headerCells + ' بدل 12');
      if (check.facts.firstRowCells !== 12) check.errors.push('عدد خلايا الصف الأول ' + check.facts.firstRowCells + ' بدل 12');
      if (!check.facts.longNameIntact) check.errors.push('اسم المورد الطويل اتقطع');
      if (check.facts.signedCells !== 15) check.errors.push('خلايا سالبة مطبوعة صح ' + check.facts.signedCells + ' بدل 15');
    } else {
      // مسار المستخدم الحقيقي: زر الطباعة اللي جوه الكارت
      var btn = document.querySelector('#lpBody button');
      check.facts.printButton = !!btn;
      if (!btn) { check.errors.push('مفيش زر طباعة في كارت ربح السيارات'); }
      else { btn.click(); }
      var st2 = pd.querySelector('style');
      check.facts.pageSize = st2 && /size:\\s*A4 landscape/.test(st2.textContent) ? 'A4 landscape' : (st2 ? 'other:'+ (st2.textContent.match(/size:[^;}]+/)||[''])[0] : 'none');
      var tiles = pd.querySelectorAll('div[style*="font-weight:700"]');
      check.facts.tileCount = tiles.length;
      var tileVals = [];
      for (var m=0;m<tiles.length;m++) tileVals.push(num(tiles[m].textContent));
      var trs = pd.querySelectorAll('tbody tr');
      check.facts.rowCount = trs.length;
      var sGross=0,sProfit=0,sDue=0,formulaOk=true;
      for (var r=0;r<trs.length;r++){
        var c=trs[r].children;
        var gross=num(c[3].textContent), comm=num(c[4].textContent), wast=num(c[5].textContent), prof=num(c[6].textContent), due=num(c[7].textContent);
        sGross+=gross||0; sProfit+=prof||0; sDue+=due||0;
        if (!near(prof,(comm||0)-(wast||0))) formulaOk=false;
      }
      check.facts.printedSums={grossSales:sGross,agencyProfit:sProfit,supplierDue:sDue};
      check.facts.tiles=tileVals;
      if (!near(tileVals[0],sGross)) check.errors.push('خانة مبيعات الحمولات ('+tileVals[0]+') مش مساوية لمجموع الصفوف المطبوعة ('+sGross+')');
      if (!near(tileVals[1],sProfit)) check.errors.push('خانة ربح الوكالة ('+tileVals[1]+') مش مساوية لمجموع الصفوف المطبوعة ('+sProfit+')');
      if (!near(tileVals[2],sDue)) check.errors.push('خانة مستحق الموردين ('+tileVals[2]+') مش مساوية لمجموع الصفوف المطبوعة ('+sDue+')');
      if (!formulaOk) check.errors.push('صف مطبوع ربحه مش (عمولة − تالف)');
      if (check.facts.pageSize !== 'A4 landscape') check.errors.push('مقاس ورقة ربح السيارات ' + check.facts.pageSize + ' بدل A4 landscape');
      var pneg=0, cells2=pd.querySelectorAll('tbody td');
      for (var q=0;q<cells2.length;q++){ if(/^-\\d/.test((cells2[q].textContent||'').trim())) pneg++; }
      check.facts.signedCells=pneg;
      if (pneg !== 2) check.errors.push('خلايا سالبة مطبوعة صح ' + pneg + ' بدل 2');
    }
  }catch(e){ check.errors.push('runner: '+e.message); }
  try{ pd.documentElement.setAttribute('data-check', JSON.stringify(check)); }catch(e){}
  try{ var out = new XMLSerializer().serializeToString(pd.documentElement); if(out && out.length>200){ document.open(); document.write(out); document.close(); } }catch(e){}
},300);});<\/script>`;
const bi=html.lastIndexOf('</html>'); html=html.slice(0,bi)+runner+html.slice(bi);
fs.mkdirSync('/tmp/pr',{recursive:true});
fs.writeFileSync('/tmp/pr/page.html',html,'utf8');
const port=8120+Math.floor(Math.random()*200);
const proc=spawn('python3',['-m','http.server',String(port),'--directory','/tmp/pr'],{stdio:'ignore'});
await new Promise(r=>setTimeout(r,700));
const dom=execFileSync('/usr/bin/google-chrome',['--headless=old','--disable-gpu','--no-sandbox','--virtual-time-budget=7000','--dump-dom',`http://127.0.0.1:${port}/page.html`],{encoding:'utf8',timeout:40000,maxBuffer:60*1024*1024});
fs.writeFileSync('/tmp/pr/print_doc.html',dom,'utf8');
const m=dom.match(/data-check="([^"]*)"/);
let check=null; try{ check=JSON.parse(m[1].replace(/&quot;/g,'"').replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>')); }catch(e){}
console.log('CHECK', JSON.stringify(check));
execFileSync('/usr/bin/google-chrome',['--headless=old','--disable-gpu','--no-sandbox','--no-pdf-header-footer','--print-to-pdf=/tmp/pr/print_doc.pdf',`http://127.0.0.1:${port}/print_doc.html`],{stdio:'ignore',timeout:40000});
console.log('pdf',fs.statSync('/tmp/pr/print_doc.pdf').size);
proc.kill('SIGKILL');srv.close();process.exit(check && check.errors.length ? 1 : 0);})();
