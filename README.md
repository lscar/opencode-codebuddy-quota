<p align="center">
  <img src="assets/codebuddy-quota.png" alt="WorkBuddy Quota 项目图标" width="128">
</p>

# opencode-codebuddy-quota

OpenCode 插件：在状态栏显示 WorkBuddy 额度胶囊，并把 WorkBuddy 的模型接入模型选择器。

支持 **国内站**（`www.workbuddy.cn`）与 **国际站**（`www.workbuddy.ai`），两站各自登录、各自额度、在一个弹窗里切换。

## 功能

- **每日签到**：启动 5 分钟后检查今日签到，未签则自动领取（只在国内站、活动开启时）；已签按「账号 + 日期」记录去重。未签时胶囊右上角亮感叹号，点弹窗里的「领取」可立即签。
- **多账号**：同一站点可存多个账号，在额度弹窗里切换；设置页的「账号」区可改名、清除别名、删除账号（当前账号不可删）。
- **额度胶囊**：会话标题栏显示本周期剩余积分、使用节奏（快于/慢于时间）、到期/重置时间；需要登录时显示琥珀色角标。
- **额度弹窗**：点击胶囊打开，可切换国内/国际站、手动刷新、登录。样式跟随 OpenCode 主题，带克制的柔光与动效。
- **模型接入**：按 WorkBuddy 客户端逻辑从 `/v3/config` 自动生成模型清单——国际站过滤 Pro-only 模型、同名模型保留免费版、名称标注倍率；国内站同理。模型数据随上游自动更新，不写死。
- **模型映射**：设置页按厂商分组展示模型；「编辑映射」打开自建模糊搜索弹窗，按厂商名或模型名前缀即时检索 models.dev 目录选择映射。目录基于 OpenCode 自带的 models.dev v11 数据读取，遇到不兼容版本会在设置页给出明确提示，不会静默用错价格。
- **内置代理**：本地 `127.0.0.1:7688`，按 `/cn/v2`、`/intl/v2` 选站并转发到对应 WorkBuddy 网关，同时注入 JWT、`x-domain` 与统一 User-Agent；国际站自动补齐渠道校验头与身份提示词。瞬时网络错误与网关 502/503/504 会按 1s/2s/4s 退避最多重试 3 次。
- **自包含登录**：浮层点「登录」→ 浏览器授权 → 轮询获取凭据，写入自己的缓存，不依赖官方 CLI，也不读写 CLI 的认证文件。
- **JWT 自动刷新**：凭据过期前自动续期；失败冷却、登录后强制回填额度等边界均已处理。

## 安装

在 OpenCode 全局配置（`~/.config/opencode/opencode.jsonc` 或 `.json`）里加入本插件：

```jsonc
{
  "plugins": ["opencode-codebuddy-quota"]
}
```

固定版本时写成 `"opencode-codebuddy-quota@<version>"`。

插件首次运行会把模型写入 provider `codebuddy-cn` / `codebuddy-intl`；在 `/model` 里选择对应模型即可对话。

## 登录

1. 点击状态栏的额度胶囊打开弹窗。
2. 在需要登录的站点标签上点「登录」，浏览器会打开授权页。
3. 完成授权后插件自行轮询获取凭据，胶囊与弹窗自动刷新。

凭据、签到记录和限流状态都保存在 `~/.config/opencode/codebuddy-quota.json` 的 `auth` / `checkin` / `ratelimit` 分节中，可删除该文件后重新登录。

## 配置

高级映射配置默认生成在 `~/.config/opencode/codebuddy-quota.json`，与 `opencode.json(c)` 同目录，便于直接编辑；文件不存在时插件会写入一份默认值。文件里的 `plugin_version` 是配置文件版本号（取插件 `package.json` 的 `version`）：当它落后于插件版本时，插件会自动标准化配置结构（移除已废弃字段、补齐缺失默认项、清理旧账号字段并更新版本号，保留你所有有效设置与账号状态，刷新前保留 `.bak`）；只有显式开启 `overwrite_config` 时，才会进一步把映射等默认项整体重置：

```jsonc
{
  "models": {},
  "excluded_models": [],
  "package_version": "2.0.90",
  "overwrite_config": false
}
```

- `models`：WorkBuddy 模型 id → models.dev 坐标，默认为空，由用户按需映射；未映射的模型仍会进入选择器，但名字末尾带 `*`，且不带可信价格与厂商档位（上游标为免费的仍是零价）。可在设置页的模型区点「编辑映射」用搜索弹窗选择，改完立即按厂商分组刷新；也可直接编辑本文件（格式 `"<workbuddy-id>": { "provider": "<models.dev-provider>", "model": "<model-id>" }`）。
- `excluded_models`：硬排除的模型 id（含虚拟路由档位与别名），默认为空；虚拟档位（如 `auto`、`max-model`）如需隐藏，请手动加入此列表。
- `overwrite_config`：默认 `false`；设为 `true` 后，文件里的 `plugin_version` 落后于插件版本时，插件会整体覆盖该文件。覆盖前会把旧文件备份为 `.bak`（单份，每次覆盖都会被最新一次覆盖），版本比较只按 `x.y.z` 数字段，忽略预发布与构建元数据（如 `-rc.1`、`+build`）。
- `plugin_version`：由插件写入的标记，记录该文件是按哪个插件版本生成的，用户无需编辑。
- `package_version`：写入 provider 的 `@ai-sdk/openai-compatible` 版本，取插件测试通过的版本（默认值见 `config.default.json`），会随上游 npm 包更新；由插件维护，用户无需手动填写。
- `auto_activities`：默认 `true`；自动参加活动开关（启动 5 分钟后自动签到并派出/领取猫猫旅行，已完成跳过）。关闭后只在弹窗里手动操作。
- `refresh_minutes`：后台拉取额度的间隔，1–30 分钟，默认 10。

签到记录写在 `~/.config/opencode/codebuddy-quota.json` 的 `checkin` 分节（按账号 id 记本地日期），可删除该分节后重新签到。旧的 `codebuddy-quota-auth.json`、`codebuddy-quota-checkin.json`、`codebuddy-quota-ratelimit.json` 会在首次写入时自动合并并删除。

默认配置见 `config.default.json`。

## 开发

前置：本机有 `bun`。

```sh
bun install
bun run check        # typecheck + 全部测试
```

插件由三部分构成（同一个 npm 包）：

- `server.ts` / `src/server/*`：额度取数、模型导入、本地代理、RPC。
- `gui/`：桌面端 GUI（状态栏胶囊与弹窗），Psychoscript 插件（`plugin.toml` + CommonJS）。
- `rpc.ts`：服务端与 GUI 之间的契约。

## 限制

- 签到只在签到活动开启的站点生效；实测国际站没有签到活动，因此只对国内站执行，且不会在无活动时亮感叹号。
- 启动签到是一次性检查（启动后 5 分钟），没有每日定时器；OpenCode 没开的那天不会签到。
- 本地代理是 "confused deputy"：本机任意进程都能借它用 JWT 调上游，接受此风险。
- 模型倍率名称来自上游 `credits` 字段；上游未声明时倍率标签会省略。
- 7688 网关在同进程的多个 workspace 间共享，且沿用**首个绑定实例**的凭证与配置（store / models）。因此插件重载后在 GUI 里重新登录，代理仍用首实例的旧凭证；若上游返回 401/403，日志会提示「重启 OpenCode 或重新登录」以刷新凭证。这是单监听实例设计的已知取舍。

## License

MIT
