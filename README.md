# dsh-harness-system-monitor

左侧栏底部（Settings 旁）实时显示 **CPU / GPU / 内存 / 磁盘读写** 并并列一列 **网络下载/上传速率** 的 Harness 插件。

- **Host 半**（`index.js`）：每秒采样 CPU（聚合+每核 busy、load）、内存（内存/缓存/Swap）、磁盘读写速率、hwmon 温度。
  - Linux：`/proc/stat`、`/proc/meminfo`、`/proc/diskstats`（只数整盘，避免分区重复）。
  - macOS：`os.cpus()`、`vm_stat`/`hw.memsize`/`sysctl vm.swapusage`、`ioreg -c IOBlockStorageDriver` 的 `Bytes (Read/Write)` 累计计数（异步，不阻塞）。
  - 网络：Linux `/proc/net/dev`、macOS `netstat -ib`（只取 en*/pdp_ip*/wlan* 物理口，避免 utun/awdl/bridge 重复计数）。
  - GPU 数据源优先级：macOS 走 `ioreg` 的 `IOAccelerator` → `PerformanceStatistics`（免 root）；Linux/Windows 走 `nvidia-smi`（唯一带显存计数）→ AMD `gpu_busy_percent`（真实占用）→ Intel i915 渲染频率比值（**近似**，界面标 `≈`）→ 无则 `--`。
  - macOS GPU 细节：`ioreg -l -w0 -r -d 1 -c IOAccelerator` 取 `"Device Utilization %"`（缺失时回退 `"Renderer Utilization %"`）作为 GPU 占用率；`"In use system memory"` / `"Alloc system memory"` 作为已用 / 可分配显存（Apple Silicon 为统一内存口径）；每 2 秒异步刷新，`source` 为 `ioreg`；Apple Silicon 无免 root GPU 温度，温度不显示。
  - 快照通过 `GET /system-monitor/stats` 提供，路由以 `auth: 'required'` 注册，先过 webServer/connection 的浏览器信任围栏（Host/Origin + 登录 cookie）。
  - 定时器兼容 DSH 0.4.0+ 的 `std:timer` 与旧版 `timer` 服务（`ctx.get()` 运行时查找，不写死注入）。
- **Client 半**（`client.js`）：注册 `sidebar.footer.action` 槽位组件——上面 CPU / MEM 两行（带仪表条），底部同一行左半边 DISK 读写速率、右半边 NET ↓下载 / ↑上传；1s 轮询自身路由，离线时 5s 退避、页面隐藏时暂停；仅用主题 token 与 `ctx.locale`，样式随组件卸载移除。
- **零依赖**：只用 Node 内置模块，任何 profile 都能解析。

## 配置（cordis.patch.yml 行 config）

```yaml
- id: system-monitor
  name: 'dsh-harness-system-monitor'
  config:
    intervalMs: 1000   # 250–60000，采样间隔
    disk: auto         # auto | off
    net: auto          # auto | off
    gpu: auto          # auto | off
```

## 开发校验

- `node test-host.mjs` —— 假 ctx 跑 `apply()`，验证快照字段、`auth: required` 路由声明与 405/200 分支。
- `node test-client.mjs` —— stub `__ModuleLoader__`/React，验证注册面、双语词典与宽/窄两种渲染。

## 安装

```
plugin_manager → install_bundle → target: <本目录绝对路径>
```

## GPU / 显存（数据源与优先级）

Host 半每 2 秒异步调用一次 `nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits`；
nvidia-smi 没有可用结果时，退回 sysfs 扫描：AMD 的 `gpu_busy_percent`（真实占用率），再退回 Intel i915 的
`gt_cur_freq_mhz` 相对 `gt_min/max_freq_mhz` 的比值（**近似**，`approx: true`，界面在数值前标 `≈`，悬停有说明）。
结果挂在快照的 `gpu` 字段：

```json
"gpu": {
  "source": "nvidia-smi",
  "approx": false,
  "primary": { "name": "NVIDIA GeForce RTX 3060", "util": 5, "memUsedMB": 752, "memTotalMB": 12288, "memPct": 6, "tempC": 56 },
  "gpus": [ ... ]
}
```

- 多卡时 `primary` 取显存最大的一张，`gpus` 保留全部；
- **macOS / Apple Silicon（v0.2.6 新增）**：数据来自 `IOAccelerator` 的 `PerformanceStatistics`，不需要 root、不装任何工具：
  - 占用率 = `Device Utilization %`（`Renderer Utilization %`、`Tiler Utilization %` 也保留在条目里）；
  - 显存 = `In use system memory` / `Alloc system memory`（统一内存中 GPU 的已用 / 可分配上限，约 16 GB 机型总量 ~7.7 GB）；
  - 本机实测值为 63–89%、显存 ~1.9 GB / 7.7 GB，与系统负载同步变化；`ioreg` 单次约 40 ms，异步 2 s 刷新；
  - 备选：`powermetrics --samplers gpu_power`（需 root）可给 GPU 活跃驻留率/频率/功耗；`macmon`（Homebrew，IOReport 私有接口）可免 sudo 给 GPU 占用/频率/功耗，但需额外安装。
- 侧边栏渲染成两行：**GPU**（占用率仪表条）和 **VRAM**（与 MEM 同款的占用率仪表条）；
- **Intel 核显显存（v0.2.3 新增）**：i915 在 debugfs 里给出真实的 GEM 分配计数。
  Host 每 2 秒读一次 `/sys/kernel/debug/dri/<n>/i915_gem_objects`：通常 debugfs 是 root-only，
  所以直读失败后经 `sudo -n sh -c` 以**固定命令字符串**轮询（无参数插值；连续 3 次失败退避到 30 秒；
  主机上没有免密 sudo 时静默退回 `--`，不影响其余列）。口径是"共享显存"：
  - 总量 = `system`（GEM 可分配的普通 RAM）+ `stolen-system`（BIOS 划走的显示保留区）；
  - 已用 = shrinkable GEM 对象字节（空闲可回收部分；旧内核格式则按每客户端 `(all)` 行求和）。
  VRAM 行悬停会看到 `source: intel-gem` 与口径说明；`gpu: off` 时整条 GPU 采样（含此路径）都关闭；
- 全部数据源都不可用时，两行显示 `--`，不报错。
