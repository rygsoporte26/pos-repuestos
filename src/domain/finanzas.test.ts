import { describe, expect, it } from 'vitest';
import type { Producto, Venta } from '../db/types';
import { analizar, analizarInventario, mensualUsd, nuevoCosto, periodo, veredicto, type CostosNegocio } from './finanzas';

const venta = (dia: string, total: number, costo: number, over: Partial<Venta> = {}): Venta => ({
  id: `${dia}-${total}-${Math.random()}`, numero: 'x', sedeId: 'S', dispositivoId: 'D', sesionCajaId: 's', usuarioId: 'u', usuarioNombre: 'u',
  clienteNombre: null, clienteTelefono: null, pagos: [], total, tasa: null, totalBs: null, costoTotal: costo, estado: 'completada',
  creadaEn: `${dia}T12:00:00Z`, dia, anuladaEn: null, anuladaPor: null, motivoAnulacion: null,
  items: [{ id: 'i', productoId: 'p1', codigo: 'RYG0001', descripcion: 'BUJIA', cantidad: 1, tipoPrecio: 'detal', precioUnitario: total, costoUnitario: costo, total }],
  ...over,
});
const costos = (fijos: CostosNegocio['fijos'], pctVariable = 0): CostosNegocio => ({ fijos, pctVariable, actualizadoEn: null, actualizadoPor: null });
const per = { desde: '2026-11-01', hasta: '2026-11-30', nombre: 'nov' };

describe('finanzas', () => {
  it('convierte costos a dólares por mes', () => {
    expect(mensualUsd(nuevoCosto({ monto: 100, frecuencia: 'quincenal' }), null)).toBe(200);
    expect(mensualUsd(nuevoCosto({ monto: 4000, moneda: 'VES' }), 40)).toBe(100);
    expect(mensualUsd(nuevoCosto({ monto: 4000, moneda: 'VES' }), null)).toBeNull();
    expect(mensualUsd(nuevoCosto({ monto: 1200, frecuencia: 'anual' }), null)).toBe(100);
  });

  it('calcula utilidad neta y punto de equilibrio', () => {
    // 30 días vendiendo $100 con costo $60: margen 40%. Fijos $1.000/mes.
    const vs = Array.from({ length: 30 }, (_, i) => venta(`2026-11-${String(i + 1).padStart(2, '0')}`, 100, 60));
    vs.push(venta('2026-11-05', 500, 300, { estado: 'anulada' }));
    vs.push(venta('2026-10-31', 999, 0)); // fuera del período
    const a = analizar(vs, per, costos([nuevoCosto({ nombre: 'Alquiler', monto: 1000 })]), null);
    expect(a.ventas).toBe(3000);
    expect(a.utilidadBruta).toBe(1200);
    expect(a.anuladas).toBe(1);
    expect(a.equilibrioMes).toBe(2500); // 1000 / 0,40
    expect(a.fijosPeriodo).toBeCloseTo(986.3, 1); // 30 días de 30,42
    expect(a.utilidadNeta).toBeCloseTo(213.7, 1);
    expect(veredicto(a, true).estado).toBe('gana');
  });

  it('dice cuánto falta cuando pierde y descuenta gastos variables', () => {
    const vs = [venta('2026-11-10', 300, 200)];
    const a = analizar(vs, per, costos([nuevoCosto({ nombre: 'Sueldos', monto: 600 })], 5), null);
    expect(a.gastosVariables).toBe(15);
    expect(a.margenContribucion).toBeCloseTo((100 - 15) / 300);
    expect(a.utilidadNeta).toBeLessThan(0);
    const v = veredicto(a, true);
    expect(v.estado).toBe('pierde');
    expect(v.detalle).toContain('le faltan');
  });

  it('sin margen el equilibrio no existe', () => {
    const a = analizar([venta('2026-11-10', 100, 100)], per, costos([nuevoCosto({ nombre: 'x', monto: 10 })]), null);
    expect(a.equilibrioMes).toBeNull();
  });

  it('reparte el descuento en divisa entre familias', () => {
    const v = venta('2026-11-10', 90, 50, { descuento: 10 });
    v.items[0].total = 100; v.items[0].precioUnitario = 100;
    const a = analizar([v], per, costos([]), null, [], new Map([['p1', 'BUJIAS']]));
    expect(a.porFamilia[0]).toMatchObject({ familia: 'BUJIAS', ventas: 90, utilidad: 40 });
    expect(a.bajoCosto).toHaveLength(0);
  });

  it('valoriza el inventario y detecta mercancía parada', () => {
    const p = (id: string, costo: number, precio: number | null): Producto => ({ id, codigo: id, descripcion: id, familia: 'F', marcaAplica: null, presentacion: null,
      unidadesBulto: null, unidadCompra: null, costo, precioDetal: precio, precioMayor: null, cantMinMayor: null, stockMinimo: 0, activo: true, actualizadoEn: '', busqueda: '' });
    const inv = analizarInventario([p('p1', 2, 5), p('p2', 10, 15), p('p3', 0, 3)], new Map([['p1', 10], ['p2', 3], ['p3', 4]]), [venta('2026-11-10', 5, 2)], 60, 30);
    expect(inv.valorCosto).toBe(50);
    expect(inv.valorVenta).toBe(107);
    expect(inv.sinCosto).toBe(1);
    expect(inv.diasInventario).toBe(25); // 50 / (60/30)
    expect(inv.sinMovimiento.map((x) => x.codigo)).toEqual(['p2', 'p3']);
  });

  it('arma los períodos', () => {
    expect(periodo('mes', '2026-12-10')).toMatchObject({ desde: '2026-12-01', hasta: '2026-12-10' });
    expect(periodo('mes_anterior', '2026-12-10')).toMatchObject({ desde: '2026-11-01', hasta: '2026-11-30' });
    expect(periodo('7', '2026-12-10')).toMatchObject({ desde: '2026-12-04' });
  });
});
