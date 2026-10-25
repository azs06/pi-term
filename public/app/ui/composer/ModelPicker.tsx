/** #model-wrap: the model picker in the bar. Stub: the region's static markup from index.html until it is ported. */
export function ModelPicker() {
	return (
		<label className="model" id="model-wrap" hidden>
			<span className="visually-hidden">Model</span>
			<select id="model" aria-label="Model"></select>
		</label>
	);
}
