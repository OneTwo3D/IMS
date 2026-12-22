/**
 * THE ONE STATEMENT OF EACH WMS CONNECTOR'S DISPLAY NAME.
 *
 * Two places need it and neither can read the other: the server-side registry
 * (./registry.ts, which statically imports the shipped connector and Prisma behind it) and the
 * client-side /sync panel record. This module imports only a type, so both can.
 */
import type { WmsConnectorId } from './types'

export const WMS_CONNECTOR_LABELS: Readonly<Record<WmsConnectorId, string>> = {
  mintsoft: 'Mintsoft', // wms-connector-boundary-ok: 2026-12-22: the one statement of each connector's display name, keyed by id
}
