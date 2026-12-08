import { Inject, Injectable } from '@nestjs/common';
import {
  type AuditContext,
  applyAuditGucs,
  auditContextFromRequest,
  systemActor,
} from '../../common/audit/audit-context.js';
import { HelloKeyService } from '../../auth/sessions/hello-key.service.js';
import { AuditService } from '../../common/audit/audit.service.js';
import type { DbExecutor } from '../../common/audit/db-executor.js';
import { AuthStateCache } from '../../common/auth/auth-state.js';
import { CLOCK, type Clock } from '../../common/auth/clock.js';
import { switchSubjectKind, toSubjectKind } from '../../common/auth/subject-kind.js';
import { OtpHmacService } from '../../common/crypto/otp-hmac.service.js';
import { DRIZZLE } from '../../common/db/database.module.js';
import type { RequestWithContext } from '../../common/http/request-context.js';
import { ProblemException } from '../../common/problem-details/problem.exception.js';
import { SessionsRepository } from '../../users/sessions.repository.js';
import { UserProfilesRepository } from '../../users/user-profiles.repository.js';
import { UserRolesRepository } from '../../users/user-roles.repository.js';
import { UsersRepository } from '../../users/users.repository.js';
import type { UserRow } from '../../users/users.types.js';
import { principalOf } from './shared/principal.js';
import { type AdminUserDto, toAdminUserDto } from './admin-user.mapper.js';
import type {
  AdminUsersBlockDto,
  AdminUsersListQuery,
  AdminUsersPinResetDto,
  AdminUsersRolesSetDto,
  AdminUsersUpdateDto,
} from './admin-users.dto.js';
import { type AdminUserRecord, AdminUsersRepository } from './admin-users.repository.js';
import { AdminAuthzService } from './shared/admin-authz.service.js';
import { AdminCursorCodec } from './shared/cursor.js';
import { verifiedStepUp } from './shared/step-up.guard.js';
import {
  canAssignRole,
  canBlock,
  canLogoutAll,
  canResetPin,
  canUpdateProfile,
  canViewTarget,
  isAdminActor,
  type PolicyActor,
  type PolicyTarget,
} from './shared/target-policy.js';

type Req = RequestWithContext & { ip?: string };

export function policyTarget(r: Pick<AdminUserRecord, 'id' | 'kind' | 'status' | 'role'>): PolicyTarget {
  return { id: r.id, kind: r.kind, status: r.status, roles: r.role ? [r.role] : [] };
}

function reasonRequired(reason: string | undefined): string {
  const r = reason?.trim() ?? '';
  if (r.length < 5) {
    throw new ProblemException('VALIDATION_FAILED', {
      status: 400,
      detail: 'Укажите причину (не короче 5 символов).',
      errors: [
        { field: 'reason', rule: 'reason_required', message: 'Причина обязательна (≥ 5 символов, 11 SEC-076).' },
      ],
    });
  }
  return r;
}

/**
 * Администрирование пользователей (08 §4.18.1–§4.18.3, §4.18.9; RM-D-006): список/карточка, изменение ФИО,
 * роли, блокировка, отзыв сессий, сброс PIN. Права — RbacGuard (permissions.yaml, deny by default), step-up —
 * AdminStepUpGuard, ограничения целей — target-policy.ts (11 SEC-040, SEC-043; ядро §21 п. 3). Каждое изменение —
 * одна транзакция READ COMMITTED: `applyAuditGucs` первым оператором, аудит — последним (07 §9.3).
 * Технический пользователь планшета магазина (`kind=kiosk`) в списке не показывается (репозиторий), а любая операция
 * над ним, включая карточку, — `403 kiosk_target` + `authz.denied` (ADR-115 п. 19; 11 SEC-142).
 */
@Injectable()
export class AdminUsersService {
  private readonly cursor: AdminCursorCodec;

  constructor(
    @Inject(DRIZZLE) private readonly db: DbExecutor,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly repo: AdminUsersRepository,
    private readonly users: UsersRepository,
    private readonly roles: UserRolesRepository,
    private readonly profiles: UserProfilesRepository,
    private readonly sessions: SessionsRepository,
    private readonly audit: AuditService,
    private readonly authz: AdminAuthzService,
    private readonly authState: AuthStateCache,
    private readonly helloKeys: HelloKeyService,
    hmac: OtpHmacService,
  ) {
    this.cursor = new AdminCursorCodec(hmac, 'admin_users');
  }

  async list(req: Req, q: AdminUsersListQuery) {
    const viewer = principalOf(req);
    const limit = q.limit ?? 50;
    const after = this.cursor.decode(q.cursor);
    const rows = await this.repo.list({ q: q.q, role: q.role, status: q.status, kind: q.kind }, after, limit + 1);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const admin = isAdminActor(viewer);
    return {
      items: page.map((r) => toAdminUserDto(r, admin)),
      nextCursor:
        rows.length > limit && last
          ? this.cursor.encode({ createdAt: last.createdAt.toISOString(), id: last.id })
          : null,
      hasMore: rows.length > limit,
      asOf: this.clock.now().toISOString(),
    };
  }

  async get(req: Req, id: string): Promise<AdminUserDto> {
    const viewer = principalOf(req);
    const record = await this.load(id);
    await this.authz.enforce(req, canViewTarget(policyTarget(record)), 'users.read', id);
    return toAdminUserDto(record, isAdminActor(viewer));
  }

  /** `PATCH /admin/users/{id}`: только `fullName` с проверкой `rowVersion` (08 §4.18.1). */
  async update(req: Req, id: string, body: AdminUsersUpdateDto): Promise<AdminUserDto> {
    const actor = principalOf(req);
    const record = await this.load(id);
    await this.authz.enforce(req, canUpdateProfile(actor, policyTarget(record)), 'users.manage', id);
    const ctx = auditContextFromRequest(req);
    await this.db.transaction(async (tx) => {
      await applyAuditGucs(tx, ctx);
      await this.repo.lockUser(id, tx);
      const profile = await this.profiles.findByUserId(id, tx);
      const current = profile?.rowVersion ?? 0;
      if (current !== body.rowVersion) throw this.versionConflict(record, current);
      if (body.fullName === undefined || body.fullName === profile?.fullName) return;
      if (profile) {
        const updated = await this.profiles.update(id, { fullName: body.fullName }, body.rowVersion, tx);
        if (!updated) throw this.versionConflict(record, current);
      } else {
        await this.profiles.create({ userId: id, fullName: body.fullName }, tx);
      }
      await this.audit.write(
        ctx,
        {
          action: 'user.updated',
          entityType: 'user',
          entityId: id,
          before: { fullName: profile?.fullName ?? null },
          after: { fullName: body.fullName },
          stepUpMethod: verifiedStepUp(req)?.method ?? null,
        },
        tx,
      );
    });
    return toAdminUserDto(await this.load(id), isAdminActor(actor));
  }

  /**
   * `PUT /admin/users/{id}/roles` (08 §4.18.2): полная замена набора ролей (R1 — одна роль), `permissions_version++`
   * (старые access → `TOKEN_STALE`), уведомление цели, аудит `user.role_changed` с причиной. Повтор того же набора →
   * 200 без изменений. Клиент → сотрудник (SEC-136 п. 4): `kind=staff`, сессии клиента отзываются (SEC-014).
   * Планшет магазина (`kind=kiosk`) сотрудником не становится никогда: политика отвечает `403 kiosk_target`, а в
   * транзакции вид цели разбирается исчерпывающе — `kiosk` и вид вне перечня → отказ (11 SEC-142, ADR-115 п. 19).
   */
  async setRoles(req: Req, id: string, body: AdminUsersRolesSetDto): Promise<AdminUserDto> {
    const actor = principalOf(req);
    const record = await this.load(id);
    const role = body.roles[0];
    await this.authz.enforce(req, canAssignRole(actor, policyTarget(record), role), 'users.roles.assign', id);
    if (record.role === role && record.kind === 'staff') return toAdminUserDto(record, isAdminActor(actor));
    const reason = reasonRequired(body.reason);
    const ctx = auditContextFromRequest(req);
    const revoked = await this.db.transaction(async (tx) => {
      await applyAuditGucs(tx, ctx);
      const user = await this.repo.lockUser(id, tx);
      if (!user) throw notFound();
      // Клиент → сотрудник; планшет (kind=kiosk) и вид вне перечня — отказ до любых изменений (11 SEC-142).
      const toStaff = switchSubjectKind(toSubjectKind(user.kind), {
        staff: () => false,
        customer: () => true,
        kiosk: () => {
          throw kioskTarget();
        },
      });
      if (!(await this.repo.bumpRowVersion(id, body.rowVersion, tx))) {
        throw this.versionConflict(record, record.rowVersion);
      }
      const before = await this.roles.activeRoleCodes(id, tx);
      await this.roles.assignRole(id, role, actor.userId, tx);
      let revokedIds: string[] = [];
      if (toStaff) {
        await this.repo.setKind(id, 'staff', tx);
        revokedIds = await this.sessions.revokeAllForUser(id, 'role_changed', {}, tx);
      }
      const version = await this.users.bumpPermissionsVersion(id, tx);
      await this.repo.notify(
        [id],
        {
          title: 'Роль изменена',
          body: 'Администратор изменил вашу роль. Права обновятся автоматически.',
          dedupeKey: `user.role_changed:${id}:${version ?? 0}`,
          payload: { roles: [role] },
        },
        tx,
      );
      await this.audit.write(
        ctx,
        {
          action: 'user.role_changed',
          entityType: 'user',
          entityId: id,
          before: { roles: before, kind: user.kind },
          after: { roles: [role], kind: 'staff', permissionsVersion: version, revokedSessions: revokedIds.length },
          reason,
          stepUpMethod: verifiedStepUp(req)?.method ?? null,
        },
        tx,
      );
      return revokedIds;
    });
    this.invalidate(id, revoked);
    return toAdminUserDto(await this.load(id), isAdminActor(actor));
  }

  /**
   * `POST /admin/users/{id}/block` (08 §4.18.3): `blocked:true` → `status=blocked`, все сессии отозваны
   * (`revoke_reason=blocked`), живые ключи Windows Hello отозваны (`hello_keys.revoke_reason=blocked`, ADR-116;
   * блокировка шире `logout-all` администратором, который ключи уже отзывает), действующие приглашения номера
   * аннулированы, `permissions_version++`; `blocked:false` → `active` (ключи не возвращаются: включить заново — SCR-42).
   * Повтор с тем же значением → 200 без изменений. Причина обязательна (SEC-076).
   */
  async block(req: Req, id: string, body: AdminUsersBlockDto): Promise<AdminUserDto> {
    const actor = principalOf(req);
    const record = await this.load(id);
    await this.authz.enforce(req, canBlock(actor, policyTarget(record)), 'users.manage', id);
    const target = body.blocked ? 'blocked' : 'active';
    if (body.blocked ? record.status === 'blocked' : record.status !== 'blocked') {
      return toAdminUserDto(record, isAdminActor(actor));
    }
    const reason = reasonRequired(body.reason);
    const ctx = auditContextFromRequest(req);
    const revoked = await this.db.transaction(async (tx) => {
      await applyAuditGucs(tx, ctx);
      const user = await this.repo.lockUser(id, tx);
      if (!user) throw notFound();
      await this.users.setStatus(
        id,
        target,
        body.blocked
          ? { blockedByUserId: actor.userId, blockReason: reason, at: this.clock.now() }
          : { at: this.clock.now() },
        tx,
      );
      const access = body.blocked ? await this.revokeAccess(id, user, ctx, tx) : NO_REVOKE;
      await this.audit.write(
        ctx,
        {
          action: body.blocked ? 'user.blocked' : 'user.unblocked',
          entityType: 'user',
          entityId: id,
          before: { status: user.status },
          after: { status: target, ...revokeSummary(access) },
          reason,
          stepUpMethod: verifiedStepUp(req)?.method ?? null,
        },
        tx,
      );
      return access.sessionIds;
    });
    this.invalidate(id, revoked);
    return toAdminUserDto(await this.load(id), isAdminActor(actor));
  }

  /**
   * Блокировка системой (не администратором): сотрудник уволен в 1С (`ONEC_OSAPI_STAFF_SYNC`, задание
   * `users.onec_staff_sync`). Те же последствия, что у `POST /admin/users/{id}/block` (`revokeAccess`: сессии, ключи
   * Windows Hello, приглашения номера, `permissions_version++`) и аудит `user.blocked` с причиной; актор — система
   * (`app.system`, `blocked_by_user_id = NULL`). Разблокировки системой нет — только администратором.
   * Отказы без изменений (в транзакции, под блокировкой строки): цель не `kind=staff`, не `active`, с ролью `owner`
   * (как `owner_role_reserved` политики целей) и последний активный `admin` (строки прочих активных администраторов
   * блокируются `FOR UPDATE` — параллельная блокировка администратором не оставит систему без администратора).
   */
  async blockBySystem(id: string, input: SystemBlockInput): Promise<SystemBlockOutcome> {
    const reason = input.reason.trim();
    if (reason.length < 5) throw new Error('blockBySystem: причина короче 5 символов (11 SEC-076)');
    const ctx = systemActor(input.system);
    const result = await this.db.transaction(async (tx) => {
      await applyAuditGucs(tx, ctx);
      const user = await this.repo.lockUser(id, tx);
      if (!user) return { outcome: 'not_found' as const };
      if (user.kind !== 'staff') return { outcome: 'not_staff' as const };
      if (user.status !== 'active') return { outcome: 'not_active' as const };
      const roles = await this.roles.activeRoleCodes(id, tx);
      if (roles.includes('owner')) return { outcome: 'owner' as const };
      if (roles.includes('admin') && (await this.repo.lockOtherActiveAdmins(id, tx)) === 0) {
        return { outcome: 'last_admin' as const };
      }
      await this.users.setStatus(
        id,
        'blocked',
        { blockedByUserId: null, blockReason: reason, at: this.clock.now() },
        tx,
      );
      const access = await this.revokeAccess(id, user, ctx, tx);
      await this.audit.write(
        ctx,
        {
          action: 'user.blocked',
          entityType: 'user',
          entityId: id,
          ...(input.onecRef ? { onecRef: input.onecRef } : {}),
          before: { status: user.status },
          after: { status: 'blocked', by: input.system, ...revokeSummary(access), ...input.details },
          reason,
        },
        tx,
      );
      return { outcome: 'blocked' as const, sessionIds: access.sessionIds };
    });
    if (result.outcome === 'blocked') this.invalidate(id, result.sessionIds);
    return result.outcome;
  }

  /**
   * `POST /admin/users/{id}/logout-all` (08 §4.18.3): отзыв всех сессий цели и её живых ключей Windows Hello
   * (`logout_all`; 08 §4.18.3 `[ВЫВОД: как POST /auth/logout-all]`, ADR-116); аудит `session.revoked` и
   * `auth.biometrics.disabled` на каждый ключ.
   */
  async logoutAll(req: Req, id: string): Promise<void> {
    const actor = principalOf(req);
    const record = await this.load(id);
    await this.authz.enforce(req, canLogoutAll(actor, policyTarget(record)), 'session.revoke.any', id);
    const ctx = auditContextFromRequest(req);
    const revoked = await this.db.transaction(async (tx) => {
      await applyAuditGucs(tx, ctx);
      const ids = await this.sessions.revokeAllForUser(id, 'admin', {}, tx);
      const keys = await this.helloKeys.revoke({ userId: id }, 'logout_all', ctx, tx);
      await this.audit.write(
        ctx,
        {
          action: 'session.revoked',
          entityType: 'user',
          entityId: id,
          after: { scope: 'all', revokedSessions: ids.length, revokedHelloKeys: keys.length, by: 'admin' },
          reason: 'logout-all администратором',
          stepUpMethod: verifiedStepUp(req)?.method ?? null,
        },
        tx,
      );
      return ids;
    });
    this.invalidate(id, revoked);
  }

  /**
   * `DELETE /admin/users/{id}/pin` (08 §4.18.9): `app_pins` удаляется (снимаются счётчик и `PIN_LOCKED`); сессии не
   * отзываются; живые ключи Windows Hello пользователя отзываются (`hello_keys.revoke_reason=pin_reset`, ADR-116):
   * ключ без PIN не живёт (08 §4.3.5 `hello_key_active`, включение — только при заданном PIN); повтор → 204 (аудит
   * `auth.pin.reset` и отзыв — только при фактическом удалении).
   */
  async resetPin(req: Req, id: string, body: AdminUsersPinResetDto): Promise<void> {
    const actor = principalOf(req);
    const record = await this.load(id);
    await this.authz.enforce(req, canResetPin(actor, policyTarget(record)), 'users.pin.reset', id);
    const ctx = auditContextFromRequest(req);
    await this.db.transaction(async (tx) => {
      await applyAuditGucs(tx, ctx);
      const deleted = await this.repo.deletePin(id, tx);
      if (!deleted) return;
      const keys = await this.helloKeys.revoke({ userId: id }, 'pin_reset', ctx, tx);
      await this.audit.write(
        ctx,
        {
          action: 'auth.pin.reset',
          entityType: 'user',
          entityId: id,
          after: { pinSet: false, ...(keys.length > 0 ? { revokedHelloKeys: keys.length } : {}) },
          reason: body.reason.trim(),
          stepUpMethod: verifiedStepUp(req)?.method ?? null,
        },
        tx,
      );
    });
  }

  /**
   * Отзыв доступа заблокированного (08 §4.18.3): все сессии (`revoke_reason=blocked`), живые ключи Windows Hello
   * (ADR-116), действующие приглашения номера, `permissions_version++`. Общий для блокировки администратором и системой.
   */
  private async revokeAccess(id: string, user: UserRow, ctx: AuditContext, tx: DbExecutor): Promise<RevokedAccess> {
    const sessionIds = await this.sessions.revokeAllForUser(id, 'blocked', {}, tx);
    const helloKeys = (await this.helloKeys.revoke({ userId: id }, 'blocked', ctx, tx)).length;
    const invitations = user.phoneE164
      ? (await this.repo.revokePendingInvitationsForPhone(user.phoneE164, tx)).length
      : 0;
    await this.users.bumpPermissionsVersion(id, tx);
    return { sessionIds, helloKeys, invitations };
  }

  async load(id: string): Promise<AdminUserRecord> {
    const r = await this.repo.findRecord(id);
    if (!r) throw notFound();
    return r;
  }

  private versionConflict(record: AdminUserRecord, current: number): ProblemException {
    return new ProblemException('VERSION_CONFLICT', {
      detail: 'Данные пользователя изменились. Обновите карточку.',
      current: { rowVersion: current, roles: record.role ? [record.role] : [], status: record.status },
    });
  }

  private invalidate(userId: string, sessionIds: readonly string[]): void {
    this.authState.invalidateUser(userId);
    for (const sid of sessionIds) this.authState.invalidateSession(sid);
  }
}

/** Блокировка системой (`blockBySystem`). */
export interface SystemBlockInput {
  /** Причина в `users.block_reason` и аудите (≥ 5 символов, 11 SEC-076). */
  readonly reason: string;
  /** Системный процесс (`app.system`, `after.by` аудита). */
  readonly system: string;
  /** Ссылка 1С основания (сотрудник) — `audit_logs.onec_ref`. */
  readonly onecRef?: string | null;
  /** Дополнительные поля `after` аудита (без ПДн). */
  readonly details?: Readonly<Record<string, unknown>>;
}

export type SystemBlockOutcome = 'blocked' | 'not_found' | 'not_staff' | 'not_active' | 'owner' | 'last_admin';

interface RevokedAccess {
  readonly sessionIds: string[];
  readonly helloKeys: number;
  readonly invitations: number;
}

const NO_REVOKE: RevokedAccess = { sessionIds: [], helloKeys: 0, invitations: 0 };

function revokeSummary(a: RevokedAccess): Record<string, number> {
  return {
    revokedSessions: a.sessionIds.length,
    revokedInvitations: a.invitations,
    ...(a.helloKeys > 0 ? { revokedHelloKeys: a.helloKeys } : {}),
  };
}

function notFound(): ProblemException {
  return new ProblemException('NOT_FOUND', { detail: 'Пользователь не найден.' });
}

/** Цель `kind=kiosk` в транзакции (защита за политикой целей; 11 SEC-142). */
function kioskTarget(): ProblemException {
  return new ProblemException('FORBIDDEN', {
    detail: 'Планшет магазина управляется в разделе «Планшеты магазина».',
    reason: 'kiosk_target',
  });
}

export type { PolicyActor };
