import {
	Alert,
	Badge,
	Button,
	Group,
	Modal,
	Paper,
	ScrollArea,
	Select,
	SimpleGrid,
	Stack,
	Text,
} from "@mantine/core";
import type { WorkflowGraph } from "@shared/workflow";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { RecentTabsScope } from "../../../lib/recent-tabs-owner";
import {
	sameWorkflowPair,
	type WorkflowSessionPair,
	workflowCloneDrafts,
	workflowCloneSources,
	workflowConnectionLabels,
	workflowConnectionMembers,
	workflowPairVersion,
} from "../../../lib/workflow-ui";
import { type WorkflowCloneSeed, WorkflowDirectionForm } from "./WorkflowDirectionForm";

type CloneStep =
	| { kind: "preview" }
	| { kind: "edit"; target: WorkflowSessionPair; seed: WorkflowCloneSeed }
	| { kind: "saved"; first: string; second: string };
type ClonePreview = NonNullable<ReturnType<typeof workflowCloneDrafts>>;

export function WorkflowCloneConnectionsDialog({
	graph,
	scope,
	onClose,
}: {
	graph: WorkflowGraph;
	scope: RecentTabsScope;
	onClose: () => void;
}) {
	const { t } = useTranslation("narrators");
	const [sourceId, setSourceId] = useState<string | null>(null);
	const [targetA, setTargetA] = useState<string | null>(null);
	const [targetB, setTargetB] = useState<string | null>(null);
	const [step, setStep] = useState<CloneStep>({ kind: "preview" });
	const [busy, setBusy] = useState(false);
	const sources = useMemo(
		() => workflowCloneSources({ nodes: graph.nodes, edges: graph.edges }),
		[graph.nodes, graph.edges],
	);
	const members = workflowConnectionMembers(graph.nodes);
	const labels = workflowConnectionLabels(members);
	const label = (id: string) => labels.get(id) ?? id;
	const source = sources.find(({ id }) => id === sourceId);
	const target =
		targetA && targetB && targetA !== targetB && labels.has(targetA) && labels.has(targetB)
			? ([targetA, targetB] as const)
			: null;
	const preview = source && target ? workflowCloneDrafts(graph.edges, source.pair, target) : null;
	const hasOverwrite = preview?.some(({ kind }) => kind === "overwrite");
	const targetOptions = (other: string | null) =>
		members.map(({ id }) => ({
			value: id,
			label: label(id),
			disabled: id === other || !!(other && source && sameWorkflowPair(source.pair, [id, other])),
		}));
	const setSource = (value: string | null) => {
		setSourceId(value);
		const selected = sources.find(({ id }) => id === value);
		if (selected && target && sameWorkflowPair(selected.pair, target)) setTargetB(null);
	};
	const fillDraft = () => {
		if (!source || !target || !preview || !graph.canWrite) return;
		setStep({
			kind: "edit",
			target,
			seed: {
				values: [preview[0].draft, preview[1].draft],
				version: { revision: graph.revision, pair: workflowPairVersion(graph.edges, ...target) },
				source: source.pair,
				sourceVersion: workflowPairVersion(graph.edges, ...source.pair),
			},
		});
	};
	const selectProps = {
		searchable: true,
		nothingFoundMessage: t("workflow.clone.noMatches"),
		comboboxProps: { withinPortal: false },
	};
	const edit = step.kind === "edit" ? step : null;
	const first = edit && graph.nodes.find(({ id }) => id === edit.target[0]);
	const second = edit && graph.nodes.find(({ id }) => id === edit.target[1]);
	const repreview = () => setStep({ kind: "preview" });
	return (
		<Modal opened size="lg" title={t("workflow.clone.title")} onClose={() => !busy && onClose()}>
			{step.kind === "preview" && (
				<Stack gap="sm">
					<Text size="sm" c="dimmed">
						{t("workflow.clone.directionHint")}
					</Text>
					{sources.length ? (
						<>
							<Select
								{...selectProps}
								label={t("workflow.clone.source")}
								data={sources.map(({ id, first, second }) => ({
									value: id,
									label: t("workflow.clone.sourceOption", { first, second }),
								}))}
								value={source?.id ?? null}
								onChange={setSource}
							/>
							<SimpleGrid cols={{ base: 1, sm: 2 }} spacing="xs">
								<Select
									{...selectProps}
									label={t("workflow.clone.first")}
									data={targetOptions(targetB)}
									value={targetA && labels.has(targetA) ? targetA : null}
									onChange={setTargetA}
								/>
								<Select
									{...selectProps}
									label={t("workflow.clone.second")}
									data={targetOptions(targetA)}
									value={targetB && labels.has(targetB) ? targetB : null}
									onChange={setTargetB}
								/>
							</SimpleGrid>
							{preview && source && target && (
								<CloneDirectionsPreview
									preview={preview}
									types={graph.types}
									source={[source.first, source.second]}
									target={[label(target[0]), label(target[1])]}
								/>
							)}
						</>
					) : (
						<Text size="sm" c="dimmed">
							{t("workflow.clone.sourceEmpty")}
						</Text>
					)}
					<Group justify="flex-end" gap="xs">
						<Button variant="default" onClick={onClose}>
							{t("common:cancel")}
						</Button>
						<Button disabled={!graph.canWrite || !preview} onClick={fillDraft}>
							{t(hasOverwrite ? "workflow.clone.confirmOverwrite" : "workflow.clone.fill")}
						</Button>
					</Group>
				</Stack>
			)}
			{edit &&
				(first && second ? (
					<Stack gap="sm">
						<Text size="sm" c="dimmed">
							{t("workflow.clone.draftHint")}
						</Text>
						<WorkflowDirectionForm
							graph={graph}
							scope={scope}
							first={{ ...first, title: label(first.id) }}
							second={{ ...second, title: label(second.id) }}
							clone={{ ...edit.seed, onRepreview: repreview }}
							onBusy={setBusy}
							onCancel={onClose}
							onSaved={() =>
								setStep({ kind: "saved", first: label(first.id), second: label(second.id) })
							}
						/>
					</Stack>
				) : (
					<Stack gap="sm">
						<Alert color="yellow" role="alert">
							{t("workflow.clone.targetUnavailable")}
						</Alert>
						<Group justify="flex-end">
							<Button onClick={repreview}>{t("workflow.clone.repreview")}</Button>
						</Group>
					</Stack>
				))}
			{step.kind === "saved" && (
				<Stack gap="sm">
					<Text size="sm" role="status">
						{t("workflow.clone.saved", { first: step.first, second: step.second })}
					</Text>
					<Group justify="flex-end" gap="xs">
						<Button variant="default" onClick={onClose}>
							{t("common:close")}
						</Button>
						<Button
							onClick={() => {
								setTargetA(null);
								setTargetB(null);
								setStep({ kind: "preview" });
							}}
						>
							{t("workflow.clone.again")}
						</Button>
					</Group>
				</Stack>
			)}
		</Modal>
	);
}

const previewColors = { add: "green", overwrite: "orange", keep: "gray", empty: "gray" } as const;

function CloneDirectionsPreview({
	preview,
	types,
	source,
	target,
}: {
	preview: ClonePreview;
	types: WorkflowGraph["types"];
	source: readonly [string, string];
	target: readonly [string, string];
}) {
	const { t } = useTranslation("narrators");
	return (
		<Stack gap="xs">
			{([0, 1] as const).map((index) => {
				const other = index === 0 ? 1 : 0;
				const { draft, kind } = preview[index];
				const sourceDirection = t("workflow.direction", { from: source[index], to: source[other] });
				const type = types.find(({ id }) => id === draft.typeId)?.name ?? t("workflow.untyped");
				return (
					<Paper key={index} withBorder p="xs">
						<Stack gap={3}>
							<Group justify="space-between" gap="xs">
								<Text size="sm" fw={600}>
									{t("workflow.direction", { from: target[index], to: target[other] })}
								</Text>
								<Badge variant="light" color={previewColors[kind]}>
									{t(`workflow.clone.${kind}`)}
								</Badge>
							</Group>
							{(kind === "add" || kind === "overwrite") && (
								<Text size="xs" c="dimmed">
									{t("workflow.clone.fromDirection", { direction: sourceDirection })}
								</Text>
							)}
							{draft.enabled && (
								<>
									<Text size="xs" c="dimmed">
										{type}
									</Text>
									<ScrollArea.Autosize mah={92} type="auto">
										<Text size="sm" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
											{draft.prompt}
										</Text>
									</ScrollArea.Autosize>
								</>
							)}
						</Stack>
					</Paper>
				);
			})}
		</Stack>
	);
}
