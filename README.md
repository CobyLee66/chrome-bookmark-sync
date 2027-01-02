# ChromeBookmarkSync — 多账号书签同步（本地文件夹 / 腾讯微云）

一个 Manifest V3 Chrome 扩展，用于在多个 Google 账号之间同步 Chrome 书签。支持两类同步仓库：

- **本地文件夹仓库**：扩展通过浏览器原生 File System Access API 直接读写你选择的本地目录（例如 `D:\BookmarkSync`）。适合同一台电脑上的多个 Chrome 配置文件互相同步，完全离线、不依赖任何外部程序或网络服务。
- **腾讯微云仓库**：扩展直接调用腾讯微云官方 MCP Server（`https://www.weiyun.com/api/v3/mcpserver`），支持跨电脑、跨设备同步。

**纯扩展实现，零外部组件**：不需要安装本地桥接器（Native Messaging Host），不需要 `.exe`、Python 环境、注册表项或后台服务。加载解压扩展即可使用。

版本管理参照 Git 的思想：书签快照保存为按内容哈希寻址的不可变对象，同步时做**共同基线三方合并（3-way merge）**。并发冲突由用户在冲突页处理，解决结果写回共享仓库后，其它账号同步时直接继承，不必重复处理同一个冲突。

---

## 1. 使用前提：多个 Chrome 配置文件（多账号隔离）

Chrome 的书签 API（`chrome.bookmarks`）只能访问扩展所在 **Chrome 配置文件（Profile）** 的书签。在网页右上角切换 Google 网页登录态，并不会切换 Chrome 书签的所属账号。

因此同步多个 Google 账号的标准方式是：

1. 为每个 Google 账号建立独立的 Chrome 配置文件（个人资料），并在各自配置文件中登录相应的 Google 账号。
2. 在每个配置文件中加载本扩展（加载同一个 `extension/dist` 目录）。
3. 让所有配置文件连接**同一个仓库**（指向同一个本地文件夹，或微云上的同一个云端目录）。

扩展不需要你的 Google 密码或 Cookie，也不会向 Google 接口请求 OAuth 令牌（只通过 `chrome.identity.getProfileUserInfo` 读取当前配置文件的登录账号邮箱用于命名）。

---

## 2. 构建与安装（纯解压扩展，无需装桥接器）

### 2.1 环境要求
- Windows 10 / 11（已在 Windows + Google Chrome 159 实测；其它桌面 Chromium 内核浏览器原理相同，但本仓库的本地路径与自动化以 Windows 为主）
- Node.js（建议 22+，开发环境为 Node 26 / npm 11）

### 2.2 构建步骤
在项目根目录执行：

```bash
npm install
npm run build
```

构建产物位于 `extension/dist`。

### 2.3 在每个 Chrome 配置文件中加载
1. 打开对应 Google 账号的 Chrome 配置文件窗口，地址栏访问 `chrome://extensions`。
2. 开启右上角 **开发者模式**。
3. 点击左上角 **加载已解压的扩展程序**，选择 `<项目路径>\extension\dist`。
4. 在每个需要同步的 Chrome 配置文件中重复此步骤。

> 关于固定扩展 ID：`extension/public/manifest.json` 中的 `"key"` 字段是一个** RSA 公开公钥**（不是私钥），作用是让所有以解压方式加载本目录的 Chrome 配置文件获得相同的扩展 ID。私钥保存在本地被 `.gitignore` 忽略的 `keys/` 目录中，永远不会上传仓库，日常加载扩展也不需要私钥。如需在本地重新生成一套新密钥可运行 `npm run keys:init`（除非加 `--force`，否则不会覆盖 manifest 中已有的公钥）。

---

## 3. 配置同步仓库

打开扩展的设置页（点击工具栏图标 →「设置与历史」，或在扩展详情中点「扩展程序选项」）。

### 3.1 本地文件夹模式（推荐同机多账号）
1. 在第一个配置文件的设置页「本地文件夹仓库」区域，点击 **选择本地仓库文件夹**。
2. 在系统目录选择框中选中或新建一个用于存放同步仓库的普通文件夹（例如 `D:\BookmarkSync`），点击「选择文件夹」。
3. Chrome 顶部可能再弹出一次“允许此扩展修改文件”权限确认气泡，点击 **允许**。扩展会在该目录下初始化 `format.json` 和 `commits/`、`snapshots/`、`refs/` 子目录，并自动同步。
4. 在其它 Chrome 配置文件中也打开设置页，点击选择本地文件夹，选中**同一个本地目录**并授权：
   - 本地书签为空的配置文件会直接拉取远端书签；
   - 本地已有书签的配置文件首次加入非空仓库时，会进入「首次接入向导」，由你选择以哪边为主或智能合并。

**授权说明**：浏览器会把目录句柄和读写权限保存在当前 Chrome 配置文件中。如果以后浏览器重启后权限状态变为待授权，扩展会在弹窗和设置页显示醒目的 **授权文件夹访问** 按钮，点击一次即可恢复读写，不需要装任何外部工具。

> 文件夹选择限制：Chrome 的安全策略禁止扩展选择系统敏感目录（例如 `%LOCALAPPDATA%\Temp` 等包含系统文件的目录）作为文件系统读写目录，会提示“无法打开此文件夹”。请使用普通目录（如 `D:\BookmarkSync`、`C:\BookmarkSyncRepo` 或某个普通子文件夹）。

### 3.2 腾讯微云模式（跨电脑/跨设备）
1. 在设置页点击「打开微云官方授权页」，或在浏览器打开：
   `https://www.weiyun.com/act/openclaw`
2. 使用 QQ 或微信登录微云官方页面，复制页面提供的 **API Key**。
3. 在扩展设置页的「腾讯微云仓库」区域粘贴 API Key，云端目录保持默认 `BookmarkSync`（或自定义普通路径如 `我的同步/书签`），点击「绑定并启用微云仓库」。
4. 在其它电脑或其它账号的 Chrome 配置文件中做同样操作，使用**同一个微云账号的 API Key 和同一个云端目录**。

微云仓库固定连接官方 MCP 服务地址，界面上不提供自定义端点设置。API Key 仅保存在当前 Chrome 配置文件的 `chrome.storage.local` 中（不会通过 `chrome.storage.sync` 同步到其它账号），因此每个 Chrome 配置文件需要各粘贴一次。

**防串号保护**：扩展会记录绑定的微云根目录标识（`pdir_key`）与 Token 的 SHA-256 指纹。若误换了另一个微云账号的 API Key 而目录未变，会拒绝写入并提示账号绑定不一致，除非你明确确认重新绑定。

---

## 4. 账号名称（`profileLabel`）自动获取

- 扩展权限中包含 `identity` 与 `identity.email`，会通过 `chrome.identity.getProfileUserInfo({ accountStatus: 'ANY' })` 读取当前 Chrome 配置文件主账号的**邮箱地址**。
- 默认情况下（`profileLabelCustom: false`），设置中的本机显示名称会自动填入该邮箱，并随着 `chrome.identity.onSignInChanged` 变化自动更新。历史记录中的提交作者和冲突页的标签会显示这个名称，方便你一眼看出是哪一端做的修改。
- Chrome 的公开 API 只返回邮箱地址，不提供账号的中文昵称，所以默认使用邮箱（它本身在多个 Google 账号之间最不容易重名）。
- 你可以随时在「同步与合并偏好」中手动修改并保存名称——一旦手动保存（`profileLabelCustom` 变为 `true`），扩展不会再自动改动它。旁边也提供了「自动获取 Chrome 登录账号」按钮，点击可重新读取当前 Chrome 登录账号。
- 如果 Chrome 配置文件没有登录 Google 账号（或浏览器未返回邮箱），会先填入形如 `本机·XXXX` 的可编辑回退名称，登录账号后再自动替换为邮箱。

---

## 5. 同步策略与冲突规则

仓库的目录布局在本地文件夹和微云目录中完全一致：

```text
<仓库目录>/
  format.json                 # {"magic":"bookmark-sync-repo","version":1,"repoId":"...","createdAt":...}
  commits/<commitId>.json     # 不可变提交：parents、treeHash、作者、时间、变更统计、resolutions
  snapshots/<treeHash>.json   # 不可变快照：完整规范化书签树（含内部 nodeId 与逐字段 Stamp）
  refs/<commitId>.json        # 轻量 tip 标记文件，便于快速定位当前分支头
```

### 5.1 三条核心合并规则
每次同步以三方合并计算差异：共同基线 `base`、本地当前 `ours`、远端最新 `theirs`。

1. **单侧变更直接生效（包括删除）**
   - 举例：某书签在账号 A 仍是基线旧版本（A 没动过），在账号 B 刚刚被删除。同步 A 时属于 B 的单侧删除变更，**A 会自动删除该书签**，不弹冲突。
   - 单方新增、单方改标题或 URL、单方移动目录同理直接生效。
2. **双方都改且结果不同 → 默认人工处理（`manual`）**
   - 标题冲突、URL 冲突、并发移动到不同目录、修改与删除冲突等会进入待解决状态：扩展图标出现红色数字角标并发送一次系统通知。
   - 冲突页提供三方对比（基线 / 本机 / 远端）、字段差异高亮、逐项选择本机或远端、确认删除、自定义编辑标题/URL/目录、批量选边或按时间推荐，以及被删文件夹引起的子项分组处理。
   - 提交解决方案后，结果作为带 `resolutions` 的新合并提交写入仓库。
3. **其它账号不重复解决**
   - 已解决的合并提交成为新的 tip。其它账号本地相对各自基线未改该项目，下次同步会直接把已解决版本作为远端单侧更新拉取。冲突双方与第三方账号再同步都不会重复弹同一冲突。
   - 长期离线的客户端若期间也改过同一字段，旧冲突指纹命中已有 `resolutions` 记忆时默认自动复用解决决定。

### 5.2 可配置策略
- 同步范围根目录（`syncBar` / `syncOther` / `syncMobile`）：分别对应「书签栏」「其他书签」「移动设备书签」（Chrome `folderType: 'mobile'` 的移动端书签根），**三项默认全部勾选**（至少保留一项勾选；已保存过偏好的配置文件保留其已保存选择）。本机没有可见的 `mobile` 根目录时，`syncMobile` 勾选不会把移动根数据写进其它根目录。
- `conflictPolicy`：
  - `manual`（默认）：并发分歧人工确认。
  - `newest-wins`：并发分歧也直接按字段 Stamp 时间选较新一方，自动选边结果同样写入 `resolutions` 供所有账号继承。
- `strictNodeConflict`：默认关闭（A 改标题、B 改 URL 这类非重叠字段自动合并）；开启后同一节点双方都有任意字段修改就视为冲突。
- `dedupeConcurrentUrl`：同目录并发新增相同 URL 默认去重合并。
- `largeDeleteConfirmThreshold`：默认 50。单次同步需从本机删除超过该数量的节点时必须人工确认（自动同步也会暂停等待确认）。

### 5.3 目录层级与显示顺序保证
- **合并保留完整目录结构**：三方合并与冲突解决只按明确的父目录归属放置书签，不会把子文件夹里的书签抽到根目录；`parentId` 异常（直接父节点缺失、成环等）只重挂真正孤儿的最近合法祖先，不把整棵存活子树拍平。
- **兄弟显示顺序同步**：每次合并与冲突定稿后，对每个父目录做确定性的三方兄弟顺序合并（双方一致取双方；一方相对基线改了顺序则取改动方；再结合新插入项锚点），并重新分配**严格递增且无重复**的 `orderKey`，不伪造新的 `order` 修改时间戳，避免多端来回重排。跨账号拖动重排、中间插入、文件夹与书签交错排列都能按顺序传到其它端。
- **写入 Chrome 的索引与收尾校准**：Chrome 的 `bookmarks.move` 同父 `index` 参数按“移除前位置”解释，执行移动时按此换算并在 API 成功后再更新本地模拟状态；写入步骤完成后还会读取真实 `chrome.bookmarks.getChildren` 做一次顺序校验对齐（绝不移动永久根节点；含 `unmodifiable` 保护子项的目录跳过强排并给出提示）。应用后回读观测沿用目标 `orderKey`，不会把同步写入本身误报成新的本机顺序修改。

### 5.4 无服务器条件下的 Git 式并发安全
微云没有服务端条件写入（CAS）接口，本扩展通过以下设计保证多人/多配置并发不丢数据：
- 所有快照、提交和 ref 文件按内容哈希命名，**从不覆盖不同内容**；
- 写入顺序严格为快照 → 提交 → ref，写入前预上传计算 SHA-1/MD5 和分块哈希，上传后按 `file_id` 回读目录复核大小；
- 并发推送产生的多个 tip（分叉头）会在下一次同步时按共同祖先做三方合并并写回一个多父 merge commit，主干快速收敛为单 tip；
- 冲突解决信息以 `resolvedAt` 与冲突指纹匹配，同一冲突不会被二次询问。

---

## 6. 首次接入、备份、历史与整理

- **首次接入向导**：本地已有书签首次加入非空仓库时触发，可选：
  - `remote-wins`：以远端为主拉取（同目录同 URL 书签去重、远端字段优先），本机未被远端覆盖的额外书签和独有文件夹保留在原目录中，随后合并上传到远端（提交统计相对同步前远端版本计算）；
  - `local-wins`：以本机为准生成新提交（父链包含当前远端 tip，不改写历史，推送前备份本机书签）；
  - `smart-merge`：按“虚拟根 + 逐级父目录下唯一同名”保守一对一匹配文件夹，同目录内优先按规范化 URL 一对一配对书签（剩余全局唯一 URL 兜底配对也留在对应目录里，**绝不把书签抽到根目录**，也不会产生重复的同名目录）。配对的书签和文件夹统一沿用远端 `nodeId` 作为 canonical ID，其它已同步账号拉取时原位更新而不是删旧建新；未匹配的文件夹与书签各自保留在原目录。**注意：智能合并是并集合并，不传播删除**——本机删掉但远端仍存在（或远端原本就有而本机没有）的书签会被当作未匹配项保留并拉回本机。日常的删除、修改同步必须在完成首次接入后通过「立即同步」走普通三方合并传播，且所有参与同步的账号必须绑定**同一个仓库**（后端类型与目录/repoId 一致）。
- **自动备份**：每次扩展向 Chrome 写入合并结果之前、以及回滚或以本机为准覆盖远端之前，都会先把本机当前快照写入 IndexedDB 的 `backups` 表（保留最近 20 份；数据库会自动升级到包含全部必需表的版本并自检补齐缺失表，避免历史开发版 v1 库缺表导致备份静默失败）。设置页「本地自动备份点」列出这些备份，可随时导出 HTML 或恢复；也可下载当前快照的 Chrome 可导入 HTML 或完整 JSON 备份。
- **提交历史与回滚**：历史页查看每个 commit 的时间、作者标签、增/改/移/删统计与差异明细。「回滚到此版本」会先自动备份当前书签，再按目标快照更新本机并创建一个新提交推送到远端（不篡改历史）。若误用了早期版本导致目录结构异常，可在「提交历史」中找到结构完整的那次提交执行回滚，再让其它账号同步。
- **高风险按钮样式**：清除本地文件夹绑定、回滚到此版本、恢复备份、执行整理清理、确认大额删除等清除/删除/覆盖类高风险操作统一使用实心红色按钮（`btn-danger`），尺寸与同组普通按钮一致。
- **历史整理**：手动触发的清理会把过期的老 commit 和不再引用的快照做安全归档——本地移入 `_archive/` 目录，微云通过 `delete_completely=false` **移入微云回收站**，绝不物理删除。

### 6.1 清空远端仓库（重新开始，不删各端 Chrome 里的书签）
先分清两份数据：**同步仓库文件**（微云云端目录或本地共享目录里的 `format.json`、`commits/`、`snapshots/`、`refs/`）与 **Chrome 浏览器里的书签**是两份数据。清空仓库文件本身不会删除任何账号 Chrome 里的书签。

> 两个常见误区要避免：
> 1. **不要**用“在 Chrome 里删光所有书签再点同步”来清空远端——那会提交一次“全部删除”，其它账号一同步也会把书签删掉。
> 2. **不要只删 `commits/` 而保留旧 `format.json`**：`format.json` 存着 `repoId`，留下它会让客户端拿着旧基线对空目录同步。微云后端在 `repoId` 与本地保存的 `weiyunBinding.repoId` 不一致时会主动拒绝写入（报“云端仓库 ID 与预期 repoId 不一致”），所以清空后**必须重新绑定**。

**第 1 步：清空远端仓库（三选一，推荐前两种）**
- **方式 A：微云网页手动删除（最简单）**：打开 `https://www.weiyun.com/`，进入扩展设置的云端目录（默认 `BookmarkSync`，自定义过就进你设置的目录），选中 `format.json`、`commits`、`snapshots`、`refs`（有 `_archive` 也一起选中）删除；也可以直接删除整个仓库文件夹（若里面有你的个人文件则只删上述仓库项）。删除会进入**微云回收站**，可恢复。
- **方式 B：用自带脚本清空（默认只预览，确认后才移入回收站）**：`scripts/clear-weiyun-repo.ts` 只删仓库根目录的 `format.json` / `format(N).json` 以及四个仓库子目录（`commits`、`snapshots`、`refs`、`_archive`）内的文件，仓库根目录的其它个人文件与无关文件夹一律不动；拒绝清微云根目录、非仓库目录拒绝执行、目录不存在时不创建目录直接返回。所有删除均 `delete_completely=false` 移入**微云回收站**。

  PowerShell（密钥不回显、不进命令行历史、不落盘；自定义过云端目录就把两处 `BookmarkSync` 改成你的目录）：
  ```powershell
  $sec = Read-Host -AsSecureString "输入微云 API Key"
  $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
  # 先预览：只列出将清理的文件数量，不删除任何文件
  $plain | npm run clear:weiyun -- --cloud-dir BookmarkSync --token-stdin
  # 确认目录无误后执行：全部移入微云回收站
  $plain | npm run clear:weiyun -- --cloud-dir BookmarkSync --token-stdin --apply
  Remove-Variable plain
  ```
  如需彻底释放微云空间，再到微云网页「回收站」手动彻底删除对应回收项。
- **方式 C：本地文件夹仓库**：共享文件夹本身就是本地模式的仓库，直接删除其中 `format.json`、`commits`、`snapshots`、`refs`（Windows 进回收站）即可；之后各账号点「重新选择文件夹」重选它完成重绑（本地绑定不携带旧 `repoId` 校验，`sync.now` 检测到 `repoId` 变化会自动重置基线）。

**第 2 步：各账号重新绑定新仓库（顺序与选择）**
1. 清空后先暂停点「立即同步」（可把自动同步暂时关掉），在**准备当作新基线的那个账号**（本机书签完整干净）设置页 →「腾讯微云仓库」**重新粘贴一次 API Key**、确认云端目录正确，点「**绑定并启用微云仓库**」。
2. 如果弹出「绑定校验未通过 / 仓库 ID 不一致」确认框，点「**确定**」强制重新绑定——这是预期现象：旧绑定记着旧 `repoId`，重绑会创建全新的 `format.json` 和新 `repoId`。
3. 绑定后扩展会自动同步一次：远端空仓库 + 该端本机有书签时，会直接把本机书签作为初始提交推送为新基线。如果这一端本机也是空的，会提示“本地与远端均为空”，整理好本机书签后再点一次「立即同步」即可推送。
4. 再到**其它账号**做同样的重新粘贴 API Key 绑定：本机书签为空的会自动拉取新远端；本机已有书签的会返回 `needs-onboarding` 进入「首次接入向导」（**不会清空本机书签**），按需选择「以远端为主拉取」（远端字段优先并保留本机额外项合并上传）或「智能合并」（同名目录对齐合并）。除非确定要用某一端覆盖整个新基线，否则不要选「以本机为准」。

---

## 7. 权限与隐私说明

### 扩展声明的权限
`bookmarks`（读写当前配置文件书签）、`storage`（设置与本地 IndexedDB 缓存）、`alarms`（定时后台同步）、`notifications`（冲突通知）、`declarativeNetRequest`（见下）、`identity` 与 `identity.email`（读取当前 Chrome 主账号邮箱作默认名称）。

`host_permissions` 包含 `https://*/*` 和本机回环 `http://127.0.0.1/*`、`http://localhost/*`：
- 微云 MCP 请求直接从扩展发起，需要访问 `https://www.weiyun.com`；
- 微云返回的临时下载直链位于动态 CDN 域名上，扩展使用 `declarativeNetRequest` 的 `modifyHeaders` 规则给**当前这一次下载的精确 URL**（完整 URL 正则匹配）注入接口返回的临时 `Cookie` 请求头。规则仅在下载期间存在，并在 `finally` 中立即删除，不会作用于其它任何网页或请求。
- 扩展**没有任何内容脚本（content scripts）**，不会读取你浏览的任何网页正文。

### Token 与隐私保护
- 微云 API Key 只存于本机 `chrome.storage.local`，只通过 `WyHeader` 请求头发给微云 MCP 服务器；下载请求使用 `credentials: 'omit'`，不附带 `WyHeader`，避免把 API Token 泄露给下载 CDN（自动化测试对这一点有硬断言）。
- 公开配置（`PublicSettings`）和诊断信息均不包含 Token 明文，也不暴露任何自定义端点字段。错误消息和日志统一做脱敏处理。
- 本地仓库文件操作只针对用户选定的目录句柄，不读取句柄之外的磁盘路径；根目录、浏览器根节点和企业托管目录永不写入或删除。

---

## 8. 常用命令与测试

| 命令 | 作用 |
|---|---|
| `npm install` | 安装依赖 |
| `npm run build` | 构建共享核心与扩展，产出 `extension/dist` |
| `npm run typecheck` | 对共享包与扩展执行严格 TypeScript 检查 |
| `npm test` | 运行 Vitest 单元与协议测试（三方合并、兄弟顺序合并、智能对齐、移动索引换算、DAG、本地 diff、写入计划、微云哈希对拍、账号名策略） |
| `npm run e2e:local` | 无桥真实 Chrome 多 Profile 本地文件夹端到端测试（自动操作目录选择框） |
| `npm run e2e:structure` | 真实 Chrome 深层目录、交错顺序、重排/跨目录移动、冲突落点、首次接入策略、按钮样式与自动备份端到端测试 |
| `npm run e2e:weiyun` | 无桥真实 Chrome 多 Profile 微云 MCP 全链路端到端测试（本地仿真微云） |
| `npm run smoke:weiyun -- --help` | 查看真实微云 API 手动冒烟脚本用法 |
| `npm run clear:weiyun -- --help` | 查看微云远端仓库清空脚本用法（默认预览，`--apply` 才移入微云回收站） |
| `npm run pack:store` | 生成 Chrome Web Store 上传专用 zip（输出到 `release/`，去掉本地开发 `key` 字段并实测在 Chrome 加载） |
| `npm run assets:store` | 重新生成商店宣传图片与真实界面截图到 `store/assets/`（纯虚拟演示数据） |
| `npm run keys:init` | 可选：本地生成新的扩展公钥/私钥（私钥存 `keys/` 已被忽略） |

测试说明：
- 端到端测试通过 Chrome CDP `Extensions.loadUnpacked` 把扩展加载到**临时用户目录**的多个测试 Chrome 实例中，不会碰你日常使用的 Chrome 配置文件；本地仓库和 Profile 临时数据都放在项目 `.tmp-e2e/` 下并在结束后清理。
- 本地文件夹 E2E 使用 `e2e/pick-folder.ps1`（Windows UIAutomation + 原生鼠标消息）自动完成真实系统目录选择框和权限气泡操作，**完全不写注册表**。
- 微云 E2E 使用本地回环 `127.0.0.1` 的微云 MCP 协议仿真服务，覆盖上传分片状态机、秒传、带 Cookie 下载、回收站删除与授权/额度错误码。

### 手动验证你的真实微云账号
微云冒烟脚本只在你指定的专用测试目录下建独立的 `smoke-<时间戳>` 子目录，上传小文件与跨多块大文件、列表核对、下载逐字节比对后移入微云回收站，不触碰任何其它云端文件。

PowerShell（安全输入 Token，不回显也不写入命令行历史）：
```powershell
$sec = Read-Host -AsSecureString "输入微云 API Key"
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
$plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
$plain | npm run smoke:weiyun -- --token-stdin
```

也可以用环境变量 `WEIYUN_MCP_TOKEN` 传入后运行 `npm run smoke:weiyun`。

---

## 9. 已知限制

1. **修改时间来源**：`chrome.bookmarks` 不提供书签最后修改时间（只有创建时间和最近打开时间）。扩展通过事件与防抖 diff 记录观测到的变更时间，新建书签参考 `dateAdded`，逐字段维护 Stamp。单侧变更按基线差异判断，不依赖时钟；时间戳主要用于并发冲突的推荐与 `newest-wins`。
2. **微云配额与限流**：微云 MCP 不提供剩余额度查询接口。遇到日额度耗尽（`117401`）会暂停自动同步并提示；授权失效（`117402`、`117407`）会提示重新获取 API Key；网络瞬时异常与 `117406`、`50000` 会自动指数退避重试（最多 4 次）。**`190054` 频率限制说明**：实测它主要来自 `weiyun.download` 底层微云 `DiskFileBatchDownload` CGI 的独立频率/配额限制（`190054` 不在 MCP 错误码表内），与 `weiyun.list` 和 MCP 每日额度（`117401`）相互独立——出现 `weiyun.download` 持续 `190054` 时，`weiyun.list` 往往仍完全正常；一旦触发，需要在数分钟内**完全静默不再发送 `weiyun.download` 请求**才会解除，冷却窗口内继续重试会不断重置处罚计时。为此扩展做了以下防“续杯”与防放大措施：
   - **全局限速与上报**：同一 Token 的所有 MCP 请求共享串行排期队列（默认间隔 200ms），并携带官方要求的 `req_header`（`qua` / `version`）便于微云侧故障定位。
   - **190054 持久静默冷却 10 分钟**：首次撞到 `190054` 立即停止本次同步与后续所有批次，客户端（写入 `chrome.storage.local`，跨 Service Worker 重启仍生效）与引擎（写入 `meta.rateLimitCooldownUntil`）同时进入 10 分钟冷却。**冷却期内手动「立即同步」、自动同步、首次接入、接入预览远端刷新、提交历史远端刷新全部在本地直接拦截，0 网络请求**，并明确提示剩余冷却分钟数；本地拦截不会延长冷却计时。冷却期的拦截提示横幅可点 `×` 关闭，关闭后冷却依然有效且不会因后台重试而反复弹出。
   - **设置页默认不发远端请求**：打开设置页或定时刷新状态时，「提交历史」默认只读 IndexedDB 本机缓存（不标「远端 HEAD」徽标，明确提示为本机缓存），「首次接入向导」默认只算本机书签数；需要远端数据时由用户主动点击「刷新预览」「刷新历史」或「立即同步」。已完成接入的仓库不再向日常同步场景误推荐「智能合并」。
   - **批量下载不做单文件重试风暴**：`weiyun.download` 批量取链按每批 20 项调用；某批返回缺项或非致命失败时，直接记录这些项本轮失败并跳过逐个 `getDownloadLink` 回退，绝不退化成 N 个单文件并发取链请求；任一 `weiyun.download` 返回 `190054` 立即整体熔断。
   - **减少常规 `weiyun.download` 调用**：`format.json` 的 `fileId → repoId` 映射持久化到 `chrome.storage.local`（`fileId` 不变即内容不变），跨 Service Worker 冷启动不再为拿 `repoId` 反复下载 `format.json`；本地已缓存的 commit / snapshot 不重复下载。
   - **可观测与可诊断**：「高级维护 → 诊断信息（不含 API Key）→ 加载诊断」中的 `weiyunCallStats` 给出每个 MCP 工具的物理请求次数（`callsByTool`）、最终失败次数（`errorsByTool`）、`190054` 次数（`rateLimitByTool`）、本地冷却拦截次数（`cooldownBlockedCalls`）、当前冷却截止时间与最近一次失败工具（`lastFailure`），可直接判断是哪个接口被限流。
   - **其它常规保护**：「上次成功同步」时间只在同步真正成功（含确认已是最新的 noop）时刷新，失败、限流冷却 `paused`、冲突、待接入、待确认均不改动。微云默认拉取间隔 **5 分钟**（后台定时器下限 2 分钟，新绑微云时默认 5 分钟）、推送防抖 **30 秒**，后台闹钟与启动同步带 0–8 秒随机错峰，扩展自身写入 Chrome 触发的书签事件不引起回显自动同步。分页 `limit: 50`（服务端强制 1–50，超限直接报错而不截断）、跨实例共享目录缓存、`listDir` 5 秒 TTL 与并发合并、每轮同步只强制刷新一次轻量 `refs` 目录。
3. **本地文件夹权限与目录限制**：需要 Chrome 授予目录读写权限；系统敏感目录无法通过 Chrome 目录选择器选作仓库（浏览器平台限制）。
4. **手机端**：Android/iOS Chrome 不支持第三方扩展。手机端通过 Chrome 自带同步同步到某个电脑 Profile 的书签变化，可以被本扩展捕获并同步到其它账号。同步偏好里的「**移动设备书签**」（原“移动书签”，默认勾选）对应 Chrome 的移动端书签根目录（`folderType: 'mobile'`），存放手机/平板 Chrome 同步到电脑的书签；当某个本机 Chrome 配置文件中没有可见的移动设备书签根目录时，即使勾选该项也不会生效——仓库中属于移动根目录的数据仍原样保留在仓库中，不会被误写进「其他书签」或触发本机误删除。
5. **特殊协议书签**：`chrome://` 等浏览器限制 URL 若被 Chrome 写入接口拒绝，会单独列在报告的 `applyErrors` 中，不影响其它书签，也不会被误当作远端删除推回仓库。
6. **Chrome 双永久根与系统保护项**：Chrome 159 在开启账号同步时内部同时存在本地永久根（`syncing:false`）与账号永久根（`syncing:true`）。扩展优先选择 `syncing:true` 的账号根作为 `bookmarks-bar`/`other` 主根，额外可见同类型根的子项也会被观测并在写入时归拢到主根，不会把某个 `bookmarks-bar` 根误识别为移动设备书签根；含 `unmodifiable`/`managed` 子项的目录为保护系统项会跳过自动强排。首次接入智能合并按时间戳较新侧处理同名同 URL 书签的标题差异（初始合并没有共同基线，属于 LWW 自动合并）；接入完成后的常规同步对双方相对基线的并发修改仍按第 5 节规则弹冲突。
7. **书签图标（favicon）不随书签同步**：Chrome 的书签数据（`chrome.bookmarks` API）**不包含图标字段**，图标由 Chrome 单独保存在当前 Profile 的内部 Favicon 数据库（`User Data/<配置文件>/Favicons`）中，并主要在**实际访问该网页**时从网页 `<link rel="icon">` 或 `/favicon.ico` 抓取缓存。因此删除后重新导入 HTML（包括 Chrome 自带导出带 `ICON` 属性的 HTML）或通过本扩展写入书签后，书签管理器/书签栏初期会显示默认灰色地球图标，**用 Chrome 打开访问一次对应网站后图标会自动恢复**。浏览器目前没有提供任何扩展 API 允许把图片直接写入原生书签的 Favicon 缓存（`chrome.favicon` 只读供扩展界面使用），所以本扩展无法直接把图标同步到原生书签栏图标位。

---

## 10. 项目结构

```text
packages/shared/   纯 TS 核心：SHA-256/canonical JSON、三方合并、DAG、本地 diff、安全写入计划、备份、微云上传哈希协议
extension/         MV3 扩展源码：后台同步引擎、IndexedDB 存储、File System Access 本地仓库、纯 TS 微云 MCP 客户端（fetch + DNR）、React 界面
e2e/               微云 MCP 仿真服务、多 Profile Chrome 测试工具、目录选择 UI 自动化脚本与三套真实 Chrome 端到端测试
scripts/           扩展公钥与图标生成工具、真实微云 API 冒烟脚本、微云远端仓库清空脚本、商店打包与宣传素材脚本
store/             Chrome 应用商店上架材料：各标签页填写指南、可直接粘贴的纯文本字段（store/fields/）与图片素材（store/assets/）
docs/              GitHub Pages 静态页：项目主页（docs/index.html）与隐私权政策网页（docs/privacy/index.html）
```

---

## 11. Chrome 应用商店发布与隐私权政策

- 完整上架流程、开发者注册费用与验证要求、各标签页填写说明、权限理由、测试说明、审核时间与被拒应对、版本更新步骤，全部整理在 **[`store/PUBLISH-GUIDE.md`](store/PUBLISH-GUIDE.md)**。
- 打包上传商店：执行 `npm run build && npm run pack:store`，上传 `release/chrome-bookmark-sync-store-v<version>.zip`（每次递增 `manifest.json` 的 `version`）。商店 zip 会移除本地开发固定 ID 用的 `key`，商店为所有安装者统一分配同一个官方扩展 ID。
- 隐私权政策公开地址（GitHub Pages）：`https://cobylee66.github.io/chrome-bookmark-sync/privacy/`（源文件 `docs/privacy/index.html`，同内容 Markdown 见根目录 [`PRIVACY.md`](PRIVACY.md)）。
