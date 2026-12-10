import { useCallback, useState } from "react";
import { isRecentTabsScopeCurrent, type RecentTabsScope } from "../lib/recent-tabs-owner";
import {
	parseWorkflowView,
	readWorkflowLayout,
	rememberWorkflowLayout,
	type WorkflowLayout,
} from "../lib/workflow-ui";

export function useWorkflowLayout(
	scope: RecentTabsScope | null,
	rootId: string | undefined,
	narratorId: string,
	urlView: unknown,
) {
	const key = JSON.stringify([scope?.userId, rootId, narratorId]);
	const load = () => ({ key, layout: readWorkflowLayout(scope?.userId, rootId, narratorId) });
	let [stored, setStored] = useState(load);
	if (stored.key !== key) {
		stored = load();
		setStored(stored);
	}
	const { layout } = stored;
	const view = parseWorkflowView(urlView) ?? layout.view;
	const remember = useCallback(
		(next: WorkflowLayout) => {
			if (!rootId || !isRecentTabsScopeCurrent(scope)) return;
			setStored({ key, layout: next });
			rememberWorkflowLayout(scope.userId, rootId, narratorId, next);
		},
		[key, narratorId, rootId, scope],
	);
	return { view, split: layout.split, remember };
}
