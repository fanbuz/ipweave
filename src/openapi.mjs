const PROVIDER_ENUM = ['auto', 'ip2region', 'mmdb', 'enrich', 'fallback', 'cached', 'ipsb', 'ipwhois']

const COMMON_LOOKUP_PARAMS = [
  { name: 'provider', in: 'query', schema: { type: 'string', enum: PROVIDER_ENUM } },
  { name: 'enrich', in: 'query', schema: { type: 'string', enum: ['1', 'true', 'yes'] } },
  { name: 'lang', in: 'query', schema: { type: 'string', enum: ['auto', 'zh', 'en'] } },
  { name: 'fields', in: 'query', schema: { type: 'string' }, description: 'Comma-separated field projection list' },
]

function buildSingleLookupOperation(summary, includeIpParam) {
  return {
    summary,
    security: [{ BearerAuth: [] }, { ApiKeyHeader: [] }, {}],
    parameters: [
      ...(includeIpParam
        ? [{ name: 'ip', in: 'query', schema: { type: 'string' }, description: 'Target IP; auto-detected when omitted' }]
        : []),
      ...COMMON_LOOKUP_PARAMS,
    ],
    responses: {
      '200': {
        description: includeIpParam ? 'GeoIP result' : 'Caller GeoIP & User-Agent JSON',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                code: { type: 'integer', example: 200 },
                success: { type: 'boolean', example: true },
                data: { $ref: '#/components/schemas/GeoResult' },
              },
            },
          },
        },
      },
      '400': { description: 'Invalid IP address or request' },
      '401': { description: 'Invalid or missing API key' },
      '404': { description: 'No geolocation record found for target IP' },
      '429': { description: 'Inbound rate limit exceeded' },
      '503': { description: 'Required offline database not loaded or upstream unavailable' },
    },
  }
}

export function buildOpenApiSpec({ version = '1.1.1' } = {}) {
  const singleLookupPath = {
    get: buildSingleLookupOperation('Lookup single IPv4/IPv6 address', true),
  }
  const healthPath = {
    get: {
      summary: 'Liveness check & subsystem status',
      responses: { '200': { description: 'Healthy status JSON' } },
    },
  }
  const readyPath = {
    get: {
      summary: 'Readiness check requiring at least one loaded offline database (xdb or mmdb)',
      responses: {
        '200': { description: 'Ready status JSON' },
        '503': { description: 'Not ready: no offline IP database loaded' },
      },
    },
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'ipweave GeoIP Gateway API',
      version,
      description:
        'Microsecond hybrid GeoIP gateway combining offline ip2region (v4/v6) & optional GeoLite2 MMDB with resilient online ASN enrichment, risk classification, and zero-downtime hot reload.',
      license: { name: 'MIT', url: 'https://opensource.org/licenses/MIT' },
    },
    servers: [{ url: '/' }],
    components: {
      securitySchemes: {
        BearerAuth: { type: 'http', scheme: 'bearer' },
        ApiKeyHeader: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
        AdminTokenHeader: { type: 'apiKey', in: 'header', name: 'X-Admin-Token' },
        MetricsTokenHeader: { type: 'apiKey', in: 'header', name: 'X-Metrics-Token' },
      },
      schemas: {
        GeoResult: {
          type: 'object',
          properties: {
            ip: { type: 'string', example: '8.8.8.8' },
            version: { type: 'integer', enum: [4, 6] },
            isPrivate: { type: 'boolean' },
            countryCode: { type: 'string', example: 'US' },
            country: { type: 'string', example: 'United States' },
            province: { type: 'string', example: 'California' },
            city: { type: 'string', example: 'Mountain View' },
            isp: { type: 'string', example: 'Google LLC' },
            location: { type: 'string' },
            summary: { type: 'string' },
            asn: { type: ['integer', 'null'], example: 15169 },
            asnOrganization: { type: 'string', example: 'Google LLC' },
            organization: { type: 'string' },
            timezone: { type: 'string', example: 'America/Chicago' },
            latitude: { type: ['number', 'null'] },
            longitude: { type: ['number', 'null'] },
            usageType: { type: 'string', enum: ['hosting', 'isp', 'business', 'crawler', 'tor', 'reserved', 'unknown'] },
            isHosting: { type: 'boolean' },
            isAnycast: { type: 'boolean' },
            isTor: { type: 'boolean' },
            isCrawler: { type: 'boolean' },
            source: { type: 'string', example: 'ip2region-v4+ip.sb' },
          },
        },
      },
    },
    paths: {
      '/healthz': healthPath,
      '/ip/healthz': healthPath,
      '/readyz': readyPath,
      '/ip/readyz': readyPath,
      '/metrics': {
        get: {
          summary: 'Prometheus / OpenMetrics metrics',
          security: [{ BearerAuth: [] }, { MetricsTokenHeader: [] }, {}],
          responses: {
            '200': { description: 'Prometheus text exposition format' },
            '401': { description: 'Invalid or missing metrics token when METRICS_TOKEN is configured' },
          },
        },
      },
      '/openapi.json': {
        get: {
          summary: 'OpenAPI 3.1 specification document',
          responses: { '200': { description: 'OpenAPI JSON document' } },
        },
      },
      '/ip/v1/lookup': singleLookupPath,
      '/ip/v1/region': singleLookupPath,
      '/ip/v1/self': {
        get: buildSingleLookupOperation('Lookup caller IP + parsed User-Agent metadata', false),
      },
      '/ip/v1/batch': {
        get: {
          summary: 'Batch IP lookup via comma-separated query parameter with request deduplication',
          security: [{ BearerAuth: [] }, { ApiKeyHeader: [] }, {}],
          parameters: [
            { name: 'ips', in: 'query', required: true, schema: { type: 'string' }, description: 'Comma-separated IPv4/IPv6 list' },
            ...COMMON_LOOKUP_PARAMS,
          ],
          responses: {
            '200': { description: 'Batch results array' },
            '400': { description: 'Invalid batch request or batch limit exceeded' },
            '401': { description: 'Invalid or missing API key' },
            '429': { description: 'Inbound rate limit exceeded' },
          },
        },
        post: {
          summary: 'Batch IP lookup via JSON body with request deduplication',
          security: [{ BearerAuth: [] }, { ApiKeyHeader: [] }, {}],
          parameters: COMMON_LOOKUP_PARAMS,
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['ips'],
                  properties: {
                    ips: { type: 'array', items: { type: 'string' } },
                    provider: { type: 'string', enum: PROVIDER_ENUM, default: 'ip2region' },
                    lang: { type: 'string', enum: ['auto', 'zh', 'en'] },
                    fields: { type: 'array', items: { type: 'string' } },
                  },
                },
              },
            },
          },
          responses: {
            '200': { description: 'Batch results array' },
            '400': { description: 'Malformed JSON, invalid batch request, or batch limit exceeded' },
            '401': { description: 'Invalid or missing API key' },
            '413': { description: 'Payload exceeds 64KB limit' },
            '429': { description: 'Inbound rate limit exceeded' },
          },
        },
      },
      '/ip/v1/admin/sync': {
        post: {
          summary: 'Trigger manual xdb download & hot reload (requires ADMIN_TOKEN)',
          security: [{ AdminTokenHeader: [] }, { BearerAuth: [] }],
          requestBody: {
            required: false,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    force: { type: 'boolean', default: false },
                  },
                },
              },
            },
          },
          responses: {
            '200': { description: 'Sync summary' },
            '400': { description: 'Malformed JSON body' },
            '401': { description: 'Invalid or missing admin token' },
            '403': { description: 'Admin sync is disabled (ADMIN_TOKEN unset)' },
            '413': { description: 'Payload exceeds 64KB limit' },
            '502': { description: 'Upstream xdb sync failed (partial results included when available)' },
            '503': { description: 'XDB updater not initialized' },
          },
        },
      },
    },
  }
}
