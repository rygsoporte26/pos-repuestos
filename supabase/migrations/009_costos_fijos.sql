-- 009 · Finanzas (versión 1.5.0)
-- Los costos fijos del negocio (sueldos, alquiler…) se guardan en config con la clave
-- 'costos_fijos'. Solo el administrador y el supervisor pueden leerlos y cambiarlos:
-- los vendedores siguen leyendo el resto de la configuración (tasa, datos del negocio).
-- Se puede correr más de una vez.

drop policy if exists lee_config on public.config;
create policy lee_config on public.config for select
  using (
    public.mi_rol() is not null
    and (clave <> 'costos_fijos' or public.mi_rol() in ('admin', 'supervisor'))
  );

insert into public.config (clave, valor)
values ('costos_fijos', '{"fijos": [], "pctVariable": 0, "actualizadoEn": null, "actualizadoPor": null}'::jsonb)
on conflict (clave) do nothing;

update public.config set valor = '"009"' where clave = 'version_esquema';
