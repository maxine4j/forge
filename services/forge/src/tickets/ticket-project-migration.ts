import type { IDatabase } from "../database/sqlite-database.ts";
import type { SqlStatement } from "../database/types.ts";

const firstProject = "(SELECT id FROM projects ORDER BY createdAt, id LIMIT 1)";

export const migrateTicketProjects = async (database: IDatabase): Promise<void> => {
	const statements: SqlStatement[] = [];
	for (const table of ["tickets", "epics"] as const) {
		const columns = await database.all(`SELECT name FROM pragma_table_info('${table}') WHERE name='projectId'`);
		if (!columns.length)
			statements.push({ sql: `ALTER TABLE ${table} ADD COLUMN projectId TEXT REFERENCES projects(id)` });
	}
	const legacy = await database.all(
		"SELECT name FROM sqlite_schema WHERE type='table' AND name='ticket_repositories'",
	);
	if (legacy.length) {
		statements.push(
			{
				sql: `UPDATE tickets SET projectId=COALESCE(
					(SELECT repositoryId FROM ticket_repositories WHERE ticketId=tickets.id ORDER BY position LIMIT 1),
					${firstProject}
				) WHERE projectId IS NULL`,
			},
			{
				sql: `UPDATE epics SET projectId=COALESCE(
					(SELECT MIN(projectId) FROM tickets WHERE epicId=epics.id HAVING COUNT(DISTINCT projectId)=1),
					${firstProject}
				) WHERE projectId IS NULL`,
			},
			{ sql: "DROP TABLE ticket_repositories" },
		);
	}
	statements.push(
		{ sql: "CREATE INDEX IF NOT EXISTS tickets_project ON tickets(projectId)" },
		{ sql: "CREATE INDEX IF NOT EXISTS epics_project ON epics(projectId)" },
		{
			sql: `CREATE TRIGGER IF NOT EXISTS assign_legacy_project AFTER INSERT ON projects
				WHEN (SELECT COUNT(*) FROM projects)=1 BEGIN
					UPDATE tickets SET projectId=NEW.id WHERE projectId IS NULL;
					UPDATE epics SET projectId=NEW.id WHERE projectId IS NULL;
				END`,
		},
	);
	await database.transaction(statements);
};
