---
name: bridge-analyze
description: '分析应用源码、PRD、APK 或运行行为，产出上游智能体可调用的 BRIDGE 能力契约、function schema 与项目适配产物。用于将用户指定的应用接入 MCP，支持本地应用、Android 设备及仿真环境。'
---

# bridge-analyze

从用户指定的输入中识别可调用能力，生成 `analysis.json`，并由套件确定性导出 `function-schema.json`。先解析本 SKILL.md 的绝对目录，向上两级得到 `<套件根>`；所有套件命令使用该路径，不依赖用户的当前目录。

## 项目边界

产物放在用户指定目录或 `<项目>/.mcp-pipeline/<app>/`。应用专属接口、包名、源码、协议和测试素材保存在项目产物内，保持插件安装目录可复用。需要新增执行适配时，在项目内实现 HTTP adapter，或通过 `BRIDGE_ADAPTER_DIR` 提供 Android 接口源码。

读取实际源码、manifest、接口文档和服务注册点确定操作名、参数值域与协议。PRD 描述的能力若缺少可执行入口，记录为待实现项；不要编造 wire。APK 解析按用户范围进行，耗时阶段持续报告进度。

## 源码输入与生成率

只有源码时，先核对版本再登记：能拿到设备上已安装的包，就先比对它与手里的源码是否同一版（接口方法表、通道服务声明、包的哈希）；对不上以设备上实际安装的为准，不要从过期源码生成——本地校验全过也发现不了这个问题。登记口径：

1. **入口存在就算可调用**：深链、导出 Activity、服务方法只要有分派代码就登记 `probe`；目标页是占位、内容没做完只写进 description 与 deliverNote。应用启动后的默认页，对应的「打开X」同样可调用。
2. **只能点界面到达的功能**（没有 Intent/服务入口，但界面逻辑有实现）：登记为界面驱动能力，不记 broken，见「界面驱动与组合」。
3. **由多个已有动作组成的功能**：登记为组合能力。
4. **源码里没有实现的**（stub、空的点击回调、恒定返回）：登记 `status:"broken"` 并标 `"implementation":"none"`，不编造执行路径。

**生成率** = 可调用能力 ÷ 有实现的能力，`implementation:"none"` 不计入分母；它衡量的是有实现的功能有多少变成了 MCP，不是应用完成度。交付时用 `generation-rate.mjs` 算出来写进交付说明，并列出「有实现但尚未生成」的条目。

## 界面驱动与组合

工具里同时有执行器能力、界面驱动能力和组合动作时，契约设 `transport` 指向宿主适配器（套件 `host-adapter/adapter.mjs`），所有调用先进适配器再分发：

- **界面驱动**：能力上写 `ui`——`launch`（包名 + Activity）→ `steps`（`tap` 按文字点击，可写 `${参数名}` 引用入参）→ `expect`（操作后必须出现的文字）。步骤和文字从源码的页面代码与字符串资源里取。`expect` 用来防止「点击发出去了、页面没打开」的假通过，没有它的不要标 `verified`。`expect` 选页面上稳定的文字（如按钮），不要选容易被改版的说明文案——设备上装的往往不是手里这版源码。
- 适配器点击前会确认主屏焦点属于目标应用，被别的窗口挡住时中止并截图，不替用户点授权类按钮。系统弹窗（隐私授权、权限申请）不一定出现在界面树里，失败时先看应答里的 `data.screenshot`。
- **组合动作**：能力上写 `composite:"<函数名>"`，实现在产物目录的 `adapter/custom.mjs`，用 `ctx.invoke(操作 id, 参数)` 与 `ctx.ui(步骤)` 串起多步，步骤顺序从源码的界面/业务逻辑里读。应用界面里只在内部分发、没有对外入口的那一步（如直写系统设置）做不到，在 description 里写明差异。
- 两类能力都依赖界面文字和设备状态，先登记 `probe`，真机实测并截图确认后再转 `verified`。
- 车端执行器仍要部署，注册表用 `host-adapter/make-registry.mjs` 生成（套件自带的生成器遇到 `transport` 会输出空表）：

```bash
node "<套件根>/host-adapter/make-registry.mjs" "<产物>/analysis.json" "<产物>/registry.json"
node "<套件根>/host-adapter/adapter.mjs" --analysis "<产物>/analysis.json" --device <serial> --user <user> --port 8765
```

## PRD 输入

只有 PRD（PDF/xlsx/CSV/文档）也能产出 MCP 协议表：

1. **抽取**：xlsx 逐 sheet 转成表格逐行核对；PDF 先抽取文本与表格再判断成色——拿到的是明细（功能名/参数/类型/必填/取值范围/话术示例/错误码）还是仅范围清单。索引型 PRD 只有功能名和引用文件名，不要据此编造参数。
2. **映射**：明细逐条映射 capability（参数、enum、min/max、required，话术示例进 `utterances`）；错误码表进 `toolContract.response.errorCodes`；契约头（版本/超时/client 包名）进 `toolContract.version/timeoutMs/clientPackage`；PRD 出处写 `sourceRef`。索引型 PRD（只有范围清单）同样产出**协议表草案**：可提取的技能/页面名逐条登记为 capability（`status:"broken"`、空 params、`description` 注明索引依据与引用文件），已确认的通道契约（工具名/extras/错误码）照常填写，未知项留空并进待补清单——骨架表让上游提前对齐工具面，不是编造 wire。**预填优先于留白**：能从功能语义或通道惯例安全推断的项直接预填并标 `presumed`（如页面技能话术"打开/关闭XX"、契约头 v1.0/5s、extras 通道字段）。索引型材料更要**经验补全**：依据车机语音领域经验大胆草拟，宁可被专家修正，也不要大范围空缺或"（无业务参数）"式占位——同类技能归并为通用 action + 枚举参数（如页面技能 `open_app(app_name)`，取值用 PRD 清单做 enum）、设置/查询类按同类技能惯例草拟参数与取值域、错误码按通道通用惯例预填（注明各 app 分配段待确认）。app 专属信息（client 包名）仍不得跨 app 套用。
3. **交付**：PRD-only 没有执行链，不写 transport/mechanism，能力保持 `broken`；校验通过后用 `schema --format mcp --include-broken` 导出协议表草案。交付口径 = 协议表草案（能力标注待验证、参数待补）+ 待补明细清单（引用文件与待确认契约字段）；registry 与部署等执行链接入后再补——延后的只是 `registry.json` 产物本身，可视化照常默认交付（gen.mjs 的 registry 为可选参数，缺席如实展示）。可提取技能为零的 app 才降级为纯清单。

E2E 用例可直接取各能力 `utterances` 作首批话术。

## 代码 + PRD 混合输入

用户常同时给出部分源码与 PRD：**代码里有的功能，依据代码对照 PRD 写；代码里没有的，依据 PRD 写（可预填）**。

1. **找执行入口**：先在源码定位语音/通道入口的 action 分派（如 `ChannelActions` 注册表、命令枚举、binder 方法路由），列出代码已实现的 capability 清单。
2. **代码侧（以代码为准）**：参数名/类型/取值域/错误码从实现事实提取（含 clamp、枚举匹配等防御逻辑），并对照 PRD 校正口径；`status:"probe"`，`sourceRef` 写代码文件。代码与 PRD 冲突时以代码为准，并在交付说明点名差异（如 PRD 写枚举名而代码收数字串）。
3. **PRD 侧（可预填）**：PRD 有而代码无的能力登记 `status:"broken"`、`sourceRef` 写 PRD；参数拿不准时照样预填并标 `presumed:true`（能力级或参数级）——契约表导出自动带"预填·待确认"标注，确认后移除。
4. **连线对照**：产出 `analysis.json` 同目录的 `prd-coverage.json`（`{"source":PRD出处,"items":[{"id","title","status":"matched|partial|prd-only","capIds":[...],"note"}]}`）——PRD 功能 ↔ MCP capability 逐条对应，可视化矩阵渲染三列（已对应 / PRD有代码无 / 代码有PRD未提及）；PRD 明确不做的功能（如"8797无此功能"）同样登记并用 note 说明。
5. **契约表交付**：`schema --format contract --include-broken` 导出集成文档同构的 CSV 契约表（契约头 + 功能总览 + 功能详情（功能名/参数名/类型/是否必填/取值/范围/说明）+ 错误码表），presumed 项自动标"预填·待确认"。

## 契约设计

先阅读 [工具契约](../../docs/tool-contract.md)。选择与目标接口匹配的模式：

- `individual`：每项能力一个函数。
- `channel`：一个公开工具，通过 action 区分能力；业务字段、extras 与返回码依据项目接口定义。
- 通道元数据（契约版本、超时声明、client 包名）与错误码表用 `toolContract.version`/`timeoutMs`/`clientPackage` 与 `toolContract.response.errorCodes` 声明，导出时自动并入工具描述，上游 Agent 在协议表内即可看到失败语义。
- 上游语义名称与底层字段不同，使用 `publicAction`、`dispatch.operation` 和 `dispatch.parameterMap` 映射。
- 上下文在 `toolContract.context` 定义。宿主注入值用 `contextBindings` 引用环境变量，禁止把凭据写入产物。
- params 必须展开对象和数组的 `properties/items`；保留 enum、范围、单位、默认值与必填语义。description 说明操作用途、参数含义与依赖。
- 每个能力注明 `sourceRef`、`scope` 和 `status`。core 是本项目能力；shared/platform 通过 `deliveryScopes` 显式加入。媒体 builtin 同样按需选择。
- `probe` 表示待运行验证，`verified` 表示已通过目标环境调用及相关结果检查，`broken` 表示已知不可用。记录源码核对与实机验证的区别。
- 前置条件通过可信宿主或设备状态供给，避免让模型自行声明满足。

HTTP 与 Android 示例分别见 [channel-analysis](../../examples/channel-analysis.json) 和 [android-analysis](../../examples/android-analysis.json)。选择 Android 时阅读 [执行器说明](../../bridge-executor/README.md)，确认签名、权限、事务码及部署用户符合目标环境。

## 执行链接

把 MCP 调用链接到真实应用时，先逆向目标接口再选路径，不要猜线格式：

1. **逆向契约**：应用接口常在 AAR/jar 里（如 `libs/*.aar`）。解包取 `classes.jar`，用 `javap -p`（或解析 class 常量池）提取接口方法签名与 descriptor；AIDL 单方法接口事务码 = `FIRST_CALL_TRANSACTION + 方法声明序`。
2. **线格式判断**：与执行器四种机制（`aidl` 单 JSON 串方法 / `execmd` (String JSON, Binder) 双参与单 string 回调 / `intent` / `media`）逐 parcel 段对照。匹配 → 生成 registry（必要时 `BRIDGE_ADAPTER_DIR` 提供接口源码）；不匹配（回调式多参、多字段回调、自定义 parcelable）→ 项目自持 HTTP 适配器，`transport` 指向它，不部署执行器 APK。
3. **适配器形态**：只做协议转换——校验工具名后把 `arguments` 原样透传给应用入口，应用应答组装 `{code,message,data,extras}` 信封；对业务 action 透明，应用新增 action 无需改适配器。仅监听 `127.0.0.1`，宿主经 `adb forward` 访问。channelCall 平台类应用直接用套件 `channel-bridge/` 通用桥模板（targets.json 参数化多目标，离线构建）。
4. **无源码应用（感知→行动→决策）**：车机已装但无源码的应用——`discover-device.mjs` adb 扫包+dumpsys 提取各 app 的 PROVIDE 通道服务（发现清单+自动生成 targets.json）→ 多目标桥按包名路由（channel 类 bind 统一契约服务，页面技能 `am start` 直达）→ `calibrate.mjs --analysis <产物>/analysis.json` 错误码驱动校准（1402 动作名/1403 参数名/1401 值域/1400 边界/1406 待端侧/0 转正），无歧义修正自动回写、命名类建议交人确认，复测收敛。
5. **验证**：`call --analysis ... --name ... --args ...` 走与 MCP 完全相同的校验与响应路径，附非法参数与越界值用例；无设备时交付构建与部署手册，能力保持 `probe`/`broken`，并注明执行链出处（`sourceRef`）。

## 生成与验证

```bash
node "<套件根>/skills/bridge-analyze/validate-analysis.mjs" "<产物>/analysis.json"
node "<套件根>/cli/bin/mcp-pipeline.js" schema --analysis "<产物>/analysis.json" --format bridge --out "<产物>/function-schema.json"
node "<套件根>/e2e/analysis-to-registry.mjs" "<产物>/analysis.json" "<产物>/registry.json"
```

需要 OpenAI/Anthropic 原生 envelope 时导出 `--format all`。MCP `tools/list` 与文件共用同一生成器。channel 模式工具数量为 1，动作数量由所选能力决定；individual 模式数量为所选能力加显式 builtins。

运行 [schema 注入测试](../../e2e/schema-injection-smoke.mjs)核对文件、stdio tools/list 与 provider 转换；首次执行先按 E2E README 安装依赖并构建。在可用且已授权的环境中使用 `call --analysis ... --op ... --args ...` 验证业务操作，包括非法参数与失败返回。Android 另传 `--device` 和实际 `--user`。底层 `invoke` 用于排查传输，绕过公开 schema 的调用不能代替完整测试。

缺少设备、接口权限或模型凭据时，先完成本地契约验证，清楚报告尚待运行的部分。Intent/media 的 dispatched 结果只说明操作已提交，必要时继续读取状态或观察界面。

## 可视化与端到端

默认提供与本项目对应的可视化，PRD-only 草案同样适用。复制 `<套件根>/viz/` 到产物目录；使用绝对路径生成数据并启动：

```bash
node "<产物>/viz/gen.mjs" "<产物>/analysis.json" ["<产物>/registry.json"] ["<产物>/function-schema.json"]
node "<产物>/viz/run.mjs" --suite-root "<套件根>" --project-root "<项目>" --analysis "<产物>/analysis.json" --src "<项目>" --open
```

registry 为可选参数，缺失时页面如实展示 registry 缺席，不阻断生成。数据面板只读 bridge 格式的 `function-schema.json`（生成与验证节的默认产物，自动在 analysis 同目录发现，第三参数可显式指定）；MCP/OpenAI 等其他格式导出不进可视化。

端口默认 8650；冲突时选择其他端口。检查 `/api/health` 中项目身份与本次输入一致。无法打开浏览器时提供可访问地址。**进度自动上报**：插件 hooks 在工具调用层推断阶段并驱动页面（写 analysis.json→②、validate→③、schema→③、registry→④乙、serve→④甲、call/invoke→⑥），无需手动 POST；仅在非插件环境 hooks 缺席时，才手动 `POST /api/session/event`（n1 输入、n2 能力、n3 校验、n4a schema、n4b registry、n5 部署、n6 运行）。JSON 使用 UTF-8；观察服务失败不阻断产物生成。

页面 E2E 入口可拉起模型网关。按实际能力构造测试：典型操作、枚举边界、多意图、近义指令、范围外请求；每批至多 12 条。channel 测试除了工具名，还检查 action 和业务参数。工具选择与执行结果分开判断；设备失败不能通过改写 description 消除。只重测受修改影响的用例。

补充 PRD 对照与交付说明时，使用当前项目实际材料。用户调整 scope 后，同步重新生成 schema、registry 与可视化。

## 交付

说明产物位置、选中能力和工具数量、调用方式、测试结果与待部署项。对真实设备执行仅报告观察到的结果，仿真结果明确标注。

可选反馈保存在项目内；如需使用 `feedback.mjs submit` 向远端创建 Issue（GitHub 优先，失败自动兜底内网 GitLab），先取得用户对该次外部提交的授权。
