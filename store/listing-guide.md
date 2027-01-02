# 「商品详情」标签页逐项填写指南

> 对应后台左侧「**商品详情 / Store listing**」。官方字段说明：<https://developer.chrome.com/docs/webstore/cws-dashboard-listing?hl=zh-CN>
> 所有路径均相对于项目根目录 `C:\ChromeBookmarkSync`。

## 1. 名称与简短说明（来自 manifest，后台锁定）

- **商品名称**：后台自动读取 zip 内 `manifest.json` 的 `name`：`多账号书签同步（本地 / 微云）`（16 个字符，未超 45 字符限制；不含 “Chrome”“Google” 商标字样，符合商店命名规则）。
- **简短说明**：自动读取 `manifest.json` 的 `description`（67 个字符，未超 132 字符限制）：
  `在多个 Google 账号（Chrome 配置文件）之间通过本地文件夹或腾讯微云同步书签，支持 Git 式版本历史与三方合并冲突解决。`
- 注意：Google 官方规定上传后 manifest 元数据（名称、版本、description、图标引用等）**不能直接在后台改**；如需修改必须改源码后递增 `version` 重新打包上传。

## 2. 详细说明（Description）

- 将 `store/fields/description-zh-CN.txt` 的**全文**粘贴进「详细说明 / Description」文本框。
- 这是面向用户的中文详细介绍，已按纯文本格式排好版（用【】分段和 `•` 列点，不含 `**` 等 Markdown 符号），当前长度约 4,904 字符（商店详细说明后台计数器上限为 16,000 字符，远低于限制）。
- 内容覆盖：产品定位与适用人群、核心功能亮点、本地/微云两种配置步骤、首次接入怎么选（含智能合并不传播删除的重要提醒）、日常同步与冲突处理、备份回滚、5 条常见问题、权限用途透明说明和第三方品牌声明。开头两段就直说用途，符合官方最佳实践；没有堆砌重复关键词（避免触犯关键字垃圾政策）。

## 3. 类别与语言

- **类别（Category）**：选择 **生产力**（Productivity；若下拉是英文列表则选 Productivity）。书签同步管理属于典型的生产力工具，不要选「购物」「游戏」等无关分类。
- **主要语言 / 语言（Language）**：选择 **中文（简体） / Chinese (Simplified)**。
- **多语言本地化（可选）**：官方说明本地化详情下拉对应扩展包内的 `_locales/<语言>` 目录；当前扩展界面是中文硬编码、未包含 `_locales` 目录，因此后台可能只显示默认中文语言详情，这属于正常情况。如果后台仍允许添加英语（美国）详情，可以在选择英文后粘贴 `store/fields/description-en-US.txt`（已准备好的英文功能介绍与使用说明）；不方便加也不影响中文上架。

## 4. 图片与宣传素材（`store/assets/`）

| 后台上传项 | 选择文件（`store/assets/` 下） | 规格与说明 |
|---|---|---|
| **商店图标**（Extension icon，128×128） | `icon128.png` | 精确 128×128 PNG，蓝色书签缎带图标（也包含在 zip 内）。 |
| **小宣传图块**（Small promo tile，440×280，可选但建议上传） | `promo-small-440x280.png` | 精确 440×280 PNG；按官方建议采用饱和蓝紫渐变铺满全幅、无多余文字、品牌书签+同步图形，缩小一半仍清晰。 |
| **屏幕截图**（Screenshots，1280×800，至少 1 张、最多 5 张） | 依次上传 `screenshot-1-overview.png`、`screenshot-2-onboarding.png`、`screenshot-3-conflicts.png`、`screenshot-4-history.png` | 4 张全部精确 1280×800 PNG，方角全出血无填充，全部是**真实扩展界面 + 纯虚拟演示数据**（无个人真实邮箱或私人书签）：① 状态总览与已绑定仓库；② 首次接入向导三策略对比；③ 真实并发冲突三方对比处理卡片；④ 提交历史与增删改统计。 |
| **滚动宣传图块**（Marquee promo tile，1400×560，可选但推荐） | `promo-marquee-1400x560.png` | 精确 1400×560 PNG，与小宣传图同系列视觉。提供后可获得商店横幅展位展示机会。 |
| **YouTube 宣传视频** | 留空 | 可选，没有视频链接不影响提交审核。 |

上传后每张宣传图下方会显示「待审核」状态，这是图片单独进入图片审核队列的正常现象（官方说明图片审核一般一周内完成，不阻塞文本与代码提交流程）。

## 5. 网址与其它字段

- **官方网址**（可选，用于显示「已验证发布商」徽标）：**留空**。
  - 原因：只有在你自己的域名上通过 Google Search Console 验证所有权后，这个下拉框里才会有可选网站。`github.io` 和 `github.com` 不属于你个人独占域名，留空即可，不影响发布（显示的是你设置里的「发布商名称」）。
- **首页网址**（Homepage URL，显示在详情页底部）：
  ```text
  https://cobylee66.github.io/chrome-bookmark-sync/
  ```
  （GitHub Pages 项目主页 `docs/index.html`，含功能介绍、使用步骤摘要、权限表、隐私政策入口和 Limited Use 声明。）
- **支持网址**（Support URL，用户遇到问题可跳转的支持页面）：
  ```text
  https://github.com/CobyLee66/chrome-bookmark-sync/issues
  ```
- **内容分级 / 少儿不宜内容**：按实际情况选择默认（非成人内容、适合普通用户即可）。本扩展不展示任何成人内容。

填写完成后点击该标签页底部的「**保存草稿 / Save draft**」。
