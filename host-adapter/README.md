# host-adapter — 宿主侧 HTTP 适配器模板

一个契约只有一个工具，但工具里的能力未必都能走车端执行器。本适配器在宿主侧接收 MCP 调用，按能力类型分发：

| 能力上带的字段 | 执行方式 | 适用场景 |
|---|---|---|
| `mechanism`（aidl / intent / execmd / media） | 透传给车端通用执行器 | 有服务方法、深链或导出 Activity |
| `ui` | 宿主侧经 adb 执行「启动 + 按文字点击」 | 功能有实现，但只能点界面到达 |
| `composite` | 调用项目自己的 `custom.mjs` | 由多个已有动作组成的功能 |

CLI 的 HTTP transport 只认一个入口，所以契约一旦设了 `transport`，所有调用都先进这里。

## 能力字段

```json
{
  "id": "open_karaoke_page",
  "status": "probe",
  "ui": {
    "launch": { "pkg": "com.immotors.imaudio", "cls": "com.immotors.imaudio.ui.MainActivity" },
    "steps": [{ "tap": "无麦K歌" }],
    "expect": "K歌音效"
  }
}
```

- `launch` 可省略（应用已经打开时）；省略时用 `"package": "<包名>"` 指定焦点检查的目标包。`waitMs` 为启动后的等待，默认 2500。
- `steps[].tap` 是要点击的文字或 content-desc：先精确匹配，再退回包含匹配。可以写 `${参数名}` 引用调用入参。点击后默认等 1500ms。
- `expect` 是操作后必须出现在界面上的文字。**点击发出去了不等于页面打开了**，写了它才会校验；返回成功而目标页没出现时报 `UI_VERIFY_FAILED`。

```json
{ "id": "set_equalizer_preset", "status": "probe", "composite": "setEqualizerPreset" }
```

`composite` 指向 `custom.mjs` 里的导出名：

```js
export async function setEqualizerPreset({ args, invoke, ui }) {
  const lib = await invoke("imaudio.query_effect_library", { sourceType: 0 }); // 操作 id 来自车端注册表
  return invoke("imaudio.set_beosonic_point", { x: 1, y: 2, z: 3 });
}
```

## 用法

```bash
# 1. 车端执行器的注册表（套件自带的生成器遇到 transport 会输出空表）
node <套件根>/host-adapter/make-registry.mjs <产物>/analysis.json <产物>/registry.json

# 2. 启动适配器（默认读取 <产物>/adapter/custom.mjs）
node <套件根>/host-adapter/adapter.mjs --analysis <产物>/analysis.json --device <serial> --user 10 --port 8765

# 3. 契约的 transport 指向 http://127.0.0.1:8765/call，之后 serve / call 照常
```

同时跑几个契约就各起一个实例、各用一个端口。

## 报文与错误码

`POST /call`，请求 `{name, arguments}`，应答 `{code, message, data, extras}`；`GET /health` 查看状态。

| code | 含义 |
|---|---|
| `0` | 成功（界面驱动与组合动作）；透传时原样返回应用的信封 |
| `UI_STEP_FAILED` | 界面上没有找到要点击的文字，`data.visible` 列出当时可见的文字 |
| `UI_VERIFY_FAILED` | 操作后 `expect` 的文字没有出现 |
| `UI_BLOCKED` | 点击前发现主屏的焦点不在目标应用上，界面被别的窗口挡住，为避免误点而没有点击 |
| `CAPABILITY_UNAVAILABLE` | 动作未登记，或能力是 `broken` |
| `BRIDGE_ERROR` | 车端执行器调用失败（绑定超时、设备不在线等），`message` 为原因 |
| `ADAPTER_ERROR` | 适配器内部错误，如工具名不对、`custom.mjs` 里没有对应的函数 |

两种界面失败都会自动截一张图，路径在 `data.screenshot`。**系统弹窗（隐私授权、权限申请）不会出现在界面树里**，适配器看不到它们，只能报「目标页没出现」——先看这张截图再下结论。

## 实测

```bash
node <套件根>/host-adapter/verify-ui.mjs --analysis <产物>/analysis.json --device <serial> [--url http://127.0.0.1:8765/call]
```

逐个调用契约里带 `ui` 的能力，每项留一张截图，结果写进 `<产物>/evidence/<时间>/results.json`；默认在最后回到桌面（`--no-home` 可关闭）。

## 限制

- 界面驱动依赖界面上的文字。应用改了文案、换了语言，或者目标控件不暴露文字（自绘界面），都会失败。
- 页面被系统弹窗挡住时，点击发得出去但页面不会切换。适配器不会替用户点授权类按钮。
- 多屏车机上，截图往往是整块物理屏（主屏加副驾屏），而界面树和点击用的是主屏逻辑坐标。对照截图找坐标时先确认截图的真实宽度。
- 只使用套件自带的 adb（`tools/adb/adb.exe`，或用 `BRIDGE_ADB` 指定）。混用其它版本会互相杀掉对方的 adb 服务。
- 截图、dump 等二进制输出不要走老版 adb 的 `exec-out`，它会破坏数据；本模板统一在设备端落文件后再读。
- 适配器在宿主侧运行，所以 `--device` 指向的车机必须 adb 可达。

## 自测

```bash
node --test <套件根>/host-adapter/adapter.test.mjs
```
