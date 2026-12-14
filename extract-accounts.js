#!/usr/bin/env node
/**
 * 从浏览器导出的 www.workbuddy.cn.har 中提取 WORKBUDDY_ACCOUNTS JSON。
 *
 * 用法：
 *   node extract-accounts.js                          # 默认读取 Downloads/www.workbuddy.cn.har
 *   node extract-accounts.js a.har b.har              # 一次提取多个账号 HAR
 *   node extract-accounts.js --merge c.har            # 合并到已有的 accounts.generated.json
 *   node extract-accounts.js --clip                   # 提取后复制到系统剪贴板（Windows）
 *   node extract-accounts.js --out my.json            # 指定输出文件路径
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawnSync } = require("child_process");

function parseArgs(argv) {
  const opts = {
    files: [],
    out: path.join(__dirname, "accounts.generated.json"),
    merge: false,
    clip: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--merge") opts.merge = true;
    else if (a === "--clip") opts.clip = true;
    else if (a === "--out" && argv[i + 1]) opts.out = path.resolve(argv[++i]);
    else if (!a.startsWith("-")) opts.files.push(path.resolve(a));
  }
  if (opts.files.length === 0) {
    const def = path.join(os.homedir(), "Downloads", "www.workbuddy.cn.har");
    if (fs.existsSync(def)) opts.files.push(def);
  }
  return opts;
}

function safeJson(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function decodeJwtPayload(token) {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length < 2) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function maskUid(uid) {
  if (typeof uid !== "string" || uid.length < 10) return "***";
  return `${uid.slice(0, 6)}...${uid.slice(-4)}`;
}

function extractFromLoginResponseJson(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  const parsed = JSON.parse(raw);
  const data = parsed && parsed.data ? parsed.data : parsed;
  if (!data || typeof data.accessToken !== "string") {
    throw new Error(`在 ${path.basename(filePath)} 中未找到 data.accessToken`);
  }
  const jwt = decodeJwtPayload(data.accessToken);
  const uid = (jwt && (jwt.uid || jwt.sub)) || data.uid;
  if (!uid) {
    throw new Error(`无法从 ${path.basename(filePath)} 的 accessToken JWT 中解析 uid`);
  }
  let domain = "www.workbuddy.cn";
  if (jwt && typeof jwt.iss === "string") {
    try {
      domain = new URL(jwt.iss).hostname || domain;
    } catch {}
  }
  const entry = {
    name: (jwt && (jwt.nickname || jwt.preferred_username)) || `账户-${uid.slice(0, 6)}`,
    uid,
    accessToken: data.accessToken,
  };
  if (typeof data.refreshToken === "string" && data.refreshToken) {
    entry.refreshToken = data.refreshToken;
  }
  if (jwt && typeof jwt.enterprise_id === "string" && jwt.enterprise_id) {
    entry.enterpriseId = jwt.enterprise_id;
  }
  entry.domain = domain;
  entry.endpoint = `https://${domain}`;
  return {
    entry,
    expiresAt: jwt && jwt.exp ? new Date(jwt.exp * 1000).toISOString() : null,
  };
}

function extractFromFile(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  const parsed = JSON.parse(raw);
  if (parsed && parsed.log && Array.isArray(parsed.log.entries)) {
    return extractFromHar(filePath);
  }
  return extractFromLoginResponseJson(filePath);
}

function extractFromHar(harPath) {
  const raw = fs.readFileSync(harPath, "utf8");
  const har = JSON.parse(raw);
  const entries = (har.log && har.log.entries) || [];

  const tokens = [];
  const accounts = [];

  for (const e of entries) {
    const url = (e.request && e.request.url) || "";
    const status = e.response && e.response.status;
    if (status < 200 || status >= 300) continue;
    const body = safeJson(e.response && e.response.content && e.response.content.text);
    if (!body || typeof body !== "object") continue;
    const data = body.data;
    if (!data || typeof data !== "object") continue;

    if (
      typeof data.accessToken === "string" &&
      (url.includes("/console/login/") || url.includes("/auth/token/refresh") || url.includes("/login/enterprise"))
    ) {
      tokens.push({
        accessToken: data.accessToken,
        refreshToken: typeof data.refreshToken === "string" ? data.refreshToken : null,
        url,
      });
    }

    if (typeof data.uid === "string" && url.endsWith("/console/account")) {
      accounts.push(data);
    } else if (Array.isArray(data.accounts) && url.endsWith("/console/accounts")) {
      for (const acc of data.accounts) {
        if (acc && typeof acc.uid === "string") accounts.push(acc);
      }
    }
  }

  if (tokens.length === 0) {
    throw new Error(`在 ${path.basename(harPath)} 中未找到包含 accessToken 的登录响应（需包含 /console/login/enterprise 请求）`);
  }

  // 取最后一次登录得到的最新令牌；按 JWT 或 /console/account 匹配用户信息
  const latestToken = tokens[tokens.length - 1];
  const jwt = decodeJwtPayload(latestToken.accessToken);
  const matchedAccount =
    accounts.find((a) => jwt && (a.uid === jwt.uid || a.uid === jwt.sub)) ||
    accounts[accounts.length - 1] ||
    {};

  const uid = matchedAccount.uid || (jwt && (jwt.uid || jwt.sub));
  if (!uid) {
    throw new Error(`在 ${path.basename(harPath)} 中未找到账户 uid（需包含 /console/account 响应）`);
  }

  let domain = "www.workbuddy.cn";
  try {
    domain = new URL(latestToken.url).hostname || domain;
  } catch {}

  const entry = {
    name: matchedAccount.nickname || `账户-${uid.slice(0, 6)}`,
    uid,
    accessToken: latestToken.accessToken,
  };
  if (latestToken.refreshToken) {
    entry.refreshToken = latestToken.refreshToken;
  }
  if (matchedAccount.enterpriseId) {
    entry.enterpriseId = matchedAccount.enterpriseId;
  }
  entry.domain = domain;
  entry.endpoint = `https://${domain}`;

  return {
    entry,
    expiresAt: jwt && jwt.exp ? new Date(jwt.exp * 1000).toISOString() : null,
  };
}

function copyToClipboard(text) {
  if (process.platform === "win32") {
    const b64 = Buffer.from(text, "utf8").toString("base64");
    const ps = `$t=[System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')); Set-Clipboard -Value $t`;
    const res = spawnSync("powershell", ["-NoProfile", "-Command", ps], {
      encoding: "utf8",
    });
    return res.status === 0;
  }
  if (process.platform === "darwin") {
    const res = spawnSync("pbcopy", { input: text, encoding: "utf8" });
    return res.status === 0;
  }
  return false;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.files.length === 0) {
    console.error("未找到 HAR 文件。用法: node extract-accounts.js [--merge] [--clip] <path-to.har>");
    process.exit(1);
  }

  const byUid = new Map();
  if (opts.merge && fs.existsSync(opts.out)) {
    const existing = JSON.parse(fs.readFileSync(opts.out, "utf8"));
    if (Array.isArray(existing)) {
      for (const acc of existing) {
        if (acc && acc.uid) byUid.set(acc.uid, acc);
      }
    }
  }

  for (const file of opts.files) {
    if (!fs.existsSync(file)) {
      console.error(`文件不存在: ${file}`);
      process.exit(1);
    }
    const { entry, expiresAt } = extractFromFile(file);
    byUid.set(entry.uid, entry);
    console.error(
      `[OK] 提取成功: ${path.basename(file)} -> uid=${maskUid(entry.uid)}, hasRefresh=${Boolean(entry.refreshToken)}, exp=${expiresAt || "unknown"}`
    );
  }

  const result = Array.from(byUid.values());
  const jsonText = JSON.stringify(result, null, 2);
  fs.writeFileSync(opts.out, jsonText + "\n", { encoding: "utf8", mode: 0o600 });
  console.error(`[SAVED] 已写入 ${result.length} 个账户到: ${opts.out}（已在 .gitignore 中忽略）`);

  if (opts.clip) {
    if (copyToClipboard(jsonText)) {
      console.error("[CLIPBOARD] 已复制到系统剪贴板，可直接粘贴到 GitHub Secret WORKBUDDY_ACCOUNTS");
    } else {
      console.error("[WARN] 自动复制到剪贴板失败，请直接打开上述文件复制");
    }
  }
}

main();
