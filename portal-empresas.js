const $ = id => document.getElementById(id);
const staff = document.body.dataset.view === 'admin';
const labels = {solicitada:'Solicitud recibida',cotizada:'Cotización disponible',aceptada:'Aceptada',
  rechazada:'Rechazada',ajustes:'Ajustes solicitados',seguimiento:'Seguimiento interno'};
const money = cents => new Intl.NumberFormat('es-MX',{style:'currency',currency:'MXN'}).format(cents / 100);
const dateTime = value => new Intl.DateTimeFormat('es-MX',{dateStyle:'medium',timeStyle:'short',timeZone:'America/Mexico_City'}).format(new Date(value));
const today = () => new Intl.DateTimeFormat('en-CA',{year:'numeric',month:'2-digit',day:'2-digit',timeZone:'America/Mexico_City'}).format(new Date());
const expired = data => data.status === 'cotizada' && data.offer.valid < today();
let db, records = [], current = null, listVersion = 0, detailVersion = 0;

function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
function control(title, name, type = 'text', value = '') {
  const label = el('label',title);
  const field = el(type === 'textarea' ? 'textarea' : 'input');
  if (type !== 'textarea') field.type = type;
  field.name = name; field.value = value; field.required = true;
  label.append(field); return label;
}
function action(title, cls) {
  const btn = el('button', title, cls); btn.type='submit'; return btn;
}
function group(title) {
  const box=el('fieldset'); box.append(el('legend',title)); return box;
}
async function rpc(name, args) {
  const {data,error}=await db.rpc(name,args);
  if (error) throw error;
  return data;
}
function explain(error) {
  return error.code === 'P0001' ? error.message : 'No se pudo completar la operación. Revisa tu conexión y actualiza el folio.';
}
function submit(form, operation) {
  const output = form.querySelector('output') || form.appendChild(el('output'));
  output.setAttribute('aria-live','polite');
  form.addEventListener('submit',async e=>{
    e.preventDefault(); if (form.dataset.busy) return;
    form.dataset.busy='true';
    const buttons=[...form.querySelectorAll('button:not(:disabled)')];
    buttons.forEach(b=>b.disabled=true);
    output.textContent='Guardando…';
    try { await operation(new FormData(form),e.submitter,output); }
    catch(error){output.textContent=explain(error);}
    finally {delete form.dataset.busy;buttons.forEach(b=>b.disabled=false);}
  });
}
function renderList() {
  const root=$('records'); root.replaceChildren();
  if (!records.length) root.append(el('p',staff?'Aún no hay solicitudes empresariales.':'Aún no tienes folios. Puedes iniciar una solicitud desde Suministro especializado.'));
  for (const r of records) {
    const b=el('button',undefined,'record');b.type='button';b.dataset.id=r.id;
    b.setAttribute('aria-current',String(r.id===current?.id));
    b.append(el('strong','RHO-B-'+r.folio),el('span',r.company,'name'),el('span',labels[r.status],'badge'));
    const extra=staff&&r.next_task ? ' · '+r.next_date+' · '+r.assignee+' · '+r.next_task : '';
    b.append(el('small',dateTime(r.updated_at)+extra));
    b.onclick=()=>{if(location.hash.slice(1)===r.id)openRecord(r.id);else location.hash=r.id;};
    root.append(b);
  }
}
async function list(more=false) {
  const gen=++listVersion;
  $('more').disabled=true;
  const cursor=more ? records.at(-1)?.folio : null;
  try {
    const data=await rpc('b2b_read',{p_admin:staff,p_before:cursor??null});
    if(gen!==listVersion)return;
    records=more?records.concat(data):data;renderList();$('more').hidden=data.length<40;
    $('status').textContent='';
  } finally {if(gen===listVersion)$('more').disabled=false;}
}
function offerBlock(offer,items) {
  const box=el('div',undefined,'box'); const wrap=el('div',undefined,'table-scroll');
  const table=el('table');
  const row=table.createTHead().insertRow();
  for(const h of ['Artículo','Cantidad','Precio unitario','Importe']){const th=el('th',h);th.scope='col';row.append(th);}
  const body=table.createTBody();
  items.forEach((item,i)=>{
    const tr=body.insertRow();const price=Number(offer.prices[i]);
    for(const v of [item.name,item.qty+' '+item.unit,money(price),money(price*item.qty)])tr.insertCell().textContent=v;
  });
  wrap.append(table);
  box.append(wrap,el('p','Flete · '+money(offer.freight)),el('p','Total MXN con IVA · '+money(offer.total),'total'),
    el('p','Vigencia hasta '+offer.valid+' (CDMX)'),el('p',offer.terms,'copy'));return box;
}
function renderOfferForm(r) {
  const form=el('form');const box=group(r.offer?'Emitir cotización actualizada':'Preparar cotización');
  box.append(el('p','Captura el precio por unidad solicitada, con IVA. Confirma disponibilidad y plazo antes de publicar.'));
  r.items.forEach((item,i)=>{
    const ref=item.reference;
    const sameUnit=ref && ({Piezas:'pieza',Pares:'par'}[item.unit]===ref.unit);
    const val=r.offer ? (r.offer.prices[i]/100).toFixed(2) : sameUnit ? String(ref.price) : '';
    const label=control(item.name+' · '+item.qty+' '+item.unit+' · Precio unitario MXN','price'+i,'number',val);
    const input=label.querySelector('input');Object.assign(input,{min:'0.01',max:'9999999.99',step:'0.01'});
    box.append(label,el('p',ref ? 'Referencia de catálogo · '+money(Math.round(ref.price*100))+' por '+ref.unit+' · Existencias registradas al solicitar: '+ref.stock : 'Pedido especial · Precio y disponibilidad por confirmar.','muted'));
  });
  const fields=el('div',undefined,'fields');
  const f=control('Flete total con IVA (MXN)','freight','number',r.offer?String(r.offer.freight/100):'');
  Object.assign(f.querySelector('input'),{min:'0',step:'0.01',max:'9999999.99'});
  const v=control('Vigente hasta','valid','date',r.offer?.valid||'');v.querySelector('input').min=today();fields.append(f,v);
  const t=control('Condiciones acordadas, disponibilidad y plazo de entrega','terms','textarea',r.offer?.terms||'');
  t.querySelector('textarea').maxLength=1500;
  const preview=el('p','','total');
  function sum(){
    const a=new FormData(form);
    const amounts=r.items.map((item,i)=>String(a.get('price'+i)||''));
    if(!amounts.every(Boolean)||!a.get('freight')){preview.textContent='';return;}
    preview.textContent='Total a publicar · '+money(amounts.reduce((s,x,i)=>s+Math.round(Number(x)*100)*r.items[i].qty, Math.round(Number(a.get('freight'))*100)));
  }
  box.append(fields,t,preview,action('Publicar cotización','primary'));form.append(box);form.oninput=sum;
  submit(form,async d=>change(r,'cotizada',{prices:r.items.map((_,i)=>Math.round(Number(d.get('price'+i))*100)),
    freight:Math.round(Number(d.get('freight'))*100),valid:d.get('valid'),terms:d.get('terms')}));
  sum();return form;
}
function renderDecision(r) {
  const form=el('form');const box=group('Responder a esta cotización');
  const note=control('Comentario o ajuste solicitado','note','textarea');note.lastChild.required=false;note.lastChild.maxLength=1000;
  const buttons=el('div',undefined,'actions');
  for (const [code,text] of [['aceptada','Aceptar cotización'],['ajustes','Solicitar ajustes'],['rechazada','Rechazar cotización']]) {
    const b=action(text,code==='aceptada'?'primary':'');b.value=code;b.disabled=code==='aceptada'&&expired(r);buttons.append(b);
  }
  if(expired(r))box.append(el('p','La vigencia terminó. Puedes solicitar una cotización actualizada.'));
  box.append(note,buttons);form.append(box);
  submit(form,async(d,b,out)=>{
    const msg=String(d.get('note')||'').trim();
    if(b.value==='ajustes'&&!msg){out.textContent='Describe el ajuste que necesitas.';return;}
    if(!window.confirm('¿Confirmas la acción «'+b.textContent+'» para RHO-B-'+r.folio+'?')){out.textContent='';return;}
    await change(r,b.value,{note:msg});
  });return form;
}
function renderFollowup(r) {
  const form=el('form');const box=group('Seguimiento interno de Comercial');
  const fields=el('div',undefined,'fields');fields.append(control('Responsable','assignee','text',r.assignee||''),
    control('Próximo contacto','date','date',r.next_date||''));
  box.append(fields,control('Próxima acción','task','text',r.next_task||''),action('Guardar seguimiento'));
  form.append(box);form.elements.task.maxLength=300;form.elements.assignee.maxLength=100;
  submit(form,async d=>change(r,'seguimiento',Object.fromEntries(d)));return form;
}
function renderDetail(r) {
  const root=$('detail');root.replaceChildren();
  root.append(el('h2','Folio RHO-B-'+r.folio),el('p',r.company+' · '+labels[r.status]),el('h3','Solicitud original'),el('pre',r.summary));
  if(r.offer)root.append(el('h3','Cotización de RHO'),offerBlock(r.offer,r.items));
  if(staff){
    if(['solicitada','ajustes','cotizada'].includes(r.status))root.append(renderOfferForm(r));
    root.append(renderFollowup(r));
  }else if(r.status==='cotizada')root.append(renderDecision(r));
  if(r.status==='aceptada')root.append(el('p','Aceptación registrada. Comercial coordinará contigo los siguientes pasos.'));
  const history=el('details');history.append(el('summary','Historial del folio'));const ol=el('ol',undefined,'history');
  for (const e of r.history){
    const li=el('li',dateTime(e.when)+' · '+labels[e.kind]);
    if(e.kind==='cotizada')li.append(offerBlock(e.detail,r.items));
    if(e.detail.note)li.append(el('p',e.detail.note,'copy'));
    if(e.kind==='seguimiento')li.append(el('p',e.detail.date+' · '+e.detail.assignee+' · '+e.detail.task));
    ol.append(li);
  }
  history.append(ol);root.append(history);root.hidden=false;
}
async function openRecord(id,focus=true) {
  const gen=++detailVersion;current=null;$('detail').hidden=true;
  if(!id)return;
  try {
    if(!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id))throw {code:'P0001',message:'Folio no disponible.'};
    const r=await rpc('b2b_read',{p_id:id,p_admin:staff});
    if(gen!==detailVersion)return;
    current=r;renderDetail(r);renderList();if(focus)$('detail').focus();
  }catch(error){if(gen===detailVersion)$('status').textContent=explain(error);}
}
async function change(r,action,data) {
  await rpc('b2b_change',{p_id:r.id,p_revision:r.revision,p_action:action,p_data:data});
  await list();await openRecord(r.id,false);$('status').textContent='Cambio guardado.';
}
async function refresh(){try{await list();await openRecord(location.hash.slice(1),false);}catch(error){$('status').textContent=explain(error);}}
async function start(){
  ({supabase:db}=await import('./supabase-client.js?v=20260913-loyalty'));
  const {data,error}=await db.auth.getUser();
  if(!data?.user){
    if(error&&error.name!=='AuthSessionMissingError'&&error.status!==401)throw error;
    $('status').textContent=staff?'Inicia sesión con tu cuenta de administración.':'Inicia sesión con tu cuenta RHO para consultar tus cotizaciones.';
    $('login').hidden=false;return;
  }
  if(staff){const {requireSecureAdmin}=await import('./admin-security-guard.js?v=20261007-1');await requireSecureAdmin(db);}
  const owner=data.user.id;
  db.auth.onAuthStateChange((event,session)=>{
    if(event==='SIGNED_OUT'||(session && session.user.id!==owner)){document.body.replaceChildren();location.reload();}
  });
  window.addEventListener('pageshow',e=>{if(e.persisted)location.reload();});
  await list();$('content').hidden=false;await openRecord(location.hash.slice(1));
  window.addEventListener('hashchange',()=>openRecord(location.hash.slice(1)));
  $('refresh').onclick=refresh;
  $('more').onclick=()=>list(true).catch(e=>{$('status').textContent=explain(e);});
  submit($('link-form'),async(d,button,out)=>{
    if(staff){
      const code=await rpc('b2b_link',{p_action:'invitar',p_company:d.get('company'),p_email:d.get('email')});
      out.textContent='Código válido por 24 horas para '+d.get('email')+' · '+code;
    }else{
      const code=String(d.get('code')).trim();
      if(!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(code)){out.textContent='Revisa el formato del código.';return;}
      const company=await rpc('b2b_link',{p_action:'vincular',p_code:code});
      out.textContent='Cuenta vinculada a '+company+'.';await refresh();
    }
  });
  if(!staff){const org=await rpc('b2b_link',{p_action:'consultar'});if(org)$('link-result').textContent='Empresa vinculada · '+org;}
}
start().catch(e=>{$('status').textContent=explain(e);});
