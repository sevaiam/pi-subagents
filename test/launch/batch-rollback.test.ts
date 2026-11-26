import { registerSubagentCoreTools, type SubagentToolRuntime } from "../../src/tools/subagent-tools.ts";
import { stopRunningSubagent } from "../../src/runtime/running-registry.ts";
import { getLiveSlotCount, resetSpawnWidthForTest } from "../../src/runtime/spawn-width.ts";
import { runningSubagents } from "../../src/runtime/state.ts";
import { resolveSpawnPolicy } from "../../src/spawn/policy.ts";
import type { RunningSubagent, SubagentResult } from "../../src/types.ts";
import { assert, describe, it } from "../support/index.ts";
import "../support/ambient-spawn-grant.ts";

describe("Partial-batch launch rollback and coordinator spawn policy", () => {
	it("stops already-launched children, releases all slots, and skips steer-back when a mid-batch child fails", async () => {
		resetSpawnWidthForTest();
		runningSubagents.clear();
		const stopped: string[] = [];
		const closedSurfaces: string[] = [];
		const steered: string[] = [];
		let tool: any;

		const runtime: SubagentToolRuntime = {
			loadAgentDefaults: () => ({ mode: "background", autoExit: true }),
			resolveEffectiveSessionMode: () => "standalone",
			resolveTaskSessionMode: () => "standalone",
			launchSubagent: async () => {
				throw new Error("unexpected interactive launch");
			},
			launchBackgroundSubagent: async (params) => {
				if (params.name === "second-reviewer") {
					throw new Error("simulated split/launch failure on child 2");
				}
				const running: RunningSubagent = {
					id: `id-${params.name}`,
					name: params.name,
					title: params.title ?? params.name,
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
					surface: `block:${params.name}`,
				};
				runningSubagents.set(running.id, running);
				return running;
			},
			watchSubagent: async () => ({ name: "", task: "", summary: "", exitCode: 0, elapsed: 0 }),
			watchBackgroundSubagent: (_running, signal) =>
				new Promise<SubagentResult>((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
				}),
			getWatcherSignal: (_running, controller) => controller.signal,
			wireSubagentSteerBack: (_pi, running) => {
				steered.push(running.name);
			},
			startWidgetRefresh: () => {},
			getLaunchedSubagentResult: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }) as any,
			stopRunningSubagent: async (running) => {
				stopped.push(running.name);
				await stopRunningSubagent(running, async (r) => {
					if (r.surface) closedSurfaces.push(r.surface);
				});
			},
			muxUnavailableResult: () => ({}),
		};

		registerSubagentCoreTools(
			{
				registerTool: (def: any) => {
					if (def.name === "subagent") tool = def;
				},
				getThinkingLevel: () => "medium",
			} as any,
			(name) => name === "subagent",
			runtime,
		);

		await assert.rejects(
			() =>
				tool.execute(
					"call-batch-fail",
					{
						children: [
							{ name: "zero-reviewer", title: "Review zero", agent: "reviewer", task: "Check A." },
							{ name: "first-reviewer", title: "Review one", agent: "reviewer", task: "Check B." },
							{ name: "second-reviewer", title: "Review two", agent: "reviewer", task: "Check C." },
							{ name: "third-reviewer", title: "Review three", agent: "reviewer", task: "Check D." },
						],
					},
					new AbortController().signal,
					undefined,
					{
						cwd: "/tmp",
						hasUI: false,
						sessionManager: { getSessionFile: () => undefined, getSessionId: () => "root-id", getLeafId: () => null },
					},
				),
			/simulated split\/launch failure on child 2/,
		);

		assert.deepEqual(stopped, ["first-reviewer", "zero-reviewer"]);
		assert.deepEqual(closedSurfaces, ["block:first-reviewer", "block:zero-reviewer"]);
		assert.deepEqual(steered, []);
		assert.equal(runningSubagents.size, 0);
		assert.equal(getLiveSlotCount(), 0);
	});

	it("enforces depth-1 read-only coordinator spawn whitelist and 7-way width cap", () => {
		const rootToCoordinator = resolveSpawnPolicy({
			callerAgent: null,
			targetAgent: "coordinator",
			callerBudget: null,
			callerSpawnable: true,
			targetSpawning: ["reviewer", "scout", "researcher", "delegate", "oracle"],
			targetSpawnDepth: 1,
			targetSpawnWidth: 7,
			targetVisibleTo: ["root"],
			envDepthCeiling: null,
			envWidthCeiling: null,
		});
		assert.equal(rootToCoordinator.allowed, true);
		assert.equal(rootToCoordinator.childBudget, 1);
		assert.equal(rootToCoordinator.effectiveWidth, 7);

		const coordinatorToReviewer = resolveSpawnPolicy({
			callerAgent: "coordinator",
			targetAgent: "reviewer",
			callerBudget: rootToCoordinator.childBudget,
			callerSpawnable: rootToCoordinator.spawnableAgents,
			targetSpawning: false,
			targetSpawnDepth: undefined,
			targetSpawnWidth: undefined,
			targetVisibleTo: ["all"],
			envDepthCeiling: null,
			envWidthCeiling: rootToCoordinator.effectiveWidth,
		});
		assert.equal(coordinatorToReviewer.allowed, true);
		assert.equal(coordinatorToReviewer.childBudget, null);

		const coordinatorToWorker = resolveSpawnPolicy({
			callerAgent: "coordinator",
			targetAgent: "worker",
			callerBudget: rootToCoordinator.childBudget,
			callerSpawnable: rootToCoordinator.spawnableAgents,
			targetSpawning: false,
			targetSpawnDepth: undefined,
			targetSpawnWidth: undefined,
			targetVisibleTo: ["all"],
			envDepthCeiling: null,
			envWidthCeiling: rootToCoordinator.effectiveWidth,
		});
		assert.equal(coordinatorToWorker.allowed, false);
		assert.equal(coordinatorToWorker.failingSide, "whitelist");

		const grandchildSpawn = resolveSpawnPolicy({
			callerAgent: "reviewer",
			targetAgent: "scout",
			callerBudget: 0,
			callerSpawnable: true,
			targetSpawning: false,
			targetSpawnDepth: undefined,
			targetSpawnWidth: undefined,
			targetVisibleTo: ["all"],
			envDepthCeiling: null,
			envWidthCeiling: 7,
		});
		assert.equal(grandchildSpawn.allowed, false);
		assert.equal(grandchildSpawn.failingSide, "budget");
	});
});
