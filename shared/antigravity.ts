export const ANTIGRAVITY_PROVIDER = "antigravity";

export type AntigravityProbeState =
	| "not_checked"
	| "ready"
	| "login_required"
	| "incompatible"
	| "unavailable";

export function isAntigravityModel(model: string | null | undefined): boolean {
	return model?.startsWith(`${ANTIGRAVITY_PROVIDER}:`) ?? false;
}

export function isAntigravityToolInput(value: unknown): boolean {
	return (
		value !== null &&
		typeof value === "object" &&
		(value as { _agy?: { executor?: string } })._agy?.executor === "provider"
	);
}

export interface AntigravityPlanEntry {
	id: string;
	text: string;
	status: string;
}

export interface AntigravityChild {
	id: string;
	label?: string;
	status?: string;
}

export interface AntigravityActivity {
	mode?: string;
	plans?: Array<{ id: string; entries: AntigravityPlanEntry[] }>;
	children?: AntigravityChild[];
	compaction?: string;
	cost?: { amount: number; unit: string };
}
