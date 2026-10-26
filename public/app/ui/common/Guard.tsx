/*
 * An error boundary around one part of the page: a render error there shows a line in its place (or nothing, `quiet`)
 * instead of taking the whole page down, as React does with no boundary. Moving to another chat, view or page (the
 * URL's hash) tries the part again, as does its Try again.
 */
import { Component, type ErrorInfo, type ReactNode } from "react";
import { useRoute } from "../../store/route.ts";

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
		console.error(`pi-term: ${this.props.name} hit an error`, error, info.componentStack);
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
			<div className={page ? "guard guard-page" : "guard"} role="alert">
				<p>
					Something went wrong showing {name}. <span className="guard-detail">{error.message}</span>
				</p>
				<button type="button" className="ghost" onClick={() => this.setState({ error: undefined })}>
					Try again
				</button>
				<button type="button" className="ghost" onClick={() => location.reload()}>
					Reload
				</button>
			</div>
		);
	}
}
