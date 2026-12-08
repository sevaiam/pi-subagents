import type { AgentDefaults } from "../agents/definitions.ts";
import { splitModelRef } from "../agents/model-refs.ts";
import type { SubagentParamsInput } from "../types.ts";

/**
 * Models on these providers bill the user's Google API key. That key is for
 * orchestration only: Pi children never run on these providers. Gemini/Neon
 * delegation goes through the agy-task skill (subscription) instead.
 */
const GOOGLE_API_PROVIDERS = new Set(["google", "google-vertex"]);

interface ModelLookup {
	getAvailable(): Array<{ provider: string; id: string }>;
}

interface GoogleChildModelContext {
	parentModelRef?: string;
	modelRegistry?: ModelLookup;
	/** Where the child model came from; used only in the error text. */
	source?: string;
}

/** Providers the ref can run on; undefined when the provider cannot be determined. */
function getCandidateProviders(
	modelRef: string,
	modelRegistry: ModelLookup | undefined,
): string[] | undefined {
	const model = splitModelRef(modelRef).model.trim();
	const slash = model.indexOf("/");
	if (slash > 0) return [model.slice(0, slash)];
	let available: Array<{ provider: string; id: string }> = [];
	try {
		available = modelRegistry?.getAvailable() ?? [];
	} catch {
		return undefined;
	}
	const providers = available
		.filter((candidate) => candidate.id === model)
		.map((candidate) => candidate.provider);
	return providers.length > 0 ? providers : undefined;
}

function isGoogleApiProvider(provider: string | undefined): boolean {
	return (
		provider !== undefined &&
		GOOGLE_API_PROVIDERS.has(provider.trim().toLowerCase())
	);
}

function formatGoogleChildModelError(detail: string): string {
	return (
		`Error: ${detail} Pi subagents must not run on Google API models (providers google, google-vertex): ` +
		"the Google API key is for orchestration only. For Gemini/Neon work, use the agy-task skill " +
		"(~/.pi/agent/skills/agy-task/SKILL.md). Pass an explicit non-Google model (for example " +
		"anthropic/claude-opus-5-5) only if the user asked for one. No subagent was started."
	);
}

/**
 * Throw before any child starts when it would run on a Google API provider.
 * Fail closed when the parent runs on a Google provider and the child model
 * or its provider cannot be determined.
 */
export function assertChildModelNotGoogle(
	childModelRef: string | undefined,
	context: GoogleChildModelContext = {},
): void {
	const parentProvider = context.parentModelRef
		? getCandidateProviders(context.parentModelRef, undefined)?.[0]
		: undefined;
	const parentIsGoogle = isGoogleApiProvider(parentProvider);
	const model = childModelRef?.trim();
	if (!model) {
		if (parentIsGoogle) {
			throw new Error(
				formatGoogleChildModelError(
					`The child model cannot be determined while the parent runs on ${context.parentModelRef}.`,
				),
			);
		}
		return;
	}
	const source = context.source ? ` (${context.source})` : "";
	const providers = getCandidateProviders(model, context.modelRegistry);
	if (!providers) {
		if (parentIsGoogle) {
			throw new Error(
				formatGoogleChildModelError(
					`The provider of child model ${model}${source} cannot be determined while the parent runs on ${context.parentModelRef}.`,
				),
			);
		}
		return;
	}
	if (providers.some(isGoogleApiProvider)) {
		throw new Error(
			formatGoogleChildModelError(
				`Child model ${model}${source} runs on a Google API provider.`,
			),
		);
	}
}

/** Preflight for a tool launch: resolve the requested child model the same way the launch plan does. */
export function assertLaunchChildModelNotGoogle(
	params: Pick<SubagentParamsInput, "model">,
	agentDefs: Pick<AgentDefaults, "model"> | null,
	parent: {
		model?: { provider: string; id: string };
		modelRegistry?: ModelLookup;
	},
): void {
	const parentModelRef = parent.model
		? `${parent.model.provider}/${parent.model.id}`
		: undefined;
	const source = params.model
		? "requested model"
		: agentDefs?.model
			? "agent definition model"
			: "inherited from the parent";
	assertChildModelNotGoogle(
		params.model ?? agentDefs?.model ?? parentModelRef,
		{
			parentModelRef,
			modelRegistry: parent.modelRegistry,
			source,
		},
	);
}
