#!/usr/bin/env node
/**
 * WorkBuddy 每日签到自动领取脚本 (Node.js 版 - 多账户支持)
 *
 * 支持多账户同时签到，零依赖，纯 Node.js 标准库。
 *
 * 用法：
 *   node signin.js auto     # 每日自动化：签到 + 成长中心
 *   node signin.js growth   # 仅成长中心
 *   node signin.js status   # 仅查签到状态
 *   node signin.js claim    # 仅领取签到
 *   node signin.js all      # 查签到状态 + 领取
 *
 * 环境变量：
 *   WORKBUDDY_ACCOUNTS     - JSON 数组格式的多账户配置（推荐，适用于 GitHub Actions）
 *   WORKBUDDY_SESSION      - 单账户 JSON 会话数据（兼容旧版）
 *   WORKBUDDY_AUTH_FILE    - 指定单个凭据文件路径
 *
 * 多账户配置格式 (WORKBUDDY_ACCOUNTS)：
 *   [
 *     {
 *       "name": "账户1（备注名）",
 *       "uid": "用户ID",
 *       "accessToken": "访问令牌",
 *       "enterpriseId": "企业ID（可选）",
 *       "domain": "域名（可选）",
 *       "endpoint": "接口域名（可选，默认 https://www.workbuddy.cn）"
 *     },
 *     {
 *       "name": "账户2",
 *       "uid": "用户ID",
 *       "accessToken": "访问令牌"
 *     }
 *   ]
 */

const fs = require("fs");
const path = require("path");
const https = require("https");
const os = require("os");

const DEFAULT_ENDPOINT = "https://www.workbuddy.cn";
const REFRESH_AHEAD_SECONDS = 5 * 86400; // 距离 JWT 过期不足 5 天时主动用 refreshToken 续期
const AUTH_BASENAME = path.join(
  "CodeBuddyExtension",
  "Data",
  "Public",
  "auth",
  "workbuddy-desktop.info"
);

// ── 凭据加载 ──────────────────────────────────────────────

function isEncryptedField(value) {
  return Boolean(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      "$wbEncrypted" in value
  );
}

/**
 * 从完整会话 JSON 中提取关键授权信息
 */
function extractAuthInfo(session, name) {
  const auth = session.auth || {};
  const account = session.account || {};
  const safeName =
    typeof name === "string" && name
      ? name
      : typeof account.nickname === "string" && account.nickname
        ? account.nickname
        : account.uid || "未命名账户";
  return {
    name: safeName,
    uid: account.uid,
    accessToken: auth.accessToken,
    refreshToken: typeof auth.refreshToken === "string" ? auth.refreshToken : null,
    enterpriseId: account.enterpriseId || null,
    domain: typeof auth.domain === "string" ? auth.domain : null,
    endpoint: typeof auth.endpoint === "string" ? auth.endpoint : null,
  };
}

/**
 * 加载所有账户配置
 */
function loadAccounts() {
  // 1. 优先从 WORKBUDDY_ACCOUNTS 读取多账户配置
  const accountsEnv = process.env.WORKBUDDY_ACCOUNTS;
  if (accountsEnv) {
    try {
      const accounts = JSON.parse(accountsEnv);
      if (!Array.isArray(accounts)) {
        throw new Error("WORKBUDDY_ACCOUNTS 必须是 JSON 数组");
      }
      return {
        fromMultiEnv: true,
        accounts: accounts.map((acc, i) => ({
          ...acc,
          name: typeof acc.name === "string" && acc.name ? acc.name : `账户${i + 1}`,
          uid: acc.uid,
          accessToken: acc.accessToken,
          refreshToken: typeof acc.refreshToken === "string" ? acc.refreshToken : null,
          enterpriseId: acc.enterpriseId || null,
          domain: acc.domain || null,
          endpoint: acc.endpoint || null,
          deviceToken: acc.deviceToken || null,
          userAgent: acc.userAgent || null,
        })),
      };
    } catch (e) {
      throw new Error(`WORKBUDDY_ACCOUNTS 格式错误: ${e.message}`);
    }
  }

  // 2. 从 WORKBUDDY_SESSION 读取单账户（兼容旧版）
  const sessionEnv = process.env.WORKBUDDY_SESSION;
  if (sessionEnv) {
    try {
      const session = JSON.parse(sessionEnv);
      return { fromMultiEnv: false, accounts: [extractAuthInfo(session)] };
    } catch (e) {
      throw new Error(`WORKBUDDY_SESSION 格式错误: ${e.message}`);
    }
  }

  // 3. 从本地文件读取
  const override = process.env.WORKBUDDY_AUTH_FILE;
  const authFile = override && fs.existsSync(override)
    ? override
    : findAuthFile();

  if (authFile) {
    const session = JSON.parse(fs.readFileSync(authFile, "utf-8"));
    return { fromMultiEnv: false, accounts: [extractAuthInfo(session)] };
  }

  return { fromMultiEnv: false, accounts: [] };
}

function findAuthFile() {
  const home = os.homedir();
  const local = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");

  const candidates = [
    path.join(local, AUTH_BASENAME),
    path.join(home, "Library", "Application Support", AUTH_BASENAME),
    path.join(home, ".config", AUTH_BASENAME),
    path.join(home, ".workbuddy", "auth", "workbuddy-desktop.info"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

// ── 请求封装 ──────────────────────────────────────────────

function request(urlStr, headers, method = "GET", payload = null) {
  return new Promise((resolve) => {
    const url = new URL(urlStr);
    const options = {
      hostname: url.hostname,
      port: url.port || 443,
      path: url.pathname + url.search,
      method,
      headers,
      timeout: 30000,
    };

    const req = https.request(options, (res) => {
      let raw = "";
      res.on("data", (chunk) => (raw += chunk));
      res.on("end", () => {
        let body;
        try {
          body = JSON.parse(raw);
        } catch {
          body = { raw: raw.slice(0, 500) };
        }
        resolve({ status: res.statusCode, body });
      });
    });

    req.on("error", (err) => {
      resolve({ status: 0, body: { error: err.message } });
    });

    req.on("timeout", () => {
      req.destroy();
      resolve({ status: 0, body: { error: "timeout" } });
    });

    if (payload !== null) {
      req.write(JSON.stringify(payload));
    }
    req.end();
  });
}

function post(url, headers, payload = null) {
  return request(url, headers, "POST", payload);
}

function get(url, headers) {
  return request(url, headers, "GET");
}

// ── 辅助函数 ──────────────────────────────────────────────

/**
 * 脱敏处理：手机号只显示后2位，姓名只显示第一个字
 */
function maskName(name) {
  if (typeof name !== "string" || !name) return "*";
  // 手机号：11位数字，只显示后2位
  if (/^\d{11}$/.test(name)) {
    return "**" + name.slice(-2);
  }
  // 其他：只显示第一个字符
  return name[0];
}

function dig(obj, key) {
  if (!obj || typeof obj !== "object") return null;
  if (key in obj && obj[key] !== null && obj[key] !== undefined) return obj[key];
  for (const k of ["data", "result", "resp", "response"]) {
    if (k in obj && typeof obj[k] === "object") {
      const r = dig(obj[k], key);
      if (r !== null) return r;
    }
  }
  return null;
}

function fmtCredit(v) {
  const n = parseInt(v, 10);
  return isNaN(n) ? v : n;
}

function isAlreadyCheckedIn(body) {
  if (body === null || body === undefined) return true;
  if (typeof body === "object") {
    if (body.code === 10001) return true;
    if (body.msg && body.msg.includes("已签")) return true;
  }
  return false;
}

function buildReport(prefix, status) {
  const parts = [];
  const todayCredit = dig(status, "today_credit") || dig(status, "daily_credit");
  const streakDays = dig(status, "streak_days");
  const totalCredits = dig(status, "total_credits");

  if (todayCredit !== null) parts.push(`今日 +${fmtCredit(todayCredit)}`);
  if (streakDays !== null) parts.push(`连续 ${streakDays} 天`);
  if (totalCredits !== null) parts.push(`累计 ${fmtCredit(totalCredits)} 积分`);

  return parts.length ? `${prefix}（${parts.join("，")}）` : prefix;
}

function buildHeaders(account) {
  if (!account.uid || !account.accessToken) {
    throw new Error("缺少 uid 或 accessToken");
  }
  if (isEncryptedField(account.accessToken)) {
    throw new Error(
      "检测到凭据中的 accessToken 已被新版客户端加密（$wbEncrypted），无法直接读取明文，请在 WORKBUDDY_ACCOUNTS 中配置明文 accessToken"
    );
  }
  if (typeof account.accessToken !== "string" || !account.accessToken.trim()) {
    throw new Error("accessToken 格式无效（必须为非空字符串）");
  }

  const headers = {
    Accept: "application/json",
    Authorization: `Bearer ${account.accessToken.trim()}`,
    "Content-Type": "application/json",
    "X-User-Id": account.uid,
    "User-Agent":
      account.userAgent || process.env.WORKBUDDY_USER_AGENT || "WorkBuddy",
  };

  if (account.enterpriseId) {
    headers["X-Enterprise-Id"] = account.enterpriseId;
    headers["X-Tenant-Id"] = account.enterpriseId;
  }
  if (account.domain) {
    headers["X-Domain"] = account.domain;
  }
  const deviceToken = account.deviceToken || process.env.WORKBUDDY_DEVICE_TOKEN;
  if (deviceToken) {
    headers["X-Device-Token"] = deviceToken;
  }

  return headers;
}

function getEndpoint(account) {
  return (
    (account.endpoint || DEFAULT_ENDPOINT).replace(/\/+$/, "")
  );
}

function getJwtExp(token) {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length < 2) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return typeof payload.exp === "number" ? payload.exp : null;
  } catch {
    return null;
  }
}

function shouldProactivelyRefresh(account) {
  if (typeof account.refreshToken !== "string" || !account.refreshToken.trim()) {
    return false;
  }
  if (typeof account.accessToken !== "string" || !account.accessToken.trim()) {
    return true;
  }
  const exp = getJwtExp(account.accessToken);
  if (!exp) return false;
  return exp - Date.now() / 1000 < REFRESH_AHEAD_SECONDS;
}

async function refreshAccountToken(account) {
  if (typeof account.refreshToken !== "string" || !account.refreshToken.trim()) {
    return { ok: false, reason: "未配置 refreshToken" };
  }
  const endpoint = getEndpoint(account);
  const headers = {
    Accept: "application/json",
    "Content-Type": "application/json",
    "X-Refresh-Token": account.refreshToken.trim(),
    "X-Auth-Refresh-Source": "plugin",
    "User-Agent": account.userAgent || process.env.WORKBUDDY_USER_AGENT || "WorkBuddy",
  };
  if (account.domain) {
    headers["X-Domain"] = account.domain;
  }
  const { status, body } = await post(`${endpoint}/v2/plugin/auth/token/refresh`, headers, {});
  const data = body && body.data;
  if (status >= 200 && status < 300 && data && typeof data.accessToken === "string") {
    account.accessToken = data.accessToken;
    if (typeof data.refreshToken === "string" && data.refreshToken) {
      account.refreshToken = data.refreshToken;
    }
    return { ok: true };
  }
  const msg = (body && body.msg) || (body && body.error) || `HTTP ${status}`;
  return { ok: false, reason: msg };
}

function serializeAccountsForSecret(accounts) {
  return JSON.stringify(
    accounts.map((acc) => {
      const out = { name: acc.name, uid: acc.uid, accessToken: acc.accessToken };
      if (acc.refreshToken) out.refreshToken = acc.refreshToken;
      if (acc.enterpriseId) out.enterpriseId = acc.enterpriseId;
      if (acc.domain) out.domain = acc.domain;
      if (acc.endpoint) out.endpoint = acc.endpoint;
      if (acc.deviceToken) out.deviceToken = acc.deviceToken;
      if (acc.userAgent) out.userAgent = acc.userAgent;
      return out;
    })
  );
}

// ── 签到逻辑 ──────────────────────────────────────────────

async function runAuto(headers, endpoint) {
  const { status: scode, body: sbody } = await post(
    `${endpoint}/v2/billing/meter/checkin-activity-status`,
    headers
  );

  if (scode === 401 || scode === 403) {
    return { code: 1, result: { result: "NO_SESSION", report: `登录态已失效（HTTP ${scode}，${endpoint}）` } };
  }
  if (scode < 200 || scode >= 300) {
    return { code: 1, result: { result: "ERROR", report: `签到接口异常（HTTP ${scode}，${endpoint}）` } };
  }

  const status = typeof sbody === "object" ? sbody : {};
  const active = dig(status, "active");
  const activityName = dig(status, "activity_name");

  if (active === false) {
    return { code: 0, result: { result: "INACTIVE", report: `签到活动未开启${activityName ? `（${activityName}）` : ""}` } };
  }

  if (dig(status, "today_checked_in") === true) {
    return { code: 0, result: { result: "ALREADY", report: buildReport("今日已签过", status) } };
  }

  const { status: ccode, body: cbody } = await post(`${endpoint}/v2/billing/meter/daily-checkin`, headers);

  if (isAlreadyCheckedIn(cbody)) {
    const { status: sc2, body: sb2 } = await post(`${endpoint}/v2/billing/meter/checkin-activity-status`, headers);
    const fresh = sc2 >= 200 && sc2 < 300 ? sb2 : status;
    return { code: 0, result: { result: "ALREADY", report: buildReport("今日已签过（服务端判定已领取）", fresh) } };
  }

  if (ccode === 401 || ccode === 403) {
    return { code: 1, result: { result: "NO_SESSION", report: `登录态已失效（HTTP ${ccode}，${endpoint}）` } };
  }

  const credit = dig(cbody, "credit");
  if (credit !== null) {
    const { status: sc2, body: sb2 } = await post(`${endpoint}/v2/billing/meter/checkin-activity-status`, headers);
    const fresh = sc2 >= 200 && sc2 < 300 ? sb2 : status;
    const streakDays = dig(fresh, "streak_days") || dig(status, "streak_days");
    const totalCredits = dig(fresh, "total_credits");
    const isStreakDay = dig(fresh, "is_streak_day");
    const bonus = isStreakDay ? "，且为连签奖励日" : "";
    const cum = totalCredits !== null ? `，累计 ${fmtCredit(totalCredits)} 积分` : "";
    return {
      code: 0,
      result: {
        result: "CLAIMED",
        report: `成功领取 ${fmtCredit(credit)} 积分${bonus}（连续 ${streakDays} 天${cum}）`,
        credit, streak_days: streakDays, total_credits: totalCredits,
      },
    };
  }

  const msg = (cbody && cbody.msg) || `HTTP ${ccode}`;
  return { code: 1, result: { result: "ERROR", report: `领取失败：${msg}` } };
}

async function runGrowth(headers, endpoint) {
  const base = `${endpoint}/v2/activity/growth`;
  const parts = [];
  let creditsGained = 0;

  // Buddy 旅行
  const { status: tsc, body: tbd } = await get(`${base}/buddy/travel/status`, headers);
  if (tsc === 401 || tsc === 403) {
    return { code: 1, result: { result: "NO_SESSION", report: "登录态已失效" } };
  }
  let travel = tsc >= 200 && tsc < 300 ? dig(tbd, "state") : null;

  if (travel === "arrived") {
    const { status: cc, body: cb } = await post(`${base}/buddy/travel/claim`, headers, { record_id: dig(tbd, "record_id") });
    if (cc >= 200 && cc < 300 && dig(cb, "reward_credit") !== null) {
      creditsGained += dig(cb, "reward_credit");
      parts.push(`领旅行礼物 +${fmtCredit(dig(cb, "reward_credit"))} 积分`);
    }
    travel = "idle";
  }
  if (travel === "idle") {
    const { status: cc2, body: cb2 } = await get(`${base}/buddy/travel/config`, headers);
    const locs = cc2 >= 200 && cc2 < 300 ? dig(cb2, "locations") : null;
    if (locs && locs[0]) {
      const { status: dc, body: db } = await post(`${base}/buddy/travel/depart`, headers, { location_id: locs[0].id });
      if (dc >= 200 && dc < 300) {
        parts.push(`派 Buddy 去${(dig(db, "location") || {}).name || "?"}`);
      }
    }
  } else if (travel === "traveling") {
    parts.push(`Buddy 旅行中（${(dig(tbd, "location") || {}).name || "?"}）`);
  }

  // 盲盒
  const { status: lc, body: lb } = await get(`${base}/lottery/chances`, headers);
  if (lc >= 200 && lc < 300 && dig(lb, "balance") > 0) {
    const { status: dc, body: db } = await post(`${base}/lottery/draw`, headers, {});
    if (dc >= 200 && dc < 300) parts.push(`开盲盒：${dig(db, "prize_name") || dig(db, "prize") || "未知"}`);
  }

  // 任务
  const { status: tsc2, body: tbd2 } = await get(`${base}/tasks`, headers);
  if (tsc2 >= 200 && tsc2 < 300) {
    for (const t of dig(tbd2, "tasks") || []) {
      const p = t.progress || {};
      if ((p.current || 0) >= (p.target || 1) && t.accept_status !== "claimed" && t.has_reward) {
        const { status: ac } = await post(`${base}/tasks/accept`, headers, { task_code: t.task_code });
        if (ac >= 200 && ac < 300) creditsGained += t.reward_credit || 0;
      }
    }
  }

  // 能量 & 连签
  const { status: ec, body: eb } = await get(`${base}/energy`, headers);
  const energy = ec >= 200 && ec < 300 ? dig(eb, "balance") : null;
  const { status: sc, body: sb } = await get(`${base}/streak`, headers);
  const streakDays = dig(dig(sb, "streak") || {}, "days");

  const tail = [];
  if (energy !== null) tail.push(`能量 ${energy}`);
  if (streakDays !== null) tail.push(`连签 ${streakDays} 天`);
  if (creditsGained) tail.push(`+共 ${creditsGained} 积分`);

  let report = parts.length ? parts.join("；") : "成长中心无可领取项";
  if (tail.length) report += `（${tail.join("，")}）`;

  return { code: 0, result: { result: "GROWTH", report, credits_gained: creditsGained } };
}

// ── 单账户执行 ──────────────────────────────────────────────

async function runForAccount(account, action) {
  let tokenRefreshed = false;
  let refreshError = null;

  if (action === "auto" && shouldProactivelyRefresh(account)) {
    const ref = await refreshAccountToken(account);
    if (ref.ok) tokenRefreshed = true;
    else refreshError = ref.reason;
  }

  let headers;
  try {
    headers = buildHeaders(account);
  } catch (e) {
    return { code: 1, account: account.name, tokenRefreshed, result: { result: "NO_SESSION", report: e.message } };
  }

  const endpoint = getEndpoint(account);

  if (action === "auto") {
    let { code, result } = await runAuto(headers, endpoint);
    if (result.result === "NO_SESSION" && !tokenRefreshed && account.refreshToken) {
      const ref = await refreshAccountToken(account);
      if (ref.ok) {
        tokenRefreshed = true;
        headers = buildHeaders(account);
        ({ code, result } = await runAuto(headers, endpoint));
      } else {
        refreshError = ref.reason;
      }
    }
    if (result.result === "NO_SESSION") {
      if (refreshError) {
        result.report += `（自动续期失败：${refreshError}）`;
      }
      return { code, account: account.name, tokenRefreshed, result };
    }
    const { result: gout } = await runGrowth(headers, endpoint);
    result.growth = gout.report;
    if (gout.credits_gained) result.report += "；" + gout.report;
    if (tokenRefreshed) result.token_refreshed = true;
    return { code, account: account.name, tokenRefreshed, result };
  }
  if (action === "growth") {
    const { code, result } = await runGrowth(headers, endpoint);
    return { code, account: account.name, tokenRefreshed, result };
  }
  if (action === "status" || action === "all") {
    const { status: sc, body: sb } = await post(`${endpoint}/v2/billing/meter/checkin-activity-status`, headers);
    return { code: 0, account: account.name, tokenRefreshed, result: { step: "status", http: sc, body: sb } };
  }
  if (action === "claim") {
    const { status: cc, body: cb } = await post(`${endpoint}/v2/billing/meter/daily-checkin`, headers);
    return { code: 0, account: account.name, tokenRefreshed, result: { step: "claim", http: cc, body: cb } };
  }
  return { code: 0, account: account.name, tokenRefreshed, result: { result: "UNKNOWN", report: `未知操作: ${action}` } };
}

// ── 主入口 ──────────────────────────────────────────────

async function main() {
  const action = process.argv[2] || "auto";

  let loaded;
  try {
    loaded = loadAccounts();
  } catch (e) {
    console.log(JSON.stringify({ result: "ERROR", report: e.message }));
    process.exit(1);
  }
  const { fromMultiEnv, accounts } = loaded;

  if (accounts.length === 0) {
    console.log(JSON.stringify({
      result: "NO_AUTH",
      report: "未找到任何账户配置。请设置环境变量 WORKBUDDY_ACCOUNTS 或 WORKBUDDY_SESSION。",
    }));
    process.exit(2);
  }

  console.error(`[INFO] 共 ${accounts.length} 个账户待处理`);

  const results = [];
  let anyRefreshed = false;
  for (let i = 0; i < accounts.length; i++) {
    const acc = accounts[i];
    const maskedName = maskName(acc.name);
    console.error(`[${i + 1}/${accounts.length}] 正在处理: ${maskedName}`);

    const { result, tokenRefreshed } = await runForAccount(acc, action);
    if (tokenRefreshed) anyRefreshed = true;
    results.push({ account: maskedName, ...result });

    const label = result.result || result.step || "DONE";
    const detail =
      result.report ||
      (result.http !== undefined ? `HTTP ${result.http}` : "");
    console.error(`  → ${label}: ${detail}`);

    // 账户间随机延迟 1-3 秒，避免请求过快
    if (i < accounts.length - 1) {
      const delay = 1000 + Math.random() * 2000;
      await new Promise(r => setTimeout(r, delay));
    }
  }

  // 若有账户刷新了令牌且指定了输出文件，写入最新的 WORKBUDDY_ACCOUNTS 供工作流回写 Secret
  const updatedFile = process.env.WORKBUDDY_UPDATED_ACCOUNTS_FILE;
  if (anyRefreshed && fromMultiEnv && updatedFile) {
    fs.writeFileSync(updatedFile, serializeAccountsForSecret(accounts), {
      encoding: "utf8",
      mode: 0o600,
    });
    console.error(`[INFO] 已将续期后的账户配置写入 ${updatedFile}`);
  }

  // 输出汇总
  const summary = {
    total_accounts: accounts.length,
    results,
  };
  console.log(JSON.stringify(summary, null, 2));

  // 任一账户失败则退出码 1
  const hasError = results.some(r => r.result === "NO_SESSION" || r.result === "ERROR");
  process.exit(hasError ? 1 : 0);
}

main().catch((err) => {
  console.error(JSON.stringify({ result: "ERROR", report: err.message }));
  process.exit(1);
});
