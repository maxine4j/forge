import { constants, DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

import type { SqlValue } from "./types.ts";

// DatabaseSync stays entirely off the HTTP event loop. Messages are processed serially.
const database = new DatabaseSync(workerData.path, {
	enableForeignKeyConstraints: true,
	enableDoubleQuotedStringLiterals: false,
});
database.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;");
const writeTables = new Set<string>();
database.setAuthorizer((action, table) => {
	if (
		table
		&& (action === constants.SQLITE_INSERT
			|| action === constants.SQLITE_UPDATE
			|| action === constants.SQLITE_DELETE)
	)
		writeTables.add(table);
	return constants.SQLITE_OK;
});
const lastWrite = database.prepare("SELECT changes() AS count");
const write = (sql: string, parameters: SqlValue[], changedTables: Set<string>): number => {
	writeTables.clear();
	const changes = Number(database.prepare(sql).run(...parameters).changes);
	if (changes) for (const table of writeTables) changedTables.add(table);
	return changes;
};
parentPort!.postMessage({ ready: true });
parentPort!.on("message", (message) => {
	try {
		if (message.op === "close") {
			database.close();
			parentPort!.postMessage({ id: message.id, result: undefined });
			parentPort!.close();
			return;
		}
		const changedTables = new Set<string>();
		if (message.op === "transaction") {
			database.exec("BEGIN IMMEDIATE");
			try {
				for (const statement of message.statements)
					write(statement.sql, statement.parameters ?? [], changedTables);
				database.exec("COMMIT");
			} catch (error) {
				database.exec("ROLLBACK");
				throw error;
			}
			parentPort!.postMessage({ id: message.id, result: undefined, changedTables: [...changedTables] });
			return;
		}
		let result: unknown;
		if (message.op === "all") {
			writeTables.clear();
			const statement = database.prepare(message.sql);
			const rows = [];
			for (const row of statement.iterate(...message.parameters)) {
				rows.push(row);
				if (rows.length > 1000) throw new Error("Database result exceeds row limit");
			}
			// INSERT ... RETURNING also uses this row-producing path.
			if (writeTables.size && Number(lastWrite.get()?.["count"]))
				for (const table of writeTables) changedTables.add(table);
			result = rows;
		} else result = write(message.sql, message.parameters, changedTables);
		parentPort!.postMessage({ id: message.id, result, changedTables: [...changedTables] });
	} catch (error) {
		parentPort!.postMessage({ id: message.id, error: error instanceof Error ? error.message : "SQLite failure" });
	}
});
