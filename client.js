/**
 * Browser half of dsh-harness-system-monitor.
 *
 * Registers one compact live-usage row into `sidebar.footer.action` (the
 * foot of the left column, beside Settings): CPU and MEM on their own rows
 * (both carry meters), then a bottom row that puts DISK read/write throughput
 * and NET download/upload rates side by side, refreshed from the plugin's own
 * Host route. Uses only the shared React module, the host's theme tokens,
 * and the Client locale service; all styles render inside the component so
 * unmounting removes them.
 */
window.__ModuleLoader__.load({
	id: "dsh-harness-system-monitor",
	factory(require) {
		const React = require("react");
		const h = React.createElement;

		/** Plugin-owned dictionary namespace; registered through ctx.locale at apply time. */
		const NS = "system-monitor";

		/** Document-relative form of the Host route (resolved under the page's mount). */
		const STATS_URL = "system-monitor/stats";
		const POLL_MS = 1000;
		const RETRY_MS = 5000;

		/* ------------------------------- store ------------------------------- */

		/**
		 * Self-scheduling poll of the Host snapshot with online/offline cadence:
		 * 1s while live, 5s retries while the Host is unreachable, paused while
		 * the tab is hidden. One chain owned by the plugin effect's disposer.
		 */
		function createStore() {
			let state = { status: "connecting", snapshot: null };
			const listeners = new Set();
			let timer = null;
			let stopped = true;
			let inFlight = false;
			function emit() {
				for (const listener of listeners) listener();
			}
			function replace(next) {
				state = next;
				emit();
			}
			function schedule() {
				if (stopped || timer !== null) return;
				timer = setTimeout(tick, state.status === "offline" ? RETRY_MS : POLL_MS);
			}
			async function tick() {
				timer = null;
				if (stopped || inFlight) return;
				if (document.visibilityState === "hidden") {
					schedule();
					return;
				}
				inFlight = true;
				try {
					const response = await fetch(STATS_URL, { headers: { accept: "application/json" } });
					if (!response.ok) throw new Error(String(response.status));
					replace({ status: "live", snapshot: await response.json() });
				} catch {
					replace({ status: "offline", snapshot: state.snapshot });
				} finally {
					inFlight = false;
					schedule();
				}
			}
			function onVisible() {
				if (document.visibilityState === "visible" && !inFlight && timer !== null) {
					clearTimeout(timer);
					timer = null;
					tick();
				}
			}
			return {
				/** @returns disposer */
				connect() {
					stopped = false;
					document.addEventListener("visibilitychange", onVisible);
					tick();
					return () => {
						stopped = true;
						if (timer !== null) clearTimeout(timer);
						timer = null;
						document.removeEventListener("visibilitychange", onVisible);
					};
				},
				subscribe(listener) {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
				get: () => state
			};
		}

		/* ------------------------------ formatting ---------------------------- */

		function formatGB(mb) {
			if (mb === void 0 || mb === null) return "?";
			const gb = mb / 1024;
			return (gb >= 10 ? gb.toFixed(0) : gb.toFixed(1)) + "G";
		}

		/** MB/s → compact label, always at most one decimal: 1.2M, 12.3M, 1.1G, 820K. */
		function formatRate(mb) {
			if (mb === void 0 || mb === null || !Number.isFinite(mb)) return "0";
			if (mb >= 1000) return (mb / 1024).toFixed(1) + "G";
			if (mb >= 1) return mb.toFixed(1) + "M";
			if (mb > 0) return Math.max(1, Math.round(mb * 1024)) + "K";
			return "0";
		}

		function meterColor(pct) {
			if (pct === null || pct === void 0) return "var(--dsw-alias-border-l2)";
			if (pct >= 90) return "var(--dsw-alias-state-error-primary)";
			if (pct >= 70) return "var(--dsw-alias-state-warn-primary)";
			return "var(--dsw-alias-state-success-primary)";
		}

		/* ------------------------------ component ----------------------------- */

		function Chip(props) {
			const unavailable = props.pct === null || props.pct === void 0;
			const text = props.text !== void 0
				? props.text
				: unavailable ? "--" : (props.approx ? "≈" : "") + Math.round(props.pct) + "%";
			return h("div", {
				className: "dshm-chip",
				title: props.tooltip,
				style: { "--dshm-fill": unavailable ? "0%" : Math.max(0, Math.min(100, props.pct)) + "%" }
			},
				h("div", { className: "dshm-head" },
					h("span", { className: "dshm-label" }, props.label),
					h("span", { className: "dshm-pct" }, text)),
				props.sub === void 0 || props.sub === null ? null : h("div", { className: "dshm-sub" }, props.sub),
				props.meter === false ? null : h("div", { className: "dshm-track" },
					h("div", { className: "dshm-fill", style: { backgroundColor: meterColor(props.pct) } })));
		}

		function buildTooltips(t, snapshot) {
			if (!snapshot) return { cpu: "", mem: "", gpu: t("noGpu"), vram: t("noGpu"), disk: t("noDisk"), net: t("noNet") };
			const cpu = snapshot.cpu || {};
			const mem = snapshot.mem || {};
			const disk = snapshot.disk;
			const net = snapshot.net;
			const cpuLines = [];
			if (cpu.model) cpuLines.push(cpu.model);
			cpuLines.push(`${t("load")}: ${cpu.load1 ?? "?"} / ${cpu.load5 ?? "?"}`);
			if (cpu.temp !== null && cpu.temp !== void 0) cpuLines.push(`${t("temp")}: ${cpu.temp.toFixed(1)}°C`);
			if (Array.isArray(cpu.perCore)) cpuLines.push(cpu.perCore.map((value) => Math.round(value)).join(" "));
			const memLines = [`${t("memUsed")}: ${formatGB(mem.usedMB)} / ${formatGB(mem.totalMB)}`];
			if (mem.cacheMB) memLines.push(`${t("cache")}: ${formatGB(mem.cacheMB)}`);
			if (mem.swapTotalMB) memLines.push(`${t("swap")}: ${formatGB(mem.swapUsedMB)} / ${formatGB(mem.swapTotalMB)}`);
			let gpuTip = t("noGpu");
			const gpu = snapshot.gpu && snapshot.gpu.primary;
			if (gpu) {
				gpuTip = [gpu.name];
				if (gpu.util !== null && gpu.util !== void 0) gpuTip.push(`${t("gpuUtil")}: ${gpu.util}%`);
				if (snapshot.gpu.approx) gpuTip.push(t("gpuApprox"));
				if (gpu.curMHz !== null && gpu.curMHz !== void 0) gpuTip.push(`${t("gpuClock")}: ${gpu.curMHz} / ${gpu.maxMHz} MHz`);
				if (gpu.memUsedMB !== null && gpu.memTotalMB !== null && gpu.memTotalMB !== void 0) gpuTip.push(`${t("vram")}: ${formatGB(gpu.memUsedMB)} / ${formatGB(gpu.memTotalMB)}`);
				if (gpu.tempC !== null && gpu.tempC !== void 0) gpuTip.push(`${t("gpuTemp")}: ${gpu.tempC}°C`);
				gpuTip.push(`${t("source")}: ${snapshot.gpu.source}`);
			}
			let vramTip = t("noGpu");
			if (gpu && gpu.memTotalMB) {
				const vramLines = [`${t("vram")}: ${formatGB(gpu.memUsedMB)} / ${formatGB(gpu.memTotalMB)}`, gpu.name];
				if (snapshot.gpu.source === "intel-gem") vramLines.push(t("vramSharedNote"));
				if (snapshot.gpu.source === "ioreg") vramLines.push(t("vramAppleNote"));
				vramTip = vramLines.join("\n");
			}
			let diskTip = t("noDisk");
			if (disk) {
				diskTip = [
					`${t("read")}: ${formatRate(disk.readMBps)}B/s`,
					`${t("write")}: ${formatRate(disk.writeMBps)}B/s`,
					`${t("source")}: ${disk.source}`
				].join("\n");
			}
			let netTip = t("noNet");
			if (net) {
				netTip = [
					`${t("down")}: ${formatRate(net.downMBps)}B/s`,
					`${t("up")}: ${formatRate(net.upMBps)}B/s`,
					`${t("source")}: ${net.source}`
				].join("\n");
			}
			return { cpu: cpuLines.join("\n"), mem: memLines.join("\n"), gpu: gpuTip, vram: vramTip, disk: diskTip, net: netTip };
		}

		/** Theme-token styles only, rendered inside the row so unmount removes them. */
		const CSS = [
			".dshm-root{display:flex;flex-direction:column;gap:2px;width:100%;min-width:0;padding:2px 6px 4px;box-sizing:border-box;font-size:10px;line-height:1.2;color:var(--dsw-alias-label-secondary)}",
			".dshm-stack{display:flex;flex-direction:column;gap:2px;min-width:0}",
			".dshm-row{display:flex;flex-direction:row;align-items:flex-start;gap:8px;min-width:0}",
			".dshm-row > .dshm-chip{flex:1 1 0;min-width:0}",
			".dshm-net{display:flex;flex-direction:row;align-items:baseline;justify-content:space-between;gap:4px;flex:1 1 0;min-width:0;cursor:default}",
			".dshm-net-val{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary);white-space:nowrap}",
			".dshm-root.dshm-rail{gap:3px;width:40px;padding:2px 0}",
			".dshm-root.dshm-rail .dshm-row{flex-direction:column;gap:3px}",
			".dshm-root.dshm-rail .dshm-net{flex-direction:column;align-items:flex-start;gap:2px}",
			".dshm-root.dshm-rail .dshm-head{font-size:9px}",
			".dshm-root.dshm-rail .dshm-track{height:2px}",
			".dshm-sub{font-variant-numeric:tabular-nums;opacity:.75;white-space:nowrap}",
			".dshm-chip{display:flex;flex-direction:column;gap:1px;min-width:0;cursor:default}",
			".dshm-head{display:flex;justify-content:space-between;align-items:baseline;gap:4px}",
			".dshm-label{text-transform:uppercase;letter-spacing:.06em;opacity:.85;white-space:nowrap}",
			".dshm-pct{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary);white-space:nowrap}",
			".dshm-track{height:3px;border-radius:2px;background:var(--dsw-alias-border-l1);overflow:hidden}",
			".dshm-fill{height:100%;border-radius:2px;width:var(--dshm-fill,0%);transition:width .45s var(--ds-ease-in-out, ease)}",
			".dshm-offline .dshm-pct{color:var(--dsw-alias-state-warn-primary)}",
			".dshm-root:hover .dshm-label{opacity:1}"
		].join("");

		function MonitorRow(props) {
			// NOTE: a registration face key named `hooks` is reserved by SlotCore
			// (unwrapped into `use*` store-selector props). Plain values pass
			// through untouched, which is why `store`/`t` sit at the top level.
			const t = props.t;
			const store = props.store;
			const state = React.useSyncExternalStore(store.subscribe, store.get, store.get);
			const snapshot = state.snapshot;
			const cpu = snapshot && snapshot.cpu ? snapshot.cpu.busy : null;
			const mem = snapshot && snapshot.mem ? snapshot.mem.pct : null;
			const diskInfo = snapshot ? snapshot.disk : null;
			const diskText = diskInfo === null || diskInfo === void 0
				? "--"
				: props.wide
					? `${formatRate(diskInfo.readMBps)}↓ ${formatRate(diskInfo.writeMBps)}↑`
					: formatRate((diskInfo.readMBps || 0) + (diskInfo.writeMBps || 0));
			const tips = buildTooltips(t, snapshot);
			const offline = state.status === "offline";
			const netInfo = snapshot ? snapshot.net : null;
			const gpuInfo = snapshot && snapshot.gpu ? snapshot.gpu.primary : null;
			const gpuApprox = snapshot && snapshot.gpu ? Boolean(snapshot.gpu.approx) : false;
			const gpuPct = gpuInfo ? gpuInfo.util : null;
			const vramPct = gpuInfo ? gpuInfo.memPct : null;
			const chip = (c) => h(Chip, {
				key: c.key,
				label: c.label,
				pct: c.pct,
				text: c.text,
				meter: c.meter,
				approx: c.approx,
				sub: c.sub,
				tooltip: c.tooltip
			});
			const stack = [
				{ key: "cpu", label: t("cpu"), pct: cpu, tooltip: tips.cpu },
				{ key: "mem", label: t("mem"), pct: mem, tooltip: tips.mem },
				{ key: "gpu", label: t("gpu"), pct: gpuPct, approx: gpuApprox, tooltip: tips.gpu },
				{ key: "vram", label: t("vram"), pct: vramPct, tooltip: tips.vram }
			];
			return h("div", {
				className: `dshm-root${props.wide ? " dshm-wide" : " dshm-rail"}${offline ? " dshm-offline" : ""}`,
				// A 1s-updating status region would spam assistive tech: label the
				// row, keep it a group, and let each chip's title carry detail.
				role: "group",
				"aria-label": t("row.label"),
				title: offline ? t("offline") : void 0
			},
				h("style", null, CSS),
				h("div", { className: "dshm-stack" }, ...stack.map(chip)),
				h("div", { className: "dshm-row" },
					chip({ key: "disk", label: t("disk"), text: diskText, tooltip: tips.disk, meter: false }),
					h("div", { className: "dshm-net", title: tips.net },
						h("span", { className: "dshm-label" }, t("net")),
						h("span", { className: "dshm-net-val" }, `↓${netInfo ? formatRate(netInfo.downMBps) : "--"}`),
						h("span", { className: "dshm-net-val" }, `↑${netInfo ? formatRate(netInfo.upMBps) : "--"}`))));
		}

		/* --------------------------------- plugin ----------------------------- */

		return {
			inject: ["slots", "locale"],
			apply(ctx) {
				const store = createStore();
				ctx.effect(() => ctx.locale.register(NS, {
					zh: {
						"row.label": "系统占用监控",
						cpu: "CPU",
						disk: "磁盘",
						mem: "内存",
						gpu: "GPU",
						vram: "显存",
						gpuUtil: "占用",
						gpuTemp: "GPU 温度",
						gpuApprox: "近似值：渲染频率比值，非真实占用率",
						gpuClock: "频率",
						vramSharedNote: "核显共享内存口径：已用=GEM 分配对象，总量=GEM 可分配 RAM + Stolen 保留区",
						vramAppleNote: "Apple GPU 统一内存口径：已用=GPU 当前占用的系统内存，总量=GPU 可分配上限",
						noGpu: "未检测到可用 GPU 计数器",
						load: "负载",
						temp: "温度",
						memUsed: "已用",
						cache: "缓存",
						swap: "交换",
						read: "读",
						write: "写",
						net: "网络",
						down: "下载",
						up: "上传",
						source: "来源",
						noDisk: "暂无磁盘计数器数据（首次采样需要一拍）",
						noNet: "暂无网络计数器数据（首次采样需要一拍）",
						offline: "与主机的采集连接已断开"
					},
					en: {
						"row.label": "System usage monitor",
						cpu: "CPU",
						disk: "DISK",
						mem: "MEM",
						gpu: "GPU",
						vram: "VRAM",
						gpuUtil: "Usage",
						gpuTemp: "GPU temp",
						gpuApprox: "Approximation: render-clock ratio, not true utilization",
						gpuClock: "Clock",
						vramAppleNote: "Apple GPU unified memory: used = system memory in use by the GPU, total = GPU-allocatable limit",
						noGpu: "No GPU counter detected",
						load: "Load",
						temp: "Temp",
						memUsed: "Used",
						cache: "Cache",
						swap: "Swap",
						read: "Read",
						write: "Write",
						net: "NET",
						down: "Down",
						up: "Up",
						source: "Source",
						noDisk: "No disk counters yet (first sample needs one tick)",
						noNet: "No network counters yet (first sample needs one tick)",
						offline: "Sampling connection to the host is down"
					}
				}), "system-monitor: dictionaries");
				const t = ctx.locale.bind(NS);
				ctx.effect(() => store.connect(), "system-monitor: poller");
				ctx.slots.inject("sidebar.footer.action", () => ctx.slots.register({
					name: "sidebar.footer.action",
					id: "system-monitor",
					order: 100,
					// `locale` makes the renderer inject a bound `t` into props.
					locale: NS,
					label: () => t("row.label"),
					inject: () => ({ store })
				}, MonitorRow));
			}
		};
	},
});
