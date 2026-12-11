// Análisis financiero del negocio: rentabilidad, punto de equilibrio e inventario.
// Funciones puras: reciben los datos ya leídos de la base local y no escriben nada.
import type { PosDB } from '../db/db';
import { getMeta, setMeta } from '../db/db';
import type { Movimiento, Producto, Venta } from '../db/types';
import { ErrorNegocio, exigir, type Contexto } from './contexto';
import { encolar } from '../sync/outbox';
import { diaLocal, round2, uuid } from './util';

export type Frecuencia = 'mensual' | 'quincenal' | 'semanal' | 'diario' | 'anual';
export const FRECUENCIAS: { id: Frecuencia; nombre: string; porMes: number }[] = [
  { id: 'mensual', nombre: 'Mensual', porMes: 1 },
  { id: 'quincenal', nombre: 'Quincenal', porMes: 2 },
  { id: 'semanal', nombre: 'Semanal', porMes: 52 / 12 },
  { id: 'diario', nombre: 'Diario', porMes: 365 / 12 },
  { id: 'anual', nombre: 'Anual', porMes: 1 / 12 },
];

export const CATEGORIAS = ['Local', 'Personal', 'Servicios', 'Bancos y comisiones', 'Impuestos y permisos', 'Transporte', 'Dueño', 'Otros'] as const;

export interface CostoFijo {
  id: string;
  nombre: string; // "Alquiler del local"
  categoria: string;
  monto: number;
  moneda: 'USD' | 'VES';
  frecuencia: Frecuencia;
}

export interface CostosNegocio {
  fijos: CostoFijo[];
  /** % de las ventas que se va en gastos variables (comisiones del punto, bolsas…). */
  pctVariable: number;
  actualizadoEn: string | null;
  actualizadoPor: string | null;
}

export const COSTOS_VACIOS: CostosNegocio = { fijos: [], pctVariable: 0, actualizadoEn: null, actualizadoPor: null };
export const DIAS_MES = 365 / 12;

export const leerCostos = (d: PosDB) => getMeta<CostosNegocio>(d, 'costos_fijos', COSTOS_VACIOS);

export function nuevoCosto(over: Partial<CostoFijo> = {}): CostoFijo {
  return { id: uuid(), nombre: '', categoria: 'Otros', monto: 0, moneda: 'USD', frecuencia: 'mensual', ...over };
}

/** Guarda los costos en este equipo y los deja listos para subir a la nube (funciona sin internet). */
export async function guardarCostos(d: PosDB, ctx: Contexto, c: Omit<CostosNegocio, 'actualizadoEn' | 'actualizadoPor'>): Promise<CostosNegocio> {
  exigir(ctx, 'ver_finanzas');
  const fijos = c.fijos.map((f) => ({ ...f, nombre: f.nombre.trim() })).filter((f) => f.nombre || f.monto);
  for (const f of fijos) {
    if (!f.nombre) throw new ErrorNegocio('Cada costo necesita un nombre');
    if (!(f.monto >= 0) || !Number.isFinite(f.monto)) throw new ErrorNegocio(`El monto de "${f.nombre}" no es válido`);
  }
  if (!(c.pctVariable >= 0 && c.pctVariable < 100)) throw new ErrorNegocio('El % de gastos variables debe estar entre 0 y 99');
  const valor: CostosNegocio = { fijos, pctVariable: c.pctVariable, actualizadoEn: new Date().toISOString(), actualizadoPor: ctx.usuario.nombre };
  await d.transaction('rw', [d.meta, d.outbox], async () => {
    await setMeta(d, 'costos_fijos', valor);
    await encolar(d, 'config', 'costos_fijos', { clave: 'costos_fijos', valor });
  });
  return valor;
}

/** Costo mensual en USD. Los costos en Bs se pasan con la tasa vigente (sin tasa, no se pueden sumar). */
export function mensualUsd(f: CostoFijo, tasa: number | null): number | null {
  const porMes = FRECUENCIAS.find((x) => x.id === f.frecuencia)?.porMes ?? 1;
  const usdMonto = f.moneda === 'USD' ? f.monto : tasa ? f.monto / tasa : null;
  return usdMonto === null ? null : round2(usdMonto * porMes);
}

// ------------------------------------------------------------------ PERÍODOS
export interface Periodo { desde: string; hasta: string; nombre: string }

const aFecha = (dia: string) => { const [y, m, d] = dia.split('-').map(Number); return new Date(y, m - 1, d); };
export const diasEntre = (desde: string, hasta: string) => Math.round((aFecha(hasta).getTime() - aFecha(desde).getTime()) / 864e5) + 1;
export const listaDias = (desde: string, hasta: string) => {
  const out: string[] = []; const a = aFecha(desde);
  for (let i = 0; i < diasEntre(desde, hasta); i++) out.push(diaLocal(new Date(a.getFullYear(), a.getMonth(), a.getDate() + i)));
  return out;
};

export function periodo(tipo: 'mes' | 'mes_anterior' | '30' | '7', hoy = diaLocal()): Periodo {
  const h = aFecha(hoy);
  if (tipo === 'mes') return { desde: diaLocal(new Date(h.getFullYear(), h.getMonth(), 1)), hasta: hoy, nombre: 'Este mes' };
  if (tipo === 'mes_anterior') {
    return { desde: diaLocal(new Date(h.getFullYear(), h.getMonth() - 1, 1)), hasta: diaLocal(new Date(h.getFullYear(), h.getMonth(), 0)), nombre: 'Mes anterior' };
  }
  const n = tipo === '30' ? 30 : 7;
  return { desde: diaLocal(new Date(h.getFullYear(), h.getMonth(), h.getDate() - n + 1)), hasta: hoy, nombre: `Últimos ${n} días` };
}

// ------------------------------------------------------------------ ANÁLISIS
export interface Analisis {
  dias: number;
  ventas: number; // cobrado neto (ya con descuentos)
  ventasTienda: number;
  ventasMayor: number;
  numVentas: number;
  ticketPromedio: number;
  costoVentas: number; // costo de la mercancía vendida
  utilidadBruta: number;
  margenBruto: number; // 0..1
  descuentos: number;
  anuladas: number;
  montoAnulado: number;
  gastosVariables: number;
  contribucion: number; // utilidad bruta − variables
  margenContribucion: number; // 0..1
  fijosMes: number; // costos fijos de un mes completo
  fijosPeriodo: number; // prorrateados a los días del período
  fijosSinTasa: number; // costos en Bs que no se pudieron convertir
  utilidadNeta: number;
  margenNeto: number;
  /** Ventas por mes y por día necesarias para no perder (null = con este margen nunca se cubre). */
  equilibrioMes: number | null;
  equilibrioDia: number | null;
  ventaDiaria: number;
  coberturaEquilibrio: number | null; // ventas / equilibrio del período (1 = justo)
  comprasMercancia: number; // entradas de mercancía a costo (salida de caja, no gasto)
  porDia: { dia: string; ventas: number; utilidad: number }[];
  porFamilia: { familia: string; ventas: number; costo: number; utilidad: number; margen: number; piezas: number }[];
  topUtilidad: { codigo: string; descripcion: string; piezas: number; ventas: number; utilidad: number; margen: number }[];
  bajoCosto: { codigo: string; descripcion: string; piezas: number; precio: number; costo: number }[];
}

export function analizar(
  ventas: Venta[], per: Periodo, costos: CostosNegocio, tasa: number | null,
  movimientos: Movimiento[] = [], familias: Map<string, string | null> = new Map(),
): Analisis {
  const enPeriodo = ventas.filter((v) => v.dia >= per.desde && v.dia <= per.hasta);
  const ok = enPeriodo.filter((v) => v.estado === 'completada');
  const anul = enPeriodo.filter((v) => v.estado === 'anulada');
  const dias = diasEntre(per.desde, per.hasta);
  const suma = (xs: number[]) => round2(xs.reduce((a, b) => a + b, 0));

  const total = suma(ok.map((v) => v.total));
  const costoVentas = suma(ok.map((v) => v.costoTotal));
  const utilidadBruta = round2(total - costoVentas);
  const pctVar = Math.max(0, costos.pctVariable) / 100;
  const gastosVariables = round2(total * pctVar);
  const contribucion = round2(utilidadBruta - gastosVariables);
  const margenContribucion = total > 0 ? contribucion / total : 0;

  let fijosMes = 0, fijosSinTasa = 0;
  for (const f of costos.fijos) {
    const m = mensualUsd(f, tasa);
    if (m === null) fijosSinTasa++; else fijosMes += m;
  }
  fijosMes = round2(fijosMes);
  const fijosPeriodo = round2((fijosMes / DIAS_MES) * dias);
  const utilidadNeta = round2(contribucion - fijosPeriodo);

  const equilibrioMes = margenContribucion > 0 ? round2(fijosMes / margenContribucion) : fijosMes === 0 ? 0 : null;
  const equilibrioDia = equilibrioMes === null ? null : round2(equilibrioMes / DIAS_MES);
  const ventaDiaria = round2(total / dias);
  const coberturaEquilibrio = equilibrioDia ? ventaDiaria / equilibrioDia : null;

  const porDia = listaDias(per.desde, per.hasta).map((dia) => {
    const vs = ok.filter((v) => v.dia === dia);
    return { dia, ventas: suma(vs.map((v) => v.total)), utilidad: suma(vs.map((v) => v.total - v.costoTotal)) };
  });

  // Por familia y por producto, desde las líneas. El descuento en divisa se reparte
  // entre las líneas de la venta en proporción a su total, para no inflar la utilidad.
  const fam = new Map<string, { familia: string; ventas: number; costo: number; piezas: number }>();
  const prod = new Map<string, { codigo: string; descripcion: string; piezas: number; ventas: number; costo: number; precioMin: number; costoU: number }>();
  for (const v of ok) {
    const bruto = v.items.reduce((a, i) => a + i.total, 0);
    const factor = bruto > 0 ? v.total / bruto : 1;
    for (const i of v.items) {
      const neto = i.total * factor, costo = i.costoUnitario * i.cantidad;
      const famNombre = familias.get(i.productoId) || 'SIN FAMILIA';
      const f = fam.get(famNombre) ?? { familia: famNombre, ventas: 0, costo: 0, piezas: 0 };
      f.ventas += neto; f.costo += costo; f.piezas += i.cantidad; fam.set(famNombre, f);
      const p = prod.get(i.productoId) ?? { codigo: i.codigo, descripcion: i.descripcion, piezas: 0, ventas: 0, costo: 0, precioMin: Infinity, costoU: i.costoUnitario };
      p.piezas += i.cantidad; p.ventas += neto; p.costo += costo;
      p.precioMin = Math.min(p.precioMin, i.precioUnitario * factor); p.costoU = i.costoUnitario;
      prod.set(i.productoId, p);
    }
  }
  const porFamilia = [...fam.values()].map((f) => ({
    familia: f.familia, piezas: f.piezas, ventas: round2(f.ventas), costo: round2(f.costo),
    utilidad: round2(f.ventas - f.costo), margen: f.ventas > 0 ? (f.ventas - f.costo) / f.ventas : 0,
  })).sort((a, b) => b.utilidad - a.utilidad);
  const productosV = [...prod.values()];
  const topUtilidad = productosV.map((p) => ({
    codigo: p.codigo, descripcion: p.descripcion, piezas: p.piezas, ventas: round2(p.ventas),
    utilidad: round2(p.ventas - p.costo), margen: p.ventas > 0 ? (p.ventas - p.costo) / p.ventas : 0,
  })).sort((a, b) => b.utilidad - a.utilidad).slice(0, 10);
  const bajoCosto = productosV.filter((p) => p.costoU > 0 && p.precioMin < p.costoU - 0.005)
    .map((p) => ({ codigo: p.codigo, descripcion: p.descripcion, piezas: p.piezas, precio: round2(p.precioMin), costo: p.costoU }))
    .sort((a, b) => (a.precio - a.costo) - (b.precio - b.costo));

  const comprasMercancia = suma(movimientos
    .filter((m) => m.tipo === 'compra' && m.cantidad > 0 && diaLocal(new Date(m.creadoEn)) >= per.desde && diaLocal(new Date(m.creadoEn)) <= per.hasta)
    .map((m) => m.cantidad * (m.costoUnitario ?? 0)));

  return {
    dias, ventas: total,
    ventasTienda: suma(ok.filter((v) => (v.canal ?? 'tienda') === 'tienda').map((v) => v.total)),
    ventasMayor: suma(ok.filter((v) => v.canal === 'mayor').map((v) => v.total)),
    numVentas: ok.length, ticketPromedio: ok.length ? round2(total / ok.length) : 0,
    costoVentas, utilidadBruta, margenBruto: total > 0 ? utilidadBruta / total : 0,
    descuentos: suma(ok.map((v) => v.descuento ?? 0)), anuladas: anul.length, montoAnulado: suma(anul.map((v) => v.total)),
    gastosVariables, contribucion, margenContribucion,
    fijosMes, fijosPeriodo, fijosSinTasa, utilidadNeta, margenNeto: total > 0 ? utilidadNeta / total : 0,
    equilibrioMes, equilibrioDia, ventaDiaria, coberturaEquilibrio,
    comprasMercancia, porDia, porFamilia, topUtilidad, bajoCosto,
  };
}

// ------------------------------------------------------------------ INVENTARIO
export interface AnalisisInventario {
  piezas: number;
  productosConStock: number;
  valorCosto: number; // capital invertido en mercancía
  valorVenta: number; // si se vendiera todo a precio detal
  utilidadPotencial: number;
  sinCosto: number; // productos con stock pero costo 0 (el valor queda corto)
  sinPrecio: number; // con stock pero sin precio detal
  negativos: number;
  bajoMinimo: number;
  diasInventario: number | null; // cuántos días dura la mercancía al ritmo de venta
  sinMovimiento: { codigo: string; descripcion: string; stock: number; valor: number }[]; // con stock y sin ventas en el período
  valorSinMovimiento: number;
  porFamilia: { familia: string; piezas: number; valorCosto: number }[];
}

export function analizarInventario(
  productos: Producto[], stock: Map<string, number>, ventasPeriodo: Venta[], costoVentas: number, dias: number,
): AnalisisInventario {
  const vendidos = new Set<string>();
  for (const v of ventasPeriodo) if (v.estado === 'completada') for (const i of v.items) vendidos.add(i.productoId);
  let piezas = 0, productosConStock = 0, valorCosto = 0, valorVenta = 0, sinCosto = 0, sinPrecio = 0, negativos = 0, bajoMinimo = 0;
  const sinMov: AnalisisInventario['sinMovimiento'] = [];
  const fam = new Map<string, { familia: string; piezas: number; valorCosto: number }>();
  for (const p of productos) {
    const st = stock.get(p.id) ?? 0;
    if (st < 0) negativos++;
    if (p.activo && p.stockMinimo > 0 && st <= p.stockMinimo) bajoMinimo++;
    if (st <= 0) continue;
    productosConStock++; piezas += st;
    const vc = st * (p.costo || 0);
    valorCosto += vc;
    if (p.precioDetal !== null) valorVenta += st * p.precioDetal; else sinPrecio++;
    if (!(p.costo > 0)) sinCosto++;
    const f = fam.get(p.familia ?? 'SIN FAMILIA') ?? { familia: p.familia ?? 'SIN FAMILIA', piezas: 0, valorCosto: 0 };
    f.piezas += st; f.valorCosto += vc; fam.set(f.familia, f);
    if (!vendidos.has(p.id)) sinMov.push({ codigo: p.codigo, descripcion: p.descripcion, stock: st, valor: round2(vc) });
  }
  sinMov.sort((a, b) => b.valor - a.valor);
  const costoDia = costoVentas / Math.max(1, dias);
  return {
    piezas, productosConStock, valorCosto: round2(valorCosto), valorVenta: round2(valorVenta),
    utilidadPotencial: round2(valorVenta - valorCosto), sinCosto, sinPrecio, negativos, bajoMinimo,
    diasInventario: costoDia > 0 ? Math.round(valorCosto / costoDia) : null,
    sinMovimiento: sinMov.slice(0, 15), valorSinMovimiento: round2(sinMov.reduce((a, x) => a + x.valor, 0)),
    porFamilia: [...fam.values()].map((f) => ({ ...f, valorCosto: round2(f.valorCosto) })).sort((a, b) => b.valorCosto - a.valorCosto),
  };
}

// ------------------------------------------------------------------ VEREDICTO
export type Estado = 'gana' | 'pierde' | 'justo' | 'sin_costos' | 'sin_ventas';

export function veredicto(a: Analisis, hayCostos: boolean): { estado: Estado; titulo: string; detalle: string } {
  const $ = (n: number) => `$${n.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (a.numVentas === 0) return { estado: 'sin_ventas', titulo: 'Sin ventas en este período', detalle: 'Elige otro período o espera a que el equipo termine de sincronizar.' };
  if (!hayCostos) {
    return { estado: 'sin_costos', titulo: `Utilidad bruta ${$(a.utilidadBruta)}`,
      detalle: 'Todavía no hay costos fijos cargados: sin ellos no se puede saber si el negocio gana o pierde. Cárgalos abajo, en "Costos fijos del negocio".' };
  }
  const tolerancia = Math.max(1, a.fijosPeriodo * 0.03);
  if (Math.abs(a.utilidadNeta) <= tolerancia) {
    return { estado: 'justo', titulo: 'Está en el punto de equilibrio', detalle: `Las ventas apenas cubren la mercancía y los costos fijos del período (${$(a.fijosPeriodo)}). No gana ni pierde.` };
  }
  if (a.utilidadNeta > 0) {
    return { estado: 'gana', titulo: `Es rentable: ganó ${$(a.utilidadNeta)}`,
      detalle: `Después de pagar la mercancía vendida (${$(a.costoVentas)}) y los costos fijos del período (${$(a.fijosPeriodo)}), queda ${(a.margenNeto * 100).toFixed(1)}% de lo vendido.` };
  }
  const falta = a.equilibrioDia === null ? null : round2(a.equilibrioDia - a.ventaDiaria);
  return { estado: 'pierde', titulo: `No cubre los costos: perdió ${$(-a.utilidadNeta)}`,
    detalle: falta === null
      ? 'Con el margen actual el negocio no puede cubrir los costos fijos: hay que subir precios o bajar costos.'
      : `Vende ${$(a.ventaDiaria)} al día y necesita ${$(a.equilibrioDia!)} para no perder: le faltan ${$(falta)} diarios, o bajar costos fijos.` };
}
