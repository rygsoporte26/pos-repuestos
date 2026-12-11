import { useEffect, useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '../../db/db';
import { bs, diaLocal, num2, parseNum, round2, usd } from '../../domain/util';
import {
  analizar, analizarInventario, CATEGORIAS, COSTOS_VACIOS, DIAS_MES, FRECUENCIAS, guardarCostos, leerCostos,
  mensualUsd, nuevoCosto, periodo, veredicto, type CostoFijo, type CostosNegocio, type Periodo,
} from '../../domain/finanzas';
import { Campo, useAccion, useApp } from '../components/ui';
import { useProductos, useTasa } from '../hooks';

type TipoPer = 'mes' | 'mes_anterior' | '30' | '7' | 'otro';
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const corto = (dia: string) => { const [, m, d] = dia.split('-'); return `${d}/${m}`; };

const SUGERIDOS: Partial<CostoFijo>[] = [
  { nombre: 'Alquiler del local', categoria: 'Local' },
  { nombre: 'Sueldos de vendedores', categoria: 'Personal' },
  { nombre: 'Electricidad', categoria: 'Servicios', moneda: 'VES' },
  { nombre: 'Internet y teléfono', categoria: 'Servicios' },
  { nombre: 'Agua, aseo y condominio', categoria: 'Servicios', moneda: 'VES' },
  { nombre: 'Mantenimiento del punto de venta', categoria: 'Bancos y comisiones', moneda: 'VES' },
  { nombre: 'Impuestos municipales y permisos', categoria: 'Impuestos y permisos', moneda: 'VES' },
  { nombre: 'Contador', categoria: 'Otros' },
  { nombre: 'Fletes y transporte', categoria: 'Transporte' },
  { nombre: 'Sueldo del dueño', categoria: 'Dueño' },
];

export function Finanzas() {
  const tasa = useTasa();
  const tasaValor = tasa?.valor ?? null;
  const [tipo, setTipo] = useState<TipoPer>('mes');
  const [otro, setOtro] = useState<Periodo>(() => ({ ...periodo('30'), nombre: 'Personalizado' }));
  const per: Periodo = tipo === 'otro' ? otro : periodo(tipo);
  const sedes = useLiveQuery(() => db.sedes.toArray(), []) ?? [];
  const [sedeSel, setSedeSel] = useState<string>('todas');

  const ventasTodas = useLiveQuery(() => db.ventas.where('dia').between(per.desde, per.hasta, true, true).toArray(), [per.desde, per.hasta]) ?? [];
  const ventas = sedeSel === 'todas' ? ventasTodas : ventasTodas.filter((v) => v.sedeId === sedeSel);
  const primerDia = useLiveQuery(async () => (await db.ventas.orderBy('dia').first())?.dia ?? null, []);
  const movs = useLiveQuery(() => db.movimientos.where('creadoEn').aboveOrEqual(new Date(Date.parse(per.desde) - 864e5).toISOString()).filter((m) => m.tipo === 'compra').toArray(), [per.desde]) ?? [];
  const filasStock = useLiveQuery(() => db.stock.toArray(), []) ?? [];
  const costos = useLiveQuery(() => leerCostos(db), []) ?? COSTOS_VACIOS;
  const productos = useProductos();

  const stock = useMemo(() => {
    const m = new Map<string, number>();
    for (const s of filasStock) if (sedeSel === 'todas' || s.sedeId === sedeSel) m.set(s.productoId, (m.get(s.productoId) ?? 0) + s.stock);
    return m;
  }, [filasStock, sedeSel]);
  const familias = useMemo(() => new Map(productos.map((p) => [p.id, p.familia])), [productos]);
  const movsSede = sedeSel === 'todas' ? movs : movs.filter((m) => m.sedeId === sedeSel);

  const a = useMemo(() => analizar(ventas, per, costos, tasaValor, movsSede, familias), [ventas, per.desde, per.hasta, costos, tasaValor, movsSede, familias]); // eslint-disable-line react-hooks/exhaustive-deps
  const inv = useMemo(() => analizarInventario(productos, stock, ventas, a.costoVentas, a.dias), [productos, stock, ventas, a.costoVentas, a.dias]);
  const ver = veredicto(a, costos.fijos.length > 0);
  const esMes = tipo === 'mes';
  const diasMes = (() => { const [y, m] = per.hasta.split('-').map(Number); return new Date(y, m, 0).getDate(); })();
  const proyeccionVentas = round2(a.ventaDiaria * diasMes);
  const proyeccionNeta = round2(proyeccionVentas * a.margenContribucion - a.fijosMes);
  const historiaCorta = primerDia && per.desde < primerDia;

  const claseVer = ver.estado === 'gana' ? 'good' : ver.estado === 'pierde' ? 'bad' : ver.estado === 'justo' ? 'warn' : 'info';
  const icono = ver.estado === 'gana' ? '▲' : ver.estado === 'pierde' ? '▼' : ver.estado === 'justo' ? '■' : 'ⓘ';

  return (
    <>
      <div className="row" style={{ alignItems: 'flex-end', flexWrap: 'wrap' }}>
        <h1>Finanzas</h1>
        <span className="spacer" />
        <Campo label="Período">
          <select id="fin-periodo" className="input" value={tipo} onChange={(e) => setTipo(e.target.value as TipoPer)}>
            <option value="mes">Este mes</option>
            <option value="mes_anterior">Mes anterior</option>
            <option value="30">Últimos 30 días</option>
            <option value="7">Últimos 7 días</option>
            <option value="otro">Elegir fechas</option>
          </select>
        </Campo>
        {tipo === 'otro' && (
          <>
            <Campo label="Desde"><input id="fin-desde" type="date" className="input" value={otro.desde} max={otro.hasta} onChange={(e) => e.target.value && setOtro({ ...otro, desde: e.target.value })} /></Campo>
            <Campo label="Hasta"><input id="fin-hasta" type="date" className="input" value={otro.hasta} min={otro.desde} max={diaLocal()} onChange={(e) => e.target.value && setOtro({ ...otro, hasta: e.target.value })} /></Campo>
          </>
        )}
        {sedes.length > 1 && (
          <Campo label="Sede">
            <select id="fin-sede" className="input" value={sedeSel} onChange={(e) => setSedeSel(e.target.value)}>
              <option value="todas">Todas</option>
              {sedes.map((s) => <option key={s.id} value={s.id}>{s.codigo} · {s.nombre}</option>)}
            </select>
          </Campo>
        )}
      </div>
      <div className="muted small">{corto(per.desde)} al {corto(per.hasta)} · {a.dias} {a.dias === 1 ? 'día' : 'días'} · montos en dólares{tasaValor ? ` · tasa ${num2(tasaValor)}` : ''}</div>
      {historiaCorta && <div className="alert warn">Este equipo tiene ventas guardadas desde el {corto(primerDia!)}: los días anteriores del período no se cuentan.</div>}

      <div className={`alert ${claseVer} veredicto`}>
        <strong><span aria-hidden="true">{icono}</span> {ver.titulo}</strong>
        <span>{ver.detalle}</span>
      </div>

      <div className="kpis">
        <Kpi label="Ventas" v={usd(a.ventas)} s={`${a.numVentas} ${a.numVentas === 1 ? 'venta' : 'ventas'} · ${usd(a.ventaDiaria)} al día`} />
        <Kpi label="Utilidad bruta" v={usd(a.utilidadBruta)} s={`margen ${pct(a.margenBruto)} sobre lo vendido`} />
        <Kpi label="Costos fijos del período" v={usd(a.fijosPeriodo)} s={`${usd(a.fijosMes)} al mes`} />
        <Kpi label="Utilidad neta" v={usd(a.utilidadNeta)} s={a.ventas > 0 ? `${pct(a.margenNeto)} de lo vendido` : 'después de costos'} tono={a.utilidadNeta < 0 ? 'bad' : a.utilidadNeta > 0 ? 'good' : undefined} />
        <Kpi label="Punto de equilibrio" v={a.equilibrioDia === null ? 'No alcanza' : `${usd(a.equilibrioDia)}/día`}
          s={a.equilibrioMes === null ? 'el margen no cubre los costos' : `${usd(a.equilibrioMes)} al mes${a.coberturaEquilibrio !== null ? ` · vas al ${Math.round(a.coberturaEquilibrio * 100)}%` : ''}`} />
        {esMes && <Kpi label="Proyección del mes" v={usd(proyeccionVentas)} s={`a este ritmo: ${proyeccionNeta >= 0 ? 'gana' : 'pierde'} ${usd(Math.abs(proyeccionNeta))}`} tono={proyeccionNeta < 0 ? 'bad' : undefined} />}
      </div>

      <div className="grid-vender">
        <section className="panel">
          <h2>Estado de resultados</h2>
          <table className="er">
            <tbody>
              <Fila t="Ventas cobradas" v={a.ventas} nota={`tienda ${usd(a.ventasTienda)} · mayor ${usd(a.ventasMayor)}`} />
              <Fila t="− Costo de la mercancía vendida" v={-a.costoVentas} />
              <Fila t="= Utilidad bruta" v={a.utilidadBruta} fuerte nota={pct(a.margenBruto)} />
              {costos.pctVariable > 0 && <Fila t={`− Gastos variables (${num2(costos.pctVariable)}% de ventas)`} v={-a.gastosVariables} />}
              <Fila t="− Costos fijos (prorrateados)" v={-a.fijosPeriodo} nota={`${usd(a.fijosMes)}/mes × ${a.dias} días`} />
              <Fila t="= Utilidad neta" v={a.utilidadNeta} fuerte tono={a.utilidadNeta < 0 ? 'bad' : 'good'} nota={a.ventas > 0 ? pct(a.margenNeto) : ''} />
            </tbody>
          </table>
          <div className="muted small">
            Descuentos por pago en divisa: {usd(a.descuentos)} (ya restados de las ventas) · Anuladas: {a.anuladas} ({usd(a.montoAnulado)}) · Ticket promedio: {usd(a.ticketPromedio)}
          </div>
          <div className="muted small">
            Compras de mercancía en el período: <strong>{usd(a.comprasMercancia)}</strong>. No es gasto: pasa a ser inventario, pero sí sale de la caja.
          </div>
          {a.fijosSinTasa > 0 && <div className="alert warn">{a.fijosSinTasa} costos en Bs no se sumaron porque no hay tasa BCV cargada.</div>}
        </section>

        <section className="panel">
          <h2>Ventas por día y punto de equilibrio</h2>
          <GraficoDias dias={a.porDia} equilibrio={a.equilibrioDia} />
        </section>
      </div>

      <h2 style={{ marginTop: 8 }}>Inventario</h2>
      <div className="kpis">
        <Kpi label="Inventario a costo" v={usd(inv.valorCosto)} s={`${num2(inv.piezas).replace(/,00$/, '')} piezas · ${inv.productosConStock} productos`} />
        <Kpi label="Valor a precio de venta" v={usd(inv.valorVenta)} s={`utilidad potencial ${usd(inv.utilidadPotencial)}`} />
        <Kpi label="Días de inventario" v={inv.diasInventario === null ? '—' : `${inv.diasInventario}`} s="cuánto dura la mercancía al ritmo de venta" />
        <Kpi label="Capital sin rotar" v={usd(inv.valorSinMovimiento)} s={`con stock y sin ventas en el período (${inv.valorCosto > 0 ? pct(inv.valorSinMovimiento / inv.valorCosto) : '0%'})`} tono={inv.valorCosto > 0 && inv.valorSinMovimiento / inv.valorCosto > 0.5 ? 'warn' : undefined} />
      </div>
      {(inv.sinCosto > 0 || inv.negativos > 0 || inv.sinPrecio > 0) && (
        <div className="alert warn">
          {[inv.sinCosto > 0 && `${inv.sinCosto} productos con stock no tienen costo (el valor del inventario y la utilidad quedan altos)`,
            inv.sinPrecio > 0 && `${inv.sinPrecio} con stock no tienen precio de venta`,
            inv.negativos > 0 && `${inv.negativos} con stock negativo`].filter(Boolean).join(' · ')}.
        </div>
      )}

      <div className="grid-vender">
        <section className="panel">
          <h2>Rentabilidad por familia</h2>
          {a.porFamilia.length === 0 ? <div className="muted">Sin ventas en el período.</div> : (
            <div className="table-wrap"><table>
              <thead><tr><th className="desc">Familia</th><th className="num">Piezas</th><th className="num">Ventas</th><th className="num">Utilidad</th><th className="num">Margen</th><th>Aporte</th></tr></thead>
              <tbody>{a.porFamilia.map((f) => (
                <tr key={f.familia}>
                  <td className="desc">{f.familia}</td><td className="num">{f.piezas}</td><td className="num">{usd(f.ventas)}</td>
                  <td className={`num${f.utilidad < 0 ? ' stock-neg' : ''}`}>{usd(f.utilidad)}</td><td className="num">{pct(f.margen)}</td>
                  <td style={{ minWidth: 80 }}><MiniBarra v={f.utilidad} max={Math.max(...a.porFamilia.map((x) => x.utilidad), 1)} /></td>
                </tr>))}
              </tbody>
            </table></div>
          )}
          <h2>Productos que más ganancia dejan</h2>
          {a.topUtilidad.length === 0 ? <div className="muted">Sin ventas en el período.</div> : (
            <div className="table-wrap"><table>
              <thead><tr><th>Código</th><th className="desc">Producto</th><th className="num">Piezas</th><th className="num">Utilidad</th><th className="num">Margen</th></tr></thead>
              <tbody>{a.topUtilidad.map((t) => <tr key={t.codigo}><td className="mono">{t.codigo}</td><td className="desc">{t.descripcion}</td><td className="num">{t.piezas}</td><td className="num">{usd(t.utilidad)}</td><td className="num">{pct(t.margen)}</td></tr>)}</tbody>
            </table></div>
          )}
          {a.bajoCosto.length > 0 && (
            <>
              <h2>Vendidos por debajo del costo</h2>
              <div className="table-wrap"><table>
                <thead><tr><th>Código</th><th className="desc">Producto</th><th className="num">Piezas</th><th className="num">Precio</th><th className="num">Costo</th></tr></thead>
                <tbody>{a.bajoCosto.map((t) => <tr key={t.codigo}><td className="mono">{t.codigo}</td><td className="desc">{t.descripcion}</td><td className="num">{t.piezas}</td><td className="num stock-neg">{usd(t.precio)}</td><td className="num">{usd(t.costo)}</td></tr>)}</tbody>
              </table></div>
            </>
          )}
        </section>
        <section className="panel">
          <h2>Dónde está el dinero del inventario</h2>
          {inv.porFamilia.length === 0 ? <div className="muted">Sin stock cargado.</div> : (
            <div className="table-wrap"><table>
              <thead><tr><th className="desc">Familia</th><th className="num">Piezas</th><th className="num">A costo</th><th>%</th></tr></thead>
              <tbody>{inv.porFamilia.slice(0, 12).map((f) => (
                <tr key={f.familia}><td className="desc">{f.familia}</td><td className="num">{f.piezas}</td><td className="num">{usd(f.valorCosto)}</td>
                  <td style={{ minWidth: 80 }}><MiniBarra v={f.valorCosto} max={inv.porFamilia[0].valorCosto || 1} /></td></tr>))}
              </tbody>
            </table></div>
          )}
          <h2>Mercancía parada (más capital, sin ventas en el período)</h2>
          {inv.sinMovimiento.length === 0 ? <div className="muted">Todo lo que tiene stock se vendió al menos una vez en el período.</div> : (
            <div className="table-wrap"><table>
              <thead><tr><th>Código</th><th className="desc">Producto</th><th className="num">Stock</th><th className="num">A costo</th></tr></thead>
              <tbody>{inv.sinMovimiento.map((t) => <tr key={t.codigo}><td className="mono">{t.codigo}</td><td className="desc">{t.descripcion}</td><td className="num">{t.stock}</td><td className="num">{usd(t.valor)}</td></tr>)}</tbody>
            </table></div>
          )}
        </section>
      </div>

      <EditorCostos costos={costos} tasa={tasaValor} />
    </>
  );
}

function Kpi({ label, v, s, tono }: { label: string; v: string; s: string; tono?: 'good' | 'bad' | 'warn' }) {
  return (
    <div className="kpi">
      <span className="label">{label}</span>
      <span className="v" style={{ color: tono ? `var(--${tono})` : undefined }}>{v}</span>
      <span className="s">{s}</span>
    </div>
  );
}

function Fila({ t, v, nota, fuerte, tono }: { t: string; v: number; nota?: string; fuerte?: boolean; tono?: 'good' | 'bad' }) {
  return (
    <tr className={fuerte ? 'fuerte' : undefined}>
      <td>{t}{nota ? <div className="muted small">{nota}</div> : null}</td>
      <td className="num" style={{ color: tono ? `var(--${tono})` : undefined }}>{usd(round2(v))}</td>
    </tr>
  );
}

function MiniBarra({ v, max }: { v: number; max: number }) {
  return <div className="bar-track"><div className="bar" style={{ width: `${Math.max(0, Math.min(1, v / max)) * 100}%`, height: 8 }} /></div>;
}

/** Barras verticales por día con la línea del punto de equilibrio diario. */
function GraficoDias({ dias, equilibrio }: { dias: { dia: string; ventas: number; utilidad: number }[]; equilibrio: number | null }) {
  const [sel, setSel] = useState<number | null>(null);
  const max = Math.max(1, ...dias.map((d) => d.ventas), equilibrio ?? 0) * 1.08;
  const encima = dias.filter((d) => equilibrio !== null && equilibrio > 0 && d.ventas >= equilibrio).length;
  const d = sel !== null ? dias[sel] : null;
  const cadaCuanto = Math.ceil(dias.length / 10);
  return (
    <div className="graf">
      <div className="graf-info small">
        {d ? <><strong>{corto(d.dia)}</strong> · vendido {usd(d.ventas)} · utilidad bruta {usd(d.utilidad)}</>
          : equilibrio ? <>Línea: {usd(equilibrio)} al día para no perder · {encima} de {dias.length} días por encima</>
            : <>Pasa el cursor sobre un día para ver el detalle</>}
      </div>
      <div className="graf-area" onMouseLeave={() => setSel(null)} role="img"
        aria-label={`Ventas diarias${equilibrio ? `; punto de equilibrio ${usd(equilibrio)} por día` : ''}`}>
        {equilibrio !== null && equilibrio > 0 && (
          <div className="graf-eq" style={{ bottom: `${(equilibrio / max) * 100}%` }}><span>equilibrio</span></div>
        )}
        {dias.map((x, i) => (
          <div key={x.dia} className={`graf-col${sel === i ? ' sel' : ''}`} onMouseEnter={() => setSel(i)} onClick={() => setSel(i)}
            title={`${corto(x.dia)}: ${usd(x.ventas)}`}>
            <div className="graf-bar" style={{ height: `${(x.ventas / max) * 100}%` }} />
          </div>
        ))}
      </div>
      <div className="graf-ejes small muted">
        {dias.map((x, i) => <span key={x.dia}>{i % cadaCuanto === 0 ? corto(x.dia) : ''}</span>)}
      </div>
    </div>
  );
}

function EditorCostos({ costos, tasa }: { costos: CostosNegocio; tasa: number | null }) {
  const { ctx } = useApp();
  const accion = useAccion();
  const [filas, setFilas] = useState<CostoFijo[]>(costos.fijos);
  const [pctVar, setPctVar] = useState(String(costos.pctVariable || ''));
  const [sucio, setSucio] = useState(false);
  const [rev, setRev] = useState(0);
  // Si llegan costos nuevos de la nube y aquí no se está editando, se muestran.
  useEffect(() => { if (!sucio) { setFilas(costos.fijos); setPctVar(String(costos.pctVariable || '')); } }, [costos, sucio]);

  const cambiar = (id: string, c: Partial<CostoFijo>) => { setFilas((fs) => fs.map((f) => (f.id === id ? { ...f, ...c } : f))); setSucio(true); };
  const totalMes = round2(filas.reduce((s, f) => s + (mensualUsd(f, tasa) ?? 0), 0));
  const porCategoria = useMemo(() => {
    const m = new Map<string, number>();
    for (const f of filas) m.set(f.categoria, round2((m.get(f.categoria) ?? 0) + (mensualUsd(f, tasa) ?? 0)));
    return [...m.entries()].filter(([, v]) => v > 0).sort((x, y) => y[1] - x[1]);
  }, [filas, tasa]);

  return (
    <section className="panel" style={{ marginTop: 16 }}>
      <div className="row">
        <h2 style={{ margin: 0 }}>Costos fijos del negocio</h2>
        <span className="spacer" />
        <span className="muted small">{costos.actualizadoEn ? `Guardado por ${costos.actualizadoPor} el ${new Date(costos.actualizadoEn).toLocaleDateString('es-VE')}` : 'Sin guardar todavía'}</span>
      </div>
      <div className="muted small">Lo que se paga aunque no se venda nada. Escribe cada uno en su moneda y cada cuánto se paga: el sistema lo pasa a dólares al mes (los Bs con la tasa del día). La mercancía NO va aquí: su costo ya sale de cada venta.</div>
      <div className="table-wrap"><table className="costos">
        <thead><tr><th className="desc">Concepto</th><th>Categoría</th><th className="num">Monto</th><th>Moneda</th><th>Frecuencia</th><th className="num">$ al mes</th><th /></tr></thead>
        <tbody>
          {filas.map((f) => {
            const m = mensualUsd(f, tasa);
            return (
              <tr key={`${f.id}-${rev}`}>
                <td className="desc"><input aria-label="Concepto" className="input" value={f.nombre} placeholder="Ej. Alquiler" onChange={(e) => cambiar(f.id, { nombre: e.target.value })} /></td>
                <td><select aria-label="Categoría" className="input" value={f.categoria} onChange={(e) => cambiar(f.id, { categoria: e.target.value })}>{CATEGORIAS.map((c) => <option key={c}>{c}</option>)}</select></td>
                <td className="num"><input aria-label="Monto" className="input num" inputMode="decimal" style={{ width: 110 }} defaultValue={f.monto ? num2(f.monto) : ''}
                  onChange={(e) => cambiar(f.id, { monto: parseNum(e.target.value) ?? 0 })} /></td>
                <td><select aria-label="Moneda" className="input" value={f.moneda} onChange={(e) => cambiar(f.id, { moneda: e.target.value as CostoFijo['moneda'] })}><option value="USD">$</option><option value="VES">Bs</option></select></td>
                <td><select aria-label="Frecuencia" className="input" value={f.frecuencia} onChange={(e) => cambiar(f.id, { frecuencia: e.target.value as CostoFijo['frecuencia'] })}>{FRECUENCIAS.map((x) => <option key={x.id} value={x.id}>{x.nombre}</option>)}</select></td>
                <td className="num" title={f.moneda === 'VES' ? `${bs(f.monto)}` : undefined}>{m === null ? 'sin tasa' : usd(m)}</td>
                <td><button className="btn ghost" aria-label={`Quitar ${f.nombre}`} onClick={() => { setFilas((fs) => fs.filter((x) => x.id !== f.id)); setSucio(true); }}>Quitar</button></td>
              </tr>
            );
          })}
          {filas.length === 0 && <tr><td colSpan={7} className="muted">Todavía no hay costos. Agrega uno o usa la lista sugerida.</td></tr>}
        </tbody>
        <tfoot><tr><td colSpan={5}><strong>Total costos fijos al mes</strong> <span className="muted small">({usd(round2(totalMes / DIAS_MES))} al día)</span></td><td className="num"><strong>{usd(totalMes)}</strong></td><td /></tr></tfoot>
      </table></div>
      {porCategoria.length > 1 && <div className="muted small">{porCategoria.map(([c, v]) => `${c} ${usd(v)} (${Math.round((v / (totalMes || 1)) * 100)}%)`).join(' · ')}</div>}
      <div className="row" style={{ flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <button className="btn" onClick={() => { setFilas((fs) => [...fs, nuevoCosto()]); setSucio(true); }}>+ Agregar costo</button>
        {filas.length === 0 && <button className="btn" onClick={() => { setFilas(SUGERIDOS.map((s) => nuevoCosto(s))); setSucio(true); }}>Usar lista sugerida</button>}
        <Campo label="Gastos variables (% de cada venta)">
          <input id="fin-pctvar" className="input num" inputMode="decimal" style={{ width: 90 }} placeholder="0" value={pctVar} onChange={(e) => { setPctVar(e.target.value); setSucio(true); }} />
        </Campo>
        <span className="muted small" style={{ maxWidth: 320 }}>Comisiones del punto o del banco, bolsas, etc. Si no sabes, déjalo en 0.</span>
        <span className="spacer" />
        {sucio && <button className="btn" onClick={() => { setSucio(false); setFilas(costos.fijos); setPctVar(String(costos.pctVariable || '')); setRev((r) => r + 1); }}>Descartar cambios</button>}
        <button className="btn primary" disabled={!sucio} onClick={() => accion(async () => {
          await guardarCostos(db, ctx, { fijos: filas, pctVariable: parseNum(pctVar) ?? 0 });
          setSucio(false);
        }, 'Costos guardados')}>Guardar costos</button>
      </div>
    </section>
  );
}
