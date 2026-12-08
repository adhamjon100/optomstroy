import type pg from 'pg';
import pino from 'pino';
import type { AuthenticatedPrincipal } from '../../src/common/auth/principal.js';
import { type AppConfig, ConfigError, loadAppConfig } from '../../src/common/config/app-config.js';
import type { PgBossService } from '../../src/common/jobs/pg-boss.service.js';
import { Money } from '../../src/common/money/money.js';
import type { PermissionCatalog } from '../../src/common/rbac/permission-catalog.js';
import { onecAdapters } from '../../src/integrations/onec/onec-adapters.js';
import { OnecError } from '../../src/integrations/onec/onec-error.js';
import { createOnecGateway } from '../../src/integrations/onec/onec-gateway.factory.js';
import type { OnecGateway, OnecHealth, OnecResult } from '../../src/integrations/onec/onec-gateway.js';
import {
  compareOsApiVersions,
  OnecOsApiGateway,
  OSAPI_DEFAULT_MIN_VERSION,
  OSAPI_DEFAULT_TESTED_VERSION,
  osApiVersionStatus,
} from '../../src/integrations/onec/onec-osapi.gateway.js';
import { decideCredit } from '../../src/sales-domain/credit/credit-decision.js';
import { OnecApiCompatibility } from '../../src/sync/alerts/onec-api-compat.js';
import { OsApiVersionGuard } from '../../src/sync/alerts/osapi-version-guard.js';
import { DEFAULT_SYNC_API_OPTIONS } from '../../src/sync/api/sync-api.common.js';
import { SyncStatusService } from '../../src/sync/api/sync-status.service.js';
import {
  OnecReceivablesFormatError,
  parseOnecReceivables,
} from '../../src/sync/receivables/onec-receivables.parser.js';
import { writeReceivablesSnapshot } from '../../src/sync/receivables/receivables-snapshot.writer.js';
import { receivablesQuery } from '../../src/sync/receivables/receivables-sync.handler.js';
import { OSAPI_FIXTURE, OSAPI_ROOT, osApiTestClient, standardOsApi } from '../support/osapi-fake.js';

/**
 * Сравнение с шлюзом заказчика (пункты 1, 2, 7): версия расширения ОС_API (`ONEC_OSAPI_MIN_VERSION`,
 * `ONEC_OSAPI_TESTED_VERSION`), долг клиента `GET /customers/{id}/balance` (`ONEC_OSAPI_RECEIVABLES`) и бонусные
 * баллы `GET /customers/{id}/bonus`. Форма ответов — Module.bsl ОС_API 0.2.64 (`Пинг`, `РасчетыКлиента`,
 * `ОС_БаллыКлиента`); данные вымышленные (test/onec/osapi-fixtures). Сети и БД нет.
 */

const CUSTOMER = 'd7000000-0000-4000-8000-000000000001';
const COUNTERPARTY = 'd7000000-0000-4000-8000-000000000002';

const OSAPI_ENV = {
  MIN_APP_VERSION: 'android=1.2.0,windows=1.2.0',
  DATABASE_URL: 'postgres://env:env@127.0.0.1:5432/env',
  ONEC_MODE: 'os_api',
  ONEC_BASE_URL: 'http://localhost/uk_test',
  ONEC_USER: 'api_test',
  ONEC_PASSWORD: 'test-only', // check-secrets: allow — фиктивное значение теста
  QR_PROVIDER: 'none',
};

function pingWith(version: unknown): Record<string, unknown> {
  const p = { ...(OSAPI_FIXTURE('ping.json') as Record<string, unknown>) };
  if (version === undefined) delete p.extensionVersion;
  else p.extensionVersion = version;
  return p;
}

function warnSpy(): { warn(obj: object, msg: string): void; debug(): void; calls: { obj: object; msg: string }[] } {
  const calls: { obj: object; msg: string }[] = [];
  return { calls, warn: (obj, msg) => calls.push({ obj, msg }), debug: () => undefined };
}

/** Пул pg в памяти для `OnecApiCompatibility`: журнал запросов, `UPDATE sync_state` возвращает одну сущность. */
function fakeDb(): { query: pg.Pool['query']; sql: { text: string; params: unknown[] }[]; paused: string | null } {
  const state = {
    sql: [] as { text: string; params: unknown[] }[],
    paused: null as string | null,
    query: ((text: string, params: unknown[] = []) => {
      state.sql.push({ text, params });
      if (text.includes('SET paused = true')) {
        state.paused = String(params[0]);
        return Promise.resolve({ rows: [{ entity: 'products' }], rowCount: 1 });
      }
      if (text.includes('SET paused = false')) {
        const was = state.paused !== null;
        state.paused = null;
        return Promise.resolve({ rows: was ? [{ entity: 'products' }] : [], rowCount: was ? 1 : 0 });
      }
      if (text.includes('SELECT paused_reason')) {
        return Promise.resolve({ rows: state.paused ? [{ reason: state.paused }] : [], rowCount: 0 });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    }) as unknown as pg.Pool['query'],
  };
  return state;
}

describe('П.1: версия расширения ОС_API — минимальная и проверенная', () => {
  it('сравнение по числам: 0.2.9 < 0.2.10 < 0.2.64; не номер версии — null', () => {
    expect(compareOsApiVersions('0.2.9', '0.2.10')).toBe(-1);
    expect(compareOsApiVersions('0.2.64', '0.2.64')).toBe(0);
    expect(compareOsApiVersions('0.3', '0.2.64')).toBe(1);
    expect(compareOsApiVersions('0.2', '0.2.0')).toBe(0);
    expect(compareOsApiVersions('', '0.2.9')).toBeNull();
    expect(compareOsApiVersions('0.2.x', '0.2.9')).toBeNull();
    expect(OSAPI_DEFAULT_MIN_VERSION).toBe('0.2.9');
    expect(OSAPI_DEFAULT_TESTED_VERSION).toBe('0.2.64');
    expect(osApiVersionStatus('0.2.8', '0.2.9', '0.2.64')).toBe('below_min');
    expect(osApiVersionStatus('0.2.9', '0.2.9', '0.2.64')).toBe('ok');
    expect(osApiVersionStatus('0.2.64', '0.2.9', '0.2.64')).toBe('ok');
    expect(osApiVersionStatus('0.2.65', '0.2.9', '0.2.64')).toBe('above_tested');
    expect(osApiVersionStatus('', '0.2.9', '0.2.64')).toBe('unknown');
  });

  it('getHealth: версия в статусе, ниже минимальной/не названа — extensionCompatible=false, выше проверенной — предупреждение один раз', async () => {
    const health = async (v: unknown, log?: ReturnType<typeof warnSpy>) =>
      (
        await new OnecOsApiGateway(osApiTestClient(standardOsApi().on('/ping', { body: pingWith(v) })), undefined, {
          ...(log ? { log } : {}),
        }).getHealth()
      ).body;
    expect(await health('0.2.64')).toMatchObject({
      apiVersion: '1',
      extensionVersion: '0.2.64',
      extensionCompatible: true,
      extensionMinVersion: '0.2.9',
      extensionTestedVersion: '0.2.64',
      osApiVersionStatus: 'ok',
    });
    expect(await health('0.2.7')).toMatchObject({ extensionCompatible: false, osApiVersionStatus: 'below_min' });
    expect(await health(undefined)).toMatchObject({ extensionCompatible: false, osApiVersionStatus: 'unknown' });

    const log = warnSpy();
    const g = new OnecOsApiGateway(
      osApiTestClient(standardOsApi().on('/ping', { body: pingWith('0.2.70') })),
      undefined,
      {
        minVersion: '0.2.9',
        testedVersion: '0.2.64',
        log,
      },
    );
    expect((await g.getHealth()).body).toMatchObject({ extensionCompatible: true, osApiVersionStatus: 'above_tested' });
    await g.getHealth();
    expect(log.calls).toHaveLength(1);
    expect(log.calls[0].obj).toMatchObject({ extensionVersion: '0.2.70', testedVersion: '0.2.64' });
  });

  it('OnecApiCompatibility.check: версия расширения ниже минимальной → пауза (paused_api) с причиной; подходящая — снятие', async () => {
    const db = fakeDb();
    const alerts = {
      onecApiIncompatible: vi.fn(() => Promise.resolve(1)),
      onecApiRestored: vi.fn(() => Promise.resolve(1)),
    };
    const compat = new OnecApiCompatibility(db, { alerts, log: pino({ level: 'silent' }) });
    const g = (v: string) =>
      new OnecOsApiGateway(osApiTestClient(standardOsApi().on('/ping', { body: pingWith(v) })), undefined, {
        minVersion: '0.2.9',
      });
    const paused = await compat.check((await g('0.2.5').getHealth()).body);
    expect(paused?.reason).toMatch(
      /^api_incompatible: версия расширения 1С ОС_API «0\.2\.5» ниже минимальной «0\.2\.9»/,
    );
    expect(db.paused).toBe(paused?.reason);
    expect(alerts.onecApiIncompatible).toHaveBeenCalledWith(
      expect.objectContaining({ apiVersion: '1', extensionVersion: '0.2.5', extensionMinVersion: '0.2.9' }),
    );
    // Версия расширения записывается в sync_node_state (там, где apiVersion).
    expect(db.sql.find((q) => q.text.includes('INSERT INTO sync_node_state'))?.params).toEqual(['pos', '1', '0.2.5']);
    expect(await compat.check((await g('0.2.64').getHealth()).body)).toBeNull();
    expect(db.paused).toBeNull();
    expect(alerts.onecApiRestored).toHaveBeenCalledTimes(1);
    // Режим расширения: поля extensionCompatible нет — проверяется только apiVersion, как раньше.
    expect(await compat.check({ apiVersion: '1', extensionVersion: '0.0.1' })).toBeNull();
  });

  it('OsApiVersionGuard: /ping не чаще TTL, проверка идёт и во время паузы (возобновление), /ping недоступен — решает отметка', async () => {
    const db = fakeDb();
    const compat = new OnecApiCompatibility(db, {});
    let version = '0.2.5';
    let down = false;
    const gw: Pick<OnecGateway, 'getHealth'> = {
      getHealth: async (): Promise<OnecResult<OnecHealth>> => {
        if (down) throw new OnecError('getHealth', 0, 'TRANSPORT', 'нет связи');
        return new OnecOsApiGateway(
          osApiTestClient(standardOsApi().on('/ping', { body: pingWith(version) })),
        ).getHealth();
      },
    };
    const spy = vi.spyOn(gw, 'getHealth');
    let now = 0;
    const log = warnSpy();
    const guard = new OsApiVersionGuard(gw, compat, { ttlMs: 60_000, now: () => now, log });
    expect((await guard.active('products'))?.reason).toMatch(/ниже минимальной/);
    now = 30_000;
    expect(await guard.active('stock')).not.toBeNull();
    expect(spy).toHaveBeenCalledTimes(1);
    version = '0.2.70';
    now = 61_000;
    expect(await guard.active('products')).toBeNull();
    expect(spy).toHaveBeenCalledTimes(2);
    expect(log.calls).toHaveLength(1);
    version = '0.2.1';
    down = true;
    now = 130_000;
    expect(await guard.active('products')).toBeNull();
    expect(spy).toHaveBeenCalledTimes(3);
    // После сбоя /ping не повторяется на каждом задании — не раньше OSAPI_VERSION_CHECK_FAIL_TTL_MS (15 с).
    down = false;
    now = 140_000;
    expect(await guard.active('products')).toBeNull();
    expect(spy).toHaveBeenCalledTimes(3);
    now = 145_000;
    expect((await guard.active('products'))?.reason).toMatch(/0\.2\.1/);
    expect(spy).toHaveBeenCalledTimes(4);
    // Проверка ограничена по времени: getHealth получает signal (повторы клиента не тянут задание на 90 с).
    expect(spy.mock.calls.every((c) => c[0]?.signal instanceof AbortSignal)).toBe(true);
  });

  it('OsApiVersionGuard: /ping висит — проверка обрывается по timeoutMs, задание не ждёт таймауты 1С', async () => {
    const compat = new OnecApiCompatibility(fakeDb(), {});
    const gw: Pick<OnecGateway, 'getHealth'> = {
      getHealth: (opts) =>
        new Promise((_, reject) => {
          opts?.signal?.addEventListener('abort', () => reject(new OnecError('getHealth', 0, 'TRANSPORT', 'таймаут')));
        }),
    };
    const guard = new OsApiVersionGuard(gw, compat, { timeoutMs: 50 });
    const started = Date.now();
    expect(await guard.active('products')).toBeNull();
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('OsApiVersionGuard.writePause: версия ниже минимальной — пауза записи и без строк sync_state; подходящая — нет', async () => {
    // Пул без строк sync_state: UPDATE … paused ничего не меняет, SELECT паузы пуст.
    const empty = { query: () => Promise.resolve({ rows: [], rowCount: 0 }) } as unknown as pg.Pool;
    let version = '0.2.5';
    const gw: Pick<OnecGateway, 'getHealth'> = {
      getHealth: () =>
        new OnecOsApiGateway(osApiTestClient(standardOsApi().on('/ping', { body: pingWith(version) }))).getHealth(),
    };
    let now = 0;
    const guard = new OsApiVersionGuard(gw, new OnecApiCompatibility(empty, {}), { now: () => now });
    expect((await guard.writePause())?.reason).toMatch(/ниже минимальной/);
    version = '0.2.64';
    now = 61_000;
    expect(await guard.writePause()).toBeNull();
  });

  it('env: ONEC_OSAPI_MIN_VERSION/TESTED_VERSION по умолчанию 0.2.9/0.2.64, неверный номер — отказ в старте', () => {
    const c = loadAppConfig(OSAPI_ENV);
    expect(c.ONEC_OSAPI_MIN_VERSION).toBe('0.2.9');
    expect(c.ONEC_OSAPI_TESTED_VERSION).toBe('0.2.64');
    expect(c.ONEC_OSAPI_RECEIVABLES).toBe(false);
    expect(() => loadAppConfig({ ...OSAPI_ENV, ONEC_OSAPI_MIN_VERSION: 'v0.2' })).toThrow(ConfigError);
    expect(() =>
      loadAppConfig({
        ...OSAPI_ENV,
        ONEC_MODE: 'odata_only',
        ONEC_OSAPI_RECEIVABLES: 'true',
      }),
    ).toThrow(ConfigError);
  });

  it('GET /sync/status: версия 1С (полный ответ) — apiVersion, extensionVersion, мин./проверенная и статус в os_api', async () => {
    const pool = {
      query: (text: string) =>
        Promise.resolve({
          rows: text.includes('FROM sync_node_state')
            ? [{ onec_reachable: true, unreachable_since: null, api_version: '1', extension_version: '0.2.70' }]
            : text.includes('onec_outbox') && text.includes('dead')
              ? [{ pending: 0, failed: 0, dead: 0 }]
              : text.includes('onec_outbox')
                ? [{ count: 0, oldest: null }]
                : [],
        }),
    } as unknown as pg.Pool;
    const svc = (config: AppConfig, perms: string[]) =>
      new SyncStatusService(
        pool,
        config,
        DEFAULT_SYNC_API_OPTIONS,
        { effectivePermissions: () => new Set(perms) } as unknown as PermissionCatalog,
        { instance: undefined } as unknown as PgBossService,
      );
    const principal = {} as AuthenticatedPrincipal;
    const full = await svc(loadAppConfig({ ...OSAPI_ENV, ONEC_OSAPI_TESTED_VERSION: '0.2.64' }), [
      'sync.runs.read',
    ]).status(principal);
    expect(full.onecVersion).toEqual({
      apiVersion: '1',
      extensionVersion: '0.2.70',
      minVersion: '0.2.9',
      testedVersion: '0.2.64',
      status: 'above_tested',
    });
    const short = await svc(loadAppConfig(OSAPI_ENV), ['sync.status.read']).status(principal);
    expect(short.onecVersion).toBeUndefined();
  });
});

describe('П.2: долг клиента GET /customers/{id}/balance (ONEC_OSAPI_RECEIVABLES)', () => {
  const t = () =>
    standardOsApi().on(`/customers/${CUSTOMER}/balance`, { body: OSAPI_FIXTURE('customer-balance.json') });

  it('по умолчанию выключено: 501 без запроса в 1С', async () => {
    const tr = t();
    const e = (await new OnecOsApiGateway(osApiTestClient(tr))
      .getCustomerReceivables(CUSTOMER)
      .catch((x: unknown) => x)) as OnecError;
    expect(e.status).toBe(501);
    expect(tr.requests).toHaveLength(0);
  });

  it('включено: только GET /balance; сальдо и метка 1С, просрочки и условий соглашения нет (null), документов нет', async () => {
    const tr = t();
    const g = new OnecOsApiGateway(osApiTestClient(tr), undefined, { receivables: true });
    const res = await g.getCustomerReceivables(CUSTOMER.toUpperCase());
    expect(tr.requests.map((r) => [r.method, r.url])).toEqual([['GET', `${OSAPI_ROOT}/customers/${CUSTOMER}/balance`]]);
    expect(res.body).toEqual({
      customerRef: CUSTOMER,
      snapshotAt: '2026-11-26T09:30:00+06:00',
      balance: '1250.50',
      overdueAmount: null,
      overdueDays: null,
      creditAllowed: null,
      creditLimit: null,
      creditDays: null,
      documents: [],
    });
    const parsed = parseOnecReceivables(res.body, CUSTOMER, {
      receivedAt: new Date('2026-11-26T04:00:00Z'),
      creditTerms: 'absent',
    });
    expect(parsed).toMatchObject({
      balance: '1250.50',
      overdueAmount: null,
      creditAllowed: null,
      creditLimit: null,
      creditDays: null,
      documents: [],
    });
    expect(parsed.snapshotAt.toISOString()).toBe('2026-11-26T03:30:00.000Z');
    // Разбор по контракту расширения (условия обязательны) такой ответ не принимает — fail-closed.
    expect(() => parseOnecReceivables(res.body, CUSTOMER)).toThrow(OnecReceivablesFormatError);
    // А источник «без условий» не может прислать условия.
    expect(() =>
      parseOnecReceivables({ ...res.body, creditAllowed: true }, CUSTOMER, { creditTerms: 'absent' }),
    ).toThrow(OnecReceivablesFormatError);
  });

  it('неизвестный клиент — 404 (снимок не трогается); чужой customerId в ответе — INVALID_RESPONSE', async () => {
    const other = 'd7000000-0000-4000-8000-000000000009';
    const tr = standardOsApi()
      .on(`/customers/${other}/balance`, {
        status: 404,
        body: { error: { code: 'not_found', message: 'Клиент не найден' } },
      })
      .on(`/customers/${CUSTOMER}/balance`, {
        body: { ...(OSAPI_FIXTURE('customer-balance.json') as object), customerId: other },
      });
    const g = new OnecOsApiGateway(osApiTestClient(tr), undefined, { receivables: true });
    expect(((await g.getCustomerReceivables(other).catch((x: unknown) => x)) as OnecError).status).toBe(404);
    expect(((await g.getCustomerReceivables(CUSTOMER).catch((x: unknown) => x)) as OnecError).code).toBe(
      'INVALID_RESPONSE',
    );
    expect(tr.requests.every((r) => r.method === 'GET')).toBe(true);
  });

  it('ссылка запроса: os_api — контрагент (onec_counterparty_ref), иначе onec_ref; прочие режимы — onec_ref и контракт', () => {
    expect(receivablesQuery('os_api', CUSTOMER, COUNTERPARTY)).toEqual({ ref: COUNTERPARTY, creditTerms: 'absent' });
    expect(receivablesQuery('os_api', CUSTOMER, null)).toEqual({ ref: CUSTOMER, creditTerms: 'absent' });
    expect(receivablesQuery('extension', CUSTOMER, COUNTERPARTY)).toEqual({ ref: CUSTOMER, creditTerms: 'required' });
  });

  it('запись снимка без условий соглашения не меняет credit_allowed/credit_limit/credit_days клиента', async () => {
    const sql: string[] = [];
    const client = {
      query: (text: string) => {
        sql.push(text);
        return Promise.resolve({ rows: text.includes('INSERT INTO receivables') ? [{ customer_id: 'x' }] : [] });
      },
    } as unknown as pg.ClientBase;
    const body = (
      await new OnecOsApiGateway(osApiTestClient(t()), undefined, { receivables: true }).getCustomerReceivables(
        CUSTOMER,
      )
    ).body;
    const parsed = parseOnecReceivables(body, CUSTOMER, { creditTerms: 'absent' });
    expect(await writeReceivablesSnapshot(client, '11111111-1111-4111-8111-111111111111', parsed)).toEqual({
      applied: true,
    });
    expect(sql.some((q) => q.includes('UPDATE customers'))).toBe(false);
    expect(sql.some((q) => q.includes('INSERT INTO receivables'))).toBe(true);
  });

  it('правило долга: свежий снимок без просрочки (null) не разрешает долг даже с отсрочкой, лимитом и override', () => {
    const now = new Date('2026-11-26T04:00:00Z');
    const base = {
      canSellOnCredit: true,
      customer: { isRetailDefault: false, hasOnecRef: true, creditAllowed: true, creditLimit: Money.of('100000.00') },
      snapshot: { balance: Money.of('1250.50'), overdueAmount: null, snapshotAt: new Date('2026-11-26T03:59:00Z') },
      openOrdersAmount: Money.ZERO,
      total: Money.of('10.00'),
      now,
      maxAgeMinutes: 60,
      override: true,
    } as const;
    expect(decideCredit(base)).toEqual({ kind: 'refresh_required' });
    expect(decideCredit({ ...base, refresh: 'refreshed' })).toMatchObject({
      kind: 'refused',
      code: 'RECEIVABLES_STALE',
      creditReason: 'stale_snapshot',
    });
  });

  it('конфигурация: ONEC_OSAPI_RECEIVABLES=true включает чтение в шлюзе по ONEC_MODE=os_api', async () => {
    const tr = t();
    const g = createOnecGateway(
      loadAppConfig({ ...OSAPI_ENV, ONEC_OSAPI_RECEIVABLES: 'true' }),
      onecAdapters(loadAppConfig({ ...OSAPI_ENV, ONEC_OSAPI_RECEIVABLES: 'true' }), tr),
    );
    expect((await g.getCustomerReceivables(CUSTOMER)).body.balance).toBe('1250.50');
    const off = createOnecGateway(loadAppConfig(OSAPI_ENV), onecAdapters(loadAppConfig(OSAPI_ENV), t()));
    expect(((await off.getCustomerReceivables(CUSTOMER).catch((x: unknown) => x)) as OnecError).status).toBe(501);
  });
});

describe('П.7: бонусные баллы GET /customers/{id}/bonus (только чтение, метод шлюза)', () => {
  it('остаток и карты клиента; только GET; чужой customerId — INVALID_RESPONSE', async () => {
    const tr = standardOsApi().on(`/customers/${CUSTOMER}/bonus`, { body: OSAPI_FIXTURE('customer-bonus.json') });
    const g = new OnecOsApiGateway(osApiTestClient(tr));
    expect(await g.getCustomerBonus(CUSTOMER)).toEqual({
      customerRef: CUSTOMER,
      balance: '340.00',
      cards: [
        {
          cardRef: 'd7300000-0000-4000-8000-000000000001',
          cardKindRef: 'd7400000-0000-4000-8000-000000000001',
          code: '2000000000017',
          balance: '340.00',
        },
      ],
    });
    expect(tr.requests.map((r) => [r.method, r.url])).toEqual([['GET', `${OSAPI_ROOT}/customers/${CUSTOMER}/bonus`]]);
    const bad = standardOsApi().on(`/customers/${CUSTOMER}/bonus`, {
      body: { customerId: COUNTERPARTY, balance: 1, cards: [] },
    });
    expect(
      (
        (await new OnecOsApiGateway(osApiTestClient(bad))
          .getCustomerBonus(CUSTOMER)
          .catch((x: unknown) => x)) as OnecError
      ).code,
    ).toBe('INVALID_RESPONSE');
    await expect(new OnecOsApiGateway(osApiTestClient(tr)).getCustomerBonus('не-uuid')).rejects.toBeInstanceOf(
      OnecError,
    );
  });
});
