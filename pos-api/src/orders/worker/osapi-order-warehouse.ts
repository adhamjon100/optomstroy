import type pg from 'pg';
import type { OnecJson, OnecJsonObject } from '../../integrations/onec/onec-gateway.js';
import { osApiRef } from '../../integrations/onec/onec-osapi.client.js';

/** Свободный остаток реплики POS: склад 1С × товар 1С × характеристика 1С (`null` — служебный вариант товара). */
export interface OsApiStockRow {
  readonly warehouseRef: string;
  readonly productRef: string;
  readonly variantRef: string | null;
  /** `stock_balances.available` (свободно = `free` ОС_API), количество в базовых единицах. */
  readonly available: string;
}

/** Остатки реплики по складам и товарам (без запросов в 1С). */
export type OsApiStockLookup = (
  warehouseRefs: readonly string[],
  productRefs: readonly string[],
) => Promise<readonly OsApiStockRow[]>;

/** Количество в тысячных (целое): сравнение без ошибок двоичной дроби. */
function milli(v: unknown): number | null {
  const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : '';
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  return Math.round(Number(s) * 1000);
}

function obj(v: OnecJson | undefined): Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? v : {};
}

/**
 * Склад черновика ОС_API, когда у склада POS нет ссылки 1С (`warehouseRef` пуст), а `ONEC_OSAPI_WAREHOUSES` задаёт
 * несколько складов: ПЕРВЫЙ склад в порядке списка, где по реплике остатков (`available`) хватает всех строк заказа
 * (строки одного товара и характеристики складываются, количество — базовое `quantity`). Как у шлюза заказчика
 * (`order-plan.ts` `planOrder`: «первый, где свободно всё»), но без резерва и без запросов в 1С. Ни на одном складе
 * не хватает, строка без ссылки товара, количество не число, складов меньше двух — `null` (заказ паркуется, как
 * прежде: «склад заказа в 1С не определить»).
 */
export function pickOsApiWarehouse(
  lines: readonly OnecJson[],
  warehouses: readonly string[],
  stock: readonly OsApiStockRow[],
): string | null {
  const list = [...new Set(warehouses.map((w) => osApiRef(w)).filter((w): w is string => w !== null))];
  if (list.length < 2 || lines.length === 0) return null;
  const need = new Map<string, number>();
  for (const raw of lines) {
    const l = obj(raw);
    const product = osApiRef(l.productRef);
    const qty = milli(l.quantity);
    if (!product || qty === null || qty <= 0) return null;
    const key = `${product}|${osApiRef(l.variantRef) ?? ''}`;
    need.set(key, (need.get(key) ?? 0) + qty);
  }
  const free = new Map<string, number>();
  for (const r of stock) {
    const w = osApiRef(r.warehouseRef);
    const p = osApiRef(r.productRef);
    const a = milli(r.available);
    if (!w || !p || a === null) continue;
    const key = `${w}|${p}|${osApiRef(r.variantRef) ?? ''}`;
    free.set(key, (free.get(key) ?? 0) + a);
  }
  for (const w of list) {
    if ([...need].every(([k, q]) => (free.get(`${w}|${k}`) ?? 0) >= q)) return w;
  }
  return null;
}

/**
 * Хук канала записи (`OnecOutboxDeliveryOptions.orderWarehouse`): склад для тела `POST /orders`, если в заказе
 * `warehouseRef` пуст. Читает только реплику остатков POS (`stock_balances` × склады/варианты/товары с `onec_ref`).
 */
export function createOsApiOrderWarehousePicker(
  pool: Pick<pg.Pool, 'query'>,
  warehouses: readonly string[],
): (request: OnecJsonObject) => Promise<string | null> {
  const lookup = osApiStockLookup(pool);
  return async (request) => {
    if (osApiRef(request.warehouseRef)) return null;
    const lines = Array.isArray(request.lines) ? request.lines : [];
    const products = [...new Set(lines.map((l) => osApiRef(obj(l).productRef)).filter((x): x is string => !!x))];
    const whs = warehouses.map((w) => osApiRef(w)).filter((w): w is string => w !== null);
    if (products.length === 0 || whs.length < 2) return null;
    return pickOsApiWarehouse(lines, whs, await lookup(whs, products));
  };
}

/** Остатки реплики по ссылкам 1С складов и товаров. */
export function osApiStockLookup(pool: Pick<pg.Pool, 'query'>): OsApiStockLookup {
  return async (warehouseRefs, productRefs) => {
    const r = await pool.query<{
      warehouse_ref: string;
      product_ref: string;
      variant_ref: string | null;
      available: string;
    }>(
      `SELECT w.onec_ref::text AS warehouse_ref, p.onec_ref::text AS product_ref, v.onec_ref::text AS variant_ref,
              sb.available::text AS available
         FROM stock_balances sb
         JOIN warehouses w ON w.id = sb.warehouse_id
         JOIN product_variants v ON v.id = sb.variant_id
         JOIN products p ON p.id = v.product_id
        WHERE w.onec_ref = ANY($1::uuid[]) AND p.onec_ref = ANY($2::uuid[])`,
      [[...warehouseRefs], [...productRefs]],
    );
    return r.rows.map((x) => ({
      warehouseRef: x.warehouse_ref,
      productRef: x.product_ref,
      variantRef: x.variant_ref,
      available: x.available,
    }));
  };
}
