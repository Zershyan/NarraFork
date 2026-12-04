import type { AntigravityProbeState } from "@shared/antigravity";
import { acpConfigValues, type AcpConfigOption, findAcpConfigOption } from "./acp-protocol";
import { AgyAcpClient, AgyProtocolVersionError } from "./agy-client";

export interface AgyModelCatalogEntry {
	id: string;
	name: string;
}

export interface AgyCatalog {
	models: AgyModelCatalogEntry[];
	thoughtLevels: string[];
	currentModel?: string;
}

export type AgyProbe = {
	state: AntigravityProbeState;
	version?: string;
	catalog?: AgyCatalog;
};

const CATALOG_TTL = 60 * 60_000;
const FAILED_TTL = 15_000;
const EMPTY_MODELS: readonly AgyModelCatalogEntry[] = Object.freeze([]);
let generation = 0;
let cache: { executable: string; expiresAt: number; probe: AgyProbe } | undefined;
let inflight: { executable: string; generation: number; result: Promise<AgyProbe> } | undefined;

export function invalidateAgyModelCache(): void {
	generation++;
	cache = undefined;
}

export function extractCatalog(configOptions: AcpConfigOption[]): AgyCatalog {
	const model = findAcpConfigOption(configOptions, "model");
	const thought = findAcpConfigOption(configOptions, "thought_level");
	const models = new Map<string, AgyModelCatalogEntry>();
	for (const entry of acpConfigValues(model).slice(0, 128)) {
		if (typeof entry.value !== "string" || !entry.value || entry.value.length > 160) continue;
		models.set(entry.value, {
			id: entry.value,
			name: String(entry.name || entry.value).slice(0, 160),
		});
	}
	const thoughtLevels = [...new Set(acpConfigValues(thought).map((entry) => entry.value))].filter(
		(value) => ["low", "medium", "high", "xhigh"].includes(value),
	);
	return {
		models: [...models.values()],
		thoughtLevels,
		...(model?.currentValue ? { currentModel: model.currentValue } : {}),
	};
}

export function peekAgyProbe(executable?: string | null): AgyProbe {
	return executable && cache?.executable === executable ? cache.probe : { state: "not_checked" };
}

export function discoverAgyModels(
	executable: string,
	cwd: string,
	force = false,
): Promise<AgyProbe> {
	if (!force && cache?.executable === executable && cache.expiresAt > Date.now())
		return Promise.resolve(cache.probe);
	if (inflight) {
		if (inflight.generation === generation && inflight.executable === executable)
			return inflight.result;
		return inflight.result.then(() => discoverAgyModels(executable, cwd, force));
	}
	const started = generation;
	const result = probeAgy(executable, cwd)
		.then((probe) => {
			if (started === generation)
				cache = {
					executable,
					probe,
					expiresAt: Date.now() + (probe.state === "ready" ? CATALOG_TTL : FAILED_TTL),
				};
			return started === generation ? probe : ({ state: "not_checked" } as const);
		})
		.finally(() => {
			inflight = undefined;
		});
	inflight = { executable, generation: started, result };
	return result;
}

async function probeAgy(executable: string, cwd: string): Promise<AgyProbe> {
	const client = new AgyAcpClient({ executable, cwd });
	let probe: AgyProbe = { state: "unavailable" };
	let version: string | undefined;
	try {
		version = (await client.initialize()).agentInfo?.version;
		const session = await client.newSession(cwd);
		await client.closeSession(session.sessionId);
		const catalog = extractCatalog(session.configOptions);
		if (catalog.models.length) probe = { state: "ready", version, catalog };
	} catch (error) {
		probe = { state: classifyAgyProbeFailure(error), version };
	}
	try {
		await client.close();
	} catch {
		return { state: "unavailable", version };
	}
	return probe;
}

export function classifyAgyProbeFailure(
	error: unknown,
): "incompatible" | "login_required" | "unavailable" {
	if (error instanceof AgyProtocolVersionError) return "incompatible";
	if (
		error instanceof Error &&
		/authentication required|not logged in|not authenticated|sign in first/i.test(error.message)
	) {
		return "login_required";
	}
	return "unavailable";
}

export function cachedAgyModels(): readonly AgyModelCatalogEntry[] {
	return cache?.probe.catalog?.models ?? EMPTY_MODELS;
}

export function cachedAgyThoughtLevels(): string[] | undefined {
	return cache?.probe.catalog?.thoughtLevels;
}
