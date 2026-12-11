import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { z } from "zod";
import { ValidationError } from "../lib/errors";
import { narratorPrincipalOf } from "../lib/narrator-access";
import {
	workflowCreateSchema,
	workflowDirectorySchema,
	workflowGraphMutationSchema,
	workflowNavigationSchema,
	workflowOperationSchema,
	workflowWorktreeSchema,
} from "../lib/validators/workflows";
import {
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
	workflowDirectoryState,
} from "../services/workflow-service";
import { changeWorkflowSummary, readWorkflowSummary } from "../services/workflow-summary";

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

workflowRoutes.get("/:id/branches", async (c) =>
	c.json(await readWorkflowBranches(c.req.param("id"), narratorPrincipalOf(c), c.req.raw.signal)),
);

workflowRoutes.post("/:id/worktrees", async (c) => {
	const input = await parseBody(c, workflowWorktreeSchema);
	return c.json(
		await addWorkflowWorktree(c.req.param("id"), input, narratorPrincipalOf(c), c.req.raw.signal),
	);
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
