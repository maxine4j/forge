import type { IDatabase } from "../database/sqlite-database.ts";

/** Caller must hold the shared admission serializer. */
export async function releaseProviderConcurrencyLocks(database: IDatabase, providerId: string): Promise<void> {
	await database.transaction([
		{
			sql: "UPDATE ticket_workflows SET record=json_remove(record,'$.reservation') WHERE json_extract(record,'$.reservation')=?",
			parameters: [providerId],
		},
		{
			sql: "UPDATE agent_threads SET record=json_set(json_remove(record,'$.capacityProviderId'),'$.capacityClaimReleased',json('true')) WHERE json_extract(record,'$.capacityProviderId')=?",
			parameters: [providerId],
		},
	]);
}
