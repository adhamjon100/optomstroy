import type pg from 'pg';
import pino from 'pino';
import { ConfigError, loadAppConfig } from '../../src/common/config/app-config.js';
import type { PosDatabase } from '../../src/db/database.js';
import type { OnecGateway, OnecJsonObject, OnecResult } from '../../src/integrations/onec/onec-gateway.js';
import {
  OSAPI_ORDERS_OVERLAP_MS,
  OnecOsApiGateway,
  osApiLocalShift,
} from '../../src/integrations/onec/onec-osapi.gateway.js';
import { createOrdersWorkerWiring } from '../../src/jobs/orders/orders-worker.wiring.js';
import type { OutboxRow } from '../../src/jobs/outbox/outbox-delivery.port.js';
import type { SyncRunContext } from '../../src/jobs/sync/sync-handler.js';
import {
  type OpenOrderRow,
  type OrderStatusFeedCursor,
  OrderStatusSyncHandler,
  formatOrderStatusFeedCursor,
  parseOrderStatusFeedCursor,
} from '../../src/orders/worker/order-status-sync.handler.js';
import { pickOsApiWarehouse } from '../../src/orders/worker/osapi-order-warehouse.js';
import type { OnecCatalogItem, OnecNomenclatureItem } from '../../src/integrations/onec/onec-catalog.types.js';
import type { CatalogReadPage } from '../../src/sync/apply/catalog-source.js';
import { OsApiCatalogSource } from '../../src/sync/apply/osapi-catalog.source.js';
import { createCatalogFullSource } from '../../src/sync/apply/sync-apply.module.js';
import { OsApiVersionGuard } from '../../src/sync/alerts/osapi-version-guard.js';
import { OnecOutboxDelivery, OSAPI_WRITE_PAUSE_RECHECK_MS } from '../../src/sync/outbox/onec-outbox.delivery.js';
import { OSAPI_FIXTURE, OSAPI_REFS, osApiOrdersStore, osApiTestClient, standardOsApi } from '../support/osapi-fake.js';

/**
 * Сравнение с шлюзом заказчика, пункты 6 и 8: меньше нагрузки на 1С (`changedSince` ОС_API для статусов заказов и
 * товаров, `ONEC_OSAPI_ORDERS_CHANGED_SINCE`, `ONEC_OSAPI_ITEMS_CHANGED_SINCE`, `ONEC_OSAPI_FULL_RELOAD_HOURS`) и
 * склад черновика по реплике остатков (`ONEC_OSAPI_AUTO_WAREHOUSE`). Форма ответов — Module.bsl ОС_API 0.2.64
 * (`СписокЗаказов`/`ШапкаЗаказа`, `Товары`); данные вымышленные (test/onec/osapi-fixtures). Сети и БД нет.
 */

const R = OSAPI_REFS;
const silent = pino({ level: 'silent' });
const U = (p: string, n: number): string => `${p}-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ORD_A = U('99000000', 71);
const ORD_B = U('99000000', 72);
const ORD_C = U('99000000', 73);
const ORD_NEW = U('99000000', 74);

const OSAPI_ENV = {
  MIN_APP_VERSION: 'android=1.2.0,windows=1.2.0',
  DATABASE_URL: 'postgres://env:env@127.0.0.1:5432/env',
  ONEC_MODE: 'os_api',
  ONEC_BASE_URL: 'http://localhost/uk_test',
  ONEC_USER: 'api_test',
  ONEC_PASSWORD: 'test-only', // check-secrets: allow — фиктивное значение теста
  QR_PROVIDER: 'none',
};

const enc = (s: string): string => encodeURIComponent(s);

describe('П.6а: лента изменённых заказов ОС_API (GET /orders?changedSince=)', () => {
  it('orderChanges: /ping (курсор — время 1С), затем один список с перекрытием; только GET', async () => {
    const since = '2026-11-24T10:00:00';
    const from = osApiLocalShift(since, -OSAPI_ORDERS_OVERLAP_MS)!;
    expect(from).toBe('2026-11-24T09:50:00');
    const t = standardOsApi().on(`/orders?changedSince=${enc(from)}&limit=500`, {
      body: OSAPI_FIXTURE('orders-changed.json'),
    });
    const g = new OnecOsApiGateway(osApiTestClient(t));
    const r = await g.orderChanges(since);
    expect(r.cursor).toBe('2026-11-24T10:15:00');
    expect([...(r.refs ?? [])].sort()).toEqual([ORD_A, U('99000000', 99)].sort());
    expect(t.paths()).toEqual(['/ping', `/orders?changedSince=${enc(from)}&limit=500`]);
    expect(t.requests.every((x) => x.method === 'GET')).toBe(true);
  });

  it('orderChanges: без курсора — только /ping (полный обход); список упёрся в limit — проверить все', async () => {
    const t = standardOsApi();
    const g = new OnecOsApiGateway(osApiTestClient(t));
    expect(await g.orderChanges(null)).toEqual({ cursor: '2026-11-24T10:15:00', refs: null });
    expect(t.paths()).toEqual(['/ping']);

    const many = Array.from({ length: 500 }, (_, i) => ({
      id: U('99500000', i + 1),
      changedAt: '2026-11-24T10:00:00',
    }));
    const t2 = standardOsApi().on(`/orders?changedSince=${enc('2026-11-24T09:50:00')}&limit=500`, {
      body: { items: many },
    });
    expect((await new OnecOsApiGateway(osApiTestClient(t2)).orderChanges('2026-11-24T10:00:00')).refs).toBeNull();
  });

  it('курсор в sync_state.last_cursor: формат и разбор; мусор — нет курсора', () => {
    const c: OrderStatusFeedCursor = { since: '2026-11-24T10:15:00', fullAt: '2026-11-24T04:00:00.000Z' };
    expect(parseOrderStatusFeedCursor(formatOrderStatusFeedCursor(c))).toEqual(c);
    expect(parseOrderStatusFeedCursor('42')).toBeNull();
    expect(parseOrderStatusFeedCursor('{"osApiSince":"вчера","fullAt":"x"}')).toBeNull();
    expect(parseOrderStatusFeedCursor(null)).toBeNull();
  });
});

/** Обработчик опроса статусов без БД: открытые заказы, курсор и применение — в памяти. */
class MemoryStatusSync extends OrderStatusSyncHandler {
  open: OpenOrderRow[] = [];
  cursor: string | null = null;
  saved: OrderStatusFeedCursor[] = [];
  scanLimit = 0;
  applied: string[] = [];

  protected override openOrders(limit: number): Promise<OpenOrderRow[]> {
    this.scanLimit = limit;
    return Promise.resolve(this.open.slice(0, limit));
  }
  protected override loadCursor(): Promise<string | null> {
    return Promise.resolve(this.cursor);
  }
  protected override saveCursor(_runId: string, c: OrderStatusFeedCursor): Promise<void> {
    this.saved.push(c);
    this.cursor = formatOrderStatusFeedCursor(c);
    return Promise.resolve();
  }
  override applyDocument(orderId: string): Promise<{ changed: boolean; confirmed: boolean; unknownStatus: boolean }> {
    this.applied.push(orderId);
    return Promise.resolve({ changed: false, confirmed: false, unknownStatus: false });
  }
}

function statusGateway(drop: ReadonlySet<string> = new Set()): { gateway: OnecGateway; asked: string[][] } {
  const asked: string[][] = [];
  const gateway = {
    getOrderStatusBatch(ids: readonly string[]): Promise<OnecResult<OnecJsonObject>> {
      asked.push([...ids]);
      const items = ids
        .filter((id) => !drop.has(id))
        .map((id) => ({ ref: id, externalId: id, number: '1', date: null, status: 'Не согласован', shipments: [] }));
      return Promise.resolve({ status: 200, body: { items, notFound: [] } });
    },
  } as unknown as OnecGateway;
  return { gateway, asked };
}

function runCtx(): SyncRunContext {
  return {
    runId: U('99600000', 1),
    entity: 'order_status',
    mode: 'incremental',
    trigger: 'schedule',
    jobId: 'job-1',
    attempt: 1,
    log: silent,
    touch: () => Promise.resolve(),
  };
}

function feedHandler(
  feed: { cursor: string | null; refs: ReadonlySet<string> | null } | Error,
  drop?: ReadonlySet<string>,
): { h: MemoryStatusSync; asked: string[][]; sinceAsked: (string | null)[] } {
  const { gateway, asked } = statusGateway(drop);
  const sinceAsked: (string | null)[] = [];
  const h = new MemoryStatusSync({
    db: {} as PosDatabase,
    gateway,
    notifications: null,
    payments: null,
    log: silent,
    timeoutMs: 5000,
    maxOrders: 200,
    batchSize: 50,
    changeFeed: {
      orderChanges: (since) => {
        sinceAsked.push(since);
        return feed instanceof Error ? Promise.reject(feed) : Promise.resolve(feed);
      },
      fullEveryMs: 6 * 3_600_000,
    },
  });
  h.open = [
    { id: ORD_A, status: 'pending_approval', onec_sync_state: 'linked' },
    { id: ORD_B, status: 'pending_approval', onec_sync_state: 'linked' },
    { id: ORD_C, status: 'shipped', onec_sync_state: 'linked' },
    { id: ORD_NEW, status: 'awaiting_payment', onec_sync_state: 'pending' },
  ];
  return { h, asked, sinceAsked };
}

describe('П.6а: опрос статусов по ленте (ONEC_OSAPI_ORDERS_CHANGED_SINCE)', () => {
  it('без курсора — полный обход всех открытых, курсор сохраняется (время 1С, отметка полного обхода)', async () => {
    const { h, asked, sinceAsked } = feedHandler({ cursor: '2026-11-24T10:15:00', refs: null });
    const before = Date.now();
    const r = await h.run(runCtx());
    expect(sinceAsked).toEqual([null]);
    expect(asked.flat()).toEqual([ORD_A, ORD_B, ORD_C, ORD_NEW]);
    expect(h.scanLimit).toBe(200);
    expect(r.counts).toMatchObject({ checked: 4, feed: 'full', skippedUnchanged: 0 });
    expect(h.saved).toHaveLength(1);
    expect(h.saved[0].since).toBe('2026-11-24T10:15:00');
    expect(Date.parse(h.saved[0].fullAt)).toBeGreaterThanOrEqual(before);
  });

  it('свежий курсор — GET /orders/{id} только по изменённым и ещё не подтверждённым; полный обход не сдвигается', async () => {
    const fullAt = new Date(Date.now() - 3_600_000).toISOString();
    const { h, asked, sinceAsked } = feedHandler({ cursor: '2026-11-24T10:20:00', refs: new Set([ORD_B]) });
    h.cursor = formatOrderStatusFeedCursor({ since: '2026-11-24T10:15:00', fullAt });
    const r = await h.run(runCtx());
    expect(sinceAsked).toEqual(['2026-11-24T10:15:00']);
    expect(asked.flat()).toEqual([ORD_B, ORD_NEW]);
    expect(h.scanLimit).toBe(5000);
    expect(r.counts).toMatchObject({ checked: 2, feed: 'changed', skippedUnchanged: 2 });
    expect(h.saved).toEqual([{ since: '2026-11-24T10:20:00', fullAt }]);
  });

  it('проведённые и ждущие отгрузки читаются всегда: накладная и чек ККМ не меняют ДатаИзменения заказа', async () => {
    const fullAt = new Date(Date.now() - 3_600_000).toISOString();
    const { h, asked } = feedHandler({ cursor: '2026-11-24T10:20:00', refs: new Set() });
    h.cursor = formatOrderStatusFeedCursor({ since: '2026-11-24T10:15:00', fullAt });
    h.open = [
      { id: ORD_A, status: 'awaiting_shipment', onec_sync_state: 'linked' },
      { id: ORD_B, status: 'approved', onec_sync_state: 'linked' },
      { id: ORD_C, status: 'pending_approval', onec_sync_state: 'linked' },
      { id: ORD_NEW, status: 'shipped', onec_sync_state: 'linked' },
    ];
    const r = await h.run(runCtx());
    expect(asked.flat()).toEqual([ORD_A, ORD_B]);
    expect(r.counts).toMatchObject({ checked: 2, feed: 'changed', skippedUnchanged: 2 });
    expect(h.saved).toEqual([{ since: '2026-11-24T10:20:00', fullAt }]);
  });

  it('ожидающие оплаты (linked) читаются всегда: проведённый неоплаченный заказ отгружается чеком ККМ мимо ленты', async () => {
    const fullAt = new Date(Date.now() - 3_600_000).toISOString();
    const { h, asked } = feedHandler({ cursor: '2026-11-24T10:20:00', refs: new Set() });
    h.cursor = formatOrderStatusFeedCursor({ since: '2026-11-24T10:15:00', fullAt });
    h.open = [
      { id: ORD_A, status: 'awaiting_payment', onec_sync_state: 'linked' },
      { id: ORD_B, status: 'pending_approval', onec_sync_state: 'linked' },
    ];
    const r = await h.run(runCtx());
    expect(asked.flat()).toEqual([ORD_A]);
    expect(r.counts).toMatchObject({ checked: 1, feed: 'changed', skippedUnchanged: 1 });
  });

  it('прошлый полный обход старше ONEC_OSAPI_FULL_RELOAD_HOURS — снова полный обход', async () => {
    const { h, asked, sinceAsked } = feedHandler({ cursor: '2026-11-24T17:00:00', refs: null });
    h.cursor = formatOrderStatusFeedCursor({
      since: '2026-11-24T10:15:00',
      fullAt: new Date(Date.now() - 7 * 3_600_000).toISOString(),
    });
    await h.run(runCtx());
    expect(sinceAsked).toEqual([null]);
    expect(asked.flat()).toHaveLength(4);
    expect(Date.now() - Date.parse(h.saved[0].fullAt)).toBeLessThan(60_000);
  });

  it('пакет прочитан не целиком — курсор не сдвигается (непрочитанные перечитает следующий опрос)', async () => {
    const fullAt = new Date(Date.now() - 3_600_000).toISOString();
    const { h } = feedHandler({ cursor: '2026-11-24T10:20:00', refs: new Set([ORD_A, ORD_B]) }, new Set([ORD_B]));
    h.cursor = formatOrderStatusFeedCursor({ since: '2026-11-24T10:15:00', fullAt });
    await h.run(runCtx());
    expect(h.applied).toEqual([ORD_A, ORD_NEW]);
    expect(h.saved).toEqual([]);
  });

  it('лента недоступна — ONEC_UNAVAILABLE, заказы не читаются, курсор прежний', async () => {
    const { h, asked } = feedHandler(new Error('сеть'));
    await expect(h.run(runCtx())).rejects.toMatchObject({ code: 'ONEC_UNAVAILABLE' });
    expect(asked).toEqual([]);
    expect(h.saved).toEqual([]);
  });

  it('без ленты — прежний опрос всех открытых, курсор не читается и не пишется', async () => {
    const { gateway, asked } = statusGateway();
    const h = new MemoryStatusSync({
      db: {} as PosDatabase,
      gateway,
      notifications: null,
      payments: null,
      log: silent,
      timeoutMs: 5000,
      maxOrders: 200,
    });
    h.open = [
      { id: ORD_A, status: 'pending_approval', onec_sync_state: 'linked' },
      { id: ORD_B, status: 'pending_approval', onec_sync_state: 'linked' },
    ];
    const r = await h.run(runCtx());
    expect(asked.flat()).toEqual([ORD_A, ORD_B]);
    expect(r.counts).not.toHaveProperty('feed');
    expect(h.saved).toEqual([]);
  });
});

/** Все страницы набора. */
async function drain(pages: AsyncIterable<CatalogReadPage>): Promise<OnecCatalogItem[]> {
  const out: OnecCatalogItem[] = [];
  for await (const p of pages) out.push(...p.items);
  return out;
}

describe('П.6б: инкремент товаров GET /items?changedSince= (ONEC_OSAPI_ITEMS_CHANGED_SINCE)', () => {
  // 10:00 по Бишкеку; changedAt фикстур — 2026-11-20T08:30:00, курсор — минус 10 минут перекрытия.
  const start = Date.parse('2026-11-24T04:00:00Z');
  const CURSOR_1 = '2026-11-20T08:20:00';
  const CURSOR_2 = '2026-11-24T10:45:00';

  it('выключено — readChanged = null, /items без параметров (как прежде)', async () => {
    const t = standardOsApi();
    const s = new OsApiCatalogSource(osApiTestClient(t));
    expect(await s.readChanged('products')).toBeNull();
    await drain(s.readPages('products', 0));
    expect(t.paths()).toEqual(['/items']);
  });

  it('первый прогон — полная выгрузка со сверкой; затем только изменённые; count — по полному списку', async () => {
    let now = start;
    const t = standardOsApi()
      .on(`/items?changedSince=${enc(CURSOR_1)}`, { body: OSAPI_FIXTURE('items-changed.json') })
      .on(`/items?changedSince=${enc(CURSOR_2)}`, { body: OSAPI_FIXTURE('items-changed.json') });
    const s = new OsApiCatalogSource(osApiTestClient(t), {
      itemsChangedSince: true,
      fullReloadHours: 6,
      now: () => new Date(now),
    });
    // Набор ещё не читался после полной выгрузки — полная перечитка со сверкой.
    expect(await s.readChanged('products')).toBeNull();
    const full = await drain(s.readPages('products', 0));
    expect(full.map((i) => i.ref).sort()).toEqual([R.CEM, R.PNT, R.TIL, R.OLD].sort());
    expect(t.paths()).toEqual(['/items']);
    const liveTotal = await s.count('products');

    now += 2 * 60_000; // кэш выгрузки (60 с) истёк
    const changed = await s.readChanged('products');
    expect(changed).not.toBeNull();
    const items = await drain(changed!);
    expect(items.map((i) => [i.ref, (i as OnecNomenclatureItem).description])).toEqual([
      [R.CEM, 'Смесь тестовая М-1 (новая упаковка)'],
    ]);
    expect(t.paths().slice(1)).toEqual([`/items?changedSince=${enc(CURSOR_1)}`]);
    // Сверка количества — по полному списку в памяти, а не по частичной выгрузке.
    expect(await s.count('products')).toBe(liveTotal);
    // Набор категорий из того же списка: ещё не читался — целиком.
    expect(await s.readChanged('categories')).toBeNull();

    // Тот же товар без изменений (перекрытие курсора) — не отдаётся повторно; курсор сдвинулся по changedAt.
    now += 2 * 60_000;
    expect(await drain((await s.readChanged('products'))!)).toEqual([]);
    expect(t.paths().at(-1)).toBe(`/items?changedSince=${enc(CURSOR_2)}`);
    expect(t.requests.every((x) => x.method === 'GET')).toBe(true);
  });

  it('раз в ONEC_OSAPI_FULL_RELOAD_HOURS — полная выгрузка /items и полная перечитка наборов', async () => {
    let now = start;
    const t = standardOsApi().on(`/items?changedSince=${enc(CURSOR_1)}`, { body: { items: [] } });
    const s = new OsApiCatalogSource(osApiTestClient(t), {
      itemsChangedSince: true,
      fullReloadHours: 6,
      now: () => new Date(now),
    });
    await drain(s.readPages('products', 0));
    now += 2 * 60_000;
    expect(await s.readChanged('products')).not.toBeNull();
    now += 6 * 3_600_000;
    expect(await s.readChanged('products')).toBeNull();
    expect(t.paths()).toEqual(['/items', `/items?changedSince=${enc(CURSOR_1)}`, '/items']);
  });

  it('changedAt из будущего (часы 1С сбиты) не становится курсором', async () => {
    let now = start;
    const items = OSAPI_FIXTURE('items.json') as { items: Record<string, unknown>[] };
    const future = items.items.map((i) => (i.id === R.PNT ? { ...i, changedAt: '2027-01-01T00:00:00' } : i));
    const t = standardOsApi()
      .on('/items', { body: { items: future } })
      .on(`/items?changedSince=${enc(CURSOR_1)}`, { body: { items: [] } });
    const s = new OsApiCatalogSource(osApiTestClient(t), { itemsChangedSince: true, now: () => new Date(now) });
    await drain(s.readPages('products', 0));
    now += 2 * 60_000;
    await s.readChanged('products');
    expect(t.paths().at(-1)).toBe(`/items?changedSince=${enc(CURSOR_1)}`);
  });

  it('конфигурация: флаги по умолчанию выключены, FULL_RELOAD_HOURS = 6; вне os_api — отказ в старте; фабрика передаёт', () => {
    const c = loadAppConfig(OSAPI_ENV);
    expect(c.ONEC_OSAPI_ITEMS_CHANGED_SINCE).toBe(false);
    expect(c.ONEC_OSAPI_ORDERS_CHANGED_SINCE).toBe(false);
    expect(c.ONEC_OSAPI_AUTO_WAREHOUSE).toBe(false);
    expect(c.ONEC_OSAPI_FULL_RELOAD_HOURS).toBe(6);
    for (const key of [
      'ONEC_OSAPI_ITEMS_CHANGED_SINCE',
      'ONEC_OSAPI_ORDERS_CHANGED_SINCE',
      'ONEC_OSAPI_AUTO_WAREHOUSE',
    ]) {
      expect(() => loadAppConfig({ ...OSAPI_ENV, ONEC_MODE: 'fixtures', [key]: 'true' })).toThrow(ConfigError);
    }
    expect(() => loadAppConfig({ ...OSAPI_ENV, ONEC_OSAPI_FULL_RELOAD_HOURS: '0' })).toThrow(ConfigError);
    const on = loadAppConfig({
      ...OSAPI_ENV,
      ONEC_OSAPI_ITEMS_CHANGED_SINCE: 'true',
      ONEC_OSAPI_FULL_RELOAD_HOURS: '12',
    });
    const src = createCatalogFullSource(on, new OnecOsApiGateway(osApiTestClient(standardOsApi())));
    expect(src).toBeInstanceOf(OsApiCatalogSource);
    expect(src as unknown as { itemsIncremental: boolean; fullReloadMs: number }).toMatchObject({
      itemsIncremental: true,
      fullReloadMs: 12 * 3_600_000,
    });
  });
});

describe('П.8: склад черновика по реплике остатков (ONEC_OSAPI_AUTO_WAREHOUSE)', () => {
  const stock = [
    { warehouseRef: R.WH1, productRef: R.CEM, variantRef: null, available: '70.000' },
    { warehouseRef: R.WH1, productRef: R.TIL, variantRef: R.CH_W, available: '2.000' },
    { warehouseRef: R.WH2, productRef: R.TIL, variantRef: R.CH_W, available: '12.500' },
    { warehouseRef: R.WH2, productRef: R.CEM, variantRef: null, available: '80.000' },
  ];
  const line = (productRef: string, variantRef: string | null, quantity: string) => ({
    productRef,
    variantRef,
    quantity,
  });

  it('первый склад в порядке списка, где хватает всех строк (строки одного товара складываются)', () => {
    expect(pickOsApiWarehouse([line(R.CEM, null, '50.000')], [R.WH1, R.WH2], stock)).toBe(R.WH1);
    expect(pickOsApiWarehouse([line(R.CEM, null, '50.000')], [R.WH2, R.WH1], stock)).toBe(R.WH2);
    expect(pickOsApiWarehouse([line(R.CEM, null, '40.000'), line(R.CEM, null, '35.000')], [R.WH1, R.WH2], stock)).toBe(
      R.WH2,
    );
    expect(
      pickOsApiWarehouse([line(R.CEM, null, '10.000'), line(R.TIL, R.CH_W, '12.500')], [R.WH1, R.WH2], stock),
    ).toBe(R.WH2);
  });

  it('ни на одном складе не хватает, нет остатка, нет ссылки товара, один склад — null (парковка, как прежде)', () => {
    expect(pickOsApiWarehouse([line(R.CEM, null, '80.001')], [R.WH1, R.WH2], stock)).toBeNull();
    expect(pickOsApiWarehouse([line(R.PNT, null, '1.000')], [R.WH1, R.WH2], stock)).toBeNull();
    expect(pickOsApiWarehouse([{ productRef: null, quantity: '1.000' }], [R.WH1, R.WH2], stock)).toBeNull();
    expect(pickOsApiWarehouse([line(R.CEM, null, '1.000')], [R.WH1], stock)).toBeNull();
    expect(pickOsApiWarehouse([], [R.WH1, R.WH2], stock)).toBeNull();
  });

  const ORD = U('99000000', 81);
  const payload = (warehouseRef: string | null): OnecJsonObject => ({
    externalId: ORD,
    customer: { ref: U('d7000000', 1), contractorRef: null, agreementRef: null },
    warehouseRef,
    priceListRef: R.PT1,
    delivery: { method: 'pickup' },
    comment: 'POS тест',
    lines: [
      {
        lineNumber: 1,
        productRef: R.CEM,
        variantRef: null,
        packagingRef: null,
        quantity: '2.000',
        packQuantity: null,
        price: '120.50',
        amount: '241.00',
      },
    ],
  });
  const row = (p: OnecJsonObject): OutboxRow => ({
    id: U('99300000', 81),
    aggregateType: 'order',
    aggregateId: ORD,
    externalId: ORD,
    operation: 'create',
    payload: p,
    attempts: 1,
    createdAt: new Date('2026-11-25T06:00:00Z'),
  });

  it('канал записи: склад из хука подставляется в POST /orders; хук не вызывается, если склад задан', async () => {
    const store = osApiOrdersStore();
    const t = standardOsApi().on('POST /orders', store.reply);
    const g = new OnecOsApiGateway(osApiTestClient(t), undefined, { writeOrders: true, warehouses: [R.WH1, R.WH2] });
    const calls: OnecJsonObject[] = [];
    const d = new OnecOutboxDelivery(g, {
      timeoutMs: 5000,
      routes: ['order/create'],
      orderWarehouse: (req) => {
        calls.push(req);
        return Promise.resolve(R.WH2);
      },
    });
    expect((await d.deliver(row(payload(null)))).kind).toBe('sent');
    expect((t.posts()[0].body as { warehouseId: string }).warehouseId).toBe(R.WH2);
    expect(calls).toHaveLength(1);

    const t2 = standardOsApi().on('POST /orders', osApiOrdersStore().reply);
    const g2 = new OnecOsApiGateway(osApiTestClient(t2), undefined, { writeOrders: true, warehouses: [R.WH1, R.WH2] });
    const d2 = new OnecOutboxDelivery(g2, { timeoutMs: 5000, orderWarehouse: () => Promise.resolve(R.WH2) });
    await d2.deliver(row(payload(R.WH1)));
    expect((t2.posts()[0].body as { warehouseId: string }).warehouseId).toBe(R.WH1);
  });

  it('канал записи: склад не выбран — заказ паркуется без записи в 1С, как прежде', async () => {
    const t = standardOsApi().on('POST /orders', osApiOrdersStore().reply);
    const g = new OnecOsApiGateway(osApiTestClient(t), undefined, { writeOrders: true, warehouses: [R.WH1, R.WH2] });
    const d = new OnecOutboxDelivery(g, { timeoutMs: 5000, orderWarehouse: () => Promise.resolve(null) });
    expect((await d.deliver(row(payload(null)))).kind).toBe('parked');
    expect(t.posts()).toEqual([]);
  });

  it('версия расширения ниже минимальной (0.2.5) или не названа — POST /orders не отправляется, заказ отложен', async () => {
    const ping = (v: string | undefined) => {
      const p = { ...(OSAPI_FIXTURE('ping.json') as Record<string, unknown>) };
      if (v === undefined) delete p.extensionVersion;
      else p.extensionVersion = v;
      return p;
    };
    // Отметка паузы в БД не записалась (нет строк sync_state) — запись всё равно закрыта по ответу /ping.
    const compat = {
      active: () => Promise.resolve(null),
      check: (h: { extensionCompatible?: unknown }) =>
        Promise.resolve(
          h.extensionCompatible === false ? { reason: 'api_incompatible: версия ниже минимальной' } : null,
        ),
    };
    for (const v of ['0.2.5', undefined]) {
      const t = standardOsApi()
        .on('/ping', { body: ping(v) })
        .on('POST /orders', osApiOrdersStore().reply);
      const g = new OnecOsApiGateway(osApiTestClient(t), undefined, { writeOrders: true, warehouses: [R.WH1, R.WH2] });
      const d = new OnecOutboxDelivery(g, {
        timeoutMs: 5000,
        routes: ['order/create'],
        writePause: new OsApiVersionGuard(g, compat),
      });
      const res = await d.deliver(row(payload(R.WH1)));
      expect(res).toMatchObject({ kind: 'parked', recheckAfterMs: OSAPI_WRITE_PAUSE_RECHECK_MS });
      expect((res as { message: string }).message).toMatch(/ONEC_OSAPI_MIN_VERSION/);
      expect(t.posts()).toEqual([]);
      expect(t.paths()).toEqual(['/ping']);
    }
    // Подходящая версия — заказ уходит черновиком, как прежде.
    const t = standardOsApi()
      .on('/ping', { body: ping('0.2.64') })
      .on('POST /orders', osApiOrdersStore().reply);
    const g = new OnecOsApiGateway(osApiTestClient(t), undefined, { writeOrders: true, warehouses: [R.WH1, R.WH2] });
    const d = new OnecOutboxDelivery(g, { timeoutMs: 5000, writePause: new OsApiVersionGuard(g, compat) });
    expect((await d.deliver(row(payload(R.WH1)))).kind).toBe('sent');
    expect(t.posts()).toHaveLength(1);
  });

  it('wiring: флаги включают ленту заказов и выбор склада; по умолчанию — выключены', () => {
    const make = (env: Record<string, string>) =>
      createOrdersWorkerWiring({
        config: loadAppConfig({ ...OSAPI_ENV, ONEC_OSAPI_WRITE_ORDERS: 'true', ...env }),
        pool: {} as pg.Pool,
        log: silent,
        gateway: new OnecOsApiGateway(osApiTestClient(standardOsApi()), undefined, { writeOrders: true }),
        notifications: null,
      });
    const off = make({});
    // Запись заказов всегда закрыта проверкой версии расширения (OsApiVersionGuard).
    expect((off.outboxDelivery as unknown as { opts: Record<string, unknown> }).opts.writePause).toBeInstanceOf(
      OsApiVersionGuard,
    );
    expect((off.handlers.order_status as unknown as { d: Record<string, unknown> }).d.changeFeed).toBeUndefined();
    expect((off.outboxDelivery as unknown as { opts: Record<string, unknown> }).opts.orderWarehouse).toBeUndefined();
    const on = make({
      ONEC_OSAPI_ORDERS_CHANGED_SINCE: 'true',
      ONEC_OSAPI_AUTO_WAREHOUSE: 'true',
      ONEC_OSAPI_WAREHOUSES: `${R.WH1},${R.WH2}`,
      ONEC_OSAPI_FULL_RELOAD_HOURS: '3',
    });
    const feed = (on.handlers.order_status as unknown as { d: { changeFeed?: { fullEveryMs: number } } }).d.changeFeed;
    expect(feed?.fullEveryMs).toBe(3 * 3_600_000);
    expect(typeof (on.outboxDelivery as unknown as { opts: Record<string, unknown> }).opts.orderWarehouse).toBe(
      'function',
    );
  });
});
