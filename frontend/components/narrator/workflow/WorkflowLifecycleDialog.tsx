import { Alert, Button, Group, Modal, Stack, Text } from "@mantine/core";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { useWorkflowAction } from "../../../hooks/useWorkflow";
import { ApiError } from "../../../lib/api/client";
import { describeApiError } from "../../../lib/api-error";
import type { RecentTabsScope } from "../../../lib/recent-tabs-owner";
import { newWorkflowRequestId } from "../../../lib/workflow-ui";

export function WorkflowLifecycleDialog({
	rootId,
	scope,
	target,
	kind,
	onClose,
}: {
	rootId: string;
	scope: RecentTabsScope | null;
	target: { id: string; title: string };
	kind: "archive" | "remove";
	onClose: () => void;
}) {
	const { t } = useTranslation("narrators");
	const requestId = useRef<string | null>(null);
	const action = useWorkflowAction(rootId, scope);
	const removing = kind === "remove";
	const label = t(removing ? "workflow.remove" : "workflow.archive");
	return (
		<Modal opened onClose={() => !action.isPending && onClose()} title={label}>
			<Stack gap="sm">
				<Text size="sm">
					{t(removing ? "workflow.removeConfirm" : "workflow.archiveConfirm", {
						title: target.title,
					})}
				</Text>
				{action.error && (
					<Alert role="alert" color="red" title={t("workflow.actionFailed")}>
						{describeApiError(action.error, t).message}
					</Alert>
				)}
				<Group justify="flex-end">
					<Button variant="default" onClick={onClose} disabled={action.isPending}>
						{t("common:cancel")}
					</Button>
					<Button
						color={removing ? "red" : undefined}
						loading={action.isPending}
						onClick={() => {
							requestId.current ??= newWorkflowRequestId();
							action.mutate(
								{ kind, childId: target.id, requestId: requestId.current },
								{
									onSuccess: onClose,
									onError: (error) => {
										if (error instanceof ApiError && error.data?.code === "WORKFLOW_REQUEST_FAILED")
											requestId.current = null;
									},
								},
							);
						}}
					>
						{label}
					</Button>
				</Group>
			</Stack>
		</Modal>
	);
}
