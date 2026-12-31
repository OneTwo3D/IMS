import { Prisma } from '../../app/generated/prisma/client'

/**
 * Products that look like parts never sold on their own: used in a kit or an assembly, AND Draft (or under a parent that is
 * not Active), AND no sales order line of their own (cancelled orders aside). Read only. Statuses are compared as text and
 * the own-status column is read through to_jsonb, so it also works on a database that has neither the COMPONENT value nor
 * that column.
 */
export type ComponentSuggestion = { sku: string; name: string; status: string; why: string }

type Row = { sku: string; name: string; status: string; parentSku: string | null; parentStatus: string | null; kits: number; assemblies: number }

export async function findComponentSuggestions(client: Pick<Prisma.TransactionClient, '$queryRaw'>): Promise<ComponentSuggestion[]> {
  const rows = await client.$queryRaw<Row[]>(Prisma.sql`
    WITH sold_ids AS (
      SELECT DISTINCT l."productId" AS id FROM "sales_order_lines" l JOIN "sales_orders" o ON o."id" = l."orderId"
      WHERE o."status"::text <> 'CANCELLED' AND l."productId" IS NOT NULL
    ), sold_skus AS (
      SELECT DISTINCT lower(l."sku") AS sku FROM "sales_order_lines" l JOIN "sales_orders" o ON o."id" = l."orderId"
      WHERE o."status"::text <> 'CANCELLED' AND l."productId" IS NULL AND l."sku" IS NOT NULL
    ), used_in_kits AS (
      SELECT "componentId" AS id, COUNT(DISTINCT "productId")::int AS n FROM "product_components" GROUP BY 1
    ), used_in_assemblies AS (
      SELECT "componentProductId" AS id, COUNT(DISTINCT "bomId")::int AS n FROM "bom_items" GROUP BY 1
    )
    SELECT c."sku", c."name", c."lifecycleStatus"::text AS "status", p."sku" AS "parentSku", p."lifecycleStatus"::text AS "parentStatus",
      COALESCE(k.n, 0) AS "kits", COALESCE(a.n, 0) AS "assemblies"
    FROM "products" c
    LEFT JOIN "products" p ON p."id" = c."parentId"
    LEFT JOIN used_in_kits k ON k.id = c."id"
    LEFT JOIN used_in_assemblies a ON a.id = c."id"
    WHERE (k.id IS NOT NULL OR a.id IS NOT NULL)
      AND c."type"::text <> 'VARIABLE'
      AND (c."lifecycleStatus"::text = 'DRAFT' OR p."lifecycleStatus"::text <> 'ACTIVE')
      AND COALESCE(to_jsonb(c)->>'ownLifecycleStatus', c."lifecycleStatus"::text) NOT IN ('ARCHIVED', 'COMPONENT')
      AND NOT EXISTS (SELECT 1 FROM sold_ids s WHERE s.id = c."id")
      AND NOT EXISTS (SELECT 1 FROM sold_skus s WHERE s.sku = lower(c."sku"))
    ORDER BY c."sku"
  `)
  const label = (status: string) => ({ DRAFT: 'Draft', ACTIVE: 'Active', EOL: 'End of life', ARCHIVED: 'Archived', COMPONENT: 'Component' })[status] ?? status
  return rows.map((row) => {
    const used = [
      row.kits > 0 ? `used in ${row.kits} kit${row.kits === 1 ? '' : 's'}` : null,
      row.assemblies > 0 ? `used in ${row.assemblies} assembly recipe${row.assemblies === 1 ? '' : 's'}` : null,
    ].filter(Boolean).join(' and ')
    const state = row.parentSku && row.parentStatus !== 'ACTIVE' ? `parent ${row.parentSku} is ${label(row.parentStatus!)}` : 'it is Draft'
    return { sku: row.sku, name: row.name, status: label(row.status), why: `${used}; ${state}; no sales of its own` }
  })
}
