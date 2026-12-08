import { isIP } from 'node:net';
import { z } from 'zod';
import { parsePlatformVersions, VersionListFormatError } from '../app-version/version-policy.js';

/**
 * Схема переменных окружения pos-api / pos-worker (RM-C-005, RM-C-009).
 * Имена и значения по умолчанию — канонический перечень 16_DEPLOYMENT_PLAN §4.3 (пример `.env.example`);
 * имён вне 16 §4.3 в коде нет (RM-C-009 п. 3). Секреты задаются только через `X_FILE` (см. env-file.loader.ts):
 * ключ схемы — имя без суффикса (`DATABASE_URL` ← `DATABASE_URL_FILE`).
 *
 * Не входят в схему (не читаются процессом api/worker): уровень compose/образов/хоста — `API_TAG`, `BACKUP_TAG`,
 * `POSTGRES_USER`, `POSTGRES_DB`, `POSTGRES_PASSWORD_FILE`, `BACKUP_*`, `RCLONE_CONFIG_FILE`, `PGPASSWORD_FILE`,
 * `WG_*`; R2 — `FACE_SCAN_*` (16 §4.3 «Граница R1 / R2»).
 *
 * Обязательность на этапе C: `DATABASE_URL`, `MIN_APP_VERSION`, а при `APP_ENV=staging|prod` — `PUBLIC_BASE_URL`.
 * Секреты и параметры, которые начнут читать модули этапов D–F (JWT, OTP, SMSPro, 1С), объявлены
 * необязательными; модуль-потребитель проверяет их наличие при своей инициализации.
 */

const bool = (def: boolean) => z.stringbool().default(def);
const int = (def: number, min = 0, max = Number.MAX_SAFE_INTEGER) =>
  z.coerce.number().int().min(min).max(max).default(def);
const str = (def: string) => z.string().default(def);
const optStr = () => z.string().optional();
/** Секрет: значение приходит из файла `<ИМЯ>_FILE`. */
const secret = () => z.string().min(1).optional();
const cron = (def: string) =>
  z
    .string()
    .regex(/^\S+(\s+\S+){4,5}$/, 'ожидается cron-выражение из 5–6 полей')
    .default(def);

const platformVersions = z.string().superRefine((v, ctx) => {
  try {
    parsePlatformVersions(v);
  } catch (e) {
    ctx.addIssue({ code: 'custom', message: e instanceof VersionListFormatError ? e.message : 'неверный формат' });
  }
});

/** IP-адрес или подсеть `адрес/префикс` (IPv4/IPv6) — для списков allowlist. */
function isIpOrCidr(v: string): boolean {
  const [addr, prefix, ...rest] = v.split('/');
  if (rest.length > 0) return false;
  const family = isIP(addr ?? '');
  if (family === 0) return false;
  if (prefix === undefined) return true;
  if (!/^\d{1,3}$/.test(prefix)) return false;
  const n = Number(prefix); // money-double: allow — длина префикса сети, не сумма
  return n >= 0 && n <= (family === 4 ? 32 : 128);
}

/** Адрес этого же сервера (`localhost`, `127.0.0.1`…, `::1`): трафик не выходит за пределы машины (ADR-126). */
export function isLoopbackUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const h = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return h === 'localhost' || h === '::1' || /^127(\.\d{1,3}){3}$/.test(h);
  } catch {
    return false;
  }
}

/** Номер версии расширения ОС_API (`0.2.64`): от двух до четырёх чисел через точку. */
const osApiVersionText = (def: string) =>
  z
    .string()
    .trim()
    .regex(/^\d{1,5}(\.\d{1,5}){1,3}$/, 'ожидается номер версии вида 0.2.64')
    .default(def);

const UUID_TEXT_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Список UUID через запятую (`ONEC_OSAPI_PRICE_TYPES`, `ONEC_OSAPI_WAREHOUSES`): пусто → `[]`, нижний регистр. */
export function parseUuidList(v: string | undefined): string[] {
  return (v ?? '')
    .split(',')
    .map((x) => x.trim().toLowerCase())
    .filter((x) => x !== '');
}

const uuidList = () =>
  z
    .string()
    .optional()
    .refine((v) => parseUuidList(v).every((x) => UUID_TEXT_RE.test(x)), 'ожидается список UUID через запятую');

export const APP_ENVS = ['dev', 'staging', 'prod'] as const;
/**
 * Общеизвестный тестовый код OTP демо (ADR-109, ADR-113; `docs/customer/WEB_DEMO_INSTRUCTION.md`): только `APP_ENV=dev`
 * и демо. При `APP_ENV=staging` — отказ в старте, при `prod` тестовый код запрещён вообще (ADR-124, OPS-027).
 */
export const DEMO_OTP_TEST_CODE = '246810';
export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
/** `AUTH_BIO_ALLOW_WEAK` (16 §4.3): кому разрешён уровень W Android — никому, только покупателям, всем. */
export const AUTH_BIO_ALLOW_WEAK_VALUES = ['off', 'customer', 'all'] as const;
/** `AUTH_WINDOWS_HELLO_KEY` (16 §4.3): ключ Windows Hello — выключен, только личная установка, всем. */
export const AUTH_WINDOWS_HELLO_KEY_VALUES = ['off', 'personal', 'all'] as const;

export const envShape = {
  // --- Общие и платформа ---
  APP_ENV: z.enum(APP_ENVS).default('dev'),
  PUBLIC_BASE_URL: z.url().optional(),
  LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
  TZ: optStr(),
  WORKERS_ENABLED: bool(false),
  APP_READ_ONLY: bool(false),
  CORS_ALLOWED_ORIGINS: optStr(),
  OPENAPI_PUBLIC: bool(false),
  MIN_APP_VERSION: platformVersions,
  RECOMMENDED_APP_VERSION: platformVersions.optional(),
  CUSTOMER_SELF_SERVICE: bool(true),
  // Планшет магазина (P-002, ADR-115; 16 §4.3): флаг режима не зависит от CUSTOMER_SELF_SERVICE; список IP/CIDR через
  // запятую разбирает потребитель (пусто — проверки нет), как SMSPRO_DLR_ALLOWED_IPS.
  KIOSK_MODE: bool(false),
  KIOSK_ALLOWED_CIDRS: optStr(),
  RECEIVABLES_MAX_AGE_MIN: int(60, 1),

  // --- Процесс (установка на Windows Server без Docker; 16 §4.3) ---
  // Адрес и порт HTTP pos-api: по умолчанию как в Docker-комплекте (0.0.0.0:3000 внутри контейнера); на Windows —
  // 127.0.0.1, наружу только через Apache. Только IP-литерал: имя `localhost` в Windows может дать ::1.
  API_HOST: z.union([z.ipv4(), z.ipv6()]).default('0.0.0.0'),
  API_PORT: int(3000, 1, 65535),
  // Служба Windows (OptomstroySvc.exe) просит остановиться закрытием stdin: при true api и worker по концу stdin
  // выполняют ту же штатную остановку, что по SIGTERM. По умолчанию выключено — stdin не читается.
  POS_SHUTDOWN_ON_STDIN_EOF: bool(false),

  // --- База данных ---
  DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//, 'ожидается строка подключения postgres://…'),
  DB_MIGRATOR_PASSWORD: secret(),

  // --- Аутентификация, OTP, PIN ---
  JWT_PRIVATE_KEY: secret(),
  JWT_PUBLIC_KEY: secret(),
  JWT_KEY_ID: optStr(),
  OTP_HMAC_SECRET: secret(),
  OTP_HMAC_SECRET_VERSION: int(1, 1),
  PIN_PEPPER: secret(),
  PIN_PEPPER_VERSION: int(1, 1),
  SESSION_IDLE_LOCK_MINUTES: int(30, 1),
  AUTH_OTP_TEST_MODE: bool(false),
  AUTH_OTP_TEST_PHONES: optStr(),
  AUTH_OTP_TEST_CODE: optStr(),
  OTP_GLOBAL_PER_MIN: int(60, 1),
  OTP_PROVIDER: z.enum(['internal', 'smspro']).default('internal'),
  OTP_TTL_SECONDS: int(300, 30),
  OTP_RESEND_COOLDOWN_SECONDS: int(60, 1),
  OTP_MAX_VERIFY_ATTEMPTS: int(5, 1),
  OTP_MAX_SENDS_PER_PHONE_15M: int(3, 1),
  OTP_MAX_SENDS_PER_PHONE_24H: int(10, 1),
  OTP_MAX_SENDS_PER_IP_10M: int(20, 1),
  OTP_MAX_SENDS_PER_IP_24H: int(100, 1),
  OTP_MAX_SENDS_PER_DEVICE_10M: int(5, 1),
  OTP_MAX_SENDS_PER_DEVICE_24H: int(20, 1),
  OTP_LOCK_AFTER_LOCKED_CODES: int(3, 1),
  OTP_PHONE_PAUSE_MINUTES: int(30, 1),
  OTP_RESEND_ON_DLR_FAILED: bool(true),
  AUTH_ACCESS_TTL_SECONDS: int(900, 60),
  AUTH_REFRESH_TTL_STAFF_DAYS: int(7, 1),
  AUTH_REFRESH_TTL_CUSTOMER_DAYS: int(30, 1),
  AUTH_REFRESH_TTL_KIOSK_DAYS: int(180, 1),
  AUTH_REFRESH_IDLE_STAFF_HOURS: int(24, 1),
  AUTH_REFRESH_IDLE_CUSTOMER_DAYS: int(14, 1),
  AUTH_REFRESH_IDLE_KIOSK_DAYS: int(7, 1),
  AUTH_REFRESH_GRACE_SECONDS: int(30, 0),
  AUTH_BACKGROUND_LOCK_MINUTES: int(5, 0),
  AUTH_BIO_AUTO_PROMPT: bool(true),
  // Вход по лицу (15 ADR-116; 16 §4.3, DEPLOY-055): только env, не app_settings — ослабляющий переключатель меняется
  // выкладкой. Уровень W Android (Class 2, без криптопривязки; 09 BIO-030…BIO-033, 11 RR-9): off | customer | all;
  // срок разблокировки лицом без PIN — 1…24 ч (больше 24 — отказ в старте, 09 BIO-031). Ключ Windows Hello без PIN
  // приложения (W2; 09 BIO-038…BIO-041): off | personal | all — принимает и проверяет сервер W2 (пакет LF-2-06).
  AUTH_BIO_ALLOW_WEAK: z.enum(AUTH_BIO_ALLOW_WEAK_VALUES).default('off'),
  AUTH_BIO_WEAK_REAUTH_HOURS: int(24, 1, 24),
  AUTH_WINDOWS_HELLO_KEY: z.enum(AUTH_WINDOWS_HELLO_KEY_VALUES).default('off'),
  AUTH_NOTIFY_OLD_PHONE: bool(false),
  PIN_MIN_LENGTH_STAFF: int(6, 4),
  PIN_MAX_ATTEMPTS: int(5, 1),

  // --- SMSPro ---
  SMS_PROVIDER: z.enum(['smspro', 'fake']).optional(),
  SMSPRO_BASE_URL: z.url().default('https://smspro.nikita.kg/api'),
  SMSPRO_LOGIN: secret(),
  SMSPRO_PASSWORD: secret(),
  SMSPRO_SENDER: optStr(),
  SMSPRO_TEST_FLAG: bool(false),
  SMS_STAGING_ALLOWED_PHONES: optStr(),
  SMSPRO_TIMEOUT_MS: int(15000, 1000),
  SMSPRO_RETRY_MAX: int(3, 0),
  SMSPRO_DLR_MODE: z.enum(['poll', 'push']).default('poll'),
  SMSPRO_DLR_ALLOWED_IPS: optStr(),
  SMSPRO_BALANCE_POLL_MINUTES: int(15, 1),
  SMSPRO_BALANCE_ALERT_SOM: int(300, 0),
  SMSPRO_CB_OPEN_MINUTES: int(5, 1),
  SMSPRO_DEF_PRECHECK: bool(false),
  // 09 SMS-025, 12 T-SMS-017: шаблон без `{code}` — ошибка конфигурации (иначе SMS ушла бы без кода).
  SMS_OTP_TEMPLATE: z
    .string()
    .includes('{code}', { message: 'шаблон должен содержать {code}' })
    .default('Kod: {code}. Optomstroy'),
  SMSPRO_OTP_API_KEY: secret(),

  // --- Регистрация, приглашения ---
  INVITATION_TTL_DAYS: int(30, 1),
  INVITE_SMS: bool(false),
  REGISTRATION_SECOND_OTP: bool(false),

  // --- 1С ---
  // `os_api` — существующий HTTP-сервис 1С «ОС_API» (расширение шлюза), только чтение (ADR-126).
  ONEC_MODE: z.enum(['extension', 'odata_only', 'fixtures', 'os_api']).default('fixtures'),
  ONEC_BASE_URL: z.url().optional(),
  ONEC_ODATA_PATH: str('odata/standard.odata'),
  ONEC_HS_PATH: optStr(),
  ONEC_USER: secret(),
  ONEC_PASSWORD: secret(),
  ONEC_HS_USER: secret(),
  ONEC_HS_PASSWORD: secret(),
  ONEC_HS_TOKEN: secret(),
  ONEC_CA_CERT: secret(),
  ONEC_TIMEOUT_MS: int(30000, 1000),
  ONEC_SYNC_CHECK_TIMEOUT_MS: int(6000, 500),
  ONEC_SYNC_PAGE_SIZE: int(1000, 200, 2000),
  ONEC_MAX_CONCURRENCY: int(2, 1),
  ONEC_ODATA_WRITE_ENABLED: bool(false),
  ONEC_ODATA_WRITE_USER: secret(),
  ONEC_ODATA_WRITE_PASSWORD: secret(),
  ONEC_INBOUND_ENABLED: bool(false),
  ONEC_INBOUND_ALLOWED_IPS: optStr(),
  MANUAL_ORDER_SLA_MIN: int(60, 1),
  // ОС_API (ADR-126, только при ONEC_MODE=os_api): путь сервиса от корня публикации `ONEC_BASE_URL`, виды цен и
  // склады остатков (UUID через запятую; пусто — все не удалённые виды цен / все склады), период перечитки, с.
  ONEC_OSAPI_PATH: str('hs/os/api/v1'),
  ONEC_OSAPI_PRICE_TYPES: uuidList(),
  ONEC_OSAPI_WAREHOUSES: uuidList(),
  ONEC_OSAPI_POLL_SECONDS: int(300, 60, 3600).refine((v) => v % 60 === 0, 'ожидается число секунд, кратное 60'),
  // Запись заказов в 1С через ОС_API (решение владельца 25.11.2026): только `order/create`, только черновиком
  // (`POST /orders` с `post:false`, `reserve:false`); только при ONEC_MODE=os_api. Клиент заказа без ссылки 1С и без
  // единственного совпадения по телефону — `ONEC_OSAPI_DEFAULT_CUSTOMER` (UUID контрагента «розничный покупатель»).
  ONEC_OSAPI_WRITE_ORDERS: bool(false),
  ONEC_OSAPI_DEFAULT_CUSTOMER: z
    .string()
    .optional()
    .refine((v) => v === undefined || v.trim() === '' || UUID_TEXT_RE.test(v.trim()), 'ожидается UUID'),
  // Версия расширения ОС_API (`GET /ping` → `extensionVersion`): ниже минимальной — обмен приостанавливается
  // (`paused_api`, как несовместимый API расширения); выше проверенной — предупреждение, работа продолжается.
  // Минимальная — 0.2.9: на ней проверены все методы, которые читает POS (копия исходника расширения 0.2.9).
  ONEC_OSAPI_MIN_VERSION: osApiVersionText('0.2.9'),
  ONEC_OSAPI_TESTED_VERSION: osApiVersionText('0.2.64'),
  // Долг клиента через ОС_API (`GET /customers/{id}/balance`, только чтение): по запросу при продаже в долг и в
  // карточке клиента. Просрочки в ответе нет — снимок неполон, продажа в долг по нему не разрешается.
  ONEC_OSAPI_RECEIVABLES: bool(false),
  // Меньше нагрузки на 1С (только чтение, `changedSince` ОС_API): каталог — инкремент товаров и групп читает
  // `GET /items?changedSince=` (только изменённые), полная перечитка `/items` со сверкой удалённых — раз в
  // ONEC_OSAPI_FULL_RELOAD_HOURS; статусы заказов — `GET /orders?changedSince=` и `GET /orders/{id}` только по
  // изменённым, ещё не подтверждённым и проведённым, но не отгруженным (накладная и чек ККМ не меняют дату изменения
  // заказа), полный обход — раз в те же часы. Цены и остатки — как прежде, полным срезом.
  ONEC_OSAPI_ITEMS_CHANGED_SINCE: bool(false),
  ONEC_OSAPI_ORDERS_CHANGED_SINCE: bool(false),
  ONEC_OSAPI_FULL_RELOAD_HOURS: int(6, 1, 168),
  // Склад черновика, если у склада POS нет ссылки 1С, а в ONEC_OSAPI_WAREHOUSES несколько складов: первый склад
  // списка, где по реплике остатков POS (`available`) хватает всех строк; иначе заказ ждёт оформления, как прежде.
  ONEC_OSAPI_AUTO_WAREHOUSE: bool(false),
  // Сотрудники из 1С (только чтение `GET /employees`): пользователь POS (сотрудник) связывается с сотрудником 1С по
  // номеру телефона; если в успешном ответе 1С его номера нет ни у одного действующего сотрудника (уволен, помечен
  // на удаление, «Недействителен»), пользователь POS блокируется, как блокировкой администратором (сессии отзываются,
  // аудит `user.blocked` с причиной «уволен в 1С»). Разблокировка и создание пользователей — только администратором.
  // Прогон — раз в ONEC_OSAPI_POLL_SECONDS. Больше ONEC_OSAPI_STAFF_MAX_BLOCK_PERCENT % сотрудников за прогон —
  // тревога, никто не блокируется.
  ONEC_OSAPI_STAFF_SYNC: bool(false),
  ONEC_OSAPI_STAFF_MAX_BLOCK_PERCENT: int(20, 1, 100),

  // --- Синхронизация ---
  SYNC_STOCK_CRON: cron('*/10 * * * *'),
  SYNC_PRICES_CRON: cron('*/15 * * * *'),
  SYNC_ORDER_STATUS_CRON: cron('*/5 * * * *'),
  SYNC_MASTER_CRON: cron('*/30 * * * *'),
  SYNC_IMAGES_CRON: cron('30 2 * * *'),
  SYNC_RECONCILE_CRON: cron('0 4 * * 0'),
  SYNC_NIGHT_WINDOW: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/, 'ожидается HH:MM-HH:MM')
    .default('01:00-06:00'),
  SALES_HISTORY_MONTHS: int(12, 1),
  SYNC_COUNT_CHECK_CRON: cron('30 3 * * *'),
  SYNC_ALERT_UNREACHABLE_MIN: int(10, 1),
  OUTBOX_MAX_ATTEMPTS: int(20, 1),
  OUTBOX_MAX_AGE_HOURS: int(24, 1),

  // --- Платежи, долги, возвраты ---
  DEBT_PAYMENTS_FROM_POS: bool(false),
  RETURNS_FROM_POS_ENABLED: bool(false),
  // ADR-123 (P-004): `bank` — QR напрямую от банка через наш сервер; `bakai` — устаревший синоним `bank`
  // (принимается, внутри приводится к `bank`, при старте — предупреждение `configWarnings`). Коды хранения и
  // контрактов не меняются: `payments.qr_provider = 'bakai'`, `QrInfo.provider = 'bakai'`, `qr_bakai` (qr-provider.ts).
  QR_PROVIDER: z
    .enum(['onec', 'none', 'bank', 'bakai'])
    .default('onec')
    .transform((v): 'onec' | 'none' | 'bank' => (v === 'bakai' ? 'bank' : v)),
  // Адаптер банка за портом PaymentProvider (ADR-123): пока только `sandbox` — песочница банка (встроена в pos-api);
  // адаптер настоящего банка — после Q-381/Q-382/Q-014. `sandbox` при APP_ENV=prod — отказ в старте.
  BANK_QR_ADAPTER: z.enum(['sandbox']).default('sandbox'),
  // Параметры адаптера настоящего банка — [НЕ ПОДТВЕРЖДЕНО: Q-381, Q-382]: имена условные, песочница их не читает.
  BANK_QR_API_BASE_URL: z.url().optional(),
  BANK_QR_MERCHANT_ID: optStr(),
  BANK_QR_API_KEY: secret(),
  QR_ONEC_POLL_SECONDS: int(5, 1),
  QR_TTL_MINUTES: int(15, 1),
  QR_WEBHOOK_ENABLED: bool(false),
  QR_WEBHOOK_SECRET: secret(),
  QR_WEBHOOK_PUBLIC_KEY: secret(),
  QR_WEBHOOK_ALLOWED_IPS: optStr(),

  // --- Фото ---
  MEDIA_DIR: str('/data/media'),
  MEDIA_MAX_SOURCE_PX: int(1600, 100),

  // --- Мониторинг ---
  HEALTHCHECKS_PING_URL: secret(),
} as const;

/** Имена-ключи схемы (без суффикса `_FILE`) — для загрузчика *_FILE и проверки «имён вне 16 §4.3 нет». */
export const ENV_KEYS = Object.keys(envShape) as readonly (keyof typeof envShape)[];

/** Ключи, которые 16 §4.3 задаёт только как секрет-файл (`<ИМЯ>_FILE`). */
export const SECRET_ENV_KEYS = [
  'DATABASE_URL',
  'DB_MIGRATOR_PASSWORD',
  'JWT_PRIVATE_KEY',
  'JWT_PUBLIC_KEY',
  'OTP_HMAC_SECRET',
  'PIN_PEPPER',
  'SMSPRO_LOGIN',
  'SMSPRO_PASSWORD',
  'SMSPRO_OTP_API_KEY',
  'ONEC_USER',
  'ONEC_PASSWORD',
  'ONEC_HS_USER',
  'ONEC_HS_PASSWORD',
  'ONEC_HS_TOKEN',
  'ONEC_CA_CERT',
  'ONEC_ODATA_WRITE_USER',
  'ONEC_ODATA_WRITE_PASSWORD',
  'QR_WEBHOOK_SECRET',
  'QR_WEBHOOK_PUBLIC_KEY',
  'BANK_QR_API_KEY',
  'HEALTHCHECKS_PING_URL',
] as const satisfies readonly (keyof typeof envShape)[];

/**
 * Межпеременные правила отказа в старте (16 §4.3, OPS-027, 11 SEC-056, SEC-061, SEC-135; 05 ONEC-060).
 */
export const envSchema = z.object(envShape).superRefine((env, ctx) => {
  const fail = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
  const prod = env.APP_ENV === 'prod';
  if (env.APP_ENV !== 'dev' && env.PUBLIC_BASE_URL === undefined) {
    fail('PUBLIC_BASE_URL', `обязательна при APP_ENV=${env.APP_ENV}`);
  }
  if (env.APP_ENV !== 'dev' && (env.AUTH_OTP_TEST_PHONES ?? '').split(',').some((p) => p.trim() === '*'))
    fail('AUTH_OTP_TEST_PHONES', 'значение «*» (любой номер) разрешено только при APP_ENV=dev (ADR-109)');
  if (prod) {
    if (env.ONEC_MODE === 'fixtures') fail('ONEC_MODE', 'fixtures запрещён при APP_ENV=prod (OPS-027)');
    if (env.SMS_PROVIDER === 'fake') fail('SMS_PROVIDER', 'fake запрещён при APP_ENV=prod (OPS-027)');
    if (env.AUTH_OTP_TEST_MODE) fail('AUTH_OTP_TEST_MODE', 'true запрещено при APP_ENV=prod (OPS-027)');
    if (env.AUTH_OTP_TEST_PHONES !== undefined)
      fail('AUTH_OTP_TEST_PHONES', 'должна быть пустой при APP_ENV=prod (OPS-027)');
    if (env.AUTH_OTP_TEST_CODE !== undefined)
      fail('AUTH_OTP_TEST_CODE', 'должна быть пустой при APP_ENV=prod (OPS-027)');
    if (env.SMSPRO_TEST_FLAG) fail('SMSPRO_TEST_FLAG', 'true запрещено при APP_ENV=prod');
    if (env.LOG_LEVEL === 'debug' || env.LOG_LEVEL === 'trace')
      fail('LOG_LEVEL', 'debug/trace запрещены при APP_ENV=prod (SEC-061)');
    if (env.CORS_ALLOWED_ORIGINS?.split(',').some((o) => o.trim() === '*')) {
      fail('CORS_ALLOWED_ORIGINS', '«*» запрещено при APP_ENV=prod (SEC-056)');
    }
    if (env.OPENAPI_PUBLIC) fail('OPENAPI_PUBLIC', 'true запрещено при APP_ENV=prod (16 §4.3: только тестовый контур)');
    if (env.SMSPRO_BASE_URL.startsWith('http://'))
      fail('SMSPRO_BASE_URL', 'http:// запрещён при APP_ENV=prod (SEC-056)');
  }
  // Временная запись через OData (05 ONEC-028; 16 §4.3): только при ONEC_MODE=odata_only и только с отдельной
  // учётной записью pos_odata_write из секретов; иначе — отказ в старте (ревью C-MJ-02).
  if (env.ONEC_ODATA_WRITE_ENABLED) {
    if (env.ONEC_MODE !== 'odata_only') {
      fail('ONEC_ODATA_WRITE_ENABLED', 'true допустимо только при ONEC_MODE=odata_only (05 ONEC-028, 16 §4.3)');
    }
    if (env.ONEC_ODATA_WRITE_USER === undefined)
      fail('ONEC_ODATA_WRITE_USER', 'обязательна (ONEC_ODATA_WRITE_USER_FILE) при ONEC_ODATA_WRITE_ENABLED=true');
    if (env.ONEC_ODATA_WRITE_PASSWORD === undefined)
      fail(
        'ONEC_ODATA_WRITE_PASSWORD',
        'обязательна (ONEC_ODATA_WRITE_PASSWORD_FILE) при ONEC_ODATA_WRITE_ENABLED=true',
      );
  }
  if (env.SMS_STAGING_ALLOWED_PHONES !== undefined && env.APP_ENV !== 'staging') {
    fail('SMS_STAGING_ALLOWED_PHONES', 'допускается только при APP_ENV=staging (09 §5.8)');
  }
  // ADR-124 п. 4 (AC-ADR-124 (3)): при настоящем шлюзе SMSPro тестовый код OTP выключен — вход только кодом из SMS.
  // При prod те же переменные отвергает правило OPS-027 выше (одна ошибка на переменную).
  if (!prod && env.SMS_PROVIDER === 'smspro') {
    if (env.AUTH_OTP_TEST_MODE) {
      fail('AUTH_OTP_TEST_MODE', 'true запрещено при SMS_PROVIDER=smspro: тестовый код — только с fake (ADR-124)');
    }
    if (env.AUTH_OTP_TEST_CODE !== undefined) {
      fail('AUTH_OTP_TEST_CODE', 'должна быть пустой при SMS_PROVIDER=smspro (ADR-124)');
    }
  }
  // Общеизвестный код демо 246810 (ADR-109, ADR-113) — только dev и демо; на стенде и в рабочем контуре — нет (ADR-124).
  if (env.APP_ENV === 'staging' && env.AUTH_OTP_TEST_CODE === DEMO_OTP_TEST_CODE) {
    fail('AUTH_OTP_TEST_CODE', 'код демо запрещён при APP_ENV=staging — задайте свой случайный код (ADR-124)');
  }
  // Вебхук банка (ADR-123; 11 SEC-135; 08 §4.9.5): только при QR_PROVIDER=bank (синоним bakai); без секрета подписи
  // и без IP-allowlist — отказ в старте. Асимметричная подпись (QR_WEBHOOK_PUBLIC_KEY) — [НЕ ПОДТВЕРЖДЕНО: Q-382]:
  // проверка в коде пока только HMAC, поэтому одного открытого ключа мало.
  if (env.QR_WEBHOOK_ENABLED && env.QR_PROVIDER !== 'bank') {
    fail('QR_WEBHOOK_ENABLED', 'true допустимо только при QR_PROVIDER=bank (ADR-123; 11 SEC-135)');
  }
  if (env.QR_WEBHOOK_ENABLED && env.QR_WEBHOOK_SECRET === undefined) {
    fail(
      'QR_WEBHOOK_SECRET',
      env.QR_WEBHOOK_PUBLIC_KEY !== undefined
        ? 'обязательна (QR_WEBHOOK_SECRET_FILE) при QR_WEBHOOK_ENABLED=true: задан только QR_WEBHOOK_PUBLIC_KEY_FILE, ' +
            'а проверка асимметричной подписи банка не реализована — алгоритм банка [НЕ ПОДТВЕРЖДЕНО: Q-382]; ' +
            'сейчас вебхук проверяется только HMAC-SHA256 с секретом'
        : 'обязательна (QR_WEBHOOK_SECRET_FILE) при QR_WEBHOOK_ENABLED=true — без секрета подписи вебхук не включается',
    );
  }
  if (env.QR_WEBHOOK_ENABLED && env.QR_WEBHOOK_ALLOWED_IPS === undefined) {
    fail('QR_WEBHOOK_ALLOWED_IPS', 'обязательна при QR_WEBHOOK_ENABLED=true');
  }
  if (env.QR_WEBHOOK_ALLOWED_IPS !== undefined) {
    const bad = env.QR_WEBHOOK_ALLOWED_IPS.split(',')
      .map((x) => x.trim())
      .filter((x) => x !== '' && !isIpOrCidr(x));
    if (bad.length > 0) fail('QR_WEBHOOK_ALLOWED_IPS', 'ожидается список IP или IP/префикс через запятую');
  }
  if (prod && env.QR_PROVIDER === 'bank' && env.BANK_QR_ADAPTER === 'sandbox') {
    fail('BANK_QR_ADAPTER', 'sandbox (песочница банка) запрещён при APP_ENV=prod (ADR-123)');
  }
  if (env.QR_PROVIDER === 'onec' && env.ONEC_MODE === 'odata_only') {
    fail('QR_PROVIDER', 'onec требует ONEC_MODE=extension (или fixtures на тестовом контуре)');
  }
  // ADR-126: ОС_API — только чтение; вход — Basic пользователя публикации (ONEC_USER_FILE/ONEC_PASSWORD_FILE).
  if (env.ONEC_MODE === 'os_api') {
    if (env.ONEC_BASE_URL === undefined)
      fail(
        'ONEC_BASE_URL',
        'обязательна при ONEC_MODE=os_api — корень публикации 1С (например http://localhost/<база>)',
      );
    if (env.ONEC_USER === undefined) fail('ONEC_USER', 'обязательна (ONEC_USER_FILE) при ONEC_MODE=os_api');
    if (env.ONEC_PASSWORD === undefined) fail('ONEC_PASSWORD', 'обязательна (ONEC_PASSWORD_FILE) при ONEC_MODE=os_api');
    if (env.QR_PROVIDER === 'onec') {
      fail(
        'QR_PROVIDER',
        'onec недопустим при ONEC_MODE=os_api: QR-оплаты через 1С в ОС_API нет (ADR-126) — bank или none',
      );
    }
    if (
      env.ONEC_BASE_URL !== undefined &&
      env.ONEC_BASE_URL.startsWith('http://') &&
      env.APP_ENV !== 'dev' &&
      !isLoopbackUrl(env.ONEC_BASE_URL)
    ) {
      fail(
        'ONEC_BASE_URL',
        'http:// при ONEC_MODE=os_api допустим только для адреса этого сервера (localhost/127.0.0.1)',
      );
    }
  }
  // Запись заказов черновиком через ОС_API (решение владельца 25.11.2026) — только в режиме os_api.
  if (env.ONEC_OSAPI_WRITE_ORDERS && env.ONEC_MODE !== 'os_api') {
    fail('ONEC_OSAPI_WRITE_ORDERS', 'true допустимо только при ONEC_MODE=os_api (запись заказов черновиком в ОС_API)');
  }
  if (env.ONEC_OSAPI_RECEIVABLES && env.ONEC_MODE !== 'os_api') {
    fail('ONEC_OSAPI_RECEIVABLES', 'true допустимо только при ONEC_MODE=os_api (долг клиента из ОС_API)');
  }
  for (const key of [
    'ONEC_OSAPI_ITEMS_CHANGED_SINCE',
    'ONEC_OSAPI_ORDERS_CHANGED_SINCE',
    'ONEC_OSAPI_AUTO_WAREHOUSE',
    'ONEC_OSAPI_STAFF_SYNC',
  ] as const) {
    if (env[key] && env.ONEC_MODE !== 'os_api') fail(key, 'true допустимо только при ONEC_MODE=os_api');
  }
  if (env.QR_PROVIDER === 'onec' && env.ONEC_INBOUND_ENABLED) {
    fail('QR_PROVIDER', 'onec несовместим с ONEC_INBOUND_ENABLED=true (вариант C-2, 05 ONEC-065)');
  }
  if (env.ONEC_INBOUND_ENABLED && env.ONEC_INBOUND_ALLOWED_IPS === undefined) {
    fail('ONEC_INBOUND_ALLOWED_IPS', 'обязательна при ONEC_INBOUND_ENABLED=true (05 ONEC-060)');
  }
  if (env.ONEC_INBOUND_ENABLED && env.ONEC_MODE !== 'extension') {
    fail('ONEC_INBOUND_ENABLED', 'true допустимо только при ONEC_MODE=extension');
  }
  if (env.SMSPRO_DLR_MODE === 'push' && env.SMSPRO_DLR_ALLOWED_IPS === undefined) {
    fail('SMSPRO_DLR_ALLOWED_IPS', 'обязательна при SMSPRO_DLR_MODE=push');
  }
});

export type Env = z.infer<typeof envSchema>;
