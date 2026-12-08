import type { SyncEntity } from '../../common/enums.js';
import type { OnecGateway } from '../../integrations/onec/onec-gateway.js';
import type { OnecApiCompatibility, OnecApiPauseState } from './onec-api-compat.js';

/** Как часто guard перечитывает `GET /ping` ОС_API (не на каждое задание сущности). */
export const OSAPI_VERSION_CHECK_TTL_MS = 60_000;
/** После неудачного `GET /ping` следующая проверка — не раньше чем через это время (1С недоступна — не дёргать её). */
export const OSAPI_VERSION_CHECK_FAIL_TTL_MS = 15_000;
/** Предел одной проверки `GET /ping` (мс), вместе с повторами клиента: задание не ждёт таймауты 1С по 30 с. */
export const OSAPI_VERSION_CHECK_TIMEOUT_MS = 5_000;

/** Пауза записи в 1С (канал outbox ОС_API): версия расширения ниже минимальной или не названа. */
export interface OsApiWritePause {
  /** Пауза действует → причина; иначе `null`. */
  writePause(): Promise<OnecApiPauseState | null>;
}

/**
 * Проверка версии расширения ОС_API перед заданиями синхронизации (`ONEC_MODE=os_api`; в этом режиме цикла
 * `onec.changes` нет, и `/health` никто другой не читает). Подставляется в `SyncJobProcessor` вместо
 * `OnecApiCompatibility.active`: не чаще `OSAPI_VERSION_CHECK_TTL_MS` читает `getHealth` (`GET /ping`) и передаёт
 * ответ в `OnecApiCompatibility.check` — версия ниже `ONEC_OSAPI_MIN_VERSION` ставит паузу обмена (`paused_api`,
 * как несовместимый API расширения), подходящая — снимает её. Проверка идёт и во время паузы, поэтому после
 * обновления расширения обмен возобновляется сам. Версия выше `ONEC_OSAPI_TESTED_VERSION` — предупреждение в журнал
 * (один раз на версию), работа продолжается. `/ping` не ответил — решает сохранённая отметка паузы, а следующая
 * проверка — не раньше `OSAPI_VERSION_CHECK_FAIL_TTL_MS` (не повторять `/ping` к недоступной 1С на каждом задании);
 * одна проверка ограничена `OSAPI_VERSION_CHECK_TIMEOUT_MS`.
 *
 * Та же проверка закрывает канал записи заказов (`writePause`, `ONEC_OSAPI_WRITE_ORDERS`): `post:false` и
 * `reserve:false` подтверждены только с минимальной версии, поэтому при паузе `POST /orders` не отправляется.
 */
export class OsApiVersionGuard implements Pick<OnecApiCompatibility, 'active'>, OsApiWritePause {
  private checkedAt = Number.NEGATIVE_INFINITY;
  private nextTtlMs = 0;
  private running: Promise<void> | undefined;
  private warned: string | undefined;
  /** Итог последней успешной проверки версии (в памяти): пауза записи не зависит от строк `sync_state`. */
  private lastPause: OnecApiPauseState | null = null;

  constructor(
    private readonly gateway: Pick<OnecGateway, 'getHealth'>,
    private readonly compat: Pick<OnecApiCompatibility, 'active' | 'check'>,
    private readonly opts: {
      readonly ttlMs?: number;
      readonly failTtlMs?: number;
      readonly timeoutMs?: number;
      readonly now?: () => number;
      readonly log?: {
        warn(obj: object, msg: string): void;
        debug(obj: object, msg: string): void;
      };
    } = {},
  ) {}

  async active(entity?: SyncEntity): Promise<OnecApiPauseState | null> {
    await this.ensureChecked();
    return this.compat.active(entity);
  }

  /**
   * Пауза записи заказов в 1С: последняя проверка версии (`/ping`) сказала «ниже минимальной / не названа» или
   * действует сохранённая отметка паузы ОС_API (`paused_api`). `/ping` не ответил — решает сохранённая отметка.
   */
  async writePause(): Promise<OnecApiPauseState | null> {
    await this.ensureChecked();
    return this.lastPause ?? (await this.compat.active());
  }

  private async ensureChecked(): Promise<void> {
    const now = (this.opts.now ?? Date.now)();
    if (now - this.checkedAt >= this.nextTtlMs) {
      this.running ??= this.refresh(now).finally(() => (this.running = undefined));
      await this.running;
    }
  }

  private async refresh(now: number): Promise<void> {
    try {
      const signal = AbortSignal.timeout(this.opts.timeoutMs ?? OSAPI_VERSION_CHECK_TIMEOUT_MS);
      const h = (await this.gateway.getHealth({ signal })).body;
      this.checkedAt = now;
      this.nextTtlMs = this.opts.ttlMs ?? OSAPI_VERSION_CHECK_TTL_MS;
      if (h.osApiVersionStatus === 'above_tested' && this.warned !== h.extensionVersion) {
        this.warned = h.extensionVersion;
        this.opts.log?.warn(
          { extensionVersion: h.extensionVersion, testedVersion: h.extensionTestedVersion },
          'sync.osapi.version_untested: версия расширения 1С ОС_API новее проверенной (ONEC_OSAPI_TESTED_VERSION) — ' +
            'обмен продолжается, проверьте его на новой версии',
        );
      }
      // Отказ записи отметки паузы в БД не должен открыть запись: сначала — по ответу `/ping`, затем — итог check.
      if (h.extensionCompatible === false) {
        this.lastPause = {
          reason: `версия расширения 1С ОС_API «${h.extensionVersion.slice(0, 32) || '—'}» ниже минимальной`,
        };
      }
      this.lastPause = await this.compat.check(h);
    } catch (err) {
      // 1С недоступна или ответ не прочитан: паузу не ставим и не снимаем; повтор — не раньше failTtlMs.
      this.checkedAt = now;
      this.nextTtlMs = this.opts.failTtlMs ?? OSAPI_VERSION_CHECK_FAIL_TTL_MS;
      this.opts.log?.debug({ err }, 'sync.osapi.version_check_failed');
    }
  }
}
