import type { SupabaseClient } from '@supabase/supabase-js';
import type { PosDB } from '../db/db';
import { actualizarDispositivo, getMeta, setMeta } from '../db/db';
import type { Negocio, OutboxItem, PedidoMayor, Producto, Sede, SesionCaja, Tasa, Venta, Movimiento } from '../db/types';
import { puede, type Contexto } from '../domain/contexto';
import { stockKey } from '../domain/inventario';
import { claveContadorMayor, prefijoMayor } from '../domain/mayor';
import { codigoInicial, otroConMismoCodigo, resolverEmpate, textoChoque, type EquipoNube } from './codigoCaja';
import { fechaHora } from '../domain/util';
import { nube, perfilAUsuario, type PerfilNube } from './nube';
import {
  movimientoANube, movimientoDeNube, pedidoANube, pedidoDeNube, productoANube, productoDeNube, sesionANube, sesionDeNube, ventaANube, ventaDeNube,
} from './mapeo';

declare const __APP_VERSION__: string;

export interface EstadoSync {
  enCurso: boolean;
  ultimoOk: string | null; // última sincronización completa
  error: string | null; // último error (se limpia al sincronizar bien)
  bloqueado: number | null; // seq del cambio que la nube rechazó
  aviso?: string | null; // problema que necesita una persona (ej. dos PCs con la misma caja)
}

const LOTE = 200;
const SOLAPE_MS = 2 * 60 * 1000; // se vuelve a pedir 2 min hacia atrás por si algo llegó tarde
const HISTORIA_DIAS = 60; // un equipo nuevo baja ventas y movimientos de los últimos 60 días

export const leerEstado = (d: PosDB) => getMeta<EstadoSync>(d, 'sync', { enCurso: false, ultimoOk: null, error: null, bloqueado: null });
const guardarEstado = async (d: PosDB, cambios: Partial<EstadoSync>) => setMeta(d, 'sync', { ...(await leerEstado(d)), ...cambios });

class ErrorRed extends Error {}
class ErrorRechazo extends Error {}

/** Convierte la respuesta de Supabase en error de red (reintentar) o rechazo (revisar). */
function revisar<T>(r: { data: T; error: { message: string; code?: string; details?: string } | null; status?: number }): T {
  if (!r.error) return r.data;
  const sinRed = !r.status || r.status === 0 || /fetch|network|Failed to fetch|timeout/i.test(r.error.message);
  if (sinRed) throw new ErrorRed('Sin conexión con la nube');
  throw new ErrorRechazo(r.error.message + (r.error.details ? ` (${r.error.details})` : ''));
}

let enCurso: Promise<void> | null = null;

/**
 * Un ciclo completo: registra el equipo, sube los cambios pendientes en orden y baja
 * lo nuevo. Nunca corre dos veces a la vez. Si no hay internet, no hace nada.
 */
export function sincronizar(d: PosDB, ctx: Contexto): Promise<void> {
  if (enCurso) return enCurso;
  enCurso = (async () => {
    if (!navigator.onLine) { await guardarEstado(d, { enCurso: false, error: 'Sin internet: las ventas se guardan en este equipo' }); return; }
    await guardarEstado(d, { enCurso: true });
    try {
      const sb = nube();
      const { data } = await sb.auth.getSession();
      if (!data.session) throw new ErrorRechazo('La sesión expiró: sal y vuelve a entrar');
      // El registro del equipo (código de caja y consecutivos) se revisa al entrar y luego cada 2 minutos.
      const ultimoRegistro = await getMeta<number>(d, `registro_en_${ctx.sedeId}`, 0);
      if (ctx.sedeId && Date.now() - ultimoRegistro > 2 * 60_000) {
        await Promise.all([
          puede(ctx.usuario.rol, 'caja') ? registrarDispositivo(d, sb, ctx) : null,
          puede(ctx.usuario.rol, 'mayor') ? contadorMayor(d, sb, ctx) : null,
        ]);
        await setMeta(d, `registro_en_${ctx.sedeId}`, Date.now());
      }
      const subio = (await d.outbox.count()) > 0;
      await subir(d, sb);
      await bajar(d, sb, ctx, subio);
      await guardarEstado(d, { enCurso: false, ultimoOk: new Date().toISOString(), error: null, bloqueado: null });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await guardarEstado(d, { enCurso: false, error: e instanceof ErrorRed ? 'Sin conexión con la nube: se reintenta solo' : msg });
    } finally {
      enCurso = null;
    }
  })();
  return enCurso;
}

const listarEquipos = async (sb: SupabaseClient, sedeId: string) =>
  revisar(await sb.from('dispositivos').select('id,codigo,creado_en,ultimo_sync,nombre,version_app').eq('sede_id', sedeId).order('codigo')) as EquipoNube[];

async function registrarDispositivo(d: PosDB, sb: SupabaseClient, ctxIn: Contexto) {
  // El código vigente es el guardado en el equipo (pudo cambiarse a mano hace un momento).
  const guardado = await getMeta<{ codigo: string } | null>(d, 'dispositivo', null);
  let ctx = guardado?.codigo ? { ...ctxIn, dispositivoCodigo: guardado.codigo } : ctxIn;
  const asignado = await getMeta<boolean>(d, 'codigo_asignado', false);
  const subirFila = () => sb.from('dispositivos').upsert({
    id: ctx.dispositivoId, sede_id: ctx.sedeId, codigo: ctx.dispositivoCodigo, nombre: `Caja ${ctx.dispositivoCodigo}`,
    version_app: __APP_VERSION__, ultimo_sync: new Date().toISOString(),
  });
  const usar = async (codigo: string) => {
    await actualizarDispositivo(d, { codigo });
    ctx = { ...ctx, dispositivoCodigo: codigo };
  };
  if (!asignado) {
    // Primera vez de este PC: el primer código libre de la sede (C1, C2…).
    await usar(codigoInicial(ctx.dispositivoId, ctx.dispositivoCodigo, await listarEquipos(sb, ctx.sedeId)));
    revisar(await subirFila());
    // Si otro PC nuevo tomó el mismo código en el mismo momento, se cambia el que llegó después.
    const despues = resolverEmpate(ctx.dispositivoId, ctx.dispositivoCodigo, await listarEquipos(sb, ctx.sedeId));
    if (despues !== ctx.dispositivoCodigo) { await usar(despues); revisar(await subirFila()); }
    await setMeta(d, 'codigo_asignado', true);
  } else {
    // Después, el código no cambia solo: si se repite con otro equipo, se avisa.
    revisar(await subirFila());
  }
  const otro = otroConMismoCodigo(ctx.dispositivoId, ctx.dispositivoCodigo, await listarEquipos(sb, ctx.sedeId));
  await guardarEstado(d, { aviso: otro ? textoChoque(ctx.dispositivoCodigo, otro, fechaHora) : null });
  // Si el PC se reinstaló, el consecutivo de tickets continúa desde el último de la nube.
  const ultimo = revisar(await sb.rpc('ultimo_ticket', { p_sede: ctx.sedeId, p_prefijo: `${ctx.sedeCodigo}-${ctx.dispositivoCodigo}-` })) as string | null;
  if (ultimo) {
    const nServ = Number(ultimo.split('-').pop());
    const clave = `contador_ticket_${ctx.dispositivoId}`;
    if (nServ > (await getMeta<number>(d, clave, 0))) await setMeta(d, clave, nServ);
  }
}

/** Cajas (equipos) registradas en una sede, para revisarlas en Ajustes. */
export const cajasDeSede = (sedeId: string) => listarEquipos(nube(), sedeId);

/** Quita de la nube un equipo que ya no se usa (libera su código). No se puede si tiene ventas o cajas. */
export async function quitarCaja(id: string): Promise<true> {
  const { error, count } = await nube().from('dispositivos').delete({ count: 'exact' }).eq('id', id);
  if (error) {
    if (/foreign key|violates/i.test(error.message)) throw new Error('Ese equipo ya tiene ventas o cajas registradas: no se puede quitar. Cambia el código del otro equipo.');
    throw new Error(`No se pudo quitar: ${error.message}`);
  }
  if (!count) throw new Error('No se pudo quitar (¿falta correr 006_cajas.sql en Supabase?)');
  return true;
}

/** ¿Otro equipo de la sede usa este código en este momento? (para validar el cambio manual) */
export async function codigoOcupado(sedeId: string, miId: string, codigo: string): Promise<EquipoNube | null> {
  return otroConMismoCodigo(miId, codigo, await listarEquipos(nube(), sedeId)) ?? null;
}

/** El consecutivo de ventas y pedidos al mayor continúa desde el último que tenga la nube. */
async function contadorMayor(d: PosDB, sb: SupabaseClient, ctx: Contexto) {
  const disp = await getMeta<{ codigo: string } | null>(d, 'dispositivo', null);
  const c = { ...ctx, dispositivoCodigo: disp?.codigo ?? ctx.dispositivoCodigo };
  const ultimo = revisar(await sb.rpc('ultimo_mayor', { p_sede: c.sedeId, p_prefijo: prefijoMayor(c) })) as string | null;
  if (ultimo) {
    const nServ = Number(ultimo.split('-').pop());
    const clave = claveContadorMayor(c);
    if (nServ > (await getMeta<number>(d, clave, 0))) await setMeta(d, clave, nServ);
  }
}

// ---------------------------------------------------------------- SUBIR
async function subir(d: PosDB, sb: SupabaseClient) {
  for (;;) {
    const cola = await d.outbox.orderBy('seq').limit(LOTE).toArray();
    if (cola.length === 0) return;
    const primero = cola[0];
    // Productos y movimientos seguidos se envían en un solo lote.
    let fin = 1;
    if (primero.tipo === 'producto' || primero.tipo === 'movimiento' || primero.tipo === 'config' || primero.tipo === 'pedido') {
      while (fin < cola.length && cola[fin].tipo === primero.tipo) fin++;
    }
    const grupo: OutboxItem[] = cola.slice(0, fin);
    try {
      await enviar(sb, primero.tipo, grupo);
    } catch (e) {
      if (e instanceof ErrorRechazo) {
        await d.outbox.update(primero.seq!, { intentos: primero.intentos + 1, error: e.message });
        await guardarEstado(d, { bloqueado: primero.seq! });
        throw new ErrorRechazo(`La nube rechazó un cambio (${nombreTipo(primero.tipo)}): ${e.message}`);
      }
      throw e;
    }
    await d.outbox.bulkDelete(grupo.map((x) => x.seq!));
  }
}

async function enviar(sb: SupabaseClient, tipo: OutboxItem['tipo'], grupo: OutboxItem[]) {
  switch (tipo) {
    case 'producto': {
      // Si el mismo producto cambió varias veces, basta el último estado.
      const ult = new Map<string, Producto>();
      for (const x of grupo) ult.set(x.refId, x.payload as Producto);
      revisar(await sb.from('productos').upsert([...ult.values()].map(productoANube)));
      return;
    }
    case 'pedido': {
      // Si el mismo pedido cambió varias veces (apartado → despachado), basta el último estado.
      const ult = new Map<string, PedidoMayor>();
      for (const x of grupo) ult.set(x.refId, x.payload as PedidoMayor);
      revisar(await sb.from('pedidos_mayor').upsert([...ult.values()].map(pedidoANube)));
      return;
    }
    case 'movimiento':
      revisar(await sb.rpc('mover_inventario_lote', { p_movs: grupo.map((x) => movimientoANube(x.payload as Movimiento)) }));
      return;
    case 'sesion_caja':
      revisar(await sb.from('sesiones_caja').upsert(sesionANube(grupo[0].payload as SesionCaja)));
      return;
    case 'venta':
      revisar(await sb.rpc('registrar_venta', { payload: ventaANube(grupo[0].payload as Venta) }));
      return;
    case 'config': {
      // Solo cuenta el último valor de cada clave (ej. la tasa del día).
      const ult = new Map<string, unknown>();
      for (const x of grupo) { const p = x.payload as { clave: string; valor: unknown }; ult.set(p.clave, p.valor); }
      revisar(await sb.from('config').upsert([...ult.entries()].map(([clave, valor]) => ({ clave, valor }))));
      return;
    }
    case 'anulacion': {
      const p = grupo[0].payload as { ventaId: string; motivo: string; movs?: Record<string, string> };
      revisar(await sb.rpc('anular_venta', { p_venta: p.ventaId, p_motivo: p.motivo, p_movs: p.movs ?? {} }));
      return;
    }
  }
}

export const nombreTipo = (t: OutboxItem['tipo']) =>
  ({ producto: 'producto', movimiento: 'inventario', sesion_caja: 'caja', venta: 'venta', anulacion: 'anulación', config: 'tasa, costos o ajustes', pedido: 'pedido al mayor' })[t];

// ---------------------------------------------------------------- BAJAR
async function cursor(d: PosDB, nombre: string, todaLaHistoria = false): Promise<string> {
  const c = await getMeta<string | null>(d, `cursor_${nombre}`, null);
  const base = c ? new Date(c).getTime() - SOLAPE_MS : todaLaHistoria ? 0 : Date.now() - HISTORIA_DIAS * 864e5;
  return new Date(base).toISOString();
}

/** Baja en páginas de 1000 filas (límite de Supabase) ordenando por la columna de cambio. */
async function paginado(sb: SupabaseClient, tabla: string, select: string, col: string, desde: string): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for (let i = 0; ; i += 1000) {
    const filas = revisar(await sb.from(tabla).select(select).gte(col, desde).order(col).order('id').range(i, i + 999)) as unknown as Record<string, unknown>[];
    out.push(...filas);
    if (filas.length < 1000) return out;
  }
}

const maxFecha = (filas: Record<string, unknown>[], col: string, previo: string | null) =>
  filas.reduce<string | null>((m, f) => (!m || (f[col] as string) > m ? (f[col] as string) : m), previo);

async function bajar(d: PosDB, sb: SupabaseClient, ctx: Contexto, subio: boolean) {
  const pendientesIds = new Set((await d.outbox.toArray()).map((x) => x.refId));
  const [cP, cV, cS, cPe, cM] = await Promise.all([
    cursor(d, 'productos'), cursor(d, 'ventas'), cursor(d, 'sesiones'), cursor(d, 'pedidos', true), cursor(d, 'movimientos'),
  ]);

  // Todo se pide a la vez (una sola espera de red en vez de ocho seguidas) y luego se guarda en orden.
  const [sedes, perfiles, conf, prods, ventas, sesiones, pedidos, movs] = await Promise.all([
    sb.from('sedes').select('id,codigo,nombre').then((r) => revisar(r) as Sede[]),
    sb.from('perfiles').select('id,nombre,rol,sede_id,activo,email').then((r) => revisar(r) as PerfilNube[]),
    sb.from('config').select('clave,valor').in('clave', ['negocio', 'tasa', 'costos_fijos']).then((r) => revisar(r) as { clave: string; valor: unknown }[]),
    paginado(sb, 'productos', '*', 'actualizado_en', cP),
    paginado(sb, 'ventas', '*,venta_items(*),pagos(*)', 'actualizado_en', cV),
    paginado(sb, 'sesiones_caja', '*', 'actualizado_en', cS),
    paginado(sb, 'pedidos_mayor', '*', 'actualizado_en', cPe), // pocos: todos desde siempre, para no perder un apartado viejo
    paginado(sb, 'movimientos_inventario', '*', 'recibido_en', cM),
  ]);

  // Sedes, usuarios y datos del negocio (pocos registros: se bajan completos).
  await d.sedes.bulkPut(sedes);
  await d.usuarios.bulkPut(perfiles.map(perfilAUsuario));
  for (const c of conf) {
    if (c.clave === 'negocio') await setMeta(d, 'negocio', c.valor as Negocio);
    if (c.clave === 'tasa' && !pendientesIds.has('tasa')) await setMeta(d, 'tasa', c.valor as Tasa);
    if (c.clave === 'costos_fijos' && !pendientesIds.has('costos_fijos')) await setMeta(d, 'costos_fijos', c.valor);
  }
  if (prods.length) {
    await guardarProductosDeNube(d, prods.filter((r) => !pendientesIds.has(r.id as string)).map(productoDeNube), pendientesIds);
    await setMeta(d, 'cursor_productos', maxFecha(prods, 'actualizado_en', null));
  }
  const codigos = new Map((await d.productos.toArray()).map((p) => [p.id, p.codigo]));
  if (ventas.length) {
    await d.ventas.bulkPut(ventas.filter((r) => !pendientesIds.has(r.id as string)).map((r) => ventaDeNube(r, codigos)));
    await setMeta(d, 'cursor_ventas', maxFecha(ventas, 'actualizado_en', null));
  }
  if (sesiones.length) {
    await d.sesiones.bulkPut(sesiones.filter((r) => !pendientesIds.has(r.id as string)).map(sesionDeNube));
    await setMeta(d, 'cursor_sesiones', maxFecha(sesiones, 'actualizado_en', null));
  }
  if (pedidos.length) {
    await d.pedidos.bulkPut(pedidos.filter((r) => !pendientesIds.has(r.id as string)).map(pedidoDeNube));
    await setMeta(d, 'cursor_pedidos', maxFecha(pedidos, 'actualizado_en', null));
  }
  if (movs.length) {
    await d.movimientos.bulkPut(movs.map(movimientoDeNube));
    await setMeta(d, 'cursor_movimientos', maxFecha(movs, 'recibido_en', null));
  }

  // Stock oficial: solo si no quedan cambios locales sin subir (si no, se perderían), y solo
  // cuando algo movió el inventario (o cada 10 minutos por seguridad): es la consulta más pesada.
  const ultimoStock = await getMeta<number>(d, 'stock_bajado_en', 0);
  const toca = subio || movs.length > 0 || Date.now() - ultimoStock > 10 * 60_000;
  if (toca && (await d.outbox.count()) === 0) {
    const stock = [] as { sede_id: string; producto_id: string; stock: number }[];
    for (let i = 0; ; i += 1000) {
      const f = revisar(await sb.from('stock_actual').select('sede_id,producto_id,stock').order('producto_id').order('sede_id').range(i, i + 999)) as typeof stock;
      stock.push(...f);
      if (f.length < 1000) break;
    }
    await d.transaction('rw', d.stock, async () => {
      await d.stock.clear();
      await d.stock.bulkPut(stock.map((s) => ({ key: stockKey(s.sede_id, s.producto_id), sedeId: s.sede_id, productoId: s.producto_id, stock: Number(s.stock) })));
    });
    await setMeta(d, 'stock_bajado_en', Date.now());
  }
  void ctx;
}

/**
 * Guarda los productos que bajaron de la nube. Si en este equipo quedó un producto viejo con
 * el mismo código pero otro id (por ejemplo, después de limpiar la base en Supabase sin
 * reiniciar el equipo), se reemplaza por el de la nube en vez de trancar la sincronización.
 */
export async function guardarProductosDeNube(d: PosDB, prods: Producto[], pendientes: Set<string> = new Set()) {
  if (!prods.length) return;
  await d.transaction('rw', d.productos, async () => {
    const ids = new Set(prods.map((p) => p.id));
    const viejos = await d.productos.where('codigo').anyOf(prods.map((p) => p.codigo)).toArray();
    const sobran = viejos.filter((v) => !ids.has(v.id) && !pendientes.has(v.id)).map((v) => v.id);
    // Un producto creado en este equipo y aún sin subir conserva su código; el de la nube espera.
    const ocupados = new Set(viejos.filter((v) => !ids.has(v.id) && pendientes.has(v.id)).map((v) => v.codigo));
    if (sobran.length) await d.productos.bulkDelete(sobran);
    await d.productos.bulkPut(prods.filter((p) => !ocupados.has(p.codigo)));
  });
}

// ---------------------------------------------------------------- PROGRAMACIÓN
/**
 * Sincroniza al abrir, cada 15 s, al volver internet o a la ventana y poco después de cada
 * venta o cambio. Devuelve una función para detenerlo (al cerrar sesión).
 */
export function arrancarSync(d: PosDB, ctx: () => Contexto | null): () => void {
  let t: ReturnType<typeof setTimeout> | null = null;
  const correr = () => { const c = ctx(); if (c) void sincronizar(d, c); };
  const pronto = () => { if (t) clearTimeout(t); t = setTimeout(correr, 800); };
  correr();
  const iv = setInterval(correr, 15_000);
  const alVolver = () => { if (document.visibilityState === 'visible') correr(); };
  window.addEventListener('online', correr);
  document.addEventListener('visibilitychange', alVolver);
  window.addEventListener('pos-outbox', pronto);
  return () => {
    clearInterval(iv); if (t) clearTimeout(t);
    window.removeEventListener('online', correr);
    document.removeEventListener('visibilitychange', alVolver);
    window.removeEventListener('pos-outbox', pronto);
  };
}

/** Quita de la cola un cambio que la nube rechaza (queda guardado en "descartados"). */
export async function descartarCambio(d: PosDB, seq: number) {
  const item = await d.outbox.get(seq);
  if (!item) return;
  const desc = await getMeta<OutboxItem[]>(d, 'descartados', []);
  await setMeta(d, 'descartados', [...desc, { ...item, error: item.error ?? 'descartado' }].slice(-200));
  await d.outbox.delete(seq);
  await guardarEstado(d, { bloqueado: null, error: null });
}

/** Olvida los cursores para volver a bajar todo (si algo se ve desactualizado). */
export async function rebajarTodo(d: PosDB, ctx: Contexto) {
  for (const c of ['productos', 'ventas', 'sesiones', 'movimientos', 'pedidos']) await setMeta(d, `cursor_${c}`, null);
  await sincronizar(d, ctx);
}

/**
 * Borra TODOS los datos guardados en este equipo y vuelve a empezar desde la nube
 * (después de limpiar la base en Supabase, o si el equipo quedó con datos viejos).
 * La sesión de usuario se mantiene. No se permite si hay cambios sin subir.
 */
export async function reiniciarEquipo(d: PosDB) {
  const pendientes = await d.outbox.count();
  if (pendientes > 0) throw new Error(`Hay ${pendientes} cambios de este equipo sin subir a la nube. Sincroniza primero (necesita internet).`);
  // Libera su código de caja en la nube (si no tiene ventas); si falla, no importa.
  const disp = await getMeta<{ id: string } | null>(d, 'dispositivo', null);
  if (disp && navigator.onLine) { try { await nube().from('dispositivos').delete().eq('id', disp.id); } catch { /* sigue */ } }
  d.close();
  await d.delete();
  location.reload();
}
