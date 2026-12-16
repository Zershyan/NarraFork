import { constants } from "node:fs";
import { lstat, mkdir, open, opendir, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	GIT_BRANCH_LIST_LIMIT,
	isValidGitBranchName,
	matchingRemoteName,
	upstreamBranchName,
} from "@shared/git-branches";
import {
	isValidWorkflowWorktreeName,
	isWorkflowBranchRef,
	WORKFLOW_ARCHIVE_DIR,
	WORKFLOW_LIMITS,
	WORKFLOW_WORKTREE_DIR,
	type WorkflowBranchOptions,
	type WorkflowBranchRef,
	type WorkflowDirectoryState,
	type WorkflowWorktreeInput,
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
import { PROJECT_PROMPT_FILENAMES } from "../lib/global-prompt-paths";
import { envWithAmbientProxy } from "../lib/net/proxy-env";
import { DEV_NULL } from "../lib/platform";
import { type SafeSpawnResult, safeSpawn } from "../lib/spawn";
import { gitWorkspaceIdentity } from "./git-workspace";
import { parseWorktreePorcelain, worktreeDirectoryName } from "./narrator-worktree-service";
import { revalidateLifecycleTarget, withLifecycleContext } from "./worktree-lifecycle-guard";

const READ_MS = 10_000;
const WRITE_MS = 90_000;
const METADATA_BYTES = 64 * 1024;
const LIST_BYTES = 1024 * 1024;
// 已有分支分两步检出；临时锁避免刷新提前发布会话。
const attachmentLockPrefix = "narrafork-workflow-attach:";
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
	attachmentRequestId?: string;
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

async function registrationFor(repo: WorkflowRepository, checkout: string) {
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
		return {
			path: registration,
			id: `${basename(registration)}:${info.dev}:${info.ino}:${info.birthtimeNs}`,
		};
	} catch (error) {
		if (["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? ""))
			return null;
		throw error;
	}
}

async function readAttachmentRequest(registration: string) {
	try {
		const lock = await readGitPointer(join(registration, "locked"));
		if (!lock.startsWith(attachmentLockPrefix)) return undefined;
		const requestId = lock.slice(attachmentLockPrefix.length);
		return /^[\w-]{16,128}$/u.test(requestId) ? requestId : undefined;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

async function listRepositoryWorktrees(repo: WorkflowRepository, signal: AbortSignal) {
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
	return entries;
}

async function readWorkflowRefRows(
	repo: WorkflowRepository,
	prefix: "refs/heads" | "refs/remotes",
	signal: AbortSignal,
	limit: number,
	sort: "refname" | "-committerdate",
) {
	const output = requireSuccess(
		await git(
			repo.cwd,
			[
				"for-each-ref",
				`--sort=${sort}`,
				`--count=${limit + 1}`,
				"--format=%(refname)%00%(symref)",
				prefix,
			],
			signal,
			{ maxBytes: LIST_BYTES },
		),
		"listing branches",
	);
	return output.trimEnd().split(/\r?\n/u).filter(Boolean);
}

function workflowBranchRefOf(row: string): WorkflowBranchRef | undefined {
	const [ref, symref] = row.split("\0");
	return symref === "" && isWorkflowBranchRef(ref) ? ref : undefined;
}

export async function listWorkflowBranches(
	repo: WorkflowRepository,
	signal: AbortSignal,
): Promise<WorkflowBranchOptions> {
	const [worktrees, local, remote] = await Promise.all([
		listRepositoryWorktrees(repo, signal),
		readWorkflowRefRows(repo, "refs/heads", signal, GIT_BRANCH_LIST_LIMIT, "refname"),
		readWorkflowRefRows(repo, "refs/remotes", signal, GIT_BRANCH_LIST_LIMIT, "refname"),
	]);
	const occupied = new Set(worktrees.map((entry) => entry.branch));
	const branches = [
		...local.slice(0, GIT_BRANCH_LIST_LIMIT),
		...remote.slice(0, GIT_BRANCH_LIST_LIMIT),
	].flatMap((row) => {
		const ref = workflowBranchRefOf(row);
		return ref ? [{ ref, checkedOut: occupied.has(ref) }] : [];
	});
	return {
		branches,
		truncated: local.length > GIT_BRANCH_LIST_LIMIT || remote.length > GIT_BRANCH_LIST_LIMIT,
	};
}

const namingDocs = [...PROJECT_PROMPT_FILENAMES, "CONTRIBUTING.md", ".github/CONTRIBUTING.md"];
const namingDocumentMaxBytes = 32 * 1024;
const namingRefSampleSize = 64;

async function readWorkflowNamingDocs(source: string, signal: AbortSignal) {
	// 从来源提交读普通文档对象，不跟随工作目录中的文件链接。
	const tree = requireSuccess(
		await git(source, ["ls-tree", "-l", "-z", "HEAD", "--", ...namingDocs], signal),
		"locating branch naming documents",
	);
	const blobs = new Map<string, string>();
	for (const entry of tree.split("\0")) {
		const match = /^100(?:644|755) blob ([\da-f]{40}|[\da-f]{64}) +([0-9]+)\t(.+)$/u.exec(entry);
		if (match && Number(match[2]) <= namingDocumentMaxBytes) blobs.set(match[3], match[1]);
	}
	return Promise.all(
		namingDocs.flatMap((filename) => {
			const blob = blobs.get(filename);
			return blob
				? [
						git(source, ["cat-file", "blob", blob], signal, {
							maxBytes: namingDocumentMaxBytes,
						}).then((result) => requireSuccess(result, "reading branch naming documents")),
					]
				: [];
		}),
	);
}

export async function readWorkflowBranchNamingEvidence(
	repo: WorkflowRepository,
	source: string,
	signal: AbortSignal,
) {
	const [local, tracked, remotes, documents] = await Promise.all([
		readWorkflowRefRows(repo, "refs/heads", signal, namingRefSampleSize, "-committerdate"),
		readWorkflowRefRows(repo, "refs/remotes", signal, namingRefSampleSize, "-committerdate"),
		git(repo.cwd, ["remote"], signal).then((result) =>
			requireSuccess(result, "listing remotes").trimEnd().split(/\r?\n/u).filter(Boolean),
		),
		readWorkflowNamingDocs(source, signal),
	]);
	const examples = [
		...local.slice(0, namingRefSampleSize).flatMap((row) => {
			const ref = workflowBranchRefOf(row);
			return ref?.startsWith("refs/heads/") ? [ref.slice("refs/heads/".length)] : [];
		}),
		...tracked.slice(0, namingRefSampleSize).flatMap((row) => {
			const ref = workflowBranchRefOf(row);
			if (!ref?.startsWith("refs/remotes/")) return [];
			const upstream = ref.slice("refs/remotes/".length);
			const remote = matchingRemoteName(remotes, upstream);
			const branch = remote && upstreamBranchName(upstream, remote);
			return branch ? [branch] : [];
		}),
	];
	return { documents, examples };
}

export async function availableWorkflowBranchName(
	repo: WorkflowRepository,
	candidate: string,
	signal: AbortSignal,
) {
	if (!isValidGitBranchName(candidate) || candidate === "HEAD")
		throw new ValidationError("Invalid Git branch name", "WORKFLOW_INVALID_BRANCH");
	const ignoreCase = process.platform === "win32" || process.platform === "darwin";
	const findRef = async (ref: string) =>
		requireSuccess(
			await git(
				repo.cwd,
				[
					"for-each-ref",
					"--count=1",
					"--format=%(refname)",
					...(ignoreCase ? ["--ignore-case"] : []),
					ref,
				],
				signal,
			),
			"checking branch availability",
		).trim();
	for (
		let index = candidate.indexOf("/");
		index !== -1;
		index = candidate.indexOf("/", index + 1)
	) {
		const parentRef = `refs/heads/${candidate.slice(0, index)}`;
		const found = await findRef(parentRef);
		if (ignoreCase ? found.toLowerCase() === parentRef.toLowerCase() : found === parentRef)
			throw workflowConflict(
				"A local branch occupies the requested namespace",
				"WORKFLOW_WORKTREE_EXISTS",
			);
	}
	for (let attempt = 1; attempt <= 8; attempt++) {
		const name = attempt === 1 ? candidate : `${candidate}-${attempt}`;
		if (!isValidGitBranchName(name)) break;
		if (!(await findRef(`refs/heads/${name}`))) return name;
	}
	throw workflowConflict("No available branch name in this namespace", "WORKFLOW_WORKTREE_EXISTS");
}

export async function listWorkflowCheckouts(repo: WorkflowRepository, signal: AbortSignal) {
	const worktreeDir = join(repo.cwd, WORKFLOW_WORKTREE_DIR);
	if (!(await realDirectory(worktreeDir))) return [];
	const archiveDir = join(worktreeDir, WORKFLOW_ARCHIVE_DIR);
	await realDirectory(archiveDir);
	const checkouts: WorkflowCheckout[] = [];
	for (const entry of await listRepositoryWorktrees(repo, signal)) {
		signal.throwIfAborted();
		const path = resolve(entry.path);
		if (entry.prunable || !contained(worktreeDir, path) || paths.equals(path, archiveDir)) continue;
		const registration = await registrationFor(repo, path);
		if (!registration) continue;
		const branch = entry.branch?.startsWith("refs/heads/") ? entry.branch.slice(11) : null;
		const attachmentRequestId = entry.locked
			? await readAttachmentRequest(registration.path)
			: undefined;
		checkouts.push({
			path,
			registration: registration.id,
			branch,
			label: branch ?? entry.head?.slice(0, 12) ?? "HEAD",
			locked: entry.locked,
			attachmentRequestId,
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

const commitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
type BranchSelection = Pick<
	WorkflowWorktreeInput,
	"branch" | "branchMode" | "baseRef" | "requestId" | "inheritConfig"
>;

export function workflowCheckoutReceipt(input: BranchSelection): string | undefined {
	return input.branchMode === "existing" || input.inheritConfig !== undefined
		? input.requestId
		: undefined;
}
async function exactBranchCommit(
	cwd: string,
	ref: WorkflowBranchRef,
	signal: AbortSignal,
	config: typeof EMPTY_CONFIG,
) {
	const exact = await git(cwd, ["show-ref", "--verify", "--hash", "--", ref], signal, { config });
	if (complete(exact) && exact.exitCode !== 0) {
		const exists = await git(cwd, ["show-ref", "--verify", "--quiet", "--", ref], signal, {
			config,
		});
		if (complete(exists) && exists.exitCode === 1) return null;
	}
	return requireSuccess(exact, "resolving the branch").trim();
}

async function checkoutExistingBranch(
	repo: WorkflowRepository,
	checkout: WorkflowCheckout,
	branch: string,
	signal: AbortSignal,
) {
	const { path, registration, attachmentRequestId } = checkout;
	await withLifecycleContext(
		[repo.cwd, path],
		async () => {
			const bound = await readWorkflowRepository(path, signal);
			const current = await registrationFor(repo, path);
			if (
				bound?.key !== repo.key ||
				current?.id !== registration ||
				(await readAttachmentRequest(current.path)) !== attachmentRequestId
			) {
				throw workflowConflict("New worktree registration changed", "WORKFLOW_GIT_PATH_CHANGED");
			}
			const config = await checkoutConfig(path, signal);
			await revalidateLifecycleTarget(path);
			signal.throwIfAborted();
			requireSuccess(
				await git(
					path,
					[
						"switch",
						"--no-guess",
						"--no-recurse-submodules",
						"--no-overwrite-ignore",
						"--",
						branch,
					],
					signal,
					{ config, write: true },
				),
				"checking out the existing branch",
			);
		},
		signal,
	);
}

export async function addWorkflowCheckout(
	repo: WorkflowRepository,
	source: string,
	input: BranchSelection,
	destination: string,
	signal: AbortSignal,
	beforeAdd: () => Promise<void>,
) {
	const { branch, branchMode, baseRef, requestId } = input;
	const receipt = workflowCheckoutReceipt(input);
	const worktreeDir = join(repo.cwd, WORKFLOW_WORKTREE_DIR);
	if (
		!paths.equals(dirname(destination), worktreeDir) ||
		!isValidWorkflowWorktreeName(basename(destination))
	) {
		throw new ValidationError("Invalid worktree directory name", "WORKFLOW_INVALID_WORKTREE_NAME");
	}
	const existing = branchMode === "existing";
	if (!isValidGitBranchName(branch) || branch === "HEAD") {
		throw new ValidationError("Invalid Git branch name", "WORKFLOW_INVALID_BRANCH");
	}
	if (baseRef !== undefined && (existing || !isWorkflowBranchRef(baseRef))) {
		throw new ValidationError("Invalid base branch", "WORKFLOW_INVALID_BASE_BRANCH");
	}
	const config = await checkoutConfig(repo.cwd, signal);
	const ref = `refs/heads/${branch}` as const;
	const branchCommit = await exactBranchCommit(repo.cwd, ref, signal, config);
	if (existing) {
		if (branchCommit === null) {
			throw workflowConflict("The local branch no longer exists", "WORKFLOW_BRANCH_MISSING");
		}
		if ((await listRepositoryWorktrees(repo, signal)).some((entry) => entry.branch === ref)) {
			throw workflowConflict("The branch is already checked out", "WORKFLOW_BRANCH_CHECKED_OUT");
		}
	} else if (branchCommit !== null) {
		throw workflowConflict("A local branch already has this name", "WORKFLOW_WORKTREE_EXISTS");
	}
	const from = existing ? ref : baseRef;
	const start =
		branchCommit ?? (baseRef ? await exactBranchCommit(repo.cwd, baseRef, signal, config) : "HEAD");
	if (start === null || (from && !commitId.test(start))) {
		throw workflowConflict(
			"The selected base branch has no valid commit",
			"WORKFLOW_INVALID_BASE_BRANCH",
		);
	}
	const startCwd = from ? repo.cwd : source;
	const startConfig = startCwd === repo.cwd ? config : await checkoutConfig(startCwd, signal);
	const commit = await git(
		startCwd,
		["rev-parse", "--verify", "--end-of-options", `${start}^{commit}`],
		signal,
		{ config: startConfig },
	);
	if (baseRef && complete(commit) && commit.exitCode !== 0) {
		throw workflowConflict(
			"The selected base branch has no valid commit",
			"WORKFLOW_INVALID_BASE_BRANCH",
		);
	}
	const sha = requireSuccess(commit, "resolving the starting commit").trim();
	if (!commitId.test(sha)) throw workflowConflict("Invalid source commit");
	signal.throwIfAborted();
	await realDirectory(worktreeDir, true);
	await withLifecycleContext(
		[repo.cwd, source, destination],
		async () => {
			await beforeAdd();
			signal.throwIfAborted();
			requireSuccess(
				await git(
					repo.cwd,
					[
						"worktree",
						"add",
						...(existing ? ["--detach"] : ["-b", branch]),
						...(receipt ? ["--lock", "--reason", `${attachmentLockPrefix}${receipt}`] : []),
						"--",
						destination,
						sha,
					],
					signal,
					{ config, write: true },
				),
				"creating the worktree",
			);
		},
		signal,
	);
	const findCheckout = async (expectedBranch: string | null) =>
		(await listWorkflowCheckouts(repo, signal)).find(
			(entry) => paths.equals(entry.path, destination) && entry.branch === expectedBranch,
		);
	let registration: string | undefined;
	if (existing) {
		const detached = await findCheckout(null);
		if (detached?.attachmentRequestId !== requestId) {
			throw workflowConflict("New worktree registration could not be verified");
		}
		registration = detached.registration;
		await checkoutExistingBranch(repo, detached, branch, signal);
	}
	const checkout = await findCheckout(branch);
	if (
		!checkout ||
		checkout.attachmentRequestId !== receipt ||
		(existing && registration !== checkout.registration)
	) {
		throw workflowConflict("New worktree registration could not be verified");
	}
	return checkout;
}

export async function unlockWorkflowAttachment(
	repo: WorkflowRepository,
	checkout: WorkflowCheckout,
	signal: AbortSignal,
) {
	const { path, registration, attachmentRequestId } = checkout;
	if (!attachmentRequestId) return;
	await withLifecycleContext(
		[repo.cwd, path],
		async () => {
			const current = await registrationFor(repo, path);
			if (
				current?.id !== registration ||
				(await readAttachmentRequest(current.path)) !== attachmentRequestId
			) {
				throw workflowConflict("Worktree attachment changed", "WORKFLOW_GIT_PATH_CHANGED");
			}
			await revalidateLifecycleTarget(path);
			signal.throwIfAborted();
			requireSuccess(
				await git(repo.cwd, ["worktree", "unlock", "--", path], signal, { write: true }),
				"unlocking the attached worktree",
			);
		},
		signal,
	);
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
