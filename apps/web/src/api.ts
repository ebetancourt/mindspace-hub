import { createApi } from '@mindspace-hub/client'

export const api = createApi()

// Double-submit CSRF (ADR 0006): every state-changing request echoes the csrf
// cookie, which the API sets on any request without an Authorization header.
api.fetch.use({
  onRequest({ request }) {
    if (request.method === 'GET') return
    const csrf = document.cookie.match(/(?:^|; )(?:__Host-)?msh_csrf=([^;]*)/)?.[1]
    if (csrf) request.headers.set('x-csrf-token', csrf)
  },
})
