// #659 7A：隔离 PostgreSQL 18 公网运维 MFA 验收脚本。
// 边界：只接受回环地址上的一次性专用库 qingdan_mfa_ci；只使用纯合成数据；
// 依赖已完成迁移与 API 构建（apps/api/dist）；不自建集群、不改权限或历史迁移；
// 不输出连接串、凭据、验证器密钥、恢复码、密文或原始数据库错误。
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { createRequire } from "node:module";

const TEST_DATABASE = "qingdan_mfa_ci";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const REJECT_MESSAGE =
  "developer-mfa-pg: 拒绝运行：QINGDAN_MFA_TEST_DB 必须指向回环地址上的专用一次性库 qingdan_mfa_ci";

function isLoopbackHost(hostname) {
  const host = String(hostname ?? "")
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return LOOPBACK_HOSTS.has(host);
}

function parseGuardedConnectionString(raw) {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") return null;
  if (!isLoopbackHost(url.hostname)) return null;
  if (url.pathname !== `/${TEST_DATABASE}`) return null;
  // 防止查询参数覆盖连接目标（pg 连接串支持 host/hostaddr/database/dbname 等键）。
  for (const key of url.searchParams.keys()) {
    if (["host", "hostaddr", "database", "dbname"].includes(key.toLowerCase())) return null;
  }
  return url;
}

const connectionUrl = parseGuardedConnectionString(process.env.QINGDAN_MFA_TEST_DB);
if (!connectionUrl) {
  console.error(REJECT_MESSAGE);
  process.exit(1);
}

const clients = [];
const createdAccountIds = [];
let ownerClient = null;

function fail(code) {
  const error = new Error(code);
  error.name = "MfaPgFailure";
  error.code = code;
  throw error;
}

function ensure(condition, code) {
  if (!condition) fail(code);
}

function sameTimestamp(left, right) {
  if (left === null || left === undefined || right === null || right === undefined) {
    return (left ?? null) === (right ?? null);
  }
  return new Date(left).getTime() === new Date(right).getTime();
}

function sqlClientFor(client) {
  return {
    async query(sql, params) {
      const result =
        params === undefined ? await client.query(sql) : await client.query(sql, params);
      return { rows: result.rows };
    },
  };
}

async function openClient(Client) {
  const client = new Client({ connectionString: connectionUrl.toString() });
  clients.push(client);
  await client.connect();
  return client;
}

async function withOwnerTx(fn) {
  await ownerClient.query("BEGIN");
  try {
    const value = await fn(sqlClientFor(ownerClient));
    await ownerClient.query("COMMIT");
    return value;
  } catch (error) {
    await ownerClient.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

async function withAppTx(client, fn) {
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL ROLE qingdan_app");
    const value = await fn(sqlClientFor(client), client);
    await client.query("COMMIT");
    return value;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

async function appQueryError(client, sql, params) {
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL ROLE qingdan_app");
    try {
      await (params === undefined ? client.query(sql) : client.query(sql, params));
    } catch (error) {
      return { error };
    }
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
  }
  return { error: null };
}

async function expectAppDenied(client, sql, params, code) {
  const { error } = await appQueryError(client, sql, params);
  ensure(error !== null && error.code === "42501", code);
}

async function cleanup() {
  if (!ownerClient || createdAccountIds.length === 0) return;
  await ownerClient.query(
    "DELETE FROM public.admin_session WHERE account_id = ANY($1::uuid[])",
    [createdAccountIds],
  );
  await ownerClient.query(
    "DELETE FROM public.admin_account WHERE id = ANY($1::uuid[])",
    [createdAccountIds],
  );
}

const MFA_TABLES = [
  "admin_mfa_state",
  "admin_mfa_initialization",
  "admin_mfa_enrollment",
  "admin_mfa_challenge",
  "admin_mfa_recovery_code",
  "admin_mfa_security_event",
  "admin_mfa_device",
  "admin_mfa_source_throttle",
];

const APP_FUNCTIONS = [
  "public.developer_mfa_advance_credential_version(uuid,integer)",
  "public.developer_mfa_create_challenge(text,uuid,integer,text,text)",
  "public.developer_mfa_validate_challenge(text,uuid,integer,text,text,boolean)",
  "public.developer_mfa_fail_challenge(text,uuid,text,text)",
  "public.developer_mfa_cancel_challenge(text,uuid,text)",
  "public.developer_mfa_set_pending_enrollment(text,uuid,integer,text,text,integer,integer)",
  "public.developer_mfa_complete_enrollment(text,uuid,integer,text,bigint,text[],text)",
  "public.developer_mfa_consume_enrollment_ack(text,uuid,integer,text)",
  "public.developer_mfa_claim_totp_step(uuid,integer,bigint)",
  "public.developer_mfa_fail_account_attempt(uuid)",
  "public.developer_auth_source_gate(text,integer,integer)",
  "public.developer_auth_source_fail(text,integer)",
  "public.developer_mfa_record_password_failure(uuid)",
  "public.developer_mfa_consume_recovery_code(uuid,uuid,integer,text,text,text)",
  "public.developer_mfa_replace_recovery_codes(uuid,uuid,text[])",
  "public.developer_mfa_verify_session(uuid,uuid,integer,text)",
  "public.developer_mfa_touch_session(uuid,uuid,boolean)",
  "public.developer_mfa_logout_all(uuid,uuid)",
];

const RESTRICTED_FUNCTIONS = [
  "public.developer_mfa_issue_initial_credential(uuid,integer)",
  "public.developer_mfa_controlled_reset(uuid,integer)",
];

const PROTECTED_ACCOUNT_COLUMNS = [
  "can_create",
  "can_update",
  "can_read_customer_accounts",
  "can_create_customer_accounts",
  "can_update_customer_accounts",
  "can_create_tenants",
  "can_update_tenants",
  "can_read_developer_access",
  "can_update_developer_access",
  "provisioned_kind",
  "can_read_employee_login",
  "can_issue_employee_password",
  "can_read_developer_overview",
  "can_read_developer_audit",
];

function browserHashFor(label) {
  return mfaStateApi.hashMfaBrowserBinding(`${label}-${randomUUID()}`);
}

let mfaStateApi;
let mfaFactorsApi;
let ring;

async function createSyntheticAccount(name = "合成MFA账号") {
  const id = randomUUID();
  const phone = "19" + String(randomInt(100000000, 1000000000));
  await ownerClient.query(
    "INSERT INTO public.admin_account (id, name, phone) VALUES ($1, $2, $3)",
    [id, name, phone],
  );
  createdAccountIds.push(id);
  return { id, phone };
}

async function issueInitialCredential(accountId) {
  return withOwnerTx((tx) =>
    mfaStateApi.issueInitialCredential(tx, { accountId, ttlMinutes: 60 }),
  );
}

async function createPendingEnrollmentAccount(setupClient, name) {
  const account = await createSyntheticAccount(name);
  const initial = await issueInitialCredential(account.id);
  const browserHash = browserHashFor("synthetic-browser");
  const secret = mfaFactorsApi.generateTotpSecret();
  const ciphertext = ring.encryptSecret(secret, {
    accountId: account.id,
    version: 1,
  });
  const challenge = await withAppTx(setupClient, async (tx) => {
    const created = await mfaStateApi.createChallenge(tx, {
      accountId: account.id,
      credentialVersion: initial.credentialVersion,
      purpose: "enrollment",
      browserHash,
    });
    const state = await mfaStateApi.getMfaState(tx, account.id);
    const bindingVersion = (state?.totpBindingVersion ?? 0) + 1;
    await mfaStateApi.setPendingEnrollment(tx, {
      token: created.token,
      accountId: account.id,
      credentialVersion: initial.credentialVersion,
      browserHash,
      ciphertext,
      keyVersion: ring.activeVersion,
      bindingVersion,
    });
    return created;
  });
  ensure(
    challenge.tokenHash === mfaStateApi.hashMfaChallengeToken(challenge.token),
    "CHALLENGE_HASH_MISMATCH",
  );
  return {
    accountId: account.id,
    credentialVersion: initial.credentialVersion,
    browserHash,
    token: challenge.token,
    tokenHash: challenge.tokenHash,
  };
}

async function createBoundAccount(setupClient) {
  const pending = await createPendingEnrollmentAccount(setupClient, "合成MFA已绑定");
  const step = 50000 + randomInt(1, 1000);
  const completed = await withAppTx(setupClient, (tx) =>
    mfaStateApi.completeEnrollment(tx, {
      token: pending.token,
      accountId: pending.accountId,
      credentialVersion: pending.credentialVersion,
      browserHash: pending.browserHash,
      step,
    }),
  );
  ensure(
    Array.isArray(completed.recoveryCodes) && completed.recoveryCodes.length === 10,
    "RECOVERY_CODE_BATCH_INVALID",
  );
  ensure(completed.rebound === false && completed.bindingVersion === 1, "ENROLLMENT_RESULT_INVALID");
  const acked = await withAppTx(setupClient, (tx) =>
    mfaStateApi.ackEnrollment(tx, {
      token: completed.ackChallenge.token,
      accountId: pending.accountId,
      credentialVersion: pending.credentialVersion,
      browserHash: pending.browserHash,
    }),
  );
  ensure(acked !== null, "ENROLLMENT_ACK_FAILED");
  const stored = await withAppTx(setupClient, async (tx) => {
    const result = await tx.query(
      `SELECT totp_secret_ciphertext, totp_enabled_at, totp_binding_version, last_used_step
         FROM public.admin_mfa_state
        WHERE admin_account_id = $1`,
      [pending.accountId],
    );
    return result.rows[0];
  });
  ensure(
    stored &&
      typeof stored.totp_secret_ciphertext === "string" &&
      stored.totp_secret_ciphertext.startsWith("qdmfa1."),
    "BOUND_SECRET_NOT_ENCRYPTED",
  );
  ensure(stored.totp_enabled_at !== null, "BOUND_STATE_MISSING_ENABLED_AT");
  ensure(Number(stored.totp_binding_version) === 1, "BOUND_BINDING_VERSION_INVALID");
  ensure(Number(stored.last_used_step) === step, "BOUND_STEP_NOT_RECORDED");
  return {
    accountId: pending.accountId,
    credentialVersion: pending.credentialVersion,
    browserHash: pending.browserHash,
    step,
  };
}

async function snapshotPendingAccount(client, accountId, tokenHash) {
  const result = await withAppTx(client, (tx) =>
    tx.query(
      `SELECT
         s.credential_version,
         (s.totp_secret_ciphertext IS NULL) AS unbound,
         s.totp_key_version,
         s.totp_binding_version,
         s.totp_enabled_at,
         s.totp_suspended_at,
         s.last_used_step,
         s.failed_attempts,
         s.locked_until,
         i.consumed_at,
         i.credential_version AS init_version,
         (SELECT count(*)::int FROM public.admin_mfa_recovery_code rc
           WHERE rc.admin_account_id = s.admin_account_id) AS recovery_count,
         (SELECT count(*)::int FROM public.admin_mfa_enrollment e
           WHERE e.admin_account_id = s.admin_account_id) AS enrollment_count,
         (SELECT bool_and(e.challenge_token_hash = $2)
            FROM public.admin_mfa_enrollment e
           WHERE e.admin_account_id = s.admin_account_id) AS enrollment_same_challenge,
         (SELECT count(*)::int FROM public.admin_mfa_challenge c
           WHERE c.admin_account_id = s.admin_account_id) AS challenge_count,
         (SELECT count(*)::int FROM public.admin_session ss
           WHERE ss.account_id = s.admin_account_id AND ss.revoked_at IS NULL) AS active_sessions,
         (SELECT count(*)::int FROM public.admin_mfa_security_event ev
           WHERE ev.admin_account_id = s.admin_account_id) AS security_events
       FROM public.admin_mfa_state s
       JOIN public.admin_mfa_initialization i ON i.admin_account_id = s.admin_account_id
      WHERE s.admin_account_id = $1`,
      [accountId, tokenHash],
    ),
  );
  return result.rows[0];
}

async function challengeRow(client, tokenHash) {
  const result = await withAppTx(client, (tx) =>
    tx.query(
      `SELECT revoked_at, consumed_at
         FROM public.admin_mfa_challenge
        WHERE token_hash = $1`,
      [tokenHash],
    ),
  );
  return result.rows[0];
}

async function checkFunctionExecute(client, functions, expected, code) {
  const result = await withAppTx(client, (tx) =>
    tx.query(
      `SELECT x.fn, has_function_privilege('qingdan_app', x.fn::regprocedure, 'EXECUTE') AS allowed
         FROM unnest($1::text[]) AS x(fn)`,
      [functions],
    ),
  );
  ensure(result.rows.length === functions.length, code);
  for (const row of result.rows) {
    ensure(row.allowed === expected, code);
  }
}

function createBarrier(count) {
  let arrived = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  return async () => {
    arrived += 1;
    if (arrived === count) release();
    await gate;
  };
}

async function run() {
  const { Client } = createRequire(new URL("../apps/api/package.json", import.meta.url))("pg");
  mfaStateApi = await import("../apps/api/dist/modules/developer/mfa-state.js");
  mfaFactorsApi = await import("../apps/api/dist/modules/developer/mfa-factors.js");

  for (const name of [
    "issueInitialCredential",
    "createChallenge",
    "validateChallenge",
    "cancelChallenge",
    "setPendingEnrollment",
    "completeEnrollment",
    "ackEnrollment",
    "claimTotpStep",
    "getMfaState",
    "hashMfaBrowserBinding",
    "hashMfaChallengeToken",
  ]) {
    ensure(typeof mfaStateApi[name] === "function", "API_BUILD_MISSING");
  }
  ensure(typeof mfaFactorsApi.DeveloperMfaKeyRing === "function", "API_BUILD_MISSING");
  ensure(typeof mfaFactorsApi.generateTotpSecret === "function", "API_BUILD_MISSING");
  ring = new mfaFactorsApi.DeveloperMfaKeyRing({
    activeVersion: 1,
    keys: [{ version: 1, key: randomBytes(32) }],
  });

  ownerClient = await openClient(Client);
  const identity = (
    await ownerClient.query(
      "SELECT current_database() AS db",
    )
  ).rows[0];
  ensure(identity?.db === TEST_DATABASE, "DATABASE_NAME_MISMATCH");

  const missingTables = await ownerClient.query(
    "SELECT x FROM unnest($1::text[]) AS t(x) WHERE to_regclass('public.' || x) IS NULL",
    [MFA_TABLES],
  );
  ensure(missingTables.rows.length === 0, "MIGRATION_TABLES_MISSING");
  const missingFunctions = await ownerClient.query(
    "SELECT x FROM unnest($1::text[]) AS f(x) WHERE to_regprocedure(x) IS NULL",
    [[...APP_FUNCTIONS, ...RESTRICTED_FUNCTIONS]],
  );
  ensure(missingFunctions.rows.length === 0, "MIGRATION_FUNCTIONS_MISSING");
  const appRole = await ownerClient.query("SELECT 1 FROM pg_roles WHERE rolname = 'qingdan_app'");
  ensure(appRole.rows.length === 1, "APP_ROLE_MISSING");

  const appClient = await openClient(Client);

  // 1) 受限表、列级权限与函数执行权限：只读校验 + 真实拒绝。
  const tablePrivileges = await withAppTx(appClient, (tx) =>
    tx.query(
      `SELECT x.t,
              has_table_privilege('qingdan_app', 'public.' || x.t, 'SELECT') AS can_select,
              has_table_privilege('qingdan_app', 'public.' || x.t, 'INSERT') AS can_insert,
              has_table_privilege('qingdan_app', 'public.' || x.t, 'UPDATE') AS can_update,
              has_table_privilege('qingdan_app', 'public.' || x.t, 'DELETE') AS can_delete,
              has_table_privilege('qingdan_app', 'public.' || x.t, 'TRUNCATE') AS can_truncate
         FROM unnest($1::text[]) AS x(t)`,
      [MFA_TABLES],
    ),
  );
  ensure(tablePrivileges.rows.length === MFA_TABLES.length, "MFA_TABLE_PRIVILEGE_CHECK_INCOMPLETE");
  for (const row of tablePrivileges.rows) {
    ensure(
      row.can_select === true &&
        row.can_insert === false &&
        row.can_update === false &&
        row.can_delete === false &&
        row.can_truncate === false,
      "MFA_TABLE_PRIVILEGE_VIOLATION",
    );
  }
  for (const table of MFA_TABLES) {
    await withAppTx(appClient, (tx) => tx.query(`SELECT 1 AS ok FROM public.${table} LIMIT 1`));
    await expectAppDenied(
      appClient,
      `INSERT INTO public.${table} DEFAULT VALUES`,
      undefined,
      "MFA_TABLE_DIRECT_INSERT_ALLOWED",
    );
  }
  await expectAppDenied(
    appClient,
    "UPDATE public.admin_mfa_state SET failed_attempts = 0 WHERE admin_account_id = $1",
    [randomUUID()],
    "MFA_TABLE_DIRECT_UPDATE_ALLOWED",
  );
  await expectAppDenied(
    appClient,
    "DELETE FROM public.admin_mfa_state WHERE admin_account_id = $1",
    [randomUUID()],
    "MFA_TABLE_DIRECT_DELETE_ALLOWED",
  );

  const sessionColumnPrivileges = await withAppTx(appClient, (tx) =>
    tx.query(
      `SELECT
         has_column_privilege('qingdan_app', 'public.admin_session', 'revoked_at', 'UPDATE') AS revoked_at,
         has_column_privilege('qingdan_app', 'public.admin_session', 'mfa_verified_at', 'UPDATE') AS mfa_verified_at,
         has_column_privilege('qingdan_app', 'public.admin_session', 'mfa_credential_version', 'UPDATE') AS mfa_credential_version,
         has_column_privilege('qingdan_app', 'public.admin_session', 'last_activity_at', 'UPDATE') AS last_activity_at`,
    ),
  );
  const sessionColumns = sessionColumnPrivileges.rows[0];
  ensure(sessionColumns?.revoked_at === true, "ADMIN_SESSION_REVOKE_PRIVILEGE_MISSING");
  ensure(
    sessionColumns?.mfa_verified_at === false &&
      sessionColumns?.mfa_credential_version === false &&
      sessionColumns?.last_activity_at === false,
    "ADMIN_SESSION_PROTECTED_COLUMN_UPDATE_ALLOWED",
  );
  await expectAppDenied(
    appClient,
    "UPDATE public.admin_session SET mfa_verified_at = now() WHERE id = $1",
    [randomUUID()],
    "ADMIN_SESSION_PROTECTED_UPDATE_ALLOWED",
  );

  const accountColumnPrivileges = await withAppTx(appClient, (tx) =>
    tx.query(
      `SELECT x.col,
              has_column_privilege('qingdan_app', 'public.admin_account', x.col, 'UPDATE') AS allowed
         FROM unnest($1::text[]) AS x(col)`,
      [PROTECTED_ACCOUNT_COLUMNS],
    ),
  );
  for (const row of accountColumnPrivileges.rows) {
    ensure(row.allowed === false, "ADMIN_ACCOUNT_PROTECTED_COLUMN_UPDATE_ALLOWED");
  }
  await expectAppDenied(
    appClient,
    "UPDATE public.admin_account SET can_update = true WHERE id = $1",
    [randomUUID()],
    "ADMIN_ACCOUNT_PROTECTED_UPDATE_ALLOWED",
  );

  await checkFunctionExecute(appClient, APP_FUNCTIONS, true, "APP_FUNCTION_EXEC_PRIVILEGE_MISSING");
  await checkFunctionExecute(
    appClient,
    RESTRICTED_FUNCTIONS,
    false,
    "RESTRICTED_FUNCTION_EXEC_PRIVILEGE_GRANTED",
  );
  await expectAppDenied(
    appClient,
    "SELECT public.developer_mfa_issue_initial_credential($1::uuid, 60)",
    [randomUUID()],
    "RESTRICTED_FUNCTION_EXECUTABLE",
  );
  await expectAppDenied(
    appClient,
    "SELECT public.developer_mfa_controlled_reset($1::uuid, 60)",
    [randomUUID()],
    "RESTRICTED_FUNCTION_EXECUTABLE",
  );
  const appIdentity = await withAppTx(appClient, (tx) =>
    tx.query("SELECT current_user AS current_role"),
  );
  ensure(appIdentity.rows[0]?.current_role === "qingdan_app", "APP_ROLE_NOT_APPLIED");

  // 2) 已绑定同账号同一时间步：多独立连接 SET LOCAL ROLE qingdan_app 并发，仅一个成功。
  const bound = await createBoundAccount(appClient);
  const workerCount = 4;
  const workers = [];
  for (let index = 0; index < workerCount; index += 1) {
    workers.push(await openClient(Client));
  }
  const concurrentStep = bound.step + 1000 + randomInt(1, 1000);
  const arrive = createBarrier(workerCount);
  const claimResults = await Promise.all(
    workers.map(async (worker) => {
      await worker.query("BEGIN");
      try {
        await worker.query("SET LOCAL ROLE qingdan_app");
        const role = (await worker.query("SELECT current_user AS u")).rows[0]?.u;
        ensure(role === "qingdan_app", "APP_ROLE_NOT_APPLIED");
        await arrive();
        const claimed = await mfaStateApi.claimTotpStep(sqlClientFor(worker), {
          accountId: bound.accountId,
          expectedCredentialVersion: bound.credentialVersion,
          step: concurrentStep,
        });
        await worker.query("SELECT pg_sleep(0.08)");
        await worker.query("COMMIT");
        return claimed;
      } catch (error) {
        await worker.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
    }),
  );
  ensure(claimResults.length === workerCount, "CONCURRENT_CLAIM_RESULT_COUNT_INVALID");
  ensure(claimResults.every((value) => typeof value === "boolean"), "CONCURRENT_CLAIM_RESULT_INVALID");
  ensure(
    claimResults.filter((value) => value === true).length === 1,
    "CONCURRENT_STEP_NOT_SINGLE_CLAIM",
  );
  const afterClaim = await withAppTx(appClient, async (tx) => {
    const result = await tx.query(
      `SELECT last_used_step, failed_attempts, locked_until
         FROM public.admin_mfa_state
        WHERE admin_account_id = $1`,
      [bound.accountId],
    );
    return result.rows[0];
  });
  ensure(Number(afterClaim?.last_used_step) === concurrentStep, "CONCURRENT_STEP_NOT_RECORDED");
  ensure(
    Number(afterClaim?.failed_attempts) === 0 && afterClaim?.locked_until === null,
    "CONCURRENT_CLAIM_STATE_INVALID",
  );
  const replayClaim = await withAppTx(workers[0], (tx) =>
    mfaStateApi.claimTotpStep(tx, {
      accountId: bound.accountId,
      expectedCredentialVersion: bound.credentialVersion,
      step: concurrentStep,
    }),
  );
  ensure(replayClaim === false, "REPLAYED_STEP_ACCEPTED");
  const olderClaim = await withAppTx(workers[1], (tx) =>
    mfaStateApi.claimTotpStep(tx, {
      accountId: bound.accountId,
      expectedCredentialVersion: bound.credentialVersion,
      step: concurrentStep - 1,
    }),
  );
  ensure(olderClaim === false, "OLDER_STEP_ACCEPTED");
  const nextClaim = await withAppTx(workers[2], (tx) =>
    mfaStateApi.claimTotpStep(tx, {
      accountId: bound.accountId,
      expectedCredentialVersion: bound.credentialVersion,
      step: concurrentStep + 1,
    }),
  );
  ensure(nextClaim === true, "NEXT_STEP_REJECTED");
  const afterNextClaim = await withAppTx(appClient, (tx) =>
    tx.query(
      "SELECT last_used_step FROM public.admin_mfa_state WHERE admin_account_id = $1",
      [bound.accountId],
    ),
  );
  ensure(
    Number(afterNextClaim.rows[0]?.last_used_step) === concurrentStep + 1,
    "NEXT_STEP_NOT_RECORDED",
  );
  bound.step = concurrentStep + 1;

  // 3) 失效挑战：错误浏览器/用途、撤销、已消费、过期均不可用；过期挑战只撤销无副作用。
  const browserA = bound.browserHash;
  const browserB = browserHashFor("other-browser");
  const createBoundChallenge = async (purpose = "totp_verify") =>
    withAppTx(appClient, (tx) =>
      mfaStateApi.createChallenge(tx, {
        accountId: bound.accountId,
        credentialVersion: bound.credentialVersion,
        purpose,
        browserHash: browserA,
      }),
    );

  let challenge = await createBoundChallenge();
  const wrongBrowser = await withAppTx(appClient, (tx) =>
    mfaStateApi.validateChallenge(tx, {
      token: challenge.token,
      accountId: bound.accountId,
      credentialVersion: bound.credentialVersion,
      purpose: "totp_verify",
      browserHash: browserB,
    }),
  );
  ensure(wrongBrowser === null, "WRONG_BROWSER_CHALLENGE_ACCEPTED");
  const wrongPurpose = await withAppTx(appClient, (tx) =>
    mfaStateApi.validateChallenge(tx, {
      token: challenge.token,
      accountId: bound.accountId,
      credentialVersion: bound.credentialVersion,
      purpose: "password_change",
      browserHash: browserA,
    }),
  );
  ensure(wrongPurpose === null, "WRONG_PURPOSE_CHALLENGE_ACCEPTED");
  const validChallenge = await withAppTx(appClient, (tx) =>
    mfaStateApi.validateChallenge(tx, {
      token: challenge.token,
      accountId: bound.accountId,
      credentialVersion: bound.credentialVersion,
      purpose: "totp_verify",
      browserHash: browserA,
    }),
  );
  ensure(validChallenge !== null, "VALID_CHALLENGE_REJECTED");
  const cancelled = await withAppTx(appClient, (tx) =>
    mfaStateApi.cancelChallenge(tx, {
      token: challenge.token,
      accountId: bound.accountId,
      browserHash: browserA,
    }),
  );
  ensure(cancelled === true, "CANCEL_CHALLENGE_FAILED");
  const cancelledAgain = await withAppTx(appClient, (tx) =>
    mfaStateApi.cancelChallenge(tx, {
      token: challenge.token,
      accountId: bound.accountId,
      browserHash: browserA,
    }),
  );
  ensure(cancelledAgain === false, "CANCELLED_CHALLENGE_CANCELLED_TWICE");
  const revokedValidation = await withAppTx(appClient, (tx) =>
    mfaStateApi.validateChallenge(tx, {
      token: challenge.token,
      accountId: bound.accountId,
      credentialVersion: bound.credentialVersion,
      purpose: "totp_verify",
      browserHash: browserA,
    }),
  );
  ensure(revokedValidation === null, "REVOKED_CHALLENGE_ACCEPTED");

  challenge = await createBoundChallenge();
  const consumedView = await withAppTx(appClient, (tx) =>
    mfaStateApi.validateChallenge(tx, {
      token: challenge.token,
      accountId: bound.accountId,
      credentialVersion: bound.credentialVersion,
      purpose: "totp_verify",
      browserHash: browserA,
      consume: true,
    }),
  );
  ensure(consumedView !== null, "CHALLENGE_CONSUME_FAILED");
  const reusedView = await withAppTx(appClient, (tx) =>
    mfaStateApi.validateChallenge(tx, {
      token: challenge.token,
      accountId: bound.accountId,
      credentialVersion: bound.credentialVersion,
      purpose: "totp_verify",
      browserHash: browserA,
      consume: true,
    }),
  );
  ensure(reusedView === null, "CONSUMED_CHALLENGE_REUSED");

  challenge = await createBoundChallenge();
  const beforeExpiredBound = await snapshotPendingAccount(
    appClient,
    bound.accountId,
    challenge.tokenHash,
  );
  await ownerClient.query(
    `UPDATE public.admin_mfa_challenge
        SET issued_at = clock_timestamp() - interval '10 minutes',
            expires_at = clock_timestamp() - interval '5 minutes'
      WHERE token_hash = $1`,
    [challenge.tokenHash],
  );
  const expiredBoundValidation = await withAppTx(appClient, (tx) =>
    mfaStateApi.validateChallenge(tx, {
      token: challenge.token,
      accountId: bound.accountId,
      credentialVersion: bound.credentialVersion,
      purpose: "totp_verify",
      browserHash: browserA,
    }),
  );
  ensure(expiredBoundValidation === null, "EXPIRED_BOUND_CHALLENGE_ACCEPTED");
  const expiredBoundRow = await challengeRow(appClient, challenge.tokenHash);
  ensure(
    expiredBoundRow?.revoked_at !== null && expiredBoundRow?.consumed_at === null,
    "EXPIRED_BOUND_CHALLENGE_NOT_REVOKED",
  );
  const afterExpiredBound = await snapshotPendingAccount(
    appClient,
    bound.accountId,
    challenge.tokenHash,
  );
  ensure(
    afterExpiredBound.unbound === beforeExpiredBound.unbound &&
      afterExpiredBound.credential_version === beforeExpiredBound.credential_version &&
      afterExpiredBound.totp_key_version === beforeExpiredBound.totp_key_version &&
      afterExpiredBound.totp_binding_version === beforeExpiredBound.totp_binding_version &&
      sameTimestamp(afterExpiredBound.totp_enabled_at, beforeExpiredBound.totp_enabled_at) &&
      sameTimestamp(afterExpiredBound.totp_suspended_at, beforeExpiredBound.totp_suspended_at) &&
      afterExpiredBound.last_used_step === beforeExpiredBound.last_used_step &&
      afterExpiredBound.failed_attempts === beforeExpiredBound.failed_attempts &&
      sameTimestamp(afterExpiredBound.locked_until, beforeExpiredBound.locked_until) &&
      sameTimestamp(afterExpiredBound.consumed_at, beforeExpiredBound.consumed_at) &&
      afterExpiredBound.recovery_count === beforeExpiredBound.recovery_count &&
      afterExpiredBound.enrollment_count === beforeExpiredBound.enrollment_count &&
      afterExpiredBound.challenge_count === beforeExpiredBound.challenge_count,
    "EXPIRED_BOUND_CHALLENGE_SIDE_EFFECT",
  );

  const expiredPending = await createPendingEnrollmentAccount(appClient, "合成MFA过期挑战");
  const beforeExpiredPending = await snapshotPendingAccount(
    appClient,
    expiredPending.accountId,
    expiredPending.tokenHash,
  );
  ensure(beforeExpiredPending.unbound === true, "PENDING_ACCOUNT_SHOULD_BE_UNBOUND");
  ensure(
    beforeExpiredPending.enrollment_count === 1 &&
      beforeExpiredPending.enrollment_same_challenge === true,
    "PENDING_ENROLLMENT_NOT_CREATED",
  );
  await ownerClient.query(
    `UPDATE public.admin_mfa_challenge
        SET issued_at = clock_timestamp() - interval '10 minutes',
            expires_at = clock_timestamp() - interval '5 minutes'
      WHERE token_hash = $1`,
    [expiredPending.tokenHash],
  );
  const expiredPendingValidation = await withAppTx(appClient, (tx) =>
    mfaStateApi.validateChallenge(tx, {
      token: expiredPending.token,
      accountId: expiredPending.accountId,
      credentialVersion: expiredPending.credentialVersion,
      purpose: "enrollment",
      browserHash: expiredPending.browserHash,
    }),
  );
  ensure(expiredPendingValidation === null, "EXPIRED_ENROLLMENT_CHALLENGE_ACCEPTED");
  const expiredPendingRow = await challengeRow(appClient, expiredPending.tokenHash);
  ensure(
    expiredPendingRow?.revoked_at !== null && expiredPendingRow?.consumed_at === null,
    "EXPIRED_ENROLLMENT_CHALLENGE_NOT_REVOKED",
  );
  const afterExpiredPending = await snapshotPendingAccount(
    appClient,
    expiredPending.accountId,
    expiredPending.tokenHash,
  );
  ensure(
    afterExpiredPending.unbound === true &&
      afterExpiredPending.credential_version === beforeExpiredPending.credential_version &&
      afterExpiredPending.totp_key_version === null &&
      afterExpiredPending.totp_binding_version === null &&
      afterExpiredPending.totp_enabled_at === null &&
      afterExpiredPending.totp_suspended_at === null &&
      afterExpiredPending.last_used_step === null &&
      afterExpiredPending.failed_attempts === beforeExpiredPending.failed_attempts &&
      afterExpiredPending.locked_until === null &&
      afterExpiredPending.consumed_at === null &&
      afterExpiredPending.init_version === beforeExpiredPending.init_version &&
      afterExpiredPending.recovery_count === 0 &&
      afterExpiredPending.enrollment_count === 0 &&
      afterExpiredPending.challenge_count === beforeExpiredPending.challenge_count,
    "EXPIRED_ENROLLMENT_CHALLENGE_SIDE_EFFECT",
  );

  // 4) 失败事务回滚：valid 数据走到 ack 挑战唯一键冲突，整笔回滚后无绑定/恢复码/挑战/状态残留。
  const rollbackPending = await createPendingEnrollmentAccount(appClient, "合成MFA回滚");
  const rollbackSessionId = randomUUID();
  await ownerClient.query(
    `INSERT INTO public.admin_session (id, account_id, token_hash, expires_at)
     VALUES ($1, $2, $3, now() + interval '1 hour')`,
    [rollbackSessionId, rollbackPending.accountId, randomUUID()],
  );
  const collisionAccount = await createSyntheticAccount("合成MFA碰撞");
  const collisionTokenHash = createHash("sha256")
    .update(`synthetic-collision-${randomUUID()}`)
    .digest("hex");
  await ownerClient.query(
    `INSERT INTO public.admin_mfa_challenge
       (token_hash, admin_account_id, credential_version, purpose, origin, browser_hash, issued_at, expires_at)
     VALUES ($1, $2, 1, 'totp_verify', 'standard', $3, now(), now() + interval '5 minutes')`,
    [collisionTokenHash, collisionAccount.id, browserHashFor("collision-browser")],
  );
  const beforeRollback = await snapshotPendingAccount(
    appClient,
    rollbackPending.accountId,
    rollbackPending.tokenHash,
  );
  ensure(
    beforeRollback.unbound === true &&
      beforeRollback.enrollment_count === 1 &&
      beforeRollback.enrollment_same_challenge === true &&
      beforeRollback.recovery_count === 0 &&
      beforeRollback.challenge_count === 1 &&
      beforeRollback.active_sessions === 1 &&
      beforeRollback.consumed_at === null &&
      beforeRollback.security_events === 0,
    "ROLLBACK_FIXTURE_INVALID",
  );
  const recoveryHashes = Array.from({ length: 10 }, (_, index) =>
    createHash("sha256").update(`synthetic-recovery-${index}-${randomUUID()}`).digest("hex"),
  );
  let rollbackFailure = null;
  await appClient.query("BEGIN");
  try {
    await appClient.query("SET LOCAL ROLE qingdan_app");
    await appClient.query(
      `SELECT public.developer_mfa_complete_enrollment(
         $1::text, $2::uuid, $3::integer, $4::text, $5::bigint, $6::text[], $7::text
       )`,
      [
        rollbackPending.tokenHash,
        rollbackPending.accountId,
        rollbackPending.credentialVersion,
        rollbackPending.browserHash,
        777,
        recoveryHashes,
        collisionTokenHash,
      ],
    );
  } catch (error) {
    rollbackFailure = error;
  } finally {
    await appClient.query("ROLLBACK").catch(() => undefined);
  }
  ensure(
    rollbackFailure !== null && rollbackFailure.code === "23505",
    "ROLLBACK_FAULT_NOT_TRIGGERED",
  );
  const afterRollback = await snapshotPendingAccount(
    appClient,
    rollbackPending.accountId,
    rollbackPending.tokenHash,
  );
  ensure(
    afterRollback.unbound === true &&
      afterRollback.credential_version === beforeRollback.credential_version &&
      afterRollback.totp_key_version === null &&
      afterRollback.totp_binding_version === null &&
      afterRollback.totp_enabled_at === null &&
      afterRollback.totp_suspended_at === null &&
      afterRollback.last_used_step === null &&
      afterRollback.failed_attempts === beforeRollback.failed_attempts &&
      afterRollback.locked_until === null &&
      afterRollback.consumed_at === null &&
      afterRollback.init_version === beforeRollback.init_version &&
      afterRollback.recovery_count === 0 &&
      afterRollback.enrollment_count === 1 &&
      afterRollback.enrollment_same_challenge === true &&
      afterRollback.challenge_count === 1 &&
      afterRollback.active_sessions === 1 &&
      afterRollback.security_events === 0,
    "ROLLBACK_STATE_RESIDUE",
  );
  const rollbackChallenge = await challengeRow(appClient, rollbackPending.tokenHash);
  ensure(
    rollbackChallenge?.revoked_at === null && rollbackChallenge?.consumed_at === null,
    "ROLLBACK_CHALLENGE_RESIDUE",
  );
  const rollbackSession = await withAppTx(appClient, (tx) =>
    tx.query("SELECT revoked_at FROM public.admin_session WHERE id = $1", [rollbackSessionId]),
  );
  ensure(rollbackSession.rows[0]?.revoked_at === null, "ROLLBACK_SESSION_RESIDUE");
}

let failure = null;
try {
  await run();
} catch (error) {
  failure = error;
} finally {
  let cleanupFailure = null;
  try {
    await cleanup();
  } catch (error) {
    cleanupFailure = error;
  }
  await Promise.allSettled(clients.map((client) => client.end()));
  if (!failure && cleanupFailure) failure = cleanupFailure;
}

if (failure) {
  const code =
    typeof failure.code === "string" && /^[A-Z0-9_]{2,64}$/.test(failure.code)
      ? failure.code
      : "MFA_PG_FAILED";
  console.error(`developer-mfa-pg failed: ${code}`);
  process.exitCode = 1;
} else {
  console.log(
    "developer-mfa-pg passed: loopback/dedicated qingdan_mfa_ci guard → qingdan_app table/column/function privileges & direct DML denied → concurrent independent connections same-account same-step only one success/replay rejected → invalid/wrong-browser/wrong-purpose/revoked/consumed/expired challenges rejected, expiry revoked with no side effects → failed complete_enrollment transaction rollback leaves no binding/recovery/challenge/state residue (synthetic data only)",
  );
}
