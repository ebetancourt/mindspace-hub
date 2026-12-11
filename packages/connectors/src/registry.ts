import type { Connector } from '@mindspace-hub/sdk'
import google from './google/index.ts'
import karakeep from './karakeep/index.ts'
import remoteMcp from './remote-mcp/index.ts'
import testKey from './test-key/index.ts'
import testSite from './test-site/index.ts'
import todoist from './todoist/index.ts'

/** Points a connector at another provider: MINDSPACE_<ID>_AUTHORIZE_URL, _TOKEN_URL
 * and _BASE_URL (not for a connector with an instance: the person enters that).
 * For development and the verify skill's fake upstream; leave them unset in production. */
function withEnvOverrides(c: Connector): Connector {
  const env = (name: string) => process.env[`MINDSPACE_${c.id.toUpperCase().replaceAll('-', '_')}_${name}_URL`] || undefined
  const auth =
    c.auth.kind === 'oauth2' && 'tokenUrl' in c.auth
      ? { ...c.auth, authorizeUrl: env('AUTHORIZE') ?? c.auth.authorizeUrl, tokenUrl: env('TOKEN') ?? c.auth.tokenUrl }
      : c.auth
  return { ...c, auth, baseUrl: (!c.instance && env('BASE')) || c.baseUrl }
}

/** Every connector the server mounts. Adding one is one import and one entry. */
export const connectors: Connector[] = [google, todoist, karakeep, remoteMcp, ...(process.env.MINDSPACE_TEST_SITE === '1' ? [testSite, testKey] : [])].map(withEnvOverrides)

export const connectorById = (id: string) => connectors.find((c) => c.id === id)
