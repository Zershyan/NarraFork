import {
	Alert,
	Button,
	Fieldset,
	Group,
	Modal,
	Select,
	Stack,
	Switch,
	Text,
	Textarea,
	TextInput,
} from "@mantine/core";
import {
	WORKFLOW_LIMITS,
	type WorkflowEdge,
	type WorkflowGraph,
	type WorkflowNode,
} from "@shared/workflow";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useWorkflowAction } from "../../../hooks/useWorkflow";
import { ApiError } from "../../../lib/api/client";
import { describeApiError } from "../../../lib/api-error";
import type { RecentTabsScope } from "../../../lib/recent-tabs-owner";
import {
	type WorkflowDirectionDraft,
	workflowDirections,
	workflowPairEdges,
	workflowPairVersion,
} from "../../../lib/workflow-ui";

export interface WorkflowConnectionSelection {
	firstId: string;
	secondId?: string;
	startOutgoing?: boolean;
}

export function WorkflowConnectionDialog({
	graph,
	selection,
	scope,
	onClose,
}: {
	graph: WorkflowGraph;
	selection: WorkflowConnectionSelection;
	scope: RecentTabsScope;
	onClose: () => void;
}) {
	const { t } = useTranslation("narrators");
	const [secondId, setSecondId] = useState(selection.secondId ?? null);
	const [busy, setBusy] = useState(false);
	const first = graph.nodes.find((node) => node.id === selection.firstId);
	const second = graph.nodes.find((node) => node.id === secondId);
	return (
		<Modal opened onClose={() => !busy && onClose()} title={t("workflow.editRule")} size="lg">
			<Stack gap="sm">
				{!selection.secondId && (
					<Select
						label={t("workflow.linkTarget")}
						data={graph.nodes
							.filter((node) => node.id !== first?.id && node.available)
							.map((node) => ({ value: node.id, label: node.title }))}
						value={secondId}
						onChange={setSecondId}
						disabled={busy}
						comboboxProps={{ withinPortal: false }}
						searchable
					/>
				)}
				{first && second && first.id !== second.id ? (
					<WorkflowDirectionForm
						key={`${first.id}:${second.id}`}
						first={first}
						second={second}
						graph={graph}
						scope={scope}
						startOutgoing={selection.startOutgoing ?? !selection.secondId}
						onClose={onClose}
						onBusy={setBusy}
					/>
				) : (
					selection.secondId && <Text c="dimmed">{t("workflow.unavailableNode")}</Text>
				)}
			</Stack>
		</Modal>
	);
}

function draftFor(edge: WorkflowEdge | undefined, enabled: boolean): WorkflowDirectionDraft {
	return { enabled: !!edge || enabled, typeId: edge?.typeId ?? null, prompt: edge?.prompt ?? "" };
}

type DraftPair = [WorkflowDirectionDraft, WorkflowDirectionDraft];
const untyped = "__untyped__";

function WorkflowDirectionForm({
	first,
	second,
	graph,
	scope,
	startOutgoing,
	onBusy,
	onClose,
}: {
	first: WorkflowNode;
	second: WorkflowNode;
	graph: WorkflowGraph;
	scope: RecentTabsScope;
	startOutgoing: boolean;
	onBusy: (busy: boolean) => void;
	onClose: () => void;
}) {
	const { t } = useTranslation("narrators");
	const action = useWorkflowAction(graph.rootId, scope);
	const currentEdges = workflowPairEdges(graph.edges, first.id, second.id);
	const currentVersion = workflowPairVersion(graph.edges, first.id, second.id);
	const [version, setVersion] = useState(() => ({
		revision: graph.revision,
		pair: currentVersion,
	}));
	const [drafts, setDrafts] = useState<DraftPair>(() => [
		draftFor(currentEdges[0], startOutgoing),
		draftFor(currentEdges[1], false),
	]);
	const [newType, setNewType] = useState<{ index: 0 | 1; name: string } | null>(null);
	const [conflict, setConflict] = useState(false);
	const needsReload =
		conflict || currentVersion !== version.pair || graph.revision !== version.revision;
	const canEdit = graph.canWrite && !action.isPending;
	const valid = drafts.every((draft) => !draft.enabled || !!draft.prompt.trim());
	const updateDraft = (index: 0 | 1, patch: Partial<WorkflowDirectionDraft>) =>
		setDrafts((current) =>
			index === 0
				? [{ ...current[0], ...patch }, current[1]]
				: [current[0], { ...current[1], ...patch }],
		);

	const addType = async () => {
		const name = newType?.name.trim();
		if (!newType || !name || !canEdit) return;
		onBusy(true);
		try {
			const result = await action.mutateAsync({ kind: "patch", input: { kind: "addType", name } });
			const fold = (value: string) => value.normalize("NFKC").toLowerCase();
			const type = result.types.find((candidate) => fold(candidate.name) === fold(name));
			if (type) updateDraft(newType.index, { typeId: type.id });
			setNewType(null);
			// 新建类型可推进图修订号，但不能覆盖此会话对已被另一个视图编辑的方向。
			if (workflowPairVersion(result.edges, first.id, second.id) === version.pair)
				setVersion({ revision: result.revision, pair: version.pair });
		} catch {
			// 行内显示 API 错误，未保存的规则保留。
		} finally {
			onBusy(false);
		}
	};
	const submit = async () => {
		if (!canEdit || needsReload || !valid) return;
		onBusy(true);
		try {
			await action.mutateAsync({
				kind: "patch",
				input: {
					kind: "edges",
					expectedRevision: version.revision,
					firstId: first.id,
					secondId: second.id,
					directions: workflowDirections(first, second, drafts),
				},
			});
			onClose();
		} catch (error) {
			if (error instanceof ApiError && error.data?.code === "WORKFLOW_CONFLICT") setConflict(true);
		} finally {
			onBusy(false);
		}
	};

	return (
		<Stack gap="sm">
			<Text size="xs" c="dimmed">
				{t("workflow.removeDirection")}
			</Text>
			{needsReload && (
				<Alert color="yellow" role="alert">
					<Group gap="xs">
						<Text size="sm">{t("workflow.ruleConflict")}</Text>
						<Button
							size="compact-xs"
							variant="light"
							disabled={action.isPending}
							onClick={() => {
								setDrafts([draftFor(currentEdges[0], false), draftFor(currentEdges[1], false)]);
								setVersion({ revision: graph.revision, pair: currentVersion });
								setConflict(false);
								action.reset();
							}}
						>
							{t("workflow.reloadRules")}
						</Button>
					</Group>
				</Alert>
			)}
			{([0, 1] as const).map((index) => {
				const draft = drafts[index];
				const [from, to] = index === 0 ? [first, second] : [second, first];
				return (
					<Fieldset
						key={index}
						legend={t("workflow.direction", { from: from.title, to: to.title })}
					>
						<Stack gap="xs">
							<Switch
								label={t("workflow.directionEnabled")}
								checked={draft.enabled}
								disabled={!canEdit}
								onChange={(event) => updateDraft(index, { enabled: event.currentTarget.checked })}
							/>
							{draft.enabled && (
								<>
									<Group align="end" gap="xs" wrap="wrap">
										<Select
											style={{ flex: 1 }}
											label={t("workflow.type")}
											data={[
												{ value: untyped, label: t("workflow.untyped") },
												...graph.types.map((type) => ({ value: type.id, label: type.name })),
											]}
											value={draft.typeId ?? untyped}
											onChange={(value) =>
												updateDraft(index, { typeId: value === untyped ? null : value })
											}
											disabled={!canEdit}
											allowDeselect={false}
											comboboxProps={{ withinPortal: false }}
										/>
										<Button
											variant="light"
											disabled={!canEdit || graph.types.length >= WORKFLOW_LIMITS.types}
											title={
												graph.types.length >= WORKFLOW_LIMITS.types
													? t("workflow.typeLimit")
													: undefined
											}
											onClick={() => setNewType({ index, name: "" })}
										>
											{t("workflow.addType")}
										</Button>
									</Group>
									{newType?.index === index && (
										<Group gap="xs" align="end" wrap="wrap">
											<TextInput
												style={{ flex: 1 }}
												label={t("workflow.typeName")}
												value={newType.name}
												disabled={!canEdit}
												onChange={(event) => setNewType({ index, name: event.currentTarget.value })}
												maxLength={WORKFLOW_LIMITS.typeName}
												onKeyDown={(event) => {
													if (event.key === "Enter") void addType();
												}}
											/>
											<Button
												variant="light"
												disabled={!canEdit || !newType.name.trim()}
												onClick={() => void addType()}
											>
												{t("workflow.addType")}
											</Button>
											<Button variant="subtle" disabled={!canEdit} onClick={() => setNewType(null)}>
												{t("common:cancel")}
											</Button>
										</Group>
									)}
									<Textarea
										label={t("workflow.prompt")}
										description={t("workflow.promptHint")}
										value={draft.prompt}
										disabled={!canEdit}
										onChange={(event) => updateDraft(index, { prompt: event.currentTarget.value })}
										maxLength={WORKFLOW_LIMITS.prompt}
										minRows={3}
										required
									/>
								</>
							)}
						</Stack>
					</Fieldset>
				);
			})}
			{action.error && !conflict && (
				<Alert color="red" role="alert" title={t("workflow.actionFailed")}>
					{describeApiError(action.error, t).message}
				</Alert>
			)}
			<Group justify="flex-end">
				<Button variant="default" onClick={onClose} disabled={action.isPending}>
					{t("common:cancel")}
				</Button>
				<Button
					disabled={!canEdit || needsReload || !valid}
					loading={action.isPending}
					onClick={() => void submit()}
				>
					{t("common:save")}
				</Button>
			</Group>
		</Stack>
	);
}
