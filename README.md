# 节日雷达 · Holiday Radar

面向社交媒体运营的**多用户节日提醒** Demo，跑在 **EdgeOne Pages** 上：不依赖本地电脑、不需要常驻服务器，靠平台定时任务每天自动巡检，命中提醒日就通过 **SMTP 邮件**（可选再加飞书机器人）推送，正文文案由 **AI 生成**、失败时自动退回模板。

- 数据源：法定节假日/调休来自 [`NateScarlet/holiday-cn`](https://github.com/NateScarlet/holiday-cn)；固定日期节日与规则型节日（母亲节、感恩节、黑五等）在代码里算
- 存储：EdgeOne KV，多用户数据按 `uid` 隔离
- 定时：`edgeone.json` 的 `schedules`，默认每天 09:00（Asia/Shanghai）
- 发信：独立 Node Function + nodemailer（Edge 运行时建不了 SMTP 长连接）

---

## 一、能力清单

| 能力 | 说明 |
| --- | --- |
| 多用户 | 注册/登录，各自独立的提醒、渠道、发送记录 |
| 节日导入 | 一键导入某年节日：法定 + 固定 + 规则型，共约 23 条 |
| 法定同步 | 数据缓存在 KV，7 天自动过期；每天巡检顺带刷新当年与次年，也可手动强制同步 |
| 日期对齐 | 同步时自动把「导入生成、未手改日期」的法定节日提醒改到最新安排；手改过的不动 |
| 提前天数 | 每条提醒可多选 T-30/T-15/T-7/T-5/T-3/T-2/T-1/当天，各节点分别提醒 |
| 推送渠道 | 邮件（SMTP）；可另填飞书自定义机器人 Webhook |
| AI 文案 | 按节日 + 倒计时 + 你的补充要求生成 3 条文案 + 1 个选题角度 |
| 幂等 | 同一天同一节点同一提醒只发一次，重复触发不会轰炸 |
| 试跑 | 「试跑（不发信）」只看命中哪些、文案长什么样；「立即巡检」真发 |
| 记录 | 每次投递的渠道结果、文案来源都落库，页面可查 |

---

## 二、目录结构

```
holiday-radar/
├── edgeone.json                     # 定时任务配置 + Node 版本
├── package.json                     # 唯一依赖：nodemailer
├── .env.example                     # 环境变量清单（本地参考，线上在控制台填）
├── index.html                       # 单文件前端（原生 JS）
├── edge-functions/
│   └── api/
│       └── [[default]].js           # 全部 API：鉴权 / KV / 节日 / AI / 调度
├── node-functions/
│   └── api/
│       └── mail.js                  # 只做 SMTP 发信
└── scripts/
    └── test.mjs                     # 本地逻辑自测（内存 KV，不联网不发信）
```

路由规则：`edge-functions/api/[[default]].js` 会兜住 `/api/*` 的所有路径，函数内部自己按 pathname 分发，避免拆成十几个文件重复写工具函数。

---

## 三、法定节假日怎么保持同步

数据源每年更新（国务院一般在上一年 11–12 月公布次年放假安排），所以这套逻辑不是「导入一次就完事」：

| 环节 | 行为 |
| --- | --- |
| 缓存 | 抓取结果存进 KV 的 `hol_stat_{年份}`，含 `ts` / `source` / `list` |
| 过期 | 7 天后视为过期；过期才联网，平时不产生请求 |
| 自动刷新 | 每次 `/api/cron/tick` 开头顺带刷新当年与次年；网络失败只记录不报错，不影响提醒 |
| 手动同步 | 页面「同步法定节假日」→ `POST /api/sync`（`force: true` 强制绕过缓存） |
| 日期对齐 | 只处理 `src: "statutory"` 的提醒，按 `srcName` 匹配节日名，日期不同就更新 |
| 手改保护 | 用 PUT 改过日期的提醒会打上 `dateEdited`，同步时跳过并列进 `skipped` |
| 未发布年份 | 例如 2028 年的安排还没出，接口返回 `published: false`，页面显示「尚未公布」，不会覆盖其他年份 |

`GET /api/sync` 返回各年份的状态，首页工具栏下方那行灰字就是它：

```
法定节假日数据 · 2026 年：7 条（缓存） · 2027 年：7 条（刚拉取） · 更新于 2026-12-12
```

---

## 四、部署步骤

### 1. 推代码

把整个目录推到一个 Git 仓库（GitHub / Gitee 都行）。

### 2. 在 EdgeOne Pages 建项目

控制台 → Pages → 新建项目 → 导入 Git 仓库。构建产物目录留空（本项目是纯静态 `index.html` + 函数），框架预设选「其他」。

### 3. 绑定 KV

先开通：控制台 → **KV 存储** → 「立即申请」开通 KV 账户（1 GB 容量、最多 10 个命名空间），再「创建命名空间」，名字随意。

绑定有两个入口，任选其一，**变量名称都必须是 `HOLIDAY_KV`**：

- **从 KV 侧绑**：KV 存储 → 点进命名空间详情 → 左侧「关联项目」→「绑定项目」→ 变量名称 `HOLIDAY_KV`、项目选 `holiday-remind` → 保存
- **从项目侧绑**：项目详情 → 左侧「KV 存储」→「绑定命名空间」→ 变量名称 `HOLIDAY_KV`、命名空间选刚建的 → 确定

几个容易踩的点：

- 「变量名称」就是代码里直接用的全局变量名，填成别的（比如 `MY_KV`）代码读不到，接口会返回 `kv_not_bound`。本项目两种读法都兼容（先全局、再 `env.HOLIDAY_KV`）。
- KV 目前**只能在 Edge Functions 里调用**，Node 发信函数里用不了——本项目也没在那儿用。
- KV 的 key 只支持数字、字母、下划线，所以代码里的 key 都长这样：`u_<uid>`、`v_<uid>_<eid>`、`hol_stat_<年份>`。自己扩展时别用冒号，线上会写不进去。
- 绑完或改了绑定，重新部署一次才生效。

### 4. 配环境变量

控制台 → 项目设置 → 环境变量（值长度上限 500 字节）。

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `CRON_SECRET` | 是 | 定时任务口令，要和 `edgeone.json` 里 `payload.cron_secret` 完全一致 |
| `INTERNAL_SECRET` | 是 | Edge 调 Node 发信函数的内部口令，随便一串随机字符 |
| `SMTP_HOST` | 是 | 如 `smtp.qq.com` / `smtp.163.com` / `smtp.feishu.cn` |
| `SMTP_PORT` | 是 | 465（SSL）或 587（STARTTLS） |
| `SMTP_SECURE` | 否 | `true`/`false`，不填则端口 465 自动按 SSL |
| `SMTP_USER` | 是 | 发信邮箱账号 |
| `SMTP_PASS` | 是 | **授权码**，不是登录密码 |
| `MAIL_FROM` | 否 | 发件人显示，如 `节日雷达 <alert@yourdomain.com>`；不填用 `SMTP_USER` |
| `MAKERS_MODELS_KEY` | 否 | EdgeOne Models 的 Key；不填则文案全部走模板 |
| `AI_BASE_URL` | 否 | 默认 `https://ai-gateway.edgeone.link/v1`，可换成任意 OpenAI 兼容地址 |
| `AI_MODEL` | 否 | 默认 `@makers/deepseek-v4-flash` |
| `AI_API_KEY` | 否 | 用第三方 OpenAI 兼容服务时填这里（优先级高于 `MAKERS_MODELS_KEY`） |

`CRON_SECRET` 和 `INTERNAL_SECRET` 是**两个不同用途的口令，不要填成同一个值**：

- `CRON_SECRET`：校验「平台定时任务调 `/api/cron/tick`」的身份，必须与 `edgeone.json` 里的 `payload.cron_secret` 一致，否则定时任务会被 403 挡掉。
- `INTERNAL_SECRET`：校验「Edge Function 调 Node 发信函数 `/api/mail`」的身份，只在服务端之间流转，外部拿不到也猜不到。

两者混用不会报错，但等于一把钥匙开两把锁——任何一处泄露都会同时打穿两个入口。

口令用随机串，别用 `123456` 这类：

```bash
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
```

### 5. 改定时任务口令

打开 `edgeone.json`，把 `REPLACE_WITH_YOUR_CRON_SECRET` 换成你填的 `CRON_SECRET`，再提交部署。

```json
{
  "nodeVersion": "22.11.0",
  "schedules": [
    {
      "name": "holiday-daily",
      "cron": "0 9 * * *",
      "timezone": "Asia/Shanghai",
      "method": "POST",
      "path": "/api/cron/tick",
      "payload": { "cron_secret": "你的口令" }
    }
  ]
}
```

> 若 `timezone` 字段在你的账号下不生效（官方字段表未列该项），把 cron 换成 `0 1 * * *`，对应北京时间 09:00。

### 6. 打开站点验收

1. 注册账号 → 选年份 → 点「导入节日」，应出现约 23 条
2. 点任意一条的「测试」，看邮箱是否收到
3. 点「试跑（不发信）」，确认命中列表与文案；再点「立即巡检」真发
4. 顶部「服务状态」为「正常」表示 KV 与 SMTP 都通了；鼠标悬停可看 AI 模型是否就绪

---

## 五、SMTP 参数速查

| 邮箱 | HOST | PORT | 备注 |
| --- | --- | --- | --- |
| QQ 邮箱 | `smtp.qq.com` | 465 | 设置里开 SMTP 后拿授权码 |
| 163 邮箱 | `smtp.163.com` | 465 | 同上，授权码即 `SMTP_PASS` |
| 飞书邮箱 | `smtp.feishu.cn` | 465 | 企业邮箱可用，发件人域名需一致 |
| Gmail | `smtp.gmail.com` | 465 | 需要应用专用密码（开了两步验证） |

自建域名发信请把 SPF、DKIM、DMARC 配好，否则容易进垃圾箱。批量场景建议改用事务邮件 API（Resend / Brevo / 阿里云 DirectMail），本项目留了 `sendEmail()` 一个函数，替换起来只改这一处。

---

## 六、本地调试

```bash
npm install
npm test          # 内存 KV 跑完整流程，不联网不发信
npm run dev       # 需要 edgeone CLI：npm i -g edgeone
```

`npm test` 覆盖：注册/登录/鉴权、提醒增删改、倒计时、文案模板兜底、cron 口令校验、dry run 不发送、无 SMTP 时的失败降级、日志落库、多用户隔离。当前 38 项全部通过（含一条「KV key 只含字母数字下划线」的兜底断言，对齐平台限制）。

---

## 七、已知限制（Demo 定位，别直接当生产用）

1. **口令散列是 demo 级**：`SHA-256(pepper + salt + password)`，为的是不撞 Edge 的 CPU 限制。真上线换 PBKDF2/Argon2。
2. **法定节日取「当年假期首日」**：清明、春节这类遇到周末连休时，导入的日期可能早于节日当天（例如 2027 清明取 4/3 而非 4/5）。列表里可以直接改日期，或加一条自己的。
3. **KV 没有事务**：同一秒内并发触发可能重复入账，幂等靠「先查标记再写」+ 定时任务串行，够 demo 用。
4. **定时任务失败不重试**：平台不保证重试，也不告警。生产建议在 `/api/cron/tick` 末尾加一条「发给自己」的心跳邮件。
5. **AI 有成本**：Makers Models 免费额度是账号维度共享的，用完会自动降级成模板文案，不会报错中断。
6. **邮件只是提醒渠道之一**：重要节点建议「邮件 + 飞书机器人」双通道，邮件适合归档和周汇总。

---

## 八、还能往上加什么

- 周汇总模式：每周一早上发一封「本周节日一览」，减少邮件条数
- 节日配图：AI 文案已有，图可以走外部生图 API，在邮件模板里换成 `<img src>` 外链
- 农历生日 / 自定义纪念日：给提醒加 `type: 'custom'`，跳过节日校验
- 团队共享：加 `team_id`，把提醒挂到团队而不是个人
