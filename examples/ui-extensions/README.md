# 运行期 UI 扩展

放在这里的扩展不需要重新打包 Yan。宿主在启动时扫描
`%APPDATA%\yan-agent\YanData\ui-extensions\`，每个子目录是一个扩展：

```
ui-extensions/
  muck/
    extension.json
    index.js
    index.css
```

## extension.json

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | 是 | 必须与目录名一致，小写字母/数字/`.`/`_`/`-`，最长 64 |
| `name` | 是 | 按钮和面板标题 |
| `main` | 否 | 入口脚本，默认 `index.js`，使用普通 `.js` 脚本，模块需先打成单文件 |
| `styles` | 否 | 样式文件，只接受 `.css` |
| `icon` | 否 | 内联 SVG 字符串 |
| `order` | 否 | 工具栏排序，越小越靠上，默认 100 |
| `enabled` | 否 | 设为 `false` 可临时停用 |

## index.js

入口脚本须同步注册一次，注册 id 与目录名、清单 id 一致。页面提供的全局对象是 `YanExt`：

```js
YanExt.register({
  id: 'muck',
  title: '消粪',
  icon: '<svg …></svg>',
  render(host, api) {
    host.textContent = '面板内容';
    // 可选：返回清理函数，面板关闭时调用
    return () => {};
  }
});
```

`host` 是面板内容区，`api` 提供：

- `api.call('app.memory')` — 当前 Yan 进程内存占用
- `api.call('app.storageStats')` / `api.call('app.storageReview', options)` — 存储统计
- `api.call('app.openSettings', 'storage')` — 打开设置页
- `api.call('cache.purge', options)` — 只清理可再生成的缓存
- `api.call('extensions.openDir')` — 打开扩展目录
- `api.call('extensions.reload')` — 重新扫描并挂载
- `api.formatBytes(bytes)`、`api.close()`

不在白名单里的能力会返回 `{ ok: false, error }`，扩展拿不到文件系统和任意 IPC。

## 生效方式

- Agent 制作或更新扩展后，调用会话工具 `launch_ui_extension`，检查返回的面板截图。加载或画面异常时修好再启动并重新查验，通过后保留面板。
- 手工新增或修改扩展后：重启 Yan，或在页面里调用 `YanExt.reload()`。
- 删除目录后：同样重启或 reload，按钮随之消失。
- 全程不改 `app.asar`，不触发版本更新。

## 边界

扩展代码以渲染进程权限执行，只应放自己信任的代码。当前没有签名校验，
也没有沙箱隔离；它适合"只给自己用"的小功能，不适合分发。
