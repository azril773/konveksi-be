import type { PoolClient } from 'pg';

export async function nextDocumentNumber(
  client: PoolClient,
  documentType: string,
  prefix: string,
  date = new Date()
): Promise<string> {
  const period = String(date.getFullYear());
  const result = await client.query<{ last_value: number }>(
    `INSERT INTO document_counters (document_type, period, last_value)
     VALUES ($1, $2, 1)
     ON CONFLICT (document_type, period)
     DO UPDATE SET last_value = document_counters.last_value + 1
     RETURNING last_value`,
    [documentType, period]
  );
  const sequence = Number(result.rows[0]?.last_value || 1);
  return `${prefix}-${period}-${String(sequence).padStart(6, '0')}`;
}
