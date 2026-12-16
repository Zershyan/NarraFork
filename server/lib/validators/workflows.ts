import { GIT_BRANCH_NAME_MAX, isValidGitBranchName } from "@shared/git-branches";
import { WORKTREE_REQUIREMENT_MAX } from "@shared/narrator-worktrees";
import {
	isValidWorkflowWorktreeName,
	isWorkflowBranchRef,
	WORKFLOW_LIMITS,
	type WorkflowBranchRef,
	workflowConditionPresets,
	workflowContentPresets,
	workflowSessionConfigParts,
} from "@shared/workflow";
import { z } from "zod";

const id = z
	.string()
	.min(1)
	.max(128)
	.regex(/^[\w-]+$/u);
const requestId = id.min(16);
const directory = z.string().trim().min(1).max(4096);
const coordinate = z.number().min(-WORKFLOW_LIMITS.coordinate).max(WORKFLOW_LIMITS.coordinate);
const position = z.strictObject({ x: coordinate, y: coordinate });

const revision = z.number().int().nonnegative();
const presetName = z
	.string()
	.trim()
	.min(1)
	.max(WORKFLOW_LIMITS.typeName)
	.regex(/^[^\p{Cc}]+$/u);
const ruleText = z
	.string()
	.trim()
	.min(1)
	.max(WORKFLOW_LIMITS.ruleTextBytes)
	.refine((text) => Buffer.byteLength(text) <= WORKFLOW_LIMITS.ruleTextBytes);
const custom = z.strictObject({ kind: z.literal("custom"), text: ruleText });
const condition = z.union([z.strictObject({ kind: z.enum(workflowConditionPresets) }), custom]);
const content = z.union([z.strictObject({ kind: z.enum(workflowContentPresets) }), custom]);
const rule = z.strictObject({ condition, content });
const duty = z.strictObject({ name: presetName, text: ruleText });
const duties = z.array(duty).max(WORKFLOW_LIMITS.duties);

export const workflowDutiesSchema = z.strictObject({ expectedRevision: revision, duties });
export const workflowDutyPresetUpdateSchema = duty.extend({ expected: duty });

const scope = z.enum(["workflow", "global"]);
export const workflowPresetSchema = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("condition"), scope, name: presetName, value: condition }),
	z.strictObject({ kind: z.literal("content"), scope, name: presetName, value: content }),
	z.strictObject({ kind: z.literal("duty"), scope, name: presetName, value: ruleText }),
]);

function presetUpdate<K extends string, V extends z.ZodType>(kind: K, value: V) {
	const fields = z.strictObject({ name: presetName, value });
	return fields.extend({ kind: z.literal(kind), expected: fields });
}

export const workflowGlobalPresetUpdateSchema = z.discriminatedUnion("kind", [
	presetUpdate("condition", condition),
	presetUpdate("content", content),
	presetUpdate("duty", ruleText),
]);

const ordering = { expectedRevision: revision, childId: id };
export const workflowNavigationMutationSchema = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("pin"), ...ordering, pinned: z.boolean() }),
	z.strictObject({ kind: z.literal("move"), ...ordering, beforeId: id.nullable() }),
]);

const endpoints = { fromId: id, toId: id };
const workflowDirectionSchema = z.union([
	z.strictObject({ ...endpoints, typeId: z.null(), prompt: z.literal(""), rule }),
	z.strictObject({
		...endpoints,
		typeId: id.nullable(),
		prompt: z.string().trim().min(1).max(WORKFLOW_LIMITS.prompt),
	}),
]);

export const workflowNavigationSchema = z.strictObject({
	ids: z.array(id).max(WORKFLOW_LIMITS.navigationRoots),
});

export const workflowDirectorySchema = z.strictObject({
	cwd: directory,
	deviceId: id.optional(),
});

export const workflowCreateSchema = workflowDirectorySchema.extend({
	gitUrl: z.string().trim().max(2048).optional(),
	title: z.string().trim().min(1).max(WORKFLOW_LIMITS.title).optional(),
	model: z.string().trim().min(1).max(256).optional(),
	startInPlanMode: z.boolean().optional(),
	contextProjectId: id.optional(),
	requestId,
});

export const workflowBranchNamingSchema = z.strictObject({
	sourceId: id,
	requirement: z.string().trim().min(1).max(WORKTREE_REQUIREMENT_MAX),
	model: workflowCreateSchema.shape.model,
	inheritModel: z.boolean().optional(),
});
const branchName = z.string().trim().max(GIT_BRANCH_NAME_MAX).refine(isValidGitBranchName);
const workflowWorktreeFields = z.strictObject({
	requestId,
	branch: branchName,
	branchMode: z.enum(["new", "existing"]).optional(),
	baseRef: z
		.custom<WorkflowBranchRef>((value) => typeof value === "string" && isWorkflowBranchRef(value))
		.optional(),
	worktreeName: z.string().refine(isValidWorkflowWorktreeName).optional(),
	title: workflowCreateSchema.shape.title,
	sourceId: id.optional(),
	inheritContext: z.enum(["fresh", "compressed", "full"]).optional(),
	model: workflowCreateSchema.shape.model,
	inheritModel: z.boolean().optional(),
	inheritPrompt: z.boolean().optional(),
	inheritConfig: z
		.array(z.enum(workflowSessionConfigParts))
		.max(workflowSessionConfigParts.length)
		.transform((parts) => workflowSessionConfigParts.filter((part) => parts.includes(part)))
		.optional(),
	position: position.optional(),
	duties: duties.optional(),
});

export const workflowWorktreeSchema = workflowWorktreeFields.refine(
	({ branchMode, baseRef }) => branchMode !== "existing" || baseRef === undefined,
);

export const workflowWorktreeTaskSchema = workflowWorktreeFields
	.omit({ branch: true, branchMode: true })
	.extend(workflowBranchNamingSchema.shape);

export const workflowWorktreeTaskRetrySchema = z.strictObject({ branch: branchName.optional() });

export const workflowOperationSchema = z.strictObject({ requestId });

export const workflowGraphMutationSchema = z.discriminatedUnion("kind", [
	z.strictObject({
		kind: z.literal("positions"),
		positions: z.array(position.extend({ id })).min(1).max(WORKFLOW_LIMITS.members),
	}),
	z.strictObject({
		kind: z.literal("addType"),
		name: z.string().trim().min(1).max(WORKFLOW_LIMITS.typeName),
	}),
	z.strictObject({
		kind: z.literal("edges"),
		expectedRevision: z.number().int().nonnegative(),
		firstId: id,
		secondId: id,
		directions: z.array(workflowDirectionSchema).max(2),
	}),
]);
