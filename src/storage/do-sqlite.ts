import type { SqliteDatabase, SqliteExecutor, SqliteValue } from "@earendil-works/pi-durable/storage/sqlite";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";

/**
 * `SqliteDatabase` facade over a SQLite-backed Durable Object's `ctx.storage`.
 *
 * DO SQL is synchronous and rejects `BEGIN`/`SAVEPOINT` statements, so transactions go through
 * `storage.transaction()`, which rolls back when its closure rejects. Like the Node adapter, every
 * operation runs through one serial queue so nothing interleaves with an open transaction.
 */

type Row = Record<string, SqlStorageValue>;

function toBinding(value: SqliteValue): SqlStorageValue {
	if (typeof value === "bigint") {
		if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
			throw new RangeError(`SQLite binding ${value} exceeds the safe integer range`);
		}
		return Number(value);
	}
	if (value instanceof Uint8Array) {
		return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
	}
	return value;
}

function fromRow<T extends object>(row: Row): T {
	for (const key in row) {
		const value = row[key];
		if (value instanceof ArrayBuffer) (row as Record<string, unknown>)[key] = new Uint8Array(value);
	}
	return row as T;
}

const ignore = () => {};

/** Runs operations in call order; an async operation holds the queue until it settles. */
class SerialQueue {
	private tail: Promise<unknown> = Promise.resolve();
	private pending = 0;

	run<T>(operation: () => T | Promise<T>): Promise<T> {
		if (this.pending === 0) {
			try {
				return Promise.resolve(operation());
			} catch (error) {
				return Promise.reject(error);
			}
		}
		return this.enqueue(operation);
	}

	runAsync<T>(operation: () => Promise<T>): Promise<T> {
		return this.enqueue(operation);
	}

	private enqueue<T>(operation: () => T | Promise<T>): Promise<T> {
		this.pending++;
		const settled = this.tail.then(operation).finally(() => {
			this.pending--;
		});
		this.tail = settled.then(ignore, ignore);
		return settled;
	}
}

abstract class DurableObjectSqlExecutor implements SqliteExecutor {
	constructor(protected readonly sql: SqlStorage) {}

	exec(sql: string): Promise<void> {
		return this.operation(() => {
			this.sql.exec(sql);
		});
	}

	run(sql: string, ...params: SqliteValue[]): Promise<void> {
		return this.operation(() => {
			this.sql.exec(sql, ...params.map(toBinding));
		});
	}

	/**
	 * Rows the statement inserted, updated or deleted, as SQLite's `changes()` counts them. Not the cursor's
	 * `rowsWritten`: that is a billing count that includes index writes.
	 */
	runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
		return this.operation(() => {
			this.sql.exec(sql, ...params.map(toBinding));
			const counted = this.sql.exec<{ changes: number }>("SELECT changes() AS changes").next();
			return counted.done ? 0 : Number(counted.value.changes);
		});
	}

	get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
		return this.operation(() => {
			const next = this.sql.exec<Row>(sql, ...params.map(toBinding)).next();
			return next.done ? undefined : fromRow<T>(next.value);
		});
	}

	all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
		return this.operation(() => this.sql.exec<Row>(sql, ...params.map(toBinding)).toArray().map((row) => fromRow<T>(row)));
	}

	protected abstract operation<T>(operation: () => T): Promise<T>;
}

class DurableObjectSqlTransaction extends DurableObjectSqlExecutor {
	constructor(
		sql: SqlStorage,
		private readonly scope: { active: boolean },
	) {
		super(sql);
	}

	protected async operation<T>(operation: () => T): Promise<T> {
		if (!this.scope.active) throw new Error("SQLite transaction handle is no longer active");
		return operation();
	}
}

export class DurableObjectSqliteDatabase extends DurableObjectSqlExecutor implements SqliteDatabase {
	private readonly queue = new SerialQueue();
	private closed = false;

	constructor(private readonly storage: DurableObjectStorage) {
		super(storage.sql);
	}

	transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
		return this.queue.runAsync(() => {
			this.assertOpen();
			const scope = { active: true };
			return this.storage
				.transaction(async () => {
					try {
						return await callback(new DurableObjectSqlTransaction(this.sql, scope));
					} finally {
						scope.active = false;
					}
				});
		});
	}

	async close(): Promise<void> {
		await this.queue.run(() => {
			this.closed = true;
		});
	}

	protected operation<T>(operation: () => T): Promise<T> {
		return this.queue.run(() => {
			this.assertOpen();
			return operation();
		});
	}

	private assertOpen(): void {
		if (this.closed) throw new Error("SQLite database is closed");
	}
}

/** Open durable storage inside a SQLite-backed Durable Object. */
export function openDurableObjectStorage(storage: DurableObjectStorage): Promise<SqliteStorage> {
	return SqliteStorage.open(new DurableObjectSqliteDatabase(storage));
}
