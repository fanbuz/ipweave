import { DEFAULT_BROWSER_UA, UpstreamGeoClient } from './online-providers.mjs'

export const DEFAULT_IPSB_UA = DEFAULT_BROWSER_UA

/** Backward-compatible specialization of UpstreamGeoClient for api.ip.sb. */
export class IpSbClient extends UpstreamGeoClient {
  constructor(options = {}) {
    super({ id: 'ipsb', ...options })
  }
}
