# Yan 原生媒体输入与 Persistent（2026-12-12）

## 已实现：输入而非媒体生成

- Responses：官方 GPT-6.3 Astra；兼容服务需使用 Responses 路由，并在模型能力中声明 `audioInput` / `videoInput`（模型目录 `input_modalities` 可产生这些字段）。目录只返回 ID 时，可在连接的模型行手工开启「支持读音频」或「支持读视频」；设置为不支持则禁止对应输入。此前的「多模态」标记仍仅影响读图，不会被迁移为原始音视频上传许可。不从 `vision`、视频输出或模型名推断中转站能力。用户附件通过选定连接的 Files API 上传（`purpose=user_data`、24 小时过期），不是把本地路径当 URL。音频使用 `input_audio.file_id`，视频使用 `input_video_reference` 与服务端 `video_read`。普通模型只获本地引用。
- 文件类型：Responses 接入 MP3/WAV/M4A/音频 WebM/OGG 与 MP4/MOV/视频 WebM；容器与实际编码能否解码以端点为准。上传录音上限 100 MiB；官方还有时长及累计解码限制。未带采样率的裸 PCM 不发送。默认保留本地路径。
- Chat Completions：有明确音频输入能力且走兼容协议的模型支持 WAV/MP3。每次请求最多投递 8 MiB 原始音频，从较新的轮次开始；重放时检查文件摘要。没有通用的 Chat 视频协议，不套用 Responses 视频字段。
- 语音通话的「发送原声」默认关闭；勾选才将分句录音保存为附件。不论是否启用，转写继续保留；共享屏幕仍然是单帧截图，不是实时视频流。
- 媒体被拒绝时移除被拒的模态，以本地引用或转写继续；不吞掉鉴权、额度、其他参数错误或已开始的流错误。已过期的远端文件引用不重放，不自动重新上传历史附件。

- Responses 上传发生在模型请求之前，使用与模型子进程相同的 HTTP(S) 代理配置（含 Windows 手动代理及 NO_PROXY）。时间线区分上传中、已上传、接口拒绝和上传失败。若连接超时、重置或鉴权失败，结束本轮并说明请求没有送达模型；不自动重传大文件，也不因网络故障转为抽帧。

## 已接入：Persistent · 持续推理（实验）

PER 是当前任务的独立模式，不是比最高档更高的 `reasoning.effort`，也不是客户端定时发送「继续」。模型可以提前结束。最长 24 小时是**一轮的上限**，不是保证运行时长；等待工具或审批也计时，使用量可能增加。需要保持 Yan 运行、网络可用，原有权限、取消与单次请求超时仍然有效。

### 如何开启

1. 在标准主任务中选择 `gpt-6.3-astra`，点击输入栏的模型按钮。原推理滑杆会在「最高」右侧多出第六档 **Persistent**，无需在服务商设置里单独开启。按实际模型 ID 匹配，不区分大小写，也识别 `6.3-Astra` 及 `-YYYY-MM-DD` 日期快照；不按展示名或相似型号推断。
2. 拖到最右端进入 Persistent，向左拖回普通档位即可退出。「最高」和 Persistent 沿用相同的紫色动态效果。选中模型本身不会开启持续推理，切换到不匹配的模型会回到普通推理。选择按任务保存，不改变全局档位；侧聊、子任务、后台命令唤醒与辅助请求不自动开启持续推理。
3. 发送任务时，后端只允许 HTTPS 或本机回环地址上的 **Responses** 路由。入口可见不代表中转一定支持该协议；不兼容的路由会在请求前被拒绝。服务端确认后，时间线显示本轮的本地截止时间。

### 遇到 `Unsupported tool type: clock` 怎么办？

这表示当前请求被中转或上游拒绝，不是本机缺少时钟插件。仅凭这条错误无法确定是哪一层拒绝。普通 Responses 能用，也不等于线路支持 Persistent。

- 先用普通推理：将滑杆从 **Persistent** 向左移一档到「最高」，手动发送。Yan 不会移除 `clock` 后自动重试。如果已执行过工具，先核对结果再继续。
- 保持 Persistent：换用明确支持该模式的 Responses 线路，或请服务商按请求 ID 核查 `/v1/responses` 是否接受并透传 `tools: [{"type":"clock"}]` 和 `reasoning.experimental.persistent.deadline="24h"`，且不额外注入 `reasoning.effort`。服务端应返回 `reasoning_deadline`；工具调用后续接也需要保留 `clock`。

### 如何续接和停止

- 实际出站时设置 `reasoning.experimental.persistent.deadline="24h"`，启用托管 `clock`，移除 `reasoning.effort` 和 `reasoning_effort`。使用 `store:false` 并请求 `reasoning.encrypted_content`。本轮按原顺序在内存中保留服务端输出、时钟、加密推理和工具回执，不依赖聊天文字还原状态。
- 以服务端 `reasoning_deadline` 的 UTC 时间为准。工具回执、进行中的用户补充和上下文整理均不延长截止时间。服务端不返回有效截止时间、截止时间漂移、断流或到期时停止，不静默改用普通模式，也不自动重开一轮。等待审批或问答时到期，Yan 会主动中断当前执行；过期后再批准不会恢复这次操作。
- 只有收到并校验完整的 `response.completed` 后才把本批本地工具交给内核。中断不撤销已经执行的操作。退出或重启后不自动恢复 PER；再次发起任务前请核对已经执行的工具和文件变更。

## 工具：rest 和 recall

这两个工具不要求 PER。支持工具调用的普通模型也能在标准主任务中使用，由模型自行决定何时调用，无须用户输入命令。

- **`rest`** 是换一个更短的工作上下文，不是睡眠。阶段结束时，模型记录已完成的工作、决策、待确认事项和下一步，可指定需要保留的观察 ID。等这一批工具的结果全部提交后再整理；不删除原会话，也不为了取回结果而重新执行工具。
- **普通模式**：`light` 缩短较长的旧工具结果并留预览，`deep` 主要留引用。指定保留的条目和本批结果不替换。工具文本累积过多也会触发自动整理。
- **PER**：主动整理或上下文压力较高时，向同一连接的 `/responses/compact` 请求压缩。主动整理保留本批检查点、并行工具结果和用户补充，保留的证据可附短片段。压缩不可用、结果不完整或没有缩小时保留原上下文；这不保证超长请求一定能被端点接受。
- **`recall`** 只在当前会话可见的成功工具文本中按关键词搜索，或按观察 ID 和行号、偏移量分页找回片段。索引上限为 256 条、合计 8 MiB，不是永久记忆，不允许按文件路径任意读取。常见凭据会尽量遮盖，但工具文本仍可能包含敏感内容；不要把密钥放入检查点。

## 验证边界

本地测试覆盖真实 Yan 内核、Electron 操作路径和模拟 Responses 服务，包括多步工具、压缩、按需找回、中转无需预设开关、错误路由拦截、服务端未确认支持、异常时钟回执、等待审批或问答时到期、已写入后下一步断流，以及 PER 跨工具步骤复用音视频引用。尚未在真实官方账号或第三方中转上完成验证，也没有连续运行 24 小时。中转能运行普通 Responses 不代表能透传 PER 或提供压缩接口。

协议参考：[OpenAI Node SDK 的 Responses 类型](https://github.com/openai/openai-node/blob/master/src/resources/responses/responses.ts)、[Persistent reasoning](https://developers.openai.com/api/docs/guides/persistent-reasoning)、[音频理解](https://developers.openai.com/api/docs/guides/audio-understanding)、[视频理解](https://developers.openai.com/api/docs/guides/tools-video-understanding)。
