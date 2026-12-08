import { sql } from 'drizzle-orm';
import { applyAuditGucs, systemActor } from '../../common/audit/audit-context.js';
import type { NotificationsPort, PaymentsPort } from '../../common/ports/index.js';
import { PortNotBoundError, SYSTEM_ACTOR } from '../../common/ports/index.js';
import type { PosDatabase } from '../../db/database.js';
import { isOnecError } from '../../integrations/onec/onec-error.js';
import type { OnecCallOptions, OnecGateway } from '../../integrations/onec/onec-gateway.js';
import {
  type SyncEntityHandler,
  type SyncHandlerResult,
  type SyncRunContext,
  SyncRunError,
} from '../../jobs/sync/sync-handler.js';
import { isSalesDomainError } from '../../sales-domain/domain-error.js';
import { assertOutboxTransition } from '../../sales-domain/outbox/outbox-status.js';
import { OrderProjector, type OnecOrderDocument, parseOnecOrderDocument } from '../order-projection.js';
import { findOrder, findOrderOutbox } from '../order.repository.js';
import type { OrdersWorkerLog } from './order-onec-results.handler.js';

export interface OrderStatusSyncDeps {
  readonly db: PosDatabase;
  readonly gateway: OnecGateway;
  readonly notifications: NotificationsPort | null;
  readonly payments: PaymentsPort | null;
  readonly log: OrdersWorkerLog;
  /** Таймаут пакетного запроса статусов (мс). */
  readonly timeoutMs: number;
  /** Размер пакета `POST /pos/v1/orders/status` (контракт: ≤ 200). */
  readonly batchSize?: number;
  /** Предел заказов за прогон. */
  readonly maxOrders?: number;
  /**
   * Только заказы, созданные за столько дней (ОС_API: `GET /orders/{id}` по одному — тяжёлый запрос 1С; старые
   * открытые заказы не опрашиваются). Не задан — без ограничения.
   */
  readonly recentDays?: number;
  /**
   * Лента изменённых заказов ОС_API (`ONEC_OSAPI_ORDERS_CHANGED_SINCE`): опрос читает `GET /orders/{id}` только по
   * заказам, изменённым в 1С с прошлого опроса, по ещё не подтверждённым (`onec_sync_state <> 'linked'`) и по
   * проведённым в 1С, но ещё не отгруженным (`FEED_ALWAYS_STATUSES`); полный обход — раз в `fullEveryMs`. Нет —
   * опрос всех открытых заказов, как прежде.
   */
  readonly changeFeed?: OrderStatusChangeFeed;
}

/** Лента изменённых заказов 1С (`OnecOsApiGateway.orderChanges`). */
export interface OrderStatusChangeFeed {
  /**
   * `cursor` — время 1С на момент чтения (курсор следующего опроса); `refs` — изменённые с `since` заказы 1С,
   * `null` — проверить все (курсора нет, список неполон).
   */
  orderChanges(
    since: string | null,
    opts?: OnecCallOptions,
  ): Promise<{ readonly cursor: string | null; readonly refs: ReadonlySet<string> | null }>;
  /** Полный обход открытых заказов не реже раза в столько мс (`ONEC_OSAPI_FULL_RELOAD_HOURS`). */
  readonly fullEveryMs: number;
}

/** Открытый заказ для опроса статусов. */
export type OpenOrderRow = {
  readonly id: string;
  /** `orders.status` POS. */
  readonly status: string;
  readonly onec_sync_state: string | null;
};

/** Курсор ленты в `sync_state.last_cursor` сущности `order_status`. */
export interface OrderStatusFeedCursor {
  /** Время 1С (местное, без зоны) — `changedSince` следующего опроса. */
  readonly since: string;
  /** Когда последний раз выполнен полный обход (ISO). */
  readonly fullAt: string;
}

/** Сколько открытых заказов просматривается в базе POS при опросе по ленте (запросов в 1С — не больше `maxOrders`). */
const FEED_SCAN_LIMIT = 5000;

/**
 * Статусы POS, которые при опросе по ленте читаются ВСЕГДА: заказ проведён в 1С и ждёт отгрузки. Отгрузку (P7) дают
 * отдельные документы (расходная накладная, чек ККМ в `shipments`/`receipts` `GET /orders/{id}`), а лента ОС_API
 * отбирает заказы по `ДатаИзменения` самого заказа (Module.bsl 0.2.64 `СписокЗаказов`) — запись накладной или чека
 * заказ не перезаписывает, и по ленте отгрузку не увидеть. Черновик (`posted=false`) без проведения не отгружается,
 * а проведение перезаписывает заказ — его лента видит.
 *
 * `awaiting_payment` — тоже: неоплаченный cash/qr заказ остаётся «Ожидает оплаты» и после проведения в 1С (P8 раньше
 * P9/P10), а чек ККМ по нему (оплата и отгрузка в кассе 1С) ленту не сдвигает. Без этого отгрузку увидел бы только
 * полный обход (`ONEC_OSAPI_FULL_RELOAD_HOURS`), а отмена `awaiting_payment` в POS идёт сразу, без 1С.
 */
const FEED_ALWAYS_STATUSES: ReadonlySet<string> = new Set(['approved', 'awaiting_shipment', 'awaiting_payment']);

export function parseOrderStatusFeedCursor(raw: string | null | undefined): OrderStatusFeedCursor | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Record<string, unknown>;
    const since = typeof v.osApiSince === 'string' ? v.osApiSince : '';
    const fullAt = typeof v.fullAt === 'string' ? v.fullAt : '';
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(since) || Number.isNaN(Date.parse(fullAt))) return null;
    return { since, fullAt };
  } catch {
    return null;
  }
}

export function formatOrderStatusFeedCursor(c: OrderStatusFeedCursor): string {
  return JSON.stringify({ osApiSince: c.since, fullAt: c.fullAt });
}

/** Документ не найден спустя это время после `sent` → `onec_sync_state=missing` (07 §8.2, 05 SYNC-045). */
const MISSING_AFTER_MS = 30 * 60_000;

/**
 * Синхронизация статусов заказов из 1С — сущность `order_status` (job `sync.order_status` по расписанию этапа E,
 * 5 мин; 05 §5.1b ONEC-021, SYNC-017, SYNC-045; 10 ORD-040/ORD-041; 07 §6.3, §6.5): пакет
 * `POST /pos/v1/orders/status` по `externalId` открытых заказов, переданных в 1С. Для каждого найденного документа —
 * факты (M1–M8) → проекция D-20 (`source=onec_sync`, история, уведомление `order_status`), `onec_sync_state`
 * `pending → linked`, элемент outbox `create` `sent → confirmed` (без повторной проекции, ядро §23 п. 2).
 * Не найден (M10) — `missing` + `sync_errors (OUTBOX_UNCONFIRMED)`, статус не меняется; статус вне таблицы (M11) —
 * `sync_errors`, статус прежний.
 */
export class OrderStatusSyncHandler implements SyncEntityHandler {
  private readonly projector: OrderProjector;

  constructor(private readonly d: OrderStatusSyncDeps) {
    this.projector = new OrderProjector(d.notifications, (msg, data) => d.log.warn(data ?? {}, msg));
  }

  async run(ctx: SyncRunContext): Promise<SyncHandlerResult> {
    const maxOrders = this.d.maxOrders ?? 2000;
    const plan = this.d.changeFeed ? await this.feedPlan(this.d.changeFeed) : null;
    const filtered = plan !== null && plan.refs !== null;
    const scan = filtered ? FEED_SCAN_LIMIT : maxOrders;
    const open = await this.openOrders(scan);
    // Проход охватил все открытые заказы, только если их меньше предела выборки.
    let complete = open.length < scan;
    let ids = open.map((r) => r.id);
    let skippedUnchanged = 0;
    if (plan?.refs) {
      const refs = plan.refs;
      ids = open
        .filter(
          (r) => r.onec_sync_state !== 'linked' || FEED_ALWAYS_STATUSES.has(r.status) || refs.has(r.id.toLowerCase()),
        )
        .map((r) => r.id);
      skippedUnchanged = open.length - ids.length;
      if (ids.length > maxOrders) {
        ids = ids.slice(0, maxOrders);
        complete = false;
      }
    }
    const counts = {
      checked: 0,
      changed: 0,
      confirmed: 0,
      missing: 0,
      unknownStatus: 0,
      errors: 0,
      ...(plan ? { feed: filtered ? 'changed' : 'full', skippedUnchanged } : {}),
    };
    const size = Math.min(200, this.d.batchSize ?? 200);
    for (let i = 0; i < ids.length; i += size) {
      const chunk = ids.slice(i, i + size);
      let body: Record<string, unknown>;
      try {
        body = (await this.d.gateway.getOrderStatusBatch(chunk, { signal: AbortSignal.timeout(this.d.timeoutMs) }))
          .body;
      } catch (e) {
        const msg = isOnecError(e) ? `${e.status} ${e.code}: ${e.message}` : String(e);
        throw new SyncRunError('ONEC_UNAVAILABLE', `статусы заказов 1С недоступны: ${msg}`.slice(0, 500));
      }
      const items = Array.isArray(body.items) ? (body.items as Record<string, unknown>[]) : [];
      const notFound = Array.isArray(body.notFound)
        ? (body.notFound as unknown[]).filter((x) => typeof x === 'string')
        : [];
      for (const item of items) {
        const externalId = typeof item.externalId === 'string' ? item.externalId : null;
        if (!externalId || !chunk.includes(externalId)) continue;
        counts.checked++;
        try {
          const r = await this.applyDocument(externalId, parseOnecOrderDocument(item), ctx.runId);
          if (r.changed) counts.changed++;
          if (r.confirmed) counts.confirmed++;
          if (r.unknownStatus) counts.unknownStatus++;
        } catch (e) {
          counts.errors++;
          ctx.log.warn({ err: e, orderId: externalId }, 'orders.status_sync.apply_failed');
        }
      }
      for (const id of notFound) {
        if (!chunk.includes(id)) continue;
        counts.checked++;
        if (await this.markMissing(id, ctx.runId)) counts.missing++;
      }
      // Пакет прочитан не целиком (сбой после первого ответа) — непрочитанные проверит следующий опрос.
      const answered = new Set<unknown>([...items.map((x) => x.externalId), ...notFound]);
      if (chunk.some((id) => !answered.has(id))) complete = false;
      await ctx.touch(counts);
    }
    // Курсор ленты сдвигается только после прохода целиком и без ошибок применения: иначе изменения, прочитанные не
    // до конца, потерялись бы до следующего полного обхода.
    if (plan?.next && complete && counts.errors === 0) await this.saveCursor(ctx.runId, plan.next);
    return { implemented: true, status: counts.errors > 0 ? 'partial' : 'success', counts };
  }

  /**
   * План опроса по ленте: курсор из `sync_state.last_cursor`; полный обход, если курсора нет или прошлый полный
   * обход старше `fullEveryMs`; иначе — изменённые с курсора. Сбой 1С — `ONEC_UNAVAILABLE` (заказы не трогаются).
   */
  private async feedPlan(
    feed: OrderStatusChangeFeed,
  ): Promise<{ readonly refs: ReadonlySet<string> | null; readonly next: OrderStatusFeedCursor | null }> {
    const prev = parseOrderStatusFeedCursor(await this.loadCursor());
    const nowMs = Date.now();
    const fullDue = prev === null || nowMs - Date.parse(prev.fullAt) >= feed.fullEveryMs;
    let r: { readonly cursor: string | null; readonly refs: ReadonlySet<string> | null };
    try {
      r = await feed.orderChanges(fullDue ? null : prev.since, { signal: AbortSignal.timeout(this.d.timeoutMs) });
    } catch (e) {
      const msg = isOnecError(e) ? `${e.status} ${e.code}: ${e.message}` : String(e);
      throw new SyncRunError('ONEC_UNAVAILABLE', `изменённые заказы 1С недоступны: ${msg}`.slice(0, 500));
    }
    const refs = fullDue ? null : r.refs;
    const fullAt = refs === null || prev === null ? new Date(nowMs).toISOString() : prev.fullAt;
    return { refs, next: r.cursor ? { since: r.cursor, fullAt } : null };
  }

  /** Открытые заказы, переданные в 1С (недавние при `recentDays`), — по кругу `onec_last_sync_at NULLS FIRST`. */
  protected async openOrders(limit: number): Promise<OpenOrderRow[]> {
    const recentDays = this.d.recentDays ?? null;
    const open = await this.d.db.execute<OpenOrderRow>(sql`
      SELECT o.id, o.status::text AS status, o.onec_sync_state::text AS onec_sync_state FROM orders o
       WHERE o.status NOT IN ('draft','submit_failed','closed','cancelled')
         AND (${recentDays}::int IS NULL OR o.created_at > now() - make_interval(days => ${recentDays}::int))
         AND (o.onec_ref IS NOT NULL OR EXISTS (
               SELECT 1 FROM onec_outbox x WHERE x.aggregate_type = 'order' AND x.aggregate_id = o.id
                  AND x.operation = 'create' AND x.status IN ('sent','confirmed')))
       ORDER BY o.onec_last_sync_at NULLS FIRST, o.created_at
       LIMIT ${limit}`);
    return open.rows;
  }

  /** Курсор ленты заказов — там же, где курсоры синхронизации (`sync_state.last_cursor`, 05 SYNC-037). */
  protected async loadCursor(): Promise<string | null> {
    const r = await this.d.db.execute<{ last_cursor: string | null }>(sql`
      SELECT last_cursor FROM sync_state WHERE entity = 'order_status'`);
    return r.rows[0]?.last_cursor ?? null;
  }

  protected async saveCursor(runId: string, c: OrderStatusFeedCursor): Promise<void> {
    const v = formatOrderStatusFeedCursor(c);
    await this.d.db.execute(sql`UPDATE sync_state SET last_cursor = ${v} WHERE entity = 'order_status'`);
    await this.d.db.execute(sql`UPDATE sync_runs SET cursor_to = ${v} WHERE id = ${runId}::uuid`);
  }

  /** Применение документа 1С к заказу (также используется входящим обменом/`orders.onec-status-changed`). */
  async applyDocument(
    orderId: string,
    doc: OnecOrderDocument,
    syncRunId: string | null,
  ): Promise<{ changed: boolean; confirmed: boolean; unknownStatus: boolean }> {
    return this.d.db.transaction(async (tx) => {
      await applyAuditGucs(tx, systemActor('sync'));
      const o = await findOrder(tx, orderId, true);
      if (!o) return { changed: false, confirmed: false, unknownStatus: false };
      if (o.onec_ref && doc.ref && o.onec_ref !== doc.ref) {
        await tx.execute(sql`
          INSERT INTO sync_errors (sync_run_id, entity, onec_ref, local_id, error_code, message, severity)
          VALUES (${syncRunId}::uuid, 'order_status', ${doc.ref}::uuid, ${o.id}::uuid, 'ORDER_MATCH_AMBIGUOUS',
                  'Документ 1С по externalId не совпадает с привязанным к заказу', 'warning')`);
        return { changed: false, confirmed: false, unknownStatus: false };
      }
      let changed = false;
      let unknownStatus = false;
      try {
        const r = await this.projector.apply(tx, {
          orderId: o.id,
          source: 'onec_sync',
          actorUserId: null,
          onec: doc,
          syncState: 'linked',
          locked: o,
          syncRunId,
        });
        changed = r.from !== r.to;
        if (r.unrecognizedStatus !== null) {
          unknownStatus = true;
          await tx.execute(sql`
            INSERT INTO sync_errors (sync_run_id, entity, onec_ref, local_id, error_code, message, payload, severity)
            VALUES (${syncRunId}::uuid, 'order_status', ${doc.ref}::uuid, ${o.id}::uuid, 'OTHER',
                    ${`Неизвестный статус 1С «${r.unrecognizedStatus}» — статус заказа не изменён (ONEC-021)`},
                    ${JSON.stringify({ onecStatus: r.unrecognizedStatus })}::jsonb, 'warning')`);
        }
        if (r.becameCancelled && this.d.payments) {
          try {
            await this.d.payments.voidOpenForOrderCancel(tx, { orderId: o.id, actor: SYSTEM_ACTOR });
          } catch (e) {
            if (!(e instanceof PortNotBoundError)) throw e;
          }
        }
      } catch (e) {
        if (!isSalesDomainError(e)) throw e;
        await tx.execute(sql`
          INSERT INTO sync_errors (sync_run_id, entity, onec_ref, local_id, error_code, message, payload, severity)
          VALUES (${syncRunId}::uuid, 'order_status', ${doc.ref}::uuid, ${o.id}::uuid, 'OTHER',
                  ${e.detail.slice(0, 2000)}, ${JSON.stringify(e.extensions)}::jsonb, 'warning')`);
      }
      // Элемент outbox `create`: `sent → confirmed` (документ прочитан и сопоставлен по externalId; ядро §22.1).
      let confirmed = false;
      const ob = await findOrderOutbox(tx, o.id, 'create');
      if (ob && ob.status === 'sent') {
        assertOutboxTransition('sent', 'confirmed', 'confirmed_by_sync');
        await tx.execute(sql`
          UPDATE onec_outbox SET status = 'confirmed', confirmed_at = now(), updated_at = now()
           WHERE id = ${ob.id}::uuid AND status = 'sent'`);
        confirmed = true;
      }
      return { changed, confirmed, unknownStatus };
    });
  }

  private async markMissing(orderId: string, syncRunId: string): Promise<boolean> {
    return this.d.db.transaction(async (tx) => {
      await applyAuditGucs(tx, systemActor('sync'));
      const o = await findOrder(tx, orderId, true);
      if (!o || !o.onec_ref || o.onec_sync_state === 'missing') return false;
      const ob = await findOrderOutbox(tx, o.id, 'create');
      const sentAt = ob?.sent_at ? new Date(ob.sent_at).getTime() : 0;
      if (o.onec_sync_state !== 'linked' && Date.now() - sentAt < MISSING_AFTER_MS) return false;
      await tx.execute(sql`
        UPDATE orders SET onec_sync_state = 'missing', row_version = row_version + 1, updated_at = now()
         WHERE id = ${o.id}::uuid`);
      await tx.execute(sql`
        INSERT INTO sync_errors (sync_run_id, entity, onec_ref, local_id, error_code, message, severity)
        VALUES (${syncRunId}::uuid, 'order_status', ${o.onec_ref}::uuid, ${o.id}::uuid, 'OUTBOX_UNCONFIRMED',
                ${`Документ 1С заказа ${o.public_number} не найден (onec_sync_state=missing)`}, 'error')`);
      if (this.d.notifications) {
        try {
          await this.d.notifications.notifyRole(tx, 'admin', {
            kind: 'sync_error',
            severity: 'error',
            title: `Заказ ${o.public_number}: документ 1С не найден`,
            body: `Документ 1С заказа ${o.public_number} не найден при синхронизации статусов.`,
            payload: { orderId: o.id },
            dedupeKey: `order_missing:${o.id}`,
          });
        } catch (e) {
          if (!(e instanceof PortNotBoundError)) throw e;
        }
      }
      return true;
    });
  }
}
