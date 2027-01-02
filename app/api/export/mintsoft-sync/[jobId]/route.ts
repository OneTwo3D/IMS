import { requireApiAuth } from '@/lib/auth/server'
import { db } from '@/lib/db'
import { csvReportResponse, toCsv } from '@/lib/csv'
import { hasPermission } from '@/lib/permissions'
import { scrubWmsError } from '@/lib/domain/wms/error-scrub'

const HEADERS = ['timestamp', 'warehouseCode', 'sku', 'productName', 'imsBefore', 'wmsQty', 'imsAfter', 'delta', 'action', 'reason']

export async function GET(
  _request: Request,
  context: { params: Promise<{ jobId: string }> },
) {
  const session = await requireApiAuth()
  if (session instanceof Response) return session
  if (!hasPermission(session.user.role, 'sync')) return new Response('Forbidden', { status: 403 })

  const { jobId } = await context.params

  const job = await db.wmsSyncJob.findFirst({
    where: {
      id: jobId,
      connector: 'mintsoft',
    },
    select: {
      id: true,
      startedAt: true,
      warehouse: {
        select: {
          code: true,
        },
      },
      lines: {
        orderBy: { id: 'asc' },
        select: {
          sku: true,
          imsQtyBefore: true,
          wmsQty: true,
          imsQtyAfter: true,
          delta: true,
          action: true,
          reason: true,
          product: {
            select: {
              name: true,
            },
          },
        },
      },
    },
  })

  if (!job) {
    return new Response('Not found', { status: 404 })
  }

  const rows = job.lines.map((line) => ({
    timestamp: job.startedAt.toISOString(),
    warehouseCode: job.warehouse?.code ?? '',
    sku: line.sku ?? '',
    productName: line.product?.name ?? '',
    imsBefore: line.imsQtyBefore?.toString() ?? '',
    wmsQty: line.wmsQty?.toString() ?? '',
    imsAfter: line.imsQtyAfter?.toString() ?? '',
    delta: line.delta?.toString() ?? '',
    action: line.action,
    // The export is egress: rows written before the writers scrubbed their text can still hold an address or an email, so the text is scrubbed on the way out too.
    reason: line.reason ? scrubWmsError(line.reason) : '',
  }))

  return csvReportResponse(toCsv(rows, HEADERS), `mintsoft-sync-${job.id}.csv`)
}
