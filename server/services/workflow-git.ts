import { constants } from "node:fs";
import { lstat, mkdir, open, opendir, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	isValidWorkflowWorktreeName,
	WORKFLOW_ARCHIVE_DIR,
	WORKFLOW_LIMITS,
	WORKFLOW_WORKTREE_DIR,
	type WorkflowDirectoryState,
} from "@shared/workflow";
import { localPathSemantics as paths } from "../lib/agent/execution/path-semantics";
import { AppError, ValidationError } from "../lib/errors";
import {
	cleanGitEnv,
	ensureConfigOverridesHonored,
	GIT_NO_EXEC_CONFIG,
	gitConfigEnv,
	PROGRAM_CONFIG_QUERY,
	parseProgramConfig,
	untrustedProgramOverrides,
} from "../lib/git-exec-hardening";
import { envWithAmbientProxy } from "../lib/net/proxy-env";
import { DEV_NULL } from "../lib/platform";
import { type SafeSpawnResult, safeSpawn } from "../lib/spawn";
import { gitWorkspaceIdentity } from "./git-workspace";
import { parseWorktreePorcelain, worktreeDirectoryName } from "./narrator-worktree-service";

const READ_MS = 10_000;
const WRITE_MS = 90_000;
const METADATA_BYTES = 64 * 1024;
const LIST_BYTES = 1024 * 1024;
const EMPTY_CONFIG = [...GIT_NO_EXEC_CONFIG, ["core.attributesFile", DEV_NULL] as const];

export interface WorkflowRepository {
	cwd: string;
	gitDir: string;
	key: string;
}

export interface WorkflowCheckout {
	path: string;
	registration: string;
	branch: string | null;
	label: string;
	locked: boolean;
	archived: boolean;
}

export function workflowConflict(message: string, code = "WORKFLOW_CONFLICT"): AppError {
	return new AppError(message, 409, code);
}

export function requireWorkflowDevice(deviceId?: string): void {
	if (deviceId && deviceId !== "local") {
		throw workflowConflict("Workflows require a local execution device", "WORKFLOW_UNSUPPORTED");
	}
}

function gitEnv(config: ReadonlyArray<readonly [string, string]>, network = false) {
	return {
		...cleanGitEnv(network ? envWithAmbientProxy({}) : process.env, { configFiles: false }),
		...gitConfigEnv(config),
		GIT_CONFIG_GLOBAL: DEV_NULL,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
		GIT_ASKPASS: undefined,
		SSH_ASKPASS: undefined,
		SSH_ASKPASS_REQUIRE: "never",
		GIT_SSH: undefined,
		GIT_SSH_VARIANT: "ssh",
		GIT_SSH_COMMAND: `ssh -F ${DEV_NULL} -oBatchMode=yes -oStrictHostKeyChecking=yes`,
		GIT_ALLOW_PROTOCOL: network ? "https:ssh" : "",
		GIT_NO_LAZY_FETCH: network ? undefined : "1",
		LANG: "C",
		LC_ALL: "C",
	};
}

function git(
	cwd: string,
	args: string[],
	signal: AbortSignal,
	options: {
		write?: boolean;
		network?: boolean;
		config?: typeof EMPTY_CONFIG;
		maxBytes?: number;
	} = {},
) {
	return safeSpawn({
		cmd: ["git", "--no-optional-locks", "-C", cwd, ...args],
		env: gitEnv(options.config ?? EMPTY_CONFIG, options.network),
		signal,
		timeout: options.write ? WRITE_MS : READ_MS,
		maxOutputBytes: options.maxBytes ?? METADATA_BYTES,
		killProcessTree: true,
	});
}

function complete(result: SafeSpawnResult): boolean {
	return !result.terminationReason && !result.stdoutTruncated && !result.stderrTruncated;
}

function requireSuccess(result: SafeSpawnResult, operation: string): string {
	if (!complete(result) || result.exitCode !== 0) {
		throw workflowConflict(`Git could not complete ${operation}`, "WORKFLOW_GIT_FAILED");
	}
	return result.stdout;
}

async function checkoutConfig(cwd: string, signal: AbortSignal) {
	await ensureConfigOverridesHonored();
	const result = await git(cwd, [...PROGRAM_CONFIG_QUERY], signal);
	if (complete(result) && result.exitCode === 1 && !result.stdout) return EMPTY_CONFIG;
	const programs = parseProgramConfig(requireSuccess(result, "repository configuration check"));
	return [...EMPTY_CONFIG, ...untrustedProgramOverrides(programs)];
}

export async function canonicalWorkflowDirectory(cwd: string): Promise<string | null> {
	if (!isAbsolute(cwd) || /[\0\r\n]/u.test(cwd)) return null;
	try {
		const target = await realpath(cwd);
		return (await lstat(target)).isDirectory() ? target : null;
	} catch (error) {
		if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
		throw error;
	}
}

export async function directoryIsEmpty(cwd: string): Promise<boolean> {
	const directory = await opendir(cwd);
	try {
		return (await directory.read()) === null;
	} finally {
		await directory.close();
	}
}

export async function readWorkflowRepository(
	cwd: string,
	signal: AbortSignal,
): Promise<WorkflowRepository | null> {
	await ensureConfigOverridesHonored();
	const result = await git(
		cwd,
		[
			"rev-parse",
			"--is-inside-work-tree",
			"--path-format=absolute",
			"--show-toplevel",
			"--git-common-dir",
		],
		signal,
	);
	signal.throwIfAborted();
	if (complete(result) && result.exitCode !== 0 && /not a git repository/iu.test(result.stderr))
		return null;
	if (complete(result) && result.stdout.startsWith("false\n")) return null;
	const [inside, root, common, ...extra] = requireSuccess(result, "repository detection")
		.trimEnd()
		.split(/\r?\n/u);
	if (inside !== "true" || !root || !common || extra.length) return null;
	if (!paths.equals(await realpath(root), cwd)) return null;
	const gitDir = await realpath(common);
	return { cwd, gitDir, key: gitWorkspaceIdentity({ deviceId: "local", paths }, gitDir) };
}

export async function inspectWorkflowDirectory(
	input: string,
	signal: AbortSignal,
): Promise<{ cwd: string | null; state: WorkflowDirectoryState; repo?: WorkflowRepository }> {
	const cwd = await canonicalWorkflowDirectory(input);
	if (!cwd) return { cwd: null, state: "not_directory" };
	if (await directoryIsEmpty(cwd)) return { cwd, state: "empty" };
	const repo = await readWorkflowRepository(cwd, signal);
	return repo ? { cwd, state: "repository", repo } : { cwd, state: "not_repository" };
}

export function validateWorkflowGitUrl(input: string): string {
	const scp = /^([a-zA-Z0-9._-]+)@([a-zA-Z0-9][a-zA-Z0-9.-]*):([a-zA-Z0-9_/.~@+-]+)$/u;
	if (scp.test(input)) return input;
	try {
		const url = new URL(input);
		if (
			(url.protocol === "https:" || url.protocol === "ssh:") &&
			url.hostname &&
			url.pathname !== "/" &&
			url.pathname &&
			!url.password &&
			!url.search &&
			!url.hash &&
			(url.protocol === "ssh:" || !url.username)
		)
			return url.href;
	} catch {
		// 输入只允许不可执行的远端地址。
	}
	throw new ValidationError(
		"Use an HTTPS or SSH Git URL without embedded credentials",
		"WORKFLOW_INVALID_GIT_URL",
	);
}

export async function cloneWorkflowRepository(
	cwd: string,
	url: string,
	signal: AbortSignal,
	beforeClone: () => Promise<void>,
) {
	const safeUrl = validateWorkflowGitUrl(url);
	await ensureConfigOverridesHonored();
	if (!(await directoryIsEmpty(cwd))) {
		throw workflowConflict("Cloning requires an empty directory", "WORKFLOW_CLONE_REQUIRES_EMPTY");
	}
	await beforeClone();
	signal.throwIfAborted();
	requireSuccess(
		await git(
			cwd,
			[
				"-c",
				"http.followRedirects=false",
				"clone",
				"--no-local",
				"--template=",
				"--no-recurse-submodules",
				"--",
				safeUrl,
				".",
			],
			signal,
			{ write: true, network: true },
		),
		"cloning",
	);
	const repo = await readWorkflowRepository(cwd, signal);
	if (!repo) throw workflowConflict("Clone did not produce a working tree", "WORKFLOW_GIT_FAILED");
	return repo;
}

async function realDirectory(path: string, create = false): Promise<boolean> {
	if (create) {
		await mkdir(path).catch((error) => {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		});
	}
	const info = await lstat(path).catch((error) => {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	});
	if (!info) return false;
	if (!info.isDirectory() || !paths.equals(await realpath(path), path))
		throw workflowConflict(
			"Workflow directory must not be a symlink or junction",
			"WORKFLOW_GIT_PATH_CHANGED",
		);
	return true;
}

function contained(parent: string, path: string) {
	const child = relative(parent, path);
	return !!child && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

async function readGitPointer(path: string): Promise<string> {
	if (!(await lstat(path)).isFile()) throw new Error("Invalid Git pointer");
	const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	try {
		const bytes = Buffer.alloc(4097);
		const { bytesRead } = await handle.read(bytes);
		if (bytesRead > 4096) throw new Error("Git pointer is too large");
		return bytes.toString("utf8", 0, bytesRead).trimEnd();
	} finally {
		await handle.close();
	}
}

async function registrationFor(repo: WorkflowRepository, checkout: string): Promise<string | null> {
	const pointerPath = join(checkout, ".git");
	try {
		if (!paths.equals(await realpath(checkout), checkout)) return null;
		const pointer = await readGitPointer(pointerPath);
		if (!pointer.startsWith("gitdir: ")) return null;
		const registration = resolve(checkout, pointer.slice(8));
		const registrationParent = join(repo.gitDir, "worktrees");
		if (!paths.equals(dirname(registration), registrationParent)) return null;
		if (!paths.equals(await realpath(registration), registration)) return null;
		const backlink = await readGitPointer(join(registration, "gitdir"));
		if (!paths.equals(resolve(registration, backlink), pointerPath)) return null;
		const info = await stat(registration, { bigint: true });
		return `${basename(registration)}:${info.dev}:${info.ino}:${info.birthtimeNs}`;
	} catch (error) {
		if (["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? ""))
			return null;
		throw error;
	}
}

export async function listWorkflowCheckouts(repo: WorkflowRepository, signal: AbortSignal) {
	const worktreeDir = join(repo.cwd, WORKFLOW_WORKTREE_DIR);
	if (!(await realDirectory(worktreeDir))) return [];
	const archiveDir = join(worktreeDir, WORKFLOW_ARCHIVE_DIR);
	await realDirectory(archiveDir);
	const result = await git(repo.cwd, ["worktree", "list", "--porcelain", "-z"], signal, {
		maxBytes: LIST_BYTES,
	});
	const { entries, truncated } = parseWorktreePorcelain(
		requireSuccess(result, "reading worktrees"),
		false,
		1024,
	);
	if (truncated)
		throw workflowConflict("Git worktree inventory exceeded its budget", "WORKFLOW_LIMIT");
	const checkouts: WorkflowCheckout[] = [];
	for (const entry of entries) {
		signal.throwIfAborted();
		const path = resolve(entry.path);
		if (entry.prunable || !contained(worktreeDir, path) || paths.equals(path, archiveDir)) continue;
		const registration = await registrationFor(repo, path);
		if (!registration) continue;
		const branch = entry.branch?.startsWith("refs/heads/") ? entry.branch.slice(11) : null;
		checkouts.push({
			path,
			registration,
			branch,
			label: branch ?? entry.head?.slice(0, 12) ?? "HEAD",
			locked: entry.locked,
			archived: contained(archiveDir, path),
		});
		if (checkouts.length >= WORKFLOW_LIMITS.members) {
			throw workflowConflict("Workflow worktree limit reached", "WORKFLOW_LIMIT");
		}
	}
	return checkouts;
}

export function workflowCheckoutPath(repo: WorkflowRepository, branch: string, name?: string) {
	if (name !== undefined && !isValidWorkflowWorktreeName(name)) {
		throw new ValidationError("Invalid worktree directory name", "WORKFLOW_INVALID_WORKTREE_NAME");
	}
	return join(repo.cwd, WORKFLOW_WORKTREE_DIR, name ?? worktreeDirectoryName(branch));
}

export async function addWorkflowCheckout(
	repo: WorkflowRepository,
	source: string,
	branch: string,
	destination: string,
	signal: AbortSignal,
	beforeAdd: () => Promise<void>,
) {
	const worktreeDir = join(repo.cwd, WORKFLOW_WORKTREE_DIR);
	if (
		!paths.equals(dirname(destination), worktreeDir) ||
		!isValidWorkflowWorktreeName(basename(destination))
	) {
		throw new ValidationError("Invalid worktree directory name", "WORKFLOW_INVALID_WORKTREE_NAME");
	}
	const sourceConfig = await checkoutConfig(source, signal);
	const config = source === repo.cwd ? sourceConfig : await checkoutConfig(repo.cwd, signal);
	const existing = await git(
		repo.cwd,
		["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
		signal,
		{ config },
	);
	if (complete(existing) && existing.exitCode === 0)
		throw workflowConflict("A local branch already has this name", "WORKFLOW_WORKTREE_EXISTS");
	if (!complete(existing) || existing.exitCode !== 1)
		requireSuccess(existing, "checking the branch name");
	const sha = requireSuccess(
		await git(source, ["rev-parse", "--verify", "HEAD^{commit}"], signal, { config: sourceConfig }),
		"resolving the starting commit",
	).trim();
	if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(sha))
		throw workflowConflict("Invalid source commit");
	await realDirectory(worktreeDir, true);
	await beforeAdd();
	signal.throwIfAborted();
	requireSuccess(
		await git(repo.cwd, ["worktree", "add", "-b", branch, "--", destination, sha], signal, {
			config,
			write: true,
		}),
		"creating the worktree",
	);
	const checkout = (await listWorkflowCheckouts(repo, signal)).find(
		(entry) => paths.equals(entry.path, destination) && entry.branch === branch,
	);
	if (!checkout) throw workflowConflict("New worktree registration could not be verified");
	return checkout;
}

export async function archiveWorkflowCheckout(
	repo: WorkflowRepository,
	checkout: WorkflowCheckout,
	destination: string,
	signal: AbortSignal,
) {
	if (checkout.locked || checkout.archived) throw workflowConflict("Git worktree cannot be moved");
	await realDirectory(join(repo.cwd, WORKFLOW_WORKTREE_DIR, WORKFLOW_ARCHIVE_DIR), true);
	const config = await checkoutConfig(repo.cwd, signal);
	requireSuccess(
		await git(repo.cwd, ["worktree", "move", "--", checkout.path, destination], signal, {
			config,
			write: true,
		}),
		"archiving the worktree",
	);
	const moved = (await listWorkflowCheckouts(repo, signal)).find(
		(entry) =>
			entry.registration === checkout.registration && paths.equals(entry.path, destination),
	);
	if (!moved?.archived)
		throw workflowConflict("Archived worktree registration could not be verified");
	return moved;
}

export async function removeWorkflowCheckout(
	repo: WorkflowRepository,
	checkout: WorkflowCheckout,
	signal: AbortSignal,
) {
	if (checkout.locked || !checkout.archived)
		throw workflowConflict("Only unlocked archived worktrees can be removed");
	const config = await checkoutConfig(checkout.path, signal);
	const status = requireSuccess(
		await git(
			checkout.path,
			["status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignored=matching"],
			signal,
			{ config },
		),
		"checking the archived worktree",
	);
	if (status)
		throw workflowConflict(
			"Archived worktree contains local files or changes",
			"WORKFLOW_WORKTREE_DIRTY",
		);
	requireSuccess(
		await git(repo.cwd, ["worktree", "remove", "--", checkout.path], signal, {
			config: await checkoutConfig(repo.cwd, signal),
			write: true,
		}),
		"removing the worktree",
	);
	if (await canonicalWorkflowDirectory(checkout.path))
		throw workflowConflict("Worktree removal could not be verified");
}

export async function ensureWorkflowIgnore(repo: WorkflowRepository) {
	const info = join(repo.gitDir, "info");
	await realDirectory(info, true);
	const exclude = join(info, "exclude");
	const entry = await lstat(exclude).catch((error) => {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	});
	if (
		entry &&
		(!entry.isFile() || entry.nlink !== 1 || !paths.equals(await realpath(exclude), exclude))
	) {
		throw workflowConflict("Git exclude file is not a regular file", "WORKFLOW_GIT_PATH_CHANGED");
	}
	const handle = await open(
		exclude,
		constants.O_RDWR |
			constants.O_APPEND |
			(constants.O_NOFOLLOW ?? 0) |
			(entry ? 0 : constants.O_CREAT | constants.O_EXCL),
		0o600,
	);
	try {
		const actual = await handle.stat();
		if (
			!actual.isFile() ||
			actual.nlink !== 1 ||
			(entry && (actual.ino !== entry.ino || actual.dev !== entry.dev))
		) {
			throw workflowConflict("Git exclude file changed", "WORKFLOW_GIT_PATH_CHANGED");
		}
		const buffer = Buffer.alloc(METADATA_BYTES + 1);
		const { bytesRead } = await handle.read(buffer);
		if (bytesRead > METADATA_BYTES) throw workflowConflict("Git exclude file exceeded its budget");
		const text = buffer.toString("utf8", 0, bytesRead);
		if (!text.split(/\r?\n/u).includes(".worktree/")) await handle.writeFile("\n.worktree/\n");
	} finally {
		await handle.close();
	}
}
