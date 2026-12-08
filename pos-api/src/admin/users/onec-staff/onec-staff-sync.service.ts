import { Injectable } from '@nestjs/common';
import { AdminUsersRepository } from '../admin-users.repository.js';
import { AdminUsersService, type SystemBlockOutcome } from '../admin-users.service.js';
import {
  type OnecStaffEmployee,
  planOnecStaffSync,
  type StaffBlockReason,
  type StaffSyncPlan,
} from './onec-staff-plan.js';

/** `app.system` и `after.by` аудита блокировки по 1С. */
export const ONEC_STAFF_SYNC_SYSTEM = 'onec_staff_sync';

/** Причина блокировки (`users.block_reason`, аудит `user.blocked`): видна администратору в карточке. */
export const ONEC_STAFF_BLOCK_REASONS: Readonly<Record<StaffBlockReason, string>> = {
  inactive: 'уволен в 1С: сотрудник недействителен',
  absent: 'уволен в 1С: номера нет у действующих сотрудников',
};

export interface OnecStaffSyncResult {
  readonly plan: StaffSyncPlan;
  /** Итог по каждому кандидату (только при `plan.status = ok`). */
  readonly outcomes: readonly { readonly userId: string; readonly outcome: SystemBlockOutcome }[];
  readonly blocked: number;
}

/**
 * Блокировка в POS сотрудников, уволенных в 1С (`ONEC_OSAPI_STAFF_SYNC`, задание `users.onec_staff_sync`). Список
 * сотрудников 1С даёт вызывающий (`OnecOsApiGateway.listEmployees`, только чтение); здесь — сверка
 * (`planOnecStaffSync`) и блокировка тем же сервисом, что у администратора (`AdminUsersService.blockBySystem`:
 * сессии, ключи, приглашения, аудит). Новых пользователей не создаёт, заблокированных не разблокирует.
 */
@Injectable()
export class OnecStaffSyncService {
  constructor(
    private readonly repo: AdminUsersRepository,
    private readonly users: AdminUsersService,
  ) {}

  async run(
    employees: readonly OnecStaffEmployee[],
    opts: { readonly maxBlockPercent: number },
  ): Promise<OnecStaffSyncResult> {
    const staff = await this.repo.activeStaffForOnecSync();
    const plan = planOnecStaffSync(employees, staff, opts);
    if (plan.status !== 'ok') return { plan, outcomes: [], blocked: 0 };
    const outcomes: { userId: string; outcome: SystemBlockOutcome }[] = [];
    for (const c of plan.toBlock) {
      const outcome = await this.users.blockBySystem(c.userId, {
        reason: ONEC_STAFF_BLOCK_REASONS[c.reason],
        system: ONEC_STAFF_SYNC_SYSTEM,
        onecRef: c.onecRef,
        details: { onecReason: c.reason },
      });
      outcomes.push({ userId: c.userId, outcome });
    }
    return { plan, outcomes, blocked: outcomes.filter((o) => o.outcome === 'blocked').length };
  }
}
