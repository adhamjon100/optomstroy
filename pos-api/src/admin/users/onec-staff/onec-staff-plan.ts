import type { RoleCode } from '../../../users/users.types.js';

/**
 * Сверка сотрудников POS с сотрудниками 1С (`ONEC_OSAPI_STAFF_SYNC`; ОС_API `GET /employees`, Module.bsl 0.2.64
 * `СписокСотрудников`). Чистая функция: решает, кого блокировать, ничего не меняя.
 *
 * Связь — по номеру телефона (`users.phone_e164` = `+996XXXXXXXXX`, номера 1С приведены к тому же виду). Сотрудник 1С
 * «действующий», если он есть в ответе и не «Недействителен»: помеченные на удаление 1С в ответ не включает. Пользователь
 * POS блокируется, если его номера нет ни у одного действующего сотрудника 1С: номер только у недействительных —
 * `inactive`, номера нет совсем (уволен и помечен на удаление, удалён, номер стёрт) — `absent`. Номер у нескольких
 * сотрудников, среди которых есть действующий, — не блокировка (как в шлюзе заказчика: неоднозначность не повод).
 *
 * Защиты (никого не блокировать): пустой ответ или ни одного номера во всём ответе — `empty_response`; больше
 * `maxBlockPercent` % активных сотрудников POS за прогон — `too_many` (тревога). Не блокируются: владелец (`owner`,
 * как `owner_role_reserved` политики целей), пользователь без номера (связать не с чем) и последний активный
 * администратор (`admin`): если блокировка забрала бы всех, один остаётся (`keptLastAdmin`).
 */

export interface OnecStaffEmployee {
  /** Ссылка сотрудника 1С (UUID). */
  readonly ref: string;
  /** «Недействителен» в 1С. */
  readonly inactive: boolean;
  /** Номера `+996XXXXXXXXX`. */
  readonly phones: readonly string[];
}

export interface PosStaffMember {
  readonly id: string;
  readonly phoneE164: string | null;
  readonly roles: readonly RoleCode[];
}

export type StaffBlockReason = 'inactive' | 'absent';

export interface StaffBlockCandidate {
  readonly userId: string;
  readonly reason: StaffBlockReason;
  /** Сотрудник 1С (только `inactive` и только если он один) — `audit_logs.onec_ref`. */
  readonly onecRef: string | null;
  readonly admin: boolean;
}

export interface StaffSyncPlan {
  /** `ok` — блокировать `toBlock`; иначе — никого. */
  readonly status: 'ok' | 'empty_response' | 'too_many';
  readonly toBlock: readonly StaffBlockCandidate[];
  /** Активных сотрудников POS (база процента). */
  readonly activeStaff: number;
  /** Связаны с действующим сотрудником 1С. */
  readonly matched: number;
  /** Без номера — не сверяются. */
  readonly withoutPhone: number;
  /** Владельцы — не сверяются. */
  readonly owners: number;
  /** Последний активный администратор, оставленный вопреки 1С. */
  readonly keptLastAdmin: string | null;
}

export function planOnecStaffSync(
  employees: readonly OnecStaffEmployee[],
  staff: readonly PosStaffMember[],
  opts: { readonly maxBlockPercent: number },
): StaffSyncPlan {
  const base = { activeStaff: staff.length, matched: 0, withoutPhone: 0, owners: 0, keptLastAdmin: null };
  if (employees.length === 0 || !employees.some((e) => e.phones.length > 0)) {
    return { ...base, status: 'empty_response', toBlock: [] };
  }
  const active = new Set<string>();
  const inactiveRefs = new Map<string, Set<string>>();
  for (const e of employees) {
    for (const p of e.phones) {
      if (!e.inactive) active.add(p);
      else inactiveRefs.set(p, (inactiveRefs.get(p) ?? new Set()).add(e.ref));
    }
  }
  let matched = 0;
  let withoutPhone = 0;
  let owners = 0;
  let candidates: StaffBlockCandidate[] = [];
  for (const u of staff) {
    if (u.roles.includes('owner')) {
      owners++;
      continue;
    }
    if (!u.phoneE164) {
      withoutPhone++;
      continue;
    }
    if (active.has(u.phoneE164)) {
      matched++;
      continue;
    }
    const refs = inactiveRefs.get(u.phoneE164);
    candidates.push({
      userId: u.id,
      reason: refs ? 'inactive' : 'absent',
      onecRef: refs?.size === 1 ? ([...refs][0] ?? null) : null,
      admin: u.roles.includes('admin'),
    });
  }
  // Последний активный администратор остаётся (повторная проверка — в транзакции блокировки).
  let keptLastAdmin: string | null = null;
  const admins = staff.filter((u) => u.roles.includes('admin')).length;
  const adminCandidates = candidates.filter((c) => c.admin);
  if (admins > 0 && adminCandidates.length >= admins) {
    keptLastAdmin = adminCandidates[adminCandidates.length - 1]?.userId ?? null;
    candidates = candidates.filter((c) => c.userId !== keptLastAdmin);
  }
  const result = { ...base, matched, withoutPhone, owners, keptLastAdmin, toBlock: candidates };
  if (candidates.length * 100 > opts.maxBlockPercent * staff.length) return { ...result, status: 'too_many' };
  return { ...result, status: 'ok' };
}
