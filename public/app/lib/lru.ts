type Budget<K, V> = { max: number; weight: (key: K, value: V) => number };

/** A Map that keeps the `limit` most recently used entries, dropping the oldest one at a time (not all at once). */
export class Lru<K, V> {
	readonly #map = new Map<K, V>();
	readonly #limit: number;
	readonly #budget?: Budget<K, V>;
	#weight = 0;

	constructor(limit: number, budget?: Budget<K, V>) {
		this.#budget = budget;
		this.#limit = limit;
	}

	get(key: K): V | undefined {
		const value = this.#map.get(key);
		if (value === undefined) return undefined;
		// Used again: newest now.
		this.#map.delete(key);
		this.#map.set(key, value);
		return value;
	}

	set(key: K, value: V): void {
		this.delete(key);
		if (this.#budget) {
			const weight = this.#budget.weight(key, value);
			// A single oversized result should not displace the entire working set.
			if (weight > this.#budget.max) return;
			this.#weight += weight;
		}
		this.#map.set(key, value);
		while (this.#map.size && (this.#map.size > this.#limit || this.#weight > (this.#budget?.max ?? Infinity))) {
			this.delete(this.#map.keys().next().value as K);
		}
	}

	delete(key: K): void {
		if (this.#budget && this.#map.has(key)) this.#weight -= this.#budget.weight(key, this.#map.get(key) as V);
		this.#map.delete(key);
	}

	clear(): void {
		this.#map.clear();
		this.#weight = 0;
	}

	get size(): number {
		return this.#map.size;
	}
}
