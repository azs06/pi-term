import { Component, type ErrorInfo, type ReactNode } from "react";
import { useRoute } from "../../store/route.ts";
import { ErrorCard } from "./ErrorCard.tsx";

type GuardProps = {
	/** What the part is, as the line says it: "the chat", "the sidebar"… */
	name: string;
	/** Nothing in its place: a small part (a chip, a banner) whose absence says enough. */
	quiet?: boolean;
	/** The whole page: its line fills the window. */
	page?: boolean;
	children: ReactNode;
};

export function Guard(props: GuardProps) {
	const { hash } = useRoute();
	return <Boundary {...props} resetKey={hash} />;
}

class Boundary extends Component<GuardProps & { resetKey: string }, { error?: Error }> {
	state: { error?: Error } = {};

	static getDerivedStateFromError(error: Error) {
		return { error };
	}

	componentDidCatch(error: Error, info: ErrorInfo) {
		console.error(`PiTerm: ${this.props.name} hit an error`, error, info.componentStack);
	}

	componentDidUpdate(previous: { resetKey: string }) {
		if (this.state.error && previous.resetKey !== this.props.resetKey) this.setState({ error: undefined });
	}

	render() {
		const { error } = this.state;
		const { name, quiet, page, children } = this.props;
		if (!error) return children;
		if (quiet) return null;
		return (
			<ErrorCard title={`Something went wrong showing ${name}.`} detail={error.message || undefined} className={page ? "guard-page" : undefined}>
				<button type="button" className="ghost" onClick={() => this.setState({ error: undefined })}>
					Try again
				</button>
				<button type="button" className="ghost" onClick={() => location.reload()}>
					Reload
				</button>
			</ErrorCard>
		);
	}
}
