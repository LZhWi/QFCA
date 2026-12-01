# QFCA

Cyrene-Agent 的**独立可选 QQ 模块**，通过专属进程接口接入，不使用普通插件 SDK、插件市场加载器或其权限模型。继续使用外部 OneBot v11 后端，不实现 QQ 底层协议。

## 当前状态

这是 [Cyrene-Agent #327](https://github.com/Playa-Cyrene/Cyrene-Agent/issues/327) 拆分的开发增量，**不是可安装发行版**。契约基于 [Draft PR #338](https://github.com/Playa-Cyrene/Cyrene-Agent/pull/338) 的 API 1.0 候选和配套宿主运行时提案，尚未声明任何发布版宿主兼容范围。包为 `private: true`，没有发布、自动安装、迁移或启用行为。

已实现：
- 独立 Node 24 + TypeScript 工程、精确锁文件、Linux/Windows CI 工作流。
- 私有父子 IPC 入口：`hello → initialize → start`，以及 `send / ackInbound / quiesce / stop / ping`。支持 Node `fork` 和 Electron `utilityProcess` 的 `parentPort` API；Electron 真进程尚待宿主实测。
- OneBot v11 反向 WebSocket、Bearer token、固定确认账号、连接代次、白名单、群 @ 规则、有限队列和短期入站去重。
- 入站及引用消息支持有长度限制的纯文本字符串或结构化消息段数组。字符串不解析 CQ 标记；含 CQ 标记的字符串不接收，富消息必须使用结构化数组。群消息要求 @ 时仍需结构化的 @ 消息段。
- 文本、Unicode 分片、群回复/@、入站昵称/单层引用、未支持消息的明确占位。后台返回错误正文和凭据不进入模块事件/回执。
- 配套宿主显式协商 `mediaTransfer: "chunked-v1"` 后，提供私有 `mediaBeginUpload / mediaWrite / mediaRead / mediaRelease` 媒体通道。未协商时保持旧文本能力和附件占位，不让旧宿主收到无法消费的附件。
- 按原请求 part 报告 `sent / partial / failed / unknown`。只认明确后端成功及 message_id；超时/已发送后断线是 unknown，不自动重试。一个长文本 part 内部分片段已发送后失败，也保守标为 unknown，不能按整个 part 重发。
- 候选发送契约必填 `connectionEpoch`，模块在接收及每个片段发送前校验，避免宿主尚未收到重连事件时将旧轮次回复发给新连接。整个发送操作总预算 120 秒（包含排队），宿主候选等待 130 秒；预算耗尽后不再发送后续片段。
- 停用停止新入站；quiesce 仍可发送宿主已接收轮次的结果，stop 才断开。旧连接和旧 runtimeEpoch 不能给新连接发送。

尚未实现：
- 真实 QQ/NapCat 的媒体验收与后端格式/转码差异验证。媒体仍是未发布的配套候选，sticker/card/markdown 不宣称支持；不是原 adapter 的全功能替代品。
- 模块签名、manifest、发行归档、安装/迁移/回滚及 QQ 设置 UI。`npm pack` 仅开发检查，输出不是宿主可安装模块。
- 真实 QQ/NapCat、Windows 安装包和 Electron utilityProcess 端到端验收。CI 的假后端不等于真实 QQ 验证。
- 主仓默认包移除旧 QQ 实现。此仓不修改主仓启动路径，也不自动切换用户账号或配置。

## API 1.1 配套候选

- 初次 hello 使用原封不动的 1.0 空载荷和 1.0 响应；支持范围为 1.0–1.1。双方支持 1.1 时，第二次 hello 在 1.0 帧中显式提交 hostApiSupport，响应返回 negotiatedVersion。首个非 hello 的 1.0 请求固定降级，协商后禁止混用版本，不在失败后尝试降级。
- 1.1 初始化必须显式提供 driverBindings；首阶段仍只有 OneBot、一个已确认账号，绑定必须与 expectedSelfId 一致。listDrivers/getCapabilities/getDriverStatus/invoke 使用该绑定，不允许隐式选路或切换账号。invoke 的能力 ID、版本、操作名、输入和输出使用共享的封闭契约及 Driver 自身描述验证，不支持任意 OneBot action；OneBot 通用 invoke 对未实现的私聊引用/@ 明确返回 unsupported，旧 send/媒体方法在两版均保持原语义。
- status/capability-changed 保留为即时控制通知；1.1 业务事件使用 driver-event（message.received 或受限 driver.notice），由 ackDelivery 单独确认每次投递。eventId 继续业务去重，deliveryId 每次发布独立生成，ACK 只释放该投递。晚到和重复 ACK 不结算新的投递；不自动重放。聊天 DTO 保持 256 KiB（含附件描述，不含独立二进制传输）；仅 1.1 消息投递为有界外层元数据另留 1 KiB，总 frame 至多 257 KiB，其他帧仍限制 256 KiB。1.0 继续 inbound/ackInbound。
- 非聊天事件仅为受限协议与合成验收，本版不实现其他后端或 QZone。新离线候选的 API 范围与 hello 一致，旧 1.0 候选读回时保留原始范围和完整性校验；不发布、不改生产信任/安装政策。

## Driver 事件交付

内部 `QfcaEvent` 用 `driverId` 和 `accountId` 标识来源，`event` 决定 `payload` 的类型。每条事件携带 `eventId`、毫秒时间戳 `timestamp`，连接相关事件还携带产生它的 `connectionEpoch`。一个总线最多注册 8 个 Driver 实例，每个实例绑定一个账号。

| 投递策略 | 每个 Driver 的在途上限 | 满额时的结果 |
| --- | ---: | --- |
| 可靠消息 | 64 | 返回 `backpressure`，生产者保留事件，可以在释放容量后用同一 ID 再次提交。 |
| 尽力交付的非消息事件 | 16 | 返回 `dropped` 并报告诊断。其他 Driver 和可靠消息的额度独立。 |
| 即时状态与能力控制通知 | 4 | 独立同步派发，不能等待 ACK；仅重入控制派发满额时报告 `dropped`。 |

总线按调用顺序同步派发，等待 ACK 的事件占用额度。满额时不创建额外等待队列。OneBot 会话沿用串行入站和 WebSocket 层的 64 条上限，API 1.0 宿主收到原始 `inbound` 载荷。任一合法对应版本 ACK 结果都释放等待，未知或迟到的 ACK 也返回空成功响应。30 秒未确认会释放额度并报告 `timeout`。超时和停止均不触发重放。状态和能力变化在独立控制额度内同步派发，不受可靠消息或尽力非消息事件 ACK 占用影响。

派发器收到同步 ACK 后再抛出异常时，总线仍报告 `dispatch-failed` 诊断，并以已确认状态结算，保留宿主已收到的附件句柄。未收到 ACK 的派发异常仍按交付失败处理。

同一来源内，在途 ID 始终去重，近期 ID 最多保留 4096 个、有效期 10 分钟。Session 仅在入站交付回调成功完成时提交业务去重记录；失败不消费 ID，停止后的旧回调也不会重新插入记录。断线立即拒绝旧代次的新到事件，已经交给宿主的消息仍可确认。`drain()` 关闭该来源的新投递，等待已派发事件确认或超时；`release()` 立即结束等待并清空去重历史，`close()` 同时注销来源。OneBot 的 `quiesce` 仍由会话停止接收新消息，`stop` 释放等待，并在返回前发出原有的能力重置通知。

连接替换时立即结清旧连接尚未派发的排队项，并逐条报告 `stale`。已交付的消息继续占用其 ACK 等待，新连接的有效消息按原顺序等待。IPC 1.0 的 ACK 只含事件 ID 和结果；如果在停止清理或去重窗口过期后再次交付同一 ID，迟到的旧 ACK 无法与新 ACK 区分。

进程内可通过开发库入口导出的 `eventDiagnostics.subscribe(listener)` 订阅 `qfca.events`，通过 `eventDiagnostics.unsubscribe(listener)` 取消订阅。订阅回调的同步异常和返回 Promise 的拒绝均独立处理，其他订阅器及事件交付不会因此受影响。总线报告拒绝、去重、满额、超时、停止释放和派发异常的原因及来源标识。OneBot 传输层还报告已有队列溢出（`overloaded`）等诊断。记录不含消息正文、附件内容或访问令牌。诊断订阅入口为 QFCA 自有接口。直接使用 `QqOneBotSession` 的 `onCapabilities` 仍只接收能力快照，`onDiagnostic` 仍只接收原四种诊断代码；连接代次和新增事件诊断由内部 Driver 接线传递。

## 开发验证

需要 Node 24 和 npm。仓库无安装脚本，依赖来自 npm 官方注册表。

```sh
npm ci --ignore-scripts
npm run verify
npm pack --dry-run
```

`verify` 依次运行类型检查、全部单元/本地 WebSocket 测试、干净 TypeScript 构建和编译产物 IPC smoke。smoke 在 127.0.0.1 临时端口启动**假 OneBot**，不用 QQ 账号或外部后端。它覆盖握手、鉴权、入站、ACK、quiesce 后发送、停止及父进程断开退出。

开发库入口为 `dist/index.js`，私有进程入口为 `dist/runtime/entry.js`。直接运行 entry 而没有父进程 IPC 会拒绝启动；导入库不会监听端口。宿主通过私有 IPC 提供确认过的账号、配置快照和 token，不能通过 CLI 参数传 token。

`npm test` 可在仅安装 Node 和 npm 的环境运行。需要 Git 的契约集成用例可单独运行 `npm run test:contract-parity`，也会随 `npm run verify` 在本地和 CI 中运行。

CI 还会从 `docs/contract-provenance.json` 记录的 Cyrene 配套提交检出共享契约，核对全部 TypeScript 文件并将同一组输入交给两端校验器。本地已有该提交的独立检出时，可运行 `node scripts/check-contract-parity.mjs <Cyrene检出目录>/src/shared/qq-module`。

## 边界与兼容

- 历史、会话、记忆、绑定、权限、agent 执行和持久 journal 仍由宿主管理。模块没有这些 API，不读取 `channels-settings.json` 或 Electron userData。宿主必须再次检查白名单、账号和 epoch，且由宿主固定 `qq` 身份。
- 初始化需要宿主已经确认的 `expectedSelfId`。不能把首次陌生连接自动当成旧历史所属账号。本轮不支持多账号或自动换号。
- 本版反向 WebSocket 只允许监听回环 IP：IPv4 `127.0.0.0/8`、IPv6 `::1` 及映射到 IPv4 回环的 IPv6（支持压缩/展开/十六进制等价写法）。只接受不带 zone/scope ID 的 IP 字面量，不解析 DNS；`localhost`、`[::1]`、缩写/整数/八进制 IPv4 不接受。推荐宿主提供 `127.0.0.1` 或 `::1`。
- **兼容变化：非回环地址即使提供 Access Token 也拒绝。** `0.0.0.0`、`::`、LAN/WSL 虚拟网卡地址不能直接监听；宿主原 `auto` 若解析到 WSL 网卡、显式 `wsl` 或非回环 `custom` 配置都会初始化失败，不能靠补 token 解锁，也不会自动改为回环。共享 IPC 契约不变，模块返回 `invalid-request`，随后 `start` 返回 `not-initialized`；现有宿主可能只显示初始化失败，需提供相应预检/提示。
- **所有连接（包括本机回环）都必须配置非空、非全空白 Access Token。** 缺失或全空白凭据在初始化阶段返回 `invalid-request`，随后 `start` 返回 `not-initialized`；不会监听、接受本机冒充连接或启用媒体。已有非空 token 保持原先去除两端空白后的匹配语义，并保留原始长度及 CR/LF/NUL 检查；模块不生成、改写或输出凭据。
- 旧安装/迁移若没有 token，需先由用户在宿主与 NapCat/OneBot 后端配置相同的非空 token，再重新初始化/迁移；宿主应在停止旧驱动前明确提示并阻止切换，不能静默生成新 token、覆盖旧 token 或只因账号 ID 一致而放行。此模块不修改旧配置；旧宿主可能只显示通用初始化失败。
- 同机回环连接需通过 Bearer token 认证；token 不提供加密。跨机器或跨网络命名空间的后端须由部署者配置**经过身份认证的加密隧道**，以模块回环监听端口为终点；不要用明文端口转发把监听重新暴露到网络。模块不创建或验证隧道，也未实现 WSS/证书配置，不能宣称支持直接安全远程监听。
- API 1.0/1.1 均为候选，不是包信任或宿主版本兼容承诺。`src/contract/runtime.ts` 与配套宿主候选逐字一致；修改必须同步验证双方，不可私自增加另一套 envelope。
- ACK 只用于释放传输压力，不代表 agent 完成。未 ACK 最多等待 30 秒后丢弃等待状态，不重放事件。队列满时拒绝/丢弃新工作；去重只在内存保留 10 分钟、最多 4096 个事件，没有恰好一次投递保证。
- 每个进程实例最多记住 10000 个控制/开始上传请求 ID（分片读写/释放只跟踪进行中的请求，另外以句柄、epoch和严格offset阻止重放），每个 session 最多接受 10000 个发送 operationId。进程请求预算耗尽会返回 busy、关闭监听并退出 IPC 子进程，让宿主明确显示故障并决定创建新实例，不会永久保持 running 却静默失活；不自动重放、不驱逐旧记录后偷偷允许重放。实例内重启监听不会清除发送去重记录。这是开发版运行预算限制，不是无人值守稳定性承诺。
- 正式宿主不得因为提供了本仓代码就绕过安装来源/完整性验证，也不得默认捆绑或自动下载安装。独立 Node 进程是故障隔离，**不是 OS 权限沙箱**。


## 媒体候选边界

- 仅支持当前连接经能力探测确认的 NapCat 扩展，不按版本号猜测能力。`get_version_info.app_name` 必须严格等于 `NapCat.Onebot`，并验证 `can_send_image` / `can_send_record`、`test_download_stream` 全部10片和终态，以及无QQ消息发送的16字节真实分片上传/哈希完成握手。任何失败保留文本；文字就绪不等待探测，完成后以 `capability-changed` 更新。
- 模块只保存私有临时 spool，持久缓存、文件引用和历史归宿主。单文件上限100MiB、IPC块64KiB、总预留512MiB、最多256个活句柄，句柄5分钟过期。私有临时目录和文件不接受调用方选路径；目录权限由系统临时目录机制设为私有，文件以0600排他创建。大文件逐块落盘，不将整个文件载入模块内存。
- 出站句柄绑定连接代次、operationId、conversation、kind、大小和SHA256，必须按连续offset完整写入并通过哈希验收才可消费一次。请求不能提供宿主路径或URL。NapCat返回的上传路径只在模块内部用于对应发送；上传使用随机安全文件名和5分钟后端保留期，不执行全局后端临时文件清理。
- 出站媒体的非空 `caption` 在附件消息成功回执后作为独立文字消息发送，沿用文字的 trim、标点优先和每片1500 Unicode码点限制；空白说明不额外发消息。附件与全部说明分片共用一次发送预算，群回复/提及只放在该操作首个实际派发的消息上，不改变后续独立 text part 的顺序。仅全部获得有效 message ID 才报告该 part 为 sent（记录最后一片的 ID）；附件已成功而说明失败/超时/断连时为 unknown，不可盲重发。附件明确失败则不发说明，上传或绑定失败也不会先发说明。旧 NapCat 适配器同样遗漏了 caption；这是补齐候选契约已接受的说明能力，不改变共享 IPC 契约。
- 入站只使用当前事件的opaque `file_id`/`file`（可含安全扩展名），拒绝URL、file://、绝对/相对路径；不会读取事件URL。图片走 `download_file_image_stream`，语音走 `download_file_record_stream` 转MP3，其余走 `download_file_stream`。安全basename和推导MIME可进入附件，路径不进入IPC。图片/文件/视频要求声明大小、实际字节、终态计数一致；NapCat语音转码可能报告原silk大小，因此按100MiB上限预留、按最终实际字节缩额并封存。任何格式错误、超限或下载失败只产生安全附件占位，保留同条文字。
- 每条入站消息最多尝试16次媒体下载，失败同样计数；从开始规范化起，所有下载、昵称和引用补全共享120秒单调时钟预算。预算耗尽后不再请求补全，保留文字、已完成附件和安全占位；进行中的下载超时会释放部分句柄，迟到流包被忽略。该预算不包含排队和宿主交付回调，不改变宿主ACK规则。
- 断连/换连接/stop立即撤销句柄；迟到回调不能重新写入或把旧探测结果覆盖新连接。ACK不删除附件，宿主读完显式释放或等待TTL。磁盘清理失败仍保留额度并重试，不把清理异常抛出到进程计时器。
- spool以带PID随机私有目录和所有权marker标识。新分配前只在系统选择的临时目录内回收正规文件、marker匹配且PID明确不存在的旧实例（POSIX额外校验同UID和0700目录；Windows stat权限是合成值，不能据此假装已验证ACL），绝不递归或follow symlink。活PID、PID复用、未知旧目录和无法确认归属的内容均不删除；已确认死亡的自有目录清理失败则拒绝新分配，不能靠重启绕过残留配额。进程被kill后的恢复已在Linux隔离子进程验证；Windows权限/ACL与PID行为仍待实机验证。
- 后端stream有每action最多128个排队包、每连接8MiB排队负载上限，遇到无界突发明确失败，不积累无限Promise链。媒体上传失败发生在QQ发送之前时为failed；只有实际消息已提交且结果不明才为unknown，仍禁止盲重发。

本轮协议依据 [NapCat官方源码固定提交72912f2](https://github.com/NapNeko/NapCatQQ/tree/72912f293924f43463b5976b01fc094a8ae11481/packages/napcat-onebot/action/stream) 与同提交的 GetVersionInfo/CanSendImage/CanSendRecord；全部验证只在隔离临时文件和本地fake OneBot完成，不代表真实后端、Windows或Electron验收。

## 版权

QFCA 自身 MIT 许可证保留在 `LICENSE`。迁入/改写的 Cyrene-Agent 代码保留 `Copyright (c) 2026 Playa` 及完整 MIT 文本，见 `LICENSES/Cyrene-Agent-MIT.txt` 和 `NOTICE`。再分发必须同时保留这些文件，不能用 QFCA 自身版权覆盖上游归属。

## 离线发行准备（未发布、未启用安装）

新增 `npm run test:release`、`release:prepare` 与 `release:rehearse`，可在离线缓存上构建完整 ws 纯 JS 闭包并校验复现。
输出仅为未签名候选；测试密钥只存在于内存，生产信任根和发行开关未配置。
显式稳定候选版本与包内 IPC hello 保持一致，源码版本仍为 `0.1.0-dev.0`。
详细输入、许可证、签名边界、运行命令及未完成项见 [离线发行准备](docs/offline-release-preparation.md)。
