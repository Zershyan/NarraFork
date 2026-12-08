import { Alert, Button, Group, Loader, Stack, Text } from "@mantine/core";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useWorkflowSummary } from "../../../hooks/useWorkflow";
import { ApiError } from "../../../lib/api/client";
import { describeApiError } from "../../../lib/api-error";

export function WorkflowSummaryNotice({ rootId, childId }: { rootId: string; childId: string }) {
	const { t } = useTranslation("narrators");
	const [closed, setClosed] = useState(false);
	const { query, change } = useWorkflowSummary(rootId, childId, !closed);
	if (closed) return null;
	if (query.error instanceof ApiError && [401, 403, 404].includes(query.error.status)) return null;
	const summary = query.data;
	if (summary?.status === "skipped" || (!summary && !query.isError)) return null;
	const pending = summary?.status === "pending" || summary?.status === "running";
	const error = change.error ?? query.error;
	const failed = summary?.status === "failed" || !!error;
	return (
		<Alert
			mx="xs"
			my={4}
			py={6}
			color={failed ? "orange" : "blue"}
			role={failed ? "alert" : "status"}
			icon={pending ? <Loader size="xs" /> : undefined}
			title={t("workflow.summary.title")}
			withCloseButton
			closeButtonLabel={t("workflow.summary.close")}
			onClose={() => setClosed(true)}
		>
			<Stack gap={4}>
				{summary && (
					<Text size="sm">{t(`workflow.summary.${summary.failure ?? summary.status}`)}</Text>
				)}
				{error && (
					<Text size="xs" c="dimmed">
						{describeApiError(error, t).message}
					</Text>
				)}
				{(summary?.canRetry || summary?.canSkip || query.isError) && (
					<Group gap="xs">
						{query.isError && (
							<Button variant="light" size="compact-xs" onClick={() => void query.refetch()}>
								{t("workflow.retry")}
							</Button>
						)}
						{summary?.canRetry && (
							<Button
								variant="light"
								size="compact-xs"
								disabled={change.isPending}
								onClick={() => change.mutate("retry")}
							>
								{t("workflow.summary.retry")}
							</Button>
						)}
						{summary?.canSkip && (
							<Button
								variant="subtle"
								size="compact-xs"
								disabled={change.isPending}
								onClick={() => change.mutate("skip")}
							>
								{t("workflow.summary.skip")}
							</Button>
						)}
					</Group>
				)}
			</Stack>
		</Alert>
	);
}
