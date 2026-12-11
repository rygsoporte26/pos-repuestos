-- 008 · Alertas y resumen diario por Telegram (fase 1 de automatización)
-- Ejecutar una sola vez, después de 001 a 007.
--
-- · Alerta inmediata cuando se cierra una caja con diferencia mayor al umbral ($2 o Bs 1.000).
-- · Alerta inmediata cuando se anula una venta.
-- · Resumen diario a las 7:00 a. m. (hora de Venezuela) con lo del día anterior: ventas tienda y
--   mayor, utilidad, cobrado por método, cierres de caja, anulaciones, cajas sin cerrar, pedidos
--   al mayor pendientes, stock bajo y aviso si falta la tasa BCV.
-- · Todo corre en Supabase (extensiones pg_net y pg_cron). Si Telegram falla o no está
--   configurado, NO afecta ventas ni sincronización: el aviso simplemente no sale.
--
-- Después de correrlo, cargar el bot y el grupo (ver la guía):
--   update public.config_privada set valor = '<TOKEN DEL BOT>'  where clave = 'telegram_token';
--   update public.config_privada set valor = '<ID DEL GRUPO>'   where clave = 'telegram_chat';
--   select public.probar_alerta();

create extension if not exists pg_net with schema extensions;
create extension if not exists pg_cron;

-- ---------- Configuración privada (nadie la puede leer desde la app) ----------
create table if not exists public.config_privada (
  clave  text primary key,
  valor  text
);
alter table public.config_privada enable row level security; -- sin políticas: solo funciones internas
revoke all on public.config_privada from anon, authenticated;

insert into public.config_privada (clave, valor) values
  ('telegram_token', null),
  ('telegram_chat', null),
  ('alerta_dif_usd', '2'),
  ('alerta_dif_bs', '1000'),
  ('zona_horaria', 'America/Caracas')
on conflict (clave) do nothing;

create or replace function public.config_priv(p_clave text) returns text
language sql stable security definer set search_path = public as $$
  select valor from public.config_privada where clave = p_clave
$$;

-- ---------- Envío a Telegram ----------
create or replace function public.tg_esc(t text) returns text
language sql immutable as $$
  select replace(replace(replace(coalesce(t, ''), '&', '&amp;'), '<', '&lt;'), '>', '&gt;')
$$;

create or replace function public.tg_usd(n numeric) returns text
language sql immutable as $$
  select '$' || replace(to_char(coalesce(n, 0), 'FM999999990.00'), '.', ',')
$$;

create or replace function public.tg_bs(n numeric) returns text
language sql immutable as $$
  select 'Bs ' || replace(to_char(coalesce(n, 0), 'FM9999999990.00'), '.', ',')
$$;

/** Diferencia de arqueo en palabras: "cuadra", "faltan $5,00", "sobran Bs 300,00". */
create or replace function public.tg_dif(n numeric, bolivares boolean) returns text
language sql immutable as $$
  select case when coalesce(n, 0) = 0 then 'cuadra'
              else case when n < 0 then 'faltan ' else 'sobran ' end
                   || case when bolivares then public.tg_bs(abs(n)) else public.tg_usd(abs(n)) end end
$$;

/** Manda un mensaje al grupo. Nunca lanza error: una alerta jamás debe trancar una venta. */
create or replace function public.alerta_telegram(p_texto text) returns boolean
language plpgsql security definer set search_path = public, extensions as $$
declare
  v_token text := public.config_priv('telegram_token');
  v_chat  text := public.config_priv('telegram_chat');
begin
  if coalesce(v_token, '') = '' or coalesce(v_chat, '') = '' then return false; end if;
  begin
    perform net.http_post(
      url     := 'https://api.telegram.org/bot' || v_token || '/sendMessage',
      body    := jsonb_build_object('chat_id', v_chat, 'text', left(p_texto, 4000), 'parse_mode', 'HTML',
                                    'disable_web_page_preview', true),
      headers := '{"Content-Type": "application/json"}'::jsonb
    );
    return true;
  exception when others then
    return false;
  end;
end $$;

-- ---------- Alerta: caja cerrada con diferencia ----------
create or replace function public.tg_alerta_cierre() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_usd  numeric := coalesce(public.config_priv('alerta_dif_usd'), '2')::numeric;
  v_bs   numeric := coalesce(public.config_priv('alerta_dif_bs'), '1000')::numeric;
  v_caja text;
  v_sede text;
  v_tz   text := coalesce(public.config_priv('zona_horaria'), 'America/Caracas');
begin
  if new.cerrada_en is null then return new; end if;
  if tg_op = 'UPDATE' and old.cerrada_en is not null then return new; end if; -- ya se avisó
  if abs(coalesce(new.diferencia, 0)) <= v_usd and abs(coalesce(new.diferencia_bs, 0)) <= v_bs then return new; end if;
  begin
    select codigo into v_caja from public.dispositivos where id = new.dispositivo_id;
    select codigo into v_sede from public.sedes where id = new.sede_id;
    perform public.alerta_telegram(
      '⚠️ <b>Caja ' || public.tg_esc(coalesce(v_sede, '') || '-' || coalesce(v_caja, '?')) || ' cerró con diferencia</b>' || chr(10) ||
      'Vendedor: ' || public.tg_esc(coalesce(new.usuario_nombre, '—')) || chr(10) ||
      'Cierre: ' || to_char(new.cerrada_en at time zone v_tz, 'DD/MM HH24:MI') || chr(10) ||
      'Dólares: esperado ' || public.tg_usd(new.efectivo_esperado) || ' · contado ' || public.tg_usd(new.efectivo_contado) ||
        ' · <b>' || public.tg_dif(new.diferencia, false) || '</b>' || chr(10) ||
      'Bolívares: esperado ' || public.tg_bs(new.efectivo_esperado_bs) || ' · contado ' || public.tg_bs(new.efectivo_contado_bs) ||
        ' · <b>' || public.tg_dif(new.diferencia_bs, true) || '</b>' ||
      case when coalesce(new.notas, '') <> '' then chr(10) || 'Nota: ' || public.tg_esc(new.notas) else '' end);
  exception when others then null;
  end;
  return new;
end $$;

drop trigger if exists alerta_cierre_caja on public.sesiones_caja;
create trigger alerta_cierre_caja after insert or update on public.sesiones_caja
for each row execute function public.tg_alerta_cierre();

-- ---------- Alerta: venta anulada ----------
create or replace function public.tg_alerta_anulacion() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_tz text := coalesce(public.config_priv('zona_horaria'), 'America/Caracas');
begin
  if new.estado <> 'anulada' or old.estado = 'anulada' then return new; end if;
  begin
    perform public.alerta_telegram(
      '🚫 <b>Venta anulada ' || public.tg_esc(new.numero) || '</b>' || case when new.canal = 'mayor' then ' (mayor)' else '' end || chr(10) ||
      'Total: ' || public.tg_usd(new.total) || ' · vendida ' || to_char(new.creada_en at time zone v_tz, 'DD/MM HH24:MI') ||
        ' por ' || public.tg_esc(coalesce(new.usuario_nombre, '—')) || chr(10) ||
      'Anuló: ' || public.tg_esc(coalesce(new.anulada_por_nombre, '—')) || chr(10) ||
      'Motivo: ' || public.tg_esc(coalesce(new.motivo_anulacion, '—')));
  exception when others then null;
  end;
  return new;
end $$;

drop trigger if exists alerta_anulacion on public.ventas;
create trigger alerta_anulacion after update of estado on public.ventas
for each row execute function public.tg_alerta_anulacion();

-- ---------- Resumen diario ----------
/** Arma el resumen de un día (por defecto, ayer en hora de Venezuela). Devuelve el texto. */
create or replace function public.texto_resumen_diario(p_dia date default null) returns text
language plpgsql stable security definer set search_path = public as $$
declare
  v_tz    text := coalesce(public.config_priv('zona_horaria'), 'America/Caracas');
  v_dia   date := coalesce(p_dia, ((now() at time zone v_tz)::date - 1));
  v_hoy   date := (now() at time zone v_tz)::date;
  v_ini   timestamptz := (v_dia::timestamp at time zone v_tz);
  v_fin   timestamptz := ((v_dia + 1)::timestamp at time zone v_tz);
  s       record;
  r       record;
  v_txt   text := '';
  v_lin   text;
  v_tasa  jsonb;
  n       int;
begin
  v_txt := '📊 <b>Resumen del ' || to_char(v_dia, 'DD/MM/YYYY') || '</b>';
  for s in select id, codigo, nombre from public.sedes order by codigo loop
    v_txt := v_txt || chr(10) || chr(10) || '🏪 <b>' || public.tg_esc(s.codigo || ' · ' || s.nombre) || '</b>';

    -- Ventas
    select count(*) filter (where canal = 'tienda') as nt, coalesce(sum(total) filter (where canal = 'tienda'), 0) as tt,
           count(*) filter (where canal = 'mayor') as nm, coalesce(sum(total) filter (where canal = 'mayor'), 0) as tm,
           coalesce(sum(total), 0) as total, coalesce(sum(costo_total), 0) as costo, coalesce(sum(descuento), 0) as descuentos
      into r
      from public.ventas where sede_id = s.id and estado = 'completada' and creada_en >= v_ini and creada_en < v_fin;
    v_txt := v_txt || chr(10) || 'Vendido: <b>' || public.tg_usd(r.total) || '</b>'
      || ' (tienda ' || public.tg_usd(r.tt) || ' en ' || r.nt || ' · mayor ' || public.tg_usd(r.tm) || ' en ' || r.nm || ')'
      || chr(10) || 'Utilidad bruta: ' || public.tg_usd(r.total - r.costo)
      || case when r.total > 0 then ' (' || round((r.total - r.costo) * 100 / r.total) || '%)' else '' end
      || case when r.descuentos > 0 then chr(10) || 'Descuentos en divisa: ' || public.tg_usd(r.descuentos) else '' end;

    -- Cobrado por método
    v_lin := '';
    for r in
      select coalesce(mp.nombre, p.medio) as medio, p.moneda, sum(p.monto_moneda) as mm, sum(p.monto) as usd
        from public.pagos p join public.ventas v on v.id = p.venta_id
        left join public.medios_pago mp on mp.codigo = p.medio
       where v.sede_id = s.id and v.estado = 'completada' and v.creada_en >= v_ini and v.creada_en < v_fin
       group by 1, 2 order by sum(p.monto) desc
    loop
      v_lin := v_lin || chr(10) || '  · ' || public.tg_esc(r.medio) || ': '
        || case when r.moneda = 'VES' then public.tg_bs(r.mm) || ' (' || public.tg_usd(r.usd) || ')' else public.tg_usd(r.mm) end;
    end loop;
    if v_lin <> '' then v_txt := v_txt || chr(10) || 'Cobrado:' || v_lin; end if;

    -- Cierres de caja
    v_lin := '';
    for r in
      select coalesce(d.codigo, '?') as caja, sc.usuario_nombre, sc.diferencia, sc.diferencia_bs
        from public.sesiones_caja sc left join public.dispositivos d on d.id = sc.dispositivo_id
       where sc.sede_id = s.id and sc.cerrada_en >= v_ini and sc.cerrada_en < v_fin order by sc.cerrada_en
    loop
      v_lin := v_lin || chr(10) || '  · ' || public.tg_esc(r.caja || ' ' || coalesce(r.usuario_nombre, ''))
        || case when coalesce(r.diferencia, 0) = 0 and coalesce(r.diferencia_bs, 0) = 0 then ': cuadró ✅'
                else ': ' || public.tg_dif(r.diferencia, false) || ' / ' || public.tg_dif(r.diferencia_bs, true) || ' ⚠️' end;
    end loop;
    v_txt := v_txt || chr(10) || 'Cierres de caja:' || case when v_lin = '' then ' ninguno' else v_lin end;

    select count(*) into n from public.sesiones_caja where sede_id = s.id and cerrada_en is null and abierta_en < v_fin;
    if n > 0 then v_txt := v_txt || chr(10) || '❗ Cajas sin cerrar: ' || n; end if;

    -- Anulaciones
    select count(*), coalesce(sum(total), 0) into r from public.ventas
     where sede_id = s.id and estado = 'anulada' and anulada_en >= v_ini and anulada_en < v_fin;
    if r.count > 0 then v_txt := v_txt || chr(10) || '🚫 Anulaciones: ' || r.count || ' por ' || public.tg_usd(r.coalesce); end if;

    -- Pedidos al mayor pendientes
    select count(*), coalesce(sum(total), 0) into r from public.pedidos_mayor where sede_id = s.id and estado = 'pendiente';
    if r.count > 0 then v_txt := v_txt || chr(10) || '📦 Pedidos al mayor pendientes: ' || r.count || ' por ' || public.tg_usd(r.coalesce); end if;

    -- Stock bajo o negativo
    v_lin := ''; n := 0;
    for r in
      select p.codigo, p.descripcion, coalesce(st.stock, 0) as stock, p.stock_minimo
        from public.productos p
        left join public.stock_actual st on st.producto_id = p.id and st.sede_id = s.id
       where p.activo and (coalesce(st.stock, 0) < 0 or (p.stock_minimo > 0 and coalesce(st.stock, 0) <= p.stock_minimo))
       order by coalesce(st.stock, 0) - p.stock_minimo, p.codigo
    loop
      n := n + 1;
      if n <= 15 then
        v_lin := v_lin || chr(10) || '  · ' || public.tg_esc(r.codigo || ' ' || left(r.descripcion, 40)) || ': ' || r.stock || ' (mín. ' || r.stock_minimo || ')';
      end if;
    end loop;
    if n > 0 then
      v_txt := v_txt || chr(10) || '📉 Stock bajo: ' || n || case when n = 1 then ' producto' else ' productos' end || v_lin || case when n > 15 then chr(10) || '  …y ' || (n - 15) || ' más' else '' end;
    end if;
  end loop;

  -- Tasa BCV
  select valor into v_tasa from public.config where clave = 'tasa';
  if v_tasa is null then
    v_txt := v_txt || chr(10) || chr(10) || '💱 No hay tasa BCV cargada.';
  elsif (v_tasa->>'fecha')::date < v_hoy then
    v_txt := v_txt || chr(10) || chr(10) || '💱 Recuerda cargar la tasa BCV de hoy (la última es del ' || to_char((v_tasa->>'fecha')::date, 'DD/MM') || ': '
      || replace(v_tasa->>'valor', '.', ',') || ').';
  end if;
  return v_txt;
end $$;

create or replace function public.resumen_diario() returns boolean
language sql security definer set search_path = public as $$
  select public.alerta_telegram(public.texto_resumen_diario())
$$;

create or replace function public.probar_alerta() returns boolean
language sql security definer set search_path = public as $$
  select public.alerta_telegram('✅ <b>POS Repuestos</b> conectado a Telegram. Aquí llegarán las alertas de caja, anulaciones y el resumen diario de las 7:00 a. m.')
$$;

-- Nadie desde la app puede llamar estas funciones (evita mensajes falsos o spam).
revoke execute on function public.config_priv(text) from public, anon, authenticated;
revoke execute on function public.tg_dif(numeric, boolean) from public, anon, authenticated;
revoke execute on function public.alerta_telegram(text) from public, anon, authenticated;
revoke execute on function public.texto_resumen_diario(date) from public, anon, authenticated;
revoke execute on function public.resumen_diario() from public, anon, authenticated;
revoke execute on function public.probar_alerta() from public, anon, authenticated;

-- ---------- Programación: todos los días 7:00 a. m. Venezuela = 11:00 UTC ----------
select cron.unschedule(jobid) from cron.job where jobname = 'pos-resumen-diario';
select cron.schedule('pos-resumen-diario', '0 11 * * *', $$select public.resumen_diario()$$);

update public.config set valor = '"008"' where clave = 'version_esquema';
