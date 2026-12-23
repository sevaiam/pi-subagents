import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	deliverCompletedSubagentResult,
	isUnattendedReviewParentSessionId,
	routeSubagentOutcome,
} from "../../src/runtime/result-router.ts";
import { wireSubagentSteerBack } from "../../src/runtime/running-registry.ts";
import {
	buildCompletedSubagentResult,
	getCurrentParentSessionId,
	requestSubagentBatchStop,
	resetSubagentBatchStopRequest,
	runningSubagents,
	setParentSessionContext,
} from "../../src/runtime/state.ts";
import { registerOutstandingWorkReporting } from "../../src/runtime/work-reporting.ts";
import type { PersistedSubagentLaunchMetadata } from "../../src/session/session-files.ts";
import { writeSubagentLaunchMetadataEntry } from "../../src/session/session-files.ts";
import { registerSubagentResumeTool } from "../../src/tools/resume-tool.ts";
import {
	markInitialPromptLaunchComplete,
	registerSubagentCoreTools,
	type SubagentToolRuntime,
} from "../../src/tools/subagent-tools.ts";
import type { RunningSubagent, SubagentParamsInput, SubagentResult } from "../../src/types.ts";
import "../support/ambient-spawn-grant.ts";
import {
	afterEach,
	assert,
	beforeEach,
	clearIsolatedSubagentEnv,
	createTestDir,
	describe,
	getCompletedSubagentResultForTest,
	getLaunchedSubagentResultForTest,
	it,
	join,
	mkdirSync,
	resetSubagentStateForTest,
	setRunningSubagentForTest,
	subagentsExtension,
	waitForSubagentForTest,
	writeExecutable,
	writeFileSync,
} from "../support/index.ts";

const VALID_PR_HASH = "0123456789abcdef0123456789abcdef";
const REVIEW_ITAL_ID = "prw-ital-1234";
const REVIEW_PR_ID = `prw-pr-${VALID_PR_HASH}`;

type SentMessage = {
	message: {
		customType: string;
		content: string;
		display: boolean;
		details: Record<string, unknown>;
	};
	options: {
		triggerTurn?: boolean;
		deliverAs?: string;
	};
};

type CapturedHandler = (event: unknown, ctx?: ExtensionContext) => unknown;

function makeRunning(id: string, overrides: Partial<RunningSubagent> = {}): RunningSubagent {
	return {
		id,
		name: id,
		task: `Review task for ${id}`,
		title: `Review ${id}`,
		agent: "reviewer",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: Date.now(),
		sessionFile: `/tmp/${id}.jsonl`,
		...overrides,
	};
}

function makeResult(id: string, overrides: Partial<SubagentResult> = {}): SubagentResult {
	return {
		name: id,
		task: `Review task for ${id}`,
		summary: `Findings from ${id}.`,
		summarySource: "subagent",
		sessionFile: `/tmp/${id}.jsonl`,
		exitCode: 0,
		elapsed: 4,
		...overrides,
	};
}

function makeExtensionContext(
	root: string,
	options: {
		sessionId?: string | null;
		getSessionId?: () => string | null | undefined;
		headerId?: string | null;
		hasUI?: boolean;
		mode?: "tui" | "print";
		omitGetSessionId?: boolean;
	} = {},
): ExtensionContext {
	const sessionManager: Record<string, unknown> = {
		getSessionFile: () => join(root, "parent.jsonl"),
		getBranch: () => [],
		getHeader: () =>
			options.headerId === undefined
				? { id: options.sessionId ?? "parent", type: "session", timestamp: "", cwd: root }
				: options.headerId === null
					? null
					: { id: options.headerId, type: "session", timestamp: "", cwd: root },
	};
	if (!options.omitGetSessionId) {
		sessionManager.getSessionId = options.getSessionId ?? (() => options.sessionId ?? "");
	}
	return {
		cwd: root,
		mode: options.mode ?? "tui",
		hasUI: options.hasUI ?? true,
		ui: {
			notify() {},
			setWidget() {},
			theme: {
				fg: (_tone: string, text: string) => text,
				bold: (text: string) => text,
			},
		},
		sessionManager,
		modelRegistry: { getAvailable: () => [], find: () => undefined },
		model: undefined,
		scopedModels: [],
		isIdle: () => true,
		isProjectTrusted: () => true,
		signal: undefined,
		abort() {},
		hasPendingMessages: () => false,
		shutdown() {},
		getContextUsage: () => undefined,
		compact() {},
		getSystemPrompt: () => "base",
	} as unknown as ExtensionContext;
}

function setupExtensionHarness(root: string) {
	const agentDir = join(root, "agent-root");
	mkdirSync(join(agentDir, "agents"), { recursive: true });
	writeFileSync(
		join(agentDir, "agents", "reviewer.md"),
		"---\nname: reviewer\ndescription: Async reviewer\nmode: background\nasync: true\n---\n\nReview the diff.",
	);
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_ARTIFACT_PROJECT_ROOT = join(root, "artifacts");

	const handlers = new Map<string, CapturedHandler>();
	const sent: SentMessage[] = [];
	let activeTools = ["read", "bash", "codemode", "subagent", "subagent_kill", "subagent_resume"];

	const api = {
		on(event: string, handler: CapturedHandler) {
			// Pi registers multiple listeners. In particular, the view also listens for shutdown.
			const previous = handlers.get(event);
			handlers.set(event, previous ? (e, ctx) => {
				const first = previous(e, ctx);
				return Promise.all([first, handler(e, ctx)]);
			} : handler);
		},
		appendEntry() {},
		getActiveTools: () => [...activeTools],
		setActiveTools(next: string[]) {
			activeTools = [...next];
		},
		getAllTools: () => activeTools.map((name) => ({ name })),
		registerTool() {},
		registerCommand() {},
		registerShortcut() {},
		registerMessageRenderer() {},
		getThinkingLevel: () => "high",
		sendMessage(message: SentMessage["message"], options: SentMessage["options"]) {
			sent.push({ message, options });
		},
	} as unknown as ExtensionAPI;

	subagentsExtension(api);
	return {
		api,
		handlers,
		sent,
		getActiveTools: () => [...activeTools],
	};
}

function routeOutcome(sent: SentMessage[], running: RunningSubagent, result = makeResult(running.id)) {
	return routeSubagentOutcome({
		pi: {
			sendMessage(message: unknown, options: unknown) {
				sent.push({
					message: message as SentMessage["message"],
					options: options as SentMessage["options"],
				});
			},
		},
		running,
		result,
		formatElapsed: (seconds) => `${seconds}s`,
		updateWidget: () => {},
	});
}

describe("unattended review parent session ID matching", () => {
	it("accepts only canonical prw-ital positive digits and prw-pr 32 lowercase hex IDs", () => {
		for (const valid of [
			"prw-ital-1",
			"prw-ital-10",
			"prw-ital-42",
			"prw-ital-987654321",
			`prw-pr-${VALID_PR_HASH}`,
			"prw-pr-00000000000000000000000000000000",
			"prw-pr-ffffffffffffffffffffffffffffffff",
		]) {
			assert.equal(isUnattendedReviewParentSessionId(valid), true, `expected match for ${valid}`);
		}

		for (const invalid of [
			null,
			undefined,
			"",
			"parent",
			"550e8400-e29b-41d4-a716-446655440000",
			"prw-ital-",
			"prw-ital-0",
			"prw-ital-00",
			"prw-ital-01",
			"prw-ital--1",
			"prw-ital-+1",
			"prw-ital-12a",
			"prw-ital-12-extra",
			"PRW-ITAL-12",
			"x-prw-ital-12",
			"prw-ital-12\n",
			"prw-pr-",
			"prw-pr-0123456789abcdef0123456789abcde",
			"prw-pr-0123456789abcdef0123456789abcdef0",
			"prw-pr-0123456789ABCDEF0123456789abcdef",
			"prw-pr-0123456789abcdef0123456789abcdeg",
			`PRW-PR-${VALID_PR_HASH}`,
			`prw-pr-${VALID_PR_HASH}-extra`,
			`x-prw-pr-${VALID_PR_HASH}`,
		]) {
			assert.equal(isUnattendedReviewParentSessionId(invalid), false, `expected no match for ${String(invalid)}`);
		}
	});
});

describe("unattended review parent report delivery", () => {
	beforeEach(() => {
		clearIsolatedSubagentEnv();
		delete process.env.PI_SUBAGENT_AGENT;
		delete process.env.PI_ORCHESTRATOR_MODE;
		delete process.env.PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN;
		resetSubagentStateForTest();
	});

	afterEach(() => {
		resetSubagentStateForTest();
		clearIsolatedSubagentEnv();
	});

	it("steers both child reports when they finish inside a codemode async launch batch for prw-ital and prw-pr parents", () => {
		for (const sessionId of [REVIEW_ITAL_ID, REVIEW_PR_ID]) {
			resetSubagentStateForTest();
			const root = createTestDir();
			const harness = setupExtensionHarness(root);
			const ctx = makeExtensionContext(root, { sessionId });

			harness.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, ctx);
			assert.equal(getCurrentParentSessionId(), sessionId);

			// Simulate subagent launches nested inside codemode alongside a long blocking job:
			// stopAfterCurrentSubagentBatch remains true while both Pi reviewers complete.
			requestSubagentBatchStop();
			const first = makeRunning("reviewer-astra");
			const second = makeRunning("reviewer-fable");
			setRunningSubagentForTest(first);
			setRunningSubagentForTest(second);

			routeOutcome(harness.sent, first);
			routeOutcome(harness.sent, second);

			assert.equal(harness.sent.length, 2, `${sessionId}: both reports must be delivered`);
			assert.deepEqual(
				harness.sent.map((entry) => entry.options),
				[
					{ triggerTurn: true, deliverAs: "steer" },
					{ triggerTurn: true, deliverAs: "steer" },
				],
			);
			assert.deepEqual(
				harness.sent.map((entry) => entry.message.details.id),
				["reviewer-astra", "reviewer-fable"],
			);
		}
	});

	it("wakes the review parent once per report across before-idle and after-idle arrival timing", async () => {
		const root = createTestDir();
		const harness = setupExtensionHarness(root);
		const ctx = makeExtensionContext(root, { sessionId: REVIEW_ITAL_ID });
		harness.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, ctx);

		// Child 1 completes during the active async launch batch before the parent goes idle.
		requestSubagentBatchStop();
		const beforeIdle = makeRunning("before-idle-child");
		const afterIdle = makeRunning("after-idle-child");
		setRunningSubagentForTest(beforeIdle);
		setRunningSubagentForTest(afterIdle);

		routeOutcome(harness.sent, beforeIdle);
		assert.equal(harness.sent.length, 1);
		assert.deepEqual(harness.sent[0]?.options, { triggerTurn: true, deliverAs: "steer" });

		// Coordinator-only turn stop (session_shutdown without reason) and agent_end move the parent idle.
		await harness.handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);
		harness.handlers.get("agent_end")?.({ type: "agent_end", messages: [] }, ctx);
		assert.equal(getCurrentParentSessionId(), REVIEW_ITAL_ID, "coordinator-only turn stop must keep session context");

		// Child 2 completes after the parent goes idle.
		routeOutcome(harness.sent, afterIdle);
		assert.equal(harness.sent.length, 2);
		assert.deepEqual(harness.sent[1]?.options, { triggerTurn: true, deliverAs: "steer" });

		// A later batch in the same review session still steers before idle.
		requestSubagentBatchStop();
		const laterBatch = makeRunning("later-batch-child");
		setRunningSubagentForTest(laterBatch);
		routeOutcome(harness.sent, laterBatch);
		assert.equal(harness.sent.length, 3);
		assert.deepEqual(harness.sent[2]?.options, { triggerTurn: true, deliverAs: "steer" });
	});

	it("preserves nextTurn for normal interactive parents, manual children, orchestrators, and preserves auto-exit and sync behavior", () => {
		const root = createTestDir();

		// Normal interactive parent keeps nextTurn during stopAfterCurrentSubagentBatch and steers once idle.
		const normalHarness = setupExtensionHarness(root);
		const normalCtx = makeExtensionContext(root, { sessionId: "550e8400-e29b-41d4-a716-446655440000" });
		normalHarness.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, normalCtx);
		requestSubagentBatchStop();
		const normalDuringBatch = makeRunning("normal-during-batch");
		setRunningSubagentForTest(normalDuringBatch);
		routeOutcome(normalHarness.sent, normalDuringBatch);
		assert.deepEqual(normalHarness.sent[0]?.options, { triggerTurn: true, deliverAs: "nextTurn" });

		normalHarness.handlers.get("agent_end")?.({ type: "agent_end", messages: [] }, normalCtx);
		const normalAfterIdle = makeRunning("normal-after-idle");
		setRunningSubagentForTest(normalAfterIdle);
		routeOutcome(normalHarness.sent, normalAfterIdle);
		assert.deepEqual(normalHarness.sent[1]?.options, { triggerTurn: true, deliverAs: "steer" });

		// Manual (non-auto-exit) child session is never treated as an unattended review parent.
		for (const envKey of [
			"PI_SUBAGENT_AGENT",
			"PI_SUBAGENT_PARENT_SESSION",
			"PI_SUBAGENT_NAME",
			"PI_SUBAGENT_SESSION",
			"PI_SUBAGENT_SURFACE",
		] as const) {
			resetSubagentStateForTest();
			clearIsolatedSubagentEnv();
			delete process.env.PI_SUBAGENT_AGENT;
			process.env[envKey] = "child-marker";
			setParentSessionContext(makeExtensionContext(root, { sessionId: REVIEW_ITAL_ID }));
			requestSubagentBatchStop();
			const childSent: SentMessage[] = [];
			const childRunning = makeRunning(`nested-${envKey}`);
			setRunningSubagentForTest(childRunning);
			routeOutcome(childSent, childRunning);
			assert.equal(childSent[0]?.options.deliverAs, "nextTurn", `${envKey} must not use review-parent steer`);
		}

		// Auto-exit session continues to steer even with an unrelated session ID.
		resetSubagentStateForTest();
		clearIsolatedSubagentEnv();
		delete process.env.PI_SUBAGENT_AGENT;
		process.env.PI_SUBAGENT_AUTO_EXIT = "1";
		setParentSessionContext(makeExtensionContext(root, { sessionId: "unrelated-autoexit" }));
		requestSubagentBatchStop();
		const autoExitSent: SentMessage[] = [];
		const autoExitRunning = makeRunning("autoexit-child");
		setRunningSubagentForTest(autoExitRunning);
		routeOutcome(autoExitSent, autoExitRunning);
		assert.deepEqual(autoExitSent[0]?.options, { triggerTurn: true, deliverAs: "steer" });
		delete process.env.PI_SUBAGENT_AUTO_EXIT;

		// Normal-ID orchestrator session keeps orchestrator tool restriction and nextTurn delivery.
		resetSubagentStateForTest();
		process.env.PI_ORCHESTRATOR_MODE = "1";
		const orchHarness = setupExtensionHarness(root);
		const orchCtx = makeExtensionContext(root, { sessionId: "normal-orchestrator" });
		orchHarness.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, orchCtx);
		assert.deepEqual(orchHarness.getActiveTools(), ["subagent", "subagent_kill", "subagent_resume"]);
		requestSubagentBatchStop();
		const orchRunning = makeRunning("orch-child");
		setRunningSubagentForTest(orchRunning);
		routeOutcome(orchHarness.sent, orchRunning);
		assert.equal(orchHarness.sent[0]?.options.deliverAs, "nextTurn");
		delete process.env.PI_ORCHESTRATOR_MODE;

		// Synchronous / awaited children never deliver via steer even in a review parent.
		resetSubagentStateForTest();
		setParentSessionContext(makeExtensionContext(root, { sessionId: REVIEW_ITAL_ID }));
		requestSubagentBatchStop();
		const syncSent: SentMessage[] = [];
		const syncRunning = makeRunning("sync-child", {
			async: false,
			blocking: true,
			deliveryState: "awaited",
			allowSteerDelivery: false,
		});
		setRunningSubagentForTest(syncRunning);
		routeOutcome(syncSent, syncRunning);
		assert.equal(syncSent.length, 0);
	});

	it("tracks session switches, in-place SessionManager changes, empty-ID switches, and reloads", async () => {
		const root = createTestDir();
		const harness = setupExtensionHarness(root);

		// Start in a review session.
		const reviewCtx = makeExtensionContext(root, { sessionId: REVIEW_ITAL_ID });
		harness.handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, reviewCtx);
		requestSubagentBatchStop();
		const r1 = makeRunning("child-review-1");
		setRunningSubagentForTest(r1);
		routeOutcome(harness.sent, r1);
		assert.equal(harness.sent.at(-1)?.options.deliverAs, "steer");

		// Real shutdown clears session context and suppresses late delivery for abandoned children.
		const abandoned = makeRunning("abandoned-before-switch", { parentClosePolicy: "continue" });
		setRunningSubagentForTest(abandoned);
		await harness.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "new" }, reviewCtx);
		assert.equal(getCurrentParentSessionId(), null);
		const sentBeforeLate = harness.sent.length;
		routeOutcome(harness.sent, abandoned);
		assert.equal(harness.sent.length, sentBeforeLate, "late completion from old session must not deliver");

		// Switch to a normal interactive session: nextTurn must be restored.
		const normalCtx = makeExtensionContext(root, { sessionId: "normal-session-after-switch" });
		harness.handlers.get("session_start")?.({ type: "session_start", reason: "new" }, normalCtx);
		requestSubagentBatchStop();
		const r2 = makeRunning("child-normal-2");
		setRunningSubagentForTest(r2);
		routeOutcome(harness.sent, r2);
		assert.equal(harness.sent.at(-1)?.options.deliverAs, "nextTurn");

		// Switch directly to a prw-pr review session without an intermediate shutdown.
		const prCtx = makeExtensionContext(root, { sessionId: REVIEW_PR_ID });
		harness.handlers.get("session_start")?.({ type: "session_start", reason: "resume" }, prCtx);
		requestSubagentBatchStop();
		const r3 = makeRunning("child-pr-3");
		setRunningSubagentForTest(r3);
		routeOutcome(harness.sent, r3);
		assert.equal(harness.sent.at(-1)?.options.deliverAs, "steer");

		// Reload the extension inside the same review session: review steer remains active.
		await harness.handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "reload" }, prCtx);
		assert.equal(getCurrentParentSessionId(), null);
		const reloaded = setupExtensionHarness(root);
		reloaded.handlers.get("session_start")?.({ type: "session_start", reason: "reload" }, prCtx);
		requestSubagentBatchStop();
		const r4 = makeRunning("child-reloaded-4");
		setRunningSubagentForTest(r4);
		routeOutcome(reloaded.sent, r4);
		assert.equal(reloaded.sent.at(-1)?.options.deliverAs, "steer");

		// Dynamic in-place SessionManager ID change on the same ExtensionContext is observed live.
		let liveSessionId = REVIEW_ITAL_ID;
		const liveCtx = makeExtensionContext(root, { getSessionId: () => liveSessionId });
		reloaded.handlers.get("session_start")?.({ type: "session_start", reason: "resume" }, liveCtx);
		requestSubagentBatchStop();
		const r5 = makeRunning("child-live-review");
		setRunningSubagentForTest(r5);
		routeOutcome(reloaded.sent, r5);
		assert.equal(reloaded.sent.at(-1)?.options.deliverAs, "steer");

		liveSessionId = "normal-in-place-switch";
		const r6 = makeRunning("child-live-normal");
		setRunningSubagentForTest(r6);
		routeOutcome(reloaded.sent, r6);
		assert.equal(reloaded.sent.at(-1)?.options.deliverAs, "nextTurn");

		// Switching to a session without a session ID clears review mode instead of keeping stale state.
		liveSessionId = REVIEW_PR_ID;
		assert.equal(getCurrentParentSessionId(), REVIEW_PR_ID);
		const emptyCtx = makeExtensionContext(root, { sessionId: "", headerId: null });
		reloaded.handlers.get("session_start")?.({ type: "session_start", reason: "new" }, emptyCtx);
		assert.equal(getCurrentParentSessionId(), null);
		requestSubagentBatchStop();
		const r7 = makeRunning("child-empty-id");
		setRunningSubagentForTest(r7);
		routeOutcome(reloaded.sent, r7);
		assert.equal(reloaded.sent.at(-1)?.options.deliverAs, "nextTurn");

		// Header fallback works when getSessionId is absent, and getSessionId wins when both exist.
		const headerOnlyCtx = makeExtensionContext(root, { omitGetSessionId: true, headerId: "prw-ital-55" });
		reloaded.handlers.get("session_start")?.({ type: "session_start", reason: "resume" }, headerOnlyCtx);
		assert.equal(getCurrentParentSessionId(), "prw-ital-55");

		const mismatchedCtx = makeExtensionContext(root, {
			sessionId: "normal-authoritative",
			headerId: "prw-ital-55",
		});
		reloaded.handlers.get("session_start")?.({ type: "session_start", reason: "resume" }, mismatchedCtx);
		assert.equal(getCurrentParentSessionId(), "normal-authoritative");
	});

	it("syncs session context directly from subagent and subagent_resume tool execution", async () => {
		markInitialPromptLaunchComplete();
		const root = createTestDir();
		const sent: SentMessage[] = [];
		const tools = new Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>();
		const fakePi = {
			registerTool(definition: { name: string }) {
				tools.set(definition.name, definition as never);
				return definition;
			},
			getThinkingLevel: () => "high",
			sendMessage(message: SentMessage["message"], options: SentMessage["options"]) {
				sent.push({ message, options });
			},
		} as unknown as ExtensionAPI;

		let finishChild!: (result: SubagentResult) => void;
		const childPromise = new Promise<SubagentResult>((resolve) => {
			finishChild = resolve;
		});
		const runtime: SubagentToolRuntime = {
			loadAgentDefaults: () => ({ spawning: false, mode: "background", async: true }),
			resolveEffectiveSessionMode: () => "lineage-only",
			resolveTaskSessionMode: () => "lineage-only",
			launchBackgroundSubagent: async (params: SubagentParamsInput) => {
				const running = makeRunning(params.name, { task: params.task, title: params.title, agent: params.agent });
				setRunningSubagentForTest(running);
				return running;
			},
			launchSubagent: async () => {
				throw new Error("background launch expected");
			},
			watchBackgroundSubagent: () => childPromise,
			watchSubagent: () => childPromise,
			getWatcherSignal: (_running, controller) => controller.signal,
			wireSubagentSteerBack: (pi, running, promise) => wireSubagentSteerBack(pi, running, promise, (s) => `${s}s`, () => {}),
			startWidgetRefresh: () => {},
			getLaunchedSubagentResult: (running, signal) => getLaunchedSubagentResultForTest(running, signal),
			stopRunningSubagent: async () => {},
			muxUnavailableResult: () => ({ content: [{ type: "text", text: "mux" }], details: {} }),
		};

		registerSubagentCoreTools(fakePi, () => true, runtime);
		const ctx = makeExtensionContext(root, { sessionId: REVIEW_ITAL_ID });

		const launchResult = (await tools.get("subagent")!.execute(
			"call-subagent",
			{ agent: "reviewer", name: "astra-review", title: "Review PR diff", task: "Check PR diff" },
			undefined,
			undefined,
			ctx,
		)) as { details: { status?: string }; terminate?: true };
		assert.equal(launchResult.details.status, "started");
		assert.equal(launchResult.terminate, true);

		finishChild(makeResult("astra-review"));
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(sent.length, 1);
		assert.deepEqual(sent[0]?.options, { triggerTurn: true, deliverAs: "steer" });

		// Also verify subagent_resume tool syncs session context on execute.
		resetSubagentStateForTest();
		const resumeDir = createTestDir();
		const fakeBin = writeExecutable(resumeDir, "quiet-pi", "#!/usr/bin/env bash\nexit 0\n");
		const savedPiCmd = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_SUBAGENT_PI_COMMAND = fakeBin;
		try {
			const sessionFile = join(resumeDir, "async-child.jsonl");
			writeFileSync(
				sessionFile,
				`${JSON.stringify({ type: "session", version: 3, id: "child-s", timestamp: new Date().toISOString(), cwd: resumeDir })}\n`,
			);
			writeSubagentLaunchMetadataEntry(sessionFile, {
				version: 1,
				timestamp: new Date().toISOString(),
				name: "resumed-reviewer",
				mode: "background",
				sessionMode: "lineage-only",
				autoExit: true,
				parentClosePolicy: "terminate",
				async: true,
				denyTools: [],
				noContextFiles: false,
				noSession: false,
				agentConfigDir: resumeDir,
				cwd: resumeDir,
				boundarySystemPrompt: false,
			} as PersistedSubagentLaunchMetadata);

			const resumeSent: SentMessage[] = [];
			const resumeTools = new Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>();
			let finishResume!: (result: SubagentResult) => void;
			const resumePromise = new Promise<SubagentResult>((resolve) => {
				finishResume = resolve;
			});
			const resumePi = {
				registerTool(definition: { name: string }) {
					resumeTools.set(definition.name, definition as never);
					return definition;
				},
				sendMessage(message: SentMessage["message"], options: SentMessage["options"]) {
					resumeSent.push({ message, options });
				},
			} as unknown as ExtensionAPI;

			registerSubagentResumeTool(resumePi, () => true, {
				isMuxAvailable: () => true,
				getShellReadyDelayMs: () => 0,
				watchBackgroundSubagent: () => resumePromise,
				watchSubagent: () => resumePromise,
				getWatcherSignal: (_running, controller) => controller.signal,
				startWidgetRefresh: () => {},
				getContextWindow: () => undefined,
				runningSubagents,
				wireSubagentSteerBack: (pi, running, promise) =>
					wireSubagentSteerBack(pi, running, promise, (s) => `${s}s`, () => {}),
				getLaunchedSubagentResult: (running, signal) => getLaunchedSubagentResultForTest(running, signal),
			});

			const resumeCtx = makeExtensionContext(resumeDir, { sessionId: REVIEW_PR_ID });
			const resumeResult = (await resumeTools.get("subagent_resume")!.execute(
				"call-resume",
				{ sessionFile },
				undefined,
				undefined,
				resumeCtx,
			)) as { details: { status?: string }; terminate?: true };
			assert.equal(resumeResult.details.status, "started");
			assert.equal(resumeResult.terminate, true);

			finishResume(makeResult("resumed-reviewer"));
			await new Promise<void>((resolve) => setImmediate(resolve));
			assert.equal(resumeSent.length, 1);
			assert.deepEqual(resumeSent[0]?.options, { triggerTurn: true, deliverAs: "steer" });
		} finally {
			if (savedPiCmd === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = savedPiCmd;
		}
	});

	it("protects against duplicate delivery on repeated routing, direct redelivery, and wait races", async () => {
		const root = createTestDir();
		setParentSessionContext(makeExtensionContext(root, { sessionId: REVIEW_ITAL_ID }));
		requestSubagentBatchStop();

		// Duplicate routeSubagentOutcome calls for the same running child send only once.
		const sent: SentMessage[] = [];
		const running = makeRunning("dup-child");
		setRunningSubagentForTest(running);

		const firstRouted = routeOutcome(sent, running);
		const secondRouted = routeOutcome(sent, running);
		assert.equal(sent.length, 1);
		if (firstRouted.kind !== "completion" || secondRouted.kind !== "completion") {
			assert.fail("expected completion outcomes");
		}
		assert.equal(secondRouted.completed, firstRouted.completed);
		assert.equal(getCompletedSubagentResultForTest(running.id)?.deliveredTo, "steer");

		// Duplicate deliverCompletedSubagentResult call is also a no-op.
		const directAgain = deliverCompletedSubagentResult(
			{
				sendMessage(message: unknown, options: unknown) {
					sent.push({
						message: message as SentMessage["message"],
						options: options as SentMessage["options"],
					});
				},
			},
			firstRouted.completed,
			(s) => `${s}s`,
		);
		assert.equal(directAgain, firstRouted.completed);
		assert.equal(sent.length, 1);

		// A wait-owned completion must not have its deliveredTo cleared by a later route call.
		const waitChild = makeRunning("wait-owned-child", {
			completionPromise: Promise.resolve(makeResult("wait-owned-child")),
		});
		setRunningSubagentForTest(waitChild);
		const waited = await waitForSubagentForTest({ id: waitChild.id });
		assert.equal((waited.details as { status?: string }).status, "completed");
		assert.equal(getCompletedSubagentResultForTest(waitChild.id)?.deliveredTo, "wait");

		routeOutcome(sent, waitChild);
		assert.equal(sent.length, 1, "waited child must not emit a duplicate steer");
		assert.equal(getCompletedSubagentResultForTest(waitChild.id)?.deliveredTo, "wait");

		// Direct delivery on an awaited completed record stays blocked.
		const awaitedRecord = buildCompletedSubagentResult(
			makeRunning("awaited-record", { deliveryState: "awaited" }),
			makeResult("awaited-record"),
		);
		deliverCompletedSubagentResult(
			{
				sendMessage(message: unknown, options: unknown) {
					sent.push({
						message: message as SentMessage["message"],
						options: options as SentMessage["options"],
					});
				},
			},
			awaitedRecord,
			(s) => `${s}s`,
		);
		assert.equal(sent.length, 1);
	});

	it("keeps the outstanding-work lease until the review parent model context consumes the steered report", async () => {
		const root = createTestDir();
		const events = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
		const messages: object[] = [];
		const deliveries: Array<{ deliverAs?: string; triggerTurn?: boolean }> = [];
		const counts: number[] = [];
		const pi = {
			on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => events.set(name, handler),
			sendMessage: (message: object, options: { deliverAs?: string; triggerTurn?: boolean }) => {
				messages.push(message);
				deliveries.push(options);
			},
		} as unknown as ExtensionAPI;
		const ctx = makeExtensionContext(root, { sessionId: REVIEW_ITAL_ID });
		setParentSessionContext(ctx);
		const reporting = registerOutstandingWorkReporting(pi, async () => ({
			publish: async (count) => {
				counts.push(count);
			},
			stop: async () => {},
		}));
		await reporting.start(ctx);
		try {
			const running = makeRunning("review-leased-child");
			runningSubagents.set(running.id, running);
			await events.get("tool_result")?.({}, ctx);
			assert.equal(counts.at(-1), 1);

			requestSubagentBatchStop();
			wireSubagentSteerBack(pi, running, Promise.resolve(makeResult(running.id)), (s) => `${s}s`, () => {});
			await new Promise<void>((resolve) => setImmediate(resolve));

			assert.equal(deliveries.at(-1)?.deliverAs, "steer");
			assert.equal(deliveries.at(-1)?.triggerTurn, true);
			assert.equal(runningSubagents.size, 0);

			// Because the report is steered (not parked as nextTurn), settling before context sees it keeps count === 1.
			await events.get("agent_settled")?.({}, ctx);
			assert.equal(counts.at(-1), 1);

			// Once the model context consumes the subagent_result and settles, count drops to 0.
			await events.get("context")?.({ messages: messages.map((m) => ({ ...m, role: "custom" })) }, ctx);
			await events.get("agent_settled")?.({}, ctx);
			assert.equal(counts.at(-1), 0);
		} finally {
			resetSubagentBatchStopRequest();
			await reporting.stop();
		}
	});
});
