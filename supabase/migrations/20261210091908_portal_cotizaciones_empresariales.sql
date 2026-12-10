-- The portal uses the existing RHO accounts and commercial MFA guard.
-- Private records are accessed only by the authenticated, scoped RPCs below.
create table private.b2b_memberships (
  user_id uuid primary key references auth.users(id) on delete cascade,
  company_key text not null
);
create table private.b2b_invitations (
  code uuid primary key default gen_random_uuid(),
  email text not null, company_key text not null, company_name text not null,
  expires_at timestamptz not null default now() + interval '24 hours',
  issued_by uuid not null, claimed_at timestamptz
);
create table private.b2b_requests (
  id uuid primary key,
  folio bigint generated always as identity unique,
  owner_id uuid not null references auth.users(id),
  company_key text,
  company text not null, summary text not null, items jsonb not null,
  status text not null default 'solicitada',
  revision integer not null default 1,
  offer jsonb,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  next_date date, next_task text, assignee text
);
create table private.b2b_events (
  id bigint generated always as identity primary key,
  request_id uuid not null references private.b2b_requests(id),
  actor_id uuid not null, kind text not null, detail jsonb not null,
  internal boolean not null default false, created_at timestamptz not null default now()
);
create index b2b_requests_owner on private.b2b_requests(owner_id, folio desc);
create index b2b_requests_company on private.b2b_requests(company_key, folio desc);
create index b2b_events_request on private.b2b_events(request_id, id);
alter table private.b2b_requests enable row level security;
alter table private.b2b_events enable row level security;
alter table private.b2b_invitations enable row level security;
alter table private.b2b_memberships enable row level security;
revoke all on private.b2b_requests,private.b2b_events,private.b2b_invitations,private.b2b_memberships from public,anon,authenticated,service_role;

create function private.b2b_actor() returns uuid
language plpgsql stable security definer set search_path = '' as $$
declare actor uuid := auth.uid();
begin
  if actor is null or not exists(select 1 from public.profiles where id=actor and deactivated_at is null)
    then raise exception 'Se requiere una cuenta RHO activa.'; end if;
  return actor;
end $$;

-- Prices and quantities of catalog references are read on the server. A reference
-- is never an accepted offer or a stock reservation.
create function private.b2b_submit(p_id uuid,p_company text,p_summary text,p_items jsonb) returns bigint
language plpgsql security definer set search_path = '' as $$
declare actor uuid := private.b2b_actor(); n bigint; item jsonb; snapshot jsonb;
  items jsonb := '[]'; org text;
begin
  if p_id is null or nullif(trim(p_company),'') is null or length(p_company)>120
    or coalesce(length(trim(p_summary)),0) not between 1 and 17500
    or jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) not between 1 and 12
    or octet_length(p_items::text)>24000 then raise exception 'Revisa los datos de la solicitud.'; end if;
  for item in select value from jsonb_array_elements(p_items) loop
    if coalesce(length(trim(item->>'name')),0) not between 1 and 160
      or coalesce(item->>'qty','') !~ '^[1-9][0-9]{0,6}$'
      or coalesce(length(trim(item->>'unit')),0) not between 1 and 35
      or length(coalesce(item->>'spec',''))>700 then raise exception 'Revisa los artículos y sus cantidades.'; end if;
    select jsonb_build_object('sku',i.sku,'name',i.name,'price',p.price,'stock',i.quantity,'unit',i.unit,'state',i.state)
      into snapshot from public.inventory_items i join public.products p on p.id=i.product_id
      where i.sku=item->>'sku' and i.is_active and p.is_active and trim(p.currency)='MXN';
    items := items || jsonb_build_array(jsonb_build_object('name',trim(item->>'name'),'qty',(item->>'qty')::integer,
      'unit',item->>'unit','spec',item->>'spec','reference',snapshot));
  end loop;
  select company_key into org from private.b2b_memberships where user_id=actor and company_key=lower(trim(p_company));
  insert into private.b2b_requests(id,owner_id,company_key,company,summary,items)
    values(p_id,actor,org,trim(p_company),trim(p_summary),items)
    on conflict(id) do nothing returning folio into n;
  if n is null then
    select folio into strict n from private.b2b_requests where id=p_id and owner_id=actor and summary=trim(p_summary);
  else
    insert into private.b2b_events(request_id,actor_id,kind,detail) values(p_id,actor,'solicitada','{}');
  end if;
  return n;
end $$;

create function private.b2b_read(p_id uuid,p_admin boolean,p_before bigint) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare actor uuid := private.b2b_actor(); org text; r private.b2b_requests; history jsonb;
begin
  if p_admin and not private.is_admin() then raise exception 'Verifica tu acceso de Comercial.'; end if;
  select company_key into org from private.b2b_memberships where user_id=actor;
  if p_id is null then
    return (select coalesce(jsonb_agg(to_jsonb(x) order by x.folio desc),'[]') from (
      select id,folio,company,status,revision,created_at,updated_at,
        case when p_admin then next_date end as next_date,case when p_admin then next_task end as next_task,
        case when p_admin then assignee end as assignee
      from private.b2b_requests where (p_admin or owner_id=actor or company_key=org)
        and (p_before is null or folio<p_before) order by folio desc limit 40
    ) x);
  end if;
  select * into r from private.b2b_requests where id=p_id and (p_admin or owner_id=actor or company_key=org);
  if not found then raise exception 'Folio no disponible.'; end if;
  select coalesce(jsonb_agg(jsonb_build_object('kind',kind,'when',created_at,'detail',detail)
    order by id),'[]') into history from private.b2b_events where request_id=p_id and (p_admin or not internal);
  return (to_jsonb(r)-array['owner_id','company_key','assignee','next_date','next_task']) ||
    jsonb_build_object('history',history) || case when p_admin then jsonb_build_object(
      'assignee',r.assignee,'next_date',r.next_date,'next_task',r.next_task) else '{}'::jsonb end;
end $$;

create function private.b2b_change(p_id uuid,p_revision integer,p_action text,p_data jsonb) returns integer
language plpgsql security definer set search_path = '' as $$
declare actor uuid := private.b2b_actor(); staff boolean := private.is_admin();
  r private.b2b_requests; org text; detail jsonb := '{}'; prices jsonb; cents bigint;
  total numeric := 0; freight bigint; i integer; until_date date; new_status text;
  today date := (now() at time zone 'America/Mexico_City')::date;
begin
  if p_data is null or jsonb_typeof(p_data)<>'object' or octet_length(p_data::text)>8000 then raise exception 'Datos inválidos.'; end if;
  select company_key into org from private.b2b_memberships where user_id=actor;
  select * into r from private.b2b_requests where id=p_id and (staff or owner_id=actor or company_key=org) for update;
  if not found then raise exception 'Folio no disponible.'; end if;
  if p_revision is distinct from r.revision then raise exception 'El folio cambió. Actualiza para ver la última versión.'; end if;
  if p_action='seguimiento' and staff then
    if coalesce(length(trim(p_data->>'task')),0) not between 1 and 300 or
      coalesce(length(trim(p_data->>'assignee')),0) not between 1 and 100
      or nullif(p_data->>'date','') is null then raise exception 'Completa el seguimiento.'; end if;
    update private.b2b_requests set next_task=trim(p_data->>'task'),assignee=trim(p_data->>'assignee'),
      next_date=(p_data->>'date')::date, revision=revision+1 where id=p_id;
    detail:=jsonb_build_object('task',trim(p_data->>'task'),'assignee',trim(p_data->>'assignee'),'date',(p_data->>'date')::date);
    insert into private.b2b_events(request_id,actor_id,kind,detail,internal) values(p_id,actor,p_action,detail,true);
    return r.revision+1;
  elsif p_action='cotizada' and staff and r.status in ('solicitada','ajustes','cotizada') then
    prices:=p_data->'prices';
    if jsonb_typeof(prices) is distinct from 'array' or jsonb_array_length(prices)<>jsonb_array_length(r.items)
      or coalesce(p_data->>'freight','') !~ '^(0|[1-9][0-9]{0,8})$'
      or coalesce(length(trim(p_data->>'terms')),0) not between 1 and 1500
      or nullif(p_data->>'valid','') is null then raise exception 'Revisa precios, flete, vigencia y condiciones.'; end if;
    until_date:=(p_data->>'valid')::date;
    if until_date<today then raise exception 'La vigencia ya venció.'; end if;
    for i in 0..jsonb_array_length(prices)-1 loop
      if coalesce(prices->>i,'') !~ '^[1-9][0-9]{0,8}$' then raise exception 'Precio unitario inválido.'; end if;
      cents:=(prices->>i)::bigint; total:=total+cents*(r.items->i->>'qty')::bigint;
    end loop;
    freight:=(p_data->>'freight')::bigint;
    if total+freight>900000000000000 then raise exception 'Importe fuera de rango.'; end if;
    detail:=jsonb_build_object('prices',prices,'freight',freight,'total',total+freight,
      'terms',trim(p_data->>'terms'),'valid',until_date,'currency','MXN');
  elsif p_action in ('aceptada','rechazada','ajustes') and (r.owner_id=actor or coalesce(r.company_key=org,false)) and r.status='cotizada' then
    if p_action='aceptada' and (r.offer->>'valid')::date<today then raise exception 'La cotización venció. Solicita una actualización.'; end if;
    if length(coalesce(p_data->>'note',''))>1000 or (p_action='ajustes' and nullif(trim(p_data->>'note'),'') is null)
      then raise exception 'Indica el ajuste solicitado.'; end if;
    detail:=jsonb_build_object('note',trim(p_data->>'note'),'offer',r.offer);
  else raise exception 'Esta acción no está disponible para el folio.'; end if;
  new_status:=p_action;
  update private.b2b_requests set status=new_status,revision=revision+1,updated_at=now(),
    offer=case when new_status='cotizada' then detail else offer end where id=p_id;
  insert into private.b2b_events(request_id,actor_id,kind,detail) values(p_id,actor,new_status,detail);
  return r.revision+1;
end $$;

-- Company-wide visibility requires an email-bound invitation issued by Comercial.
-- A company name typed in a customer form never grants access to anyone's records.
create function private.b2b_link(p_action text,p_email text,p_company text,p_code uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare actor uuid := private.b2b_actor(); invite private.b2b_invitations; address text; org text;
begin
  if p_action='invitar' and private.is_admin() then
    if coalesce(length(trim(p_company)),0) not between 1 and 120 or coalesce(length(p_email),0)>254 or
      coalesce(trim(p_email),'') !~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$' then raise exception 'Revisa la empresa y el correo.'; end if;
    insert into private.b2b_invitations(email,company_key,company_name,issued_by)
      values(lower(trim(p_email)),lower(trim(p_company)),trim(p_company),actor) returning * into invite;
    return invite.code::text;
  elsif p_action='vincular' then
    select lower(email) into address from auth.users where id=actor and email_confirmed_at is not null;
    select * into invite from private.b2b_invitations where code=p_code and email=address
      and claimed_at is null and expires_at>now() for update;
    if not found then raise exception 'Código vencido o no disponible para este correo.'; end if;
    insert into private.b2b_memberships(user_id,company_key) values(actor,invite.company_key) on conflict do nothing;
    select company_key into org from private.b2b_memberships where user_id=actor;
    if org<>invite.company_key then raise exception 'Tu cuenta ya está vinculada a otra empresa.'; end if;
    update private.b2b_invitations set claimed_at=now() where code=p_code;
    return invite.company_name;
  elsif p_action='consultar' then
    return (select company_key from private.b2b_memberships where user_id=actor);
  else raise exception 'Acción no disponible.'; end if;
end $$;

create function public.b2b_submit(p_id uuid,p_company text,p_summary text,p_items jsonb)
returns bigint language sql security invoker set search_path='' as $$ select private.b2b_submit(p_id,p_company,p_summary,p_items) $$;
create function public.b2b_read(p_id uuid default null,p_admin boolean default false,p_before bigint default null)
returns jsonb language sql stable security invoker set search_path='' as $$ select private.b2b_read(p_id,coalesce(p_admin,false),p_before) $$;
create function public.b2b_change(p_id uuid,p_revision integer,p_action text,p_data jsonb)
returns integer language sql security invoker set search_path='' as $$ select private.b2b_change(p_id,p_revision,p_action,p_data) $$;
create function public.b2b_link(p_action text,p_email text default null,p_company text default null,p_code uuid default null)
returns text language sql security invoker set search_path='' as $$ select private.b2b_link(p_action,p_email,p_company,p_code) $$;

revoke all on function private.b2b_actor() from public,anon,authenticated,service_role;
do $$
declare f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname in ('public','private') and p.proname in ('b2b_submit','b2b_read','b2b_change','b2b_link') loop
    execute format('revoke all on function %s from public,anon,authenticated,service_role',f);
    execute format('grant execute on function %s to authenticated',f);
  end loop;
end $$;
notify pgrst,'reload schema';
