/**
 * A host name as a setting names one (no scheme, port, path, address or single label). The one rule for the registry that writes such a setting (system-switches.ts) and the reader of it
 * (product-master/settings.ts). A module of its own, so that the registry can use it without loading a database client.
 */
export const HOST_NAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
