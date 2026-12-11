import { buildChildLaunchPlan } from "../../src/launch/child-launch-plan.ts";
import { assertChildModelNotGoogle } from "../../src/launch/google-model-policy.ts";
import { resumeSubagentSession } from "../../src/runtime/resume-service.ts";
import {
	getLiveSlotCount,
	resetSpawnWidthForTest,
} from "../../src/runtime/spawn-width.ts";
import { runningSubagents } from "../../src/runtime/state.ts";
import { restartSubagentForTimeoutWrapUp } from "../../src/runtime/timeout-wrap-up.ts";
import {
	registerSubagentCoreTools,
	type SubagentToolRuntime,
} from "../../src/tools/subagent-tools.ts";
import type { RunningSubagent, SubagentParamsInput } from "../../src/types.ts";
import {
	assert,
	createTestDir,
	describe,
	existsSync,
	it,
	join,
	writeExecutable,
	writeFileSync,
	writeSubagentLaunchMetadataEntryForTest,
} from "../support/index.ts";
import "../support/ambient-spawn-grant.ts";

const NEON = { provider: "google", id: "gemini-4-neon" };
const ULTRA = { provider: "google-ai-ultra", id: NEON.id };
const SOL = { provider: "openai", id: "gpt-6.2-sol" };
const OPUS = "anthropic/claude-opus-5-5";
const registry = {
	getAvailable: () => [
		{ provider: "google", id: "gemini-4-neon" },
		{ provider: "openai", id: "gpt-6.2-sol" },
		{ provider: "anthropic", id: "claude-opus-5-5" },
	],
};
const AGY_HINT = /agy-task.*No subagent was started/s;

function createSubagentTool(agentModel?: string) {
	const launched: string[] = [];
	let tool: any;
	const runtime: SubagentToolRuntime = {
		loadAgentDefaults: () => ({
			mode: "background",
			autoExit: true,
			...(agentModel ? { model: agentModel } : {}),
		}),
		resolveEffectiveSessionMode: () => "standalone",
		resolveTaskSessionMode: () => "standalone",
		launchSubagent: async () => {
			throw new Error("unexpected interactive launch");
		},
		launchBackgroundSubagent: async (params: SubagentParamsInput) => {
			launched.push(params.name ?? "");
			const running: RunningSubagent = {
				id: `id-${params.name}`,
				name: params.name ?? "",
				title: params.title ?? "",
				task: params.task,
				agent: params.agent,
				mode: "background",
				executionState: "running",
				deliveryState: "detached",
				parentClosePolicy: "terminate",
				async: true,
				autoExit: true,
				noSession: true,
				startTime: Date.now(),
				sessionFile: `/tmp/${params.name}.jsonl`,
			};
			runningSubagents.set(running.id, running);
			return running;
		},
		watchSubagent: async () => ({
			name: "",
			task: "",
			summary: "",
			exitCode: 0,
			elapsed: 0,
		}),
		watchBackgroundSubagent: async (running) => {
			runningSubagents.delete(running.id);
			return {
				name: running.name,
				task: running.task,
				summary: "done",
				exitCode: 0,
				elapsed: 0,
			};
		},
		getWatcherSignal: (_running, controller) => controller.signal,
		wireSubagentSteerBack: () => {},
		startWidgetRefresh: () => {},
		getLaunchedSubagentResult: async () =>
			({ content: [{ type: "text", text: "ok" }], details: {} }) as any,
		stopRunningSubagent: async () => {},
		muxUnavailableResult: () => ({}),
	};
	registerSubagentCoreTools(
		{
			registerTool: (def: any) => {
				if (def.name === "subagent") tool = def;
			},
			getThinkingLevel: () => "high",
		} as any,
		(name) => name === "subagent",
		runtime,
	);
	const execute = (
		parentModel: { provider: string; id: string } | undefined,
		children: Array<Record<string, string>>,
	) =>
		tool.execute(
			"call-google-policy",
			children.length === 1 ? children[0] : { children },
			new AbortController().signal,
			undefined,
			{
				cwd: "/tmp",
				hasUI: false,
				model: parentModel,
				modelRegistry: registry,
				sessionManager: {
					getSessionFile: () => undefined,
					getSessionId: () => "root-id",
					getLeafId: () => null,
				},
			},
		);
	return { launched, execute };
}

function child(name: string, model?: string): Record<string, string> {
	return {
		name,
		title: `Review ${name}`,
		agent: "reviewer",
		task: "Read one file.",
		...(model ? { model } : {}),
	};
}

async function settle(): Promise<void> {
	for (let attempt = 0; attempt < 50 && getLiveSlotCount() > 0; attempt++) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

describe("Google model policy for Pi children", () => {
	it("blocks explicit and inherited Ultra models but allows explicit Opus", async () => {
		resetSpawnWidthForTest();
		const { launched, execute } = createSubagentTool();
		await assert.rejects(
			() => execute(SOL, [child("ultra-scout", "google-ai-ultra/gemini-4-neon:low")]),
			/providers google, google-vertex, google-ai-ultra.*agy-task/s,
		);
		await assert.rejects(
			() => execute(ULTRA, [child("ultra-scout")]),
			/inherited from the parent.*agy-task/s,
		);
		assert.deepEqual(launched, []);
		await execute(ULTRA, [child("opus-scout", OPUS)]);
		assert.deepEqual(launched, ["opus-scout"]);
		await settle();
	});

	it("refuses a child that inherits a Google parent model", async () => {
		resetSpawnWidthForTest();
		const { launched, execute } = createSubagentTool();
		await assert.rejects(
			() => execute(NEON, [child("neon-scout")]),
			/inherited from the parent.*agy-task/s,
		);
		assert.deepEqual(launched, []);
		assert.equal(getLiveSlotCount(), 0);
	});

	it("allows an explicit non-Google model under a Google parent", async () => {
		resetSpawnWidthForTest();
		const { launched, execute } = createSubagentTool();
		await execute(NEON, [child("opus-scout", OPUS)]);
		assert.deepEqual(launched, ["opus-scout"]);
		await settle();
	});

	it("refuses an explicit Google child model under a non-Google parent", async () => {
		resetSpawnWidthForTest();
		const { launched, execute } = createSubagentTool();
		await assert.rejects(
			() => execute(SOL, [child("neon-scout", "google/gemini-4-neon:low")]),
			AGY_HINT,
		);
		assert.deepEqual(launched, []);
	});

	it("refuses a Google model from agent frontmatter", async () => {
		resetSpawnWidthForTest();
		const { launched, execute } = createSubagentTool("google/gemini-4-neon");
		await assert.rejects(
			() => execute(SOL, [child("neon-scout")]),
			/agent definition model.*agy-task/s,
		);
		assert.deepEqual(launched, []);
	});

	it("starts no child when one batch member would run on Google", async () => {
		resetSpawnWidthForTest();
		const { launched, execute } = createSubagentTool();
		await assert.rejects(
			() => execute(NEON, [child("opus-scout", OPUS), child("neon-scout")]),
			AGY_HINT,
		);
		await assert.rejects(
			() =>
				execute(SOL, [
					child("sol-scout"),
					child("vertex-scout", "google-vertex/gemini-4-neon"),
				]),
			AGY_HINT,
		);
		assert.deepEqual(launched, []);
		assert.equal(getLiveSlotCount(), 0);
	});

	it("keeps inherited non-Google parent launches unchanged", async () => {
		resetSpawnWidthForTest();
		const { launched, execute } = createSubagentTool();
		await execute(SOL, [child("sol-scout")]);
		assert.deepEqual(launched, ["sol-scout"]);
		await settle();
	});

	it("fails closed only when a Google parent leaves the child provider unknown", () => {
		const neonParent = {
			parentModelRef: "google/gemini-4-neon",
			modelRegistry: registry,
		};
		const solParent = {
			parentModelRef: "openai/gpt-6.2-sol",
			modelRegistry: registry,
		};
		assert.throws(
			() => assertChildModelNotGoogle(undefined, neonParent),
			/cannot be determined.*agy-task/s,
		);
		assert.throws(
			() => assertChildModelNotGoogle("mystery-model", neonParent),
			/cannot be determined/,
		);
		assert.throws(
			() => assertChildModelNotGoogle("gemini-4-neon", solParent),
			/Google provider/,
		);
		assert.doesNotThrow(() =>
			assertChildModelNotGoogle("claude-opus-5-5", neonParent),
		);
		assert.doesNotThrow(() =>
			assertChildModelNotGoogle("mystery-model", solParent),
		);
		assert.doesNotThrow(() => assertChildModelNotGoogle(undefined, {}));
	});

	it("refuses an inherited Google model in the child launch plan", async () => {
		const cwd = createTestDir();
		const options = {
			params: {
				name: "neon-scout",
				task: "Read one file.",
				title: "Neon scout",
				agent: "reviewer",
			},
			agentDefs: { extensions: "none" },
			parentCwd: cwd,
			parentSessionDir: join(cwd, "sessions"),
			parentModelRef: "google/gemini-4-neon",
			parentThinking: "low",
			modelRegistry: registry,
		};
		await assert.rejects(() => buildChildLaunchPlan(options), AGY_HINT);
		const plan = await buildChildLaunchPlan({
			...options,
			params: { ...options.params, model: OPUS },
		});
		assert.equal(plan.effectiveModel, OPUS);
	});

	it("refuses a timeout wrap-up continuation on a Google model", async () => {
		const running = {
			name: "neon-child",
			modelRef: "google/gemini-4-neon:low",
			launchMetadata: { model: "google/gemini-4-neon" },
		} as unknown as RunningSubagent;
		await assert.rejects(
			() =>
				restartSubagentForTimeoutWrapUp(running, {
					getShellReadyDelayMs: () => 0,
				}),
			AGY_HINT,
		);
	});

	it("refuses to resume a child persisted on a Google model", async () => {
		resetSpawnWidthForTest();
		const dir = createTestDir();
		const marker = join(dir, "started");
		const bin = writeExecutable(
			dir,
			"capture-pi",
			`#!/usr/bin/env bash\ntouch '${marker}'\n`,
		);
		const originalCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_SUBAGENT_PI_COMMAND = bin;
		try {
			const sessionFile = join(dir, "child.jsonl");
			writeFileSync(
				sessionFile,
				`${JSON.stringify({ type: "session", version: 3, id: "child", timestamp: new Date().toISOString(), cwd: dir })}\n`,
			);
			await writeSubagentLaunchMetadataEntryForTest(sessionFile, {
				version: 1,
				timestamp: new Date().toISOString(),
				name: "neon-child",
				agent: "scout",
				mode: "background",
				sessionMode: "lineage-only",
				autoExit: true,
				model: "google/gemini-4-neon",
				modelRef: "google/gemini-4-neon:low",
				parentClosePolicy: "terminate",
				async: true,
				denyTools: [],
				noContextFiles: false,
				noSession: false,
				agentConfigDir: dir,
				cwd: dir,
				boundarySystemPrompt: false,
			});
			await assert.rejects(
				() =>
					resumeSubagentSession(
						{ sessionFile, task: "Continue." },
						{
							isMuxAvailable: () => true,
							getShellReadyDelayMs: () => 0,
							watchBackgroundSubagent: async () => ({
								name: "",
								task: "",
								summary: "",
								exitCode: 0,
								elapsed: 0,
							}),
							watchSubagent: async () => ({
								name: "",
								task: "",
								summary: "",
								exitCode: 0,
								elapsed: 0,
							}),
							getWatcherSignal: (_running: any, controller: AbortController) =>
								controller.signal,
							startWidgetRefresh: () => {},
							getContextWindow: () => undefined,
							runningSubagents: new Map<string, any>(),
							modelRegistry: registry,
						},
					),
				AGY_HINT,
			);
			assert.equal(existsSync(marker), false);
			assert.equal(getLiveSlotCount(), 0);
		} finally {
			if (originalCommand == null) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalCommand;
		}
	});
});
