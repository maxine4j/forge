import type { ReactNode } from "react";
import { Link, useLocation } from "react-router";

import { useModalNavigation } from "./controller.tsx";

export const TicketLink = ({ id, children }: { id: string; children: ReactNode }) => {
	const location = useLocation();
	const navigation = useModalNavigation();
	const query = new URLSearchParams(location.search);
	query.delete("epic");
	query.set("ticket", id);
	query.set("tab", "details");
	const url = `${location.pathname}?${query}${location.hash}`;
	return (
		<Link
			to={url}
			onClick={(event) => {
				if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
				event.preventDefault();
				navigation.open("ticket", url, { nested: true });
			}}
		>
			{children}
		</Link>
	);
};
