import {inventoryVariants} from './inventory-catalog.js?v=20261008-1';

const byId = id => document.getElementById(id);
const button = byId('business-send');
const status = byId('business-status');
const login = byId('business-login');
const record = byId('business-record');
const form = byId('business-form');
const variants = new Map(inventoryVariants.filter(v => v.sku !== 'chaleco-seguridad').map(v => [v.name, v]));
const options = byId('catalogo-empresas');
for (const name of variants.keys()) options.append(new Option(name));
const items = byId('business-items');
items.addEventListener('change', event => {
  if (event.target.dataset.field !== 'producto') return;
  const variant = variants.get(event.target.value);
  if (variant) event.target.closest('.business-item').querySelector('[data-field="unidad"]').value =
    variant.unit === 'par' ? 'Pares' : 'Piezas';
});

let db, submission, busy = false;
const ready = 'Al enviar se generará tu folio de seguimiento.';
function reset() {
  submission = null;
  record.hidden = true;
  login.hidden = true;
  status.textContent = ready;
  button.disabled = !db || busy;
}
form.addEventListener('input', reset);
form.addEventListener('change', reset);
new MutationObserver(reset).observe(items, {childList:true});

async function send() {
  if (busy || !form.reportValidity() || byId('business-review').hidden) return;
  const summary = byId('business-summary').textContent;
  if (!summary) return;
  const payload = [...items.children].map(row => {
    const value = field => row.querySelector('[data-field="' + field + '"]').value.trim();
    return {name:value('producto'), qty:Number(value('cantidad')), unit:value('unidad'),
      spec:value('detalle'), sku:variants.get(value('producto'))?.sku || null};
  });
  const company = form.elements.empresa.value.trim();
  busy = true; button.disabled = true; status.textContent = 'Enviando…';
  try {
    const {data, error:authError} = await db.auth.getUser();
    if (!data.user) {
      if (authError && authError.name !== 'AuthSessionMissingError' && authError.status !== 401) throw authError;
      login.hidden = false;
      status.textContent = 'Inicia sesión con tu cuenta RHO. Después regresa a esta pestaña y pulsa Enviar.';
      return;
    }
    login.hidden = true;
    if (!submission || submission.summary !== summary || submission.owner !== data.user.id)
      submission = {id:crypto.randomUUID(), summary, owner:data.user.id};
    const pending = submission;
    const {data:folio,error} = await db.rpc('b2b_submit',{
      p_id:pending.id, p_company:company, p_summary:summary, p_items:payload
    });
    if (error) throw error;
    if (pending !== submission) return;
    pending.done = true;
    record.href = 'portal-empresas.html#' + pending.id;
    record.textContent = 'Ver folio RHO-B-' + folio;
    record.hidden = false; status.textContent = 'Solicitud recibida por RHO.';
  } catch (error) {
    status.textContent = error.code === 'P0001' ? error.message : 'Consulta tu conexión e intenta de nuevo. También puedes revisar tus folios en el portal.';
  } finally {
    busy = false; button.disabled = Boolean(submission?.done);
  }
}
button.addEventListener('click', send);
try {
  ({supabase:db} = await import('./supabase-client.js?v=20260913-loyalty'));
  reset();
} catch {
  status.textContent = 'No se pudo conectar con el portal. Recarga la página para intentarlo de nuevo.';
}
