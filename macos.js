/**
 * macOS fallbacks for dsh-harness-system-monitor.
 *
 * The Host half was written for Linux (/proc, /sys). On Darwin those reads
 * come back empty, so this module supplies the same shapes from Node's os
 * module and the two CLI tools macOS actually has (vm_stat, sysctl):
 *  - CPU:   os.cpus() cumulative tick deltas (same math as /proc/stat).
 *  - Mem:   hw.memsize for the total; vm_stat page counts for free/inactive/
 *           speculative/purgeable + file-backed (≈ Activity Monitor).
 *  - Swap:  `sysctl -n vm.swapusage`.
 * (Disk counters live in index.js: they need ioreg deltas, not os APIs.)
 */

import { execFileSync } from "node:child_process";
import { cpus, totalmem } from "node:os";

const clampPercent = (value) => Math.max(0, Math.min(100, Math.round(value)));

export function cpuSample() {
	const cores = cpus();
	const entries = cores.map((core) => {
		const t = core.times;
		return { total: t.user + t.nice + t.sys + t.idle + t.irq, idle: t.idle };
	});
	const total = entries.reduce(
		(acc, entry) => ({ total: acc.total + entry.total, idle: acc.idle + entry.idle }),
		{ total: 0, idle: 0 },
	);
	return { total: total.total, idle: total.idle, cores: entries };
}

export function cpuModel() {
	const first = cpus()[0];
	return first ? String(first.model || "").trim() || null : null;
}

function run(cmd, args) {
	try {
		return execFileSync(cmd, args, { encoding: "utf8", timeout: 1200 });
	} catch {
		return "";
	}
}

function pages(vmText, label) {
	const match = new RegExp(`${label}:\\s+(\\d+)\\.`).exec(vmText);
	return match ? Number(match[1]) : 0;
}

export function memorySample() {
	const vm = run("vm_stat", []);
	if (!vm) return null;
	const pageSize = Number(/page size of (\d+) bytes/.exec(vm)?.[1] ?? 16384);
	const totalBytes = totalmem();
	const free = pages(vm, "Pages free");
	const inactive = pages(vm, "Pages inactive");
	const speculative = pages(vm, "Pages speculative");
	const purgeable = pages(vm, "Pages purgeable");
	const fileBacked = pages(vm, "File-backed pages");
	const availableBytes = (free + inactive + speculative + purgeable) * pageSize;
	const total = totalBytes / 1048576;
	const avail = Math.min(total, availableBytes / 1048576);
	const used = Math.max(0, total - avail);

	let swapTotal = 0;
	let swapUsed = 0;
	const swap = run("sysctl", ["-n", "vm.swapusage"]);
	const swapTotalMatch = /total = ([\d.]+)M/.exec(swap);
	const swapUsedMatch = /used = ([\d.]+)M/.exec(swap);
	if (swapTotalMatch) swapTotal = Number(swapTotalMatch[1]);
	if (swapUsedMatch) swapUsed = Number(swapUsedMatch[1]);

	return {
		totalMB: Math.round(total),
		usedMB: Math.round(used),
		availMB: Math.round(avail),
		pct: clampPercent((used / total) * 100),
		cacheMB: Math.round((purgeable + fileBacked) * (pageSize / 1048576)),
		swapTotalMB: Math.round(swapTotal),
		swapUsedMB: Math.round(swapUsed),
	};
}
