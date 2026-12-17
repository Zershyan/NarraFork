import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { z } from "zod";
import { ValidationError } from "../lib/errors";
import { narratorPrincipalOf } from "../lib/narrator-access";
import {
	workflowBranchNamingSchema,
	workflowCreateSchema,
	workflowDirectorySchema,
	workflowDutiesSchema,
	workflowDutyPresetUpdateSchema,
	workflowGlobalPresetUpdateSchema,
	workflowGraphMutationSchema,
	workflowNavigationMutationSchema,
	workflowNavigationSchema,
	workflowOperationSchema,
	workflowPresetSchema,
	workflowWorktreeSchema,
	workflowWorktreeTaskRetrySchema,
	workflowWorktreeTaskSchema,
} from "../lib/validators/workflows";
import {
	changeWorkflowNavigation,
	mutateWorkflowGraph,
	readWorkflowGraph,
	readWorkflowNavigation,
} from "../services/workflow-graph";
import {
	addWorkflowWorktree,
	changeWorkflowWorktree,
	createWorkflow,
	readWorkflowBranches,
	refreshWorkflow,
	suggestWorkflowWorktreeBranch,
	workflowDirectoryState,
} from "../services/workflow-service";
import {
	changeWorkflowDuties,
	readWorkflowDuties,
	readWorkflowPresets,
	saveWorkflowPreset,
	updateGlobalDutyPreset,
	updateGlobalWorkflowPreset,
} from "../services/workflow-settings";
import { changeWorkflowSummary, readWorkflowSummary } from "../services/workflow-summary";
import {
	wakeWorkflowWorktreeQueue,
	workflowWorktreeQueueEpoch,
} from "../services/workflow-worktree-task-queue";
import {
	enqueueWorkflowWorktreeTask,
	listWorkflowWorktreeTasks,
	readWorkflowWorktreeTask,
	retryWorkflowWorktreeTask,
} from "../services/workflow-worktree-tasks";

export const workflowRoutes = new Hono();
workflowRoutes.use("*", bodyLimit({ maxSize: 24 * 1024 }));
workflowRoutes.use("*", async (c, next) => {
	c.header("Cache-Control", "no-store");
	await next();
});

async function parseBody<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
	let body: unknown;
	try {
		body = await c.req.json();
	} catch {
		throw new ValidationError("Request body must be JSON");
	}
	const result = schema.safeParse(body);
	if (!result.success) throw new ValidationError("Invalid workflow request");
	return result.data;
}

workflowRoutes.post("/directory", async (c) => {
	const { cwd, deviceId } = await parseBody(c, workflowDirectorySchema);
	return c.json({
		state: await workflowDirectoryState(cwd, deviceId, narratorPrincipalOf(c), c.req.raw.signal),
	});
});

workflowRoutes.post("/navigation", async (c) => {
	const { ids } = await parseBody(c, workflowNavigationSchema);
	return c.json({ roots: readWorkflowNavigation(ids, narratorPrincipalOf(c)) });
});

workflowRoutes.post("/", async (c) => {
	const input = await parseBody(c, workflowCreateSchema);
	return c.json(await createWorkflow(input, narratorPrincipalOf(c), c.req.raw.signal), 201);
});

workflowRoutes.get("/presets/global", (c) =>
	c.json({ presets: readWorkflowPresets(null, narratorPrincipalOf(c)) }),
);

workflowRoutes.patch("/presets/global/:presetId", async (c) => {
	const input = await parseBody(c, workflowGlobalPresetUpdateSchema);
	return c.json(
		updateGlobalWorkflowPreset(null, c.req.param("presetId"), narratorPrincipalOf(c), input),
	);
});

workflowRoutes.get("/:id", async (c) => {
	const id = c.req.param("id");
	const actor = narratorPrincipalOf(c);
	return c.json(
		c.req.query("snapshot") === "1"
			? readWorkflowGraph(id, actor)
			: await refreshWorkflow(id, actor, c.req.raw.signal),
	);
});

workflowRoutes.post("/:id/refresh", async (c) =>
	c.json(await refreshWorkflow(c.req.param("id"), narratorPrincipalOf(c), c.req.raw.signal, true)),
);

workflowRoutes.patch("/:id", async (c) => {
	const input = await parseBody(c, workflowGraphMutationSchema);
	return c.json(mutateWorkflowGraph(c.req.param("id"), narratorPrincipalOf(c), input));
});

workflowRoutes.patch("/:id/navigation", async (c) => {
	const input = await parseBody(c, workflowNavigationMutationSchema);
	return c.json(changeWorkflowNavigation(c.req.param("id"), narratorPrincipalOf(c), input));
});

workflowRoutes.get("/:id/presets", (c) =>
	c.json({ presets: readWorkflowPresets(c.req.param("id"), narratorPrincipalOf(c)) }),
);

workflowRoutes.post("/:id/presets", async (c) => {
	const input = await parseBody(c, workflowPresetSchema);
	return c.json(saveWorkflowPreset(c.req.param("id"), narratorPrincipalOf(c), input), 201);
});

workflowRoutes.patch("/:id/presets/:presetId", async (c) => {
	const input = await parseBody(c, workflowDutyPresetUpdateSchema);
	return c.json(
		updateGlobalDutyPreset(
			c.req.param("id"),
			c.req.param("presetId"),
			narratorPrincipalOf(c),
			input,
		),
	);
});

workflowRoutes.get("/:id/members/:memberId/duties", (c) =>
	c.json(readWorkflowDuties(c.req.param("id"), c.req.param("memberId"), narratorPrincipalOf(c))),
);

workflowRoutes.patch("/:id/members/:memberId/duties", async (c) => {
	const input = await parseBody(c, workflowDutiesSchema);
	return c.json(
		changeWorkflowDuties(c.req.param("id"), c.req.param("memberId"), narratorPrincipalOf(c), input),
	);
});
workflowRoutes.get("/:id/branches", async (c) =>
	c.json(await readWorkflowBranches(c.req.param("id"), narratorPrincipalOf(c), c.req.raw.signal)),
);

workflowRoutes.post("/:id/worktrees/branch-name", async (c) => {
	const input = await parseBody(c, workflowBranchNamingSchema);
	return c.json(
		await suggestWorkflowWorktreeBranch(
			c.req.param("id"),
			input,
			narratorPrincipalOf(c),
			c.req.raw.signal,
		),
	);
});
workflowRoutes.post("/:id/worktrees", async (c) => {
	const input = await parseBody(c, workflowWorktreeSchema);
	return c.json(
		await addWorkflowWorktree(c.req.param("id"), input, narratorPrincipalOf(c), c.req.raw.signal),
	);
});

workflowRoutes.post("/:id/worktree-tasks", async (c) => {
	const input = await parseBody(c, workflowWorktreeTaskSchema);
	const task = enqueueWorkflowWorktreeTask(
		c.req.param("id"),
		input,
		narratorPrincipalOf(c),
		workflowWorktreeQueueEpoch(),
	);
	wakeWorkflowWorktreeQueue();
	return c.json({ task }, 202);
});

workflowRoutes.get("/:id/worktree-tasks", (c) =>
	c.json({
		tasks: listWorkflowWorktreeTasks(c.req.param("id"), narratorPrincipalOf(c)),
	}),
);

workflowRoutes.get("/:id/worktree-tasks/:taskId", (c) =>
	c.json({
		task: readWorkflowWorktreeTask(
			c.req.param("id"),
			c.req.param("taskId"),
			narratorPrincipalOf(c),
		),
	}),
);

workflowRoutes.post("/:id/worktree-tasks/:taskId/retry", async (c) => {
	const { branch } = await parseBody(c, workflowWorktreeTaskRetrySchema);
	const task = retryWorkflowWorktreeTask(
		c.req.param("id"),
		c.req.param("taskId"),
		narratorPrincipalOf(c),
		workflowWorktreeQueueEpoch(),
		branch,
	);
	wakeWorkflowWorktreeQueue();
	return c.json({ task }, 202);
});
workflowRoutes.get("/:id/worktrees/:childId/summary", (c) =>
	c.json({
		summary: readWorkflowSummary(c.req.param("id"), c.req.param("childId"), narratorPrincipalOf(c)),
	}),
);

for (const action of ["retry", "skip"] as const) {
	workflowRoutes.post(`/:id/worktrees/:childId/summary/${action}`, (c) =>
		c.json({
			summary: changeWorkflowSummary(
				c.req.param("id"),
				c.req.param("childId"),
				narratorPrincipalOf(c),
				action,
			),
		}),
	);
}

for (const kind of ["archive", "remove"] as const) {
	workflowRoutes.post(`/:id/worktrees/:childId/${kind}`, async (c) => {
		const { requestId } = await parseBody(c, workflowOperationSchema);
		return c.json(
			await changeWorkflowWorktree(
				c.req.param("id"),
				c.req.param("childId"),
				kind,
				requestId,
				narratorPrincipalOf(c),
				c.req.raw.signal,
			),
		);
	});
}
