// apps/api/src/authMiddleware.js
// Standalone authentication middleware for the API server.
// Extracts tokens from 'Authorization: Bearer <token>' or 'x-api-key' header.
// Attaches request.auth = { subject, roles, scopes, tokenId } on success.
// Fails closed with 401 (missing/invalid token) or 403 (insufficient role) when requireAuth is true.
// Supports explicit opt-in allowDevBypass only when explicitly enabled.

export function createAuthMiddleware({ tokenStore, requireAuth = true, allowDevBypass = false } = {}) {
  return (request, response, next) => {
    // 1. Extract token from Authorization header or x-api-key header
    const authz = request.get('authorization')
    const bearerToken = authz?.startsWith('Bearer ') ? authz.slice(7).trim() : ''
    const apiKeyToken = request.get('x-api-key')?.trim() ?? ''
    const token = bearerToken || apiKeyToken

    // 2. Development bypass (only when explicitly enabled via allowDevBypass)
    if (!token && allowDevBypass) {
      request.auth = { subject: 'local-dev', roles: ['admin'], scopes: ['*'], tokenId: 'dev' }
      return next()
    }

    // 3. Validate token presence
    if (!token) {
      if (!requireAuth) {
        return next()
      }
      return response.status(401).json({ error: 'Authentication required. Provide Authorization: Bearer <token> or x-api-key.' })
    }

    // 4. Validate token against store
    const record = tokenStore?.validate?.(token)
    if (!record) {
      if (!requireAuth) {
        return next()
      }
      return response.status(401).json({ error: 'Invalid or expired token.' })
    }

    // 5. Attach actor information to request
    request.auth = {
      subject: record.subject,
      roles: record.roles ?? [],
      scopes: record.scopes ?? [],
      tokenId: record.id
    }
    next()
  }
}

// Optional: role guard for route-level use
export function requireRole(...roles) {
  return (request, response, next) => {
    if (!request.auth?.roles?.some(r => roles.includes(r))) {
      return response.status(403).json({ error: `Required role: ${roles.join(' or ')}` })
    }
    next()
  }
}

// In-memory / ENV-backed token store, no DB migrations
export function createEnvTokenStore(env = process.env) {
  const tokens = new Map()

  // Parse tokens from environment variables
  // Format: TOKEN_<NAME>="id|subject|roles_csv|scopes_csv"
  // Or API_TOKENS JSON object
  function parseEnvTokens() {
    tokens.clear()

    // Parse TOKEN_* environment variables
    for (const [key, value] of Object.entries(env)) {
      if (key.startsWith('TOKEN_') && value) {
        const name = key.slice(6).toLowerCase()
        const parts = value.split('|')
        if (parts.length >= 2) {
          tokens.set(name, {
            id: parts[0],
            subject: parts[1],
            roles: parts[2] ? parts[2].split(',') : [],
            scopes: parts[3] ? parts[3].split(',') : []
          })
        }
      }
    }

    // Parse API_TOKENS JSON if present
    if (env.API_TOKENS) {
      try {
        const parsed = JSON.parse(env.API_TOKENS)
        for (const [name, value] of Object.entries(parsed)) {
          if (typeof value === 'string') {
            const parts = value.split('|')
            if (parts.length >= 2) {
              tokens.set(name.toLowerCase(), {
                id: parts[0],
                subject: parts[1],
                roles: parts[2] ? parts[2].split(',') : [],
                scopes: parts[3] ? parts[3].split(',') : []
              })
            }
          } else if (value && typeof value === 'object') {
            tokens.set(name.toLowerCase(), {
              id: value.id ?? name,
              subject: value.subject ?? name,
              roles: value.roles ?? [],
              scopes: value.scopes ?? []
            })
          }
        }
      } catch {
        // Ignore invalid JSON
      }
    }
  }

  parseEnvTokens()

  return {
    validate: (token) => {
      // Direct token lookup (token is the key)
      if (tokens.has(token)) {
        return tokens.get(token)
      }
      // Try case-insensitive lookup
      const lowerToken = token.toLowerCase()
      if (tokens.has(lowerToken)) {
        return tokens.get(lowerToken)
      }
      return null
    },
    // Allow adding tokens programmatically
    addToken: (name, record) => {
      tokens.set(name.toLowerCase(), record)
    },
    // Allow removing tokens
    removeToken: (name) => {
      tokens.delete(name.toLowerCase())
    },
    // Refresh from environment
    refresh: () => parseEnvTokens()
  }
}
