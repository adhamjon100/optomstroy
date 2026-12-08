import pino from 'pino';
import { describe, expect, it } from 'vitest';
import {
  type OnecStaffEmployee,
  planOnecStaffSync,
  type PosStaffMember,
} from '../../src/admin/users/onec-staff/onec-staff-plan.js';
import type { OnecStaffSyncResult } from '../../src/admin/users/onec-staff/onec-staff-sync.service.js';
import { ConfigError, loadAppConfig } from '../../src/common/config/app-config.js';
import { OnecError } from '../../src/integrations/onec/onec-error.js';
import { OnecOsApiGateway, osApiStaffPhone } from '../../src/integrations/onec/onec-osapi.gateway.js';
import type { PgBoss } from 'pg-boss';
import { QUEUES } from '../../src/common/jobs/contracts/queues.js';
import {
  createOnecStaffSyncJob,
  OnecStaffSyncJob,
  unregisterOnecStaffSync,
} from '../../src/jobs/staff/onec-staff-sync.job.js';
import { OSAPI_FIXTURE, OSAPI_ROOT, osApiTestClient, standardOsApi } from '../support/osapi-fake.js';

/**
 * Сравнение с шлюзом заказчика, пункт 4: сотрудники из 1С (`GET /employees`, Module.bsl ОС_API 0.2.64
 * `СписокСотрудников`; только чтение) и блокировка в POS уволенных (`ONEC_OSAPI_STAFF_SYNC`). Данные вымышленные
 * (test/onec/osapi-fixtures/employees.json). Сети и БД нет; блокировка на PostgreSQL —
 * test/admin/onec-staff-sync.admin-spec.ts.
 */

const OSAPI_ENV = {
  MIN_APP_VERSION: 'android=1.2.0,windows=1.2.0',
  DATABASE_URL: 'postgres://env:env@127.0.0.1:5432/env',
  ONEC_MODE: 'os_api',
  ONEC_BASE_URL: 'http://localhost/uk_test',
  ONEC_USER: 'api_test',
  ONEC_PASSWORD: 'test-only', // check-secrets: allow — фиктивное значение теста
  QR_PROVIDER: 'none',
};

const E = (n: number) => `d7500000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const U = (n: number) => `d7700000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const P = (n: number) => `+996700000${String(n).padStart(3, '0')}`;

const emp = (n: number, phones: number[], inactive = false): OnecStaffEmployee => ({
  ref: E(n),
  inactive,
  phones: phones.map(P),
});
const staff = (n: number, phone: number | null, roles: PosStaffMember['roles'] = ['seller']): PosStaffMember => ({
  id: U(n),
  phoneE164: phone === null ? null : P(phone),
  roles,
});

describe('П.4: GET /employees — сотрудники 1С (только чтение)', () => {
  it('разбор по форме Module.bsl 0.2.64: ссылка, «Недействителен», номера +996; только один GET', async () => {
    const tr = standardOsApi().on('/employees', { body: OSAPI_FIXTURE('employees.json') });
    const list = await new OnecOsApiGateway(osApiTestClient(tr)).listEmployees();
    expect(list).toEqual([
      { ref: E(1), inactive: false, phones: [P(101)] },
      { ref: E(2), inactive: true, phones: [P(102), P(112)] },
      { ref: E(3), inactive: false, phones: [] },
      { ref: E(4), inactive: false, phones: [P(104)] },
    ]);
    expect(tr.requests.map((r) => [r.method, r.url])).toEqual([['GET', `${OSAPI_ROOT}/employees`]]);
    // ФИО, должность и подразделение не выходят за шлюз
    expect(JSON.stringify(list)).not.toContain('Тестов');
  });

  it('ответ не по форме — INVALID_RESPONSE всего ответа; 404 (расширение без /employees) — ошибка, не пустой список', async () => {
    for (const body of [
      { items: [{ id: 'не-uuid', inactive: false, phones: [] }] },
      { items: [{ id: E(1), inactive: 'нет', phones: [] }] },
      { items: [{ id: E(1), inactive: false, phones: '996700000101' }] },
      { list: [] },
    ]) {
      const tr = standardOsApi().on('/employees', { body });
      const err = (await new OnecOsApiGateway(osApiTestClient(tr))
        .listEmployees()
        .catch((x: unknown) => x)) as OnecError;
      expect(err).toBeInstanceOf(OnecError);
      expect(err.code).toBe('INVALID_RESPONSE');
    }
    const old = standardOsApi().on('/employees', {
      status: 404,
      body: { error: { code: 'not_found', message: 'Неизвестный путь' } },
    });
    const err = (await new OnecOsApiGateway(osApiTestClient(old))
      .listEmployees()
      .catch((x: unknown) => x)) as OnecError;
    expect(err).toBeInstanceOf(OnecError);
    expect(err.status).toBe(404);
  });

  it('номер Кыргызстана как НомерКыргызстана Module.bsl: 996…, 0…, 9 цифр, пробелы и «+»; прочее — null', () => {
    expect(osApiStaffPhone('996700000101')).toBe('+996700000101');
    expect(osApiStaffPhone('+996 (700) 00-01-01')).toBe('+996700000101');
    expect(osApiStaffPhone('0700000101')).toBe('+996700000101');
    expect(osApiStaffPhone('700000101')).toBe('+996700000101');
    expect(osApiStaffPhone('79001234567')).toBeNull();
    expect(osApiStaffPhone('123')).toBeNull();
    expect(osApiStaffPhone(null)).toBeNull();
  });
});

describe('П.4: сверка сотрудников POS с 1С (planOnecStaffSync)', () => {
  const opts = { maxBlockPercent: 100 };

  it('действующий — оставить; только у недействительного — inactive (ссылка 1С); номера нет — absent', () => {
    const plan = planOnecStaffSync(
      [emp(1, [1]), emp(2, [2], true), emp(3, [9])],
      [staff(1, 1), staff(2, 2), staff(3, 3), staff(4, 4, ['admin']), staff(5, 9, ['admin'])],
      opts,
    );
    expect(plan.status).toBe('ok');
    expect(plan.matched).toBe(2);
    expect(plan.toBlock).toEqual([
      { userId: U(2), reason: 'inactive', onecRef: E(2), admin: false },
      { userId: U(3), reason: 'absent', onecRef: null, admin: false },
      { userId: U(4), reason: 'absent', onecRef: null, admin: true },
    ]);
    expect(plan.keptLastAdmin).toBeNull();
  });

  it('номер у действующего и недействительного сотрудника — не блокировка; у двух недействительных — без ссылки 1С', () => {
    const plan = planOnecStaffSync(
      [emp(1, [1], true), emp(2, [1]), emp(3, [2], true), emp(4, [2], true), emp(5, [7])],
      [staff(1, 1), staff(2, 2)],
      opts,
    );
    expect(plan.toBlock).toEqual([{ userId: U(2), reason: 'inactive', onecRef: null, admin: false }]);
  });

  it('владелец и пользователь без номера не сверяются', () => {
    const plan = planOnecStaffSync([emp(1, [1])], [staff(1, 1), staff(2, 2, ['owner']), staff(3, null)], opts);
    expect(plan.toBlock).toEqual([]);
    expect(plan).toMatchObject({ owners: 1, withoutPhone: 1, matched: 1, status: 'ok' });
  });

  it('последний активный администратор не блокируется, даже если 1С его не знает', () => {
    const plan = planOnecStaffSync([emp(1, [1])], [staff(1, 1), staff(2, 2, ['admin']), staff(3, 3, ['admin'])], opts);
    expect(plan.toBlock.map((c) => c.userId)).toEqual([U(2)]);
    expect(plan.keptLastAdmin).toBe(U(3));
  });

  it('пустой ответ или ни одного номера в ответе — никого (empty_response)', () => {
    for (const list of [[], [emp(1, []), emp(2, [], true)]]) {
      const plan = planOnecStaffSync(list, [staff(1, 1), staff(2, 2)], opts);
      expect(plan.status).toBe('empty_response');
      expect(plan.toBlock).toEqual([]);
    }
  });

  it('больше ONEC_OSAPI_STAFF_MAX_BLOCK_PERCENT % за прогон — too_many; ровно предел — ok', () => {
    const five = [staff(1, 1), staff(2, 2), staff(3, 3), staff(4, 4), staff(5, 5)];
    expect(planOnecStaffSync([emp(1, [1, 2, 3, 4])], five, { maxBlockPercent: 20 }).status).toBe('ok');
    const two = planOnecStaffSync([emp(1, [1, 2, 3])], five, { maxBlockPercent: 20 });
    expect(two.status).toBe('too_many');
    expect(two.toBlock).toHaveLength(2);
  });
});

describe('П.4: задание users.onec_staff_sync', () => {
  const log = pino({ level: 'silent' });

  function fakes(o: { list?: () => Promise<OnecStaffEmployee[]>; paused?: boolean } = {}) {
    const calls = { list: 0, run: [] as unknown[], alerts: [] as unknown[] };
    const runResult = (plan: OnecStaffSyncResult['plan']): OnecStaffSyncResult => ({
      plan,
      outcomes:
        plan.status === 'ok' ? plan.toBlock.map((c) => ({ userId: c.userId, outcome: 'blocked' as const })) : [],
      blocked: plan.status === 'ok' ? plan.toBlock.length : 0,
    });
    const job = new OnecStaffSyncJob({
      source: {
        listEmployees: () => {
          calls.list++;
          return o.list ? o.list() : Promise.resolve([emp(1, [1])]);
        },
      },
      staff: {
        run: (employees, opts) => {
          calls.run.push(employees);
          return Promise.resolve(
            runResult(planOnecStaffSync(employees, [staff(1, 1), staff(2, 2), staff(3, 3)], opts)),
          );
        },
      },
      alerts: {
        onecStaffSyncHalted: (info) => {
          calls.alerts.push(info);
          return Promise.resolve(1);
        },
      },
      pause: { active: () => Promise.resolve(o.paused ? { reason: 'api_incompatible:0.2.1' } : null) },
      maxBlockPercent: 20,
      pollSeconds: 300,
      log,
    });
    return { job, calls };
  }

  it('ошибка 1С — никого не блокирует, сверка не вызывается', async () => {
    const { job, calls } = fakes({
      list: () => Promise.reject(new OnecError('osapi:/employees', 503, 'ONEC_UNAVAILABLE', 'HTTP 503')),
    });
    expect(await job.run()).toMatchObject({ status: 'onec_error' });
    expect(calls.run).toEqual([]);
  });

  it('пауза обмена (несовместимая версия расширения) — 1С не читается', async () => {
    const { job, calls } = fakes({ paused: true });
    expect(await job.run()).toEqual({ status: 'paused' });
    expect(calls.list).toBe(0);
  });

  it('превышена доля — тревога администратору, блокировок нет', async () => {
    const { job, calls } = fakes();
    const r = await job.run();
    expect(r).toMatchObject({ status: 'too_many', candidates: 2, blocked: 0 });
    expect(calls.alerts).toEqual([{ candidates: 2, activeStaff: 3, maxBlockPercent: 20 }]);
  });

  it('обычный прогон — итог без ПДн (только числа)', async () => {
    // 1 из 5 = 20 % — не больше предела
    const ok = new OnecStaffSyncJob({
      source: { listEmployees: () => Promise.resolve([emp(1, [1, 2, 3, 4])]) },
      staff: {
        run: (employees, opts) => {
          const plan = planOnecStaffSync(
            employees,
            [staff(1, 1), staff(2, 2), staff(3, 3), staff(4, 4), staff(5, 5)],
            opts,
          );
          return Promise.resolve({
            plan,
            outcomes: plan.toBlock.map((c) => ({ userId: c.userId, outcome: 'blocked' as const })),
            blocked: plan.toBlock.length,
          });
        },
      },
      alerts: { onecStaffSyncHalted: () => Promise.reject(new Error('не должна вызываться')) },
      maxBlockPercent: 20,
      pollSeconds: 300,
      log,
    });
    const done = await ok.run();
    expect(done).toEqual({
      status: 'ok',
      employees: 1,
      activeStaff: 5,
      matched: 4,
      candidates: 1,
      blocked: 1,
      keptLastAdmin: false,
    });
    expect(JSON.stringify(done)).not.toContain('+996');
  });

  it('сборка: флаг выключен — задания нет; шлюз не ОС_API — задания нет', () => {
    const base = {
      staff: { run: () => Promise.reject(new Error('нет')) },
      alerts: { onecStaffSyncHalted: () => Promise.resolve(0) },
      log,
    };
    const cfg = loadAppConfig(OSAPI_ENV);
    expect(createOnecStaffSyncJob({ ...base, config: cfg, gateway: undefined })).toBeNull();
    const on = loadAppConfig({ ...OSAPI_ENV, ONEC_OSAPI_STAFF_SYNC: 'true' });
    expect(createOnecStaffSyncJob({ ...base, config: on, gateway: undefined })).toBeNull();
    const gw = new OnecOsApiGateway(osApiTestClient(standardOsApi()));
    expect(createOnecStaffSyncJob({ ...base, config: on, gateway: gw })).toBeInstanceOf(OnecStaffSyncJob);
  });
});

describe('П.4: расписание users.onec_staff_sync в pg-boss', () => {
  const Q = QUEUES.usersOnecStaffSync;
  const log = pino({ level: 'silent' });
  function fakeBoss(o: { queue: boolean; schedules: { name: string; key: string }[]; queued: number }) {
    const calls: string[] = [];
    const boss = {
      getQueue: (name: string) => Promise.resolve(o.queue && name === Q ? { name } : null),
      createQueue: (name: string) => {
        calls.push(`createQueue ${name}`);
        return Promise.resolve();
      },
      getSchedules: (name?: string) => Promise.resolve(o.schedules.filter((s) => s.name === name)),
      unschedule: (name: string, key?: string) => {
        calls.push(`unschedule ${name}|${key ?? ''}`);
        return Promise.resolve();
      },
      deleteQueuedJobs: (name: string) => {
        calls.push(`deleteQueuedJobs ${name}`);
        return Promise.resolve(o.queued);
      },
      work: (name: string) => {
        calls.push(`work ${name}`);
        return Promise.resolve('w');
      },
      schedule: (name: string) => {
        calls.push(`schedule ${name}`);
        return Promise.resolve();
      },
    };
    return { boss, calls };
  }

  it('флаг выключен: расписание снимается, ждущие без обработчика задания удаляются', async () => {
    const { boss, calls } = fakeBoss({ queue: true, schedules: [{ name: Q, key: '' }], queued: 120 });
    await unregisterOnecStaffSync(boss as unknown as PgBoss, log);
    expect(calls).toEqual([`unschedule ${Q}|`, `deleteQueuedJobs ${Q}`]);
  });

  it('флаг выключен и очереди нет — ни одного вызова; ошибка pg-boss не прерывает запуск worker', async () => {
    const { boss, calls } = fakeBoss({ queue: false, schedules: [], queued: 0 });
    await unregisterOnecStaffSync(boss as unknown as PgBoss, log);
    expect(calls).toEqual([]);
    const broken = { ...boss, getQueue: () => Promise.reject(new Error('нет БД')) };
    await expect(unregisterOnecStaffSync(broken as unknown as PgBoss, log)).resolves.toBeUndefined();
  });

  it('флаг включён снова: накопленные задания удаляются до обработчика, затем расписание', async () => {
    const { boss, calls } = fakeBoss({ queue: true, schedules: [], queued: 300 });
    const job = new OnecStaffSyncJob({
      source: { listEmployees: () => Promise.resolve([]) },
      staff: { run: () => Promise.reject(new Error('не вызывается')) },
      alerts: { onecStaffSyncHalted: () => Promise.resolve(0) },
      maxBlockPercent: 20,
      pollSeconds: 300,
      log,
    });
    await job.register(boss as unknown as PgBoss);
    expect(calls).toEqual([`deleteQueuedJobs ${Q}`, `work ${Q}`, `schedule ${Q}`]);
  });
});

describe('П.4: конфигурация ONEC_OSAPI_STAFF_SYNC', () => {
  it('по умолчанию выключено, предел 20 %; true вне os_api и предел вне 1…100 — отказ в старте', () => {
    const c = loadAppConfig(OSAPI_ENV);
    expect(c.ONEC_OSAPI_STAFF_SYNC).toBe(false);
    expect(c.ONEC_OSAPI_STAFF_MAX_BLOCK_PERCENT).toBe(20);
    expect(() => loadAppConfig({ ...OSAPI_ENV, ONEC_MODE: 'odata_only', ONEC_OSAPI_STAFF_SYNC: 'true' })).toThrow(
      ConfigError,
    );
    for (const v of ['0', '101']) {
      expect(() => loadAppConfig({ ...OSAPI_ENV, ONEC_OSAPI_STAFF_MAX_BLOCK_PERCENT: v })).toThrow(ConfigError);
    }
  });
});
