import { Badge, Button, Drawer, Group, Paper, Stack, Text } from "@mantine/core";
import type { WorkflowGraph, WorkflowNode } from "@shared/workflow";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";

export function WorkflowRecords({
	graph,
	kind,
	onClose,
	onRemove,
}: {
	graph: WorkflowGraph;
	kind: "archive" | "checks";
	onClose: () => void;
	onRemove: (node: WorkflowNode) => void;
}) {
	const { t, i18n } = useTranslation("narrators");
	const names = new Map([...graph.nodes, ...graph.archived].map((node) => [node.id, node.title]));
	const deliveries = new Map<string, NonNullable<WorkflowGraph["deliveries"]>>();
	for (const delivery of graph.deliveries ?? []) {
		const matching = deliveries.get(delivery.checkId) ?? [];
		matching.push(delivery);
		deliveries.set(delivery.checkId, matching);
	}
	const time = new Intl.DateTimeFormat(i18n.resolvedLanguage, {
		dateStyle: "short",
		timeStyle: "short",
	});
	return (
		<Drawer
			opened
			onClose={onClose}
			position="right"
			title={t(kind === "archive" ? "workflow.archived" : "workflow.checks")}
		>
			{kind === "archive" ? (
				<Stack gap="xs">
					{graph.archived.length === 0 && (
						<Text c="dimmed" size="sm">
							{t("workflow.noArchived")}
						</Text>
					)}
					{graph.archived.map((node) => (
						<Paper key={node.id} withBorder p="xs">
							<Group gap="xs" justify="space-between">
								<Stack gap={2} style={{ minWidth: 0 }}>
									<Text
										renderRoot={(props) => (
											<Link
												{...props}
												to="/narrators/$narratorId"
												params={{ narratorId: node.id }}
											/>
										)}
										onClick={onClose}
										truncate
										size="sm"
										title={node.title}
									>
										{node.title}
									</Text>
									{node.branch && (
										<Text truncate title={node.branch} size="xs" c="dimmed">
											{node.branch}
										</Text>
									)}
								</Stack>
								{graph.canWrite && (
									<Button
										color="red"
										variant="light"
										size="compact-xs"
										disabled={graph.gitState !== "ready"}
										onClick={() => {
											onClose();
											onRemove(node);
										}}
									>
										{t("workflow.remove")}
									</Button>
								)}
							</Group>
						</Paper>
					))}
				</Stack>
			) : (
				<Stack gap="xs">
					{graph.checks.length === 0 && (
						<Text c="dimmed" size="sm">
							{t("workflow.noChecks")}
						</Text>
					)}
					{graph.checks.map((check) => {
						const date = new Date(check.createdAt);
						return (
							<Paper key={check.id} withBorder p="xs">
								<Group gap="xs" justify="space-between">
									<Text size="sm" truncate title={names.get(check.narratorId)}>
										{names.get(check.narratorId) ?? t("workflow.worktreeSession")}
									</Text>
									<Badge
										color={
											check.status === "failed" ? "red" : check.status === "sent" ? "teal" : "gray"
										}
									>
										{t(`workflow.check.${check.status}`, { count: check.sent })}
									</Badge>
								</Group>
								{Number.isFinite(date.valueOf()) && (
									<Text component="time" dateTime={date.toISOString()} size="xs" c="dimmed">
										{time.format(date)}
									</Text>
								)}
								{check.error && (
									<Text size="xs" c="dimmed" style={{ overflowWrap: "anywhere" }}>
										{check.error}
									</Text>
								)}
								{deliveries.get(check.id)?.map((delivery) => (
									<Group key={delivery.edgeId} gap="xs" justify="space-between" mt={4}>
										<Text size="xs" truncate title={names.get(delivery.recipientId)}>
											{names.get(delivery.recipientId) ?? t("workflow.worktreeSession")}
										</Text>
										<Badge
											size="xs"
											variant="light"
											color={
												delivery.state === "failed"
													? "red"
													: delivery.state === "delivered"
														? "teal"
														: "gray"
											}
										>
											{t(`workflow.delivery.${delivery.state}`)}
										</Badge>
									</Group>
								))}
							</Paper>
						);
					})}
				</Stack>
			)}
		</Drawer>
	);
}
