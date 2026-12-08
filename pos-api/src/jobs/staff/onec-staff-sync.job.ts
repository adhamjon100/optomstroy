import type { PgBoss } from 'pg-boss';
import type { Logger } from 'pino';
import type { OnecStaffSyncResult, OnecStaffSyncService } from '../../admin/users/index.js';
import type { AppConfig } from '../../common/config/app-config.js';
import { QUEUES } from '../../common/jobs/contracts/queues.js';
import { OnecError } from '../../integrations/onec/onec-error.js';
import type { OnecGateway } from '../../integrations/onec/onec-gateway.js';
import { OnecOsApiGateway, type OsApiStaffEmployee } from '../../integrations/onec/onec-osapi.gateway.js';
import type { OnecApiCompatibility } from '../../sync/alerts/onec-api-compat.js';
import type { SyncAlertService } from '../../sync/alerts/sync-alerts.service.js';
import { osApiPollCron } from '../../sync/scheduler/sync-queues.js';

/** Итог прогона `users.onec_staff_sync` (output job pg-boss; без ПДн — только числа и статусы). */
export interface OnecStaffSyncSummary {
  readonly status: 'ok' | 'empty_response' | 'too_many' | 'onec_error' | 'paused';
  readonly employees?: number;
  readonly activeStaff?: number;
  readonly matched?: number;
  readonly candidates?: number;
  readonly blocked?: number;
  readonly skipped?: Readonly<Record<string, number>>;
  readonly keptLastAdmin?: boolean;
  readonly error?: string;
}

export interface OnecStaffSyncJobOptions {
  readonly source: Pick<OnecOsApiGateway, 'listEmployees'>;
  readonly staff: Pick<OnecStaffSyncService, 'run'>;
  readonly alerts: Pick<SyncAlertService, 'onecStaffSyncHalted'>;
  /** Пауза обмена по версии расширения (`OsApiVersionGuard`): при паузе прогон пропускается. */
  readonly pause?: Pick<OnecApiCompatibility, 'active'>;
  readonly maxBlockPercent: number;
  readonly pollSeconds: number;
  readonly log: Pick<Logger, 'info' | 'warn' | 'error'>;
}

/**
 * Задание `users.onec_staff_sync` (pos-worker; `ONEC_MODE=os_api`, `ONEC_OSAPI_STAFF_SYNC=true`): раз в
 * `ONEC_OSAPI_POLL_SECONDS` читает сотрудников 1С (`GET /employees`, только чтение) и блокирует в POS уволенных
 * (`OnecStaffSyncService`). Ошибка 1С, ответ не по форме или старое расширение без `/employees` (404) — никого не
 * блокирует (пишет в журнал, прогон успешен для pg-boss: повтор — по расписанию). Пустой ответ — тоже никого.
 */
export class OnecStaffSyncJob {
  constructor(private readonly o: OnecStaffSyncJobOptions) {}

  async run(): Promise<OnecStaffSyncSummary> {
    const { log } = this.o;
    const paused = await this.o.pause?.active();
    if (paused) {
      log.warn(
        { reason: paused.reason },
        'staff.onec_sync.paused: обмен с 1С приостановлен — сверка сотрудников пропущена',
      );
      return { status: 'paused' };
    }
    let employees: OsApiStaffEmployee[];
    try {
      employees = await this.o.source.listEmployees();
    } catch (err) {
      const e = err instanceof OnecError ? `${err.code} ${err.status}` : err instanceof Error ? err.name : 'error';
      log.error(
        { err, oldExtension: err instanceof OnecError && err.status === 404 },
        'staff.onec_sync.read_failed: сотрудники 1С не прочитаны — никто не заблокирован',
      );
      return { status: 'onec_error', error: e };
    }
    const r = await this.o.staff.run(employees, { maxBlockPercent: this.o.maxBlockPercent });
    const summary = summarize(employees.length, r);
    if (r.plan.status === 'empty_response') {
      log.warn(summary, 'staff.onec_sync.empty: в ответе 1С нет сотрудников с номерами — никто не заблокирован');
    } else if (r.plan.status === 'too_many') {
      await this.o.alerts
        .onecStaffSyncHalted({
          candidates: r.plan.toBlock.length,
          activeStaff: r.plan.activeStaff,
          maxBlockPercent: this.o.maxBlockPercent,
        })
        .catch((err: unknown) => log.error({ err }, 'staff.onec_sync.alert_failed'));
      log.error(summary, 'staff.onec_sync.too_many: превышена доля блокировок за прогон — никто не заблокирован');
    } else {
      if (r.plan.keptLastAdmin) {
        log.warn(summary, 'staff.onec_sync.last_admin: последний активный администратор не заблокирован');
      }
      log.info(summary, 'staff.onec_sync.done');
    }
    return summary;
  }

  /** Очередь, обработчик и расписание (`singleton`, cron периода `ONEC_OSAPI_POLL_SECONDS`). */
  async register(boss: PgBoss): Promise<void> {
    const name = QUEUES.usersOnecStaffSync;
    if (!(await boss.getQueue(name))) {
      try {
        await boss.createQueue(name, { policy: 'singleton', retryLimit: 0, expireInSeconds: 600 });
      } catch (e) {
        // Гонка двух процессов — не ошибка.
        if (!(await boss.getQueue(name))) throw e;
      }
    }
    // Задания, накопленные без обработчика (флаг был выключен, worker стоял), подряд не разбираются: каждое —
    // полный GET /employees; следующий прогон — по расписанию.
    const stale = await boss.deleteQueuedJobs(name);
    if (stale > 0) this.o.log.info({ queue: name, removed: stale }, 'staff.onec_sync.stale_jobs_removed');
    await boss.work(name, { pollingIntervalSeconds: 30, batchSize: 1 }, async () => this.run());
    await boss.schedule(name, osApiPollCron(this.o.pollSeconds), {}, { singletonKey: name });
    this.o.log.info({ queues: [name] }, 'staff.onec_sync.registered');
  }
}

/**
 * Сверка сотрудников выключена (`ONEC_OSAPI_STAFF_SYNC=false` или шлюз не ОС_API): расписание pg-boss хранится в БД
 * и после выключения флага само не снимается — снять его и удалить задания, ждущие в очереди без обработчика
 * (иначе они копятся и после повторного включения разбираются подряд). Очереди нет — делать нечего. Ошибка — в
 * журнал, запуск worker'а не прерывается.
 */
export async function unregisterOnecStaffSync(
  boss: Pick<PgBoss, 'getQueue' | 'getSchedules' | 'unschedule' | 'deleteQueuedJobs'>,
  log: Pick<Logger, 'info' | 'warn'>,
): Promise<void> {
  const name = QUEUES.usersOnecStaffSync;
  try {
    if (!(await boss.getQueue(name))) return;
    const schedules = await boss.getSchedules(name);
    for (const s of schedules) await boss.unschedule(s.name, s.key);
    const removed = await boss.deleteQueuedJobs(name);
    if (schedules.length > 0 || removed > 0) {
      log.info(
        { queue: name, schedules: schedules.length, removed },
        'staff.onec_sync.unscheduled: сверка сотрудников выключена — расписание снято, очередь очищена',
      );
    }
  } catch (err) {
    log.warn({ err, queue: name }, 'staff.onec_sync.unschedule_failed');
  }
}

function summarize(employees: number, r: OnecStaffSyncResult): OnecStaffSyncSummary {
  const skipped: Record<string, number> = {};
  for (const o of r.outcomes) if (o.outcome !== 'blocked') skipped[o.outcome] = (skipped[o.outcome] ?? 0) + 1;
  return {
    status: r.plan.status,
    employees,
    activeStaff: r.plan.activeStaff,
    matched: r.plan.matched,
    candidates: r.plan.toBlock.length,
    blocked: r.blocked,
    ...(Object.keys(skipped).length > 0 ? { skipped } : {}),
    keptLastAdmin: r.plan.keptLastAdmin !== null,
  };
}

/**
 * Сборка для pos-worker: `null`, если флаг выключен. Флаг вне `os_api` отклоняет схема env; шлюз не ОС_API (или не
 * создан) — ошибка в журнал и `null` (worker работает без сверки сотрудников).
 */
export function createOnecStaffSyncJob(o: {
  readonly config: Pick<
    AppConfig,
    'ONEC_OSAPI_STAFF_SYNC' | 'ONEC_OSAPI_STAFF_MAX_BLOCK_PERCENT' | 'ONEC_OSAPI_POLL_SECONDS' | 'ONEC_MODE'
  >;
  readonly gateway: OnecGateway | undefined;
  readonly staff: Pick<OnecStaffSyncService, 'run'>;
  readonly alerts: Pick<SyncAlertService, 'onecStaffSyncHalted'>;
  readonly pause?: Pick<OnecApiCompatibility, 'active'>;
  readonly log: Logger;
}): OnecStaffSyncJob | null {
  if (!o.config.ONEC_OSAPI_STAFF_SYNC) return null;
  const log = o.log.child({ component: 'staff.onec_sync' });
  if (o.config.ONEC_MODE !== 'os_api' || !(o.gateway instanceof OnecOsApiGateway)) {
    log.error('staff.onec_sync.disabled: ONEC_OSAPI_STAFF_SYNC=true, но шлюз ОС_API не создан — сверка не запущена');
    return null;
  }
  return new OnecStaffSyncJob({
    source: o.gateway,
    staff: o.staff,
    alerts: o.alerts,
    ...(o.pause ? { pause: o.pause } : {}),
    maxBlockPercent: o.config.ONEC_OSAPI_STAFF_MAX_BLOCK_PERCENT,
    pollSeconds: o.config.ONEC_OSAPI_POLL_SECONDS,
    log,
  });
}
