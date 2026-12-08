import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OnecStaffEmployee } from '../../src/admin/users/onec-staff/onec-staff-plan.js';
import {
  ONEC_STAFF_BLOCK_REASONS,
  OnecStaffSyncService,
} from '../../src/admin/users/onec-staff/onec-staff-sync.service.js';
import { AdminUsersService } from '../../src/admin/users/admin-users.service.js';
import { type Actor, AdminTestApp } from './support/admin-app.js';

/**
 * Сравнение с шлюзом заказчика, пункт 4 (`ONEC_OSAPI_STAFF_SYNC`): блокировка в POS сотрудников, уволенных в 1С, тем
 * же сервисом, что у администратора (`AdminUsersService.blockBySystem`), на одноразовом PostgreSQL. Список сотрудников
 * 1С — вымышленный, по форме Module.bsl 0.2.64 `СписокСотрудников` (после `OnecOsApiGateway.listEmployees`).
 */

const E = (n: number) => `d7500000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('users.onec_staff_sync: блокировка уволенных в 1С (только чтение 1С)', () => {
  const t = new AdminTestApp();
  let admin: Actor;
  let owner: Actor;
  let svc: OnecStaffSyncService;
  let users: AdminUsersService;

  beforeAll(async () => {
    await t.start('onec_staff_sync_e2e');
    admin = await t.actor('admin');
    owner = await t.actor('owner');
    svc = t.app.get(OnecStaffSyncService);
    users = t.app.get(AdminUsersService);
  });

  afterAll(async () => {
    await t.stop();
  });

  const userRow = async (id: string) =>
    (
      await t.q<{ status: string; block_reason: string | null; blocked_by_user_id: string | null }>(
        'SELECT status, block_reason, blocked_by_user_id FROM users WHERE id = $1',
        [id],
      )
    )[0];

  it('недействительный и отсутствующий в 1С — блокировка: сессии отозваны, аудит «уволен в 1С» от системы; владелец и действующий — нет', async () => {
    const keep = await t.actor('seller');
    const fired = await t.actor('cashier');
    const gone = await t.actor('senior_seller');
    const employees: OnecStaffEmployee[] = [
      { ref: E(1), inactive: false, phones: [keep.phone, admin.phone] },
      { ref: E(2), inactive: true, phones: [fired.phone] },
    ];
    const r = await svc.run(employees, { maxBlockPercent: 100 });
    expect(r.plan.status).toBe('ok');
    expect(r.outcomes).toEqual([
      { userId: fired.userId, outcome: 'blocked' },
      { userId: gone.userId, outcome: 'blocked' },
    ]);
    expect(await userRow(fired.userId)).toEqual({
      status: 'blocked',
      block_reason: ONEC_STAFF_BLOCK_REASONS.inactive,
      blocked_by_user_id: null,
    });
    expect((await userRow(gone.userId))?.block_reason).toBe(ONEC_STAFF_BLOCK_REASONS.absent);
    expect((await userRow(keep.userId))?.status).toBe('active');
    expect((await userRow(owner.userId))?.status).toBe('active');
    expect((await t.req('get', '/admin/users', fired)).body.code).toBe('SESSION_REVOKED');
    const audit = (await t.auditRows('user.blocked', fired.userId)).filter((a) => a.level === 'app');
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      actor_user_id: null,
      reason: ONEC_STAFF_BLOCK_REASONS.inactive,
      before: { status: 'active' },
      after: { status: 'blocked', by: 'onec_staff_sync', onecReason: 'inactive', revokedSessions: 1 },
    });
    expect(audit[0]?.reason).toContain('уволен в 1С');
    const ref = await t.q<{ onec_ref: string | null }>(
      "SELECT onec_ref FROM audit_logs WHERE action = 'user.blocked' AND entity_id = $1 AND level = 'app'",
      [fired.userId],
    );
    expect(ref[0]?.onec_ref).toBe(E(2));
  });

  it('разблокировки системой нет: сотрудник снова действующий в 1С — пользователь остаётся заблокированным', async () => {
    const back = await t.actor('seller');
    await svc.run([{ ref: E(1), inactive: false, phones: [admin.phone] }], { maxBlockPercent: 100 });
    expect((await userRow(back.userId))?.status).toBe('blocked');
    await svc.run([{ ref: E(1), inactive: false, phones: [admin.phone, back.phone] }], { maxBlockPercent: 100 });
    expect((await userRow(back.userId))?.status).toBe('blocked');
    expect((await t.auditRows('user.unblocked', back.userId)).length).toBe(0);
  });

  it('пустой ответ и превышение доли — никого; новых пользователей не создаёт', async () => {
    const s1 = await t.actor('seller');
    const before = Number((await t.q<{ n: string }>('SELECT count(*) AS n FROM users'))[0]?.n);
    const empty = await svc.run([], { maxBlockPercent: 100 });
    expect(empty.plan.status).toBe('empty_response');
    const many = await svc.run([{ ref: E(9), inactive: false, phones: ['+996700999999'] }], { maxBlockPercent: 20 });
    expect(many.plan.status).toBe('too_many');
    expect(many.blocked).toBe(0);
    expect((await userRow(s1.userId))?.status).toBe('active');
    expect((await userRow(admin.userId))?.status).toBe('active');
    expect(Number((await t.q<{ n: string }>('SELECT count(*) AS n FROM users'))[0]?.n)).toBe(before);
  });

  it('blockBySystem: последний активный администратор, владелец, клиент — отказ без изменений; второй администратор — блокируется', async () => {
    const input = { reason: ONEC_STAFF_BLOCK_REASONS.absent, system: 'onec_staff_sync' };
    expect(await users.blockBySystem(admin.userId, input)).toBe('last_admin');
    expect(await users.blockBySystem(owner.userId, input)).toBe('owner');
    const customer = await t.actor('customer');
    expect(await users.blockBySystem(customer.userId, input)).toBe('not_staff');
    const admin2 = await t.actor('admin');
    expect(await users.blockBySystem(admin2.userId, input)).toBe('blocked');
    expect(await users.blockBySystem(admin2.userId, input)).toBe('not_active');
    expect(await users.blockBySystem(admin.userId, input)).toBe('last_admin');
    expect((await userRow(admin.userId))?.status).toBe('active');
  });
});
