import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { outstandingWork } from "../runtime/outstanding-work.ts";

const execAsync = promisify(execFile);
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const SESSION = new RegExp(`^session:${UUID}$`, "i");
const BLOCK = new RegExp(`^block:${UUID}$`, "i");
const WINDOW = new RegExp(`^window:${UUID}$`, "i");
const OPTIONS = { encoding: "utf8" as const, timeout: 15_000, maxBuffer: 16 * 1024 * 1024 };

export interface RexTarget {
	sessionId: string;
	blockId: string;
}

/** Captured at creation, never reconstructed from a focused block or a later caller. */
export interface RexChildTarget extends RexTarget {
	parentBlockId: string;
}

export function rexChildTarget(parent: RexTarget, blockId: string): RexChildTarget {
	if (!SESSION.test(parent.sessionId) || !BLOCK.test(parent.blockId) || !BLOCK.test(blockId) || blockId === parent.blockId) {
		throw new Error("Invalid Rex child ownership");
	}
	return { sessionId: parent.sessionId, blockId, parentBlockId: parent.blockId };
}

export function rexCaller(env: NodeJS.ProcessEnv = process.env): { sessionId?: string; blockId: string } | null {
	if (!BLOCK.test(env.REX_BLOCK ?? "")) return null;
	if (env.REX_SESSION !== undefined && !SESSION.test(env.REX_SESSION)) return null;
	if (["HERDR_ENV", "HERDR_PANE_ID", "HERDR_TAB_ID"].some((key) => env[key] !== undefined)) return null;
	return { ...(env.REX_SESSION ? { sessionId: env.REX_SESSION } : {}), blockId: env.REX_BLOCK! };
}

function scopedArgs(target: RexTarget, args: string[]): string[] {
	if (!SESSION.test(target.sessionId) || !BLOCK.test(target.blockId)) throw new Error("Invalid Rex session/block identity");
	return ["--autostart=false", ...args, "-s", target.sessionId];
}

function inspectBlock(
	blockId: string,
	sessionId?: string,
): { sessionId: string; block: { block_id: string; window_id: string; label?: string } } {
	if (!BLOCK.test(blockId) || (sessionId !== undefined && !SESSION.test(sessionId))) {
		throw new Error("Invalid Rex session/block identity");
	}
	const args = ["--autostart=false", "block", "inspect", blockId, "--json", ...(sessionId ? ["-s", sessionId] : [])];
	const value = JSON.parse(execFileSync("rex", args, OPTIONS));
	if (!SESSION.test(value?.session_id ?? "") || (sessionId && value.session_id !== sessionId) ||
		value?.block?.block_id !== blockId || !WINDOW.test(value?.block?.window_id ?? "")) {
		throw new Error("Rex did not return the requested block in its owning session");
	}
	return { sessionId: value.session_id, block: value.block };
}

export function inspectRexBlock(target: RexTarget): { block_id: string; window_id: string; label?: string } {
	return inspectBlock(target.blockId, target.sessionId).block;
}

export function requireRexCaller(): RexTarget {
	const caller = rexCaller();
	if (!caller) throw new Error("Rex requires an unambiguous REX_BLOCK; no backend fallback is allowed");
	const { sessionId } = inspectBlock(caller.blockId, caller.sessionId);
	return { sessionId, blockId: caller.blockId };
}

export function isRexRuntimeAvailable(hasCommand: (command: string) => boolean): boolean {
	if (!rexCaller() || !hasCommand("rex")) return false;
	try { requireRexCaller(); return true; } catch { return false; }
}

function childTarget(surface: string, owned?: RexChildTarget): RexTarget {
	let target: RexTarget;
	if (owned) {
		// Saved ownership allows cleanup after the parent has gone. Validate the child, not the parent.
		rexChildTarget({ sessionId: owned.sessionId, blockId: owned.parentBlockId }, owned.blockId);
		if (surface !== owned.blockId) throw new Error("Rex child surface does not match saved ownership");
		target = owned;
	} else {
		const caller = requireRexCaller();
		if (surface === caller.blockId) throw new Error("Refusing to control the Rex caller's own block as a child");
		target = { sessionId: caller.sessionId, blockId: surface };
	}
	inspectRexBlock(target);
	return target;
}

/** Tiled block rects in one window, from a session-scoped lookup that must return that exact window. */
function windowBlockRects(target: RexTarget, windowId: string): Map<string, number[]> {
	const value = JSON.parse(execFileSync("rex", scopedArgs(target, ["window", "inspect", windowId, "--json"]), OPTIONS));
	if (value?.session_id !== target.sessionId || value?.window_id !== windowId) {
		throw new Error("Rex did not return the requested window in its owning session");
	}
	const rects = new Map<string, number[]>();
	const walk = (node: any): void => {
		if (BLOCK.test(node?.block_id ?? "") && Array.isArray(node.rect) && node.rect.length === 4) rects.set(node.block_id, node.rect);
		if (node?.split) { walk(node.split.before); walk(node.split.after); }
	};
	for (const layer of value.layers ?? []) if (layer?.kind === "tiled") walk(layer.layout);
	return rects;
}

/**
 * Tallest live child this caller launched, right of the caller in its window. Ownership comes only from
 * the running registry; any failed check returns undefined so the caller gets a fresh rail, never a guess.
 */
function existingRexRail(caller: RexTarget, windowId: string): RexChildTarget | undefined {
	try {
		const owned = [...outstandingWork.running.values()].flatMap(({ rexTarget }) =>
			rexTarget && rexTarget.sessionId === caller.sessionId && rexTarget.parentBlockId === caller.blockId
				? [rexChildTarget(caller, rexTarget.blockId)] : []);
		if (owned.length === 0) return undefined;
		const rects = windowBlockRects(caller, windowId);
		const parent = rects.get(caller.blockId);
		if (!parent) return undefined;
		let best: { target: RexChildTarget; height: number } | undefined;
		for (const target of owned) {
			const rect = rects.get(target.blockId);
			if (!rect || rect[0] < parent[0] + parent[2] - 1e-6) continue;
			if (!best || rect[3] > best.height) best = { target, height: rect[3] };
		}
		return best?.target;
	} catch {
		return undefined;
	}
}

/**
 * Start the existing capsule runner directly. No shell input, startup delay, or focus transaction.
 * Children share one right rail of one third of the caller's width: join a live rail, or open it.
 */
export function createRexCommandSurface(name: string, argv: string[], cwd: string): string {
	const caller = requireRexCaller();
	const rail = existingRexRail(caller, inspectRexBlock(caller).window_id);
	return rail
		? splitRexCommandSurface(name, argv, cwd, rail, "down", caller, 50)
		: splitRexCommandSurface(name, argv, cwd, caller, "right", caller, 33);
}

function splitRexCommandSurface(
	name: string,
	argv: string[],
	cwd: string,
	anchor: RexTarget,
	direction: "left" | "right" | "up" | "down",
	caller: RexTarget,
	ratio?: number,
): string {
	if (argv.length === 0) throw new Error("Rex child launch requires an explicit command");
	const splitDirection = direction === "up" ? "above" : direction === "down" ? "below" : direction;
	const args = scopedArgs(anchor, ["split", "-b", anchor.blockId, "--split", splitDirection,
		"--focus=false", "--keep-open", "--shell=none", "--label", name, "-c", cwd, "--json"]);
	if (ratio !== undefined) args.push("--ratio", String(ratio));
	const result = JSON.parse(execFileSync("rex", [...args, "--", ...argv], OPTIONS));
	const surface = result?.block_ids?.[0];
	if (!Array.isArray(result?.block_ids) || result.block_ids.length !== 1 || !BLOCK.test(surface ?? "") ||
		surface === anchor.blockId || surface === caller.blockId || result?.anchor_id !== anchor.blockId ||
		(result.session_id !== undefined && result.session_id !== caller.sessionId)) {
		// Never guess a target or retry a creation with an ambiguous result.
		throw new Error("Rex split returned an invalid child/anchor identity; inspect Rex before retrying");
	}
	return surface;
}

export type RexBatchRail = (name: string, argv: string[], cwd: string, caller: RexTarget) => string;

export function createRexBatchRail(count: number): RexBatchRail {
	const parent = requireRexCaller();
	const windowId = inspectRexBlock(parent).window_id;
	const children = new Set<string>();
	const rail = existingRexRail(parent, windowId);
	let tail: RexTarget = rail ?? parent;
	return (name, argv, cwd, caller) => {
		if (children.size >= count) throw new Error("Rex batch has no remaining slots");
		if (caller.sessionId !== parent.sessionId || caller.blockId !== parent.blockId) {
			throw new Error("Rex batch caller changed; refusing to place child");
		}
		if (inspectRexBlock(parent).window_id !== windowId ||
			(tail !== parent && inspectRexBlock(tail).window_id !== windowId)) {
			throw new Error("Rex batch anchor moved out of its original window");
		}
		const first = children.size === 0 && !rail;
		// Tail holds all unallocated height. Keep one slot in it and give the rest to the new tail.
		const slots = count - children.size + 1;
		const surface = splitRexCommandSurface(name, argv, cwd, tail,
			first ? "right" : "down", parent, first ? 33 : Math.round(100 * (slots - 1) / slots));
		if (children.has(surface)) throw new Error("Rex split reused a batch child ID; inspect Rex before retrying");
		children.add(surface);
		tail = rexChildTarget(parent, surface);
		return surface;
	};
}

export function sendRexCommand(surface: string, command: string, owned?: RexChildTarget): void {
	const target = childTarget(surface, owned);
	if (command) execFileSync("rex", [...scopedArgs(target, ["send", "-b", surface]), "--", command], OPTIONS);
	execFileSync("rex", scopedArgs(target, ["send-key", "-b", surface, "enter"]), OPTIONS);
}

export function readRexScreen(surface: string, owned?: RexChildTarget): string {
	const target = childTarget(surface, owned);
	return execFileSync("rex", scopedArgs(target, ["capture", "-b", surface, "--trim", "--unwrap"]), OPTIONS);
}

export async function readRexScreenAsync(surface: string, owned?: RexChildTarget): Promise<string> {
	const target = childTarget(surface, owned);
	const { stdout } = await execAsync("rex", scopedArgs(target, ["capture", "-b", surface, "--trim", "--unwrap"]), OPTIONS);
	return stdout;
}

export function closeRexSurface(surface: string, owned?: RexChildTarget): void {
	const target = childTarget(surface, owned);
	execFileSync("rex", scopedArgs(target, ["block", "close", surface]), OPTIONS);
}

/** rex wait is event-driven and returns the terminal process exit status, including with --keep-open. */
export async function waitForRexExit(surface: string, signal: AbortSignal, owned?: RexChildTarget): Promise<number> {
	const target = childTarget(surface, owned);
	if (signal.aborted) throw new Error("Aborted while waiting for Rex child");
	const pending = execAsync("rex", scopedArgs(target, ["wait", surface, "--json"]), {
		encoding: "utf8", signal, maxBuffer: 1024 * 1024,
	});
	const closed = new Promise<void>((resolve) => pending.child.once("close", () => resolve()));
	let killTimer: ReturnType<typeof setTimeout> | undefined;
	const onAbort = () => { killTimer = setTimeout(() => pending.child.kill("SIGKILL"), 250); };
	signal.addEventListener("abort", onAbort, { once: true });
	if (signal.aborted) onAbort();
	let stdout: string;
	let code = 0;
	try {
		({ stdout } = await pending);
	} catch (error) {
		if (signal.aborted) throw new Error("Aborted while waiting for Rex child");
		const failure = error as { code?: unknown; stdout?: string; stderr?: string };
		if (typeof failure.code !== "number" || !failure.stdout?.trim()) throw error;
		stdout = failure.stdout;
		code = failure.code;
	} finally {
		// Abort settles execFile's promise before close. Wait for reaping, including a stubborn CLI.
		await closed;
		clearTimeout(killTimer);
		signal.removeEventListener("abort", onAbort);
	}
	const payload = JSON.parse(stdout.trim());
	// A terminal failure may include an `error` string alongside exit_code. API error envelopes do not.
	if (!Number.isSafeInteger(payload?.exit_code) || payload.exit_code < 0 || payload.exit_code % 256 !== code) {
		throw new Error("Rex wait did not report a valid matching terminal exit status");
	}
	return code;
}

const managedChildTitles = new Map<string, string>();
const titleBody = (title: string) => title.replace(/^(?:\[[^\]]+\]\s*)+/, "").trim();

/** Optional title tool changes only its launch-owned label, preserving manual edits and existing tags. */
export function renameRexChild(title: string): boolean {
	const caller = requireRexCaller();
	if (!process.env.PI_SUBAGENT_NAME || process.env.PI_SUBAGENT_SURFACE !== caller.blockId) return false;
	const current = inspectRexBlock(caller).label ?? "";
	const key = `${caller.sessionId}:${caller.blockId}`;
	const expected = managedChildTitles.get(key) ?? process.env.PI_SUBAGENT_INITIAL_TITLE;
	if (expected === undefined || titleBody(current) !== titleBody(expected)) return false;
	const tags = current.match(/^(?:\[[^\]]+\]\s*)+/)?.[0].trim();
	const next = tags ? `${tags} ${titleBody(title)}`.trim() : title.trim();
	execFileSync("rex", [...scopedArgs(caller, ["block", "rename"]), "--", caller.blockId, next], OPTIONS);
	managedChildTitles.set(key, next);
	return true;
}
