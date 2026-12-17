import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import {
	WORKFLOW_WORKTREE_DIR,
	type WorkflowBranchRef,
	type WorkflowGraph,
	type WorkflowWorktreeInput,
	type WorkflowWorktreeTask,
	type WorkflowWorktreeTaskInput,
} from "@shared/workflow";
import { count, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { db } from "../db";
import {
	narratorMessageRefs,
	narrators,
	specNamespaces,
	users,
	workflowContextSummaries,
	workflowMembers,
	workflowPresets,
	workflowWorktreeTasks,
} from "../db/schema";
import * as agent from "../lib/agent";
import { AppError } from "../lib/errors";
import { generateId } from "../lib/id";
import {
	DISABLED_TOOLS_TRAIT_PREFIX,
	getDisabledToolSet,
	upsertEncodedTrait,
} from "../lib/narrator-custom-traits";
import { settings } from "../lib/settings";
import { safeSpawn } from "../lib/spawn";
import { workflowRoutes } from "../routes/workflows";
import { drainCommunicationWork } from "./agent-runtime/async-work";
import { TEAM_SOP_CLOSE, TEAM_SOP_OPEN } from "./behavior-fence-sop";
import { transitionNarratorArchiveGroup } from "./narrator-archive";
import { listCommunicationTargets } from "./narrator-communication/reader";
import { communicationReachableTx } from "./narrator-communication/store";
import { narratorService } from "./narrator-service";
import { persistTitle } from "./narrator-title";
import { OUTLINE_BEHAVIOR_ALIAS, OUTLINE_TASKS_PAGE_ALIAS } from "./outline/model";
import { outlineStore } from "./outline/store";
import { writeOutline } from "./outline/write";
import { specIndexSid } from "./plugin-spec-compat";
import { parseSpecTasksDocument, serializeSpecTasksDocument } from "./spec-task-service";
import { readSpecFile, readSpecFileContentIfExists, writeSpecFile } from "./spec-vfs-service";
import { findBehaviorPage } from "./task-source/outline-behavior";
import { pluginRulesSid } from "./task-source/outline-plugin-rules";
import {
	inspectWorkflowDirectory,
	listWorkflowCheckouts,
	readWorkflowRepository,
	validateWorkflowGitUrl,
} from "./workflow-git";
import {
	changeWorkflowNavigation,
	mutateWorkflowGraph,
	readWorkflowGraph,
	readWorkflowNavigation,
} from "./workflow-graph";
import {
	claimWorkflowOperation,
	failWorkflowOperation,
	workflowProposal,
} from "./workflow-operations";
import {
	addWorkflowWorktree,
	changeWorkflowWorktree,
	createWorkflow,
	readWorkflowBranches,
	refreshWorkflow,
	suggestWorkflowWorktreeBranch,
} from "./workflow-service";
import {
	changeWorkflowDuties,
	readWorkflowDuties,
	readWorkflowPresets,
	saveWorkflowPreset,
} from "./workflow-settings";
import {
	changeWorkflowSummary,
	readWorkflowSummary,
	startWorkflowSummaryQueue,
	stopWorkflowSummaryQueue,
} from "./workflow-summary";
import {
	startWorkflowWorktreeQueue,
	stopWorkflowWorktreeQueue,
	wakeWorkflowWorktreeQueue,
	workflowWorktreeQueueEpoch,
} from "./workflow-worktree-task-queue";
import {
	enqueueWorkflowWorktreeTask,
	listWorkflowWorktreeTasks,
	readWorkflowWorktreeTask,
	retryWorkflowWorktreeTask,
} from "./workflow-worktree-tasks";
import { generateWorktreeBranchName, WorktreeBranchNameError } from "./worktree-branch-naming";

const signal = () => AbortSignal.timeout(20_000);
const workspaceDir = join(process.cwd(), ".narrafork");
let parent: string;
let repoPath: string;
let actor: { userId: string; isAdmin: boolean };

async function git(cwd: string, ...args: string[]) {
	const result = await safeSpawn({
		cmd: ["git", "-C", cwd, ...args],
		timeout: 5000,
		maxOutputBytes: 8192,
	});
	if (result.exitCode !== 0) throw new Error(result.stderr);
	return result.stdout.trim();
}

beforeEach(async () => {
	await mkdir(workspaceDir, { recursive: true });
	parent = await realpath(await mkdtemp(join(workspaceDir, "test-workflow-")));
	repoPath = join(parent, "project");
	await mkdir(repoPath);
	await git(repoPath, "init", "-q", "-b", "main");
	await git(
		repoPath,
		"-c",
		"user.email=test@example.invalid",
		"-c",
		"user.name=Test",
		"commit",
		"-q",
		"--allow-empty",
		"-m",
		"initial",
	);
	actor = { userId: generateId(), isAdmin: false };
	db.insert(users)
		.values({
			id: actor.userId,
			username: actor.userId,
			passwordHash: "unused",
			role: "user",
			createdAt: new Date().toISOString(),
		})
		.run();
});

afterEach(async () => {
	stopWorkflowSummaryQueue();
	stopWorkflowWorktreeQueue();
	await drainCommunicationWork();
	if (parent) await rm(parent, { recursive: true, force: true });
});

function workflowApiAs(principal = actor) {
	const app = new Hono();
	app.use("*", async (c, next) => {
		c.set("user", {
			sub: principal.userId,
			role: principal.isAdmin ? "admin" : "user",
			iat: 0,
			exp: 0,
		});
		await next();
	});
	app.onError((error, c) => {
		if (!(error instanceof AppError)) throw error;
		return c.json({ code: error.code }, error.statusCode as ContentfulStatusCode);
	});
	app.route("/", workflowRoutes);
	return app;
}

function patchPresetAs(principal: typeof actor, path = "/presets/global") {
	const app = workflowApiAs(principal);
	return (id: string, body: unknown) =>
		app.request(`${path}/${id}`, {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
}

const summaryState = (rootId: string, childId: string) =>
	readWorkflowSummary(rootId, childId, actor);
const summaryRefs = (childId: string) =>
	db.select().from(narratorMessageRefs).where(eq(narratorMessageRefs.narratorId, childId)).all();
const say = (id: string, text: string) =>
	narratorService.persistUserMessage(id, text, [{ type: "text", text }]);

async function waitForSummary(rootId: string, childId: string, status: "succeeded" | "failed") {
	const deadline = Date.now() + 5_000;
	while (Date.now() < deadline) {
		const state = summaryState(rootId, childId);
		if (state?.status === status) return state;
		await Bun.sleep(20);
	}
	throw new Error(`摘要没有进入 ${status}：${JSON.stringify(summaryState(rootId, childId))}`);
}

describe("工作流 Git 生命周期", () => {
	test("目录规则只接受空目录配地址或现有 Git 根", async () => {
		const empty = join(parent, "empty");
		const nested = join(repoPath, "nested");
		const nonGit = join(parent, "non-git");
		for (const name of [empty, nested, nonGit]) await mkdir(name);
		for (const name of [nested, nonGit]) await writeFile(join(name, ".hidden"), "data");
		expect((await inspectWorkflowDirectory(empty, signal())).state).toBe("empty");
		expect((await inspectWorkflowDirectory(repoPath, signal())).state).toBe("repository");
		expect((await inspectWorkflowDirectory(nested, signal())).state).toBe("not_repository");
		expect((await inspectWorkflowDirectory(nonGit, signal())).state).toBe("not_repository");
		await expect(
			createWorkflow({ cwd: empty, requestId: generateId() }, actor, signal()),
		).rejects.toMatchObject({ code: "WORKFLOW_REPOSITORY_REQUIRED" });
		await expect(
			createWorkflow(
				{ cwd: repoPath, gitUrl: "https://example.invalid/x.git", requestId: generateId() },
				actor,
				signal(),
			),
		).rejects.toMatchObject({ code: "WORKFLOW_CLONE_REQUIRES_EMPTY" });
		await expect(
			createWorkflow(
				{ cwd: repoPath, deviceId: "remote", requestId: generateId() },
				actor,
				signal(),
			),
		).rejects.toMatchObject({ code: "WORKFLOW_UNSUPPORTED" });
		for (const url of [
			"ext::program",
			"file:///secret",
			"https://user:secret@example.invalid/x.git",
			"http://example.invalid/x.git",
		]) {
			expect(() => validateWorkflowGitUrl(url)).toThrow();
		}
		expect(validateWorkflowGitUrl("git@example.invalid:team/project.git")).toBe(
			"git@example.invalid:team/project.git",
		);
	}, 25_000);

	test("克隆失败且目录仍为空时，不发布会话并允许用新请求重试", async () => {
		const empty = join(parent, "clone");
		await mkdir(empty);
		using blocker = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: () => new Response(null, { status: 503 }),
		});
		const input = {
			cwd: empty,
			gitUrl: `https://127.0.0.1:${blocker.port}/repo.git`,
			requestId: generateId(),
		};
		await expect(createWorkflow(input, actor, signal())).rejects.toMatchObject({
			code: "WORKFLOW_GIT_FAILED",
		});
		expect(await readdir(empty)).toEqual([]);
		await expect(createWorkflow(input, actor, signal())).rejects.toMatchObject({
			code: "WORKFLOW_REQUEST_FAILED",
		});
		await expect(
			createWorkflow({ ...input, requestId: generateId() }, actor, signal()),
		).rejects.toMatchObject({ code: "WORKFLOW_GIT_FAILED" });
	}, 25_000);

	test("发现既有工作树后，改名同步流图与导航，外部迁移不改会话标题", async () => {
		const directory = join(repoPath, ".worktree");
		await mkdir(directory);
		await mkdir(join(directory, "not-git"));
		const original = join(directory, "opaque-name");
		await git(repoPath, "worktree", "add", "-b", "feature/existing", original);
		const rootInput = { cwd: repoPath, title: "工作流", requestId: generateId() };
		const root = await createWorkflow(rootInput, actor, signal());
		expect(await createWorkflow(rootInput, actor, signal())).toEqual(root);
		const graph = await refreshWorkflow(root.id, actor, signal(), true);
		const child = graph.nodes.find((node) => node.role === "worktree");
		if (!child) throw new Error("Missing discovered workflow child");
		expect(child.title).toBe("feature/existing");
		expect(readWorkflowNavigation([root.id], actor)[0]?.children).toEqual([
			{ id: child.id, title: "feature/existing", status: "idle" },
		]);
		expect((await refreshWorkflow(root.id, actor, signal(), true)).nodes).toEqual(graph.nodes);
		const renamed = "现有会话的自定义标题";
		expect(await persistTitle(child.id, renamed)).toBe(true);
		expect(readWorkflowGraph(root.id, actor).nodes).toContainEqual({
			...child,
			title: renamed,
			canRename: true,
		});
		expect(readWorkflowNavigation([root.id], actor)[0]?.children).toEqual([
			{ id: child.id, title: renamed, status: "idle" },
		]);
		const moved = join(directory, "moved");
		await git(repoPath, "worktree", "move", original, moved);
		const refreshed = await refreshWorkflow(root.id, actor, signal(), true);
		expect(refreshed.nodes.find((node) => node.id === child.id)).toEqual({
			...child,
			title: renamed,
		});
		const row = db
			.select({ cwd: narrators.cwd, revision: narrators.workspaceRevision })
			.from(narrators)
			.where(eq(narrators.id, child.id))
			.get();
		expect(row).toEqual({ cwd: await realpath(moved), revision: 1 });
		db.update(narrators)
			.set({ ownerUserId: null, visibility: "public" })
			.where(eq(narrators.id, child.id))
			.run();
		expect(readWorkflowGraph(root.id, actor).nodes).toContainEqual({
			...child,
			title: renamed,
			canRename: false,
			canEdit: false,
		});
	}, 25_000);

	test("高级命名分别写入 Git 分支、实际目录和会话标题，并拒绝非法或已占用目录", async () => {
		const root = await createWorkflow({ cwd: repoPath, requestId: generateId() }, actor, signal());
		const input = {
			branch: "feature/independent",
			worktreeName: "独立工作树 work",
			title: "另一个会话标题",
			requestId: generateId(),
		};
		const directory = join(repoPath, WORKFLOW_WORKTREE_DIR);
		for (const name of [
			"../outside",
			"folder/subfolder",
			"folder\\subfolder",
			"D:\\absolute",
			".ARCHIVE",
			".Git",
			"con.log",
			"LPT¹.txt",
			"foo.",
			"foo ",
			"中".repeat(67),
		]) {
			await expect(
				addWorkflowWorktree(root.id, { ...input, worktreeName: name }, actor, signal()),
			).rejects.toMatchObject({ code: "WORKFLOW_INVALID_WORKTREE_NAME" });
		}
		await mkdir(join(directory, "occupied"), { recursive: true });
		await expect(
			addWorkflowWorktree(
				root.id,
				{ ...input, requestId: generateId(), worktreeName: "occupied" },
				actor,
				signal(),
			),
		).rejects.toMatchObject({ code: "WORKFLOW_WORKTREE_EXISTS" });
		expect(await git(repoPath, "branch", "--list", input.branch)).toBe("");
		expect(readWorkflowGraph(root.id, actor).nodes).toHaveLength(1);
		expect(await readdir(directory)).toEqual(["occupied"]);

		const { createdId, nodes } = await addWorkflowWorktree(root.id, input, actor, signal());
		const cwd = await realpath(join(directory, input.worktreeName));
		expect(await git(cwd, "branch", "--show-current")).toBe(input.branch);
		expect(await narratorService.getById(createdId)).toMatchObject({ cwd, title: input.title });
		expect(nodes).toContainEqual(
			expect.objectContaining({
				id: createdId,
				title: input.title,
				branch: input.branch,
				canRename: true,
			}),
		);
		expect((await addWorkflowWorktree(root.id, input, actor, signal())).createdId).toBe(createdId);
		await expect(
			addWorkflowWorktree(root.id, { ...input, title: "不同标题" }, actor, signal()),
		).rejects.toMatchObject({ code: "WORKFLOW_REQUEST_CONFLICT" });
		await expect(
			addWorkflowWorktree(root.id, { ...input, worktreeName: "another-leaf" }, actor, signal()),
		).rejects.toMatchObject({ code: "WORKFLOW_REQUEST_CONFLICT" });
	}, 25_000);

	test("检出未占用的已有分支，保留原引用和创建回执", async () => {
		const originalHead = await git(repoPath, "rev-parse", "HEAD");
		await git(repoPath, "branch", "feature/已有+分支");
		await git(repoPath, "update-ref", "refs/tags/feature/已有+分支", originalHead);
		await git(repoPath, "update-ref", "refs/remotes/origin/feature/已有+分支", originalHead);
		const root = await createWorkflow({ cwd: repoPath, requestId: generateId() }, actor, signal());
		const input = {
			branch: "feature/已有+分支",
			branchMode: "existing",
			worktreeName: "existing-branch",
			title: "已有分支会话",
			requestId: generateId(),
		} satisfies WorkflowWorktreeInput;
		const readHeads = () =>
			git(repoPath, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads");
		const refsBefore = await readHeads();
		const created = await addWorkflowWorktree(root.id, input, actor, signal());
		const cwd = join(repoPath, WORKFLOW_WORKTREE_DIR, input.worktreeName);
		expect(await git(cwd, "symbolic-ref", "HEAD")).toBe(`refs/heads/${input.branch}`);
		expect(await git(cwd, "rev-parse", "HEAD")).toBe(originalHead);
		expect(await git(repoPath, "worktree", "list", "--porcelain")).not.toContain(
			"narrafork-workflow-attach:",
		);
		expect(await readHeads()).toBe(refsBefore);
		expect(await narratorService.getById(created.createdId)).toMatchObject({ title: input.title });
		expect((await addWorkflowWorktree(root.id, input, actor, signal())).createdId).toBe(
			created.createdId,
		);
		await expect(
			addWorkflowWorktree(root.id, { ...input, branchMode: "new" }, actor, signal()),
		).rejects.toMatchObject({ code: "WORKFLOW_REQUEST_CONFLICT" });
		const after = await readWorkflowBranches(root.id, actor, signal());
		expect(after.branches).toContainEqual({ ref: `refs/heads/${input.branch}`, checkedOut: true });
	}, 25_000);

	test("未完成的已有分支检出不被发现，完成后只由原回执发布", async () => {
		const root = await createWorkflow({ cwd: repoPath, requestId: generateId() }, actor, signal());
		await git(repoPath, "branch", "resume-branch");
		const input = {
			branch: "resume-branch",
			branchMode: "existing",
			worktreeName: "resume-checkout",
			title: "恢复原会话标题",
			requestId: generateId(),
		} satisfies WorkflowWorktreeInput;
		claimWorkflowOperation({
			id: input.requestId,
			kind: "add",
			actorId: actor.userId,
			scopeKey: root.id,
			proposal: workflowProposal([root.id, input]),
		});
		const cwd = join(repoPath, WORKFLOW_WORKTREE_DIR, input.worktreeName);
		await git(
			repoPath,
			"worktree",
			"add",
			"--detach",
			"--lock",
			"--reason",
			`narrafork-workflow-attach:${input.requestId}`,
			"--",
			cwd,
			"HEAD",
		);
		failWorkflowOperation(input.requestId, "unknown");
		expect((await refreshWorkflow(root.id, actor, signal(), true)).nodes).toHaveLength(1);
		await expect(addWorkflowWorktree(root.id, input, actor, signal())).rejects.toMatchObject({
			code: "WORKFLOW_OPERATION_UNKNOWN",
		});
		expect(await git(cwd, "branch", "--show-current")).toBe("");
		await git(cwd, "switch", "--no-guess", "resume-branch");
		expect((await refreshWorkflow(root.id, actor, signal(), true)).nodes).toHaveLength(1);
		const created = await addWorkflowWorktree(root.id, input, actor, signal());
		expect(created.nodes).toContainEqual(
			expect.objectContaining({ id: created.createdId, title: input.title, branch: input.branch }),
		);
		const repo = await readWorkflowRepository(repoPath, signal());
		if (!repo) throw new Error("缺少测试仓库");
		const observed = await listWorkflowCheckouts(repo, signal());
		expect(observed).toHaveLength(1);
		expect(observed[0]).toMatchObject({ locked: false, branch: input.branch });
	}, 25_000);
	test("分支列表标记主树、归档和外部占用，拒绝检出占用或消失的分支", async () => {
		const root = await createWorkflow({ cwd: repoPath, requestId: generateId() }, actor, signal());
		await git(repoPath, "worktree", "add", "-b", "external", join(parent, "external"));
		const archived = await addWorkflowWorktree(
			root.id,
			{ branch: "archived", requestId: generateId() },
			actor,
			signal(),
		);
		await changeWorkflowWorktree(
			root.id,
			archived.createdId,
			"archive",
			generateId(),
			actor,
			signal(),
		);
		await git(repoPath, "branch", "ready");
		const head = await git(repoPath, "rev-parse", "HEAD");
		await git(repoPath, "update-ref", "refs/remotes/origin/missing", head);
		await git(repoPath, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/missing");
		const listing = await readWorkflowBranches(root.id, actor, signal());
		expect(listing).toEqual({
			branches: [
				{ ref: "refs/heads/archived", checkedOut: true },
				{ ref: "refs/heads/external", checkedOut: true },
				{ ref: "refs/heads/main", checkedOut: true },
				{ ref: "refs/heads/ready", checkedOut: false },
				{ ref: "refs/remotes/origin/missing", checkedOut: false },
			],
			truncated: false,
		});
		await expect(
			readWorkflowBranches(root.id, { ...actor, userId: generateId() }, signal()),
		).rejects.toThrow();
		const before = await git(repoPath, "worktree", "list", "--porcelain");
		for (const [branch, code] of [
			["main", "WORKFLOW_BRANCH_CHECKED_OUT"],
			["external", "WORKFLOW_BRANCH_CHECKED_OUT"],
			["archived", "WORKFLOW_BRANCH_CHECKED_OUT"],
			["missing", "WORKFLOW_BRANCH_MISSING"],
		]) {
			const input = { branch, branchMode: "existing", requestId: generateId() } as const;
			await expect(addWorkflowWorktree(root.id, input, actor, signal())).rejects.toMatchObject({
				code,
			});
		}
		expect(await git(repoPath, "worktree", "list", "--porcelain")).toBe(before);
		expect(await git(repoPath, "branch", "--list", "missing")).toBe("");
		expect(readWorkflowGraph(root.id, actor).nodes).toHaveLength(1);
	}, 30_000);

	test("新分支使用精确的本地或远程基准，默认仍使用派生会话的 HEAD", async () => {
		const initial = await git(repoPath, "rev-parse", "HEAD");
		const commit = (parentSha: string, subject: string) =>
			git(
				repoPath,
				"-c",
				"user.email=test@example.invalid",
				"-c",
				"user.name=Test",
				"commit-tree",
				`${parentSha}^{tree}`,
				"-p",
				parentSha,
				"-m",
				subject,
			);
		const local = await commit(initial, "本地基准");
		const remote = await commit(initial, "远程跟踪基准");
		await git(repoPath, "branch", "origin/base", local);
		await git(repoPath, "update-ref", "refs/remotes/origin/base", remote);
		await git(repoPath, "update-ref", "refs/tags/refs/heads/gone", remote);
		const root = await createWorkflow({ cwd: repoPath, requestId: generateId() }, actor, signal());
		const seed = await addWorkflowWorktree(
			root.id,
			{ branch: "source", requestId: generateId() },
			actor,
			signal(),
		);
		const source = await narratorService.getById(seed.createdId);
		if (!source.cwd) throw new Error("缺少派生来源目录");
		const sourceHead = await commit(initial, "派生来源的不同提交");
		await git(source.cwd, "switch", "--detach", sourceHead);
		await say(source.id, "从来源会话继承的消息");
		for (const [branch, baseRef, sha] of [
			["local-base", "refs/heads/origin/base", local],
			["remote-base", "refs/remotes/origin/base", remote],
			["default-base", undefined, sourceHead],
		] as const) {
			const input = {
				branch,
				baseRef,
				sourceId: source.id,
				inheritContext: "full",
				requestId: generateId(),
			} as const;
			const created = await addWorkflowWorktree(root.id, input, actor, signal());
			expect(await git(repoPath, "rev-parse", `refs/heads/${branch}`)).toBe(sha);
			expect(summaryRefs(created.createdId)).toHaveLength(1);
			if (baseRef) {
				await expect(
					addWorkflowWorktree(root.id, { ...input, baseRef: "refs/heads/main" }, actor, signal()),
				).rejects.toMatchObject({ code: "WORKFLOW_REQUEST_CONFLICT" });
			}
		}
		for (const baseRef of ["refs/heads/gone", "refs/heads/main~1", "refs/tags/base"]) {
			const input = {
				branch: "invalid-base",
				baseRef: baseRef as WorkflowBranchRef,
				requestId: generateId(),
			};
			await expect(addWorkflowWorktree(root.id, input, actor, signal())).rejects.toMatchObject({
				code: "WORKFLOW_INVALID_BASE_BRANCH",
			});
		}
		expect(await git(repoPath, "branch", "--list", "invalid-base")).toBe("");
		expect(await git(source.cwd, "rev-parse", "HEAD")).toBe(sourceHead);
	}, 30_000);
	test("对账先发现中断的工作树时，不自动改已有会话标题", async () => {
		const root = await createWorkflow({ cwd: repoPath, requestId: generateId() }, actor, signal());
		const input = {
			branch: "discover-retry",
			worktreeName: "discovered",
			title: "指定标题",
			requestId: generateId(),
		};
		const publish = spyOn(narratorService, "create").mockRejectedValueOnce(new Error("发布中断"));
		try {
			await expect(addWorkflowWorktree(root.id, input, actor, signal())).rejects.toThrow(
				"发布中断",
			);
		} finally {
			publish.mockRestore();
		}
		const child = (await refreshWorkflow(root.id, actor, signal(), true)).nodes.find(
			(node) => node.role === "worktree",
		);
		if (!child) throw new Error("未发现工作树会话");
		expect(child.title).toBe(input.branch);
		await expect(addWorkflowWorktree(root.id, input, actor, signal())).rejects.toMatchObject({
			code: "WORKFLOW_WORKTREE_TITLE_NOT_APPLIED",
		});
		expect((await narratorService.getById(child.id)).title).toBe(input.branch);
		expect(await persistTitle(child.id, input.title)).toBe(true);
		expect((await addWorkflowWorktree(root.id, input, actor, signal())).createdId).toBe(child.id);
	}, 25_000);

	test("派生不等待模型，独立请求使用手选模型并只写入一次摘要", async () => {
		const root = await createWorkflow({ cwd: repoPath, requestId: generateId() }, actor, signal());
		await say(root.id, "来源会话中的原始消息");
		const input = {
			branch: "派生-摘要",
			requestId: generateId(),
			inheritContext: "compressed" as const,
			model: "openai:chosen-worktree-model",
		};
		const generation = Promise.withResolvers<{ text: string }>();
		const started = Promise.withResolvers<AbortSignal | undefined>();
		const summarize = spyOn(agent, "summaryGenerate").mockImplementation(
			(_text, _prompt, _tracking, modelSignal) => {
				started.resolve(modelSignal);
				return generation.promise;
			},
		);
		try {
			startWorkflowSummaryQueue(true);
			const request = new AbortController();
			const added = await addWorkflowWorktree(root.id, input, actor, request.signal);
			const id = added.createdId;
			request.abort();
			expect(added.nodes).toContainEqual(
				expect.objectContaining({ id, branch: input.branch, model: input.model }),
			);
			expect(await git(repoPath, "branch", "--list", input.branch)).toContain(input.branch);
			const modelSignal = await started.promise;
			expect(modelSignal?.aborted).toBe(false);
			expect(summaryState(root.id, id)?.status).toBe("running");
			expect(summaryRefs(id)).toEqual([]);
			expect((await addWorkflowWorktree(root.id, input, actor, signal())).createdId).toBe(id);
			expect(summarize.mock.calls[0]?.[0]).toContain("来源会话中的原始消息");
			expect(summarize.mock.calls[0]?.[2]).toMatchObject({ narratorId: id, userId: actor.userId });
			expect(summarize.mock.calls[0]?.[5]).toBe(input.model);
			generation.resolve({ text: "项目上下文摘要" });
			await waitForSummary(root.id, id, "succeeded");
			expect(summarize).toHaveBeenCalledTimes(1);
			expect(summaryRefs(id)).toEqual([expect.objectContaining({ isCompact: 1 })]);
			expect(await narratorService.getById(id)).toMatchObject({
				contextSummary: "项目上下文摘要",
				messageVersion: 1,
			});
		} finally {
			generation.resolve({ text: "完成" });
			summarize.mockRestore();
		}
	}, 25_000);

	test("恢复工作树发布后用基会话模型生成，超时后在同一会话重试", async () => {
		const inherited = "openai:source-worktree-model";
		const root = await createWorkflow(
			{ cwd: repoPath, requestId: generateId(), model: inherited },
			actor,
			signal(),
		);
		await say(root.id, "已有消息");
		const input = {
			branch: "recover-summary",
			worktreeName: "summary-worktree",
			title: "带摘要的恢复会话",
			requestId: generateId(),
			inheritContext: "compressed" as const,
			inheritModel: true,
			model: "openai:ignored",
		};
		const summarize = spyOn(agent, "summaryGenerate")
			.mockRejectedValueOnce(new DOMException("摘要超时", "TimeoutError"))
			.mockResolvedValue({ text: "模拟会话摘要" });
		const publish = spyOn(narratorService, "create").mockRejectedValueOnce(new Error("发布中断"));
		try {
			startWorkflowSummaryQueue(true);
			await expect(addWorkflowWorktree(root.id, input, actor, signal())).rejects.toThrow(
				"发布中断",
			);
			expect(summarize).not.toHaveBeenCalled();
			const checkouts = await git(repoPath, "worktree", "list", "--porcelain");
			const { createdId } = await addWorkflowWorktree(root.id, input, actor, signal());
			expect(await waitForSummary(root.id, createdId, "failed")).toMatchObject({
				failure: "timeout",
				canRetry: true,
			});
			expect(await narratorService.getById(createdId)).toMatchObject({
				model: inherited,
				title: input.title,
				cwd: await realpath(join(repoPath, WORKFLOW_WORKTREE_DIR, input.worktreeName)),
				contextSummary: null,
			});
			await say(root.id, "首次失败后才发送的消息");
			expect(changeWorkflowSummary(root.id, createdId, actor, "retry").status).toBe("pending");
			await waitForSummary(root.id, createdId, "succeeded");
			expect(summarize.mock.calls.map((call) => call[5])).toEqual([inherited, inherited]);
			expect(summarize.mock.calls[1]?.[0]).toContain("首次失败后才发送的消息");
			expect(await git(repoPath, "worktree", "list", "--porcelain")).toBe(checkouts);
		} finally {
			publish.mockRestore();
			summarize.mockRestore();
		}
	}, 25_000);

	test("重启不重发已认领的摘要，也可关闭旧任务的自动恢复", async () => {
		const root = await createWorkflow({ cwd: repoPath, requestId: generateId() }, actor, signal());
		await say(root.id, "恢复场景");
		const create = (branch: string) =>
			addWorkflowWorktree(
				root.id,
				{
					branch,
					requestId: generateId(),
					inheritContext: "compressed",
					model: "openai:restart-model",
				},
				actor,
				signal(),
			);
		const running = await create("running-summary");
		const pending = await create("pending-summary");
		db.update(workflowContextSummaries)
			.set({ status: "running", attempt: 1, queueEpoch: "previous-run" })
			.where(eq(workflowContextSummaries.targetId, running.createdId))
			.run();
		db.update(workflowContextSummaries)
			.set({ queueEpoch: "previous-run" })
			.where(eq(workflowContextSummaries.targetId, pending.createdId))
			.run();
		const summarize = spyOn(agent, "summaryGenerate").mockResolvedValue({ text: "手动重试摘要" });
		try {
			startWorkflowSummaryQueue(false);
			for (const { createdId } of [running, pending]) {
				expect(await waitForSummary(root.id, createdId, "failed")).toMatchObject({
					failure: "interrupted",
					canRetry: true,
				});
			}
			expect(summarize).not.toHaveBeenCalled();
			const fresh = await create("fresh-after-restart");
			await waitForSummary(root.id, fresh.createdId, "succeeded");
			changeWorkflowSummary(root.id, running.createdId, actor, "retry");
			await waitForSummary(root.id, running.createdId, "succeeded");
			expect(summarize).toHaveBeenCalledTimes(2);
		} finally {
			summarize.mockRestore();
		}
	}, 25_000);

	test("目标已开始聊天、摘要被跳过或来源权限被撤回时拒绝迟到结果", async () => {
		const root = await createWorkflow({ cwd: repoPath, requestId: generateId() }, actor, signal());
		const base = await addWorkflowWorktree(
			root.id,
			{ branch: "base-summary", requestId: generateId() },
			actor,
			signal(),
		);
		await say(base.createdId, "只授权给当事人的原始信息");
		startWorkflowSummaryQueue(true);
		for (const guard of ["target_changed", "skipped", "unavailable"] as const) {
			const reply = Promise.withResolvers<{ text: string }>();
			const started = Promise.withResolvers<void>();
			const summarize = spyOn(agent, "summaryGenerate").mockImplementation(() => {
				started.resolve();
				return reply.promise;
			});
			try {
				const { createdId } = await addWorkflowWorktree(
					root.id,
					{
						branch: `guard-${guard}`,
						sourceId: base.createdId,
						requestId: generateId(),
						model: "openai:guard-model",
						inheritContext: "compressed",
					},
					actor,
					signal(),
				);
				await started.promise;
				if (guard === "target_changed") await say(createdId, "我的第一条消息");
				if (guard === "skipped")
					expect(changeWorkflowSummary(root.id, createdId, actor, "skip").status).toBe("skipped");
				if (guard === "unavailable")
					db.update(narrators)
						.set({ ownerUserId: null })
						.where(eq(narrators.id, base.createdId))
						.run();
				reply.resolve({ text: "不应被写入的迟到结果" });
				if (guard !== "skipped") {
					expect(await waitForSummary(root.id, createdId, "failed")).toMatchObject({
						failure: guard,
						canRetry: false,
					});
				}
				await drainCommunicationWork();
				expect(await narratorService.getById(createdId)).toMatchObject({ contextSummary: null });
				expect(summaryRefs(createdId).every((ref) => !ref.isCompact)).toBe(true);
			} finally {
				reply.resolve({ text: "完成" });
				summarize.mockRestore();
			}
		}
	}, 30_000);
	test("建支、禁止独立删除、允许仓库上层目录有会话时归档，脏目录拒删并保留分支", async () => {
		const now = new Date().toISOString();
		db.insert(narrators)
			.values({
				id: generateId(),
				cwd: parent,
				ownerUserId: actor.userId,
				createdAt: now,
				updatedAt: now,
			})
			.run();
		const root = await createWorkflow({ cwd: repoPath, requestId: generateId() }, actor, signal());
		const existing = { branch: "main", requestId: generateId() };
		await expect(addWorkflowWorktree(root.id, existing, actor, signal())).rejects.toMatchObject({
			code: "WORKFLOW_WORKTREE_EXISTS",
		});
		await expect(addWorkflowWorktree(root.id, existing, actor, signal())).rejects.toMatchObject({
			code: "WORKFLOW_REQUEST_FAILED",
		});
		const input = { branch: "feature/child", requestId: generateId() };
		const graph = await addWorkflowWorktree(root.id, input, actor, signal());
		const child = graph.nodes.find((node) => node.role === "worktree");
		if (!child) throw new Error("Missing workflow child");
		expect(child.title).toBe(input.branch);
		expect((await addWorkflowWorktree(root.id, input, actor, signal())).nodes).toEqual(graph.nodes);
		await expect(narratorService.remove(child.id)).rejects.toMatchObject({
			code: "WORKFLOW_MANAGED",
		});
		await expect(transitionNarratorArchiveGroup(actor, child.id, "archived")).rejects.toMatchObject(
			{ code: "WORKFLOW_MANAGED" },
		);
		await expect(
			changeWorkflowWorktree(root.id, child.id, "remove", generateId(), actor, signal()),
		).rejects.toMatchObject({ code: "WORKFLOW_MEMBER_INACTIVE" });
		const archiveRequest = generateId();
		const archived = await changeWorkflowWorktree(
			root.id,
			child.id,
			"archive",
			archiveRequest,
			actor,
			signal(),
		);
		expect(archived.nodes.map((node) => node.id)).toEqual([root.id]);
		expect(archived.archived.map((node) => node.id)).toEqual([child.id]);
		expect(
			(await changeWorkflowWorktree(root.id, child.id, "archive", archiveRequest, actor, signal()))
				.archived,
		).toEqual(archived.archived);
		const path = db
			.select({ path: workflowMembers.path })
			.from(workflowMembers)
			.where(eq(workflowMembers.narratorId, child.id))
			.get()?.path;
		expect(path && basename(path)).toBe(child.id);
		if (!path) throw new Error("Missing archived path");
		const untracked = join(path, "unsaved");
		await writeFile(untracked, "unsaved");
		await expect(
			changeWorkflowWorktree(root.id, child.id, "remove", generateId(), actor, signal()),
		).rejects.toMatchObject({ code: "WORKFLOW_WORKTREE_DIRTY" });
		expect(readWorkflowGraph(root.id, actor).archived).toHaveLength(1);
		await rm(untracked);
		const deleteRequest = generateId();
		await changeWorkflowWorktree(root.id, child.id, "remove", deleteRequest, actor, signal());
		await changeWorkflowWorktree(root.id, child.id, "remove", deleteRequest, actor, signal());
		expect(await git(repoPath, "branch", "--list", input.branch)).toContain(input.branch);
		expect(
			db
				.select({ id: narrators.id, deletedAt: narrators.deletedAt })
				.from(narrators)
				.where(eq(narrators.id, child.id))
				.get(),
		).toMatchObject({ id: child.id, deletedAt: expect.any(String) });
	}, 45_000);

	test("其他会话使用工作树内的目录时拒绝归档且不移动工作树", async () => {
		const root = await createWorkflow({ cwd: repoPath, requestId: generateId() }, actor, signal());
		const graph = await addWorkflowWorktree(
			root.id,
			{ branch: "feature/occupied", requestId: generateId() },
			actor,
			signal(),
		);
		const child = graph.nodes.find((node) => node.role === "worktree");
		if (!child) throw new Error("工作流未创建子工作树");
		const checkout = db
			.select({ path: workflowMembers.path })
			.from(workflowMembers)
			.where(eq(workflowMembers.narratorId, child.id))
			.get();
		if (!checkout) throw new Error("缺少工作树目录");
		const cwd = join(checkout.path, "occupied");
		await mkdir(cwd);
		const other = await narratorService.create({ cwd, ownerUserId: actor.userId });
		await expect(
			changeWorkflowWorktree(root.id, child.id, "archive", generateId(), actor, signal()),
		).rejects.toMatchObject({
			code: "RESOURCE_PROTECTED",
			inspection: { claims: [{ kind: "narrator", id: other.id }] },
		});
		expect(await readdir(checkout.path)).toContain("occupied");
		expect(readWorkflowGraph(root.id, actor).nodes.map((node) => node.id)).toContain(child.id);
	}, 25_000);

	test("工作流连线只提供单向非传递的可达性和名称解析，不列入普通直发名单", async () => {
		const root = await createWorkflow({ cwd: repoPath, requestId: generateId() }, actor, signal());
		await addWorkflowWorktree(
			root.id,
			{ branch: "first", requestId: generateId() },
			actor,
			signal(),
		);
		let graph: WorkflowGraph = await addWorkflowWorktree(
			root.id,
			{ branch: "second", requestId: generateId() },
			actor,
			signal(),
		);
		const [first, second] = graph.nodes
			.filter((node) => node.role === "worktree")
			.map((node) => node.id);
		graph = mutateWorkflowGraph(root.id, actor, { kind: "addType", name: "业务" });
		const type = graph.types[0];
		graph = mutateWorkflowGraph(root.id, actor, {
			kind: "edges",
			expectedRevision: graph.revision,
			firstId: root.id,
			secondId: first,
			directions: [{ fromId: root.id, toId: first, prompt: "有需求就派单", typeId: type.id }],
		});
		graph = mutateWorkflowGraph(root.id, actor, {
			kind: "edges",
			expectedRevision: graph.revision,
			firstId: first,
			secondId: second,
			directions: [{ fromId: first, toId: second, prompt: "处理后通知", typeId: null }],
		});
		expect(communicationReachableTx(db, root.id, first)).toBe(true);
		expect(communicationReachableTx(db, first, root.id)).toBe(false);
		expect(communicationReachableTx(db, root.id, second)).toBe(false);
		const lookup = () =>
			listCommunicationTargets(root.id, { selector: { name: first, activeAliasIds: [] } });
		expect((await lookup()).map((target) => target.id)).toEqual([first]);
		expect(await listCommunicationTargets(root.id)).toEqual([]);
		mutateWorkflowGraph(root.id, actor, {
			kind: "edges",
			expectedRevision: graph.revision,
			firstId: root.id,
			secondId: first,
			directions: [],
		});
		expect(communicationReachableTx(db, root.id, first)).toBe(false);
		expect(await lookup()).toEqual([]);
		expect(await listCommunicationTargets(root.id)).toEqual([]);
		expect(await readWorkflowRepository(repoPath, signal())).not.toBeNull();
	}, 45_000);
});

describe("工作树命名与配置继承", () => {
	test("自动命名只对授权来源生成建议，非法输出和超时不动 Git", async () => {
		const root = await createWorkflow({ cwd: repoPath, requestId: generateId() }, actor, signal());
		const external = await narratorService.create({ cwd: repoPath, ownerUserId: actor.userId });
		const input = { sourceId: root.id, requirement: "验证工作树表单" };
		let modelCalls = 0;
		const generate = async (_principal: typeof actor, sourceId: string, requirement?: string) => {
			modelCalls++;
			expect(sourceId).toBe(root.id);
			expect(requirement).toBe(input.requirement);
			return "verify-worktree";
		};
		await expect(
			suggestWorkflowWorktreeBranch(
				root.id,
				{ ...input, sourceId: external.id },
				actor,
				signal(),
				generate,
			),
		).rejects.toMatchObject({ statusCode: 404 });
		expect(modelCalls).toBe(0);
		await expect(
			addWorkflowWorktree(
				root.id,
				{
					branch: "unauthorized-source",
					sourceId: external.id,
					requestId: generateId(),
					inheritConfig: ["behaviorFence"],
				},
				actor,
				signal(),
			),
		).rejects.toMatchObject({ statusCode: 404 });
		await expect(
			suggestWorkflowWorktreeBranch(root.id, input, actor, signal(), async () => "not a slug"),
		).rejects.toMatchObject({ code: "WORKTREE_NAME_GENERATION_FAILED" });
		await expect(
			generateWorktreeBranchName(() => new Promise<string>(() => {}), signal(), { timeoutMs: 10 }),
		).rejects.toMatchObject({ code: "WORKTREE_NAME_GENERATION_FAILED" });
		const result = await suggestWorkflowWorktreeBranch(root.id, input, actor, signal(), generate);
		expect(result.branch).toBe("verify-worktree");
		expect(
			(await readWorkflowBranches(root.id, actor, signal())).branches.map(({ ref }) => ref),
		).toEqual(["refs/heads/main"]);
		expect(modelCalls).toBe(1);
		const child = await addWorkflowWorktree(
			root.id,
			{ branch: "archive-source", requestId: generateId() },
			actor,
			signal(),
		);
		await changeWorkflowWorktree(
			root.id,
			child.createdId,
			"archive",
			generateId(),
			actor,
			signal(),
		);
		await expect(
			suggestWorkflowWorktreeBranch(
				root.id,
				{ ...input, sourceId: child.createdId },
				actor,
				signal(),
				generate,
			),
		).rejects.toMatchObject({ code: "WORKFLOW_MEMBER_INACTIVE" });
		await expect(
			addWorkflowWorktree(
				root.id,
				{
					branch: "archived-source",
					sourceId: child.createdId,
					requestId: generateId(),
					inheritConfig: ["behaviorFence"],
				},
				actor,
				signal(),
			),
		).rejects.toMatchObject({ code: "WORKFLOW_MEMBER_INACTIVE" });
		expect(modelCalls).toBe(1);
	}, 20_000);

	test("参考本地和缓存远端分支，普通名字只在重名或子引用冲突时追加数字", async () => {
		const root = await createWorkflow({ cwd: repoPath, requestId: generateId() }, actor, signal());
		for (const branch of [
			"feat/older-panel",
			"fix/older-error",
			"nf/generated-task",
			"team/generated-task",
		]) {
			await git(repoPath, "branch", branch);
		}
		await git(repoPath, "remote", "add", "origin", "https://example.invalid/workflow.git");
		await git(repoPath, "update-ref", "refs/remotes/origin/docs/guide", "HEAD");
		const input = { sourceId: root.id, requirement: "实现聊天面板" };
		const model = spyOn(agent, "summaryGenerate").mockResolvedValue({ text: "feat/chat-panel" });
		try {
			expect(await suggestWorkflowWorktreeBranch(root.id, input, actor, signal())).toEqual({
				branch: "feat/chat-panel",
			});
			const prompt = model.mock.calls[0]?.[1];
			for (const example of ["feat/older-panel", "fix/older-error", "docs/guide"])
				expect(prompt).toContain(example);
			expect(prompt).not.toContain("nf/generated-task");
			expect(prompt).not.toContain("team/generated-task");
			expect(prompt).not.toContain("origin/docs/guide");

			await git(repoPath, "branch", "feat/chat-panel");
			await git(repoPath, "branch", "feat/chat-panel-2/wip");
			const refs = await git(repoPath, "for-each-ref", "--format=%(refname)", "refs/heads");
			expect(await suggestWorkflowWorktreeBranch(root.id, input, actor, signal())).toEqual({
				branch: "feat/chat-panel-3",
			});
			expect(await git(repoPath, "for-each-ref", "--format=%(refname)", "refs/heads")).toBe(refs);
		} finally {
			model.mockRestore();
		}
	}, 20_000);

	test("来源提交中的命名约定优先，错误前缀和被占用的命名空间不改 Git", async () => {
		await writeFile(
			join(repoPath, "AGENTS.md"),
			"# 内部说明\n只供内部阅读\n## 分支命名\n使用 `change/<名称>`\n",
		);
		await git(repoPath, "add", "--", "AGENTS.md");
		await git(
			repoPath,
			"-c",
			"user.email=test@example.invalid",
			"-c",
			"user.name=Test",
			"commit",
			"-qm",
			"branch instructions",
		);
		await git(repoPath, "branch", "feat/historical");
		const root = await createWorkflow({ cwd: repoPath, requestId: generateId() }, actor, signal());
		const input = { sourceId: root.id, requirement: "整理面板" };
		const model = spyOn(agent, "summaryGenerate")
			.mockResolvedValueOnce({ text: "feat/panel" })
			.mockResolvedValue({ text: "change/panel" });
		try {
			await expect(
				suggestWorkflowWorktreeBranch(root.id, input, actor, signal()),
			).rejects.toMatchObject({ reason: "invalid" });
			expect(await suggestWorkflowWorktreeBranch(root.id, input, actor, signal())).toEqual({
				branch: "change/panel",
			});
			expect(model.mock.calls[0]?.[1]).toContain('"change/"');
			expect(model.mock.calls[0]?.[1]).not.toContain("只供内部阅读");
			await git(repoPath, "branch", "change");
			const refs = await git(repoPath, "for-each-ref", "--format=%(refname)", "refs/heads");
			await expect(
				suggestWorkflowWorktreeBranch(root.id, input, actor, signal()),
			).rejects.toMatchObject({ code: "WORKFLOW_WORKTREE_EXISTS" });
			expect(await git(repoPath, "for-each-ref", "--format=%(refname)", "refs/heads")).toBe(refs);
		} finally {
			model.mockRestore();
		}
	}, 20_000);

	test("全局摘要模型优先，留空时回退到工作树预设或继承的来源模型", async () => {
		const root = await createWorkflow(
			{ cwd: repoPath, model: "openai:source-preset", requestId: generateId() },
			actor,
			signal(),
		);
		const input = {
			sourceId: root.id,
			requirement: "验证模型回退",
			model: "openai:worktree-preset",
		};
		const previous = settings.agent.summaryModel;
		const model = spyOn(agent, "summaryGenerate").mockResolvedValue({
			text: "verify-model-precedence",
		});
		try {
			settings.agent.summaryModel = "openai:global-summary";
			await suggestWorkflowWorktreeBranch(root.id, input, actor, signal());
			settings.agent.summaryModel = "  ";
			await suggestWorkflowWorktreeBranch(root.id, input, actor, signal());
			await suggestWorkflowWorktreeBranch(
				root.id,
				{ ...input, inheritModel: true },
				actor,
				signal(),
			);
			expect(model.mock.calls.map((args) => args[5])).toEqual([
				"openai:global-summary",
				"openai:worktree-preset",
				"openai:source-preset",
			]);
		} finally {
			settings.agent.summaryModel = previous;
			model.mockRestore();
		}
	}, 25_000);
	test("按项继承 Spec 和工具权限，重试不覆盖新会话", async () => {
		const root = await createWorkflow({ cwd: repoPath, requestId: generateId() }, actor, signal());
		db.update(narrators)
			.set({
				taskBackend: "spec",
				permissionMode: "readOnly",
				enabledTools: ["Browser"],
				traits: upsertEncodedTrait(["standalone"], DISABLED_TOOLS_TRAIT_PREFIX, {
					version: 1,
					tools: ["Send"],
				}),
			})
			.where(eq(narrators.id, root.id))
			.run();
		const sourceTasks = {
			tasks: [
				{ text: "核对接口", status: "doing", protected: true },
				{ text: "旧任务", status: "done" },
			],
		} as const;
		await writeSpecFile(
			root.id,
			"spec://tasks.json",
			serializeSpecTasksDocument({ tasks: [...sourceTasks.tasks] }),
			{ actor: "user" },
		);
		await writeSpecFile(
			root.id,
			"spec://behavior_fence",
			`只按明确范围修改。\n${TEAM_SOP_OPEN}\n不复制的插件规程\n${TEAM_SOP_CLOSE}`,
			{ actor: "user" },
		);
		await writeSpecFile(root.id, "spec://index.md", "# 来源索引", { actor: "user" });
		await writeSpecFile(root.id, "spec://notes.md", "不选中的文档", { actor: "user" });
		await changeWorkflowDuties(root.id, root.id, actor, {
			expectedRevision: 0,
			duties: [{ name: "来源职责", text: "只用于来源会话" }],
		});
		const input: WorkflowWorktreeInput = {
			branch: "inherit-spec",
			requestId: generateId(),
			inheritConfig: ["behaviorFence", "tools", "tasks", "index", "permissionMode"],
		};
		const created = await addWorkflowWorktree(root.id, input, actor, signal());
		const id = created.createdId;
		const copy = await narratorService.getById(id);
		expect(copy.permissionMode).toBe("readOnly");
		expect(copy.enabledTools).toEqual(["Browser"]);
		expect([...getDisabledToolSet(copy.traits)]).toEqual(["Send"]);
		expect((await readSpecFile(id, "spec://behavior_fence")).content).toBe("只按明确范围修改。");
		expect((await readSpecFile(id, "spec://index.md")).content).toBe("# 来源索引");
		expect(parseSpecTasksDocument((await readSpecFile(id, "spec://tasks.json")).content)).toEqual({
			tasks: [{ text: "核对接口", status: "todo" }],
		});
		expect(
			parseSpecTasksDocument((await readSpecFile(root.id, "spec://tasks.json")).content),
		).toEqual({ tasks: [...sourceTasks.tasks] });
		expect(readWorkflowDuties(root.id, id, actor).duties).toEqual([]);
		expect(await readSpecFileContentIfExists(id, "spec://notes.md")).toBeNull();
		await writeSpecFile(id, "spec://index.md", "# 子会话索引", { actor: "user" });
		expect((await addWorkflowWorktree(root.id, input, actor, signal())).createdId).toBe(id);
		expect((await readSpecFile(id, "spec://index.md")).content).toBe("# 子会话索引");
		const fresh = await addWorkflowWorktree(
			root.id,
			{ branch: "no-config", requestId: generateId(), inheritConfig: [] },
			actor,
			signal(),
		);
		expect((await readSpecFile(fresh.createdId, "spec://behavior_fence")).content).toBe("");
		expect((await narratorService.getById(fresh.createdId)).enabledTools ?? []).toEqual([]);
	}, 30_000);

	test("在新 Outline 空间继承选定页面和开放任务，不复制插件规程或锁", async () => {
		const wasEnabled = settings.outline.enabled;
		settings.outline.enabled = true;
		try {
			const root = await createWorkflow(
				{ cwd: repoPath, requestId: generateId() },
				actor,
				signal(),
			);
			const space = await outlineStore.ensureSpace(
				{ kind: "session", narratorId: root.id },
				new Date().toISOString(),
			);
			const pluginSid = pluginRulesSid("fixture-plugin");
			await writeOutline({
				spaceId: space.id,
				actor: { kind: "human", id: actor.userId },
				responsibleUserId: actor.userId,
				ops: [
					{
						op: "insert",
						tempId: "behavior",
						parent: null,
						alias: OUTLINE_BEHAVIOR_ALIAS,
						content: "Behavior",
					},
					{ op: "insert", parent: { tempId: "behavior" }, content: "Keep this rule" },
					{
						op: "insert",
						parent: { tempId: "behavior" },
						sid: pluginSid,
						content: "Do not copy the plugin SOP",
					},
					{ op: "insert", tempId: "index", parent: null, sid: specIndexSid(), content: "Index" },
					{ op: "insert", parent: { tempId: "index" }, content: "Index notes" },
					{ op: "insert", parent: null, content: "Other notes" },
					{
						op: "insert",
						tempId: "tasks",
						parent: null,
						alias: OUTLINE_TASKS_PAGE_ALIAS,
						content: "Tasks",
					},
					{
						op: "insert",
						parent: { tempId: "tasks" },
						content: "Open task",
						task: {
							status: "todo",
							humanCreated: true,
							lock: { by: { kind: "human", id: actor.userId } },
						},
					},
					{
						op: "insert",
						parent: { tempId: "tasks" },
						content: "Closed task",
						task: { status: "done" },
					},
				],
			});
			const created = await addWorkflowWorktree(
				root.id,
				{
					branch: "inherit-outline",
					requestId: generateId(),
					inheritConfig: ["behaviorFence", "index", "tasks"],
				},
				actor,
				signal(),
			);
			const target = await outlineStore.findSpace({
				kind: "session",
				narratorId: created.createdId,
			});
			if (!target) throw new Error("缺少新会话的大纲空间");
			const behavior = await findBehaviorPage(target.id);
			if (!behavior) throw new Error("未复制行为页");
			expect(
				(await outlineStore.listChildren(target.id, behavior.id, 5)).map(({ content }) => content),
			).toEqual(["Keep this rule"]);
			const index = await outlineStore.getBlockBySid(target.id, specIndexSid());
			expect(index?.content).toBe("Index");
			expect(
				(await outlineStore.listChildren(target.id, index?.id ?? null, 5)).map(
					({ content }) => content,
				),
			).toEqual(["Index notes"]);
			const [task] = await outlineStore.listOpenTasks(target.id, 5);
			expect(task?.taskJson?.status).toBe("todo");
			expect(task?.taskJson?.humanCreated).toBeUndefined();
			expect(task?.taskJson?.lock).toBeUndefined();
			expect((await outlineStore.getBlock(task.id))?.content).toBe("Open task");
			expect(await outlineStore.getTaskClaims([task.id])).toEqual([]);
			expect(await outlineStore.listFinishedTasks(target.id, { limit: 5 })).toEqual([]);
			expect(
				(await outlineStore.listChildren(target.id, null, 5)).map(({ content }) => content),
			).not.toContain("Other notes");
		} finally {
			settings.outline.enabled = wasEnabled;
		}
	}, 25_000);

	test("继承配置超过字节预算时不创建分支或工作树", async () => {
		const root = await createWorkflow({ cwd: repoPath, requestId: generateId() }, actor, signal());
		db.update(narrators).set({ taskBackend: "spec" }).where(eq(narrators.id, root.id)).run();
		await writeSpecFile(root.id, "spec://index.md", "索".repeat(180_000), { actor: "user" });
		const error: unknown = await addWorkflowWorktree(
			root.id,
			{ branch: "config-too-large", requestId: generateId(), inheritConfig: ["index"] },
			actor,
			signal(),
		).catch((error: unknown) => error);
		expect(error).toMatchObject({ code: "WORKFLOW_INHERIT_LIMIT" });
		expect(
			(await readWorkflowBranches(root.id, actor, signal())).branches.map(({ ref }) => ref),
		).toEqual(["refs/heads/main"]);
		expect((await refreshWorkflow(root.id, actor, signal(), true)).nodes).toHaveLength(1);
	}, 25_000);
	test("继承配置的工作树中断后仅由原回执恢复，不被普通发现提前发布", async () => {
		const root = await createWorkflow({ cwd: repoPath, requestId: generateId() }, actor, signal());
		db.update(narrators).set({ taskBackend: "spec" }).where(eq(narrators.id, root.id)).run();
		await writeSpecFile(root.id, "spec://index.md", "# 恢复索引", { actor: "user" });
		const input = {
			branch: "resume-config",
			requestId: generateId(),
			inheritConfig: ["index"],
		} satisfies WorkflowWorktreeInput;
		const initialNamespaces = db.select({ total: count() }).from(specNamespaces).get();
		db.run(sql`CREATE TEMP TRIGGER reject_workflow_child BEFORE INSERT ON workflow_members
			WHEN NEW.branch = 'resume-config'
			BEGIN SELECT RAISE(ABORT, 'injected workflow child failure'); END`);
		try {
			const error: unknown = await addWorkflowWorktree(root.id, input, actor, signal()).catch(
				(error: unknown) => error,
			);
			expect(error).toMatchObject({ code: "WORKFLOW_OPERATION_UNKNOWN" });
		} finally {
			db.run(sql`DROP TRIGGER reject_workflow_child`);
		}
		expect((await refreshWorkflow(root.id, actor, signal(), true)).nodes).toHaveLength(1);
		expect(db.select({ total: count() }).from(specNamespaces).get()).toEqual(initialNamespaces);
		const repo = await readWorkflowRepository(repoPath, signal());
		if (!repo) throw new Error("缺少测试仓库");
		const [checkout] = await listWorkflowCheckouts(repo, signal());
		expect(checkout).toMatchObject({ branch: input.branch, attachmentRequestId: input.requestId });
		expect(
			db.select({ id: narrators.id }).from(narrators).where(eq(narrators.cwd, checkout.path)).get(),
		).toBeUndefined();
		const created = await addWorkflowWorktree(root.id, input, actor, signal());
		expect((await readSpecFile(created.createdId, "spec://index.md")).content).toBe("# 恢复索引");
		expect(created.nodes.map(({ branch }) => branch)).toContain(input.branch);
		expect((await addWorkflowWorktree(root.id, input, actor, signal())).createdId).toBe(
			created.createdId,
		);
		const observed = await listWorkflowCheckouts(repo, signal());
		expect(observed).toHaveLength(1);
		expect(observed[0]).toMatchObject({ locked: false, branch: input.branch });
	}, 25_000);
});
describe("后台工作树创建", () => {
	const proposal = (sourceId: string, extra: Partial<WorkflowWorktreeTaskInput> = {}) => ({
		sourceId,
		requirement: "验证后台创建",
		requestId: generateId(),
		...extra,
	});
	const enqueue = (root: string, input: WorkflowWorktreeTaskInput) =>
		enqueueWorkflowWorktreeTask(root, input, actor, workflowWorktreeQueueEpoch());
	const retry = (root: string, task: string, branch?: string) =>
		retryWorkflowWorktreeTask(root, task, actor, workflowWorktreeQueueEpoch(), branch);
	const waitForTask = async (root: string, id: string, status: WorkflowWorktreeTask["status"]) => {
		const end = Date.now() + 10_000;
		let task = readWorkflowWorktreeTask(root, id, actor);
		while (task.status !== status && Date.now() < end) {
			await Bun.sleep(25);
			task = readWorkflowWorktreeTask(root, id, actor);
		}
		expect(task).toMatchObject({ status });
		return task;
	};
	const checkouts = async () => {
		const repo = await readWorkflowRepository(repoPath, signal());
		if (!repo) throw new Error("缺少测试仓库");
		return listWorkflowCheckouts(repo, signal());
	};

	test("HTTP 先返回 202，断开后仍按项目规范完成，同一提交只命名和创建一次", async () => {
		await git(repoPath, "branch", "feat/queued-worktree");
		const root = await createWorkflow({ cwd: repoPath, requestId: generateId() }, actor, signal());
		const app = workflowApiAs();
		const model = Promise.withResolvers<string>();
		let modelCalls = 0;
		startWorkflowWorktreeQueue(true, {
			suggest: (rootId, input, requester, active) =>
				suggestWorkflowWorktreeBranch(
					rootId,
					input,
					requester,
					active,
					(principal, _source, _requirement, _signal, _fallback, guide) => {
						modelCalls++;
						expect(principal.userId).toBe(actor.userId);
						expect(guide.prefixes).toEqual(["feat/"]);
						return model.promise;
					},
					{ background: true },
				),
		});
		const client = new AbortController();
		const input = proposal(root.id, { title: "后台会话", inheritConfig: [] });
		const path = `/${root.id}/worktree-tasks`;
		const submit = (value: WorkflowWorktreeTaskInput, signal?: AbortSignal) =>
			app.request(path, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(value),
				signal,
			});
		try {
			const response = await submit(input, client.signal);
			expect(response.status).toBe(202);
			expect(await response.json()).toMatchObject({
				task: { id: input.requestId, status: "queued" },
			});
			client.abort();
			await waitForTask(root.id, input.requestId, "naming");
			expect(await checkouts()).toHaveLength(0);
			const replay = await submit(input);
			expect(replay.status).toBe(202);
			expect(await replay.json()).toMatchObject({ task: { id: input.requestId } });
			const conflict = await submit({ ...input, requirement: "另一份需求" });
			expect(conflict.status).toBe(409);
			model.resolve("feat/queued-worktree");
			const result = await waitForTask(root.id, input.requestId, "succeeded");
			expect(result.createdId).toBeTruthy();
			expect(result.branch).toBe("feat/queued-worktree-2");
			expect(modelCalls).toBe(1);
			const created = await checkouts();
			expect(created).toHaveLength(1);
			expect(created[0].branch).toBe(result.branch);
			const detail = await app.request(`${path}/${input.requestId}`);
			expect(await detail.json()).toEqual({ task: result });
			expect(
				db
					.select({
						requirement: workflowWorktreeTasks.requirement,
						options: workflowWorktreeTasks.options,
					})
					.from(workflowWorktreeTasks)
					.where(eq(workflowWorktreeTasks.id, input.requestId))
					.get(),
			).toEqual({ requirement: null, options: null });
		} finally {
			model.resolve("feat/queued-worktree");
		}
	}, 25_000);

	test("隔离他人任务和非成员，归档的来源不会进入命名", async () => {
		const root = await createWorkflow({ cwd: repoPath, requestId: generateId() }, actor, signal());
		const otherId = generateId();
		db.insert(users)
			.values({
				id: otherId,
				username: otherId,
				role: "admin",
				passwordHash: "unused",
				createdAt: new Date().toISOString(),
			})
			.run();
		const external = await narratorService.create({ cwd: repoPath, ownerUserId: actor.userId });
		expect(() => enqueue(root.id, proposal(external.id))).toThrow();
		const child = await addWorkflowWorktree(
			root.id,
			{ branch: "archive-source", requestId: generateId() },
			actor,
			signal(),
		);
		const beforeArchive = enqueue(root.id, proposal(child.createdId));
		await changeWorkflowWorktree(
			root.id,
			child.createdId,
			"archive",
			generateId(),
			actor,
			signal(),
		);
		expect(() => enqueue(root.id, proposal(child.createdId))).toThrow();
		const task = enqueue(root.id, proposal(root.id));
		const other = { userId: otherId, isAdmin: true };
		expect(listWorkflowWorktreeTasks(root.id, other)).toEqual([]);
		expect(() => readWorkflowWorktreeTask(root.id, task.id, other)).toThrow();
		expect(() =>
			retryWorkflowWorktreeTask(root.id, task.id, other, workflowWorktreeQueueEpoch()),
		).toThrow();
		const called: string[] = [];
		startWorkflowWorktreeQueue(true, {
			suggest: (rootId, input, actor, signal) =>
				suggestWorkflowWorktreeBranch(rootId, input, actor, signal, async (_actor, id) => {
					called.push(id);
					throw new WorktreeBranchNameError("unavailable");
				}),
		});
		expect(await waitForTask(root.id, beforeArchive.id, "failed")).toMatchObject({
			failure: "source_unavailable",
		});
		await waitForTask(root.id, task.id, "failed");
		expect(called).toEqual([root.id]);
	}, 25_000);

	test("创建写入失败后并发重试只恢复冻结的分支和 Git 回执", async () => {
		const root = await createWorkflow({ cwd: repoPath, requestId: generateId() }, actor, signal());
		const task = enqueue(root.id, proposal(root.id, { inheritConfig: [] }));
		const additions: WorkflowWorktreeInput[] = [];
		const branch = "nf/recover-worktree-1234567890";
		let modelCalls = 0;
		db.run(sql`CREATE TEMP TRIGGER reject_queued_workflow_child BEFORE INSERT ON workflow_members
			WHEN NEW.branch = 'nf/recover-worktree-1234567890'
			BEGIN SELECT RAISE(ABORT, 'injected queued workflow child failure'); END`);
		try {
			startWorkflowWorktreeQueue(true, {
				suggest: async () => {
					modelCalls++;
					return { branch };
				},
				create: (...args) => {
					additions.push(args[1]);
					return addWorkflowWorktree(...args);
				},
			});
			const unknown = await waitForTask(root.id, task.id, "unknown");
			expect(unknown).toMatchObject({ branch, canRetry: true, canSetBranch: false });
			expect(() => retry(root.id, task.id, "replacement")).toThrow();
			expect((await checkouts()).map(({ locked, branch }) => ({ locked, branch }))).toEqual([
				{ locked: true, branch },
			]);
		} finally {
			db.run(sql`DROP TRIGGER reject_queued_workflow_child`);
		}
		expect(retry(root.id, task.id).status).toBe("queued");
		expect(retry(root.id, task.id).status).toBe("queued");
		wakeWorkflowWorktreeQueue();
		const completed = await waitForTask(root.id, task.id, "succeeded");
		expect(retry(root.id, task.id).createdId).toBe(completed.createdId);
		expect(modelCalls).toBe(1);
		expect(additions).toHaveLength(2);
		expect(additions[1]).toEqual(additions[0]);
		expect((await checkouts()).map(({ locked, branch }) => ({ locked, branch }))).toEqual([
			{ locked: false, branch },
		]);
	}, 25_000);

	test("Git 回执已完成但任务未更新时，只恢复结果；禁止自动恢复时不启动遗留请求", async () => {
		const root = await createWorkflow({ cwd: repoPath, requestId: generateId() }, actor, signal());
		const task = enqueue(root.id, proposal(root.id));
		const committed = Promise.withResolvers<string>();
		startWorkflowWorktreeQueue(true, {
			suggest: async () => ({ branch: "nf/recover-result-1234567890" }),
			create: async (...args) => {
				const result = await addWorkflowWorktree(...args);
				stopWorkflowWorktreeQueue();
				committed.resolve(result.createdId);
				return result;
			},
		});
		const childId = await committed.promise;
		await drainCommunicationWork();
		expect(readWorkflowWorktreeTask(root.id, task.id, actor).status).toBe("creating");
		const legacy = enqueueWorkflowWorktreeTask(
			root.id,
			proposal(root.id),
			actor,
			"previous-process",
		);
		let restartedCalls = 0;
		startWorkflowWorktreeQueue(false, {
			suggest: async () => {
				restartedCalls++;
				return { branch: "unexpected" };
			},
		});
		expect((await waitForTask(root.id, task.id, "succeeded")).createdId).toBe(childId);
		expect(await waitForTask(root.id, legacy.id, "failed")).toMatchObject({
			failure: "interrupted",
			canRetry: true,
		});
		expect(restartedCalls).toBe(0);
		expect(await checkouts()).toHaveLength(1);
	}, 25_000);

	test("截断使任务失败而不改 Git，手填分支仍沿用原来的设置", async () => {
		const root = await createWorkflow({ cwd: repoPath, requestId: generateId() }, actor, signal());
		const task = enqueue(root.id, proposal(root.id, { title: "保留原标题", inheritConfig: [] }));
		startWorkflowWorktreeQueue(true, {
			suggest: async () => {
				throw new WorktreeBranchNameError("truncated");
			},
		});
		expect(await waitForTask(root.id, task.id, "failed")).toMatchObject({
			failure: "naming_truncated",
			canRetry: true,
			canSetBranch: true,
		});
		expect(await checkouts()).toHaveLength(0);
		const branch = "custom/recover-name";
		expect(retry(root.id, task.id, branch)).toMatchObject({ status: "queued", branch });
		wakeWorkflowWorktreeQueue();
		const done = await waitForTask(root.id, task.id, "succeeded");
		expect(
			readWorkflowGraph(root.id, actor).nodes.find(({ id }) => id === done.createdId),
		).toMatchObject({ branch, title: "保留原标题" });
	}, 25_000);
});
test("个人子工作树排序置顶、预设范围和职责版本相互独立", async () => {
	const root = await createWorkflow({ cwd: repoPath, requestId: generateId() }, actor, signal());
	const duties = [
		{ name: "审阅", text: "验证边界和回归" },
		{ name: "测试", text: "运行定向回归" },
	];
	const a = await addWorkflowWorktree(
		root.id,
		{ requestId: generateId(), branch: "alpha", duties },
		actor,
		signal(),
	);
	const b = await addWorkflowWorktree(
		root.id,
		{ requestId: generateId(), branch: "beta", sourceId: a.createdId, inheritPrompt: true },
		actor,
		signal(),
	);
	expect(readWorkflowDuties(root.id, a.createdId, actor)).toEqual({ revision: 0, duties });
	expect(readWorkflowDuties(root.id, b.createdId, actor).duties).toEqual([]);
	const next = changeWorkflowNavigation(root.id, actor, {
		kind: "move",
		expectedRevision: 0,
		childId: b.createdId,
		beforeId: a.createdId,
	});
	expect(next.children.map(({ id }) => id)).toEqual([b.createdId, a.createdId]);
	const pin = { kind: "pin", childId: a.createdId, pinned: true } as const;
	expect(() => changeWorkflowNavigation(root.id, actor, { ...pin, expectedRevision: 0 })).toThrow();
	changeWorkflowNavigation(root.id, actor, { ...pin, expectedRevision: 1 });
	expect(readWorkflowNavigation([root.id], actor)[0].children[0]).toMatchObject({
		id: a.createdId,
		pinned: true,
	});
	const other = { userId: generateId(), isAdmin: true };
	db.insert(users)
		.values({
			id: other.userId,
			username: other.userId,
			role: "admin",
			passwordHash: "fixture",
			createdAt: new Date().toISOString(),
		})
		.run();
	expect(readWorkflowNavigation([root.id], other)[0].children.every(({ pinned }) => !pinned)).toBe(
		true,
	);
	saveWorkflowPreset(root.id, actor, {
		kind: "duty",
		scope: "global",
		name: "私人",
		value: "自己可用",
	});
	saveWorkflowPreset(root.id, actor, {
		kind: "duty",
		scope: "workflow",
		name: "共享",
		value: "同流可用",
	});
	expect(readWorkflowPresets(root.id, actor)).toHaveLength(2);
	expect(readWorkflowPresets(root.id, other)).toMatchObject([{ scope: "workflow", name: "共享" }]);
	expect(
		changeWorkflowDuties(root.id, a.createdId, actor, { expectedRevision: 0, duties: [] }),
	).toEqual({ revision: 1, duties: [] });
	expect(() =>
		changeWorkflowDuties(root.id, a.createdId, actor, { expectedRevision: 0, duties }),
	).toThrow();
});

test("HTTP 只原地编辑自己的全局职责预设，拒绝重名、过期和越权更新", async () => {
	const root = await createWorkflow({ cwd: repoPath, requestId: generateId() }, actor, signal());
	const admin = { userId: generateId(), isAdmin: true };
	db.insert(users)
		.values({
			id: admin.userId,
			username: admin.userId,
			role: "admin",
			passwordHash: "fixture",
			createdAt: new Date().toISOString(),
		})
		.run();
	const old = { name: "审阅", text: "旧说明" };
	const next = { name: "发布职责", text: "新说明" };
	const personal = (name: string, value: string, principal = actor) =>
		saveWorkflowPreset(root.id, principal, { kind: "duty", scope: "global", name, value });
	const preset = personal(old.name, old.text);
	const duplicate = personal("QA", "测试说明");
	const others = personal(next.name, "管理员的说明", admin);
	const shared = saveWorkflowPreset(root.id, actor, {
		kind: "duty",
		scope: "workflow",
		name: next.name,
		value: "当前工作流说明",
	});
	const condition = saveWorkflowPreset(root.id, actor, {
		kind: "condition",
		scope: "global",
		name: next.name,
		value: { kind: "userRequested" },
	});
	const duties = changeWorkflowDuties(root.id, root.id, actor, {
		expectedRevision: 0,
		duties: [old],
	});

	const patchAs = (principal: typeof actor) => patchPresetAs(principal, `/${root.id}/presets`);
	const patch = patchAs(actor);
	const input = { ...next, expected: old };
	const withoutRootAccess = patchPresetAs(actor, `/${generateId()}/presets`);
	expect((await withoutRootAccess(preset.id, input)).status).toBe(404);
	for (const [asUser, id] of [
		[patchAs(admin), preset.id],
		[patch, others.id],
		[patch, shared.id],
		[patch, condition.id],
	] as const) {
		expect((await asUser(id, input)).status).toBe(404);
	}
	expect((await patch(preset.id, { ...input, scope: "workflow" })).status).toBe(400);
	const collision = await patch(preset.id, { ...input, name: "ｑａ" });
	expect(collision.status).toBe(409);
	expect(await collision.json()).toEqual({ code: "WORKFLOW_PRESET_EXISTS" });

	const updated = { ...preset, name: next.name, value: next.text };
	for (let i = 0; i < 2; i++) {
		const response = await patch(preset.id, input);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual(updated);
	}
	const stale = await patch(preset.id, { ...input, text: "过期的修改" });
	expect(stale.status).toBe(409);
	expect(await stale.json()).toEqual({ code: "WORKFLOW_PRESET_CHANGED" });
	expect(readWorkflowPresets(root.id, actor)).toEqual(
		expect.arrayContaining([updated, duplicate, shared, condition]),
	);
	expect(readWorkflowPresets(root.id, actor)).toHaveLength(4);
	expect(readWorkflowDuties(root.id, root.id, actor)).toEqual(duties);
}, 20_000);

test("套路无需工作流就能读取和原地修改三类全局预设，重试幂等且拒绝覆盖新值", async () => {
	const app = workflowApiAs();
	const list = async () => {
		const response = await app.request("/presets/global");
		expect(response.status).toBe(200);
		return response.json();
	};
	expect(await list()).toEqual({ presets: [] });
	const patch = patchPresetAs(actor);
	const cases = [
		{
			kind: "condition",
			value: { kind: "sessionEnded" },
			next: { kind: "custom", text: "测试通过时" },
		},
		{
			kind: "content",
			value: { kind: "custom", text: "简要摘要" },
			next: { kind: "conclusionToTrigger" },
		},
		{ kind: "duty", value: "复核", next: "核对测试覆盖" },
	] as const;
	const updated = [];
	for (const { kind, value, next } of cases) {
		const id = generateId();
		const expected = { name: "原预设", value };
		db.insert(workflowPresets)
			.values({ id, userId: actor.userId, kind, ...expected, nameKey: expected.name })
			.run();
		const change = { kind, name: "新版", value: next, expected };
		const result = { id, kind, name: change.name, scope: "global", value: next };
		for (let i = 0; i < 2; i++) {
			const response = await patch(id, change);
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual(result);
		}
		const stale = await patch(id, {
			...change,
			name: "过期更新",
			expected: { name: change.name, value },
		});
		expect(stale.status).toBe(409);
		expect(await stale.json()).toEqual({ code: "WORKFLOW_PRESET_CHANGED" });
		updated.push(result);
	}
	expect(await list()).toEqual({
		presets: updated.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
	});
});

test("套路只管理自己的全局预设，不改类别、当前工作流预设或他人内容", async () => {
	const root = await createWorkflow({ cwd: repoPath, requestId: generateId() }, actor, signal());
	const admin = { userId: generateId(), isAdmin: true };
	db.insert(users)
		.values({
			id: admin.userId,
			username: admin.userId,
			role: "admin",
			passwordHash: "fixture",
			createdAt: new Date().toISOString(),
		})
		.run();
	const base = { kind: "condition", name: "转交", value: { kind: "userRequested" } } as const;
	const own = saveWorkflowPreset(root.id, actor, { ...base, scope: "global" });
	const other = saveWorkflowPreset(root.id, admin, { ...base, scope: "global" });
	const local = saveWorkflowPreset(root.id, actor, { ...base, scope: "workflow" });
	const duplicate = saveWorkflowPreset(root.id, actor, { ...base, name: "QA", scope: "global" });
	const patch = patchPresetAs(actor);
	const input = {
		...base,
		value: { kind: "sessionEnded" },
		expected: { name: base.name, value: base.value },
	};
	expect((await patchPresetAs(admin)(own.id, input)).status).toBe(404);
	for (const id of [local.id, other.id]) expect((await patch(id, input)).status).toBe(404);
	const wrongKind = await patch(own.id, {
		kind: "duty",
		name: "职责",
		value: "检查",
		expected: { name: base.name, value: "旧" },
	});
	expect(wrongKind.status).toBe(404);
	for (const invalid of [
		{ ...input, scope: "global" },
		{ ...input, name: " " },
		{ ...input, name: "换\n行" },
		{ ...input, userId: admin.userId },
		{ ...input, value: { kind: "conclusionToTrigger" } },
		{ ...input, expected: { name: base.name, value: { kind: "conclusion" } } },
		{ ...input, value: { kind: "custom", text: "测".repeat(700) } },
	])
		expect((await patch(own.id, invalid)).status).toBe(400);
	const collision = await patch(own.id, { ...input, name: "ｑａ" });
	expect(collision.status).toBe(409);
	expect(await collision.json()).toEqual({ code: "WORKFLOW_PRESET_EXISTS" });
	expect(await (await workflowApiAs().request("/presets/global")).json()).toEqual({
		presets: [duplicate, own],
	});
	expect((await patch(own.id, input)).status).toBe(200);
	expect(readWorkflowPresets(root.id, actor)).toEqual(
		expect.arrayContaining([local, { ...own, value: input.value }]),
	);
}, 20_000);
