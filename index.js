/**
 * Host half of dsh-harness-system-monitor.
 *
 * Samples the machine every `intervalMs` (default 1000):
 *  - CPU:     /proc/stat jiffies deltas (aggregate + per-core), /proc/loadavg,
 *             package temperature from the first coretemp/k10temp/... hwmon.
 *  - Memory:  /proc/meminfo (MemTotal/MemAvailable, cache, swap).
 *  - Disk:    cumulative read/write byte counters (Linux /proc/diskstats whole
 *             disks; macOS IOBlockStorageDriver via ioreg) sampled as rates.
 *  - Net:     cumulative rx/tx bytes (Linux /proc/net/dev; macOS netstat -ib)
 *             on physical interfaces, sampled as download/upload rates.
 *  Windows:   memory via os.freemem(); disk + net via one PowerShell CIM query
 *             of Win32_PerfFormattedData_* (already per-second rates).
 *
 * Serves the latest snapshot on `GET /system-monitor/stats` behind the
 * composition's `connection` trust fence (Host/Origin + browser auth), the
 * same pattern as host-open-in-app; the browser half polls that route.
 *
 * Zero dependencies: Node built-ins only, so the bundle resolves in any
 * profile. Tunables live in the row config:
 *   config: { intervalMs: 1000, disk: 'auto' | 'off', net: 'auto' | 'off' }
 */
import { readFileSync, readdirSync } from "node:fs";
import { execFile } from "node:child_process";
import { hostname, loadavg as osLoadavg, uptime as osUptime } from "node:os";
import { cpuModel, cpuSample as osCpuSample, memorySample as osMemorySample } from "./macos.js";
import { memorySample as winMemorySample, refresh as winRefresh, stats as winStats } from "./windows.js";

export const name = "system-monitor";
export const inject = ["webServer", "connection"];

/** The plugin's own route; the browser addresses the document-relative form. */
export const STATS_PATH = "/system-monitor/stats";

function readText(path) {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return "";
	}
}

function readNumber(path) {
	const text = readFileSyncSafe(path);
	if (text === null) return null;
	const value = Number(text.trim());
	return Number.isFinite(value) ? value : null;
}

function readFileSyncSafe(path) {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return null;
	}
}

function readdir(path) {
	try {
		return readdirSync(path);
	} catch {
		return [];
	}
}

function clampPercent(value) {
	return Math.max(0, Math.min(100, Math.round(value)));
}

/* ------------------------------- CPU ---------------------------------- */

function parseStat(text) {
	let total = null;
	const cores = [];
	for (const line of text.split("\n")) {
		if (!line.startsWith("cpu")) break;
		const parts = line.trim().split(/\s+/);
		const values = parts.slice(1).map(Number);
		if (values.length < 5 || values.some((value) => !Number.isFinite(value))) continue;
		const entry = { total: values.reduce((a, b) => a + b, 0), idle: (values[3] || 0) + (values[4] || 0) };
		if (parts[0] === "cpu") total = entry;
		else cores.push(entry);
	}
	return total ? { total: total.total, idle: total.idle, cores } : null;
}

let cachedModel;
function modelName() {
	if (cachedModel === void 0) {
		const match = /^model name\s*:\s*(.+)$/m.exec(readText("/proc/cpuinfo"));
		cachedModel = match ? match[1].trim() : HAS_PROC ? null : cpuModel();
	}
	return cachedModel;
}

function cpuTemp() {
	for (const hwmon of readdir("/sys/class/hwmon")) {
		const label = readText(`/sys/class/hwmon/${hwmon}/name`).trim();
		if (!/coretemp|k10temp|cpu_thermal|zenpower|soc_thermal/.test(label)) continue;
		const value = readNumber(`/sys/class/hwmon/${hwmon}/temp1_input`);
		if (value !== null) return Math.round(value / 10) / 100;
	}
	return null;
}

const HAS_PROC = readText("/proc/stat").length > 0;
const IS_WIN = process.platform === "win32";

function readCpu() {
	return HAS_PROC ? parseStat(readText("/proc/stat")) : osCpuSample();
}

function cpuSampler() {
	let previous = readCpu();
	return function sample() {
		const current = readCpu();
		const result = { busy: null, cores: previous ? previous.cores.length : 0, perCore: null };
		if (previous && current) {
			const totalDelta = current.total - previous.total;
			// Two reads inside one jiffy carry no information: keep the older
			// baseline so the next sample integrates the full elapsed window.
			if (totalDelta > 0) {
				result.busy = clampPercent(((totalDelta - (current.idle - previous.idle)) / totalDelta) * 100);
				if (current.cores.length && current.cores.length === previous.cores.length) {
					const before = previous;
					result.cores = current.cores.length;
					result.perCore = current.cores.map((core, index) => {
						const delta = core.total - before.cores[index].total;
						return delta > 0 ? clampPercent(((delta - (core.idle - before.cores[index].idle)) / delta) * 100) : 0;
					});
				}
				previous = current;
			}
		} else if (current) {
			previous = current;
		}
		if (HAS_PROC) {
			const load = readText("/proc/loadavg").split(" ");
			result.load1 = Number(load[0]) || 0;
			result.load5 = Number(load[1]) || 0;
		} else {
			// os.loadavg() mirrors getloadavg(3); same numbers as /proc/loadavg.
			const load = osLoadavg();
			result.load1 = Number(load[0]) || 0;
			result.load5 = Number(load[1]) || 0;
		}
		result.model = modelName();
		result.temp = HAS_PROC ? cpuTemp() : null;
		return result;
	};
}

/* ------------------------------ Memory -------------------------------- */

function sampleMemory() {
	if (IS_WIN) return winMemorySample();
	if (!HAS_PROC) return osMemorySample();
	const fields = {};
	for (const line of readText("/proc/meminfo").split("\n")) {
		const match = /^(\w+):\s+(\d+)\s+kB$/.exec(line);
		if (match) fields[match[1]] = Number(match[2]) / 1024;
	}
	const total = fields.MemTotal;
	if (total === void 0) return null;
	const available = fields.MemAvailable ?? Math.max(0, total - (fields.MemFree ?? 0));
	const used = Math.max(0, total - available);
	const swapTotal = fields.SwapTotal ?? 0;
	const swapUsed = Math.max(0, swapTotal - (fields.SwapFree ?? swapTotal));
	return {
		totalMB: Math.round(total),
		usedMB: Math.round(used),
		availMB: Math.round(available),
		pct: clampPercent((used / total) * 100),
		cacheMB: Math.round((fields.Buffers ?? 0) + (fields.Cached ?? 0) + (fields.SReclaimable ?? 0)),
		swapTotalMB: Math.round(swapTotal),
		swapUsedMB: Math.round(swapUsed)
	};
}

function uptimeSeconds() {
	if (!HAS_PROC) return Math.round(osUptime());
	const value = Number(readText("/proc/uptime").split(" ")[0]);
	return Number.isFinite(value) ? Math.round(value) : null;
}

/* -------------------------------- Disk --------------------------------- */

/** Whole-disk names only: partitions would double-count the same bytes. */
const LINUX_DISK = /^(?:sd[a-z]+|nvme\d+n\d+|vd[a-z]+|xvd[a-z]+|mmcblk\d+|md\d+)$/;

function readProcDisk() {
	let read = 0;
	let write = 0;
	let disks = 0;
	for (const line of readText("/proc/diskstats").split("\n")) {
		const parts = line.trim().split(/\s+/);
		if (parts.length < 10) continue;
		if (!LINUX_DISK.test(parts[2])) continue;
		read += Number(parts[5]) || 0;        // sectors read
		write += Number(parts[9]) || 0;       // sectors written
		disks += 1;
	}
	return { read: read * 512, write: write * 512, disks };
}

function readMacDisk(callback) {
	// IOBlockStorageDriver keeps cumulative byte counters per physical device.
	execFile("ioreg", ["-r", "-c", "IOBlockStorageDriver", "-k", "Statistics", "-d", "1"], { timeout: 1500 }, (error, stdout) => {
		if (error || !stdout) return callback(null);
		let read = 0;
		let write = 0;
		const reads = [...String(stdout).matchAll(/"Bytes \(Read\)"=(\d+)/g)];
		const writes = [...String(stdout).matchAll(/"Bytes \(Write\)"=(\d+)/g)];
		for (const match of reads) read += Number(match[1]);
		for (const match of writes) write += Number(match[1]);
		const disks = Math.max(reads.length, writes.length);
		if (read === 0 && write === 0) return callback(null);
		callback({ read, write, disks });
	});
}

function diskSampler(enabled) {
	if (!enabled) return () => null;
	let last = null;      // previous cumulative counters + timestamp
	let latest = null;    // last computed rates
	let inFlight = false;
	const perSecond = (before, after, seconds) => {
		const delta = after - before;
		return delta > 0 && seconds > 0 ? delta / seconds / 1048576 : 0;
	};
	const rate = (counters) => {
		if (!last) {
			last = counters;
			return null;
		}
		const seconds = (counters.ts - last.ts) / 1000;
		if (seconds < 0.2) return latest;   // same tick: keep the older baseline
		latest = {
			readMBps: Math.round(perSecond(last.read, counters.read, seconds) * 10) / 10,
			writeMBps: Math.round(perSecond(last.write, counters.write, seconds) * 10) / 10,
			disks: counters.disks,
			source: HAS_PROC ? "diskstats" : "ioreg"
		};
		last = counters;
		return latest;
	};
	return function sample() {
		if (IS_WIN) {
			winRefresh();
			const stats = winStats();
			return stats
				? { readMBps: stats.diskReadMBps, writeMBps: stats.diskWriteMBps, disks: stats.disks, source: "perfmon" }
				: null;
		}
		if (HAS_PROC) {
			const counters = readProcDisk();
			counters.ts = Date.now();
			return rate(counters);
		}
		if (!inFlight) {
			inFlight = true;
			readMacDisk((counters) => {
				inFlight = false;
				if (counters) {
					counters.ts = Date.now();
					rate(counters);
				}
			});
		}
		return latest;
	};
}

/* -------------------------------- Net ---------------------------------- */

// Physical NICs only: utun/wg/docker/veth would double count traffic that
// already passed through the real uplink (zima runs WireGuard + mihomo).
const LINUX_IFACE_KEEP = /^(?:eth\d|en\w+|wlan\d|ath\d|usb\d|wwan\d)/;

function readProcNet() {
	let down = 0;
	let up = 0;
	let ifaces = 0;
	for (const line of readText("/proc/net/dev").split("\n")) {
		const [name, rest] = line.split(":");
		if (!rest) continue;
		const iface = name.trim();
		if (!LINUX_IFACE_KEEP.test(iface)) continue;
		const fields = rest.trim().split(/\s+/);
		down += Number(fields[0]) || 0;   // rx bytes
		up += Number(fields[8]) || 0;     // tx bytes
		ifaces += 1;
	}
	return { down, up, ifaces };
}

function readMacNet(callback) {
	execFile("netstat", ["-ibn"], { timeout: 1500 }, (error, stdout) => {
		if (error || !stdout) return callback(null);
		let down = 0;
		let up = 0;
		let ifaces = 0;
		for (const line of String(stdout).split("\n")) {
			// Columns are whitespace-aligned and the Address cell is empty on some
			// rows, so anchor on the <Link#N> token and read the six numbers after it.
			const parts = line.trim().split(/\s+/);
			const anchor = parts.findIndex((part) => /^<Link#\d+>$/.test(part));
			if (anchor < 0) continue;
			const iface = parts[0];
			// Physical interfaces only: utun/awdl/bridge/anpi would double count
			// traffic that already passed through en0.
			if (!/^(?:en\d+|pdp_ip\d+|wlan\d+)/.test(iface)) continue;
			const numbers = parts.slice(anchor + 1).filter((part) => /^\d+$/.test(part));
			if (numbers.length < 6) continue;
			down += Number(numbers[2]);   // Ibytes
			up += Number(numbers[5]);     // Obytes
			ifaces += 1;
		}
		if (ifaces === 0) return callback(null);
		callback({ down, up, ifaces });
	});
}

function netSampler(enabled) {
	if (!enabled) return () => null;
	let last = null;
	let latest = null;
	let inFlight = false;
	const rate = (counters) => {
		if (!last) {
			last = counters;
			return null;
		}
		const seconds = (counters.ts - last.ts) / 1000;
		if (seconds < 0.2) return latest;
		const perSecond = (before, after) => {
			const delta = after - before;
			return delta > 0 ? delta / seconds / 1048576 : 0;
		};
		latest = {
			downMBps: Math.round(perSecond(last.down, counters.down) * 10) / 10,
			upMBps: Math.round(perSecond(last.up, counters.up) * 10) / 10,
			ifaces: counters.ifaces,
			source: HAS_PROC ? "proc-net" : "netstat"
		};
		last = counters;
		return latest;
	};
	return function sample() {
		if (IS_WIN) {
			winRefresh();
			const stats = winStats();
			return stats
				? { downMBps: stats.downMBps, upMBps: stats.upMBps, ifaces: stats.ifaces, source: "perfmon" }
				: null;
		}
		if (HAS_PROC) {
			const counters = readProcNet();
			counters.ts = Date.now();
			return rate(counters);
		}
		if (!inFlight) {
			inFlight = true;
			readMacNet((counters) => {
				inFlight = false;
				if (counters) {
					counters.ts = Date.now();
					rate(counters);
				}
			});
		}
		return latest;
	};
}

/* ------------------------------- GPU ---------------------------------- */

/** nvidia-smi is the richest zero-install GPU counter (util + VRAM + temp). */
const GPU_REFRESH_MS = 2000;
let gpuLatest = null;
let gpuInFlight = false;
let gpuLastAt = 0;

function parseGpuRows(stdout) {
	const rows = String(stdout).trim().split(/\r?\n/).filter((line) => line.trim() !== "");
	if (rows.length === 0) return null;
	const gpus = [];
	for (const row of rows) {
		const cells = row.split(",").map((cell) => cell.trim());
		if (cells.length < 4) continue;
		const util = Number(cells[1]);
		const used = Number(cells[2]);
		const total = Number(cells[3]);
		const temp = Number(cells[4]);
		gpus.push({
			name: cells[0] || "GPU",
			util: Number.isFinite(util) ? clampPercent(util) : null,
			memUsedMB: Number.isFinite(used) ? Math.round(used) : null,
			memTotalMB: Number.isFinite(total) ? Math.round(total) : null,
			memPct: Number.isFinite(used) && Number.isFinite(total) && total > 0 ? clampPercent((used / total) * 100) : null,
			tempC: Number.isFinite(temp) && temp > 0 ? temp : null
		});
	}
	if (gpus.length === 0) return null;
	const primary = gpus.reduce((best, item) => ((item.memTotalMB || 0) > (best.memTotalMB || 0) ? item : best), gpus[0]);
	return { primary, gpus, source: "nvidia-smi", approx: false };
}

function sampleNvidia() {
	const now = Date.now();
	if (!gpuInFlight && now - gpuLastAt >= GPU_REFRESH_MS) {
		gpuInFlight = true;
		gpuLastAt = now;
		execFile(
			"nvidia-smi",
			["--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu", "--format=csv,noheader,nounits"],
			{ timeout: 4000, windowsHide: true, maxBuffer: 64 * 1024 },
			(error, stdout) => {
				gpuInFlight = false;
				if (error || !stdout) return;
				const parsed = parseGpuRows(stdout);
				if (parsed) gpuLatest = parsed;
			}
		);
	}
	return gpuLatest;
}

/* macOS GPU: IOAccelerator's PerformanceStatistics via `ioreg` needs no root
 * and covers Apple Silicon (AGXAccelerator) as well as Intel/AMD Macs.
 *  - "Device Utilization %" is the overall GPU busy percentage
 *    ("Renderer Utilization %" is the fallback when the device key is absent);
 *  - "In use system memory" / "Alloc system memory" are the GPU's current
 *    allocation and its allocatable ceiling (unified memory on Apple Silicon).
 * The query takes ~40 ms, so it runs asynchronously and refreshes every 2 s. */
const MAC_GPU_REFRESH_MS = 2000;
let macGpuLatest = null;
let macGpuInFlight = false;
let macGpuLastAt = 0;

export function parseMacGpu(text) {
	const source = String(text || "");
	const dictionaries = [...source.matchAll(/"PerformanceStatistics" = \{([^}]*)\}/g)];
	if (dictionaries.length === 0) return null;
	const modelMatch = /^\s*"model" = "([^"]+)"/m.exec(source);
	const model = modelMatch ? modelMatch[1] : cpuModel() || "GPU";
	const name = /GPU/i.test(model) ? model : `${model} GPU`;
	const gpus = [];
	for (const [, stats] of dictionaries) {
		const field = (key) => {
			const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			const match = new RegExp(`"${escaped}"=([0-9.]+)`).exec(stats);
			if (!match) return null;
			const value = Number(match[1]);
			return Number.isFinite(value) ? value : null;
		};
		const renderer = field("Renderer Utilization %");
		const tiler = field("Tiler Utilization %");
		const utilRaw = field("Device Utilization %") ?? renderer;
		const usedBytes = field("In use system memory");
		const totalBytes = field("Alloc system memory");
		if (utilRaw === null && usedBytes === null) continue;
		const memUsedMB = usedBytes !== null && usedBytes >= 0 ? Math.round(usedBytes / 1048576) : null;
		const memTotalMB = totalBytes !== null && totalBytes > 0 ? Math.round(totalBytes / 1048576) : null;
		gpus.push({
			name,
			util: utilRaw !== null ? clampPercent(utilRaw) : null,
			rendererUtil: renderer !== null ? clampPercent(renderer) : null,
			tilerUtil: tiler !== null ? clampPercent(tiler) : null,
			memUsedMB,
			memTotalMB,
			memPct: memUsedMB !== null && memTotalMB !== null && memTotalMB > 0 ? clampPercent((memUsedMB / memTotalMB) * 100) : null,
			tempC: null
		});
	}
	if (gpus.length === 0) return null;
	const primary = gpus.reduce((best, item) => ((item.memTotalMB || 0) > (best.memTotalMB || 0) ? item : best), gpus[0]);
	return { primary, gpus, source: "ioreg", approx: false };
}

function sampleMacGpu() {
	const now = Date.now();
	if (!macGpuInFlight && now - macGpuLastAt >= MAC_GPU_REFRESH_MS) {
		macGpuInFlight = true;
		macGpuLastAt = now;
		execFile(
			"ioreg",
			["-l", "-w0", "-r", "-d", "1", "-c", "IOAccelerator"],
			{ timeout: 1500, maxBuffer: 256 * 1024 },
			(error, stdout) => {
				macGpuInFlight = false;
				if (error || !stdout) return;
				const parsed = parseMacGpu(stdout);
				if (parsed) macGpuLatest = parsed;
			}
		);
	}
	return macGpuLatest;
}

/* sysfs fallback: amdgpu reports a real busy percent; i915 has no
 * utilization counter, so its render-clock ratio is surfaced as an
 * approximation (`approx: true`) and the UI marks it with ≈. Discovery
 * runs once, lazily, on the first sample that needs it. */

function filePresent(path) {
	return readFileSyncSafe(path) !== null;
}

function drmCards() {
	const out = [];
	for (const name of readdir("/sys/class/drm")) {
		if (!/^card\d+$/.test(name)) continue;
		const root = `/sys/class/drm/${name}`;
		const device = `${root}/device`;
		const uevent = readText(`${device}/uevent`);
		const driver = /\bDRIVER=(\S+)/.exec(uevent);
		const slot = /\bPCI_SLOT_NAME=(\S+)/.exec(uevent);
		out.push({ name: `${name}${driver ? ` [${driver[1]}]` : ""}${slot ? ` ${slot[1]}` : ""}`, root, device });
	}
	return out;
}

function gpuHwmonTemp(device) {
	for (const hwmon of readdir(`${device}/hwmon`)) {
		const value = readNumber(`${device}/hwmon/${hwmon}/temp1_input`);
		if (value !== null) return Math.round(value / 10) / 100;
	}
	return null;
}

function discoverSysfsGpu() {
	const cards = drmCards();
	const amd = cards.find((card) => filePresent(`${card.device}/gpu_busy_percent`));
	if (amd) {
		return () => {
			const busy = readNumber(`${amd.device}/gpu_busy_percent`);
			if (busy === null) return null;
			const primary = {
				name: amd.name,
				util: clampPercent(busy),
				memUsedMB: null,
				memTotalMB: null,
				memPct: null,
				tempC: gpuHwmonTemp(amd.device)
			};
			return { primary, gpus: [primary], source: "amdgpu", approx: false };
		};
	}
	const intel = cards.find((card) => filePresent(`${card.root}/gt_cur_freq_mhz`) || filePresent(`${card.device}/gt_cur_freq_mhz`));
	if (intel) {
		const root = filePresent(`${intel.root}/gt_cur_freq_mhz`) ? intel.root : intel.device;
		return () => {
			const cur = readNumber(`${root}/gt_cur_freq_mhz`);
			const max = readNumber(`${root}/gt_max_freq_mhz`);
			const min = readNumber(`${root}/gt_min_freq_mhz`);
			const gem = sampleIntelGem();
			const primary = {
				name: intel.name,
				util: cur !== null && max !== null && min !== null && max > min ? clampPercent(((cur - min) / (max - min)) * 100) : null,
				curMHz: cur,
				maxMHz: max,
				memUsedMB: gem ? gem.usedMB : null,
				memTotalMB: gem ? gem.totalMB : null,
				memPct: gem && gem.totalMB > 0 ? clampPercent((gem.usedMB / gem.totalMB) * 100) : null,
				tempC: gpuHwmonTemp(intel.device)
			};
			return { primary, gpus: [primary], source: gem ? "intel-gem" : "intel-clock", approx: true };
		};
	}
	return () => null;
}

/* Intel iGPU has no dedicated VRAM: the closest real counter is the i915
 * GEM accounting in debugfs (system/stolen region totals + shrinkable and
 * per-client bytes). debugfs is root-only on most distros, so read it
 * directly when possible and otherwise poll it through `sudo -n` with a
 * fixed constant command (no interpolation). Failure is silent: the VRAM
 * row just shows `--`. */

const INTEL_GEM_REFRESH_MS = 2000;
const INTEL_GEM_BACKOFF_MS = 30000;
const INTEL_GEM_COMMAND = "cat /sys/kernel/debug/dri/*/i915_gem_objects 2>/dev/null";
let intelGemCache = null;
let intelGemInFlight = false;
let intelGemLastAt = 0;
let intelGemFails = 0;

function parseIntelGem(text) {
	if (!text || !text.includes("total:")) return null;
	let usedBytes = 0;
	let matched = false;
	const shrink = /(\d+) shrinkable[^\n]*objects, (\d+) bytes/.exec(text);
	if (shrink) {
		usedBytes += Number(shrink[2]);
		matched = true;
	}
	// Pre-6.x kernels spelled out per-client usage lines.
	for (const perClient of text.matchAll(/total:\s*(\d+)\s*\(all\)/g)) {
		usedBytes += Number(perClient[1]);
		matched = true;
	}
	const system = /^system: total:0x([0-9a-f]+) bytes/m.exec(text);
	const stolen = /^stolen-system: total:0x([0-9a-f]+) bytes/m.exec(text);
	if (!system || !stolen) return null;
	const systemMB = Math.round(Number(`0x${system[1]}`) / 1048576);
	const stolenMB = Math.round(Number(`0x${stolen[1]}`) / 1048576);
	if (!Number.isFinite(systemMB) || !Number.isFinite(stolenMB) || systemMB <= 0) return null;
	return { usedMB: matched ? Math.round(usedBytes / 1048576) : 0, totalMB: systemMB + stolenMB, stolenMB };
}

function readIntelGemDirect() {
	for (const dri of readdir("/sys/kernel/debug/dri")) {
		if (!/^\d+$/.test(dri)) continue;
		const text = readText(`/sys/kernel/debug/dri/${dri}/i915_gem_objects`);
		if (text) return text;
	}
	return null;
}

function sampleIntelGem() {
	const direct = readIntelGemDirect();
	if (direct) {
		const parsed = parseIntelGem(direct);
		if (parsed) {
			intelGemCache = parsed;
			return parsed;
		}
	}
	const now = Date.now();
	const period = intelGemFails >= 3 ? INTEL_GEM_BACKOFF_MS : INTEL_GEM_REFRESH_MS;
	if (!intelGemInFlight && now - intelGemLastAt >= period) {
		intelGemInFlight = true;
		intelGemLastAt = now;
		// The command string is a fixed constant; sudo only ever sees these bytes.
		execFile("sudo", ["-n", "sh", "-c", INTEL_GEM_COMMAND], { timeout: 1500, maxBuffer: 64 * 1024 }, (error, stdout) => {
			intelGemInFlight = false;
			if (error || !stdout) {
				intelGemFails += 1;
				return;
			}
			intelGemFails = 0;
			const parsed = parseIntelGem(String(stdout));
			if (parsed) intelGemCache = parsed;
		});
	}
	return intelGemCache;
}

let sysfsProbe;
function sampleSysfs() {
	if (sysfsProbe === void 0) sysfsProbe = discoverSysfsGpu();
	return sysfsProbe();
}

/** macOS uses ioreg; elsewhere nvidia-smi first, sysfs cards as the fallback. */
function sampleGpu(gpuMode) {
	if (gpuMode === "off") return null;
	if (process.platform === "darwin") return sampleMacGpu();
	return sampleNvidia() || sampleSysfs();
}

/* ------------------------------- Plugin -------------------------------- */

export function apply(ctx, config) {
	const options = normalizeConfig(config);
	const nextCpu = cpuSampler();
	const nextDisk = diskSampler(options.disk !== "off");
	const nextNet = netSampler(options.net !== "off");
	let snapshot = build();

	function build() {
		return {
			ts: Date.now(),
			host: hostname(),
			uptime: uptimeSeconds(),
			cpu: nextCpu(),
			mem: sampleMemory(),
			disk: nextDisk(),
			net: nextNet(),
			gpu: sampleGpu(options.gpu),
			intervalMs: options.intervalMs
		};
	}

	function publish() {
		snapshot = build();
	}

	ctx.effect(() => {
		publish();
		// DSH 0.4.0-rc.1 exposes the timer service as "std:timer" (mixins ctx.interval);
		// earlier releases expose it as "timer". Read it from the store so the same
		// bundle activates on both.
		const timer = ctx.get("std:timer") ?? ctx.get("timer");
		if (!timer) throw new Error("system-monitor: no timer service (std:timer / timer)");
		const stop = timer.interval(publish, options.intervalMs);
		return () => stop();
	}, "system-monitor: sampler");

	const sendJson = (res, status, payload) => {
		res.statusCode = status;
		res.setHeader("content-type", "application/json; charset=utf-8");
		res.setHeader("cache-control", "no-store");
		res.end(JSON.stringify(payload));
	};

	ctx.effect(() => ctx.webServer.register({
		kind: "exact",
		path: STATS_PATH,
		// The webServer owns browser admission: default policy is 'required'
		// (Host/Origin + credential verifier); the old ctx.connection
		// .requestRejection API no longer exists in this DSH version.
		auth: "required",
		handler: (req, res) => {
			if (req.method !== "GET") {
				res.statusCode = 405;
				res.setHeader("allow", "GET");
				res.end();
				return;
			}
			sendJson(res, 200, snapshot);
		}
	}), "system-monitor: GET /system-monitor/stats");
}

/** Row config from the patch layer: `{ intervalMs?: number; disk?: 'auto' | 'off'; net?: 'auto' | 'off'; gpu?: 'auto' | 'off' }`. */
function normalizeConfig(raw) {
	const source = raw && typeof raw === "object" ? raw : {};
	const intervalMs = Number.isFinite(source.intervalMs) ? Math.max(250, Math.min(60000, Math.round(source.intervalMs))) : 1000;
	const disk = source.disk === "off" || source.disk === "auto" ? source.disk : "auto";
	const net = source.net === "off" || source.net === "auto" ? source.net : "auto";
	const gpu = source.gpu === "off" || source.gpu === "auto" ? source.gpu : "auto";
	return { intervalMs, disk, net, gpu };
}
