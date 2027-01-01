# Chrome 应用商店（Chrome Web Store）上架总手册

本手册针对「**多账号书签同步（本地 / 微云）**」扩展首次发布到 Google Chrome 应用商店。参考的官方最新规则均来自 Chrome for Developers 官方文档（见文末链接汇总）。

---

## 一、谁能做什么：分工说明

发布到 Google 商店涉及你的个人/支付身份，有些事情只能由你本人完成，其余全部材料我已经替你写好并准备好：

**必须由你本人完成（约 5–10 分钟）：**
1. 拥有一个你日常使用的 Google 账号，开启**两步验证（2FA）**。
2. 在 Chrome 应用商店开发者控制台同意《开发者协议与政策》，支付一次性 **5 美元（USD 5）** 开发者注册费（用你自己的付款方式；后续发布新版本不再收费）。
3. 在后台「帐号」页设置**发布商名称**并**验证联系电子邮箱**（去邮箱点验证链接）；按页面要求完成地址/交易者身份（Trader）声明等身份合规信息。

**我可以直接帮你完成：**
- 生成符合商店规范的 ZIP 上传包（`release/` 下，`manifest.json` 在根目录，去掉本地开发专用 `key`）。
- 写好商品介绍（中文详细说明 + 备用英文说明）、功能亮点与完整图文文字版使用说明。
- 生成商店宣传图片：128×128 图标、440×280 必填小宣传图、1400×560 可选滚动宣传图、4 张 1280×800 真实界面截图（演示数据无隐私）。
- 写好并托管公开可访问的**隐私权政策网页**（GitHub Pages，含官方要求的 Limited Use 英文原句与四项承诺）。
- 写好「隐私权规范」所需的所有字段文本（单一用途、每个权限与主机权限的英文理由、远程代码声明、数据披露勾选建议、测试说明）。
- **在你登录开发者控制台后，直接在你的 Chrome 里通过桌面自动化帮你上传 zip、逐页填入这些内容并保存草稿**（涉及支付、验证码、扫码登录或最终「提交审核」确认时会交给你确认）。

---

## 二、已准备好的全部材料清单

| 类别 | 位置（相对项目根目录） | 说明 |
|---|---|---|
| **上传用 ZIP 包** | `release/chrome-bookmark-sync-store-v1.0.0.zip` | 用 `npm run pack:store` 生成。`manifest.json` 在 zip 根目录，去掉 `key` 字段（其余与测试通过的 `dist` 一致），已在真实 Chrome 中验证加载。该目录已被 `.gitignore` 忽略，不入 git。 |
| 商店图标 | `store/assets/icon128.png` | 128×128 PNG。 |
| 小宣传图（必填） | `store/assets/promo-small-440x280.png` | 440×280 PNG，饱和渐变品牌宣传图。 |
| 滚动宣传图（可选推荐） | `store/assets/promo-marquee-1400x560.png` | 1400×560 PNG。 |
| 屏幕截图（4 张） | `store/assets/screenshot-1-overview.png` 等 4 张 | 精确 1280×800 PNG、方角全出血、纯虚拟演示数据的真实界面截图。 |
| 详细说明纯文本 | `store/fields/description-zh-CN.txt` | 直接粘贴到「商品详情 → 详细说明」，无 Markdown 符号。 |
| 备用英文详情 | `store/fields/description-en-US.txt` | 若后台支持多语言详情时备用。 |
| 单一用途纯文本 | `store/fields/single-purpose.txt` | 英文，审核员易读。 |
| 各权限理由纯文本 | `store/fields/perm-*.txt`（9 个文件） | 7 个权限 + `identity.email` 单独项 + 主机权限 HTTPS/localhost 分开文本，按需拼贴。 |
| 测试说明纯文本 | `store/fields/test-instructions.txt` | 英文步骤 + 中文按钮原文对照，指导审核员用本地文件夹模式免凭据测完全部核心功能。 |
| 隐私政策（公开网页） | `https://cobylee66.github.io/chrome-bookmark-sync/privacy/`（源文件 `docs/privacy/index.html`） | 托管在 GitHub Pages；仓库根目录另有 `PRIVACY.md` 同内容副本。 |
| 项目主页（首页网址用） | `https://cobylee66.github.io/chrome-bookmark-sync/`（源文件 `docs/index.html`） | 含功能说明、使用摘要、权限表与 Limited Use 声明。 |

### 分步填写速查手册
- 「商品详情」标签页：见 [`store/listing-guide.md`](./listing-guide.md)
- 「隐私权规范」标签页（单一用途、权限理由、远程代码、数据披露勾选、隐私政策 URL）：见 [`store/privacy-fields-guide.md`](./privacy-fields-guide.md)
- 「帐号设置」「分发」「测试说明」与提交审核：见 [`store/account-distribution-test-guide.md`](./account-distribution-test-guide.md)

---

## 三、第一步：你本人完成开发者注册（唯一必须先做的门槛）

1. 在浏览器（建议用你准备长期维护这个扩展的 Google 账号对应的 Chrome 配置文件）打开：
   `https://chrome.google.com/webstore/devconsole`
   （也可以先打开 `https://myaccount.google.com/signinoptions/two-step-verification` 开启 Google 账号两步验证。）
2. 阅读并勾选同意 Google Chrome 应用商店《开发者协议》与相关政策。
3. 支付一次性 **5 美元**注册费（Google Payments 收银台，支持国内双币/全币信用卡或页面显示的其它方式；以当时页面显示币种金额为准）。
4. 支付成功进入开发者控制台后，左侧点击「**帐号**」：
   - 填「**发布商名称**」（建议 `CobyLee66` 或你喜欢的昵称，不含官方误导字样）。
   - 点击「**添加电子邮件地址**」并验证联系邮箱（去收件箱点验证链接，页面状态变为已验证）。
   - 若页面提示交易者（Trader）身份声明或地址电话验证，请按真实情况填写（欧盟法规要求；涉及个人法律身份与住址信息，请本人填写）。

> 官方特别提醒（来自官方注册文档）：
> - 开发者邮箱会收到拒审、下架、违规警告等重要邮件，请用你**真正会查看**的邮箱；注销过开发者账号的邮箱**不能再次用来注册**。
> - 如果 Google 提示需要身份/付款资料验证，按 Google Payments 页面指引完成即可，个人开发者审核周期一般几分钟到几天。

---

## 四、第二步：上传 zip 与填写三个标签页

### 方式 A：让我在你的 Chrome 里帮你填（推荐，最省事）
1. 你先完成上面第三步的注册、付费和邮箱验证，并确认开发者控制台能正常打开看到后台界面（地址 `https://chrome.google.com/webstore/devconsole`）。
2. 回我一句「开发者后台已登录好，帮我填商店资料」（如果你希望用「不公开列出」先做灰度、或指定自定义发布商名称/联系邮箱，也在这一句里告诉我；不说的话默认：发布商名 `CobyLee66`、公开范围选「公开」、首页/隐私政策用我们已就绪的 GitHub Pages 地址）。
3. 我会通过桌面自动化在你的 Chrome 中打开「添加新商品」，上传 `release/chrome-bookmark-sync-store-v1.0.0.zip`，把三个标签页的文本、权限理由、数据披露勾选和全部图片上传保存好，把「测试说明」也粘贴好。
4. 最后我会把后台「是否全部填写完整」的状态截图给你核对，**「提交审核」按钮由你本人最后点击确认**（或者你明确说“直接帮我点提交审核”我再点）。

### 方式 B：你自己手动粘贴（也很快）
1. 打开 `https://chrome.google.com/webstore/devconsole`，点「**添加新商品 / 添加新内容**」，选择文件 `release/chrome-bookmark-sync-store-v1.0.0.zip` 并上传。
2. 上传成功后按顺序打开左侧「商品详情」「隐私权规范」「分发」（有「测试说明」就一起）：
   - 按 `store/listing-guide.md` 填「商品详情」并保存。
   - 按 `store/privacy-fields-guide.md` 填「隐私权规范」并保存。
   - 按 `store/account-distribution-test-guide.md` 填「分发」和「测试说明」并保存。
3. 若「提交审核」按钮灰色，点击旁边的「为什么无法提交？」查看漏项（99% 是漏保存某个标签页或漏粘某条权限理由）。

> 为什么不推荐首次发布走 API（`chrome-web-store` Publish API）？Publish API 需要先创建 Google Cloud OAuth 客户端、配置 `chromewebstore` 授权 scope、获取并刷新 refresh token，配置成本比后台网页直接上传高很多。首次上架用开发者后台网页最简单，后续如果想做 CI 自动发布再配 API 也不迟。

---

## 五、审核流程、时间与被拒后怎么办

### 审核要多久
- 官方说明：大多数提交在 **24 小时内到 3 天内**审完，审核结合自动系统与人工审查，老开发者与新开发者都走同一套审核队列。
- 但官方明确列出**触发更仔细审查、拉长审核时间的信号**：
  1. 新开发者账号、新商品；
  2. 广泛主机权限（我们的包里有 `https://*/*`）；
  3. 敏感权限（`declarativeNetRequest`、`identity`/`identity.email`、`bookmarks` 组合）。
- 因此第一次提交**预留几天到 2 周**都比较稳妥，属于正常现象。提交后若显示「正在审核」，**不要反复取消提交再重提**——每次取消都会重新排队。

### 最常见被拒原因（我们已提前预防）与应对
| 常见拒因 | 我们已做的预防 | 若仍被拒怎么办 |
|---|---|---|
| 权限理由空泛或没解释为什么需要某权限 | 每项权限都写了具体 API、用途与数据去向，DNR 写明了 Cookie 头注入的原因和精确 URL 限制 | 把拒审邮件原文发我，我按审核员点名的权限补充理由，后台改文字后重新提交（若只改后台文字通常无需改 zip） |
| `https://*/*` 宽主机权限被要求说明/质疑最小权限 | 理由说明微云下载 CDN 域名动态分配、无内容脚本、仅后台请求微云接口与直链，并在测试说明中教审核员在 Network 面板核实 | 若审核员明确要求窄化域名，可在确认微云所有下载 CDN 域名后缀后收窄 `host_permissions`，重新跑 E2E 验证微云下载，再递增版本重传 |
| 隐私政策 URL 打不开 / 内容与后台勾选不一致 | 提供 GitHub Pages 静态 HTML 与仓库 Markdown 双地址；后台勾选项与政策文本严格对齐并含官方 Limited Use 英文原句 | 检查 URL 公开访问是否正常，按提示调整对应项保持一致 |
| 数据收集披露漏勾或隐私政策缺 Limited Use | 已在指南里明确勾选 3 项数据类型 + 全部合规认证项，政策写明收集/使用/共享/保留与删除 | 按邮件提示在「隐私权规范」补勾/更正保存后重提 |
| 图片尺寸或宣传内容不合规 | 全部图片由脚本校验精确像素（128×128、440×280、1280×800、1400×560），宣传图饱和背景无文字堆砌，截图为真实 UI | 按图片审核拒绝原因替换对应 PNG 重新上传 |
| 远程代码未声明 / 疑似代码混淆 | 明确选「未使用远程代码」，代码经构建压缩但非恶意混淆，无 `eval`/远程脚本 | 向审核员说明所有代码为打包在本地 ZIP 内的 TypeScript/Vite 编译产物，附源码仓库链接（我们的源码已公开在 GitHub，方便审核信任） |
| 商品名称/描述商标或关键词垃圾问题 | 名称无「Chrome/Google」字样，文案开头直述用途、自然分段，无重复关键词堆砌，并附第三方非官方声明 | 按提示微调措辞后重提 |

### 收到拒审邮件后的正确动作
1. Google 会发邮件到开发者邮箱（拒审不会移除其它已上架商品，也不会惩罚现有用户——首次被拒只是还没上架）。
2. 邮件里会写**违反的政策条款名称/编号**（例如 `User Data Privacy`、`Permission justification`、`Keyword spam` 等）和简短说明。
3. **直接把邮件内容复制发给我**：我会判断是改后台文案/勾选就能解决，还是需要改代码/权限后重新打包。改完在后台点「保存草稿」后重新点「提交审核」即可（注意：若重传了新 zip，版本号必须比上次上传的大）。
4. 如果你认为属于误判想申诉：使用 Google 官方一站式支持表单 <https://support.google.com/chrome_webstore/contact/one_stop_support> 选择「我的内容收到了警告 / 已移除 / 遭拒」。**官方要求每一项处置只能提一个支持请求**，重复提单会拖慢处理（回复通常需要数天）。

---

## 六、以后发布新版本（更新扩展）怎么做

1. 修改代码并测试通过后，编辑 `extension/public/manifest.json` 的 `"version"`，把它改成**严格大于当前商店版本**的新版本号（商店版本号为 1–4 段整数，每段 0–65535，建议按补丁递增：`1.0.0` → `1.0.1` → `1.0.2`；官方也建议初始版本号不要设得太大，方便后续递增——我们当前 `1.0.0` 完全可以）。注意只能递增不能持平或回退。
2. 在项目根目录执行：
   ```bash
   npm run build
   npm run pack:store
   ```
   这会构建最新 `extension/dist` 并重新生成 `release/chrome-bookmark-sync-store-v<新版本号>.zip`（每次都会重新删掉 `key` 并做加载校验）。
3. 在开发者控制台打开对应商品 → 左侧「**软件包 / Package**」（或「上传新软件包」按钮）→ 选择上传新的 zip 文件 → 上传成功后页面信息核对无误点「保存草稿」。
4. 如果**没有新增任何权限**（manifest `permissions` / `host_permissions` 未扩大）且更新内容符合商店规则，部分更新有机会走 Google 的「快速/跳过审核」通道自动快速发布；若新增了权限或用户数据类型，则需要更新权限理由/数据披露后走正常审核。
5. 点「**提交审核**」（或按提示确认发布）。审核通过后，从商店安装的用户浏览器会在数小时到数天内自动更新到新版本。

---

## 七、商店版扩展 ID 与本地开发 ID 的关系（需要知道的一点）

- 本地开发时我们在 `extension/public/manifest.json` 里放了一个自生成的公开 `"key"`，让「加载已解压扩展」在所有 Chrome 配置文件中保持同一个开发 ID（`pjillfpilodpafcbifnbphljifgcolpp`）。
- 上传商店时打包脚本会把这个 `"key"` 从 zip 的 `manifest.json` 里删掉。商店第一次上传时会生成并分配一个**商店官方 Item ID 和商店自己的公钥**。所有用户从 Chrome 应用商店安装同一个商品时，浏览器使用商店同一把公钥安装，所以**所有 Chrome 配置文件里的扩展 ID 天然一致**，不受任何影响（本扩展内部逻辑也没有硬编码自身 ID）。
- 如果你希望本地「加载已解压的 `dist`」开发版也与商店版 ID 完全一致（可选，不是必须），按 Google 官方 `manifest/key` 指南操作即可：商品上传后进入后台「软件包 / Package」标签 → 点击「**查看公钥 / View public key**」→ 复制 `-----BEGIN PUBLIC KEY-----` 和 `-----END PUBLIC KEY-----` 之间的全部内容并去掉换行，替换本地 `manifest.json` 的 `"key"` 后 `npm run build`（之后打包商店 zip 时脚本依然会自动去掉 `key`）。

---

## 八、官方参考链接汇总

- 注册开发者账号（$5 一次性费用、邮箱选择注意事项）：<https://developer.chrome.com/docs/webstore/register?hl=zh-CN>
- 设置开发者账号信息（发布商名称、邮箱验证、受信任测试者）：<https://developer.chrome.com/docs/webstore/set-up-account?hl=zh-CN>
- 准备扩展与打包 zip（manifest 字段不可在后台改、zip 根目录放 manifest、版本号递增）：<https://developer.chrome.com/docs/webstore/prepare?hl=zh-CN>
- 发布扩展流程与延后发布选项：<https://developer.chrome.com/docs/webstore/publish?hl=zh-CN>
- 商品详情字段说明：<https://developer.chrome.com/docs/webstore/cws-dashboard-listing?hl=zh-CN>
- 图片尺寸与宣传图要求（图标 128×128、小宣传图 440×280 必填、截图 1280×800 或 640×400 至少 1 张）：<https://developer.chrome.com/docs/webstore/images?hl=zh-CN>
- 隐私权规范字段说明（单一用途、权限理由、远程代码、数据披露与认证、隐私政策链接）：<https://developer.chrome.com/docs/webstore/cws-dashboard-privacy?hl=zh-CN>
- 用户数据政策 FAQ（本地处理也需披露、隐私政策要素、Limited Use）：<https://developer.chrome.com/docs/webstore/program-policies/user-data-faq?hl=zh-CN>
- Limited Use 有限使用政策（官方英文声明原句来源）：<https://developer.chrome.com/docs/webstore/program-policies/limited-use?hl=zh-CN>
- 分发设置（免费/内购、公开/不公开列出/不公开、地区）：<https://developer.chrome.com/docs/webstore/cws-dashboard-distribution?hl=zh-CN>
- 测试说明标签页：<https://developer.chrome.com/docs/webstore/cws-dashboard-test-instructions>
- 审核流程、审核时间与拉长审核的因素、违规处置与申诉：<https://developer.chrome.com/docs/webstore/review-process?hl=zh-CN>
- manifest `key` 字段官方说明（首次上传后取商店公钥保持一致开发 ID 的方法）：<https://developer.chrome.com/docs/extensions/reference/manifest/key>
