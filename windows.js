/**
 * Windows fallbacks for dsh-harness-system-monitor.
 *
 * Windows has no /proc, no ioreg and no vm_stat, so:
 *  - Memory: os.totalmem()/os.freemem() (freemem is "available" on Windows).
 *  - Disk / Net: one PowerShell CIM query per tick reads the already-rate
 *    formatted perf counters (Win32_PerfFormattedData_*), so no delta math.
 *    PowerShell startup costs ~0.3–0.5 s, hence the async refresh: the tick
 *    always returns the previous reading instead of blocking the host.
 *  - CPU: os.cpus() deltas (same code path as macOS, in index.js).
 *  - Temperature / GPU: no unprivileged counters → null.
 */

import { execFile } from "node:child_process";
import { freemem, totalmem } from "node:os";

const clampPercent = (value) => Math.max(0, Math.min(100, Math.round(value)));

const SCRIPT = [
	"$d=Get-CimInstance Win32_PerfFormattedData_PerfDisk_PhysicalDisk | Where-Object {$_.Name -eq '_Total'}",
	"$n=Get-CimInstance Win32_PerfFormattedData_Tcpip_NetworkInterface",
	"$r=($n|Measure-Object BytesReceivedPersec -Sum).Sum",
	"$s=($n|Measure-Object BytesSentPersec -Sum).Sum",
	"'{0}|{1}|{2}|{3}|{4}' -f $d.DiskReadBytesPersec,$d.DiskWriteBytesPersec,$r,$s,($n|Measure-Object).Count",
].join("; ");

let latest = null;
let inFlight = false;

/** Kick one async PowerShell sample; cheap to call on every tick. */
export function refresh() {
	if (inFlight) return;
	inFlight = true;
	execFile(
		"powershell.exe",
		["-NoProfile", "-NonInteractive", "-Command", SCRIPT],
		{ timeout: 5000, windowsHide: true, maxBuffer: 64 * 1024 },
		(error, stdout) => {
			inFlight = false;
			if (error || !stdout) return;
			const parts = String(stdout).trim().split("|").map((part) => Number(part.trim()));
			if (parts.length < 4 || parts.slice(0, 4).some((value) => !Number.isFinite(value))) return;
			latest = {
				diskReadMBps: Math.round((parts[0] / 1048576) * 10) / 10,
				diskWriteMBps: Math.round((parts[1] / 1048576) * 10) / 10,
				downMBps: Math.round((parts[2] / 1048576) * 10) / 10,
				upMBps: Math.round((parts[3] / 1048576) * 10) / 10,
				ifaces: Number.isFinite(parts[4]) ? parts[4] : 0,
				disks: 1,
			};
		},
	);
}

/** Last successful sample (null until the first query returns). */
export function stats() {
	return latest;
}

export function memorySample() {
	const total = totalmem() / 1048576;
	const avail = Math.min(total, freemem() / 1048576);
	const used = Math.max(0, total - avail);
	return {
		totalMB: Math.round(total),
		usedMB: Math.round(used),
		availMB: Math.round(avail),
		pct: clampPercent((used / total) * 100),
		cacheMB: 0,
		swapTotalMB: 0,
		swapUsedMB: 0,
	};
}
