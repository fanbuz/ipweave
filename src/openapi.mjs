export function buildOpenApiSpec({ version = '1.1.0' } = {}) {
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
      '/healthz': {
        get: {
          summary: 'Health check & subsystem status',
          responses: { '200': { description: 'Healthy status JSON' } },
        },
      },
      '/metrics': {
        get: {
          summary: 'Prometheus / OpenMetrics metrics',
          responses: { '200': { description: 'Prometheus text exposition format' } },
        },
      },
      '/ip/v1/lookup': {
        get: {
          summary: 'Lookup single IPv4/IPv6 address',
          security: [{ BearerAuth: [] }, { ApiKeyHeader: [] }, {}],
          parameters: [
            { name: 'ip', in: 'query', schema: { type: 'string' }, description: 'Target IP; auto-detected when omitted' },
            { name: 'provider', in: 'query', schema: { type: 'string', enum: ['auto', 'ip2region', 'mmdb', 'cached', 'ipsb', 'ipwhois'] } },
            { name: 'enrich', in: 'query', schema: { type: 'string', enum: ['1', 'true'] } },
            { name: 'lang', in: 'query', schema: { type: 'string', enum: ['auto', 'zh', 'en'] } },
            { name: 'fields', in: 'query', schema: { type: 'string' }, description: 'Comma-separated field projection list' },
          ],
          responses: {
            '200': {
              description: 'GeoIP result',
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
            '400': { description: 'Invalid IP address' },
            '401': { description: 'Invalid or missing API key' },
            '429': { description: 'Inbound rate limit exceeded' },
          },
        },
      },
      '/ip/v1/self': {
        get: {
          summary: 'Lookup caller IP + parsed User-Agent metadata',
          parameters: [
            { name: 'lang', in: 'query', schema: { type: 'string', enum: ['auto', 'zh', 'en'] } },
            { name: 'provider', in: 'query', schema: { type: 'string' } },
            { name: 'enrich', in: 'query', schema: { type: 'string' } },
          ],
          responses: { '200': { description: 'Caller GeoIP & User-Agent JSON' } },
        },
      },
      '/ip/v1/batch': {
        post: {
          summary: 'Batch IP lookup with request deduplication',
          parameters: [
            { name: 'provider', in: 'query', schema: { type: 'string', default: 'ip2region' } },
            { name: 'lang', in: 'query', schema: { type: 'string', enum: ['auto', 'zh', 'en'] } },
            { name: 'fields', in: 'query', schema: { type: 'string' } },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['ips'],
                  properties: { ips: { type: 'array', items: { type: 'string' } } },
                },
              },
            },
          },
          responses: { '200': { description: 'Batch results array' } },
        },
      },
      '/ip/v1/admin/sync': {
        post: {
          summary: 'Trigger manual xdb download & hot reload (requires ADMIN_TOKEN)',
          responses: { '200': { description: 'Sync summary' }, '401': { description: 'Unauthorized' }, '403': { description: 'Disabled' } },
        },
      },
    },
  }
}
