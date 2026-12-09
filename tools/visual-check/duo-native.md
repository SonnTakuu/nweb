# Duo 原生外屏：内容右缘检查

先通过 `sim-slot` 租用专用 Duo。用已安装的可检查 Debug 测试 App 连到待测构建的回环地址，保持在外屏，用验收 A／B 测试账号从正常入口登录。测试数据要有动态、带消息的会话、相册、人物、时间线照片、能找到照片的搜索和至少一组回忆。不要用正式站、个人账号、浏览器模拟壳或离线页。检查器接到现有 WKWebView，不安装或改动 App，不读凭据。

```sh
udid=$(sim-slot acquire 'NWEB test iPhone Duo')  # 退出非零时先停，照 sim-slot 提示排队
origin=http://127.0.0.1:18615                     # 改成这轮已经核过的测试地址
bundle=life.digitaq.nweb                          # 已安装且连到该地址的 Debug 测试 App
build=248cbe9832f0                                # 改成待测构建 /version.json 的 build
inspector="$HOME/DigitaqAgent/home/profiles/dev/bin/sim-webinspector-login.py"
visual-check-slot tools/visual-check/run.sh duo-native --udid "$udid" \
  --origin "$origin" --build "$build" --bundle "$bundle" --inspector "$inspector"
sim-slot release "$udid"                         # 两版对比时测完两版再归还
```

Debug 壳如尚未打开目标地址，可在持有租约时用 `xcrun simctl launch --terminate-running-process "$udid" "$bundle" -NWEBDevOrigin "$origin"` 启动，然后在 App 内登入。不要把启动回执当作已载入该构建。

九屏、动态参照、通知和搜索结果共 12 个场景，逐行输出 JSON。`selector` ＋ `boxes[].index` 定位该场景第几个匹配项（从 1 开始）；`right` 是实际右缘，`ok` 是该项是否在 366 ±1 点内。仅量应对齐的整组、行、网格或阅读面，不要求文本、气泡和缩略图自己撑满。`0`＝全部到达且对齐；`1`＝到达但至少一项不齐；`2`＝未到达（含地址、构建、测试会话或外屏不符）。须采集退出码时在归还租约前保存它。普通网页的 `run.sh a|b|canary|URL` 不调用本检查。

反例和容差单测：`node --test tools/visual-check/duo-content-edge.test.cjs`。
