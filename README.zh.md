# dsh-stall-guard

[English](README.en.md) · [Русский](README.md) · **简体中文**

一个 DeepSeek Harness 插件，拒绝智能体给自己设定期限、空等或长时间阻塞的
工具调用。只在工具流水线上做一次检查，不改核心，也不改提示词。

## 为什么

智能体喜欢把命令包进 `timeout 25`，或者用 `sleep 1` 循环等待。前者会把操作
从中间截断：停 docker 停在半路，下一步面对半完成的状态，而退出码已经丢了。
后者把时间浪费在等待上，而不是检查结果。光在指令里劝说并不总是管用——在同一
步里给出带原因和替代做法的拒绝，才管用。五秒以内的暂停和三十秒以内的期限会
放行：日常命令序列依赖短检查。更长的会被拒绝——单独过长和一条命令里期限与暂停
的总和过长都一样。

## 拦截什么

| 工具 | 条件 | 为什么拒绝 |
|---|---|---|
| `bash`、`pwsh` | `timeout N cmd`，且 N 大于三十秒 | 长期限把操作从中间截断，退出码丢失。 |
| `bash`、`pwsh` | `sleep` 合计大于五秒 | 用睡眠代替检查结果；命令里所有暂停都计入。 |
| `bash`、`pwsh` | 所有 `sleep` 与所有 `timeout` 期限合计大于三十秒 | 即使每个期限和暂停都短，加在一起仍让这一步空等。 |
| `job_output` | `wait: true` 且 `timeout_ms` 大于 15000 | 阻塞等待就是拆成几段的十分钟。后台任务结束时 DSH 会自己报告。 |
| `wait_agent` | `timeout_ms` 大于 15000 | 完成通知会在下一轮到来，干等没有意义。 |

表中的数字是默认值；上限可在徽标面板中修改。

只匹配小写 `timeout` 是刻意的：ssh 的 `ConnectTimeout=5` 和 systemd 的
`TimeoutStopSec=` 会放行，因为字母不同且数字前没有空格。

## 徽标和面板

会话头部有一个徽标：`⛨ on · N`（N 是宿主启动以来被拒绝的调用数），检查关闭
时显示 `⛨ off`。点击打开面板：

- 开关：不用改 profile、不用重启，就能关闭或重新开启检查；
- 按类型统计的拒绝次数：超长时限、超长暂停、总等待、任务等待、代理等待；
- 上限设置项：`sleep` 暂停、`timeout` 时限、总等待、任务与代理等待；
  “保存”把它们写入同一个状态文件，“默认值”恢复出厂设置；
- 已加载插件的版本；
- `⟳` 重置计数；语言按钮按 **EN → 中文 → RU** 循环，选择记在浏览器里；
- 默认语言是英语，与其他插件一致。

开关和上限对整个宿主立即生效（所有会话），记在
`<DSH_HOME>/cache/stall-guard/state.json`，重启后仍保留。拒绝文本仍为俄语：
读它的是同一轮里的模型，而不是用户。

## 安装

从 npm 安装：

```sh
dsh plugin --profile web add @mpinaev/dsh-stall-guard
```

包以 bundle 形式安装：`cordis.patch.yml` 插入 id 为 `stall-guard` 的节点，
`dsh.client.platform` 声明把 `client.js` 接入网页界面。安装后请重启 `dsh web`。

本地开发时，在 profile 补丁
（`~/.dsh/profiles/web/cordis.patch.yml`）里加一行：

```yaml
- insert:
    - id: stall-guard
      name: /home/dragon/Projects/our-dsh-plugins/dsh-stall-guard/index.js
      config:
        enabled: true          # 还没有选择文件时的出厂状态
        # stateFile: /路径/state.json   # 默认 <DSH_HOME>/cache/stall-guard/state.json
```

重启 `dsh web` 后生效。不重启的话，用 `dsh_hot_reload` 以
`entryId: stall-guard` 重载正在运行的实例。

客户端一半不需要单独构建：包声明了 `dsh.client.platform: web` 和 `./client`
导出，DSH 就以修订形式提供 `client.js`（`plugins/??dsh-stall-guard/client.js`）。

## 检查

冒烟测试不启动宿主：检查命令与等待解析、闸门、计数、面板路由和选择的保存。

```sh
npm test        # 88 项宿主断言 + 客户端冒烟：不用网络、不调用模型，只用一个临时目录
```

不启动宿主也能验证单条命令的解析：

```sh
node -e "import('./index.js').then(m => console.log(m.inspectCommand('docker ps -a')))"
```

实机验证：让智能体执行带自有期限包装的命令，应当收到带原因和替代做法的拒绝。
徽标会显示 `⛨ on · 1`，面板会指出是哪一类拒绝。

## 兼容性

| DSH 版本 | 状态 |
|---|---|
| `0.2.0-rc.1` … `<0.3.0` | 支持 |
| `0.3.0-rc.1` … `<0.4.0` | 支持，`0.3.0-rc.3` 已在线验证 |
| `0.4.0-rc.1` … `<0.5.0` | 支持，`0.4.0-rc.2` 已在线验证 |

如果声明的范围不覆盖正在运行的版本，DSH 会停用插件。范围声明在 `engines.dsh`；
启动时宿主会写一行 `ready: проверка включена…`——如果没有这一行，插件多半被停用了。

## 边界

- 引号内的文本也按代码解析：`grep "timeout 90"` 会被拒绝，虽然那只是搜索。
  代价是一次改写调用。提交信息或脚本里带数字的 `sleep`、`timeout` 也一样。
- 插件不改模型传给 `bash` 的 `timeoutMs` 参数。这个上限在 profile 补丁里
  （`bash-sandbox.maxTimeoutMs`）。
- `promoteOnTimeout` 位于智能体预设内部，profile 补丁够不到：撞到上限的命令
  仍可能作为后台任务继续跑。
- 检查状态由宿主的所有会话共享；计数从启动时开始，不按会话拆分。

实现细节见 [docs/architecture.md](docs/architecture.md)，模块卡片见
[docs/modules/README.md](docs/modules/README.md)。

## 许可证

MIT，见 [LICENSE](LICENSE)。
