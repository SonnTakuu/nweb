# 原生页面（T-432 骨架，T-406 起改引用素材库共用原生包）

NWEB／TYDD／MINI 共用一份代码。每页一个开关，缺省全关＝网页版；开关全关时外壳不注入任何新脚本、不建任何原生视图，App 与没有这套骨架时一样。

## 共用包（不在本仓库里拷）
外壳（WebContainer、NativeChrome、Push*…）、页面骨架（开关与登记表 `NativePages`／`NativePageRegistry`、地址写法 `NativeRoute`、档位 `PageTier`、页面框 `PageStack`／`PageSplit`、承载 `NativePageHostController`／`NativePageScreen`、接口层 `PageAPI`、登录态 `PageAccount`／`PageAuth`、品牌设置 `PageBrand`、带登录的图 `PageImage`）、共用件（`KitCapsule`、`KitRoundButton`、`KitCountBadge`…）、DigitaqChatKit，都来自素材库 `swift/`（库 DigitaqNativeKit、DigitaqChatKit）。
- 钉版：`ios/KIT_NATIVE_PIN`（标签）。`scripts/kit-native.sh` 把那一版取到 `ios/.kit-native/swift`（不进 Git），工程的本地包引用指向它；`build-sim.sh`／`build.sh` 开头先跑。升版＝改 KIT_NATIVE_PIN、跑 `scripts/kit-native.sh`、编译。`scripts/kit-native.sh verify` 读回已取出的是不是钉的那一版。
- 查拷贝：`python3 <素材库>/tools/check_native_pkg_copies.py --repo <本仓库> --ref <钉的标签>`，要 0 处。
- 要改共用的东西：改素材库（只加通用参数），打标签，升 KIT_NATIVE_PIN；不在这里改一份。

## 开关
- 存在 UserDefaults `nweb.native.<页>`（页名见 `Native/NWEBNative.swift` 的 `NativePageID`：feedList、postDetail、photoGrid、viewer、mapSearch、library、videoHome、videoDetail、chat、settings、family）。
- App 内：三指长按（模拟器用启动参数 `-NWEBDebugMenu 1`）→ 调试菜单「原生页面（逐页开关）」。
- Debug 启动参数：`-NWEBNative photoGrid,chat`（或 `all`，只这次启动有效）；`-NWEBNativeOpen photoGrid`（启动 2 秒后直接盖上这一页，截图用）。
- 不要把缺省值改成原生：PM 看过并排图再开。

## 产品侧（`NWEBApp/Native/`）
- `NWEBNative.swift`：NWEB 自己的胶水——服务器来源与取会话的办法（`NWEBNative.api`／`account`／`brand`／`auth`）、11 页的编号与网页地址写法（`NWEBNativePages.configure()` 在 App 启动时登记）、页面根 `NWEBPageRoot`（量档位、主题色、刷新品牌与登录态、把外壳动作交给页面）、页面框 `NativePageFrame`（窄档 ＝ 共用包 PageStack；带侧栏的中宽档仍是 NavigationSplitView，PageSplit 要页面自己持有选中项，还没改）。
- 页面代码放 `Native/<页>/`；数据只走 `NWEBNative.api`；档位读 `@Environment(\.pageTier)`；品牌 `@Environment(PageBrand.self)`；登录态 `@Environment(PageAccount.self)`；外壳动作 `@Environment(\.nativeShell)`。

## 验
- `scripts/push-rules-test.sh`、`scripts/upload-reminder-test.sh`（读共用包取出的 PushRules.swift）。
- `scripts/kit-native.sh && xcodebuild -project NWEBApp.xcodeproj -scheme NWEBApp -destination 'generic/platform=iOS Simulator' build`。
