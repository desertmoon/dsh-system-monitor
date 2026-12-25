# @local/dsh-system-monitor

左侧栏底部（Settings 旁）实时显示 **CPU / 内存 / 磁盘读写** 并并列一列 **网络下载/上传速率** 的 Harness 插件。

- **Host 半**（`index.js`）：每秒采样 CPU（聚合+每核 busy、load）、内存（内存/缓存/Swap）、磁盘读写速率、hwmon 温度。
  - Linux：`/proc/stat`、`/proc/meminfo`、`/proc/diskstats`（只数整盘，避免分区重复）。
  - macOS：`os.cpus()`、`vm_stat`/`hw.memsize`/`sysctl vm.swapusage`、`ioreg -c IOBlockStorageDriver` 的 `Bytes (Read/Write)` 累计计数（异步，不阻塞）。
  - 网络：Linux `/proc/net/dev`、macOS `netstat -ib`（只取 en*/pdp_ip*/wlan* 物理口，避免 utun/awdl/bridge 重复计数）。GPU/温度在 Apple Silicon 上无免 root 计数器，不显示。
  - 快照通过 `GET /system-monitor/stats` 提供，先过 `connection` 的浏览器信任围栏（Host/Origin + 登录 cookie）。
- **Client 半**（`client.js`）：注册 `sidebar.footer.action` 槽位组件——上面 CPU / MEM 两行（带仪表条），底部同一行左半边 DISK 读写速率、右半边 NET ↓下载 / ↑上传；1s 轮询自身路由，离线时 5s 退避、页面隐藏时暂停；仅用主题 token 与 `ctx.locale`，样式随组件卸载移除。
- **零依赖**：只用 Node 内置模块，任何 profile 都能解析。

## 配置（cordis.patch.yml 行 config）

```yaml
- id: system-monitor
  name: '@local/dsh-system-monitor'
  config:
    intervalMs: 1000   # 250–60000，采样间隔
    disk: auto         # auto | off
    net: auto          # auto | off
```

## 开发校验

- `node test-host.mjs` —— 假 ctx 跑 `apply()`，验证快照字段与 401/405/200 路由分支。
- `node test-client.mjs` —— stub `__ModuleLoader__`/React，验证注册面、双语词典与宽/窄两种渲染。

## 安装

```
plugin_manager → install_bundle → target: <本目录绝对路径>
```

## GPU / 显存（Windows / Linux，NVIDIA）

Host 半每 2 秒异步调用一次 `nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits`，
把结果挂到快照的 `gpu` 字段：

```json
"gpu": {
  "source": "nvidia-smi",
  "primary": { "name": "NVIDIA GeForce RTX 3060", "util": 5, "memUsedMB": 752, "memTotalMB": 12288, "memPct": 6, "tempC": 56 },
  "gpus": [ ... ]
}
```

- 多卡时 `primary` 取显存最大的一张，`gpus` 保留全部；
- 侧边栏渲染成两行：**GPU**（占用率仪表条）和 **VRAM**（与 MEM 同款的占用率仪表条）；
- 没有 NVIDIA 卡或 `nvidia-smi` 不在 PATH 时，两行都显示 `--`，不报错。
