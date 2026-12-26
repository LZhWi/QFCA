# Native Backend 最小契约

QFCA 在进程内通过 `DriverManager` 注册 `NativeDriver`，为 `native` 和 `onebot` 各分配一个 EventBus 来源。两个驱动同时声明 `messaging@1/send` 时，调用方要明确指定驱动。PR5A-1 只在测试中装配 Native；正式入口继续创建 OneBot。

## 接口与生命周期

接口定义在 `src/drivers/native/backend.ts`。构造驱动需要宿主明确提供的 `expectedAccountId`、私聊允许名单、运行代次与配置版本。每次启动前，驱动安装当前连接的监听器。

| 方法 | 约定 |
| --- | --- |
| `start()` | 返回当前实际登录的 `{ accountId }`。匹配绑定账号才开放消息与发送能力。身份确认沿用 `QQ_RUNTIME_TIMEOUTS.controlMs`（当前为 5 秒）。启动失败、确认超时或确认期间断线时，驱动撤销订阅并调用 `stop()`，忽略迟到的身份结果。 |
| `stop()` | 支持在 `start()` 尚未返回时取消本次启动，释放资源和待完成的后端调用。清理完成后才返回，支持重复停止。 |
| `onMessage(listener)` | 提供 `{ accountId, peerId, messageId, text, timestampMs }`。适配器提供已规范化的私聊对端和消息 ID，后者在同一会话内稳定。监听器返回投递处理的 Promise。 |
| `sendPrivateText(request)` | 接受 `{ operationId, connectionEpoch, peerId, text }`，返回 `{ submissionId }`。后端提交 ID 在同一连接内唯一。 |
| `onSendReceipt(listener)` | 返回事件携带原始 `operationId` 和 `submissionId`。成功携带 `success: true` 和有效 `messageId`，确定失败携带 `success: false`。 |
| `onDisconnect(listener)` | 断线或登录账号变化结束当前连接。适配器须将排队的旧事件交给原订阅，防止事件进入新连接。 |

三个订阅方法均返回取消订阅函数。通过 `getStatus()` 可读绑定账号与可用性；身份通过后才提供 `connectionEpoch`。通过 `stopDriver`、`startDriver` 可以显式重启并重新确认身份。`quiesceDriver` 停止接纳新消息和发送，已提交操作仍可接收回执。

## 消息与结算

- 入站消息经账号、允许名单与现有消息校验器检查后，作为可靠的 `message.received` 发布。原消息 ID 放在 `backendMessageId`；驱动、账号、对端和原消息 ID 共同生成稳定的 `eventId`。EventBus 单独分配每次投递的 `deliveryId`。
- 出站只接受一段非空私聊文本。驱动在提交前核对运行代次、连接代次、账号和对端。API 1.1 的 `send` 请求和结果沿用现有结构。
- 原操作 ID 定位待处理请求，提交 ID 再确认对应的后端提交。先收到回执时先暂存，等提交返回后匹配。只有匹配的成功回执可产生 `sent` 和消息 ID。明确失败为 `failed/rejected`。
- 一个发送预算覆盖提交和等待回执两个阶段。超时为 `unknown/timeout`，停止或断线时待处理发送为 `unknown/disconnected`。提交异常、无效的成功消息 ID 或重复的提交 ID 均保守结算为 `unknown/internal`。迟到回执不改变已返回的结果。
- 驱动实例保存已提交的操作 ID，跨连接重启也拒绝重复操作。沿用 OneBot 的内存预算，最多 64 个待处理发送、10,000 个已提交操作；达到上限拒绝新请求。这个进程内保护在实例销毁后结束。驱动不会自动重发。

## NapCat 语义依据

核对了随任务提供的源码审计报告和本地 NapCat 检出（`ba0a53dd372dbc4c4bfc83cf7132997459605210`）。以下行号均为该检出的静态源码。QFCA 的标识符、身份确认和失败分类由本契约定义。

| 位置 | 观察与映射 |
| --- | --- |
| `packages/napcat-core/wrapper.ts:203–212,264` | TypeScript 声明了 session 和消息服务入口。NativeBackend 将取得会话的细节留给具体适配器。 |
| `packages/napcat-core/apis/msg.ts:244–275` | 该发送路径生成关联值，检查服务返回值，并在消息列表更新中匹配关联值与成功状态。QFCA 分别建模提交、匹配回执和最终消息 ID。此处只能直接验证 NapCat 的成功匹配条件。 |
| `packages/napcat-core/helper/event.ts:194–208,218–265` | 助手先登记监听任务，再调用服务，并处理匹配事件、调用错误和超时。因此合成测试覆盖回执早于提交 Promise 完成的顺序。 |
| `packages/napcat-core/listeners/NodeIKernelMsgListener.ts:250,290`；`packages/napcat-onebot/index.ts:311–329,430` | 入站列表回调和消息更新是两个入口。OneBot 为原记录生成对外 ID，再交给消息处理；QFCA 的适配器自行规范化消息 ID。 |
| `packages/napcat-shell/base.ts:663,704–715`；`packages/napcat-framework/napcat.cjs:50–72`、`nativeLoader.cjs:5–17`、`napcat.ts:25–46`（后两项同属 `packages/napcat-framework/`） | Shell 加载 wrapper 并取得会话；Framework 初始化接收会话和登录服务。取得对象和确认登录属于不同步骤。 |

审计报告记载 QQ 客户端提供 `wrapper.node`，部分 Windows 加载器及原生组件以二进制交付。其可维护来源、跨 QQ build 的兼容性、拟用文件和二进制的复用与再分发授权仍待确认。报告的许可依据为该检出的 `LICENSE:5–16` 与 `README.md:79–87`。本次只作静态对照，验证范围为合成后端与本机回环 OneBot。
