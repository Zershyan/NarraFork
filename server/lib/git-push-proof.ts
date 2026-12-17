import { isValidGitBranchName } from "@shared/git-branches";

const maxOutput = 32 * 1024;
const permittedFlags = new Set(["-u", "--set-upstream", "--porcelain", "--atomic", "--"]);

export function isObservableGitPush(command: string): boolean {
	const line = command.trim();
	if (line.length > 4096 || !/^git[ \t]+push(?:[ \t]+[\w./:@+-]+)*$/u.test(line)) return false;
	return line
		.split(/[ \t]+/u)
		.slice(2)
		.every((arg) => !arg.startsWith("-") || permittedFlags.has(arg));
}

export function gitPushEvidence(output: string): string | undefined {
	if (output.length > maxOutput) return;
	const refs = new Set<string>();
	for (const line of output.split(/\r?\n/u)) {
		const structured = /^[ *+]\trefs\/heads\/([^:\t]+):refs\/heads\/([^\t]+)\t([^\t]+)$/u.exec(
			line,
		);
		const plain =
			/^\s*[ *+]?\s*(\[new branch\]|[a-f\d]{4,64}\.{2,3}[a-f\d]{4,64})\s+(\S+) -> (\S+)\s*(?:\(forced update\))?$/u.exec(
				line,
			);
		const source = structured?.[1] ?? plain?.[2];
		const destination = structured?.[2] ?? plain?.[3];
		if (
			!source ||
			!destination ||
			!isValidGitBranchName(source) ||
			!isValidGitBranchName(destination)
		)
			continue;
		const commits = /^(?:[a-f\d]{4,64}\.{2,3})([a-f\d]{4,64})(?:\s|$)/u.exec(
			structured?.[3] ?? plain?.[1] ?? "",
		)?.[1];
		refs.add(`${source} → ${destination}${commits ? ` (${commits})` : ""}`);
		if (refs.size >= 8) break;
	}
	return refs.size ? [...refs].join("\n") : undefined;
}
