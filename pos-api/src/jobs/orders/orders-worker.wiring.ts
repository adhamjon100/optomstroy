import type pg from 'pg';
import type { PgBoss } from 'pg-boss';
import type { Logger } from 'pino';
import type { AppConfig } from '../../common/config/app-config.js';
import {
  type OnecConfirmedPayload,
  type OnecFailedPayload,
  type OrderOnecStatusChangedPayload,
  QUEUES,
} from '../../common/jobs/contracts/queues.js';
import type { CartReader, NotificationsPort, PaymentsPort } from '../../common/ports/index.js';
import { createDatabase } from '../../db/database.js';
import type { OnecGateway } from '../../integrations/onec/onec-gateway.js';
import { OnecOsApiGateway } from '../../integrations/onec/onec-osapi.gateway.js';
import { parseUuidList } from '../../common/config/env.schema.js';
import { createOsApiOrderWarehousePicker } from '../../orders/worker/osapi-order-warehouse.js';
import { NotificationsRepository } from '../../notifications/center/notifications.repository.js';
import { NotificationsPortService } from '../../notifications/center/notifications-port.service.js';
import { OrderDependencyNotifier } from '../../orders/worker/order-dependency.notifier.js';
import { OrderOnecResultsHandler } from '../../orders/worker/order-onec-results.handler.js';
import { parseOnecOrderDocument } from '../../orders/order-projection.js';
import { OrderStatusSyncHandler } from '../../orders/worker/order-status-sync.handler.js';
import { OnecOutboxDelivery } from '../../sync/outbox/onec-outbox.delivery.js';
import { OnecApiCompatibility } from '../../sync/alerts/onec-api-compat.js';
import { OsApiVersionGuard, type OsApiWritePause } from '../../sync/alerts/osapi-version-guard.js';
import type { OutboxDeliveryPort } from '../outbox/outbox-delivery.port.js';
import type { OutboxDispatcherHooks } from '../outbox/outbox-dispatcher.js';
import type { SyncEntityHandler } from '../sync/sync-handler.js';

export interface OrdersWorkerWiringOptions {
  readonly config: Pick<
    AppConfig,
    | 'ONEC_MODE'
    | 'ONEC_ODATA_WRITE_ENABLED'
    | 'ONEC_TIMEOUT_MS'
    | 'ONEC_SYNC_CHECK_TIMEOUT_MS'
    | 'ONEC_OSAPI_WRITE_ORDERS'
    | 'ONEC_OSAPI_ORDERS_CHANGED_SINCE'
    | 'ONEC_OSAPI_FULL_RELOAD_HOURS'
    | 'ONEC_OSAPI_AUTO_WAREHOUSE'
    | 'ONEC_OSAPI_WAREHOUSES'
    | 'OUTBOX_MAX_AGE_HOURS'
  >;
  readonly pool: pg.Pool;
  readonly log: Logger;
  /** Шлюз 1С (тот же, что у синхронизации); `undefined` — канал записи не подключён. */
  readonly gateway?: OnecGateway;
  /** `NotificationsPort` процесса воркера; по умолчанию — реализация модуля notifications над тем же пулом. */
  readonly notifications?: NotificationsPort | null;
  /** Порт корзины для ORD-027 (восстановление состава при `submit_failed`); нет — шаг пропускается (FQ-ORD-05). */
  readonly cart?: CartReader | null;
  /** Порт платежей (аннулирование неполученных при отмене/отказе 1С). */
  readonly payments?: PaymentsPort | null;
  /**
   * Пауза записи по версии расширения ОС_API (`SyncWorkerWiring.osApiWritePause` = `OsApiVersionGuard` в `os_api`): при
   * паузе `order/create` не уходит в 1С. Нет — в `os_api` с записью заказов создаётся своя проверка над тем же шлюзом.
   */
  readonly writePause?: OsApiWritePause;
}

export interface OrdersWorkerWiring {
  /** `WorkerRuntimeOptions.outboxDelivery`: канал записи заказов/платежей в 1С. */
  readonly outboxDelivery: OutboxDeliveryPort | undefined;
  /** `WorkerRuntimeOptions.outboxHooks`: `dead` и запаркованный заказ POS-клиента → уведомления. */
  readonly outboxHooks: OutboxDispatcherHooks;
  /** `WorkerRuntimeOptions.extraWorkers`: `orders.onec-confirmed`, `orders.onec-failed`. */
  readonly register: (boss: PgBoss) => Promise<void>;
  /** `WorkerRuntimeOptions.jobs`: `outbox.reconcile-aggregates`. */
  readonly jobs: Record<string, (job: { readonly id: string; readonly data: unknown }) => Promise<unknown>>;
  /** `SyncWorkerWiringOptions.handlers`: `order_status`. */
  readonly handlers: { readonly order_status?: SyncEntityHandler };
  readonly results: OrderOnecResultsHandler;
  /** Уведомления о заказах, запаркованных из-за клиента (хук `onDependencyBlocked` и сверщик). */
  readonly blocked: OrderDependencyNotifier;
}

/**
 * Обработчик `orders.onec-status-changed`: документ «Заказ клиента» из `/changes` применяется той же процедурой,
 * что и ответ опроса `POST /orders/status` (`applyDocument`: проекция D-20, история, уведомление, `linked`, outbox
 * `sent → confirmed`; идемпотентно). Нет обработчика статусов (шлюз 1С не создан) — исключение: задача остаётся в
 * очереди с повтором (`retryLimit` событий результата ≥ 1000), элемент не теряется.
 */
export function orderStatusChangedJob(
  statusSync: Pick<OrderStatusSyncHandler, 'applyDocument'> | undefined,
): (data: OrderOnecStatusChangedPayload) => Promise<unknown> {
  return async (data) => {
    if (!data?.orderId || !data.document) return { outcome: 'ignored_bad_payload' };
    if (!statusSync) throw new Error('orders.onec-status-changed: обработчик статусов заказов не подключён');
    return statusSync.applyDocument(data.orderId, parseOnecOrderDocument(data.document), null);
  };
}

/**
 * Сборка обработчиков заказов для `pos-worker` (RM-F-002; 06 §7.5; 07 §8.2; ядро §22.1, §23 п. 2) без Nest:
 * канал записи outbox → 1С (`OnecOutboxDelivery`), события результата `orders.onec-confirmed|failed` (проекция
 * статуса в момент `sent`), сверщик `outbox.reconcile-aggregates`, уведомление о `dead` и синхронизация статусов
 * `order_status` (расписание этапа E). Фаза 0 без канала записи (`odata_only` без `ONEC_ODATA_WRITE_ENABLED`) и
 * `os_api` (ОС_API, только чтение — ADR-126) — канал не подключается (строки остаются `pending`, 05 SYNC-066).
 * `os_api` с `ONEC_OSAPI_WRITE_ORDERS=true` (решение владельца 25.11.2026) — канал только для `order/create`
 * (заказ черновиком); отмены, оплаты, клиенты и возвраты не захватываются и остаются `pending`.
 */
export function createOrdersWorkerWiring(o: OrdersWorkerWiringOptions): OrdersWorkerWiring {
  const log = o.log.child({ component: 'orders' });
  const db = createDatabase(o.pool);
  const notifications =
    o.notifications !== undefined ? o.notifications : new NotificationsPortService(new NotificationsRepository(db));
  const results = new OrderOnecResultsHandler({
    db,
    notifications,
    cart: o.cart ?? null,
    payments: o.payments ?? null,
    log,
  });
  const blocked = new OrderDependencyNotifier({ db, notifications, log });
  // ADR-126: `os_api` — только чтение 1С; канал записи не подключается, элементы outbox (заказы, оплаты, клиенты)
  // остаются `pending` («ждут оформления в 1С») — без повторов, `dead` и 501. Исключение — `ONEC_OSAPI_WRITE_ORDERS`
  // (решение владельца 25.11.2026): канал только для `order/create`, заказ пишется в 1С черновиком; нечем заполнить
  // обязательное поле (клиент, склад, товар 1С) — заказ паркуется `NO_WRITE_CHANNEL`. Клиент ищется по телефону.
  const osApiOrders = o.config.ONEC_MODE === 'os_api' && o.config.ONEC_OSAPI_WRITE_ORDERS === true;
  const writeChannel =
    o.config.ONEC_MODE === 'os_api'
      ? osApiOrders
      : o.config.ONEC_MODE !== 'odata_only' || o.config.ONEC_ODATA_WRITE_ENABLED;
  const outboxDelivery =
    o.gateway && writeChannel
      ? new OnecOutboxDelivery(o.gateway, {
          timeoutMs: o.config.ONEC_TIMEOUT_MS,
          ...(osApiOrders
            ? {
                routes: ['order/create'] as const,
                orderCustomerPhone: true,
                // Хвост заказов до включения записи (или после простоя) сам в 1С не уходит — ждёт ручного повтора.
                parkStaleAfterMs: o.config.OUTBOX_MAX_AGE_HOURS * 3_600_000,
                // Версия расширения ниже ONEC_OSAPI_MIN_VERSION (пауза обмена) — заказ в 1С не отправляется.
                writePause: o.writePause ?? new OsApiVersionGuard(o.gateway, new OnecApiCompatibility(o.pool), { log }),
                // Склад черновика без ссылки 1С: первый склад ONEC_OSAPI_WAREHOUSES, где по реплике остатков хватает
                // всех строк (без запросов в 1С); не нашёлся — заказ паркуется, как прежде.
                ...(o.config.ONEC_OSAPI_AUTO_WAREHOUSE === true
                  ? {
                      orderWarehouse: createOsApiOrderWarehousePicker(
                        o.pool,
                        parseUuidList(o.config.ONEC_OSAPI_WAREHOUSES),
                      ),
                    }
                  : {}),
              }
            : {}),
        })
      : undefined;
  const statusSync = o.gateway
    ? new OrderStatusSyncHandler({
        db,
        gateway: o.gateway,
        notifications,
        payments: o.payments ?? null,
        log,
        timeoutMs: o.config.ONEC_TIMEOUT_MS,
        // ОС_API: пакетного метода нет — `GET /orders/{id}` по одному (`ДанныеЗаказа`: несколько запросов 1С на
        // заказ). Не больше 200 заказов за прогон, пакеты по 50, только заказы последних 30 дней; порядок
        // `onec_last_sync_at NULLS FIRST` обходит открытые заказы по кругу.
        ...(o.config.ONEC_MODE === 'os_api' ? { maxOrders: 200, batchSize: 50, recentDays: 30 } : {}),
        // Лента изменённых заказов (`GET /orders?changedSince=`): `GET /orders/{id}` — только по изменённым, ещё не
        // подтверждённым и ждущим отгрузки; полный обход — раз в ONEC_OSAPI_FULL_RELOAD_HOURS.
        ...(o.config.ONEC_MODE === 'os_api' &&
        o.config.ONEC_OSAPI_ORDERS_CHANGED_SINCE === true &&
        o.gateway instanceof OnecOsApiGateway
          ? {
              changeFeed: {
                orderChanges: o.gateway.orderChanges.bind(o.gateway),
                fullEveryMs: o.config.ONEC_OSAPI_FULL_RELOAD_HOURS * 3_600_000,
              },
            }
          : {}),
      })
    : undefined;

  const register = async (boss: PgBoss): Promise<void> => {
    const poll = { pollingIntervalSeconds: 2, batchSize: 1 };
    await boss.work<OnecConfirmedPayload>(QUEUES.ordersOnecConfirmed, poll, async ([job]) => {
      if (!job) return undefined;
      return { outcome: await results.onConfirmed(job.data) };
    });
    await boss.work<OnecFailedPayload>(QUEUES.ordersOnecFailed, poll, async ([job]) => {
      if (!job) return undefined;
      return { outcome: await results.onFailed(job.data) };
    });
    // Элемент `Document_ЗаказКлиента` плана обмена (публикует sync в транзакции сообщения; разбор расхождений п. 8).
    const statusChanged = orderStatusChangedJob(statusSync);
    await boss.work<OrderOnecStatusChangedPayload>(QUEUES.ordersOnecStatusChanged, poll, async ([job]) =>
      job ? statusChanged(job.data) : undefined,
    );
  };

  return {
    outboxDelivery,
    outboxHooks: {
      onDead: (row, info) => results.onDead(row, `${info.code}: ${info.reason}`),
      // Заказ POS-клиента, чей customer/create в failed/dead/cancelled, — уведомление (05 SYNC-042; G-KI-12).
      onDependencyBlocked: (items) => blocked.onBlocked(items),
    },
    register,
    jobs: {
      // Потерянные результаты → заказ; уведомления по запаркованным заказам (хук мог не сработать) — повторно, без дублей.
      [QUEUES.outboxReconcileAggregates]: async () => ({
        ...(await results.reconcile()),
        blockedNotified: await blocked.reconcile(),
      }),
    },
    handlers: statusSync ? { order_status: statusSync } : {},
    results,
    blocked,
  };
}
