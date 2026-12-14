# GitHub Actions 自动签到设置指南（多账户版）

## 前置条件

1. Fork 本仓库到你的 GitHub 账号
2. 在本机登录 WorkBuddy 桌面端（每个账户都需要登录一次）

## 设置步骤

### 1. 从浏览器登录抓包提取（推荐，新版桌面端已加密本地文件）

新版 WorkBuddy 桌面端（5.12+）已对本地 `workbuddy-desktop.info` 启用 `$wbEncrypted` 加密，无法直接读取明文。推荐通过浏览器导出 `.har` 后用配套脚本一键生成 `WORKBUDDY_ACCOUNTS`：

1. 在浏览器打开 `https://www.workbuddy.cn` 登录页完成登录（先按 `F12` 打开开发者工具 → **Network（网络）**，勾选 `Preserve log`）。
2. 登录完成后，在 Network 面板点击导出 **HAR**（例如保存到 `Downloads\www.workbuddy.cn.har`）。
3. 在仓库目录运行提取脚本（会自动写入已 gitignore 的 `accounts.generated.json` 并复制到剪贴板）：

```powershell
# 单账户提取并复制到剪贴板
node extract-accounts.js --clip

# 追加第 2、3 个账户（分别登录导出 .har 后合并）
node extract-accounts.js --merge --clip path\to\account2.har
```

> ⚠️ 导出的 `.har` 与 `accounts.generated.json` 包含明文令牌，提取并填入 GitHub Secrets 后建议删除 `.har` 文件，切勿上传到公开仓库。

### 2. 提取的关键字段说明

| 字段 | 说明 | 必填 |
|------|------|------|
| `name` | 账户备注名 | ✅ |
| `uid` | 用户 ID | ✅ |
| `accessToken` | 访问令牌 | ✅ |
| `refreshToken` | 刷新令牌（用于自动续期） | ❌（建议保留） |
| `enterpriseId` | 企业 ID | ❌ |
| `domain` | 域名（如 `www.workbuddy.cn`） | ❌ |
| `endpoint` | 接口地址（默认 `https://www.workbuddy.cn`） | ❌ |

### 3. 配置多账户

在 GitHub Secrets 中配置 `WORKBUDDY_ACCOUNTS`，格式为 JSON 数组：

```json
[
  {
    "name": "账户1（备注名，方便识别）",
    "uid": "用户ID",
    "accessToken": "访问令牌"
  },
  {
    "name": "账户2",
    "uid": "用户ID",
    "accessToken": "访问令牌",
    "enterpriseId": "企业ID（如有）",
    "domain": "域名（如有）"
  }
]
```

### 4. 配置 GitHub Secrets

1. 打开你 Fork 的仓库页面
2. 进入 `Settings` → `Secrets and variables` → `Actions`
3. 点击 `New repository secret`
4. 填写：
   - **Name**: `WORKBUDDY_ACCOUNTS`
   - **Secret**: 粘贴 `extract-accounts.js --clip` 复制好的 JSON 数组
5. （可选，强烈推荐 — 实现云端全自动续期）再新增一个 Secret：
   - **Name**: `GH_PAT`
   - **Secret**: 填入一个对本仓库拥有 **Actions secrets (Read and write)** 权限的 GitHub Fine-grained PAT。配置后，每次距令牌过期不足 5 天或遇 401 时，工作流会自动调用 `/v2/plugin/auth/token/refresh` 续期并将新 `accessToken` + `refreshToken` 回写进 `WORKBUDDY_ACCOUNTS`。
6. 点击 `Add secret`

### 5. 启用 GitHub Actions

1. 进入仓库的 `Actions` 页面
2. 点击 `I understand my workflows, go ahead and enable them`
3. 工作流会每天北京时间 04:00 自动执行

### 6. 手动测试

在 `Actions` 页面选择 `WorkBuddy 每日签到` 工作流，点击 `Run workflow` 手动触发一次测试。

## 输出示例

```
[INFO] 共 2 个账户待处理
[1/2] 正在处理: 账户1
  → ALREADY: 今日已签过（今日 +100，连续 12 天，累计 1200 积分）
[2/2] 正在处理: 账户2
  → CLAIMED: 成功领取 100 积分（连续 5 天，累计 500 积分）

{
  "total_accounts": 2,
  "results": [
    {
      "account": "账户1",
      "result": "ALREADY",
      "report": "今日已签过（今日 +100，连续 12 天，累计 1200 积分）"
    },
    {
      "account": "账户2",
      "result": "CLAIMED",
      "report": "成功领取 100 积分（连续 5 天，累计 500 积分）"
    }
  ]
}
```

## 注意事项

### 凭据有效期

- `accessToken` 有效期约 28 天（`refreshToken` 约 30 天）
- 如果签到失败并返回 `NO_SESSION`，需要更新 `WORKBUDDY_ACCOUNTS` 中的明文 `accessToken`
- 注：WorkBuddy 新版桌面端（5.12+）已对本地 `workbuddy-desktop.info` 中的 `accessToken` 启用加密存储（`$wbEncrypted`），直接读取该文件将无法得到明文 Token，需从已登录会话（如网页端请求头 `Authorization: Bearer ...`）中获取明文令牌填入 Secret

### 多账户安全

- 每个账户之间会自动延迟 1-3 秒，避免请求过快
- 建议仓库设为 **Private**
- 不要在公开场合分享 `WORKBUDDY_ACCOUNTS` 内容

## 常见问题

### Q: 如何添加新账户？

A: 更新 `WORKBUDDY_ACCOUNTS` Secret，添加新的账户配置即可。

### Q: 签到失败，提示 "NO_SESSION"

A: 对应账户的登录态已过期或本地凭据已加密（`$wbEncrypted`），需要获取新的明文 `accessToken` 并更新 GitHub Secret `WORKBUDDY_ACCOUNTS` 中对应账户的配置（若多账户中任意一个过期，整体任务也会失败）。

### Q: 可以修改签到时间吗？

A: 编辑 `.github/workflows/daily-signin.yml` 中的 cron 表达式：
```yaml
schedule:
  - cron: '0 20 * * *'   # UTC 20:00 = 北京时间 04:00
```

## 文件结构

```
workbuddy-auto-signin/
├── .github/
│   └── workflows/
│       └── daily-signin.yml    # GitHub Actions 工作流
├── signin.js                   # Node.js 签到脚本（多账户版）
├── signin.bat                  # Windows 批处理（本地用）
├── SETUP-GITHUB.md             # 本说明文档
└── README.md                   # 项目说明
```

---
