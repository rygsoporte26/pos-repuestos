import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { PosDB } from '../db/db';
import type { Producto } from '../db/types';
import { guardarProductosDeNube } from './motor';

const prod = (id: string, codigo: string, descripcion = 'X'): Producto => ({
  id, codigo, descripcion, familia: null, marcaAplica: null, presentacion: null, unidadesBulto: null, unidadCompra: null,
  costo: 1, precioDetal: 2, precioMayor: null, cantMinMayor: null, stockMinimo: 0, activo: true, actualizadoEn: '', busqueda: descripcion,
});

describe('bajar productos de la nube', () => {
  it('reemplaza un producto viejo con el mismo código (base limpiada sin reiniciar el equipo)', async () => {
    const d = new PosDB(`m-${Math.random()}`);
    await d.productos.bulkAdd([prod('viejo-1', 'RYG0001', 'PRUEBA PASTILLA'), prod('viejo-2', 'RYG0002', 'PRUEBA GUAYA')]);
    await guardarProductosDeNube(d, [prod('nuevo-1', 'RYG0001', 'PASTILLA REAL'), prod('nuevo-3', 'RYG0003', 'BUJIA')]);
    const todos = (await d.productos.toArray()).map((p) => `${p.id}:${p.codigo}`).sort();
    expect(todos).toEqual(['nuevo-1:RYG0001', 'nuevo-3:RYG0003', 'viejo-2:RYG0002']);
  });
  it('no toca un producto local que todavía no se ha subido', async () => {
    const d = new PosDB(`m-${Math.random()}`);
    await d.productos.add(prod('local', 'RYG0009'));
    await guardarProductosDeNube(d, [prod('nube', 'RYG0009'), prod('otro', 'RYG0010')], new Set(['local']));
    expect((await d.productos.get('local'))?.codigo).toBe('RYG0009');
    expect(await d.productos.get('nube')).toBeUndefined();
    expect((await d.productos.get('otro'))?.codigo).toBe('RYG0010');
  });
});
