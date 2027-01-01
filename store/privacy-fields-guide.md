# 「隐私权规范」标签页逐项填写指南

> 对应 Google 官方后台左侧菜单「**隐私权规范 / Privacy practices**」。官方文档：<https://developer.chrome.com/docs/webstore/cws-dashboard-privacy?hl=zh-CN>
> 所有准备直接粘贴的长文本都已在 `store/fields/` 下保存为纯文本 `.txt` 文件（不含 Markdown 符号，直接复制粘贴即可）。权限理由推荐粘贴英文，方便 Google 全球审核团队直接阅读；下面附中文解释供你核对。

## 1. 单一用途说明（Single purpose）

- 复制文件：`store/fields/single-purpose.txt`
- 内容如下（1–2 句话，明确且不宽泛）：
  ```text
  Sync Chrome bookmarks between multiple Chrome profiles (Google accounts) using either a user-chosen local folder or the user's own Tencent Weiyun cloud folder, with Git-style version history, 3-way merge and conflict resolution.
  ```
- 中文含义：通过用户自选的本地文件夹或用户自己的腾讯微云目录，在多个 Chrome 配置文件（Google 账号）之间同步 Chrome 书签，具备 Git 式版本历史、三方合并与冲突解决。

## 2. 权限理由（Permission justification）

后台会根据上传 zip 内 `manifest.json` 里声明的权限自动列出对应输入框。**把下面每个权限对应的 `.txt` 文件全文粘进对应输入框**：

| 后台列出的权限项 | 粘贴文件（`store/fields/` 下） | 中文核对摘要 |
|---|---|---|
| `bookmarks` | `perm-bookmarks.txt` | 通过 `chrome.bookmarks` 读取标题/URL/层级/顺序，把合并结果写回 Chrome（创建、更新、移动、删除），实现跨 Profile 同步；不发给开发者。 |
| `storage` | `perm-storage.txt` | 在 `chrome.storage.local` 保存设置与用户填写的微云 API Key，在 IndexedDB 保存基线/缓存/自动备份；**明确说明从不使用 `chrome.storage.sync`**，避免 Key 漫游到其它账号。 |
| `alarms` | `perm-alarms.txt` | 按用户设置的间隔（默认本地 1 分钟 / 微云 5 分钟）做后台定期拉取，即使用户没打开弹窗也能同步；只做同步不做统计追踪。 |
| `notifications` | `perm-notifications.txt` | 三方合并出现未解决冲突（或鉴权/额度暂停）时弹一次桌面通知配合角标提醒用户；通知内容不含书签 URL 和个人数据。 |
| `declarativeNetRequest` | `perm-declarativeNetRequest.txt` | **重点审核项**，理由写得非常具体：微云接口返回临时下载 URL + 临时 Cookie，而 `fetch` 不能直接设置 Cookie 请求头；只在本次下载用临时 session 规则对该**精确 URL**（`^URL$` 正则）改 `Cookie` 头，`fetch` 用 `credentials:'omit'`，`finally` 立即删除规则；不拦截、不重定向、不读网页内容、不是广告过滤。 |
| `identity` | `perm-identity.txt` | 仅调 `getProfileUserInfo({accountStatus:'ANY'})` 和 `onSignInChanged` 获取当前 Profile 邮箱作默认显示名；**明确声明绝不调用 `getAuthToken` / `launchWebAuthFlow`**，不申请 OAuth token。 |
| `identity.email` | `perm-identity-email.txt` | 配合 `identity` 返回邮箱，只作可手动覆盖的默认作者标签；仅写入用户自己的同步仓库提交记录，不发给开发者。 |

### 主机权限理由（Host permissions / 网站访问权限）

后台可能把 `host_permissions` 显示为一个「网站/主机权限」总输入框，也可能把每个匹配模式各列一个输入框：

- 如果有**单个总输入框**：把 `perm-host-https.txt` 与 `perm-host-localhost.txt` 两段文字**拼接在一起**粘贴进去。
- 如果是**按域名分开的输入框**：
  - `https://*/*` → 粘贴 `perm-host-https.txt`
  - `http://127.0.0.1/*` 或 `http://localhost/*` → 各粘贴 `perm-host-localhost.txt`

审核关注点提醒：官方审核文档明确说 `https://*/*` 这类广泛主机权限会拉长人工审核时间。我们的 `perm-host-https.txt` 已清楚解释了为什么下载域名动态不能写死单一静态域、且**没有 `content_scripts`**、后台 `fetch` 只访问配置的微云接口与微云返回的直链，并可在测试说明中引导审核员在 Service Worker 的 Network 面板核实（只请求微云后端时不会访问任何其它网站）。这是真实且与代码一致的说明。

## 3. 远程代码（Remote code）

- 问题形如：「您的扩展程序是否执行远程代码？」/ “Does your item use remote code?”
- **选择：「否，我没有使用远程代码」（`No, I am not using remote code`）。**
- 依据（已代码扫描核实）：源码中没有 `eval`、`new Function`、远程 `<script src>` 或远程 `importScripts`，没有内容脚本；从微云下载的 JSON 文件只作为书签快照/提交数据解析，绝不作为代码执行。

## 4. 数据使用（Data usage / 数据使用披露与认证）

官方要求两组复选框：第一组声明处理（收集/使用/传输）了哪些类型的用户数据，第二组确认有限使用与数据使用合规声明。官方 FAQ 明确：**即使在本地处理、不传外部服务器，也必须如实披露处理的用户数据**。下面勾选与我们的隐私政策、代码行为三者完全一致：

### 第一组：勾选这 3 项数据类型

| 后台复选框名称（中/英） | 是否勾选 | 对应真实行为（如旁边有说明框可一并简述） |
|---|---|---|
| **个人身份信息**（Personally identifiable information，例如姓名、电子邮件地址） | **勾选** | 通过 `chrome.identity` 读取当前账号邮箱，仅作默认显示名称标签；随提交作者字段存入用户自己的同步仓库。说明（可粘贴）：`Chrome profile email used only as the editable local display label; saved as commit author label inside the user's own chosen repository. Never sent to developer.` |
| **身份验证信息**（Authentication information，例如密码、凭据、身份验证 Cookie） | **勾选** | 用户主动输入的微云 API Key 存本机 `chrome.storage.local` 并发给微云官方鉴权；微云下发的临时下载 Cookie 仅用于当次文件下载。说明（可粘贴）：`User-entered Weiyun API key stored in chrome.storage.local and sent only to Weiyun official API for authentication; temporary download cookies used only for the requested Weiyun download.` |
| **网站内容**（Website content，或界面上的书签/网站数据项） | **勾选** | 同步书签的标题、URL（网页地址）、目录名称与层级（书签数据本身是同步的对象）。 |

**其余数据类型不要勾**：财务和付款信息、健康信息、位置信息、个人通信、密码/表单数据（除上面已勾的身份验证凭据外）本扩展完全不涉及。
关于 **「网页浏览记录」（Web browsing activity）**：扩展读取的是用户主动保存的**书签**（存入同步仓库），并不收集或上传浏览器的历史访问记录（`chrome.history` 未使用）。因此按「网站内容」勾选并在说明中写明「仅用户书签的标题与 URL」是准确一致的；若个别审核员回信要求把书签 URL 也归入浏览记录项补充勾选，按其指示补勾即可（补勾只是商店标签多披露一项，不会判违规；漏勾才危险）。

### 第二组：数据使用 / 有限使用认证复选框（全部勾选）

后台列出的所有「认证声明」类复选框（英文文案通常围绕下面几条）请**全部勾选**，本扩展每一条都完全满足：

1. **不将用户数据出售给第三方 / 不出售数据**（Do not sell user data to third parties）——从不卖数据，也没有收入模式。
2. **仅将数据用于提供或改善扩展的单一用途（及直接相关运营目的）**——只做书签同步、合并、冲突解决与本地备份，不做无关用途、画像或市场研究。
3. **不将数据用于个性化广告、再营销或兴趣定向广告，不向广告平台/数据经纪商提供数据**——无广告、无追踪 SDK。
4. **不将用户数据用于信用评估或放贷**（如单列此项）——不涉及金融信贷。
5. **不允许人工读取用户数据（除用户明确同意、匿名聚合、安全反滥用或法律要求外）**——开发者根本没有接收数据的服务器，无人能读到你的书签。

> 核对一致性：隐私政策第 8 节已经写入了 Google 官方要求的英文原句：
> `The use of information received from Google APIs will adhere to the Chrome Web Store User Data Policy, including the Limited Use requirements.`
> 并逐条承诺了允许用途、允许传输、禁止广告、禁止人工查阅，和以上勾选 100% 吻合。

## 5. 隐私权政策网址（Privacy policy URL）

- 填写：
  ```text
  https://cobylee66.github.io/chrome-bookmark-sync/privacy/
  ```
  （这是本仓库 `docs/privacy/index.html` 的 GitHub Pages 公开地址，仓库根目录 `PRIVACY.md` 内容与之完全一致。）
- 备用地址（万一 GitHub Pages 尚未生成完成时可临时使用，均为公开可访问页面）：
  ```text
  https://github.com/CobyLee66/chrome-bookmark-sync/blob/main/PRIVACY.md
  ```

填完该页记得点击页面底部「**保存**」（Save）按钮。
