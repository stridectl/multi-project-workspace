// apps/api/test/authMiddleware.test.js
// Unit tests for the standalone auth middleware

import assert from 'node:assert/strict'
import { test, describe, beforeEach, afterEach } from 'node:test'
import { createAuthMiddleware, requireRole, createEnvTokenStore } from '../src/authMiddleware.js'

function createMockRequest(headers = {}) {
  return {
    headers,
    get(name) {
      return this.headers[name.toLowerCase()]
    },
    auth: undefined
  }
}

function createMockResponse() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code
      return this
    },
    json(data) {
      this.body = data
      return this
    }
  }
  return res
}

function createNext() {
  let called = false
  let error = null
  return {
    fn: (err) => {
      called = true
      error = err
    },
    get called() { return called },
    get error() { return error }
  }
}

describe('createAuthMiddleware', () => {
  describe('missing token', () => {
    test('returns 401 when requireAuth=true and no token provided', () => {
      const tokenStore = { validate: () => null }
      const middleware = createAuthMiddleware({ tokenStore, requireAuth: true })
      const req = createMockRequest({})
      const res = createMockResponse()
      const next = createNext()

      middleware(req, res, next.fn)

      assert.equal(res.statusCode, 401)
      assert.equal(res.body.error, 'Authentication required. Provide Authorization: Bearer <token> or x-api-key.')
      assert.equal(next.called, false)
    })

    test('calls next() when requireAuth=false and no token provided', () => {
      const tokenStore = { validate: () => null }
      const middleware = createAuthMiddleware({ tokenStore, requireAuth: false })
      const req = createMockRequest({})
      const res = createMockResponse()
      const next = createNext()

      middleware(req, res, next.fn)

      assert.equal(next.called, true)
      assert.equal(req.auth, undefined)
    })
  })

  describe('invalid token', () => {
    test('returns 401 when token is invalid and requireAuth=true', () => {
      const tokenStore = { validate: () => null }
      const middleware = createAuthMiddleware({ tokenStore, requireAuth: true })
      const req = createMockRequest({ authorization: 'Bearer invalid_token' })
      const res = createMockResponse()
      const next = createNext()

      middleware(req, res, next.fn)

      assert.equal(res.statusCode, 401)
      assert.equal(res.body.error, 'Invalid or expired token.')
      assert.equal(next.called, false)
    })

    test('calls next() when token is invalid and requireAuth=false', () => {
      const tokenStore = { validate: () => null }
      const middleware = createAuthMiddleware({ tokenStore, requireAuth: false })
      const req = createMockRequest({ authorization: 'Bearer invalid_token' })
      const res = createMockResponse()
      const next = createNext()

      middleware(req, res, next.fn)

      assert.equal(next.called, true)
      assert.equal(req.auth, undefined)
    })
  })

  describe('valid Bearer token', () => {
    test('attaches request.auth and calls next() for valid Bearer token', () => {
      const tokenStore = {
        validate: (token) => token === 'valid_token' ? {
          id: 'token_123',
          subject: 'test-user',
          roles: ['operator'],
          scopes: ['tasks:write', 'tasks:read']
        } : null
      }
      const middleware = createAuthMiddleware({ tokenStore, requireAuth: true })
      const req = createMockRequest({ authorization: 'Bearer valid_token' })
      const res = createMockResponse()
      const next = createNext()

      middleware(req, res, next.fn)

      assert.equal(next.called, true)
      assert.deepEqual(req.auth, {
        subject: 'test-user',
        roles: ['operator'],
        scopes: ['tasks:write', 'tasks:read'],
        tokenId: 'token_123'
      })
    })

    test('handles token with minimal fields (only id and subject)', () => {
      const tokenStore = {
        validate: (token) => token === 'minimal_token' ? {
          id: 'token_min',
          subject: 'minimal-user'
        } : null
      }
      const middleware = createAuthMiddleware({ tokenStore, requireAuth: true })
      const req = createMockRequest({ authorization: 'Bearer minimal_token' })
      const res = createMockResponse()
      const next = createNext()

      middleware(req, res, next.fn)

      assert.equal(next.called, true)
      assert.deepEqual(req.auth, {
        subject: 'minimal-user',
        roles: [],
        scopes: [],
        tokenId: 'token_min'
      })
    })
  })

  describe('valid x-api-key token', () => {
    test('attaches request.auth and calls next() for valid x-api-key header', () => {
      const tokenStore = {
        validate: (token) => token === 'api_key_123' ? {
          id: 'key_123',
          subject: 'api-client',
          roles: ['viewer'],
          scopes: ['tasks:read']
        } : null
      }
      const middleware = createAuthMiddleware({ tokenStore, requireAuth: true })
      const req = createMockRequest({ 'x-api-key': 'api_key_123' })
      const res = createMockResponse()
      const next = createNext()

      middleware(req, res, next.fn)

      assert.equal(next.called, true)
      assert.deepEqual(req.auth, {
        subject: 'api-client',
        roles: ['viewer'],
        scopes: ['tasks:read'],
        tokenId: 'key_123'
      })
    })

    test('prefers Authorization header over x-api-key when both present', () => {
      const tokenStore = {
        validate: (token) => {
          if (token === 'bearer_token') return { id: 'bearer_id', subject: 'bearer-user', roles: ['admin'], scopes: ['*'] }
          if (token === 'api_key') return { id: 'key_id', subject: 'key-user', roles: ['viewer'], scopes: ['read'] }
          return null
        }
      }
      const middleware = createAuthMiddleware({ tokenStore, requireAuth: true })
      const req = createMockRequest({ authorization: 'Bearer bearer_token', 'x-api-key': 'api_key' })
      const res = createMockResponse()
      const next = createNext()

      middleware(req, res, next.fn)

      assert.equal(next.called, true)
      assert.equal(req.auth.subject, 'bearer-user')
      assert.equal(req.auth.tokenId, 'bearer_id')
    })
  })

  describe('allowDevBypass', () => {
    test('allows request through with dev auth when allowDevBypass=true and no token', () => {
      const tokenStore = { validate: () => null }
      const middleware = createAuthMiddleware({ tokenStore, requireAuth: true, allowDevBypass: true })
      const req = createMockRequest({})
      const res = createMockResponse()
      const next = createNext()

      middleware(req, res, next.fn)

      assert.equal(next.called, true)
      assert.deepEqual(req.auth, {
        subject: 'local-dev',
        roles: ['admin'],
        scopes: ['*'],
        tokenId: 'dev'
      })
    })

    test('does NOT allow bypass when allowDevBypass=false (default) and no token', () => {
      const tokenStore = { validate: () => null }
      const middleware = createAuthMiddleware({ tokenStore, requireAuth: true, allowDevBypass: false })
      const req = createMockRequest({})
      const res = createMockResponse()
      const next = createNext()

      middleware(req, res, next.fn)

      assert.equal(res.statusCode, 401)
      assert.equal(next.called, false)
    })

    test('does NOT allow bypass when allowDevBypass undefined and no token', () => {
      const tokenStore = { validate: () => null }
      const middleware = createAuthMiddleware({ tokenStore, requireAuth: true })
      const req = createMockRequest({})
      const res = createMockResponse()
      const next = createNext()

      middleware(req, res, next.fn)

      assert.equal(res.statusCode, 401)
      assert.equal(next.called, false)
    })
  })
})

describe('requireRole', () => {
  test('calls next() when user has required role', () => {
    const middleware = requireRole('admin', 'operator')
    const req = createMockRequest()
    req.auth = { subject: 'test-user', roles: ['operator'], scopes: [], tokenId: 'token_1' }
    const res = createMockResponse()
    const next = createNext()

    middleware(req, res, next.fn)

    assert.equal(next.called, true)
  })

  test('returns 403 when user lacks required role', () => {
    const middleware = requireRole('admin')
    const req = createMockRequest()
    req.auth = { subject: 'test-user', roles: ['viewer'], scopes: [], tokenId: 'token_1' }
    const res = createMockResponse()
    const next = createNext()

    middleware(req, res, next.fn)

    assert.equal(res.statusCode, 403)
    assert.equal(res.body.error, 'Required role: admin')
    assert.equal(next.called, false)
  })

  test('returns 403 when request.auth is missing', () => {
    const middleware = requireRole('admin')
    const req = createMockRequest()
    req.auth = undefined
    const res = createMockResponse()
    const next = createNext()

    middleware(req, res, next.fn)

    assert.equal(res.statusCode, 403)
    assert.equal(res.body.error, 'Required role: admin')
    assert.equal(next.called, false)
  })

  test('returns 403 when request.auth.roles is missing', () => {
    const middleware = requireRole('admin')
    const req = createMockRequest()
    req.auth = { subject: 'test-user', scopes: [], tokenId: 'token_1' }
    const res = createMockResponse()
    const next = createNext()

    middleware(req, res, next.fn)

    assert.equal(res.statusCode, 403)
    assert.equal(next.called, false)
  })

  test('matches any of the provided roles', () => {
    const middleware = requireRole('admin', 'operator', 'viewer')
    const req = createMockRequest()
    req.auth = { subject: 'test-user', roles: ['viewer'], scopes: [], tokenId: 'token_1' }
    const res = createMockResponse()
    const next = createNext()

    middleware(req, res, next.fn)

    assert.equal(next.called, true)
  })
})

describe('createEnvTokenStore', () => {
  let originalEnv

  beforeEach(() => {
    originalEnv = { ...process.env }
  })

  afterEach(() => {
    process.env = originalEnv
  })

  test('parses TOKEN_* environment variables', () => {
    process.env.TOKEN_ADMIN = 'tk_admin|admin_user|admin,operator|tasks:write,tasks:read,proposals:decide'
    process.env.TOKEN_OPERATOR = 'tk_op|operator_user|operator|tasks:write,tasks:read'

    const store = createEnvTokenStore(process.env)

    const adminToken = store.validate('admin')
    assert.ok(adminToken)
    assert.equal(adminToken.id, 'tk_admin')
    assert.equal(adminToken.subject, 'admin_user')
    assert.deepEqual(adminToken.roles, ['admin', 'operator'])
    assert.deepEqual(adminToken.scopes, ['tasks:write', 'tasks:read', 'proposals:decide'])

    const operatorToken = store.validate('operator')
    assert.ok(operatorToken)
    assert.equal(operatorToken.id, 'tk_op')
    assert.equal(operatorToken.subject, 'operator_user')
    assert.deepEqual(operatorToken.roles, ['operator'])
    assert.deepEqual(operatorToken.scopes, ['tasks:write', 'tasks:read'])
  })

  test('parses API_TOKENS JSON object', () => {
    process.env.API_TOKENS = JSON.stringify({
      viewer: 'tk_viewer|viewer_user|viewer|tasks:read',
      admin: {
        id: 'tk_admin_json',
        subject: 'admin_json',
        roles: ['admin'],
        scopes: ['*']
      }
    })

    const store = createEnvTokenStore(process.env)

    const viewerToken = store.validate('viewer')
    assert.ok(viewerToken)
    assert.equal(viewerToken.id, 'tk_viewer')
    assert.equal(viewerToken.subject, 'viewer_user')
    assert.deepEqual(viewerToken.roles, ['viewer'])
    assert.deepEqual(viewerToken.scopes, ['tasks:read'])

    const adminToken = store.validate('admin')
    assert.ok(adminToken)
    assert.equal(adminToken.id, 'tk_admin_json')
    assert.equal(adminToken.subject, 'admin_json')
    assert.deepEqual(adminToken.roles, ['admin'])
    assert.deepEqual(adminToken.scopes, ['*'])
  })

  test('returns null for unknown token', () => {
    process.env.TOKEN_ADMIN = 'tk_admin|admin_user|admin|*'
    const store = createEnvTokenStore(process.env)

    const result = store.validate('unknown')
    assert.equal(result, null)
  })

  test('case-insensitive token lookup', () => {
    process.env.TOKEN_ADMIN = 'tk_admin|admin_user|admin|*'
    const store = createEnvTokenStore(process.env)

    const result1 = store.validate('ADMIN')
    const result2 = store.validate('Admin')
    const result3 = store.validate('admin')

    assert.ok(result1)
    assert.ok(result2)
    assert.ok(result3)
    assert.equal(result1.id, 'tk_admin')
    assert.equal(result2.id, 'tk_admin')
    assert.equal(result3.id, 'tk_admin')
  })

  test('addToken and removeToken work programmatically', () => {
    const store = createEnvTokenStore({})

    store.addToken('dynamic', { id: 'dyn_1', subject: 'dynamic_user', roles: ['operator'], scopes: ['tasks:write'] })

    const token = store.validate('dynamic')
    assert.ok(token)
    assert.equal(token.subject, 'dynamic_user')

    store.removeToken('dynamic')
    const removed = store.validate('dynamic')
    assert.equal(removed, null)
  })

  test('refresh re-parses environment variables', () => {
    process.env.TOKEN_OLD = 'tk_old|old_user|viewer|read'
    const store = createEnvTokenStore(process.env)

    let token = store.validate('old')
    assert.ok(token)
    assert.equal(token.subject, 'old_user')

    process.env.TOKEN_NEW = 'tk_new|new_user|admin|*'
    delete process.env.TOKEN_OLD
    store.refresh()

    token = store.validate('old')
    assert.equal(token, null)

    token = store.validate('new')
    assert.ok(token)
    assert.equal(token.subject, 'new_user')
  })
})

describe('integration: middleware with env token store', () => {
  let originalEnv

  beforeEach(() => {
    originalEnv = { ...process.env }
  })

  afterEach(() => {
    process.env = originalEnv
  })

  test('full flow: env token store + middleware validates correctly', () => {
    process.env.TOKEN_API = 'tk_123|api_user|operator|tasks:write,ai:invoke'

    const tokenStore = createEnvTokenStore(process.env)
    const middleware = createAuthMiddleware({ tokenStore, requireAuth: true })

    const req = createMockRequest({ authorization: 'Bearer api' })
    const res = createMockResponse()
    const next = createNext()

    middleware(req, res, next.fn)

    assert.equal(next.called, true)
    assert.deepEqual(req.auth, {
      subject: 'api_user',
      roles: ['operator'],
      scopes: ['tasks:write', 'ai:invoke'],
      tokenId: 'tk_123'
    })
  })

  test('full flow: x-api-key with env token store', () => {
    process.env.TOKEN_CLI = 'tk_cli|cli_user|viewer|tasks:read'

    const tokenStore = createEnvTokenStore(process.env)
    const middleware = createAuthMiddleware({ tokenStore, requireAuth: true })

    const req = createMockRequest({ 'x-api-key': 'cli' })
    const res = createMockResponse()
    const next = createNext()

    middleware(req, res, next.fn)

    assert.equal(next.called, true)
    assert.deepEqual(req.auth, {
      subject: 'cli_user',
      roles: ['viewer'],
      scopes: ['tasks:read'],
      tokenId: 'tk_cli'
    })
  })
})