import { assert, describe, it, writeExecutable, writeFileSync } from "../support/index.ts";
import { getMuxBackend, requireMuxBackend } from "../../src/mux/core.ts";
import { closeSurface, closeSurfaceAsync, readScreen, readScreenAsync, sendCommand, sendShellCommand } from "../../src/mux/io.ts";
import { createSurface, createSurfaceSplit, renameCurrentTab, renameWorkspace } from "../../src/mux/surfaces.ts";
import { createRexBatchRail, createRexCommandSurface, waitForRexExit, rexChildTarget } from "../../src/mux/rex.ts";
import { pollForExit } from "../../src/mux/poll.ts";
import { readFileSync, existsSync } from "node:fs";
import { REX_CHILD, REX_PARENT, REX_SESSION, useFakeRex } from "../support/rex.ts";
import { outstandingWork } from "../../src/runtime/outstanding-work.ts";
import type { RunningSubagent } from "../../src/types.ts";

const mutations = (calls: string[][]) => calls.filter((args) => !args.includes("inspect") && !args.includes("capture") && !args.includes("wait"));
const splitPlacement = (calls: string[][]) => mutations(calls).map((args) => ["-b", "--split", "--ratio"].map((flag) => args[args.indexOf(flag) + 1]));
const RAIL_TOP = "block:88888888-8888-4888-8888-888888888888";
const RAIL_BOTTOM = "block:99999999-9999-4999-8999-999999999999";

/** Tiled layout with the caller on the left two thirds and the given blocks as [id, rect]. */
function tiledLayers(...blocks: [string, number[]][]) {
	const nodes = [[REX_PARENT, [0, 0, 0.67, 1]] as [string, number[]], ...blocks];
	const layout = nodes.reduceRight<unknown>((after, [block_id, rect]) =>
		after ? { split: { before: { block_id, rect }, after } } : { block_id, rect }, undefined);
	return [{ kind: "tiled", layout }];
}

function withRunningRexChildren(blocks: string[], run: () => void, parentBlockId = REX_PARENT): void {
	blocks.forEach((blockId, index) => outstandingWork.running.set(`rail-${index}`,
		{ id: `rail-${index}`, rexTarget: { sessionId: REX_SESSION, blockId, parentBlockId } } as unknown as RunningSubagent));
	try { run(); } finally { blocks.forEach((_, index) => outstandingWork.running.delete(`rail-${index}`)); }
}

async function waitForPid(dir: string): Promise<void> {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (existsSync(`${dir}/wait.pid`)) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error("Fake Rex waiter did not start");
}

function assertWaiterReaped(dir: string): void {
	const pid = Number(readFileSync(`${dir}/wait.pid`, "utf8"));
	assert.throws(() => process.kill(pid, 0), (error: NodeJS.ErrnoException) => error.code === "ESRCH");
}

describe("native Rex backend", () => {
	it("selects Rex with REX_BLOCK alone or with matching REX_SESSION even when Herdr is executable", () => {
		const f = useFakeRex();
		writeExecutable(f.dir, "herdr", "#!/bin/sh\necho 'must not probe Herdr' >&2\nexit 99\n");
		assert.equal(process.env.REX_SESSION, undefined);
		assert.equal(getMuxBackend(), "rex");
		process.env.REX_SESSION = REX_SESSION;
		assert.equal(getMuxBackend(), "rex");
		process.env.PI_SUBAGENT_MUX = "rex";
		assert.equal(getMuxBackend(), "rex");
	});

	it("fails closed for mixed, incomplete, invalid, forced-conflicting and absent contexts", () => {
		for (const changes of [
			{ HERDR_ENV: "1" }, { HERDR_PANE_ID: "w1:p1" }, { HERDR_TAB_ID: "w1:t1" },
			{ REX_BLOCK: undefined }, { REX_SESSION: REX_SESSION, REX_BLOCK: undefined }, { REX_BLOCK: "focused" },
			{ REX_SESSION: "work" }, { REX_SESSION: "session:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
			{ PI_SUBAGENT_MUX: "herdr" }, { PI_SUBAGENT_MUX: "tmux" },
			{ PI_SUBAGENT_MUX: "typo" }, { TMUX: "outer" },
			{ REX_SESSION: undefined, REX_BLOCK: undefined },
		]) {
			const f = useFakeRex();
			for (const [key, value] of Object.entries(changes)) {
				if (value === undefined) delete process.env[key]; else process.env[key] = value;
			}
			assert.equal(getMuxBackend(), null, JSON.stringify(changes));
			assert.throws(() => requireMuxBackend(), /No backend fallback/);
			assert.deepEqual(mutations(f.calls()), []);
		}
	});

	it("refuses stale, malformed, or wrong-owner caller lookup without mutation", () => {
		for (const state of [{ lookupFail: true }, { malformed: true }, { wrongBlock: true }, { wrongSession: true }]) {
			const f = useFakeRex();f.setState(state);
			assert.equal(getMuxBackend(), null);
			assert.throws(() => createRexCommandSurface("Child", ["pi"], "/project"));
			assert.deepEqual(mutations(f.calls()), []);
		}
	});

	it("creates exact argv beside explicit parent, preserving cwd and focus", () => {
		const f = useFakeRex();
		const argv = ["/path with spaces/node", "runner.mjs", "$(not shell); 'quoted'"];
		assert.equal(createRexCommandSurface("--Child label", argv, "/project with spaces"), REX_CHILD);
		const [call] = mutations(f.calls());
		assert.deepEqual(call, ["--autostart=false", "split", "-b", REX_PARENT, "--split", "right", "--focus=false",
			"--keep-open", "--shell=none", "--label", "--Child label", "-c", "/project with spaces", "--json",
			"-s", REX_SESSION, "--ratio", "33", "--", ...argv]);
	});

	it("stacks a later single launch into the tallest live rail child instead of splitting the caller again", () => {
		const f = useFakeRex();
		f.setState({ layers: tiledLayers([RAIL_TOP, [0.67, 0, 0.33, 0.25]], [RAIL_BOTTOM, [0.67, 0.25, 0.33, 0.75]]) });
		withRunningRexChildren([RAIL_TOP, RAIL_BOTTOM], () => {
			assert.equal(createRexCommandSurface("Second", ["pi"], "/project"), REX_CHILD);
		});
		assert.deepEqual(splitPlacement(f.calls()), [[RAIL_BOTTOM, "below", "50"]]);
		assert.ok(mutations(f.calls()).every((args) => args.includes("--focus=false")));
	});

	it("opens a fresh one-third rail when no live rail child can be verified", () => {
		const rail = [RAIL_TOP, [0.67, 0, 0.33, 1]] as [string, number[]];
		for (const [state, blocks, owner] of [
			[{}, [], REX_PARENT],
			[{ layers: tiledLayers(rail) }, [RAIL_TOP], "block:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"],
			[{ layers: tiledLayers() }, [RAIL_TOP], REX_PARENT],
			[{ layers: tiledLayers([RAIL_TOP, [0, 0, 0.1, 1]]) }, [RAIL_TOP], REX_PARENT],
			[{ layers: [{ kind: "floating", layout: { block_id: RAIL_TOP, rect: [0.67, 0, 0.33, 1] } }] }, [RAIL_TOP], REX_PARENT],
			[{ windowFail: true, layers: tiledLayers(rail) }, [RAIL_TOP], REX_PARENT],
			[{ layers: tiledLayers(rail) }, [REX_PARENT], REX_PARENT],
		] as [Record<string, unknown>, string[], string][]) {
			const f = useFakeRex();f.setState(state);
			withRunningRexChildren(blocks, () => {
				assert.equal(createRexCommandSurface("Child", ["pi"], "/project"), REX_CHILD);
			}, owner);
			assert.deepEqual(splitPlacement(f.calls()), [[REX_PARENT, "right", "33"]], JSON.stringify(state));
		}
	});

	it("stacks a batch under an existing live rail without shrinking the caller", () => {
		const f = useFakeRex();
		const second = "block:55555555-5555-4555-8555-555555555555";
		f.setState({ splitChildren: [REX_CHILD, second], layers: tiledLayers([RAIL_TOP, [0.67, 0, 0.33, 1]]) });
		const caller = { sessionId: REX_SESSION, blockId: REX_PARENT };
		withRunningRexChildren([RAIL_TOP], () => {
			const rail = createRexBatchRail(2);
			assert.equal(rail("First", ["pi"], "/project", caller), REX_CHILD);
			assert.equal(rail("Second", ["pi"], "/project", caller), second);
		});
		assert.deepEqual(splitPlacement(f.calls()), [[RAIL_TOP, "below", "67"], [REX_CHILD, "below", "50"]]);
	});

	it("stacks a label-ordered batch under its own anchors, with one third of the caller width", () => {
		const f = useFakeRex();
		const second = "block:55555555-5555-4555-8555-555555555555";
		const third = "block:66666666-6666-4666-8666-666666666666";
		const other = "block:77777777-7777-4777-8777-777777777777";
		f.setState({ splitChildren: [REX_CHILD, other, second, third] });
		const rail = createRexBatchRail(3);
		const concurrentRail = createRexBatchRail(2);
		const caller = { sessionId: REX_SESSION, blockId: REX_PARENT };
		assert.equal(rail("First", ["pi"], "/project", caller), REX_CHILD);
		assert.equal(concurrentRail("Other batch", ["pi"], "/project", caller), other);
		assert.equal(rail("Second", ["pi"], "/project", caller), second);
		assert.equal(rail("Third", ["pi"], "/project", caller), third);
		const splits = mutations(f.calls());
		assert.deepEqual(splits.map((args) => ["--label", "-b", "--split", "--ratio"].map((flag) => args[args.indexOf(flag) + 1])), [
			["First", REX_PARENT, "right", "33"],
			["Other batch", REX_PARENT, "right", "33"],
			["Second", REX_CHILD, "below", "67"],
			["Third", second, "below", "50"],
		]);
		assert.ok(splits.every((args) => args.includes("--focus=false")));
	});

	it("refuses to split a stale batch tail or replace it with the focused block", () => {
		const f = useFakeRex();
		const rail = createRexBatchRail(2);
		const caller = { sessionId: REX_SESSION, blockId: REX_PARENT };
		rail("First", ["pi"], "/project", caller);
		f.setState({ missingBlock: REX_CHILD });
		assert.throws(() => rail("Second", ["pi"], "/project", caller));
		assert.equal(mutations(f.calls()).length, 1);
	});

	it("never retries a failed or ambiguous creation in another backend", () => {
		for (const state of [{ splitFail: true }, { badAnchor: true }, { parentAsChild: true }]) {
			const f = useFakeRex();f.setState(state);
			assert.throws(() => createRexCommandSurface("Child", ["pi"], "/project"));
			assert.equal(mutations(f.calls()).length, 1);
		}
	});

	it("refuses shell-staged and pre-created surface paths rather than launching elsewhere", async () => {
		const f = useFakeRex();
		await assert.rejects(createSurface("Child"), /native command/);
		assert.throws(() => createSurfaceSplit("Child", "right"), /native command/);
		assert.throws(() => sendShellCommand(REX_CHILD, "pi"), /native argv/);
		assert.deepEqual(mutations(f.calls()), []);
	});

	it("scopes capture, input and close to child block and refuses parent control", async () => {
		const f = useFakeRex();
		assert.match(readScreen(REX_CHILD), /line two/);
		assert.match(await readScreenAsync(REX_CHILD), /line two/);
		sendCommand(REX_CHILD, "--text with quotes '");
		closeSurface(REX_CHILD);
		assert.throws(() => closeSurface(REX_PARENT), /caller's own block/);
		assert.throws(() => sendCommand(REX_PARENT, "oops"), /caller's own block/);
		assert.throws(() => closeSurface("--all"), /Invalid Rex/);
		for (const call of mutations(f.calls())) {
			assert.equal(call[0], "--autostart=false");
			assert.equal(call[call.indexOf("-s") + 1], REX_SESSION);
			assert.ok(call.includes(REX_CHILD));
			assert.ok(!call.includes(REX_PARENT));
		}
	});

	it("protects shared window/session names and only names an identified child block", () => {
		const f = useFakeRex();
		renameCurrentTab("Do not change manual parent title");renameWorkspace("Never rename project");
		assert.deepEqual(mutations(f.calls()), []);
		process.env.PI_SUBAGENT_NAME = "test-child";
		process.env.PI_SUBAGENT_SURFACE = REX_PARENT;
		process.env.PI_SUBAGENT_INITIAL_TITLE = "[worker] Initial task";
		f.setState({ label: "[s] [worker] Initial task" });
		renameCurrentTab("Child task");
		assert.deepEqual(mutations(f.calls()), [["--autostart=false", "block", "rename", "-s", REX_SESSION,
			"--", REX_PARENT, "[s] [worker] Child task"]]);
		f.setState({ label: "[o] [worker] Child task" });
		renameCurrentTab("Next task");
		assert.equal(mutations(f.calls()).at(-1)?.at(-1), "[o] [worker] Next task");
		f.setState({ label: "[o] My manual title" });
		renameCurrentTab("Overwrite manual title");
		assert.equal(mutations(f.calls()).length, 2);
	});

	it("uses native exit status and preserves completion sidecar semantics", async () => {
		const f = useFakeRex();
		for (const exitCode of [0, 42]) {
			f.setState({ exitCode });
			assert.equal(await waitForRexExit(REX_CHILD, new AbortController().signal), exitCode);
		}
		f.setState({});
		const sessionFile = `${f.dir}/session.jsonl`;
		writeFileSync(`${sessionFile}.exit`, JSON.stringify({ type: "ping", name: "worker", message: "Need decision" }));
		const result = await pollForExit(REX_CHILD, new AbortController().signal, { interval: 20, sessionFile });
		assert.equal(result.reason, "ping");
		assert.equal(result.ping?.message, "Need decision");
		assert.ok(!f.calls().some((call) => call.includes("capture")), "native exit wait must not poll terminal output");
	});

	it("uses recorded child ownership after parent disappears without backend discovery", async () => {
		const f = useFakeRex();
		const owned = rexChildTarget({ sessionId: REX_SESSION, blockId: REX_PARENT }, REX_CHILD);
		f.setState({ parentGone: true });
		delete process.env.REX_SESSION;delete process.env.REX_BLOCK;
		assert.match(readScreen(REX_CHILD, 50, owned), /line two/);
		sendCommand(REX_CHILD, "message", owned);
		assert.equal((await pollForExit(REX_CHILD, new AbortController().signal, { interval: 10, rexTarget: owned })).exitCode, 0);
		await closeSurfaceAsync(REX_CHILD, undefined, owned);
		assert.throws(() => closeSurface(REX_PARENT, owned), /match saved ownership/);
		assert.throws(() => rexChildTarget({ sessionId: REX_SESSION, blockId: REX_PARENT }, REX_PARENT), /ownership/);
		assert.ok(!f.calls().some((args) => args.includes(REX_PARENT)));
	});

	it("validates terminal wait payload and shell exit code", async () => {
		const f = useFakeRex();
		for (const state of [
			{ waitPayload: { error: "API unavailable" }, waitCode: 1 },
			{ waitPayload: { error: "API unavailable" }, waitCode: 0 },
			{ waitPayload: { exit_code: "0" } }, { waitPayload: { exit_code: -1 } },
			{ waitPayload: { exit_code: 42 }, waitCode: 0 }, { waitMalformed: true },
		]) {
			f.setState(state);
			await assert.rejects(waitForRexExit(REX_CHILD, new AbortController().signal));
		}
		f.setState({ waitPayload: { exit_code: 42, error: "exit status 42" }, waitCode: 42 });
		assert.equal(await waitForRexExit(REX_CHILD, new AbortController().signal), 42);
		f.setState({ exitCode: 256 });
		assert.equal(await waitForRexExit(REX_CHILD, new AbortController().signal), 0);
	});

	it("delivers ping while process is live and reaps even a SIGTERM-ignoring waiter", async () => {
		const f = useFakeRex();f.setState({ waitHang: true, ignoreTerm: true });
		const sessionFile = `${f.dir}/live.jsonl`;
		const pending = pollForExit(REX_CHILD, new AbortController().signal, { interval: 10, sessionFile });
		await waitForPid(f.dir);
		writeFileSync(`${sessionFile}.exit`, JSON.stringify({ type: "ping", name: "worker", message: "Need decision now" }));
		assert.equal((await pending).reason, "ping");
		assertWaiterReaped(f.dir);
		assert.ok(!f.calls().some((call) => call.includes("capture")));
	});

	it("completion sidecar wins over a failed waiter and abort reaps a live waiter", async () => {
		const f = useFakeRex();f.setState({ waitError: true });
		const sessionFile = `${f.dir}/done.jsonl`;
		// CLI writes the durable outcome immediately before failing; the error handler must recheck it.
		f.setState({ waitSidecar: `${sessionFile}.exit`, waitError: true });
		assert.equal((await pollForExit(REX_CHILD, new AbortController().signal, { interval: 10_000, sessionFile })).reason, "done");
		assert.ok(f.calls().some((call) => call.includes("wait")));
		const aborted = useFakeRex();aborted.setState({ waitHang: true, ignoreTerm: true });
		const controller = new AbortController();
		const pending = pollForExit(REX_CHILD, controller.signal, { interval: 10 });
		await waitForPid(aborted.dir);controller.abort();
		await assert.rejects(pending, /Aborted/);
		assertWaiterReaped(aborted.dir);
	});

	it("cancels native waiter without treating server failure as successful child exit", async () => {
		const f = useFakeRex();f.setState({ waitHang: true });
		const controller = new AbortController();
		const pending = waitForRexExit(REX_CHILD, controller.signal);
		setTimeout(() => controller.abort(), 50);
		await assert.rejects(pending, /Aborted/);
		f.setState({ waitError: true });
		await assert.rejects(waitForRexExit(REX_CHILD, new AbortController().signal), /server disconnected/);
		assert.deepEqual(mutations(f.calls()), []);
	});
});
